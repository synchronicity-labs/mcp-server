import { rawStatus } from './job-status.js';

/**
 * What a retry of a REJECTED or NO_OP generation needs, added to generations_get reads.
 * Agents resent a changed request (auto_detect instead of a point) with the same
 * idempotencyKey and got the old REJECTED generation back, and retried animal and cartoon
 * faces that the face detector cannot use (agent reports, 11-27 to 11-29).
 */
export const RETRY_KEY_NOTE =
  'A retry that changes anything (inputs, options, the face or the model) needs a new idempotencyKey: the same key returns this generation again, not a new one.';

export const NON_HUMAN_FACE_NOTE =
  'Lipsync needs a human or human-like face. If this face is an animal, an animal cartoon or an object with a face, that is the likely cause and another try will likely end the same way, so tell the user before trying again.';

// The API's face codes (sync-api-v2 packages/common/src/errors.ts).
const FACE_ERROR_CODES = new Set([
  'generation_input_face_selection_invalid',
  'generation_lipsync_skipped',
  'generation_lipsync_skipped_no_face',
  'generation_lipsync_skipped_speaker_not_found',
  'generation_lipsync_skipped_no_active_speaker',
]);

/** The note for a REJECTED or NO_OP generation; undefined for any other state. */
export function retryNote(job: unknown): string | undefined {
  const status = rawStatus(job);
  if (status !== 'REJECTED' && status !== 'NO_OP') return undefined;
  const code = (job as { errorCode?: unknown }).errorCode;
  return typeof code === 'string' && FACE_ERROR_CODES.has(code)
    ? `${NON_HUMAN_FACE_NOTE} ${RETRY_KEY_NOTE}`
    : RETRY_KEY_NOTE;
}
