import { createHash } from 'node:crypto';
import { ApiRequestError, createHttpClient, type HttpClient } from '../http-client.js';
import { ORGANIZATION_HEADER } from '../organization-selection.js';
import type { EventKind } from './event-kind.js';
import { EVENT_KINDS } from './kinds.js';
import {
  decodeCursor,
  encodeCursor,
  initialState,
  observe,
  settle,
  type Watched,
  type WatchState,
  withUndelivered,
} from './watch-state.js';
import {
  publicHttpsTransport,
  sendWebhook,
  type VerificationFailure,
  verifyCallback,
  type WebhookTransport,
} from './webhook-delivery.js';

/**
 * The subscriptions ChatGPT holds through events/subscribe, and the loop that watches each
 * one's jobs (generations or batches, see kinds.ts) and delivers the event when one finishes. Process-local like hosted
 * sessions (one replica, see AGENTS.md): a restart forgets them, and ChatGPT's next refresh
 * restores each from its cursor, which carries everything still pending.
 *
 * Polling needs the user's access token. The API's own webhooks are signed with the
 * organization's secret, which this server does not hold, so it reads instead. A
 * subscription keeps the token of its latest subscribe call in memory only, and asks for a
 * refresh before that token expires, so it never holds an expired one for long.
 */

export const DEFAULT_TTL_MS = 60 * 60_000;
const MIN_TTL_MS = 60_000;
// Ask for a refresh this long before the access token expires.
const TOKEN_MARGIN_MS = 5 * 60_000;
// After refreshBefore passes unrefreshed, keep the subscription this long, then drop it.
const EXPIRY_GRACE_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 15_000;
const VERIFIED_FOR_MS = 6 * 60 * 60_000;
const MAX_PER_OWNER = 10;
const MAX_SUBSCRIPTIONS = 2_000;
const MAX_INDIVIDUAL_READS = 10;
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];

export type SubscribeRequest = {
  owner: string;
  token: string;
  /** Unix seconds, from the verified token. */
  tokenExpiresAt?: number;
  /** The organization the conversation chose (organizations_select), if not the default. */
  organizationId?: string;
  name: string;
  /** Already checked against the event's argument schema. */
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  cursor?: string | null;
  ttlMs?: number | null;
};

export type SubscribeResult = {
  id: string;
  refreshBefore: string;
  cursor: string;
  truncated: boolean;
};

type Subscription = {
  id: string;
  owner: string;
  token: string;
  organizationId?: string;
  name: string;
  kind: EventKind;
  arguments: Record<string, unknown>;
  url: string;
  /** Newest first; two during a rotation overlap. */
  secrets: string[];
  refreshBefore: number;
  state: WatchState;
  nextPollAt: number;
  /** The API refused the token; wait for a refresh with a new one. */
  paused: boolean;
  polling: boolean;
};

export class SubscribeError extends Error {
  constructor(
    message: string,
    readonly kind: 'invalid' | 'limit' | 'callback',
    readonly reason?: VerificationFailure,
  ) {
    super(message);
  }
}

export type EventsServiceOptions = {
  baseUrl: string;
  transport?: WebhookTransport;
  /** Reads the API as one user, in one organization; replaced in tests. */
  apiFor?: (token: string, organizationId?: string) => HttpClient;
  log?: (event: string, details: Record<string, unknown>) => void;
  now?: () => number;
  /** Waits between delivery attempts; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
};

/** Canonical JSON: keys sorted, so the same arguments always name the same subscription. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function subscriptionId(
  owner: string,
  url: string,
  name: string,
  args: Record<string, unknown>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([owner, url, name, canonical(args)]))
    .digest('hex');
  return `sub_${digest.slice(0, 32)}`;
}

/** The same job and outcome is the same event, across retries and restarts. */
function eventId(subscription: string, job: Watched, status: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([subscription, job.id, status]))
    .digest('hex');
  return `evt_${digest.slice(0, 32)}`;
}

export class EventsService {
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #verified = new Map<string, number>();
  readonly #transport: WebhookTransport;
  readonly #apiFor: NonNullable<EventsServiceOptions['apiFor']>;
  readonly #log: NonNullable<EventsServiceOptions['log']>;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #timer?: NodeJS.Timeout;

  constructor(options: EventsServiceOptions) {
    this.#transport = options.transport ?? publicHttpsTransport;
    this.#apiFor =
      options.apiFor ??
      ((token, organizationId) =>
        // Polls run outside any request, so the chosen organization goes in by hand.
        createHttpClient(options.baseUrl, {
          Authorization: `Bearer ${token}`,
          ...(organizationId ? { [ORGANIZATION_HEADER]: organizationId } : {}),
        }));
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
  }

  get size(): number {
    return this.#subscriptions.size;
  }

  /** Starts polling on an interval. Tests call `tick` directly instead. */
  start(): void {
    this.#timer ??= setInterval(() => void this.tick(), 1_000);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async subscribe(request: SubscribeRequest): Promise<SubscribeResult> {
    const kind = EVENT_KINDS.get(request.name);
    if (!kind) throw new SubscribeError(`Unknown event: ${request.name}`, 'invalid');
    const id = subscriptionId(request.owner, request.url, request.name, request.arguments);
    if (!this.#subscriptions.has(id)) this.#assertRoom(request.owner);
    await this.#verify(request, id);
    // Read again after the await: a concurrent subscribe may have added one meanwhile.
    const existing = this.#subscriptions.get(id);
    if (!existing) this.#assertRoom(request.owner);
    const now = this.#now();
    const refreshBefore = now + this.#ttl(request, now);
    let truncated = false;
    let state = existing?.state;
    if (!state && request.cursor) {
      state = decodeCursor(request.cursor);
      truncated = state === undefined;
    }
    state ??= this.#firstState(kind.single(request.arguments), now);
    const subscription: Subscription = existing ?? {
      id,
      owner: request.owner,
      token: request.token,
      organizationId: request.organizationId,
      name: request.name,
      kind,
      arguments: request.arguments,
      url: request.url,
      secrets: [request.secret],
      refreshBefore,
      state,
      nextPollAt: now,
      paused: false,
      polling: false,
    };
    // A refresh updates in place, so a poll already running keeps writing to this record.
    if (existing) {
      existing.token = request.token;
      existing.organizationId = request.organizationId;
      // Keep the previous secret for one refresh, so events in flight still verify.
      existing.secrets = [
        request.secret,
        ...existing.secrets.slice(0, 1).filter((secret) => secret !== request.secret),
      ];
      existing.refreshBefore = refreshBefore;
      existing.paused = false;
    }
    this.#subscriptions.set(id, subscription);
    if (!subscription.state.primed) await this.#prime(subscription);
    this.#log('mcp_event_subscribed', { subscriptionId: id, refreshed: !!existing, truncated });
    return {
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      cursor: encodeCursor(subscription.state),
      truncated,
    };
  }

  /** Writes one structured log line, for refusals the handlers see before subscribe runs. */
  report(event: string, details: Record<string, unknown>): void {
    this.#log(event, details);
  }

  /** Idempotent: an unknown subscription is already gone. */
  unsubscribe(owner: string, name: string, args: Record<string, unknown>, url: string): void {
    const id = subscriptionId(owner, url, name, args);
    if (this.#subscriptions.delete(id)) this.#log('mcp_event_unsubscribed', { subscriptionId: id });
  }

  /** Polls every subscription that is due. Safe to call often; each runs one at a time. */
  async tick(): Promise<void> {
    const now = this.#now();
    const due: Subscription[] = [];
    for (const subscription of this.#subscriptions.values()) {
      if (now > subscription.refreshBefore + EXPIRY_GRACE_MS) {
        this.#subscriptions.delete(subscription.id);
        this.#log('mcp_event_subscription_expired', { subscriptionId: subscription.id });
      } else if (!subscription.paused && !subscription.polling && subscription.nextPollAt <= now) {
        due.push(subscription);
      }
    }
    await Promise.all(due.map((subscription) => this.#poll(subscription)));
  }

  #assertRoom(owner: string): void {
    if (this.#subscriptions.size >= MAX_SUBSCRIPTIONS) {
      throw new SubscribeError('Too many subscriptions on this server; try again later.', 'limit');
    }
    let owned = 0;
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.owner === owner) owned += 1;
    }
    if (owned >= MAX_PER_OWNER) {
      throw new SubscribeError(
        `At most ${MAX_PER_OWNER} event subscriptions per account; stop one first.`,
        'limit',
      );
    }
  }

  async #verify(request: SubscribeRequest, id: string): Promise<void> {
    const key = JSON.stringify([request.owner, request.url]);
    const verifiedAt = this.#verified.get(key);
    if (verifiedAt !== undefined && this.#now() - verifiedAt < VERIFIED_FOR_MS) return;
    const failure = await verifyCallback(this.#transport, {
      url: request.url,
      subscriptionId: id,
      secrets: [request.secret],
    });
    if (failure) {
      throw new SubscribeError('The callback URL did not pass verification.', 'callback', failure);
    }
    this.#verified.delete(key);
    this.#verified.set(key, this.#now());
    // Bounded like the subscriptions: drop the oldest verification first.
    while (this.#verified.size > MAX_SUBSCRIPTIONS) {
      const oldest = this.#verified.keys().next().value;
      if (oldest === undefined) break;
      this.#verified.delete(oldest);
    }
  }

  #ttl(request: SubscribeRequest, now: number): number {
    const requested =
      typeof request.ttlMs === 'number' ? Math.max(MIN_TTL_MS, request.ttlMs) : DEFAULT_TTL_MS;
    const tokenLeft =
      request.tokenExpiresAt === undefined
        ? DEFAULT_TTL_MS
        : request.tokenExpiresAt * 1000 - now - TOKEN_MARGIN_MS;
    return Math.max(MIN_TTL_MS, Math.min(requested, DEFAULT_TTL_MS, tokenLeft));
  }

  #firstState(single: string | undefined, now: number): WatchState {
    const state = initialState(now);
    // One named job: announce it when it finishes, even if it already has.
    return single ? { ...state, pending: [single], primed: true } : state;
  }

  async #poll(subscription: Subscription): Promise<void> {
    subscription.polling = true;
    try {
      await this.#read(subscription);
    } catch (error) {
      if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
        // Access revoked or token expired: deliver nothing until a refresh proves access.
        subscription.paused = true;
        this.#log('mcp_event_subscription_paused', {
          subscriptionId: subscription.id,
          status: error.status,
        });
      } else {
        this.#log('mcp_event_poll_error', {
          subscriptionId: subscription.id,
          ...(error instanceof ApiRequestError ? { status: error.status } : {}),
        });
      }
    } finally {
      subscription.polling = false;
      subscription.nextPollAt = this.#now() + POLL_INTERVAL_MS;
    }
  }

  /**
   * The first read, before subscribe answers: its cursor then already lists what was
   * running, so a restart before the first delivery still announces those jobs.
   */
  async #prime(subscription: Subscription): Promise<void> {
    // Holds the same lock as a poll, so the timer never reads alongside it.
    if (subscription.polling) return;
    subscription.polling = true;
    try {
      const api = this.#apiFor(subscription.token, subscription.organizationId);
      const listed = await subscription.kind.list(api, subscription.arguments);
      subscription.state = observe(subscription.state, listed).state;
    } catch {
      // The first poll primes it instead; the cursor says it has not been primed.
    } finally {
      subscription.polling = false;
    }
  }

  async #read(subscription: Subscription): Promise<void> {
    const api = this.#apiFor(subscription.token, subscription.organizationId);
    const { kind, arguments: args } = subscription;
    const since = subscription.state.primed ? Date.parse(subscription.state.since) : undefined;
    const listed = kind.single(args) ? [] : await kind.list(api, args, since);
    const observed = observe(subscription.state, listed);
    subscription.state = observed.state;
    const { announce } = observed;
    for (const [index, job] of announce.entries()) {
      const later = announce.slice(index + 1).map((next) => next.id);
      await this.#deliver(subscription, job, withUndelivered(subscription.state, later));
    }
    for (const id of observed.toRead.slice(0, MAX_INDIVIDUAL_READS)) {
      const settled = settle(subscription.state, id, await kind.read(api, id, args));
      subscription.state = settled.state;
      if (settled.announce) await this.#deliver(subscription, settled.announce, settled.state);
    }
  }

  /** `cursor` is the state to hand ChatGPT with this event: only what is sent counts. */
  async #deliver(subscription: Subscription, job: Watched, cursor: WatchState): Promise<void> {
    const data = subscription.kind.data(job);
    const id = eventId(subscription.id, job, data.status);
    const body = JSON.stringify({
      eventId: id,
      name: subscription.name,
      timestamp: new Date(this.#now()).toISOString(),
      data,
      cursor: encodeCursor(cursor),
    });
    for (let attempt = 0; ; attempt += 1) {
      // Unsubscribed or replaced while retrying: stop.
      if (this.#subscriptions.get(subscription.id) !== subscription) return;
      let status: number | undefined;
      try {
        ({ status } = await sendWebhook(this.#transport, {
          url: subscription.url,
          id,
          subscriptionId: subscription.id,
          secrets: subscription.secrets,
          body,
        }));
      } catch {
        status = undefined;
      }
      if (status !== undefined && status >= 200 && status < 300) {
        this.#log('mcp_event_delivered', { subscriptionId: subscription.id, eventId: id });
        return;
      }
      if (status === 410) {
        // ChatGPT no longer wants this subscription.
        this.#subscriptions.delete(subscription.id);
        this.#log('mcp_event_subscription_gone', { subscriptionId: subscription.id });
        return;
      }
      const delay = RETRY_DELAYS_MS[attempt];
      if (
        status === 413 ||
        delay === undefined ||
        (status !== undefined && status < 500 && status !== 429)
      ) {
        this.#log('mcp_event_delivery_failed', {
          subscriptionId: subscription.id,
          eventId: id,
          ...(status === undefined ? {} : { status }),
        });
        return;
      }
      await this.#sleep(delay);
    }
  }
}
