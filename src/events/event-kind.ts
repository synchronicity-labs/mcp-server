import type { z } from 'zod';
import { ApiRequestError, type HttpClient } from '../http-client.js';
import { MAX_LISTED, type Watched } from './watch-state.js';

/**
 * One event the server publishes: its events/list entry, the arguments a subscription
 * takes, how to read the account's jobs of that kind, and the payload for a finished one.
 */
export type EventKind<Args = Record<string, unknown>, Job extends Watched = Watched> = {
  definition: { name: string } & Record<string, unknown>;
  arguments: z.ZodType<Args>;
  /** Named in the refusal for arguments the schema does not take. */
  argumentsHint: string;
  /** The one job a subscription names, if it names one. */
  single: (args: Args) => string | undefined;
  /**
   * The newest jobs, newest first: back to `since` (epoch ms) when set, so a burst of more
   * than one page between reads is not missed; one page on the first read.
   */
  list: (api: HttpClient, args: Args, since?: number) => Promise<Job[]>;
  /** One job, or undefined when it no longer exists or no longer matches the arguments. */
  read: (api: HttpClient, id: string, args: Args) => Promise<Job | undefined>;
  data: (job: Job) => { status: string } & Record<string, unknown>;
};

export const clip = (value: unknown, max: number): string | null =>
  typeof value === 'string' ? value.slice(0, max) : null;

/** A job by path, or undefined when the API says it no longer exists. */
export async function readOrGone(api: HttpClient, path: string): Promise<unknown> {
  try {
    return await api.request('get', path);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return undefined;
    throw error;
  }
}

export const PAGE_SIZE = 50;
const MAX_PAGES = MAX_LISTED / PAGE_SIZE;

/**
 * Pages of a newest-first list, following `nextCursor` until a page ends before `since`,
 * comes back short, or MAX_PAGES is reached. Without `since`, one page.
 */
export async function pageBack<Job extends Watched>(
  fetchPage: (cursor?: string) => Promise<Job[]>,
  since?: number,
): Promise<Job[]> {
  const jobs: Job[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await fetchPage(cursor);
    jobs.push(...batch);
    const last = batch.at(-1);
    if (since === undefined || !last || batch.length < PAGE_SIZE) break;
    const created = last.createdAt ? Date.parse(last.createdAt) : Number.NaN;
    if (!Number.isFinite(created) || created < since) break;
    cursor = last.id;
  }
  return jobs;
}
