import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { isPublicAddress, publicOnlyLookup } from '../upload-source.js';

/**
 * Outbound half of OpenAI's MCP Events: Standard Webhooks signing and one POST to the
 * callback URL ChatGPT supplied in events/subscribe. See docs/mcp-events.md.
 */

export const MAX_EVENT_BODY_BYTES = 256 * 1024;
const DELIVERY_TIMEOUT_MS = 10_000;
const SECRET_PREFIX = 'whsec_';

/** A callback URL ChatGPT may use: HTTPS, no credentials or fragment, public if an IP. */
export function validCallbackUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) return undefined;
  return url.href;
}

/** The HMAC key of a `whsec_<base64>` secret, if it decodes to 24-64 bytes. */
export function secretKey(secret: string): Buffer | undefined {
  if (!secret.startsWith(SECRET_PREFIX)) return undefined;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : undefined;
}

/** `v1,<base64>` for each secret, space-separated, so a rotation overlap verifies with either. */
export function signatureHeader(
  secrets: readonly string[],
  id: string,
  timestamp: number,
  body: string,
): string {
  return secrets
    .map((secret) => secretKey(secret))
    .filter((key): key is Buffer => key !== undefined)
    .map(
      (key) =>
        `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`,
    )
    .join(' ');
}

export type WebhookRequest = {
  url: string;
  /** `webhook-id`: the eventId for deliveries, a fresh id for verification. */
  id: string;
  subscriptionId: string;
  secrets: readonly string[];
  /** Serialized once; these exact bytes are signed and sent. */
  body: string;
};

export type WebhookResponse = { status: number; body: string };

/** Sends one signed POST. Injected in tests, which cannot reach a public HTTPS host. */
export type WebhookTransport = (request: {
  url: string;
  headers: Record<string, string>;
  body: string;
}) => Promise<WebhookResponse>;

const MAX_RESPONSE_BYTES = 16 * 1024;

/**
 * POSTs to a public HTTPS address only: the address is checked inside the connection's own
 * DNS lookup, redirects are refused, and the request and response are bounded.
 */
export const publicHttpsTransport: WebhookTransport = async ({ url, headers, body }) => {
  const dispatcher = new Agent({
    connect: {
      lookup: publicOnlyLookup('Callback URLs must resolve only to public destinations.'),
    },
  });
  try {
    const response = await undiciFetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      dispatcher,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    // A redirect is a failure; never follow it to another host.
    const text = await readBounded(response.body);
    return { status: response.status, body: text };
  } finally {
    void dispatcher.close().catch(() => {});
  }
};

async function readBounded(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8');
}

export function signedHeaders(
  request: Omit<WebhookRequest, 'url'>,
  now = Date.now(),
): Record<string, string> {
  const timestamp = Math.floor(now / 1000);
  return {
    'Content-Type': 'application/json',
    'webhook-id': request.id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signatureHeader(request.secrets, request.id, timestamp, request.body),
    'X-MCP-Subscription-Id': request.subscriptionId,
  };
}

/** One signed POST; a fresh timestamp and signature on every attempt. */
export async function sendWebhook(
  transport: WebhookTransport,
  request: WebhookRequest,
): Promise<WebhookResponse> {
  if (Buffer.byteLength(request.body) > MAX_EVENT_BODY_BYTES) {
    return { status: 413, body: '' };
  }
  return transport({ url: request.url, headers: signedHeaders(request), body: request.body });
}

export type VerificationFailure = 'challenge_failed' | 'timeout' | 'unreachable';

/**
 * Proves ChatGPT controls the callback: a signed, single-use challenge it must echo back.
 * Resolves undefined when verified, else the reason for CallbackEndpointError.
 */
export async function verifyCallback(
  transport: WebhookTransport,
  request: Omit<WebhookRequest, 'body' | 'id'>,
): Promise<VerificationFailure | undefined> {
  const challenge = randomBytes(32).toString('base64url');
  let response: WebhookResponse;
  try {
    response = await sendWebhook(transport, {
      ...request,
      id: `msg_verify_${randomBytes(12).toString('hex')}`,
      body: JSON.stringify({ type: 'verification', challenge }),
    });
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable';
  }
  if (response.status < 200 || response.status >= 300) return 'challenge_failed';
  let echoed: unknown;
  try {
    echoed = (JSON.parse(response.body) as { challenge?: unknown }).challenge;
  } catch {
    return 'challenge_failed';
  }
  if (typeof echoed !== 'string') return 'challenge_failed';
  const expected = Buffer.from(challenge);
  const actual = Buffer.from(echoed);
  return actual.length === expected.length && timingSafeEqual(actual, expected)
    ? undefined
    : 'challenge_failed';
}
