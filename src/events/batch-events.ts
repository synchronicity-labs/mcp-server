import { z } from 'zod';
import type { HttpClient } from '../http-client.js';
import { jobStatus } from '../tools/job-status.js';
import { clip, type EventKind, PAGE_SIZE, readOrGone } from './event-kind.js';

/**
 * The `batch.completed` event: a batch of generations (batches_create) finished. Batches
 * run longest of anything Sync makes, so they are what people least want to wait on.
 */

export const BATCH_COMPLETED = 'batch.completed';

const BATCH_ID_PATTERN = '^[A-Za-z0-9_-]{1,100}$';

export const BATCH_COMPLETED_DEFINITION = {
  name: BATCH_COMPLETED,
  description:
    'A Sync batch (many lipsyncs started together with batches_create) finished. Sent once per batch when it reaches COMPLETED or FAILED, with how many generations succeeded and failed and the JSONL result file. Covers batches started after subscribing and those still running at that time. Filter to one batch with batch_id.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: {
      batch_id: {
        type: 'string',
        pattern: BATCH_ID_PATTERN,
        description: 'Only this batch, such as one batches_create just returned.',
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      batch_id: { type: 'string', description: 'Read it with batches_get.' },
      status: {
        type: 'string',
        enum: ['COMPLETED', 'FAILED'],
        description: 'COMPLETED can still include failed generations; see failed_count.',
      },
      total_generations: { type: ['integer', 'null'] },
      success_count: { type: ['integer', 'null'] },
      failed_count: { type: ['integer', 'null'] },
      output_url: {
        type: ['string', 'null'],
        description: 'The JSONL file with one result per generation.',
      },
      created_at: { type: ['string', 'null'] },
    },
    required: ['batch_id', 'status'],
    additionalProperties: false,
  },
} as const;

export const batchEventArguments = z
  .object({ batch_id: z.string().regex(new RegExp(BATCH_ID_PATTERN)).optional() })
  .strict();
export type BatchEventArguments = z.infer<typeof batchEventArguments>;

/** An API batch, with `createdAt` added for the shared watcher. */
export type BatchSnapshot = {
  id: string;
  status?: string;
  createdAt?: string;
  created_at?: string;
  metrics?: {
    total_generations?: number;
    success_count?: number;
    failed_count?: number;
  };
  outputUrl?: string | null;
};

function snapshot(value: unknown): BatchSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const batch = value as BatchSnapshot;
  if (typeof batch.id !== 'string') return undefined;
  return { ...batch, createdAt: batch.created_at };
}

const count = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) ? value : null;

export const batchEvents: EventKind<BatchEventArguments, BatchSnapshot> = {
  definition: BATCH_COMPLETED_DEFINITION,
  arguments: batchEventArguments,
  argumentsHint: 'batch_id',
  single: (args) => args.batch_id,
  async list(api: HttpClient, _args, since) {
    // created_after does the paging back: every batch since the last read, in one page.
    const listed = await api.request('get', '/v2/batch', {
      query: {
        limit: String(PAGE_SIZE),
        ...(since === undefined ? {} : { created_after: new Date(since).toISOString() }),
      },
    });
    return Array.isArray(listed)
      ? listed.map(snapshot).filter((batch): batch is BatchSnapshot => batch !== undefined)
      : [];
  },
  read: async (api, id) => snapshot(await readOrGone(api, `/v2/batch/${encodeURIComponent(id)}`)),
  data: (batch) => ({
    batch_id: batch.id,
    status: jobStatus(batch) === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
    total_generations: count(batch.metrics?.total_generations),
    success_count: count(batch.metrics?.success_count),
    failed_count: count(batch.metrics?.failed_count),
    output_url: clip(batch.outputUrl || null, 4096),
    created_at: clip(batch.created_at, 64),
  }),
};
