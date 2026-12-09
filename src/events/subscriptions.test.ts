import { describe, expect, it } from 'vitest';
import { ApiRequestError, type HttpClient } from '../http-client.js';
import type { GenerationSnapshot } from './generation-events.js';
import { EventsService, type SubscribeRequest, subscriptionId } from './subscriptions.js';
import { decodeCursor } from './watch-state.js';
import { signatureHeader, type WebhookTransport } from './webhook-delivery.js';

const SECRET = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
const NEW_SECRET = `whsec_${Buffer.alloc(32, 2).toString('base64')}`;
const URL_A = 'https://chatgpt.example/events/a';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T0 = Date.parse('2026-12-09T12:00:00.000Z');

type Headers = {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
  'X-MCP-Subscription-Id': string;
};
type Delivery = { headers: Headers; body: Record<string, unknown>; raw: string };

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no item ${index}`);
  return item;
}

/** A ChatGPT callback that echoes challenges, and an API whose generations a test edits. */
function harness(options: { status?: () => number } = {}) {
  let now = T0;
  const generations = new Map<string, GenerationSnapshot>();
  const batches = new Map<string, Record<string, unknown>>();
  const deliveries: Delivery[] = [];
  const verifications: string[] = [];
  const tokens: string[] = [];
  const organizations: (string | undefined)[] = [];
  const cursors: (string | undefined)[] = [];
  let refuse: number | undefined;
  const transport: WebhookTransport = async ({ headers: sent, body }) => {
    const headers = sent as Headers;
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.type === 'verification') {
      verifications.push(headers['X-MCP-Subscription-Id']);
      return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
    }
    deliveries.push({ headers, body: parsed, raw: body });
    return { status: options.status?.() ?? 200, body: '' };
  };
  const apiFor = (token: string, organization?: string): HttpClient => ({
    async request(_method, path, request) {
      tokens.push(token);
      organizations.push(organization);
      if (refuse) throw new ApiRequestError('refused', refuse);
      if (path === '/v2/generations') {
        const project = request?.query?.projectId;
        const after = request?.query?.cursor;
        cursors.push(after);
        const sorted = [...generations.values()]
          .filter((g) => !project || g.projectId === project)
          .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''));
        const start = after ? sorted.findIndex((g) => g.id === after) + 1 : 0;
        return sorted.slice(start, start + Number(request?.query?.limit ?? 50));
      }
      if (path === '/v2/batch') return [...batches.values()];
      if (path.startsWith('/v2/batch/')) {
        const batch = batches.get(path.split('/').pop() ?? '');
        if (!batch) throw new ApiRequestError('not found', 404);
        return batch;
      }
      const found = generations.get(path.split('/').pop() ?? '');
      if (!found) throw new ApiRequestError('not found', 404);
      return found;
    },
  });
  const service = new EventsService({
    baseUrl: 'https://api.example',
    transport,
    apiFor,
    now: () => now,
    sleep: async () => {},
  });
  const put = (
    n: number,
    status: string,
    createdOffset = 0,
    extra: Partial<GenerationSnapshot> = {},
  ) =>
    generations.set(id(n), {
      id: id(n),
      status,
      createdAt: new Date(T0 + createdOffset).toISOString(),
      model: 'lipsync-2',
      outputUrl: status === 'COMPLETED' ? `https://cdn.example/${n}.mp4` : null,
      ...extra,
    });
  const putBatch = (n: number, status: string, createdOffset = 0) =>
    batches.set(id(n), {
      id: id(n),
      status,
      created_at: new Date(T0 + createdOffset).toISOString(),
      metrics: { total_generations: 3, success_count: 2, failed_count: 1, pending_count: 0 },
      outputUrl: status === 'COMPLETED' ? `https://cdn.example/batch-${n}.jsonl` : '',
    });
  const request = (overrides: Partial<SubscribeRequest> = {}): SubscribeRequest => ({
    owner: 'owner-1',
    token: 'token-1',
    tokenExpiresAt: Math.floor(T0 / 1000) + 3600,
    name: 'generation.completed',
    arguments: {},
    url: URL_A,
    secret: SECRET,
    ...overrides,
  });
  const advance = async (ms = 15_000) => {
    now += ms;
    await service.tick();
  };
  return {
    service,
    put,
    putBatch,
    request,
    advance,
    deliveries,
    verifications,
    tokens,
    organizations,
    cursors,
    refuse: (status?: number) => {
      refuse = status;
    },
  };
}

describe('EventsService', () => {
  it('verifies the callback, then announces a generation that was running when subscribed', async () => {
    const h = harness();
    h.put(1, 'PROCESSING', -60_000);
    h.put(2, 'COMPLETED', -120_000);
    const result = await h.service.subscribe(h.request());
    expect(result.id).toBe(subscriptionId('owner-1', URL_A, 'generation.completed', {}));
    expect(h.verifications).toEqual([result.id]);
    expect(result.truncated).toBe(false);

    await h.service.tick();
    expect(h.deliveries).toEqual([]);
    h.put(1, 'COMPLETED', -60_000);
    await h.advance();

    expect(h.deliveries).toHaveLength(1);
    const delivery = nth(h.deliveries, 0);
    expect(delivery.body).toMatchObject({
      name: 'generation.completed',
      data: {
        generation_id: id(1),
        status: 'COMPLETED',
        output_url: 'https://cdn.example/1.mp4',
        error: null,
      },
    });
    expect(delivery.headers['webhook-id']).toBe(delivery.body.eventId);
    expect(delivery.headers['X-MCP-Subscription-Id']).toBe(result.id);
    expect(delivery.headers['webhook-signature']).toBe(
      signatureHeader(
        [SECRET],
        delivery.headers['webhook-id'],
        Number(delivery.headers['webhook-timestamp']),
        delivery.raw,
      ),
    );

    await h.advance();
    expect(h.deliveries).toHaveLength(1);
  });

  it('is idempotent: a refresh keeps one subscription, skips re-verifying and takes the new token', async () => {
    const h = harness();
    const first = await h.service.subscribe(h.request());
    const again = await h.service.subscribe(h.request({ token: 'token-2', secret: NEW_SECRET }));
    const readsBefore = h.tokens.length;
    expect(again.id).toBe(first.id);
    expect(h.service.size).toBe(1);
    expect(h.verifications).toHaveLength(1);

    h.put(3, 'PROCESSING', 1_000);
    await h.service.tick();
    h.put(3, 'FAILED', 1_000, { error: 'No face detected', errorCode: 'no_face' });
    await h.advance();
    expect(h.tokens.slice(readsBefore).every((token) => token === 'token-2')).toBe(true);
    // During the rotation overlap both secrets sign.
    expect(nth(h.deliveries, 0).headers['webhook-signature'].split(' ')).toHaveLength(2);
    expect(nth(h.deliveries, 0).body.data).toMatchObject({
      status: 'FAILED',
      error_code: 'no_face',
    });
  });

  it('asks for a refresh before the access token expires', async () => {
    const h = harness();
    const result = await h.service.subscribe(
      h.request({ tokenExpiresAt: Math.floor(T0 / 1000) + 20 * 60, ttlMs: null }),
    );
    expect(Date.parse(result.refreshBefore)).toBe(T0 + 15 * 60_000);
  });

  it('resumes from the cursor after a restart, without losing a generation in flight', async () => {
    const before = harness();
    before.put(1, 'PROCESSING', -60_000);
    await before.service.subscribe(before.request());
    await before.service.tick();
    const cursor = (await before.service.subscribe(before.request())).cursor;

    const after = harness();
    after.put(1, 'COMPLETED', -60_000);
    after.put(2, 'COMPLETED', -600_000);
    const resumed = await after.service.subscribe(after.request({ cursor }));
    expect(resumed.truncated).toBe(false);
    await after.service.tick();
    expect(
      after.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toEqual([id(1)]);
  });

  it('reports a cursor it cannot read as truncated', async () => {
    const h = harness();
    expect((await h.service.subscribe(h.request({ cursor: 'garbage' }))).truncated).toBe(true);
  });

  it('watches one named generation, even if it already finished', async () => {
    const h = harness();
    h.put(5, 'COMPLETED', -600_000);
    h.put(6, 'COMPLETED', 1_000);
    await h.service.subscribe(h.request({ arguments: { generation_id: id(5) } }));
    await h.service.tick();
    expect(
      h.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toEqual([id(5)]);
  });

  it('filters to a project', async () => {
    const h = harness();
    const project = id(100);
    await h.service.subscribe(h.request({ arguments: { project_id: project } }));
    await h.service.tick();
    h.put(7, 'COMPLETED', 1_000, { projectId: id(101) });
    h.put(8, 'COMPLETED', 1_000, { projectId: project });
    await h.advance();
    expect(
      h.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toEqual([id(8)]);
  });

  it('pauses when the API refuses the token, until a refresh', async () => {
    const h = harness();
    await h.service.subscribe(h.request());
    await h.service.tick();
    h.refuse(401);
    await h.advance();
    const reads = h.tokens.length;
    h.refuse(undefined);
    await h.advance();
    expect(h.tokens).toHaveLength(reads);
    await h.service.subscribe(h.request({ token: 'token-3' }));
    await h.advance();
    expect(h.tokens.at(-1)).toBe('token-3');
  });

  it('drops a subscription the callback answers 410 for', async () => {
    const h = harness({ status: () => 410 });
    await h.service.subscribe(h.request());
    await h.service.tick();
    h.put(9, 'COMPLETED', 1_000);
    await h.advance();
    expect(h.service.size).toBe(0);
  });

  it('retries a failed delivery with the same event id, then stops', async () => {
    const h = harness({ status: () => 503 });
    await h.service.subscribe(h.request());
    await h.service.tick();
    h.put(10, 'COMPLETED', 1_000);
    await h.advance();
    expect(h.deliveries).toHaveLength(4);
    expect(new Set(h.deliveries.map((d) => d.body.eventId)).size).toBe(1);
  });

  it('expires a subscription that is never refreshed', async () => {
    const h = harness();
    await h.service.subscribe(h.request());
    await h.advance(2 * 60 * 60_000);
    expect(h.service.size).toBe(0);
  });

  it('unsubscribes idempotently', async () => {
    const h = harness();
    await h.service.subscribe(h.request());
    h.service.unsubscribe('owner-1', 'generation.completed', {}, URL_A);
    h.service.unsubscribe('owner-1', 'generation.completed', {}, URL_A);
    expect(h.service.size).toBe(0);
  });

  it('limits subscriptions per account', async () => {
    const h = harness();
    for (let n = 0; n < 10; n += 1) {
      await h.service.subscribe(h.request({ arguments: { generation_id: id(n) } }));
    }
    await expect(
      h.service.subscribe(h.request({ arguments: { generation_id: id(99) } })),
    ).rejects.toThrow(/At most 10/);
    await expect(
      h.service.subscribe(h.request({ owner: 'owner-2', arguments: { generation_id: id(99) } })),
    ).resolves.toBeDefined();
  });

  it('announces a batch that was running when subscribed, with its counts', async () => {
    const h = harness();
    h.putBatch(20, 'JOBS_CREATED', -60_000);
    h.putBatch(21, 'COMPLETED', -600_000);
    await h.service.subscribe(h.request({ name: 'batch.completed' }));
    await h.service.tick();
    expect(h.deliveries).toEqual([]);
    h.putBatch(20, 'COMPLETED', -60_000);
    await h.advance();
    expect(h.deliveries.map((d) => d.body)).toEqual([
      expect.objectContaining({
        name: 'batch.completed',
        data: {
          batch_id: id(20),
          status: 'COMPLETED',
          total_generations: 3,
          success_count: 2,
          failed_count: 1,
          output_url: 'https://cdn.example/batch-20.jsonl',
          created_at: new Date(T0 - 60_000).toISOString(),
        },
      }),
    ]);
  });

  it('watches one named batch, and keeps generation and batch subscriptions apart', async () => {
    const h = harness();
    h.putBatch(22, 'FAILED', -600_000);
    h.put(23, 'PROCESSING', 1_000);
    await h.service.subscribe(
      h.request({ name: 'batch.completed', arguments: { batch_id: id(22) } }),
    );
    await h.service.subscribe(h.request());
    await h.service.tick();
    h.put(23, 'COMPLETED', 1_000);
    await h.advance();
    expect(
      h.deliveries.map((d) => [d.body.name, (d.body.data as { status: string }).status]),
    ).toEqual([
      ['batch.completed', 'FAILED'],
      ['generation.completed', 'COMPLETED'],
    ]);
    expect(h.service.size).toBe(2);
  });

  it('answers subscribe with a cursor that already lists what is running', async () => {
    const before = harness();
    before.put(30, 'PROCESSING', -60_000);
    const { cursor } = await before.service.subscribe(before.request());

    const after = harness();
    after.put(30, 'COMPLETED', -60_000);
    await after.service.subscribe(after.request({ cursor }));
    await after.service.tick();
    expect(
      after.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toEqual([id(30)]);
  });

  it('keeps later announcements pending in each delivered cursor', async () => {
    const h = harness();
    h.put(31, 'PROCESSING', -60_000);
    h.put(32, 'PROCESSING', -50_000);
    await h.service.subscribe(h.request());
    h.put(31, 'COMPLETED', -60_000);
    h.put(32, 'COMPLETED', -50_000);
    await h.service.tick();
    expect(h.deliveries).toHaveLength(2);
    const firstCursor = nth(h.deliveries, 0).body.cursor as string;
    const second = (nth(h.deliveries, 1).body.data as { generation_id: string }).generation_id;

    // A restart after only the first delivery: the second is announced again.
    const after = harness();
    after.put(31, 'COMPLETED', -60_000);
    after.put(32, 'COMPLETED', -50_000);
    await after.service.subscribe(after.request({ cursor: firstCursor }));
    await after.service.tick();
    expect(
      after.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toEqual([second]);
  });

  it('pages back when more generations than one page started between reads', async () => {
    const h = harness();
    await h.service.subscribe(h.request());
    await h.service.tick();
    for (let n = 100; n < 160; n += 1) h.put(n, 'COMPLETED', 1_000 + n);
    await h.advance();
    expect(h.deliveries).toHaveLength(60);
    expect(h.cursors.filter(Boolean)).toHaveLength(1);
  });

  it('polls in the organization the conversation chose', async () => {
    const h = harness();
    await h.service.subscribe(h.request({ organizationId: 'org-2' }));
    await h.service.tick();
    expect(h.organizations.every((organization) => organization === 'org-2')).toBe(true);
  });

  it('holds a project filter for a named generation too', async () => {
    const h = harness();
    h.put(40, 'COMPLETED', 0, { projectId: id(101) });
    await h.service.subscribe(
      h.request({ arguments: { generation_id: id(40), project_id: id(100) } }),
    );
    await h.service.tick();
    expect(h.deliveries).toEqual([]);
  });

  it('reads every pending generation in turn, not only the first ten', async () => {
    const h = harness();
    for (let n = 200; n < 212; n += 1) h.put(n, 'PROCESSING', -600_000 + n);
    await h.service.subscribe(h.request());
    // More newer work than the five pages a poll reads pushes all twelve out of the list.
    for (let n = 300; n < 570; n += 1) h.put(n, 'PROCESSING', 1_000 + n);
    await h.service.tick();
    h.put(211, 'COMPLETED', -600_000 + 211);
    for (let poll = 0; poll < 3; poll += 1) await h.advance();
    expect(
      h.deliveries.map((d) => (d.body.data as { generation_id: string }).generation_id),
    ).toContain(id(211));
  });

  it('does not let concurrent subscribes pass the per-account limit', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 11 }, (_, n) =>
        h.service.subscribe(h.request({ arguments: { generation_id: id(500 + n) } })),
      ),
    );
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(h.service.size).toBe(10);
  });

  it('sends cursors it accepts back, even when one read finishes over a hundred jobs', async () => {
    const h = harness();
    await h.service.subscribe(h.request());
    await h.service.tick();
    for (let n = 600; n < 702; n += 1) h.put(n, 'COMPLETED', 1_000 + n);
    await h.advance();
    expect(h.deliveries).toHaveLength(102);
    const firstCursor = nth(h.deliveries, 0).body.cursor as string;
    expect(decodeCursor(firstCursor)?.pending).toHaveLength(101);

    // A restart right after the first delivery announces the other 101.
    const after = harness();
    for (let n = 600; n < 702; n += 1) after.put(n, 'COMPLETED', 1_000 + n);
    const resumed = await after.service.subscribe(after.request({ cursor: firstCursor }));
    expect(resumed.truncated).toBe(false);
    for (let poll = 0; poll < 12; poll += 1) await after.advance();
    expect(after.deliveries).toHaveLength(101);
  });

  it('never polls while subscribe is still doing the first read', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const service = new EventsService({
      baseUrl: 'https://api.example',
      transport: async ({ body }) => {
        const parsed = JSON.parse(body) as { challenge?: string };
        return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
      },
      apiFor: () => ({
        async request() {
          reads += 1;
          await gate;
          return [];
        },
      }),
      now: () => T0,
    });
    const subscribing = service.subscribe({
      owner: 'owner-1',
      token: 'token-1',
      name: 'generation.completed',
      arguments: {},
      url: URL_A,
      secret: SECRET,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const ticking = service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
    release();
    await ticking;
    expect((await subscribing).cursor).toBeDefined();
  });
});
