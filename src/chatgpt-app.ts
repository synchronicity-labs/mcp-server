import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResourceMetadata } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { combineSignals } from './abort-signals.js';
import { MAX_PREVIOUS_CHATGPT_RELEASES } from './chatgpt-release.js';
import type { SyncMcpConfig } from './config.js';
import type { McpToolDefinition } from './tools/index.js';
import { MCP_APP_RESOURCE_MIME_TYPE } from './tools/upload-widget.js';

const originSchema = z
  .url({ protocol: /^https$/ })
  .refine(
    (value) => !value.includes('*') && new URL(value).origin === value,
    'Use an exact HTTPS origin without paths, credentials, or wildcards.',
  );
const configSchema = z.object({
  directory: z.string().min(1),
  domain: originSchema,
  resourceDomains: originSchema.array(),
  connectDomains: originSchema.array().default([]),
  uploadOrigins: originSchema.array().optional(),
});
const manifestSchema = z.object({
  version: z.literal(1),
  file: z.literal('app.html'),
  initialProjectsVersion: z.number().int().positive().optional(),
  // Origins the bundle itself posts to, such as its Sentry ingest host. A
  // release declares them so only bundles that use an origin are allowed it.
  connectDomains: originSchema.array().default([]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type ChatgptApp = {
  uri: string;
  html: string;
  initialProjectsVersion?: number;
  metadata: ResourceMetadata;
};

async function readBounded(path: string, limit: number): Promise<Buffer> {
  if ((await stat(path)).size > limit)
    throw new Error('ChatGPT app artifact exceeds its size limit.');
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error('ChatGPT app artifact exceeds its size limit.');
  return bytes;
}

/** Load once per server factory so every session serves the same verified bytes. */
export async function loadChatgptApp(
  config: SyncMcpConfig['chatgptApp'],
): Promise<ChatgptApp | undefined> {
  if (!config) return undefined;
  const {
    directory,
    domain,
    resourceDomains,
    connectDomains: configured,
  } = configSchema.parse(config);
  // Recording previews use object URLs; the verified bundle embeds Studio's font.
  // Resource schemes do not expand backend connection origins.
  const resourceSources = [...resourceDomains, 'blob:', 'data:'];
  const manifest = manifestSchema.parse(
    JSON.parse((await readBounded(join(directory, 'manifest.json'), 4096)).toString('utf8')),
  );
  const bytes = await readBounded(join(directory, manifest.file), 8 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256)
    throw new Error('ChatGPT app SHA256 does not match its release manifest.');
  const connectDomains = [...new Set([...configured, ...manifest.connectDomains])];
  return {
    uri: `ui://sync/app-${manifest.sha256}.html`,
    html: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    initialProjectsVersion: manifest.initialProjectsVersion,
    metadata: {
      title: 'Sync',
      description: 'Browse your Sync projects and create videos using your existing assets.',
      mimeType: MCP_APP_RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          domain,
          prefersBorder: true,
          csp: { connectDomains, resourceDomains: resourceSources },
          permissions: { camera: {}, microphone: {} },
        },
        'openai/widgetDomain': domain,
        'openai/widgetCSP': { connect_domains: connectDomains, resource_domains: resourceSources },
        'openai/widgetPrefersBorder': true,
        'openai/widgetDescription':
          'Sync projects and video creation interface. A successful open request does not confirm that the interface has rendered.',
        'openai/ui': { availableDisplayModes: ['inline'] },
      },
    },
  };
}

/** Retain immutable releases so cached tool descriptors remain readable after upgrades. */
export async function loadChatgptAppReleases(
  config: SyncMcpConfig['chatgptApp'],
): Promise<ChatgptApp[]> {
  if (!config) return [];
  const previous = z
    .array(z.string().min(1))
    .max(MAX_PREVIOUS_CHATGPT_RELEASES)
    .parse(config.previousDirectories ?? []);
  const apps = await Promise.all(
    [config.directory, ...previous].map((directory) => loadChatgptApp({ ...config, directory })),
  );
  return [
    ...new Map(
      apps.filter((app): app is ChatgptApp => !!app).map((app) => [app.uri, app]),
    ).values(),
  ];
}

export function createOpenSyncAppTool(
  app: ChatgptApp,
  projects?: McpToolDefinition,
): McpToolDefinition {
  return {
    name: 'sync-app_open',
    title: 'sync. labs',
    description:
      'Opens the sync. labs app (sync. Studio) inside ChatGPT: an interactive view where the user uploads or picks media, browses their projects, and sets up a talking photo, lipsync video, Translate & Dub or Edit Dialogue job. Call it when the user asks to open sync. or Studio, or wants to upload files, choose media or configure a job visually rather than in chat. It returns only {requested: true, renderStatus: "awaiting_client"}: opening the app starts no generation and spends no credits, and the result does not confirm that the view rendered, so do not claim it did unless the user says so. The app does not make subtitle-only output, standalone MP3 voiceovers, trims or background-music mixes; explain that instead of opening it for those.',
    inputSchema: {},
    outputSchema: { requested: z.boolean(), renderStatus: z.literal('awaiting_client') },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    meta: {
      ui: { resourceUri: app.uri },
      'openai/outputTemplate': app.uri,
      'openai/toolInvocation/invoking': 'Preparing Sync',
      'openai/toolInvocation/invoked': 'Sync interface requested',
      'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
    },
    resultFormat: 'mcp',
    handler: async (_args, context) => {
      const structuredContent = { requested: true, renderStatus: 'awaiting_client' };
      const result = {
        content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
        structuredContent,
      };
      if (!projects || app.initialProjectsVersion !== 1) return result;
      // Optional read: never make opening the UI depend on a slow project API.
      const deadline = AbortSignal.timeout(500);
      const { signal, dispose } = combineSignals(
        context?.signal ? [context.signal, deadline] : [deadline],
      );
      try {
        const page = await projects.handler(
          { searchQuery: '', limit: 12, sortBy: 'updatedAt' },
          { signal },
        );
        return {
          ...result,
          _meta: {
            // Per-invocation, authenticated data, never part of shared resource HTML.
            'sync/initialProjects': { version: 1, fetchedAt: Date.now(), page },
          },
        };
      } catch {
        // The widget can fetch normally and display the canonical API error/retry.
        context?.signal?.throwIfAborted();
        return result;
      } finally {
        dispose();
      }
    },
  };
}
