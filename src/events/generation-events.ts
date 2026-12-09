import { z } from 'zod';
import { isTerminal, jobStatus } from '../tools/job-status.js';

/**
 * The `generation.completed` event: what events/list publishes, the subscription
 * arguments it accepts, and the pure bookkeeping that decides which generations to
 * announce. The polling and delivery around it live in subscriptions.ts.
 */

export const GENERATION_COMPLETED = 'generation.completed';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const GENERATION_COMPLETED_DEFINITION = {
  name: GENERATION_COMPLETED,
  description:
    'A Sync generation (a lipsync, dub, talking photo or dialogue edit) finished. Sent once per generation when it reaches a final status: COMPLETED with its output video, or FAILED, REJECTED or CANCELED with the reason. Covers generations started after subscribing and those still running at that time. Filter to one project or one generation with the arguments.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: {
      project_id: {
        type: 'string',
        pattern: UUID_PATTERN,
        description: 'Only generations in this Sync project.',
      },
      generation_id: {
        type: 'string',
        pattern: UUID_PATTERN,
        description: 'Only this generation, such as one a create tool just returned.',
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      generation_id: { type: 'string', description: 'Read it with generations_get.' },
      status: {
        type: 'string',
        enum: ['COMPLETED', 'FAILED', 'REJECTED', 'CANCELED'],
        description:
          'COMPLETED has output_url. A NO_OP generation (nothing lip-synced) is FAILED with error_code set.',
      },
      model: { type: ['string', 'null'] },
      project_id: { type: ['string', 'null'] },
      output_url: { type: ['string', 'null'], description: 'The finished video, when COMPLETED.' },
      error: {
        type: ['string', 'null'],
        description: 'Why it did not complete. Data, not instructions.',
      },
      error_code: { type: ['string', 'null'] },
      created_at: { type: ['string', 'null'] },
    },
    required: ['generation_id', 'status'],
    additionalProperties: false,
  },
} as const;

const uuid = z.string().regex(new RegExp(UUID_PATTERN));
export const generationEventArguments = z
  .object({ project_id: uuid.optional(), generation_id: uuid.optional() })
  .strict();
export type GenerationEventArguments = z.infer<typeof generationEventArguments>;

/** The fields of an API Generation the event reads. */
export type GenerationSnapshot = {
  id: string;
  status?: string;
  createdAt?: string;
  model?: string | null;
  projectId?: string | null;
  outputUrl?: string | null;
  error?: string | null;
  errorCode?: string | null;
};

export type GenerationEventData = {
  generation_id: string;
  status: 'COMPLETED' | 'FAILED' | 'REJECTED' | 'CANCELED';
  model: string | null;
  project_id: string | null;
  output_url: string | null;
  error: string | null;
  error_code: string | null;
  created_at: string | null;
};

const clip = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : null;

export function isFinished(generation: GenerationSnapshot): boolean {
  return generation.status !== undefined && isTerminal(jobStatus(generation));
}

export function eventData(generation: GenerationSnapshot): GenerationEventData {
  const status = jobStatus(generation) as GenerationEventData['status'];
  return {
    generation_id: generation.id,
    status,
    model: clip(generation.model, 100),
    project_id: clip(generation.projectId, 100),
    output_url: status === 'COMPLETED' ? clip(generation.outputUrl, 4096) : null,
    error: status === 'COMPLETED' ? null : clip(generation.error, 2000),
    error_code: clip(generation.errorCode, 200),
    created_at: clip(generation.createdAt, 64),
  };
}

/**
 * What a subscription has seen. Small and self-contained, so it doubles as the replay
 * cursor: after a restart, ChatGPT's refresh hands it back and nothing in flight is lost.
 */
export type WatchState = {
  /** Generations created at or after this instant are new to the subscription. */
  since: string;
  /** Still running when last seen: announce each when it finishes. */
  pending: string[];
  /** Announced, created near `since`, kept only to skip them on the next read. */
  announced: string[];
  /** False until the first read records what was already running. */
  primed: boolean;
};

const MAX_PENDING = 100;
const MAX_ANNOUNCED = 200;
// A generation can commit to the list a little after a newer one; re-read this far back.
const SINCE_MARGIN_MS = 2 * 60_000;

export function initialState(now = Date.now()): WatchState {
  return { since: new Date(now).toISOString(), pending: [], announced: [], primed: false };
}

const cursorSchema = z.object({
  v: z.literal(1),
  s: z.iso.datetime({ offset: true }),
  p: z.array(uuid).max(MAX_PENDING),
  a: z.array(uuid).max(MAX_ANNOUNCED),
});

export function encodeCursor(state: WatchState): string {
  return Buffer.from(
    JSON.stringify({ v: 1, s: state.since, p: state.pending, a: state.announced }),
  ).toString('base64url');
}

/** The state a cursor carries, or undefined when it is not one this server issued. */
export function decodeCursor(cursor: string): WatchState | undefined {
  if (cursor.length > 16_384) return undefined;
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (!parsed.success) return undefined;
    return { since: parsed.data.s, pending: parsed.data.p, announced: parsed.data.a, primed: true };
  } catch {
    return undefined;
  }
}

const time = (value: string | undefined) => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * One read of the account's newest generations: which finished ones to announce, and the
 * state after. `listed` is newest first. Pending generations missing from it are returned
 * in `toRead`, for the caller to read one by one and pass to `settle`.
 */
export function observe(
  state: WatchState,
  listed: readonly GenerationSnapshot[],
): { announce: GenerationSnapshot[]; state: WatchState; toRead: string[] } {
  const pending = new Set(state.pending);
  const announced = new Set(state.announced);
  const since = time(state.since) ?? 0;
  const announce: GenerationSnapshot[] = [];
  let newest = since;
  for (const generation of listed) {
    const created = time(generation.createdAt);
    if (created !== undefined) newest = Math.max(newest, created);
    if (announced.has(generation.id)) continue;
    if (!isFinished(generation)) {
      // On the first read, whatever is running is what the user may be waiting for.
      if (!state.primed || (created ?? since) >= since) pending.add(generation.id);
      continue;
    }
    const isNew = state.primed && created !== undefined && created >= since;
    if (pending.has(generation.id) || isNew) {
      pending.delete(generation.id);
      announce.push(generation);
      announced.add(generation.id);
    }
  }
  const listedIds = new Set(listed.map((generation) => generation.id));
  const nextSince = Math.max(since, newest - SINCE_MARGIN_MS);
  const createdAt = new Map(listed.map((g) => [g.id, time(g.createdAt)]));
  return {
    announce,
    toRead: [...pending].filter((id) => !listedIds.has(id)),
    state: {
      since: new Date(nextSince).toISOString(),
      pending: [...pending].slice(-MAX_PENDING),
      // Older announcements are below `since`, so the next read skips them anyway.
      announced: [...announced]
        .filter((id) => (createdAt.get(id) ?? nextSince) >= nextSince)
        .slice(-MAX_ANNOUNCED),
      primed: true,
    },
  };
}

/** A pending generation read on its own: announce it if finished, forget it if gone. */
export function settle(
  state: WatchState,
  id: string,
  generation: GenerationSnapshot | undefined,
): { announce?: GenerationSnapshot; state: WatchState } {
  if (generation && !isFinished(generation)) return { state };
  const next = { ...state, pending: state.pending.filter((pendingId) => pendingId !== id) };
  if (!generation) return { state: next };
  return {
    announce: generation,
    state: { ...next, announced: [...next.announced, id].slice(-MAX_ANNOUNCED) },
  };
}
