import type { McpServer } from '@modelcontextprotocol/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { getAuthOwner, getAuthToken } from '../auth/async-context.js';
import { chosenOrganization } from '../organization-selection.js';
import { EVENT_KINDS } from './kinds.js';
import { type EventsService, SubscribeError } from './subscriptions.js';
import { MAX_CURSOR_LENGTH } from './watch-state.js';
import { secretKey, validCallbackUrl } from './webhook-delivery.js';

/**
 * events/list, events/subscribe and events/unsubscribe (OpenAI MCP Events), on the same
 * authenticated endpoint as the tools. Registered only for ChatGPT sessions while the
 * feature flag is on; every other client keeps the server it had. See docs/mcp-events.md.
 */

// JSON-RPC error OpenAI defines for a callback that fails verification.
export const CALLBACK_ENDPOINT_ERROR = -32015;

const listParams = z.looseObject({ cursor: z.string().max(1024).optional() });
const deliveryUrl = z.string().max(2048);
const subscribeParams = z.looseObject({
  name: z.string().max(200),
  arguments: z.record(z.string(), z.unknown()).nullable().optional(),
  delivery: z.looseObject({
    mode: z.literal('webhook'),
    url: deliveryUrl,
    secret: z.string().max(200),
  }),
  cursor: z.string().max(MAX_CURSOR_LENGTH).nullable().optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
});
const unsubscribeParams = z.looseObject({
  name: z.string().max(200),
  arguments: z.record(z.string(), z.unknown()).nullable().optional(),
  delivery: z.looseObject({ mode: z.literal('webhook'), url: deliveryUrl }),
});

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

function caller(): { owner: string; token: string } {
  const owner = getAuthOwner();
  const token = getAuthToken();
  if (!owner || !token) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      'A signed-in Sync account is required.',
    );
  }
  return { owner, token };
}

function eventArguments(name: string, args: Record<string, unknown> | null | undefined) {
  const kind = EVENT_KINDS.get(name);
  if (!kind) throw invalid(`Unknown event: ${name}`);
  const parsed = kind.arguments.safeParse(args ?? {});
  if (!parsed.success) {
    throw invalid(`Invalid arguments for ${name}: use ${kind.argumentsHint} only.`);
  }
  return parsed.data;
}

function callbackUrl(value: string): string {
  const url = validCallbackUrl(value);
  if (!url) throw invalid('delivery.url must be a public HTTPS URL without credentials.');
  return url;
}

export function registerEventHandlers(server: McpServer, events: EventsService): void {
  // The SDK's capability type predates the events extension.
  server.server.registerCapabilities({ events: {} } as Parameters<
    typeof server.server.registerCapabilities
  >[0]);
  server.server.setRequestHandler('events/list', { params: listParams }, () => {
    caller();
    return { events: [...EVENT_KINDS.values()].map((kind) => kind.definition) };
  });
  server.server.setRequestHandler(
    'events/subscribe',
    // Checked inside, so a refusal of any kind is logged (OpenAI does not show it to us).
    { params: z.looseObject({}) },
    async (raw, ctx) => {
      try {
        return await subscribe(events, subscribeParams.parse(raw), ctx.http?.authInfo?.expiresAt);
      } catch (error) {
        events.report('mcp_event_subscribe_refused', {
          ...requestShape(raw),
          ...refusal(error),
        });
        throw error instanceof z.ZodError
          ? invalid(`Invalid events/subscribe params: ${z.prettifyError(error)}`)
          : error;
      }
    },
  );
  server.server.setRequestHandler('events/unsubscribe', { params: unsubscribeParams }, (params) => {
    const { owner } = caller();
    const args = eventArguments(params.name, params.arguments);
    events.unsubscribe(owner, params.name, args, callbackUrl(params.delivery.url));
    return {};
  });
}

/** What a refused subscribe asked for, without the secret or the full callback path. */
function requestShape(raw: Record<string, unknown>): Record<string, unknown> {
  const delivery = (raw.delivery ?? {}) as Record<string, unknown>;
  const args = raw.arguments;
  let callbackHost: string | undefined;
  try {
    callbackHost = typeof delivery.url === 'string' ? new URL(delivery.url).host : undefined;
  } catch {
    callbackHost = 'unparseable';
  }
  const secret = delivery.secret;
  return {
    eventName: typeof raw.name === 'string' ? raw.name.slice(0, 200) : typeof raw.name,
    paramKeys: Object.keys(raw).slice(0, 20),
    argumentKeys:
      args && typeof args === 'object'
        ? Object.keys(args).slice(0, 20)
        : args === null
          ? null
          : typeof args,
    deliveryKeys: Object.keys(delivery).slice(0, 20),
    deliveryMode:
      typeof delivery.mode === 'string' ? delivery.mode.slice(0, 40) : typeof delivery.mode,
    callbackHost,
    secretLength: typeof secret === 'string' ? secret.length : typeof secret,
    secretPrefix: typeof secret === 'string' ? secret.startsWith('whsec_') : false,
    ttlMs: raw.ttlMs === null || typeof raw.ttlMs === 'number' ? raw.ttlMs : typeof raw.ttlMs,
    cursorLength:
      typeof raw.cursor === 'string'
        ? raw.cursor.length
        : raw.cursor === null
          ? null
          : typeof raw.cursor,
  };
}

function refusal(error: unknown): Record<string, unknown> {
  if (error instanceof z.ZodError) {
    return {
      code: ProtocolErrorCode.InvalidParams,
      issues: error.issues.slice(0, 10).map((issue) => `${issue.path.join('.')}: ${issue.code}`),
    };
  }
  if (error instanceof ProtocolError) {
    return {
      code: error.code,
      message: error.message.slice(0, 300),
      reason: (error.data as { reason?: unknown } | undefined)?.reason,
    };
  }
  return { message: error instanceof Error ? error.message.slice(0, 300) : String(error) };
}

async function subscribe(
  events: EventsService,
  params: z.infer<typeof subscribeParams>,
  tokenExpiresAt: number | undefined,
) {
  const { owner, token } = caller();
  const args = eventArguments(params.name, params.arguments);
  const url = callbackUrl(params.delivery.url);
  if (!secretKey(params.delivery.secret)) {
    throw invalid('delivery.secret must be whsec_ followed by 24 to 64 base64 bytes.');
  }
  try {
    return await events.subscribe({
      owner,
      token,
      tokenExpiresAt,
      organizationId: chosenOrganization()?.id,
      name: params.name,
      arguments: args,
      url,
      secret: params.delivery.secret,
      cursor: params.cursor,
      ttlMs: params.ttlMs,
    });
  } catch (error) {
    if (!(error instanceof SubscribeError)) throw error;
    if (error.kind === 'callback') {
      throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, error.message, {
        reason: error.reason,
      });
    }
    throw new ProtocolError(
      error.kind === 'invalid' ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InvalidRequest,
      error.message,
    );
  }
}
