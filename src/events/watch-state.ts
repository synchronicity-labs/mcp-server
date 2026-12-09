import { z } from 'zod';
import { isTerminal, jobStatus } from '../tools/job-status.js';

/**
 * The bookkeeping every event kind shares: which finished jobs to announce, and the
 * state that doubles as the replay cursor. Pure; subscriptions.ts does the reads.
 */

/** What the watcher reads of a job; each kind maps its API shape to this. */
export type Watched = { id: string; status?: string; createdAt?: string };

// Generation and batch ids, and nothing that could smuggle markup into a cursor.
const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export function isFinished(job: Watched): boolean {
  return job.status !== undefined && isTerminal(jobStatus(job));
}

/**
 * What a subscription has seen. Small and self-contained, so it doubles as the replay
 * cursor: after a restart, ChatGPT's refresh hands it back and nothing in flight is lost.
 */
export type WatchState = {
  /** Jobs created at or after this instant are new to the subscription. */
  since: string;
  /** Still running when last seen: announce each when it finishes. */
  pending: string[];
  /** Announced, created near `since`, kept only to skip them on the next read. */
  announced: string[];
  /** False until the first read records what was already running. */
  primed: boolean;
};

/** The most jobs one read lists: five pages of 50 (event-kind.ts pages within it). */
export const MAX_LISTED = 250;
// Running jobs a subscription tracks; plan concurrency limits keep real counts far lower.
const MAX_PENDING = 300;
const MAX_ANNOUNCED = 200;
// A delivery's cursor also holds the rest of its read's announcements (withUndelivered).
const MAX_CURSOR_PENDING = MAX_PENDING + MAX_LISTED;
/** Fits MAX_CURSOR_PENDING + MAX_ANNOUNCED ids, base64url-encoded, with room to spare. */
export const MAX_CURSOR_LENGTH = 131_072;
// A job can commit to the list a little after a newer one; re-read this far back.
const SINCE_MARGIN_MS = 2 * 60_000;

export function initialState(now = Date.now()): WatchState {
  return { since: new Date(now).toISOString(), pending: [], announced: [], primed: false };
}

const cursorSchema = z.object({
  v: z.literal(1),
  s: z.iso.datetime({ offset: true }),
  p: z.array(jobId).max(MAX_CURSOR_PENDING),
  a: z.array(jobId).max(MAX_ANNOUNCED),
  /** Whether the first read has run; absent means it has. */
  f: z.boolean().optional(),
});

export function encodeCursor(state: WatchState): string {
  return Buffer.from(
    JSON.stringify({ v: 1, s: state.since, p: state.pending, a: state.announced, f: state.primed }),
  ).toString('base64url');
}

/** The state a cursor carries, or undefined when it is not one this server issued. */
export function decodeCursor(cursor: string): WatchState | undefined {
  if (cursor.length > MAX_CURSOR_LENGTH) return undefined;
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (!parsed.success) return undefined;
    return {
      since: parsed.data.s,
      pending: parsed.data.p,
      announced: parsed.data.a,
      primed: parsed.data.f ?? true,
    };
  } catch {
    return undefined;
  }
}

const time = (value: string | undefined) => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * One read of the account's newest jobs (generations or batches): which finished ones to announce, and the
 * state after. `listed` is newest first. Pending generations missing from it are returned
 * in `toRead`, for the caller to read one by one and pass to `settle`.
 */
export function observe<T extends Watched>(
  state: WatchState,
  listed: readonly T[],
): { announce: T[]; state: WatchState; toRead: string[] } {
  const pending = new Set(state.pending);
  const announced = new Set(state.announced);
  const since = time(state.since) ?? 0;
  const announce: T[] = [];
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

/** A pending job read on its own: announce it if finished, forget it if gone. */
export function settle<T extends Watched>(
  state: WatchState,
  id: string,
  generation: T | undefined,
): { announce?: T; state: WatchState } {
  // Still running: move it to the back, so every pending job takes its turn to be read.
  if (generation && !isFinished(generation)) {
    return { state: { ...state, pending: [...state.pending.filter((p) => p !== id), id] } };
  }
  const next = { ...state, pending: state.pending.filter((pendingId) => pendingId !== id) };
  if (!generation) return { state: next };
  return {
    announce: generation,
    state: { ...next, announced: [...next.announced, id].slice(-MAX_ANNOUNCED) },
  };
}

/**
 * The state to send with one of several announcements from the same read: the ones not
 * yet sent stay pending, so a restart between deliveries announces them again.
 */
export function withUndelivered(state: WatchState, ids: readonly string[]): WatchState {
  if (ids.length === 0) return state;
  const later = new Set(ids);
  return {
    ...state,
    pending: [...state.pending.filter((id) => !later.has(id)), ...ids],
    announced: state.announced.filter((id) => !later.has(id)),
  };
}
