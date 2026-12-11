import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, expect, it, vi } from 'vitest';
import { runWithAuth } from './auth/async-context.js';
import { loadChatgptApp } from './chatgpt-app.js';
import type { SyncMcpConfig } from './config.js';
import { createMcpServerFactory } from './server.js';
import { renamedToolNotice } from './tool-names.js';
import { UPLOAD_WIDGET_URI } from './tools/upload-widget.js';

const html = '<!doctype html><html><body>Sync release fixture</body></html>';
const digest = createHash('sha256').update(html).digest('hex');
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function releaseConfig(initialProjects = false, manifestConnectDomains?: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'sync-chatgpt-release-'));
  directories.push(directory);
  await writeFile(join(directory, 'app.html'), html);
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      version: 1,
      file: 'app.html',
      sha256: digest,
      ...(initialProjects ? { initialProjectsVersion: 1 } : {}),
      ...(manifestConnectDomains ? { connectDomains: manifestConnectDomains } : {}),
    }),
  );
  vi.stubGlobal('fetch', async () => Response.json({ openapi: '3.0.0', paths: {} }));
  return {
    baseUrl: 'https://api.fixture.invalid',
    transport: 'http',
    port: 0,
    chatgptApp: {
      directory,
      domain: 'https://sync.fixture.invalid',
      resourceDomains: ['https://media.fixture.invalid'],
      connectDomains: ['https://uploads.fixture.invalid'],
    },
  } satisfies SyncMcpConfig;
}

it.each(['chatgpt', 'openai-mcp', 'openai-mcp (Codex)'])(
  'opens a verified release for %s through the real MCP tool and resource protocol',
  async (name) => {
    const factory = await createMcpServerFactory(await releaseConfig());
    const server = factory.createServer();
    const client = new Client({ name, version: 'fixture' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      const tool = tools.find((entry) => entry.name === 'sync-app_open');
      expect((await client.listResources()).resources.map((resource) => resource.uri)).toContain(
        `ui://sync/app-${digest}.html`,
      );
      const create = tools.find((entry) => entry.name === 'lipsync_create');
      expect(create?._meta).toMatchObject({ ui: { visibility: ['model', 'app'] } });
      expect(tools.map((entry) => entry.name)).toContain('assets_upload');
      expect(tools.map((entry) => entry.name)).toContain('assets_open-upload-widget');
      for (const field of ['video', 'image', 'audio']) {
        expect(create?.inputSchema.properties).toHaveProperty(field);
      }
      expect((await client.listResources()).resources.map((resource) => resource.uri)).toContain(
        UPLOAD_WIDGET_URI,
      );
      expect(
        (await client.callTool({ name: 'assets_open-upload-widget', arguments: {} })).isError,
      ).not.toBe(true);
      expect((await client.readResource({ uri: UPLOAD_WIDGET_URI })).contents).toHaveLength(1);
      expect(
        (await client.callTool({ name: 'lipsync_create', arguments: { video: {} } })).isError,
      ).toBe(true);
      expect(tool?._meta).toMatchObject({
        ui: { resourceUri: `ui://sync/app-${digest}.html` },
        'openai/outputTemplate': `ui://sync/app-${digest}.html`,
        'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
      });
      expect(await client.callTool({ name: 'sync-app_open', arguments: {} })).toMatchObject({
        structuredContent: { requested: true, renderStatus: 'awaiting_client' },
      });
      // Both earlier names stay callable, unlisted, and name the current tool.
      const names = tools.map((entry) => entry.name);
      for (const legacy of ['app_open', 'open-sync-app']) {
        expect(names).not.toContain(legacy);
        const opened = await client.callTool({ name: legacy, arguments: {} });
        expect(opened.structuredContent).toEqual({
          requested: true,
          renderStatus: 'awaiting_client',
        });
        expect((opened.content as { text: string }[]).at(-1)?.text).toBe(
          renamedToolNotice(legacy, 'sync-app_open'),
        );
      }
      const resource = await client.readResource({ uri: `ui://sync/app-${digest}.html` });
      expect(resource.contents).toEqual([
        expect.objectContaining({
          text: html,
          mimeType: 'text/html;profile=mcp-app',
          _meta: expect.objectContaining({
            'openai/widgetCSP': {
              connect_domains: ['https://uploads.fixture.invalid'],
              resource_domains: ['https://media.fixture.invalid', 'blob:', 'data:'],
            },
            'openai/widgetDomain': 'https://sync.fixture.invalid',
            ui: {
              domain: 'https://sync.fixture.invalid',
              prefersBorder: true,
              permissions: { camera: {}, microphone: {} },
              csp: {
                connectDomains: ['https://uploads.fixture.invalid'],
                resourceDomains: ['https://media.fixture.invalid', 'blob:', 'data:'],
              },
            },
          }),
        }),
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it.each(['openai-mcp', 'openai-mcp (Codex)'])(
  'creates from saved media through an app-callable descriptor without file parameters in %s',
  async (name) => {
    const config = await releaseConfig();
    const requests: { path: string; body: unknown; key: string | null }[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/v2/projects/project-1') return Response.json({ id: 'project-1' });
      if (path === '/v2/generate') {
        requests.push({
          path,
          body: JSON.parse(typeof init?.body === 'string' ? init.body : JSON.stringify(init?.body)),
          key: new Headers(init?.headers).get('Idempotency-Key'),
        });
        return Response.json({ id: 'generation-1', status: 'PENDING' });
      }
      return Response.json({ openapi: '3.0.0', paths: {} });
    });
    const factory = await createMcpServerFactory(config);
    const server = factory.createServer();
    const client = new Client({ name, version: 'fixture' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      const { tools } = await client.listTools();
      const appTool = tools.find((tool) => tool.name === 'lipsync_create-from-assets');
      expect(appTool).toBeDefined();
      // The host refuses iframe calls to any tool carrying fileParams, even
      // when this particular request contains only asset IDs.
      expect(appTool?._meta?.['openai/fileParams']).toBeUndefined();
      expect(appTool?._meta?.ui).toMatchObject({ visibility: ['app'] });
      expect(appTool?._meta?.['openai/widgetAccessible']).toBe(true);
      for (const field of ['video', 'image', 'audio', 'videoUrl', 'imageUrl', 'audioUrl']) {
        expect(appTool?.inputSchema.properties).not.toHaveProperty(field);
      }
      // Model-initiated attachment handling remains available independently.
      expect(
        tools.find((tool) => tool.name === 'lipsync_create')?._meta?.['openai/fileParams'],
      ).toEqual(['video', 'image', 'audio']);
      for (const [args, correction] of [
        [{ videoAssetId: 'video-1' }, 'audioAssetId'],
        [{ audioAssetId: 'audio-1' }, 'videoAssetId'],
      ] as const) {
        const rejected = await client.callTool({
          name: 'lipsync_create-from-assets',
          arguments: args,
        });
        expect(rejected.isError).toBe(true);
        expect(JSON.stringify(rejected.content)).toContain(correction);
      }
      expect(requests).toEqual([]);
      const result = await client.callTool({
        name: 'lipsync_create-from-assets',
        arguments: {
          projectId: 'project-1',
          videoAssetId: 'video-1',
          audioAssetId: 'audio-1',
          idempotencyKey: 'one-user-action',
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ id: 'generation-1' });
      expect(requests).toEqual([
        {
          path: '/v2/generate',
          key: 'one-user-action',
          body: {
            model: 'sync-3',
            projectId: 'project-1',
            input: [
              { type: 'video', assetId: 'video-1' },
              { type: 'audio', assetId: 'audio-1' },
            ],
          },
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it('rejects a release whose HTML does not match its manifest', async () => {
  const config = await releaseConfig();
  await writeFile(join(config.chatgptApp.directory, 'app.html'), '<html>changed bytes</html>');
  await expect(createMcpServerFactory(config)).rejects.toThrow('SHA256');
});

it('allows a release the origins its manifest declares, beside the configured ones', async () => {
  const config = await releaseConfig(false, [
    'https://o1.ingest.us.sentry.io',
    'https://uploads.fixture.invalid',
  ]);
  const app = await loadChatgptApp(config.chatgptApp);
  const connect = ['https://uploads.fixture.invalid', 'https://o1.ingest.us.sentry.io'];
  expect(app?.metadata._meta).toMatchObject({
    ui: { csp: { connectDomains: connect } },
    'openai/widgetCSP': { connect_domains: connect },
  });
});

it('rejects a release manifest that declares a wildcard connect origin', async () => {
  const config = await releaseConfig(false, ['https://*.ingest.sentry.io']);
  await expect(createMcpServerFactory(config)).rejects.toThrow('exact HTTPS origin');
});

it('rejects wildcard media origins before exposing the app', async () => {
  const config = await releaseConfig();
  config.chatgptApp.resourceDomains = ['https://*.fixture.invalid'];
  await expect(createMcpServerFactory(config)).rejects.toThrow('exact HTTPS origin');
});

it.each(['claude', 'unknown', 'openai-mcp (Codex).evil'])(
  'keeps the app unavailable for unsupported client %s',
  async (name) => {
    const factory = await createMcpServerFactory(await releaseConfig());
    const server = factory.createServer();
    const client = new Client({ name, version: 'fixture' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      expect((await client.listTools()).tools.map((entry) => entry.name)).not.toContain(
        'sync-app_open',
      );
      // Claude renders the cards, never the Studio app.
      expect((await client.listResources()).resources.map((resource) => resource.name)).toEqual(
        name === 'claude'
          ? [
              'sync-generation-status',
              'sync-card-quote',
              'sync-card-shots',
              'sync-card-jobs',
              'sync-card-translation',
              'sync-card-usage',
              'sync-card-voices',
              'sync-card-recent',
            ]
          : [],
      );
      for (const tool of ['sync-app_open', 'app_open', 'open-sync-app'])
        expect((await client.callTool({ name: tool, arguments: {} })).isError, tool).toBe(true);
      await expect(client.readResource({ uri: `ui://sync/app-${digest}.html` })).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it.each(['openai-mcp', 'openai-mcp (Codex)'])(
  'serves the exact previous bundle to cached descriptors for %s',
  async (name) => {
    const previous = await releaseConfig();
    const current = await releaseConfig();
    const newHtml = '<html>New release</html>';
    const newDigest = createHash('sha256').update(newHtml).digest('hex');
    await writeFile(join(current.chatgptApp.directory, 'app.html'), newHtml);
    await writeFile(
      join(current.chatgptApp.directory, 'manifest.json'),
      JSON.stringify({ version: 1, file: 'app.html', sha256: newDigest }),
    );
    const factory = await createMcpServerFactory({
      ...current,
      chatgptApp: { ...current.chatgptApp, previousDirectories: [previous.chatgptApp.directory] },
    });
    const server = factory.createServer();
    const client = new Client({ name, version: 'fixture' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      // Reproduce the real client: initialize, then read a cached URI without rediscovery.
      const oldResource = await client.readResource({ uri: `ui://sync/app-${digest}.html` });
      expect(oldResource.contents[0]).toMatchObject({
        uri: `ui://sync/app-${digest}.html`,
        text: html,
      });
      const tools = await client.listTools();
      expect(tools.tools.find((t) => t.name === 'sync-app_open')?._meta?.ui).toMatchObject({
        resourceUri: `ui://sync/app-${newDigest}.html`,
      });
      expect(
        (await client.readResource({ uri: `ui://sync/app-${newDigest}.html` })).contents[0],
      ).toMatchObject({ text: newHtml });
      await expect(client.readResource({ uri: 'ui://sync/app-unknown.html' })).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it('rejects corrupted retained bundles rather than serving different bytes at an immutable URI', async () => {
  const previous = await releaseConfig();
  const current = await releaseConfig();
  await writeFile(join(previous.chatgptApp.directory, 'app.html'), '<html>tampered</html>');
  await expect(
    createMcpServerFactory({
      ...current,
      chatgptApp: { ...current.chatgptApp, previousDirectories: [previous.chatgptApp.directory] },
    }),
  ).rejects.toThrow('SHA256');
});

it.each([false, true])(
  'only bootstraps capable bundles (%s), privately per account',
  async (initialProjects) => {
    const config = await releaseConfig(initialProjects);
    const calls: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname !== '/v2/projects')
        return Response.json({
          openapi: '3.0.0',
          paths: {
            '/v2/projects': {
              get: {
                tags: ['projects'],
                operationId: 'ProjectsController_getAll',
                parameters: [
                  { name: 'limit', in: 'query', schema: { type: 'integer' } },
                  { name: 'sortBy', in: 'query', schema: { type: 'string' } },
                ],
                responses: { '200': { description: 'Projects' } },
              },
            },
          },
        });
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url: input, authorization });
      return Response.json({
        items: [{ id: '00000000-0000-4000-8000-000000000001', name: authorization }],
      });
    });
    const factory = await createMcpServerFactory(config);
    for (const token of ['account-a', 'account-b']) {
      const server = factory.createServer();
      const client = new Client({ name: 'chatgpt', version: 'fixture' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      await client.connect(ct);
      try {
        const result = await runWithAuth(token, 'chatgpt', () =>
          client.callTool({ name: 'sync-app_open', arguments: {} }),
        );
        if (initialProjects)
          expect(result._meta).toMatchObject({
            'sync/initialProjects': {
              version: 1,
              fetchedAt: expect.any(Number),
              page: { items: [{ name: `Bearer ${token}` }] },
            },
          });
        else expect(result._meta).toBeUndefined();
        expect(
          JSON.stringify({ content: result.content, structuredContent: result.structuredContent }),
        ).not.toContain(token);
        expect(
          (await client.readResource({ uri: `ui://sync/app-${digest}.html` })).contents[0],
        ).toMatchObject({ text: html });
      } finally {
        await client.close();
        await server.close();
      }
    }
    expect(calls.map((call) => call.authorization)).toEqual(
      initialProjects ? ['Bearer account-a', 'Bearer account-b'] : [],
    );
    for (const call of calls) {
      expect(Object.fromEntries(new URL(call.url).searchParams)).toEqual({
        limit: '12',
        sortBy: 'updatedAt',
      });
    }
  },
);

it.each(['unavailable', 'timeout'])(
  'still opens the app when the optional project read is %s',
  async (mode) => {
    const config = await releaseConfig(true);
    let attempted = false;
    let aborted = false;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname !== '/v2/projects')
        return Response.json({
          openapi: '3.0.0',
          paths: {
            '/v2/projects': {
              get: {
                tags: ['projects'],
                operationId: 'ProjectsController_getAll',
                responses: { '200': { description: 'Projects' } },
              },
            },
          },
        });
      attempted = true;
      if (mode === 'unavailable') return Response.json({ message: 'Unavailable' }, { status: 503 });
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    });
    const factory = await createMcpServerFactory(config);
    const server = factory.createServer();
    const client = new Client({ name: 'chatgpt', version: 'fixture' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      const result = await client.callTool({ name: 'sync-app_open', arguments: {} });
      expect(attempted).toBe(true);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        requested: true,
        renderStatus: 'awaiting_client',
      });
      expect(result._meta).toBeUndefined();
      if (mode === 'timeout') expect(aborted).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  },
  2000,
);
