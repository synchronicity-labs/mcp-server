import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { resolveClientProfile } from './client-profile.js';
import { createMcpServerFactory, createSyncMcpServer, serverInstructions } from './server.js';
import { loadSkillBundle, SKILL_INDEX_URI } from './skill-resources.js';
import { referralCollectorSchema } from './test-fixtures/telemetry.js';

const LIPSYNC = '---\nname: lipsync\ndescription: Lipsync one video.\n---\n# Lipsync\n';
const BATCH = '---\nname: batch-lipsync\ndescription: Lipsync many videos.\n---\nRun it.\n';

/** A bundle laid out as scripts/package-skills.mjs writes one. */
function writeBundle(files: Record<string, string>, manifest: unknown) {
  const directory = mkdtempSync(join(tmpdir(), 'skills-dist-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest));
  return directory;
}

const bundle = writeBundle(
  {
    'skills/lipsync/SKILL.md': LIPSYNC,
    'skills/lipsync/references/api.md': '# API\n',
    'skills/batch-lipsync/SKILL.md': BATCH,
    'skills/batch-lipsync/scripts/sync_batch.py': 'print("batch")\n',
  },
  {
    repository: 'https://github.com/synchronicity-labs/skills',
    commit: 'a'.repeat(40),
    skills: [
      {
        name: 'lipsync',
        description: 'Lipsync one video.',
        files: ['SKILL.md', 'references/api.md'],
      },
      {
        name: 'batch-lipsync',
        description: 'Lipsync many videos.',
        files: ['SKILL.md', 'scripts/sync_batch.py'],
      },
    ],
  },
);
const directories = [bundle];
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
const textOf = (contents: object[]) => (contents[0] as { text: string }).text;

async function connect(clientName: string, skillsDirectory?: string, transport = 'http') {
  vi.stubGlobal('fetch', async () => Response.json({ openapi: '3.0.0', paths: {} }));
  const config = {
    baseUrl: 'https://fixture.invalid',
    transport: transport as 'http' | 'stdio',
    port: 0,
    apiKey: 'fixture-key',
    telemetry: false,
    updateCheck: false,
    skillsDirectory,
  };
  const server =
    transport === 'http'
      ? (await createMcpServerFactory(config)).createServer()
      : await createSyncMcpServer(config);
  const client = new Client({ name: clientName, version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

describe('skills served as resources', () => {
  it.each(['claude-code', 'claude-ai', 'openai-mcp', 'openai-mcp (codex)', 'cursor'])(
    'lists and reads every skill file for %s',
    async (clientName) => {
      const { client, close } = await connect(clientName, bundle);
      try {
        const { resources } = await client.listResources();
        const skills = resources.filter((resource) => resource.uri.startsWith('skill://'));
        expect(skills.map((resource) => resource.uri)).toEqual([
          SKILL_INDEX_URI,
          'skill://sync/lipsync/SKILL.md',
          'skill://sync/batch-lipsync/SKILL.md',
          'skill://sync/lipsync/references/api.md',
          'skill://sync/batch-lipsync/scripts/sync_batch.py',
        ]);
        expect(skills[1]).toMatchObject({
          name: 'lipsync',
          title: 'Skill: lipsync',
          description: 'Lipsync one video.',
          mimeType: 'text/markdown',
          size: Buffer.byteLength(LIPSYNC),
        });

        const read = await client.readResource({ uri: 'skill://sync/lipsync/SKILL.md' });
        expect(read.contents).toEqual([
          { uri: 'skill://sync/lipsync/SKILL.md', mimeType: 'text/markdown', text: LIPSYNC },
        ]);
        const script = await client.readResource({
          uri: 'skill://sync/batch-lipsync/scripts/sync_batch.py',
        });
        expect(script.contents[0]).toMatchObject({ mimeType: 'text/x-python' });

        const index = await client.readResource({ uri: SKILL_INDEX_URI });
        expect(JSON.parse(textOf(index.contents))).toEqual({
          $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
          skills: [
            {
              name: 'lipsync',
              type: 'skill-md',
              description: 'Lipsync one video.',
              url: 'skill://sync/lipsync/SKILL.md',
            },
            {
              name: 'batch-lipsync',
              type: 'skill-md',
              description: 'Lipsync many videos.',
              url: 'skill://sync/batch-lipsync/SKILL.md',
            },
          ],
        });
      } finally {
        await close();
      }
    },
  );

  it('serves them over stdio too, for npx installs', async () => {
    const { client, close } = await connect('claude-code', bundle, 'stdio');
    try {
      const read = await client.readResource({ uri: 'skill://sync/batch-lipsync/SKILL.md' });
      expect(textOf(read.contents)).toBe(BATCH);
      expect(client.getInstructions()).toContain('skill://sync/<name>/SKILL.md');
    } finally {
      await close();
    }
  });

  it('names the skills in the instructions of every client that can read resources', async () => {
    const { client, close } = await connect('claude-code', bundle);
    try {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain(
        "Read a workflow's skill first: skill://sync/<name>/SKILL.md, listed in skill://index.json.",
      );
      // Claude Code keeps the first 4,096 characters (src/instruction-budget.test.ts).
      expect(instructions.indexOf(SKILL_INDEX_URI)).toBeLessThan(4096);
    } finally {
      await close();
    }
    const skills = loadSkillBundle('sync', bundle);
    // The ChatGPT app's model cannot read resources; its plugin ships the skills.
    expect(
      serverInstructions(resolveClientProfile('openai-mcp'), true, false, undefined, '', skills),
    ).not.toContain('skill://');
    expect(
      serverInstructions(
        resolveClientProfile('openai-mcp (codex)'),
        true,
        false,
        undefined,
        '',
        skills,
      ),
    ).toContain('skill://sync/<name>/SKILL.md');
  });

  it('serves no skills and names none without a bundle', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'skills-dist-empty-'));
    directories.push(empty);
    for (const directory of [undefined, empty]) {
      const { client, close } = await connect('claude-code', directory);
      try {
        const { resources } = await client.listResources();
        expect(resources.filter((resource) => resource.uri.startsWith('skill://'))).toEqual([]);
        expect(client.getInstructions()).not.toContain('skill://');
      } finally {
        await close();
      }
    }
  });

  it('refuses a manifest that reaches outside the bundle', () => {
    const escaping = writeBundle(
      { 'skills/lipsync/SKILL.md': LIPSYNC },
      {
        repository: 'r',
        commit: 'c',
        skills: [{ name: 'lipsync', description: 'd', files: ['SKILL.md', '../../manifest.json'] }],
      },
    );
    directories.push(escaping);
    expect(() => loadSkillBundle('sync', escaping)).toThrow();
  });
});

describe('skill reads in usage telemetry', () => {
  type Sent = { event: string; properties: Record<string, unknown> };

  /** A stdio server over a stub API whose collector lists `events`; returns what it was sent. */
  async function session(events?: string[]) {
    const sent: Sent[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api-json')
        return Response.json({
          openapi: '3.0.0',
          paths: {
            '/v2/analytics/mcp-events': {
              post: {
                operationId: 'analytics_captureMcpEvents',
                tags: ['Analytics'],
                requestBody: {
                  content: { 'application/json': { schema: referralCollectorSchema(events) } },
                },
              },
            },
          },
        });
      if (url.pathname === '/v2/analytics/mcp-events') {
        sent.push(...(JSON.parse(init?.body as string) as { events: Sent[] }).events);
        return new Response(null, { status: 204 });
      }
      return Response.json({}, { status: 404 });
    });
    const server = await createSyncMcpServer({
      baseUrl: 'https://fixture.invalid',
      transport: 'stdio',
      port: 0,
      apiKey: 'fixture-key',
      telemetry: true,
      updateCheck: false,
      skillsDirectory: bundle,
    });
    const client = new Client({ name: 'claude-code', version: '2.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const read = (uri: string) => client.readResource({ uri });
    // Closing flushes the queue; the send is fire-and-forget, so let it land.
    const finish = async () => {
      await client.close();
      for (let i = 0; i < 100 && !sent.some((e) => e.event === 'mcp_session_initialized'); i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return sent;
    };
    return { read, finish };
  }

  it('records which skill file the model read, in order, without its content', async () => {
    const { read, finish } = await session();
    await read(SKILL_INDEX_URI);
    await read('skill://sync/lipsync/SKILL.md');
    await read('skill://sync/lipsync/references/api.md');

    const reads = (await finish()).filter((e) => e.event === 'mcp_skill_read');
    expect(reads.map((e) => e.properties)).toEqual([
      expect.objectContaining({ resource: 'index', read_index: 1, tool_calls_before: 0 }),
      expect.objectContaining({
        resource: 'skill',
        skill_name: 'lipsync',
        file: 'SKILL.md',
        read_index: 2,
      }),
      expect.objectContaining({
        resource: 'reference',
        skill_name: 'lipsync',
        file: 'references/api.md',
        read_index: 3,
      }),
    ]);
    expect(reads[0]!.properties).not.toHaveProperty('skill_name');
    expect(reads[0]!.properties).toMatchObject({ transport: 'stdio', client_name: 'claude-code' });
    expect(JSON.stringify(reads)).not.toContain('# Lipsync');
  });

  it('leaves skill reads out, and still sends the rest, until the API lists them', async () => {
    const { read, finish } = await session(['mcp_session_initialized', 'mcp_tool_called']);
    await read('skill://sync/lipsync/SKILL.md');

    const sent = await finish();
    expect(sent.map((e) => e.event)).toEqual(['mcp_session_initialized']);
  });
});
