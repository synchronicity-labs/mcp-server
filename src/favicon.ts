import type { RequestHandler } from 'express';

const FAVICON_URL = 'https://sync.so/favicon.ico';
const CACHE_MS = 24 * 60 * 60_000;
const RETRY_MS = 60_000;
const TIMEOUT_MS = 5_000;
const MAX_BYTES = 256 * 1024;

type Icon = { type: string; bytes: Buffer };

async function download(fetchIcon: typeof fetch): Promise<Icon | undefined> {
  const response = await fetchIcon(FAVICON_URL, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (!response.ok || !response.body || declared > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  // Count bytes as they arrive: Content-Length can be absent or describe the encoded body.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return {
    type: response.headers.get('content-type') || 'image/x-icon',
    bytes: Buffer.concat(chunks),
  };
}

/**
 * Serves the Sync logo for connector branding. The route needs no sign-in, so the logo is
 * read from sync.so at most once a day (once a minute after a failure), with concurrent
 * requests sharing one read, a timeout and a size cap.
 */
export function createFaviconHandler(
  // Resolved per read, so the global fetch in effect at that moment is used.
  fetchIcon: typeof fetch = (input, init) => fetch(input, init),
  now: () => number = Date.now,
): RequestHandler {
  let cached: { icon?: Icon; until: number } = { until: 0 };
  let refreshing: Promise<Icon | undefined> | undefined;
  const current = async () => {
    if (cached.until > now()) return cached.icon;
    refreshing ??= download(fetchIcon)
      .catch(() => undefined)
      .then((icon) => {
        // A failed read keeps serving the last good logo until the next attempt.
        cached = { icon: icon ?? cached.icon, until: now() + (icon ? CACHE_MS : RETRY_MS) };
        return cached.icon;
      })
      .finally(() => {
        refreshing = undefined;
      });
    return refreshing;
  };
  return async (_req, res) => {
    const icon = await current();
    if (!icon) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', icon.type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(icon.bytes);
  };
}
