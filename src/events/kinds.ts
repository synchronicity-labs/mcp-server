import { BATCH_COMPLETED, batchEvents } from './batch-events.js';
import type { EventKind } from './event-kind.js';
import { GENERATION_COMPLETED, generationEvents } from './generation-events.js';

/** Every event events/list publishes, by name. */
export const EVENT_KINDS: ReadonlyMap<string, EventKind> = new Map<string, EventKind>([
  [GENERATION_COMPLETED, generationEvents as unknown as EventKind],
  [BATCH_COMPLETED, batchEvents as unknown as EventKind],
]);
