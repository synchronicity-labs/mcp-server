import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runWithAuth } from '../auth/async-context.js';
import { createMcpServerFactory } from '../server.js';
import { CALLBACK_ENDPOINT_ERROR } from './handlers.js';

afterEach(() => vi.unstubAllGlobals());

const anyResult = z.looseObject({});
const SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`;

async function connect(clientName: string, events: boolean) {
  vi.stubGlobal('fetch', async () => Response.json({ openapi: '3.0.0', paths: {} }));
  const factory = await createMcpServerFactory({
    baseUrl: 'https://fixture.invalid',
    transport: 'http',
    port: 0,
    telemetry: false,
    updateCheck: false,
    events,
  });
  // As HttpSession does for an initialize request: the handshake names the client.
  const server = factory.createServer(undefined, clientName);
  const client = new Client({ name: clientName, version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  // The client SDK drops capabilities it does not know, so read what went on the wire.
  let capabilities: Record<string, unknown> = {};
  const send = st.send.bind(st);
  st.send = (message, options) => {
    const result = (message as { result?: { capabilities?: Record<string, unknown> } }).result;
    if (result?.capabilities) capabilities = result.capabilities;
    return send(message, options);
  };
  await server.connect(st);
  await client.connect(ct);
  const request = (method: string, params: Record<string, unknown> = {}) =>
    runWithAuth(
      'token-1',
      clientName,
      () => client.request({ method, params }, anyResult),
      'owner-1',
    );
  return {
    capabilities: () => capabilities,
    request,
    close: () => Promise.all([client.close(), server.close()]),
  };
}

describe('MCP Events handlers', () => {
  // openai-mcp is the publisher's scan; ChatGPT Work chats connect as openai-mcp (codex).
  it.each(['openai-mcp', 'openai-mcp (codex)'])(
    'advertises and lists both events to %s when the flag is on',
    async (clientName) => {
      const { capabilities, request, close } = await connect(clientName, true);
      try {
        expect(capabilities()).toHaveProperty('events');
        const listed = await request('events/list');
        expect(listed.events).toEqual(
          ['generation.completed', 'batch.completed'].map((name) =>
            expect.objectContaining({
              name,
              delivery: ['webhook'],
              inputSchema: expect.objectContaining({ additionalProperties: false }),
            }),
          ),
        );
      } finally {
        await close();
      }
    },
  );

  it('logs each refused subscribe without the secret, and takes null arguments', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const { request, close } = await connect('openai-mcp (codex)', true);
    try {
      await expect(
        request('events/subscribe', {
          name: 'generation.completed',
          arguments: null,
          delivery: {
            mode: 'webhook',
            url: 'https://chatgpt.example/h/abc',
            secret: 'whsec_short',
          },
          ttlMs: null,
        }),
      ).rejects.toThrow(/delivery.secret/);
      await expect(
        request('events/subscribe', { name: 'generation.completed', delivery: { mode: 'push' } }),
      ).rejects.toThrow(/Invalid events\/subscribe params/);
      const refused = lines
        .filter((line) => line.includes('mcp_event_subscribe_refused'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(refused).toEqual([
        expect.objectContaining({
          eventName: 'generation.completed',
          argumentKeys: null,
          callbackHost: 'chatgpt.example',
          secretLength: 11,
          secretPrefix: true,
          ttlMs: null,
          message: expect.stringMatching(/delivery.secret/),
        }),
        expect.objectContaining({ deliveryMode: 'push', issues: expect.any(Array) }),
      ]);
      expect(lines.join('')).not.toContain('whsec_short');
      expect(lines.join('')).not.toContain('/h/abc');
    } finally {
      vi.restoreAllMocks();
      await close();
    }
  });

  it('rejects a bad secret or callback before contacting anything', async () => {
    const { request, close } = await connect('openai-mcp', true);
    const subscribe = (delivery: Record<string, unknown>, args: Record<string, unknown> = {}) =>
      request('events/subscribe', {
        name: 'generation.completed',
        arguments: args,
        delivery: { mode: 'webhook', ...delivery },
      });
    try {
      await expect(
        subscribe({ url: 'https://chatgpt.example/h', secret: 'whsec_short' }),
      ).rejects.toThrow(/delivery.secret/);
      await expect(subscribe({ url: 'http://chatgpt.example/h', secret: SECRET })).rejects.toThrow(
        /public HTTPS/,
      );
      await expect(
        subscribe({ url: 'https://chatgpt.example/h', secret: SECRET }, { other: 1 }),
      ).rejects.toThrow(/project_id and generation_id/);
      await expect(
        request('events/subscribe', {
          name: 'batch.completed',
          arguments: { project_id: 'x' },
          delivery: { mode: 'webhook', url: 'https://chatgpt.example/h', secret: SECRET },
        }),
      ).rejects.toThrow(/use batch_id only/);
      await expect(
        request('events/unsubscribe', {
          name: 'generation.completed',
          delivery: { mode: 'webhook', url: 'https://chatgpt.example/h' },
        }),
      ).resolves.toEqual({});
      expect(CALLBACK_ENDPOINT_ERROR).toBe(-32015);
    } finally {
      await close();
    }
  });

  it.each([
    ['claude-ai', true],
    ['claude-code', true],
    ['cursor', true],
    ['openai-mcp', false],
    ['openai-mcp (codex)', false],
  ])('leaves %s (flag %s) without events', async (clientName, flag) => {
    const { capabilities, request, close } = await connect(clientName, flag);
    try {
      expect(capabilities()).toHaveProperty('tools');
      expect(capabilities()).not.toHaveProperty('events');
      await expect(request('events/list')).rejects.toThrow(/Method not found/);
    } finally {
      await close();
    }
  });
});
