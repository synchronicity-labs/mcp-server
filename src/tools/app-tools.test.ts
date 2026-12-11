import { access, mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveClientProfile } from '../client-profile.js';
import { ApiRequestError, type HttpClient } from '../http-client.js';
import { UploadRuntime } from '../upload-runtime.js';
import { createAppTools } from './app-tools.js';
import { modelOptionsSchema } from './model-options.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), rm: vi.fn(actual.rm) };
});

describe('createAppTools — lipsync_create', () => {
  // Default fetch mock: a GET reads the upload bytes, a PUT stores them.
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { method?: string; body?: AsyncIterable<Uint8Array> }) => {
        if (init?.method === 'PUT') {
          if (init.body) {
            for await (const _chunk of init.body) {
              // Drain the streamed upload like a real fetch implementation.
            }
          }
          return { ok: true, status: 200 };
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name: string) => (name === 'content-length' ? '8' : 'video/mp4'),
          },
          body: Readable.toWeb(Readable.from([new Uint8Array(8)])),
        };
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Mock the asset pipeline + generation endpoints. /v2/assets returns a fresh
  // id per call so re-hosted inputs are distinguishable in the generate body.
  function setup({
    runtime,
    clientName = 'chatgpt',
  }: {
    clientName?: string;
    runtime?: UploadRuntime;
  } = {}) {
    let assetSeq = 0;
    const request = vi.fn(
      async (
        method: string,
        path: string,
        options?: { query?: Record<string, string>; body?: unknown },
      ) => {
        if (path === '/v2/assets/upload') {
          return { uploadUrl: 'https://s3.example/put', url: 'https://cdn.sync.so/stored.bin' };
        }
        if (path === '/v2/assets') {
          assetSeq += 1;
          return { id: `asset-${assetSeq}` };
        }
        if (method === 'post' && path === '/v2/projects') {
          const body = options?.body as { name?: string } | undefined;
          return { id: 'project-created', name: body?.name ?? null };
        }
        return { id: 'gen-1', status: 'PENDING' };
      },
    );
    const httpClient: HttpClient = { request };
    const tools = createAppTools(httpClient, runtime, () => resolveClientProfile(clientName));
    const uploadTool = tools.find((t) => t.name === 'assets_upload');
    const tool = tools.find((t) => t.name === 'lipsync_create');
    if (!uploadTool) throw new Error('assets_upload tool not found');
    if (!tool) throw new Error('lipsync_create tool not found');
    return { tool, uploadTool, request };
  }

  it.each([
    true,
    false,
    { auto_detect: true },
    {
      auto_detect: false,
      frame_number: 12,
      coordinates: [150, 75],
      v3: true,
      face_image: 'data:image/webp;base64,fixture',
    },
  ])(
    'forwards public model settings and speaker selection %j without changing the idempotency key',
    async (speaker) => {
      const { tool, request } = setup();
      const options = {
        preserve_background_audio: typeof speaker === 'boolean' ? speaker : true,
        sync_mode: 'silence',
        temperature: 0.7,
        active_speaker_detection: speaker,
        occlusion_detection_enabled: true,
        reasoning_enabled: true,
      };
      await tool.handler({
        model: 'lipsync-2-pro',
        projectId: 'project-1',
        videoAssetId: 'video-1',
        audioAssetId: 'audio-1',
        idempotencyKey: 'settings-action',
        options,
      });
      expect(request).toHaveBeenCalledWith(
        'post',
        '/v2/generate',
        expect.objectContaining({
          headers: { 'Idempotency-Key': 'settings-action' },
          body: {
            model: 'lipsync-2-pro',
            projectId: 'project-1',
            input: [
              { type: 'video', assetId: 'video-1' },
              { type: 'audio', assetId: 'audio-1' },
            ],
            options: {
              ...options,
              active_speaker_detection:
                typeof speaker === 'boolean' ? { auto_detect: speaker } : speaker,
            },
          },
        }),
      );
    },
  );

  it.each([
    { temperature: 1.1 },
    { sync_mode: 'unknown-mode' },
    { reasoning_enabled: 'true' },
    { preserve_background_audio: 'true' },
    { output_bucket_name: 'untrusted' },
    { active_speaker_detection: { coordinates: [1] } },
  ])('rejects invalid model options before any upstream requests: %j', async (options) => {
    const { tool, request } = setup();
    await expect(
      tool.handler({ videoAssetId: 'video-1', audioAssetId: 'audio-1', options }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  // Codex's cached snapshot listed coordinates as strings (agent report, 12-01).
  it('reads numeric-string coordinates as numbers', async () => {
    const { tool, request } = setup();
    await tool.handler({
      videoAssetId: 'video-1',
      audioAssetId: 'audio-1',
      options: { active_speaker_detection: { frame_number: 3, coordinates: ['640', '360.5'] } },
    });
    expect(lastGenerateBody(request)).toMatchObject({
      options: { active_speaker_detection: { frame_number: 3, coordinates: [640, 360.5] } },
    });
  });

  it.each([
    [['a', 'b'], 'coordinates must be [x, y], two numbers such as [640, 360]'],
    [[{ x: 1 }, 2], 'coordinates must be [x, y], two numbers such as [640, 360]'],
  ])('names the failing speaker field for coordinates %j', (coordinates, message) => {
    const result = modelOptionsSchema.safeParse({
      active_speaker_detection: { frame_number: 0, coordinates },
    });
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['active_speaker_detection'], message }),
    ]);
  });

  it('names the failing speaker field instead of a bare Invalid input', () => {
    const issues = (value: unknown) =>
      modelOptionsSchema
        .safeParse({ active_speaker_detection: value })
        .error?.issues.map((issue) => issue.message);
    expect(issues({ frame_number: 'x', coordinates: [1, 2] })).toEqual([
      'frame_number: Invalid input: expected number, received string',
    ]);
    expect(issues('auto')?.[0]).toMatch(/^expected true, false or an object/);
  });

  function lastGenerateBody(request: ReturnType<typeof setup>['request']) {
    const call = request.mock.calls.find((c) => c[1] === '/v2/generate');
    if (!call) throw new Error('POST /v2/generate was never called');
    return (
      call[2] as {
        body: { model: string; input: Array<Record<string, unknown>>; projectId: string };
      }
    ).body;
  }

  function chatGptFile(
    downloadUrl: string,
    extra: { mime_type?: string; file_name?: string } = {},
  ) {
    return {
      download_url: downloadUrl,
      file_id: `file-${downloadUrl.split('/').pop() ?? 'upload'}`,
      ...extra,
    };
  }

  it('declares openai/fileParams for video, image + audio and is an open-world write', () => {
    const { tool } = setup();
    expect(tool.title).toBe('Create lipsync');
    expect(tool.description).toContain('exactly one visual input');
    expect(tool.description).toContain('supported host file objects');
    expect(tool.meta?.['openai/fileParams']).toEqual(['video', 'image', 'audio']);
    expect(tool.outputSchema).toMatchObject({
      id: expect.any(Object),
      status: expect.any(Object),
      model: expect.any(Object),
      outputUrl: expect.any(Object),
    });
    expect(tool.annotations?.openWorldHint).toBe(true);
    expect(tool.annotations?.readOnlyHint).toBe(false);
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('declares assets_upload as a file-param asset staging tool', () => {
    const { uploadTool } = setup();
    expect(uploadTool.title).toBe('Upload media');
    expect(uploadTool.meta?.['openai/fileParams']).toEqual(['file']);
    expect(uploadTool.meta?.['openai/widgetAccessible']).toBe(true);
    expect(uploadTool.outputSchema).toMatchObject({
      assetId: expect.any(Object),
      mediaType: expect.any(Object),
      assetType: expect.any(Object),
      input: expect.any(Object),
    });
    expect(uploadTool.annotations?.openWorldHint).toBe(true);
    expect(uploadTool.annotations?.readOnlyHint).toBe(false);
    expect(uploadTool.annotations?.destructiveHint).toBe(true);
  });

  it('uploads a ChatGPT file to a durable Sync asset', async () => {
    const { uploadTool, request } = setup();
    const result = await uploadTool.handler({
      mediaType: 'image',
      file: chatGptFile('https://files.oai/face.png', {
        file_name: 'face.png',
        mime_type: 'image/png',
      }),
    });

    expect(fetch).toHaveBeenNthCalledWith(1, 'https://files.oai/face.png', {
      dispatcher: expect.any(Object),
      redirect: 'error',
      signal: expect.any(Object),
    });
    expect(request).toHaveBeenCalledWith('post', '/v2/assets', {
      body: { url: 'https://cdn.sync.so/stored.bin', type: 'IMAGE' },
      signal: expect.any(Object),
    });
    expect(result).toEqual({
      assetId: 'asset-1',
      mediaType: 'image',
      assetType: 'IMAGE',
      input: { type: 'image', assetId: 'asset-1' },
    });
  });

  it.each([
    ['application/octet-stream', 'image/jpeg', 'image/jpeg'],
    ['image/webp; charset=binary', undefined, 'image/webp'],
    ['application/octet-stream', undefined, 'image/png'],
  ])(
    'registers a %s download declared as %s with storage as %s',
    async (header, declared, stored) => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name === 'content-length' ? '8' : header) },
        body: Readable.toWeb(Readable.from([new Uint8Array(8)])),
      } as unknown as Response);
      const { uploadTool, request } = setup();
      await uploadTool.handler({
        mediaType: 'image',
        file: chatGptFile('https://files.oai/face', declared ? { mime_type: declared } : {}),
      });
      expect(request).toHaveBeenCalledWith('post', '/v2/assets/upload', {
        body: { fileName: 'chatgpt-upload-image', contentType: stored, size: 8 },
        signal: expect.any(Object),
      });
    },
  );

  it('answers an identical request with the generation that is still running', async () => {
    const { tool, request } = setup();
    const args = (call: number) => ({
      image: chatGptFile(`https://files.oai/fox-${call}.png`, { mime_type: 'image/png' }),
      script: 'Hi there.',
      voiceId: 'voice-1',
      idempotencyKey: `attempt-${call}`,
    });
    // ChatGPT re-sends the same file under a fresh download URL on every call.
    const sameFile = (call: number) => ({
      ...args(call),
      image: { ...args(call).image, file_id: 'file-fox' },
    });
    await tool.handler(sameFile(1));
    request.mockResolvedValueOnce({ id: 'gen-1', status: 'PROCESSING' });
    await expect(tool.handler(sameFile(2))).resolves.toEqual({ id: 'gen-1', status: 'PROCESSING' });
    expect(request.mock.calls.filter(([, path]) => path === '/v2/generate')).toHaveLength(1);
    expect(request.mock.calls.filter(([, path]) => path === '/v2/assets/upload')).toHaveLength(1);

    // Once it finishes, the same request is a new generation.
    request.mockResolvedValueOnce({ id: 'gen-1', status: 'COMPLETED' });
    await tool.handler(sameFile(3));
    expect(request.mock.calls.filter(([, path]) => path === '/v2/generate')).toHaveLength(2);
  });

  const scriptOnImage = { imageAssetId: 'image-1', script: 'Hi there.', voiceId: 'voice-1' };
  const posts = (request: ReturnType<typeof setup>['request']) =>
    request.mock.calls.filter(([method, path]) => method === 'post' && path === '/v2/generate');

  it('submits overlapping identical calls once and gives both the generation', async () => {
    const { tool, request } = setup();
    const answer = request.getMockImplementation()!;
    let release!: () => void;
    const accepted = new Promise<void>((resolve) => {
      release = resolve;
    });
    request.mockImplementation(async (method, path, options) => {
      if (method === 'post' && path === '/v2/generate') await accepted;
      return answer(method, path, options);
    });
    const calls = [tool.handler(scriptOnImage), tool.handler(scriptOnImage)];
    release();
    await expect(Promise.all(calls)).resolves.toEqual([
      { id: 'gen-1', status: 'PENDING' },
      { id: 'gen-1', status: 'PENDING' },
    ]);
    expect(posts(request)).toHaveLength(1);
  });

  it('submits again once the identical generation finished without lip-syncing a frame', async () => {
    const { tool, request } = setup();
    await tool.handler(scriptOnImage);
    request.mockResolvedValueOnce({ id: 'gen-1', status: 'NO_OP' });
    await tool.handler(scriptOnImage);
    expect(posts(request)).toHaveLength(2);
  });

  it('gives a waiting identical call the first attempt failure without submitting again', async () => {
    const { tool, request } = setup();
    const answer = request.getMockImplementation()!;
    let fail!: (error: Error) => void;
    const outcome = new Promise<never>((_, reject) => {
      fail = reject;
    });
    request.mockImplementation(async (method, path, options) =>
      method === 'post' && path === '/v2/generate' ? outcome : answer(method, path, options),
    );
    const calls = [tool.handler(scriptOnImage), tool.handler(scriptOnImage)];
    fail(new ApiRequestError('outcome unknown', 503, 'IDEMPOTENCY_OUTCOME_UNKNOWN'));
    for (const call of calls) await expect(call).rejects.toThrow('outcome unknown');
    expect(posts(request)).toHaveLength(1);
  });

  it('reports a failed status read instead of submitting again', async () => {
    const { tool, request } = setup();
    await tool.handler(scriptOnImage);
    request.mockRejectedValueOnce(new ApiRequestError('unavailable', 503));
    await expect(tool.handler(scriptOnImage)).rejects.toThrow('unavailable');
    expect(posts(request)).toHaveLength(1);

    // A generation that no longer exists frees the request.
    request.mockRejectedValueOnce(new ApiRequestError('not found', 404));
    await tool.handler(scriptOnImage);
    expect(posts(request)).toHaveLength(2);
  });

  it('treats a different asset behind an empty URL as a different request', async () => {
    const { tool, request } = setup();
    for (const videoAssetId of ['video-1', 'video-2'])
      await tool.handler({ videoUrl: '', videoAssetId, audioAssetId: 'audio-1' });
    expect(posts(request).map(([, , options]) => options?.body)).toEqual([
      expect.objectContaining({
        input: [{ type: 'video', assetId: 'video-1' }, expect.anything()],
      }),
      expect.objectContaining({
        input: [{ type: 'video', assetId: 'video-2' }, expect.anything()],
      }),
    ]);
  });

  it('drops reasoning for models without it and speaker detection for a still image', async () => {
    const { tool, request } = setup();
    await tool.handler({
      imageAssetId: 'image-1',
      script: 'Hi there.',
      voiceId: 'voice-1',
      options: {
        sync_mode: 'cut_off',
        reasoning_enabled: true,
        active_speaker_detection: { auto_detect: true },
      },
    });
    expect(lastGenerateBody(request)).toMatchObject({
      model: 'sync-3',
      options: { sync_mode: 'cut_off' },
    });
    expect(lastGenerateBody(request)).not.toHaveProperty('options.reasoning_enabled');
    expect(lastGenerateBody(request)).not.toHaveProperty('options.active_speaker_detection');
  });

  it('sends the face picked on a still image, so only that face moves', async () => {
    const { tool, request } = setup();
    const pick = { auto_detect: false, frame_number: 0, coordinates: [380, 240] };
    await tool.handler({
      imageAssetId: 'image-1',
      script: 'Hi there.',
      voiceId: 'voice-1',
      options: { active_speaker_detection: pick },
    });
    expect(lastGenerateBody(request)).toMatchObject({
      model: 'sync-3',
      options: { active_speaker_detection: pick },
    });
  });

  it.each([false, true])(
    'preserves the primary upload outcome when cleanup fails (upload fails: %s)',
    async (uploadFails) => {
      const runtime = new UploadRuntime();
      const { uploadTool, request } = setup({ runtime });
      const primaryError = new Error('asset registration failed');
      if (uploadFails) {
        request.mockResolvedValueOnce({
          uploadUrl: 'https://s3.example/put',
          url: 'https://cdn.sync.so/stored.bin',
        });
        request.mockRejectedValueOnce(primaryError);
      }
      const remove = vi.mocked(rm);
      remove.mockClear();
      remove.mockRejectedValueOnce(new Error('sensitive cleanup path must not be logged'));
      try {
        const result = uploadTool.handler({
          mediaType: 'video',
          file: chatGptFile('https://files.oai/video.mp4'),
        });
        if (uploadFails) {
          await expect(result).rejects.toBe(primaryError);
        } else {
          await expect(result).resolves.toMatchObject({ assetId: 'asset-1' });
        }
        expect(remove).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
          recursive: true,
          force: true,
        });
        expect(runtime.snapshot()).toMatchObject({
          active: 0,
          completed: uploadFails ? 0 : 1,
          failed: uploadFails ? 1 : 0,
          cleanupFailures: 1,
        });
      } finally {
        const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        for (const [path, options] of remove.mock.calls) await actual.rm(path, options);
        remove.mockReset();
        remove.mockImplementation(actual.rm);
      }
    },
  );

  it('streams a large upload without buffering it through arrayBuffer', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let uploadedBytes = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { method?: string; body?: AsyncIterable<Uint8Array> }) => {
        if (init?.method === 'PUT') {
          if (!init.body) throw new Error('missing upload body');
          for await (const value of init.body) {
            uploadedBytes += value.byteLength;
          }
          return { ok: true, status: 200 };
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name: string) =>
              name === 'content-length' ? `${chunk.byteLength * 3}` : 'video/mp4',
          },
          body: Readable.toWeb(Readable.from([chunk, chunk, chunk])),
        };
      }),
    );
    const { uploadTool, request } = setup();

    await uploadTool.handler({
      mediaType: 'video',
      file: chatGptFile('https://files.oai/large.mp4'),
    });

    expect(uploadedBytes).toBe(chunk.byteLength * 3);
    expect(request).toHaveBeenCalledWith('post', '/v2/assets/upload', {
      body: {
        fileName: 'chatgpt-upload-video',
        contentType: 'video/mp4',
        size: chunk.byteLength * 3,
      },
      signal: expect.any(Object),
    });
  });

  it('streams an upload with unknown content length and measures its actual size', async () => {
    const chunks = [new Uint8Array(3), new Uint8Array(5)];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { method?: string; body?: AsyncIterable<Uint8Array> }) => {
        if (init?.method === 'PUT') {
          if (init.body) for await (const _chunk of init.body) void _chunk;
          return { ok: true, status: 200 };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (name: string) => (name === 'content-type' ? 'audio/wav' : null) },
          body: Readable.toWeb(Readable.from(chunks)),
        };
      }),
    );
    const { uploadTool, request } = setup();

    await uploadTool.handler({
      mediaType: 'audio',
      file: chatGptFile('https://files.oai/voice.wav'),
    });

    expect(request).toHaveBeenCalledWith('post', '/v2/assets/upload', {
      body: { fileName: 'chatgpt-upload-audio', contentType: 'audio/wav', size: 8 },
      signal: expect.any(Object),
    });
  });

  it('rejects an oversized declared content length before reading the body', async () => {
    let bodyRead = false;
    const runtime = new UploadRuntime({
      maxBytes: 8,
      maxConcurrent: 1,
      maxQueued: 0,
      retryAfterMs: 1_000,
      timeoutMs: 10_000,
    });
    const source = Readable.from(
      (async function* () {
        bodyRead = true;
        yield new Uint8Array(9);
      })(),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name === 'content-length' ? '9' : 'video/mp4') },
        body: Readable.toWeb(source),
      })),
    );
    const { uploadTool, request } = setup({ runtime });

    await expect(
      uploadTool.handler({
        mediaType: 'video',
        file: chatGptFile('https://files.oai/oversized.mp4'),
      }),
    ).rejects.toThrow(/too large/);

    expect(bodyRead).toBe(false);
    expect(source.destroyed).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects an oversized streamed body and removes its temporary file', async () => {
    const before = vi.mocked(mkdtemp).mock.results.length;
    const runtime = new UploadRuntime({
      maxBytes: 8,
      maxConcurrent: 1,
      maxQueued: 0,
      retryAfterMs: 1_000,
      timeoutMs: 10_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: Readable.toWeb(Readable.from([new Uint8Array(6), new Uint8Array(6)])),
      })),
    );
    const { uploadTool, request } = setup({ runtime });

    await expect(
      uploadTool.handler({
        mediaType: 'video',
        file: chatGptFile('https://files.oai/unknown-size.mp4'),
      }),
    ).rejects.toThrow(/too large/);

    const created = vi.mocked(mkdtemp).mock.results.slice(before);
    expect(created).toHaveLength(1);
    for (const result of created) {
      await expect(access(await result.value)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a streamed body that does not match its declared size', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name === 'content-length' ? '8' : 'image/png') },
        body: Readable.toWeb(Readable.from([new Uint8Array(7)])),
      })),
    );
    const { uploadTool, request } = setup();

    await expect(
      uploadTool.handler({
        mediaType: 'image',
        file: chatGptFile('https://files.oai/truncated.png'),
      }),
    ).rejects.toThrow(/expected 8, received 7/);

    expect(request).not.toHaveBeenCalled();
  });

  it.each(['gzip', 'x-gzip', 'gzip, br'])(
    'accepts decoded %s content whose encoded Content-Length differs',
    async (contentEncoding: string) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async (_url: string, init?: { method?: string; body?: AsyncIterable<Uint8Array> }) => {
            if (init?.method === 'PUT') {
              if (init.body) for await (const _chunk of init.body) void _chunk;
              return new Response(null, { status: 200 });
            }
            return new Response(new Uint8Array(100), {
              headers: { 'content-encoding': contentEncoding, 'content-length': '24' },
            });
          },
        ),
      );
      const { uploadTool, request } = setup();

      await expect(
        uploadTool.handler({
          mediaType: 'image',
          file: chatGptFile('https://files.oai/compressed.png'),
        }),
      ).resolves.toMatchObject({ assetId: 'asset-1' });
      expect(request).toHaveBeenCalledWith('post', '/v2/assets/upload', {
        body: expect.objectContaining({ size: 100 }),
        signal: expect.any(Object),
      });
    },
  );

  it('disposes an early rejected storage response before releasing capacity', async () => {
    let responseCancelled = false;
    let putBody: Readable | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { method?: string; body?: AsyncIterable<Uint8Array> }) => {
        if (init?.method === 'PUT') {
          putBody = init.body as Readable;
          return new Response(
            new ReadableStream({
              cancel() {
                responseCancelled = true;
              },
            }),
            { status: 403 },
          );
        }
        return new Response(new Uint8Array(8), { headers: { 'content-length': '8' } });
      }),
    );
    const { uploadTool } = setup();

    await expect(
      uploadTool.handler({
        mediaType: 'image',
        file: chatGptFile('https://files.oai/rejected.png'),
      }),
    ).rejects.toThrow(/HTTP 403/);

    expect(responseCancelled).toBe(true);
    expect(putBody?.destroyed).toBe(true);
  });

  it('removes its temporary file when the storage upload fails', async () => {
    const before = vi.mocked(mkdtemp).mock.results.length;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { method?: string }) => {
        if (init?.method === 'PUT') throw new Error('storage connection reset');
        return {
          ok: true,
          status: 200,
          headers: { get: (name: string) => (name === 'content-length' ? '4' : 'image/png') },
          body: Readable.toWeb(Readable.from([new Uint8Array(4)])),
        };
      }),
    );
    const { uploadTool } = setup();

    await expect(
      uploadTool.handler({
        mediaType: 'image',
        file: chatGptFile('https://files.oai/face.png'),
      }),
    ).rejects.toThrow(/storage connection reset/);

    const created = vi.mocked(mkdtemp).mock.results.slice(before);
    expect(created).toHaveLength(1);
    for (const result of created) {
      await expect(access(await result.value)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('rejects a URL string passed to assets_upload file with a clear message', async () => {
    const { uploadTool, request } = setup();

    await expect(
      uploadTool.handler({
        mediaType: 'image',
        file: 'https://cdn.example/face.png',
      }),
    ).rejects.toThrow(/file slot[\s\S]*assets_create/);
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('passes plain URLs straight through without re-hosting', async () => {
    const { tool, request } = setup();
    await tool.handler({ videoUrl: 'https://x/v.mp4', audioUrl: 'https://x/a.wav' });

    expect(fetch).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith('post', '/v2/generate', {
      body: {
        model: 'sync-3',
        input: [
          { type: 'video', url: 'https://x/v.mp4' },
          { type: 'audio', url: 'https://x/a.wav' },
        ],
        projectId: 'project-created',
      },
    });
  });

  it('uses the selected project ID without searching or creating projects', async () => {
    const { tool, request } = setup();
    await tool.handler({
      videoAssetId: 'video-existing',
      audioAssetId: 'audio-existing',
      projectId: 'selected-project',
    });
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ['get', '/v2/projects/selected-project'],
      ['post', '/v2/generate'],
    ]);
    expect(lastGenerateBody(request).projectId).toBe('selected-project');
  });

  it('does not upload or generate when the selected project is inaccessible', async () => {
    const { tool, request } = setup();
    request.mockRejectedValueOnce(new Error('Project not found or you do not have permission'));
    await expect(
      tool.handler({
        video: chatGptFile('https://files.oai/video.mp4'),
        audioAssetId: 'audio-existing',
        projectId: 'other-organization-project',
      }),
    ).rejects.toThrow('Project not found');
    expect(request).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { projectId: '' },
    { projectId: '   ' },
    { projectId: 'selected-project', projectName: 'Another project' },
  ])('rejects invalid project selection before making requests: %j', async (selection) => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        videoAssetId: 'video-existing',
        audioAssetId: 'audio-existing',
        ...selection,
      }),
    ).rejects.toThrow(/projectId/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['chatgpt', 'ChatGPT generations'],
    ['claude-ai', 'Claude generations'],
  ])('creates a new project with the %s default name', async (clientName, name) => {
    const { tool, request } = setup({ clientName });
    await tool.handler({ videoUrl: 'https://x/v.mp4', audioUrl: 'https://x/a.wav' });
    expect(request).toHaveBeenCalledWith('post', '/v2/projects', {
      signal: undefined,
      body: { name, defaultWorkflow: 'lipsync' },
    });
    expect(lastGenerateBody(request).projectId).toBe('project-created');
  });

  it('chains a tts audioUrl with an uploaded image — re-hosts only the image', async () => {
    const { tool, request } = setup();
    await tool.handler({
      image: chatGptFile('https://files.oai/face.png', { mime_type: 'image/png' }),
      audioUrl: 'https://assets.sync.so/tts/take.mp3',
    });

    // The uploaded image is re-hosted; the tts URL is used verbatim.
    expect(request).toHaveBeenCalledWith('post', '/v2/assets', {
      body: { url: 'https://cdn.sync.so/stored.bin', type: 'IMAGE' },
      signal: expect.any(Object),
    });
    const body = lastGenerateBody(request);
    expect(body.model).toBe('sync-3');
    expect(body.input[0]).toEqual({ type: 'image', assetId: 'asset-1' });
    expect(body.input[1]).toEqual({ type: 'audio', url: 'https://assets.sync.so/tts/take.mp3' });
  });

  it('creates image-to-video lipsync directly from script text', async () => {
    const { tool, request } = setup();
    await tool.handler({
      imageUrl: 'https://x/face.png',
      script: 'hello from the direct text path',
      voiceId: 'voice-1',
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith('post', '/v2/generate', {
      body: {
        model: 'sync-3',
        input: [
          { type: 'image', url: 'https://x/face.png' },
          {
            type: 'text',
            provider: {
              name: 'elevenlabs',
              voiceId: 'voice-1',
              script: 'hello from the direct text path',
            },
          },
        ],
        projectId: 'project-created',
      },
    });
  });

  it('creates image-to-video lipsync from a pre-uploaded image asset id', async () => {
    const { tool, request } = setup();
    await tool.handler({
      imageAssetId: 'asset-face',
      script: 'hello from the asset path',
      voiceId: 'voice-1',
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith('post', '/v2/generate', {
      body: {
        model: 'sync-3',
        input: [
          { type: 'image', assetId: 'asset-face' },
          {
            type: 'text',
            provider: {
              name: 'elevenlabs',
              voiceId: 'voice-1',
              script: 'hello from the asset path',
            },
          },
        ],
        projectId: 'project-created',
      },
    });
  });

  it('passes optional text voice controls through to generation', async () => {
    const { tool, request } = setup();
    await tool.handler({
      videoUrl: 'https://x/clip.mp4',
      script: 'controlled voice',
      voiceId: 'voice-2',
      provider: 'elevenlabs',
      stability: 0.4,
      similarityBoost: 0.8,
    });

    const body = lastGenerateBody(request);
    expect(body.model).toBe('sync-3');
    expect(body.input[1]).toEqual({
      type: 'text',
      provider: {
        name: 'elevenlabs',
        voiceId: 'voice-2',
        script: 'controlled voice',
        stability: 0.4,
        similarityBoost: 0.8,
      },
    });
  });

  it('re-hosts uploaded files through the asset pipeline and passes assetIds', async () => {
    const { tool, request } = setup();
    await tool.handler({
      video: chatGptFile('https://files.oai/clip.mp4'),
      audio: chatGptFile('https://files.oai/voice.wav'),
    });

    // upload-url requested with the byte size, then registered as the right type
    expect(request).toHaveBeenCalledWith('post', '/v2/assets/upload', {
      body: { fileName: 'chatgpt-upload-video', contentType: 'video/mp4', size: 8 },
      signal: expect.any(Object),
    });
    expect(request).toHaveBeenCalledWith('post', '/v2/assets', {
      body: { url: 'https://cdn.sync.so/stored.bin', type: 'VIDEO' },
      signal: expect.any(Object),
    });
    expect(request).toHaveBeenCalledWith('post', '/v2/assets', {
      body: { url: 'https://cdn.sync.so/stored.bin', type: 'AUDIO' },
      signal: expect.any(Object),
    });

    const body = lastGenerateBody(request);
    const [visual, audioItem] = body.input;
    expect(body.model).toBe('sync-3');
    expect(visual).toMatchObject({ type: 'video' });
    expect(visual?.assetId).toMatch(/^asset-/);
    expect(visual?.url).toBeUndefined();
    expect(audioItem).toMatchObject({ type: 'audio' });
    expect(audioItem?.assetId).toMatch(/^asset-/);
  });

  it('honours an explicit model', async () => {
    const { tool, request } = setup();
    await tool.handler({
      video: chatGptFile('https://files.oai/clip.mp4'),
      audio: chatGptFile('https://files.oai/voice.wav'),
      model: 'lipsync-2-pro',
    });
    expect(lastGenerateBody(request).model).toBe('lipsync-2-pro');
  });

  it('rejects passing both a video and an image before re-hosting anything', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        video: chatGptFile('https://x/v.mp4'),
        image: chatGptFile('https://x/face.png'),
        audioUrl: 'https://x/a.wav',
      }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('throws when no visual is provided', async () => {
    const { tool, request } = setup();
    await expect(tool.handler({ audioUrl: 'https://x/a.wav' })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('throws when audio is missing', async () => {
    const { tool, request } = setup();
    await expect(tool.handler({ video: chatGptFile('https://x/v.mp4') })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('throws when both audio and script are provided', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        videoUrl: 'https://x/v.mp4',
        audioUrl: 'https://x/a.wav',
        script: 'too many drivers',
        voiceId: 'voice-1',
      }),
    ).rejects.toThrow(/either audio or script/);
    expect(request).not.toHaveBeenCalled();
  });

  it('throws when script is provided without a voiceId', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        imageUrl: 'https://x/face.png',
        script: 'missing voice',
      }),
    ).rejects.toThrow(/voiceId is required/);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a non-http(s) upload reference and echoes the value', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        image: chatGptFile('sandbox:/mnt/data/face.png'),
        audioUrl: 'https://x/a.wav',
      }),
    ).rejects.toThrow(/sandbox:\/mnt\/data\/face\.png[\s\S]*imageUrl/);
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a bare local path string (ChatGPT dev-mode upload) with a clear message', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({
        image: '/mnt/data/mhadi(1).jpeg',
        audioUrl: 'https://assets.sync.so/tts/take.mp3',
      }),
    ).rejects.toThrow(/\/mnt\/data\/mhadi\(1\)\.jpeg[\s\S]*imageUrl/);
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects an http(s) string in a file slot with a clear message', async () => {
    const { tool, request } = setup();
    await expect(
      tool.handler({ video: 'https://x/v.mp4', audioUrl: 'https://x/a.wav' }),
    ).rejects.toThrow(/file slot[\s\S]*videoUrl/);
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("surfaces the host + underlying cause when the upload URL can't be reached", async () => {
    const { tool } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed', {
          cause: new Error('getaddrinfo ENOTFOUND files.oai'),
        });
      }),
    );
    await expect(
      tool.handler({
        image: chatGptFile('https://files.oai/face.png'),
        audioUrl: 'https://x/a.wav',
      }),
    ).rejects.toThrow(/files\.oai[\s\S]*ENOTFOUND/);
  });
});
