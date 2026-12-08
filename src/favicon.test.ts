import type { Request, Response as ExpressResponse } from 'express';
import { expect, it, vi } from 'vitest';
import { createFaviconHandler } from './favicon.js';

function serve(handler: ReturnType<typeof createFaviconHandler>) {
  const sent = { status: 200, body: undefined as Buffer | undefined };
  const res = {
    status: vi.fn((code: number) => {
      sent.status = code;
      return res;
    }),
    end: vi.fn(),
    setHeader: vi.fn(),
    send: vi.fn((body: Buffer) => {
      sent.body = body;
    }),
  };
  return Promise.resolve(handler({} as Request, res as unknown as ExpressResponse, vi.fn())).then(
    () => sent,
  );
}

it('refuses an oversized logo instead of buffering it', async () => {
  const fetchIcon = vi.fn(async () => new Response(new Uint8Array(300 * 1024)));
  expect(await serve(createFaviconHandler(fetchIcon))).toMatchObject({ status: 404 });
});

it('answers 404 after a failed read and retries only after a minute', async () => {
  let now = 0;
  const fetchIcon = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(new Response(new Uint8Array([1])));
  const handler = createFaviconHandler(fetchIcon, () => now);
  expect(await serve(handler)).toMatchObject({ status: 404 });
  expect(await serve(handler)).toMatchObject({ status: 404 });
  expect(fetchIcon).toHaveBeenCalledOnce();
  now = 60_001;
  expect(await serve(handler)).toMatchObject({ status: 200, body: Buffer.from([1]) });
});
