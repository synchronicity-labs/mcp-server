import { describe, expect, it } from 'vitest';
import {
  MAX_EVENT_BODY_BYTES,
  secretKey,
  sendWebhook,
  signatureHeader,
  signedHeaders,
  validCallbackUrl,
  verifyCallback,
  type WebhookTransport,
} from './webhook-delivery.js';

// The example in the Standard Webhooks specification.
const SPEC_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;

describe('signing', () => {
  it('matches the Standard Webhooks reference signature', () => {
    expect(
      signatureHeader(
        [SPEC_SECRET],
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}',
      ),
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('signs with every secret during a rotation, space-separated', () => {
    const both = signatureHeader([SECRET, SPEC_SECRET], 'evt_1', 1, '{}').split(' ');
    expect(both).toHaveLength(2);
    expect(both[1]).toBe(signatureHeader([SPEC_SECRET], 'evt_1', 1, '{}'));
  });

  it('sends the Standard Webhooks headers and the subscription id', () => {
    const headers = signedHeaders(
      { id: 'evt_1', subscriptionId: 'sub_1', secrets: [SECRET], body: '{}' },
      1_700_000_000_500,
    );
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      'webhook-id': 'evt_1',
      'webhook-timestamp': '1700000000',
      'webhook-signature': signatureHeader([SECRET], 'evt_1', 1_700_000_000, '{}'),
      'X-MCP-Subscription-Id': 'sub_1',
    });
  });
});

describe('secretKey', () => {
  it.each([
    ['whsec_ with 24 bytes', `whsec_${Buffer.alloc(24).toString('base64')}`, true],
    ['whsec_ with 64 bytes', `whsec_${Buffer.alloc(64).toString('base64')}`, true],
    ['too short', `whsec_${Buffer.alloc(23).toString('base64')}`, false],
    ['too long', `whsec_${Buffer.alloc(65).toString('base64')}`, false],
    ['no prefix', Buffer.alloc(32).toString('base64'), false],
    ['not base64', 'whsec_!!!!', false],
  ])('%s', (_label, secret, valid) => {
    expect(secretKey(secret) !== undefined).toBe(valid);
  });
});

describe('validCallbackUrl', () => {
  it.each([
    ['https://chatgpt.com/backend-api/mcp/events/abc', true],
    ['http://chatgpt.com/hook', false],
    ['https://user:pass@chatgpt.com/hook', false],
    ['https://chatgpt.com/hook#fragment', false],
    ['https://127.0.0.1/hook', false],
    ['https://10.0.0.5/hook', false],
    ['https://[::1]/hook', false],
    ['https://169.254.169.254/latest', false],
    ['not a url', false],
  ])('%s', (url, valid) => {
    expect(validCallbackUrl(url) !== undefined).toBe(valid);
  });
});

describe('verifyCallback', () => {
  const echo: WebhookTransport = async ({ body }) => ({
    status: 200,
    body: JSON.stringify({ challenge: (JSON.parse(body) as { challenge: string }).challenge }),
  });

  it('passes when the endpoint echoes the signed challenge', async () => {
    const seen: Record<string, string>[] = [];
    const transport: WebhookTransport = async (request) => {
      seen.push(request.headers);
      expect(JSON.parse(request.body)).toMatchObject({ type: 'verification' });
      return echo(request);
    };
    await expect(
      verifyCallback(transport, {
        url: 'https://x.example/h',
        subscriptionId: 'sub_1',
        secrets: [SECRET],
      }),
    ).resolves.toBeUndefined();
    expect(seen[0]).toMatchObject({
      'X-MCP-Subscription-Id': 'sub_1',
      'webhook-id': expect.stringMatching(/^msg_verify_/),
    });
  });

  it.each([
    ['a wrong challenge', async () => ({ status: 200, body: '{"challenge":"nope"}' })],
    ['a non-2xx answer', async () => ({ status: 500, body: '' })],
    ['a body that is not JSON', async () => ({ status: 200, body: 'ok' })],
  ] satisfies [string, WebhookTransport][])('fails on %s', async (_label, transport) => {
    await expect(
      verifyCallback(transport, {
        url: 'https://x.example/h',
        subscriptionId: 's',
        secrets: [SECRET],
      }),
    ).resolves.toBe('challenge_failed');
  });

  it('reports a timeout', async () => {
    const transport: WebhookTransport = async () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    await expect(
      verifyCallback(transport, {
        url: 'https://x.example/h',
        subscriptionId: 's',
        secrets: [SECRET],
      }),
    ).resolves.toBe('timeout');
  });
});

describe('sendWebhook', () => {
  it('refuses a body over 256 KiB without sending it', async () => {
    let sent = false;
    const result = await sendWebhook(
      async () => {
        sent = true;
        return { status: 200, body: '' };
      },
      {
        url: 'https://x.example',
        id: 'e',
        subscriptionId: 's',
        secrets: [SECRET],
        body: 'x'.repeat(MAX_EVENT_BODY_BYTES + 1),
      },
    );
    expect(result.status).toBe(413);
    expect(sent).toBe(false);
  });
});
