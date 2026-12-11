import { z } from 'zod';

const NUMERIC = /^-?\d+(?:\.\d+)?$/;

/**
 * A pixel coordinate. ChatGPT and Codex keep a tool snapshot until the app is rescanned,
 * and one still lists coordinates as strings, so "640" is read as 640. The listed schema
 * stays { type: number }.
 */
const pixel = z.preprocess(
  (value) => (typeof value === 'string' && NUMERIC.test(value.trim()) ? Number(value) : value),
  z.number(),
);

/**
 * zod names no field when both union branches refuse the value ("Invalid input" on
 * active_speaker_detection), so name the object branch's first failing field.
 */
function speakerDetectionError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== 'invalid_union') return undefined;
  const inner = issue.errors.flat().find((each) => each.path.length > 0);
  if (inner?.path[0] === 'coordinates')
    return 'coordinates must be [x, y], two numbers such as [640, 360]';
  if (inner) return `${inner.path.join('.')}: ${inner.message}`;
  return 'expected true, false or an object such as { auto_detect: true } or { frame_number, coordinates: [x, y] }';
}

// Public model controls accepted by the generation API. Do not expose service-only options.
export const modelOptionsSchema = z
  .object({
    preserve_background_audio: z
      .boolean()
      .optional()
      .describe(
        "Keep the source video's music and background sounds under the replacement speech.",
      ),
    sync_mode: z
      .enum(['bounce', 'loop', 'cut_off', 'silence', 'remap'])
      .optional()
      .describe(
        'How to fit audio and video of different lengths: bounce (play the video forward, then in reverse), loop, cut_off (stop at the shorter input), silence (pad with silence to the longer input) or remap (change the video speed to match the audio).',
      ),
    temperature: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .optional()
      .describe('How expressive the mouth movement is, from 0 to 1. Omit for the model default.'),
    active_speaker_detection: z
      .union(
        [
          z.boolean(),
          z
            .object({
              auto_detect: z
                .boolean()
                .optional()
                .describe('Find the person speaking automatically.'),
              use_v2: z
                .boolean()
                .optional()
                .describe('Use the second-generation speaker detector.'),
              v3: z.boolean().optional().describe('Use the third-generation speaker detector.'),
              face_image: z
                .string()
                .optional()
                .describe("URL of a reference image of the speaker's face."),
              frame_number: z
                .number()
                .int()
                .nonnegative()
                .optional()
                .describe('Zero-based video frame that coordinates refer to.'),
              coordinates: z
                .array(pixel)
                .length(2)
                .optional()
                .describe(
                  "[x, y] pixel on the middle of the speaker's face (between the eyes and the mouth, not hair, a hat or the body) on frame_number, in the upright video frame or the image. On a video, a point just off one face is moved onto it; the result's warnings say so.",
                ),
            })
            .strict(),
        ],
        { error: speakerDetectionError },
      )
      .optional()
      .describe(
        'Which face to lipsync when several people are visible: true or { auto_detect: true } to find the speaker, or frame_number plus coordinates to pick one. On a still image with several faces, send frame_number 0 and coordinates on the face to animate; only that face moves. Omit for a single face.',
      ),
    occlusion_detection_enabled: z
      .boolean()
      .optional()
      .describe(
        'Keep hands, microphones and other objects that pass in front of the mouth in front of it. Slower.',
      ),
    reasoning_enabled: z
      .boolean()
      .optional()
      .describe('Only lipsync-2-pro supports reasoning; it is ignored for other models.'),
    model_mode: z
      .enum(['lips', 'face', 'head'])
      .optional()
      .describe('How much of the face the model may change: lips, face or head.'),
  })
  .strict()
  .describe('Optional model controls. Omit any field to use its default.');

/** Models that charge more with reasoning on; every other model has none. */
export const REASONING_MODELS = new Set(['lipsync-2-pro', 'sync-2-pro']);

/**
 * The API takes speaker detection as an object; agents may send a boolean. Agents also
 * turn on reasoning for models without it, so drop it rather than fail the whole
 * request. A still image keeps only a picked point: that face talks and the others stay
 * still. Automatic detection has nothing to detect on a still, so it is dropped.
 */
export function parseModelOptions(
  value: unknown,
  request: { model: string; image?: boolean },
): z.infer<typeof modelOptionsSchema> | undefined {
  const options = modelOptionsSchema.optional().parse(value);
  if (!options) return options;
  if (typeof options.active_speaker_detection === 'boolean') {
    options.active_speaker_detection = { auto_detect: options.active_speaker_detection };
  }
  if (!REASONING_MODELS.has(request.model)) delete options.reasoning_enabled;
  if (request.image && !options.active_speaker_detection?.coordinates)
    delete options.active_speaker_detection;
  return options;
}
