import { createHash } from 'node:crypto';
import { ApiRequestError, createHttpClient, type HttpClient } from '../http-client.js';
import {
  decodeCursor,
  encodeCursor,
  eventData,
  GENERATION_COMPLETED,
  type GenerationEventArguments,
  type GenerationSnapshot,
  initialState,
  observe,
  settle,
  type WatchState,
} from './generation-events.js';
import {
  publicHttpsTransport,
  sendWebhook,
  type VerificationFailure,
  verifyCallback,
  type WebhookTransport,
} from './webhook-delivery.js';

/**
 * The subscriptions ChatGPT holds through events/subscribe, and the loop that watches each
 * one's generations and delivers `generation.completed`. Process-local like hosted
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
const LIST_LIMIT = '50';
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];

export type SubscribeRequest = {
  owner: string;
  token: string;
  /** Unix seconds, from the verified token. */
  tokenExpiresAt?: number;
  name: string;
  arguments: GenerationEventArguments;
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
  name: string;
  arguments: GenerationEventArguments;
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
  /** Reads the API as one user; replaced in tests. */
  apiFor?: (token: string) => HttpClient;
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
  args: GenerationEventArguments,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([owner, url, name, canonical(args)]))
    .digest('hex');
  return `sub_${digest.slice(0, 32)}`;
}

/** The same generation and outcome is the same event, across retries and restarts. */
function eventId(subscription: string, generation: GenerationSnapshot, status: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([subscription, generation.id, status]))
    .digest('hex');
  return `evt_${digest.slice(0, 32)}`;
}

export class EventsService {
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #verified = new Map<string, number>();
  readonly #transport: WebhookTransport;
  readonly #apiFor: (token: string) => HttpClient;
  readonly #log: NonNullable<EventsServiceOptions['log']>;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #timer?: NodeJS.Timeout;

  constructor(options: EventsServiceOptions) {
    this.#transport = options.transport ?? publicHttpsTransport;
    this.#apiFor =
      options.apiFor ??
      ((token) => createHttpClient(options.baseUrl, { Authorization: `Bearer ${token}` }));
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
    if (request.name !== GENERATION_COMPLETED) {
      throw new SubscribeError(`Unknown event: ${request.name}`, 'invalid');
    }
    const id = subscriptionId(request.owner, request.url, request.name, request.arguments);
    const existing = this.#subscriptions.get(id);
    if (!existing) this.#assertRoom(request.owner);
    await this.#verify(request, id);
    const now = this.#now();
    const refreshBefore = now + this.#ttl(request, now);
    let truncated = false;
    let state = existing?.state;
    if (!state && request.cursor) {
      state = decodeCursor(request.cursor);
      truncated = state === undefined;
    }
    state ??= this.#firstState(request.arguments, now);
    const subscription: Subscription = existing ?? {
      id,
      owner: request.owner,
      token: request.token,
      name: request.name,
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
      // Keep the previous secret for one refresh, so events in flight still verify.
      existing.secrets = [
        request.secret,
        ...existing.secrets.slice(0, 1).filter((secret) => secret !== request.secret),
      ];
      existing.refreshBefore = refreshBefore;
      existing.paused = false;
    }
    this.#subscriptions.set(id, subscription);
    this.#log('mcp_event_subscribed', { subscriptionId: id, refreshed: !!existing, truncated });
    return {
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      cursor: encodeCursor(state),
      truncated,
    };
  }

  /** Idempotent: an unknown subscription is already gone. */
  unsubscribe(owner: string, name: string, args: GenerationEventArguments, url: string): void {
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

  #firstState(args: GenerationEventArguments, now: number): WatchState {
    const state = initialState(now);
    // One named generation: announce it when it finishes, even if it already has.
    return args.generation_id ? { ...state, pending: [args.generation_id], primed: true } : state;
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

  async #read(subscription: Subscription): Promise<void> {
    const api = this.#apiFor(subscription.token);
    const { generation_id: generationId, project_id: projectId } = subscription.arguments;
    const listed = generationId
      ? []
      : ((await api.request('get', '/v2/generations', {
          query: { limit: LIST_LIMIT, ...(projectId ? { projectId } : {}) },
        })) as GenerationSnapshot[]);
    const observed = observe(subscription.state, Array.isArray(listed) ? listed : []);
    subscription.state = observed.state;
    for (const generation of observed.announce) await this.#deliver(subscription, generation);
    for (const id of observed.toRead.slice(0, MAX_INDIVIDUAL_READS)) {
      const generation = await this.#readOne(api, id);
      const settled = settle(subscription.state, id, generation);
      subscription.state = settled.state;
      if (settled.announce) await this.#deliver(subscription, settled.announce);
    }
  }

  async #readOne(api: HttpClient, id: string): Promise<GenerationSnapshot | undefined> {
    try {
      return (await api.request(
        'get',
        `/v2/generate/${encodeURIComponent(id)}`,
      )) as GenerationSnapshot;
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) return undefined;
      throw error;
    }
  }

  async #deliver(subscription: Subscription, generation: GenerationSnapshot): Promise<void> {
    const data = eventData(generation);
    const id = eventId(subscription.id, generation, data.status);
    const body = JSON.stringify({
      eventId: id,
      name: subscription.name,
      timestamp: new Date(this.#now()).toISOString(),
      data,
      cursor: encodeCursor(subscription.state),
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
