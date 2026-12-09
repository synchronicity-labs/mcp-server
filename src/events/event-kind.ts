import type { z } from 'zod';
import { ApiRequestError, type HttpClient } from '../http-client.js';
import type { Watched } from './watch-state.js';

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
  /** The newest jobs, newest first. */
  list: (api: HttpClient, args: Args) => Promise<Job[]>;
  /** One job, or undefined when it no longer exists. */
  read: (api: HttpClient, id: string) => Promise<Job | undefined>;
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
