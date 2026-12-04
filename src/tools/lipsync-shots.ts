import { z } from 'zod';
import { parseModelOptions } from './model-options.js';

/**
 * lipsync_create `shots`: the video's camera shots, sent as options.shots to replace the
 * pipeline's own shot detection, which misses jump cuts. Same shape as faces_get-timeline
 * shots, so an agent passes those as is. Listed only to accounts with lipsync_planning
 * (PARAMETER_FEATURES in account-features.ts); the API refuses it for others.
 */
export const lipsyncShotsInput = z
  .array(
    z
      .object({
        startFrame: z
          .number()
          .int()
          .nonnegative()
          .describe('First frame of the shot, counted from 0 at the video’s first frame.'),
        endFrame: z
          .number()
          .int()
          .positive()
          .describe('Frame after the shot’s last one (exclusive): the next shot’s startFrame.'),
      })
      .strict(),
  )
  .min(1)
  .max(2000)
  .optional()
  .describe(
    'The video’s camera shots, replacing Sync’s own shot detection, which misses jump cuts (same camera, footage removed). Start from faces_get-timeline shots and add a boundary at each cut it missed. Every boundary must be a real cut: a boundary in mid-shot makes the mouth jump, and a shot that starts a few frames before a real cut gets the wrong face on those frames. In video order: the first starts at frame 0 and each starts at the previous endFrame. sync-3, sync-3-pro or studio-1 with a video only. Omit to let Sync detect shots.',
  );

type Shot = { startFrame: number; endFrame: number };

function assertContiguous(shots: Shot[]): void {
  shots.forEach((shot, index) => {
    const start = index === 0 ? 0 : shots[index - 1]!.endFrame;
    if (shot.startFrame !== start)
      throw new Error(
        `shots[${index}].startFrame must be ${start}: the first shot starts at frame 0 and each starts at the previous endFrame.`,
      );
    if (shot.endFrame <= shot.startFrame)
      throw new Error(`shots[${index}].endFrame must be after its startFrame (exclusive end).`);
  });
}

/** lipsync_create's options, with `shots` checked and added as options.shots. */
export function parseLipsyncOptions(
  args: Record<string, unknown>,
  request: { model: string; image?: boolean },
) {
  const options = parseModelOptions(args.options, request);
  const shots = lipsyncShotsInput.parse(args.shots);
  if (!shots) return options;
  if (request.image) throw new Error('shots needs a video input; an image has no shots.');
  assertContiguous(shots);
  return {
    ...options,
    shots: shots.map((shot) => ({ start_frame: shot.startFrame, end_frame: shot.endFrame })),
  };
}

/**
 * Faces the face detector cannot use: agent reports of a camel, a panda, cartoon elephants
 * and fruit ended REJECTED or NO_OP. Shared by the lipsync and dubbing descriptions.
 */
export const HUMAN_FACE_CHECK =
  'Lipsync needs a human or human-like face: animals, animal cartoons and objects with faces usually fail face detection (REJECTED or NO_OP), so say so and ask before a paid try.';

/**
 * Shots that agent feedback reports as COMPLETED with lips that barely moved (CRAFT-8549).
 * Shared by lipsync_create, in every profile's wording, and lipsync_create-timeline.
 */
export const HARD_SHOT_CHECK =
  `${HUMAN_FACE_CHECK} ` +
  'Hard shots can finish COMPLETED with lips that barely move: a face turned toward profile, a small face the model has to enlarge, several faces or a crowd, a microphone or hand over the mouth, a face hidden for part of the shot, singing over music, or a still photo saved as a video. ' +
  'Before paying for a video like that, when the faces tools are available run faces_detect, then faces_get-people or faces_get-timeline when listed, else faces_get, and pick the face yourself with options.active_speaker_detection { frame_number, coordinates: [x, y] } (on lipsync_create-timeline, a clip speaker). ' +
  'On a still image with several faces, pick the one to animate with options.active_speaker_detection { frame_number: 0, coordinates: [x, y] } at the middle of that face, read from the image itself (the faces tools read videos only); the other faces stay still. Cartoon or anime faces the detector misses may still move, so for those, or for a very small face, suggest a tighter crop of the one face. ' +
  'For a song, drive the lipsync with the vocals stem from stems_separate when available; the output then plays only that stem, so say so. For a still photo saved as a video, ask for the photo and pass it as the image instead. ' +
  'Tell the person, before spending, that the shot is hard and why, what you will do about it, and that the lips may still barely move.';
