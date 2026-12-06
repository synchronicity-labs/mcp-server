import { z } from 'zod';

const resultUrl = z
  .string()
  .nullable()
  .describe(
    'Signed result URL when the generation is complete, named as in the API (GET /v2/generations/{id}). Copy this exact string verbatim; do not reconstruct, shorten, or edit it.',
  )
  .optional();

export const generationOutputSchema = {
  id: z.string().describe('Sync generation id.').optional(),
  projectId: z.string().nullable().describe('Sync project containing this generation.').optional(),
  status: z.string().describe('Current generation status.').optional(),
  model: z.string().describe('Model used for the generation.').optional(),
  outputMediaUrl: resultUrl,
  outputUrl: z
    .string()
    .nullable()
    .describe('Deprecated alias of outputMediaUrl, with the same value. Read outputMediaUrl.')
    .meta({ deprecated: true })
    .optional(),
  generationEstimate: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe(
      'Server-provided completion estimate and server clock. Use only for approximate remaining time; do not invent an estimate when absent.',
    ),
  outputDuration: z.number().nullable().describe('Output duration in seconds.').optional(),
  error: z.unknown().optional(),
  errorCode: z.unknown().optional(),
  warnings: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      'Only on a create: what the API changed or could not honour before starting. face_point_snapped: the point was just off one face (on hair, a hat or an ear) and was moved to its centre (from, to); tell the user which face is being lipsynced. face_point_unverified: no face was found at the point, which was sent unchanged and may fail; nearestFaces lists the faces found on that frame, so a retry can use a box center. active_speaker_detection_skipped_no_audio: auto_detect was asked for, but the video has no sound, so nobody can be heard talking and the default face is lipsynced; tell the user, and to choose the face, send frame_number and coordinates without auto_detect.',
    ),
};

/**
 * GET /v2/generate/{id} adds these with include=progress. The status card reads them, so
 * they must be listed here to pass createJsonToolResult; an older API omits them.
 */
export const generationReadOutputSchema = {
  ...generationOutputSchema,
  stalled: z
    .object({ since: z.string(), nextStep: z.string() })
    .optional()
    .describe(
      'Only while it still runs past generationEstimate.supportAt (since): it is delayed and may be stuck. Follow nextStep: stop waiting, tell the user, and never create it again.',
    ),
  retryNote: z
    .string()
    .optional()
    .describe('Only on REJECTED or NO_OP: what a retry needs. Follow it before trying again.'),
  progress: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Only with include=progress: stage (queued, processing, completed or failed), phase while it runs (queued, dubbing, rendering or finishing), percent (0-100), completedTasks, runningTasks and waitingTasks, estimatedFinishAt and estimatedTimeRemaining in seconds. The tasks are internal render steps, not shots or scenes; never present them as shots.',
    ),
  summary: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Only with include=progress: what the generation is, for display. title, preview ({type: image or video, url}), sourceLanguage and targetLanguage for a dub, and the input duration in seconds; each may be absent.',
    ),
};

/**
 * GET /v2/generations/{id} answers with the API's GenerationDto, whose names differ from
 * the Generation that /v2/generate returns. Keep the shared names, add the DTO's own.
 */
export const generationDtoOutputSchema = {
  ...generationOutputSchema,
  model: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .describe('Model used for the generation.')
    .optional(),
  modelName: z.string().describe('Name of the model used for the generation.').optional(),
  outputMediaLength: z.number().nullable().describe('Output duration in seconds.').optional(),
  outputDuration: z
    .number()
    .nullable()
    .describe('Deprecated alias of outputMediaLength, with the same value.')
    .meta({ deprecated: true })
    .optional(),
  potentialError: z.unknown().optional(),
};

export const uploadMediaOutputSchema = {
  assetId: z.string().describe('Durable Sync asset id for the uploaded file.'),
  mediaType: z.enum(['video', 'image', 'audio']).describe('Uploaded media type.'),
  assetType: z.enum(['VIDEO', 'IMAGE', 'AUDIO']).describe('Sync asset type.'),
  input: z
    .object({
      type: z.enum(['video', 'image', 'audio']),
      assetId: z.string(),
    })
    .describe('Generation input object that can be passed to Sync generation tools.'),
};
