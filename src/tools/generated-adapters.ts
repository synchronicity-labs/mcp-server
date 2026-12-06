import { z } from 'zod';
import { combineSignals } from '../abort-signals.js';
import type { ApiRequestError, HttpClient } from '../http-client.js';
import type { ParsedOperation } from '../openapi/types.js';
import { getToolAnalytics } from '../tool-analytics-context.js';
import { retryNote } from './generation-retry.js';
import type { McpToolDefinition, ToolRequestContext } from './generator.js';
import { isImportInProgress, jobSettled, rawStatus } from './job-status.js';
import { pollUntil, waitInput } from './job-wait.js';
import { getOverride } from './overrides.js';

/**
 * Agent-facing fixes for tools generated straight from the public OpenAPI spec. Each one
 * keeps accepting the generated input, so callers holding the old tool list still work.
 */

// Tools whose project is the target itself: the caller names the project to read or
// change, so the new-project intent guard (project-intent.ts) does not apply to them.
export const projectTargetTools = new WeakSet<McpToolDefinition>();

const PROJECT_PATH = /^\/v2\/projects\/\{id\}(?:\/|$)/;
const IMPORT_RETRY_MS = 15_000;

type JsonTool = Exclude<McpToolDefinition, { resultFormat: 'mcp' }>;

/** Every other tool calls the project `projectId`; generated project routes said `id`. */
function withProjectIdAlias(tool: JsonTool): JsonTool {
  const { id, ...rest } = tool.inputSchema;
  if (!id) return tool;
  const handler = tool.handler;
  const adapted: JsonTool = {
    ...tool,
    inputSchema: {
      projectId: z
        .string()
        .optional()
        .describe(getOverride(tool.name)?.params?.projectId ?? 'Project ID (UUID).'),
      ...rest,
      id: z.string().optional().describe('Deprecated alias of projectId.'),
    },
    handler: async (args, context) => {
      const { projectId, id: alias, ...fields } = args;
      const project = projectId ?? alias;
      if (project === undefined) throw new Error('Pass projectId.');
      if (alias !== undefined && projectId !== undefined && alias !== projectId)
        throw new Error('projectId and id name different projects; pass projectId only.');
      const result = await handler({ ...fields, id: project }, context);
      if (result !== '') return result;
      // 204 responses: say what happened instead of an empty string.
      return tool.name === 'projects_attach-asset'
        ? { projectId: project, assetId: fields.assetId, attached: true }
        : { projectId: project, ok: true };
    },
  };
  projectTargetTools.add(adapted);
  return adapted;
}

/** Transcription takes source URLs; every other workflow passes saved assets by id. */
function withTranscriptionAsset(tool: JsonTool, http: HttpClient): JsonTool {
  const handler = tool.handler;
  return {
    ...tool,
    description: `${tool.description} Pass assetId to transcribe a saved VIDEO or AUDIO asset instead of a source URL.`,
    inputSchema: {
      ...tool.inputSchema,
      // An assetId replaces the source URL, so neither can stay required.
      ...Object.fromEntries(
        (['sourceVideoUrl', 'sourceAudioUrl'] as const)
          .filter((key) => tool.inputSchema[key])
          .map((key) => [key, tool.inputSchema[key]!.optional()]),
      ),
      assetId: z
        .uuid()
        .optional()
        .describe(
          'Saved VIDEO or AUDIO asset to transcribe; replaces sourceVideoUrl/sourceAudioUrl.',
        ),
    },
    handler: async (args, context) => {
      const { assetId: rawAssetId, ...fields } = args;
      const assetId = z.uuid().optional().parse(rawAssetId);
      if (assetId === undefined) return handler(fields, context);
      if (fields.sourceVideoUrl !== undefined || fields.sourceAudioUrl !== undefined)
        throw new Error('Pass assetId or a source URL, not both.');
      const asset = z.object({ type: z.string(), url: z.string().min(1) }).parse(
        await http.request('get', `/v2/assets/${assetId}`, {
          signal: context?.signal,
        }),
      );
      if (asset.type !== 'VIDEO' && asset.type !== 'AUDIO')
        throw new Error(`Asset ${assetId} is ${asset.type}; transcribe a VIDEO or AUDIO asset.`);
      const source = asset.type === 'VIDEO' ? 'sourceVideoUrl' : 'sourceAudioUrl';
      return handler({ ...fields, [source]: asset.url }, context);
    },
  };
}

function withJobWait(tool: JsonTool, label: string): JsonTool {
  const handler = tool.handler;
  const waitText = getOverride(tool.name)?.params?.wait;
  return {
    ...tool,
    // A description that already explains wait: true needs no generic hint.
    description: tool.description.includes('wait: true')
      ? tool.description
      : `${tool.description} Pass wait: true to wait for the job on the server.`,
    inputSchema: { ...tool.inputSchema, wait: waitText ? waitInput.describe(waitText) : waitInput },
    handler: async ({ wait, ...args }, context) => {
      const read = (signal = context?.signal) => handler(args, { ...context, signal });
      if (wait !== true) return read();
      return pollUntil(read, jobSettled, context, {
        describe: (job) => `${label} ${String(rawStatus(job) ?? 'pending').toLowerCase()}`,
      });
    },
  };
}

/**
 * The API holds one generation read for at most 10 seconds (its timeout input, 1-10,
 * default 5), so waiting out an 11-minute dub took about 90 calls, more than a chat turn
 * allows. Waiting, the call keeps reading on the server like jobs_wait: each read still
 * long-polls the API, and it returns once the generation settles or about 50 seconds pass.
 *
 * Agents left wait out on about 70% of reads (week of 2026-11-10), each returning in
 * about 40 ms and mostly unfinished, so an agent's read now waits unless it passes
 * wait: false. Reads that want an immediate answer keep it: the old name the status card
 * and Studio check with, and widget calls ChatGPT tags. jobs_get passes wait: false.
 * include=progress alone does not skip the wait: ChatGPT's model sent it on 37% of its
 * reads (week to 2026-11-23), each returned in about 400 ms unfinished, and the model
 * gave up before the video was ready. A wait that ends unsettled reads once more with
 * progress, so that caller still gets the percent and expected finish.
 * The generated input is unchanged, so every earlier call still works.
 */
const PROGRESS_READ_MS = 5_000;

function withGenerationWait(tool: JsonTool): JsonTool {
  const handler = tool.handler;
  // Without the API's wait input (an older spec), only an explicit wait: true can wait.
  const waitsByDefault = 'wait' in tool.inputSchema;
  return {
    ...tool,
    handler: async (args, context) => {
      if (!waits(args, context, waitsByDefault)) {
        // A single read leaves wait out: the API's default, and it refuses wait beside include.
        const { wait: _wait, ...once } = args;
        return annotateRead(await handler(once, context));
      }
      // The API refuses wait with include=progress (a bare 400). Waiting is what the
      // agent asked for, and the settled generation needs no progress, so drop include.
      const { include, ...rest } = args;
      const waitArgs = { ...(include === 'progress' ? rest : args), wait: true };
      const read = (signal = context?.signal) => handler(waitArgs, { ...context, signal });
      const last = await pollUntil(
        read,
        (job) => jobSettled(job) || stalledSince(job) !== undefined,
        context,
        {
          describe: (job) => `generation ${String(rawStatus(job) ?? 'pending').toLowerCase()}`,
        },
      );
      if (include === 'progress' && !jobSettled(last)) {
        // One quick read for the percent and expected finish, without wait (the API
        // refuses it beside include) and within a few seconds; the wait's own last read
        // stands if it cannot finish.
        const { wait: _wait, ...once } = rest;
        const deadline = combineSignals([
          ...(context?.signal ? [context.signal] : []),
          AbortSignal.timeout(PROGRESS_READ_MS),
        ]);
        try {
          return annotateRead(
            await handler({ ...once, include }, { ...context, signal: deadline.signal }),
          );
        } catch (error) {
          if (context?.signal?.aborted) throw error;
        } finally {
          deadline.dispose();
        }
      }
      return annotateRead(last);
    },
  };
}

function waits(
  args: Record<string, unknown>,
  context: ToolRequestContext | undefined,
  byDefault: boolean,
): boolean {
  if (args.wait !== undefined) return args.wait === true;
  if (!byDefault || context?.calledAs) return false;
  const source = getToolAnalytics()?.invocation_source;
  return source !== 'ui' && source !== 'background';
}

/**
 * A generation still running past its generationEstimate.supportAt has outlived the
 * time the API gives before support should look at it. Agents otherwise kept polling it
 * for 20 minutes or more. Measured on the API's own clock (serverTime) when it sends one.
 */
export function stalledSince(job: unknown): string | undefined {
  if (jobSettled(job) || !job || typeof job !== 'object') return undefined;
  const estimate = (job as { generationEstimate?: unknown }).generationEstimate;
  if (!estimate || typeof estimate !== 'object') return undefined;
  const { supportAt, serverTime } = estimate as { supportAt?: unknown; serverTime?: unknown };
  if (typeof supportAt !== 'string') return undefined;
  const due = Date.parse(supportAt);
  const server = typeof serverTime === 'string' ? Date.parse(serverTime) : Number.NaN;
  const now = Number.isNaN(server) ? Date.now() : server;
  return !Number.isNaN(due) && now >= due ? supportAt : undefined;
}

export const STALLED_NEXT_STEP =
  'Still running past supportAt, so it is delayed beyond its expected time and may be stuck. Stop waiting in this reply: tell the user it is delayed, give them the generation id to share with sync. support, and never create it again. It can still finish, so they can ask you to check it later.';

/** A final REJECTED or NO_OP read gets retryNote; one running past supportAt, stalled. */
function annotateRead(job: unknown): unknown {
  const note = retryNote(job);
  if (note) return { ...(job as Record<string, unknown>), retryNote: note };
  const since = stalledSince(job);
  if (since === undefined) return job;
  return { ...(job as Record<string, unknown>), stalled: { since, nextStep: STALLED_NEXT_STEP } };
}

/** One import attempt: the saved asset, or the 409 that says it is still downloading. */
type ImportAttempt = { asset: unknown } | { pending: ApiRequestError };

export async function attemptImport(
  handler: JsonTool['handler'],
  args: Record<string, unknown>,
  context: ToolRequestContext | undefined,
  signal = context?.signal,
): Promise<ImportAttempt> {
  try {
    return { asset: await handler(args, { ...context, signal }) };
  } catch (error) {
    if (isImportInProgress(error)) return { pending: error };
    throw error;
  }
}

export const importWaitOptions = {
  describe: (attempt: ImportAttempt) => {
    const progress = 'pending' in attempt ? attempt.pending.importDetails?.progress : undefined;
    return `importing${progress === undefined ? '' : ` ${progress}%`}`;
  },
  delayMs: (attempt: ImportAttempt) =>
    'pending' in attempt ? (attempt.pending.retryAfterMs ?? IMPORT_RETRY_MS) : undefined,
};

/** A social import answers 409 import_in_progress until the asset is saved. */
function withImportWait(tool: JsonTool): JsonTool {
  const handler = tool.handler;
  const waitText = getOverride(tool.name)?.params?.wait;
  return {
    ...tool,
    // A description that already explains wait: true needs no generic hint.
    description: tool.description.includes('wait: true')
      ? tool.description
      : `${tool.description} For a social link, pass wait: true to wait for the import on the server; a 409 import_in_progress then only means it is still downloading after about 50 seconds, so call again with the same input.`,
    inputSchema: { ...tool.inputSchema, wait: waitText ? waitInput.describe(waitText) : waitInput },
    handler: async ({ wait, ...args }, context) => {
      if (wait !== true) return handler(args, context);
      const last = await pollUntil(
        (signal) => attemptImport(handler, args, context, signal),
        (attempt) => 'asset' in attempt,
        context,
        importWaitOptions,
      );
      if ('pending' in last) throw last.pending;
      return last.asset;
    },
  };
}

export function adaptGeneratedTool(
  tool: McpToolDefinition,
  operation: ParsedOperation | undefined,
  http: HttpClient,
): McpToolDefinition {
  if (tool.resultFormat === 'mcp' || !operation) return tool;
  if (PROJECT_PATH.test(operation.path)) return withProjectIdAlias(tool);
  if (operation.method === 'post' && operation.path === '/v2/transcriptions')
    return withTranscriptionAsset(tool, http);
  if (operation.method === 'get' && operation.path === '/v2/transcriptions/{id}')
    return withJobWait(tool, 'transcription');
  if (operation.method === 'get' && operation.path === '/v2/transcriptions/{id}/speaker-analysis')
    return withJobWait(tool, 'speaker analysis');
  if (operation.method === 'post' && operation.path === '/v2/assets') return withImportWait(tool);
  if (operation.method === 'get' && operation.path === '/v2/generate/{id}')
    return withGenerationWait(tool);
  return tool;
}
