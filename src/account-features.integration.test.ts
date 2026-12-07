import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { afterEach, describe, expect, it } from 'vitest';
import { runWithAuth } from './auth/async-context.js';
import { HttpSession } from './http-session.js';
import { createMcpServerFactory, createSyncMcpServer } from './server.js';
import { descriptorSpec } from './test-fixtures/descriptor-spec.js';
import { asyncRequestListener } from './test-fixtures/request-listener.js';

// Feature-gated tools are listed only to accounts whose GET /v2/account features name
// them, over stdio and per hosted session; so is lipsync_create's shots input.
const GATED = [
  'scenes_detect',
  'stems_separate',
  'faces_detect',
  'faces_get',
  'faces_get-timeline',
];
const ALL_FEATURES = [
  'scene_detection',
  'stem_separation',
  'face_validation',
  'lipsync_planning',
  'multispeaker',
];
type Account = { status?: number; body: unknown };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const pending = cleanups.splice(0);
  while (pending.length > 0) await pending.pop()!();
});

/** A stub API whose /v2/account answer depends on the caller's Authorization header. */
async function stubApi(
  account: (auth: string | undefined) => Account,
  spec: object = { openapi: '3.0.0', paths: {} },
) {
  const accountReads: (string | undefined)[] = [];
  const upstream = createServer(
    asyncRequestListener(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api-json') return void res.end(JSON.stringify(spec));
      if (req.url !== '/v2/account') {
        res.statusCode = 404;
        return void res.end(JSON.stringify({ message: 'Not Found', statusCode: 404 }));
      }
      accountReads.push(req.headers.authorization);
      const answer = account(req.headers.authorization);
      res.statusCode = answer.status ?? 200;
      res.end(JSON.stringify(answer.body));
    }),
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  cleanups.push(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  return { accountReads, baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` };
}

const withFeatures = (features: string[]): Account => ({
  body: { plan: { id: 'pro', name: 'Pro' }, features },
});
const gatedNames = async (client: Client) =>
  (await client.listTools()).tools.map((tool) => tool.name).filter((name) => GATED.includes(name));
const GATED_INPUTS = ['shots', 'speakers', 'allowOverlappingFaces'];
const gatedInputs = (names: string[]) => names.filter((name) => GATED_INPUTS.includes(name));
const lipsyncInputs = async (client: Client) =>
  Object.keys(
    (await client.listTools()).tools.find((tool) => tool.name === 'lipsync_create')?.inputSchema
      .properties ?? {},
  );

async function stdio(account: (auth: string | undefined) => Account, spec?: object) {
  const api = await stubApi(account, spec);
  const server = await createSyncMcpServer({
    apiKey: 'test-key',
    baseUrl: api.baseUrl,
    transport: 'stdio',
    port: 0,
  });
  cleanups.push(() => server.close());
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'claude-code', version: '1.0.0' });
  cleanups.push(() => client.close());
  await client.connect(ct);
  return { client, accountReads: api.accountReads };
}

describe('feature-gated tools over stdio', () => {
  it('lists each tool when the account has its feature, reading features once', async () => {
    const { client, accountReads } = await stdio(() => withFeatures(ALL_FEATURES));
    const tools = (await client.listTools()).tools;
    const inputs = Object.fromEntries(
      tools
        .filter((tool) => GATED.includes(tool.name))
        .map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]),
    );
    expect(inputs).toEqual({
      scenes_detect: ['assetId', 'wait'],
      stems_separate: ['assetId', 'wait'],
      faces_detect: ['assetId', 'wait'],
      faces_get: ['assetId', 'frame', 'startFrame', 'endFrame'],
      'faces_get-timeline': ['assetId'],
    });
    for (const tool of tools.filter((candidate) => GATED.includes(candidate.name))) {
      expect(tool.inputSchema.required).toEqual(['assetId']);
      // tool-parameter-descriptions.test.ts lists no gated tool, so check the faces_* inputs.
      if (tool.name.startsWith('faces_'))
        for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {}))
          expect((schema as { description?: string }).description, name).toBeTruthy();
      expect(tool.annotations).toMatchObject({
        readOnlyHint: !['scenes_detect', 'stems_separate', 'faces_detect'].includes(tool.name),
        destructiveHint: false,
      });
    }
    const shots = tools.find((tool) => tool.name === 'lipsync_create')?.inputSchema.properties
      ?.shots as { description?: string } | undefined;
    expect(shots?.description).toContain('faces_get-timeline');
    expect(await gatedNames(client)).toEqual(GATED);
    expect(accountReads).toHaveLength(1);
  });

  it.each([
    [['scene_detection'], ['scenes_detect']],
    [['stem_separation'], ['stems_separate']],
    [['face_validation'], ['faces_detect', 'faces_get', 'faces_get-timeline']],
    [['lipsync_planning'], []],
    [['multispeaker'], []],
    [['face_detection'], []],
    [[], []],
  ])('with features %j lists %j', async (features, listed) => {
    const { client } = await stdio(() => withFeatures(features));
    expect(await gatedNames(client)).toEqual(listed);
    const inputs = await lipsyncInputs(client);
    expect(inputs.includes('shots')).toBe(features.includes('lipsync_planning'));
    for (const name of ['speakers', 'allowOverlappingFaces'])
      expect(inputs.includes(name), name).toBe(features.includes('multispeaker'));
  });

  it('lists the translation preview transcript input only with dubbing_transcript', async () => {
    const inputs = async (features: string[]) => {
      const { client } = await stdio(() => withFeatures(features), descriptorSpec);
      const tool = (await client.listTools()).tools.find(
        (candidate) => candidate.name === 'translation-previews_create',
      );
      return Object.keys(tool?.inputSchema.properties ?? {});
    };
    const without = await inputs(ALL_FEATURES);
    expect(without).toContain('audioAssetId');
    expect(without).not.toContain('transcript');
    const withFeature = await inputs(['dubbing_transcript']);
    expect(withFeature).toContain('transcript');
    expect(withFeature.filter((name) => name !== 'transcript')).toEqual(without);
  });

  it('lists the shot review tools only with lipsync_planning', async () => {
    const listed = async (features: string[]) => {
      const { client } = await stdio(() => withFeatures(features));
      return (await client.listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('shots_'));
    };
    expect(await listed(['lipsync_planning'])).toEqual(['shots_regenerate', 'shots_splice']);
    expect(await listed(['scene_detection', 'face_validation'])).toEqual([]);
  });

  it.each([
    ['an older API without the field', { body: { plan: { id: 'pro', name: 'Pro' } } }],
    ['a malformed field', { body: { features: 'scene_detection' } }],
  ])('hides them for %s, and keeps that answer', async (_case, answer) => {
    const { client, accountReads } = await stdio(() => answer);
    expect(await gatedNames(client)).toEqual([]);
    expect(await gatedNames(client)).toEqual([]);
    expect(accountReads).toHaveLength(1);
  });

  it('hides them when the read fails, and reads again on the next list', async () => {
    let failing = true;
    const { client, accountReads } = await stdio(() =>
      failing
        ? { status: 500, body: { message: 'Internal server error' } }
        : withFeatures(ALL_FEATURES),
    );
    expect(await gatedNames(client)).toEqual([]);
    expect(await lipsyncInputs(client)).not.toContain('shots');
    failing = false;
    expect(await gatedNames(client)).toEqual(GATED);
    expect(await gatedNames(client)).toEqual(GATED);
    // One failed read per list until it answers, then one kept answer.
    expect(accountReads).toHaveLength(3);
  });

  it('does not read features when the toolset leaves the tools out', async () => {
    const api = await stubApi(() => withFeatures(['scene_detection', 'stem_separation']));
    const server = await createSyncMcpServer({
      apiKey: 'test-key',
      baseUrl: api.baseUrl,
      transport: 'stdio',
      port: 0,
      toolsets: ['voices'],
    });
    cleanups.push(() => server.close());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'claude-code', version: '1.0.0' });
    cleanups.push(() => client.close());
    await client.connect(ct);
    expect(await gatedNames(client)).toEqual([]);
    expect(api.accountReads).toEqual([]);
  });
});

describe('feature-gated tools on the hosted server', () => {
  const FEATURES: Record<string, string[]> = {
    'Bearer token-both': ALL_FEATURES,
    'Bearer token-scenes': ['scene_detection'],
    'Bearer token-none': [],
  };

  /** One hosted MCP session over Streamable HTTP, authenticated as `token`. */
  async function hostedSession(
    factory: Awaited<ReturnType<typeof createMcpServerFactory>>,
    clientName: string,
    token: string,
  ) {
    const session = new HttpSession(clientName, factory.createServer, () => {});
    cleanups.push(() => session.close());
    const id = randomUUID();
    const app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use(express.json());
    app.all('/mcp', async (req, res) => {
      const initialize = req.body?.method === 'initialize';
      if (initialize) res.setHeader('Mcp-Session-Id', id);
      await runWithAuth(token, clientName, () => session.handleRequest(req, res, initialize));
    });
    const http = app.listen(0, '127.0.0.1');
    await once(http, 'listening');
    cleanups.push(async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    const client = new Client({ name: clientName, version: '1.0.0' });
    cleanups.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`),
      ),
    );
    return client;
  }

  it('lists them per account, reading each session’s features once, never for ChatGPT', async () => {
    const api = await stubApi((auth) => withFeatures(FEATURES[auth ?? ''] ?? []));
    const factory = await createMcpServerFactory({
      baseUrl: api.baseUrl,
      transport: 'http',
      port: 0,
    });

    const both = await hostedSession(factory, 'claude-ai', 'token-both');
    const scenes = await hostedSession(factory, 'claude-ai', 'token-scenes');
    const none = await hostedSession(factory, 'claude-ai', 'token-none');
    // Sessions share one descriptor catalog per profile; visibility still follows the account.
    expect(await gatedNames(both)).toEqual(GATED);
    expect(await gatedNames(scenes)).toEqual(['scenes_detect']);
    expect(await gatedNames(none)).toEqual([]);
    expect(gatedInputs(await lipsyncInputs(both))).toEqual(GATED_INPUTS);
    expect(gatedInputs(await lipsyncInputs(scenes))).toEqual([]);
    expect(await gatedNames(both)).toEqual(GATED);
    expect(api.accountReads).toEqual([
      'Bearer token-both',
      'Bearer token-scenes',
      'Bearer token-none',
    ]);

    const codex = await hostedSession(factory, 'openai-mcp (Codex)', 'token-both');
    expect(await gatedNames(codex)).toEqual(GATED);
    // App profiles also list lipsync_create under its old name, create-lipsync.
    const codexNone = await hostedSession(factory, 'openai-mcp (Codex)', 'token-none');
    const inputs = (await codexNone.listTools()).tools
      .filter((tool) => ['lipsync_create', 'create-lipsync'].includes(tool.name))
      .map((tool) => gatedInputs(Object.keys(tool.inputSchema.properties ?? {})));
    expect(inputs).toEqual([[], []]);
    // With every feature both names list them: the old name is the same tool.
    const codexInputs = Object.fromEntries(
      (await codex.listTools()).tools
        .filter((tool) => ['lipsync_create', 'create-lipsync'].includes(tool.name))
        .map((tool) => [tool.name, gatedInputs(Object.keys(tool.inputSchema.properties ?? {}))]),
    );
    expect(codexInputs).toEqual({ lipsync_create: GATED_INPUTS, 'create-lipsync': GATED_INPUTS });

    // ChatGPT lists neither gated tools nor gated inputs, so it never reads features.
    const chatgpt = await hostedSession(factory, 'openai-mcp', 'token-both');
    expect(await gatedNames(chatgpt)).toEqual([]);
    expect(gatedInputs(await lipsyncInputs(chatgpt))).toEqual([]);
    expect(api.accountReads).toHaveLength(5);
  });

  it('lists the face timeline and people tools with face_validation alone', async () => {
    const api = await stubApi(() => withFeatures(['face_validation']));
    const factory = await createMcpServerFactory({
      baseUrl: api.baseUrl,
      transport: 'http',
      port: 0,
    });
    const client = await hostedSession(factory, 'claude-ai', 'token-faces');
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['faces_get-timeline', 'faces_get-people']));
    expect(names.filter((name) => name.startsWith('shots_'))).toEqual([]);
  });

  it('hides them when the account read fails', async () => {
    const api = await stubApi(() => ({ status: 503, body: { message: 'Service Unavailable' } }));
    const factory = await createMcpServerFactory({
      baseUrl: api.baseUrl,
      transport: 'http',
      port: 0,
    });
    const client = await hostedSession(factory, 'claude-ai', 'token-both');
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('lipsync_create');
    expect(names.filter((name) => GATED.includes(name))).toEqual([]);
  });
});

// OpenAI's tool-schema converter drops prefixItems, so a tuple with items: false
// leaves an agent only the empty array (Codex sent invalid coordinates 67 times in
// a week, CRAFT-8195). Fixed-length lists are plain arrays with minItems and maxItems.
it('lists no tuple schema an agent cannot fill', async () => {
  const { client } = await stdio(() => withFeatures(ALL_FEATURES), descriptorSpec);
  const tools = (await client.listTools()).tools;
  const tuples = tools.filter((tool) => {
    const schema = JSON.stringify(tool.inputSchema);
    return schema.includes('"prefixItems"') || schema.includes('"items":false');
  });
  expect(tuples.map((tool) => tool.name)).toEqual([]);
  const options = tools.find((tool) => tool.name === 'lipsync_create')?.inputSchema.properties
    ?.options as { properties: Record<string, { anyOf: Array<Record<string, unknown>> }> };
  const pick = options.properties.active_speaker_detection?.anyOf.find(
    (choice) => choice.type === 'object',
  ) as { properties: Record<string, unknown> };
  expect(pick.properties.coordinates).toMatchObject({
    type: 'array',
    items: { type: 'number' },
    minItems: 2,
    maxItems: 2,
  });
});
