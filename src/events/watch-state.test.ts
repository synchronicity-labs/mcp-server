import { describe, expect, it } from 'vitest';
import { eventData, type GenerationSnapshot } from './generation-events.js';
import {
  decodeCursor,
  encodeCursor,
  initialState,
  observe,
  settle,
  withUndelivered,
} from './watch-state.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const gen = (n: number, status: string, createdOffset: number): GenerationSnapshot => ({
  id: id(n),
  status,
  createdAt: at(createdOffset),
  model: 'lipsync-2',
  outputUrl: status === 'COMPLETED' ? `https://cdn.example/${n}.mp4` : null,
});

describe('observe', () => {
  it('on the first read, watches what is running and ignores what already finished', () => {
    const first = observe(initialState(T0), [
      gen(3, 'PROCESSING', -60_000),
      gen(2, 'COMPLETED', -120_000),
      gen(1, 'FAILED', -600_000),
    ]);
    expect(first.announce).toEqual([]);
    expect(first.state.pending).toEqual([id(3)]);
    expect(first.state.primed).toBe(true);
  });

  it('announces a watched generation once it finishes, and only once', () => {
    let state = observe(initialState(T0), [gen(3, 'PROCESSING', -60_000)]).state;
    const done = observe(state, [gen(3, 'COMPLETED', -60_000)]);
    expect(done.announce.map((g) => g.id)).toEqual([id(3)]);
    state = done.state;
    expect(state.pending).toEqual([]);
    expect(observe(state, [gen(3, 'COMPLETED', -60_000)]).announce).toEqual([]);
  });

  it('announces a generation started and finished between two reads', () => {
    const state = observe(initialState(T0), []).state;
    const next = observe(state, [gen(4, 'COMPLETED', 5_000), gen(2, 'COMPLETED', -120_000)]);
    expect(next.announce.map((g) => g.id)).toEqual([id(4)]);
  });

  it('asks to read pending generations that fell off the newest page', () => {
    const state = observe(initialState(T0), [gen(3, 'PROCESSING', -60_000)]).state;
    expect(observe(state, [gen(9, 'PROCESSING', 10_000)]).toRead).toEqual([id(3)]);
  });

  it('moves the watermark forward with a margin, never back', () => {
    const state = observe(initialState(T0), []).state;
    const later = observe(state, [gen(5, 'PROCESSING', 10 * 60_000)]).state;
    expect(Date.parse(later.since)).toBe(T0 + 8 * 60_000);
    expect(observe(later, []).state.since).toBe(later.since);
  });
});

describe('settle', () => {
  it('announces a finished pending generation and forgets a deleted one', () => {
    const state = { ...initialState(T0), pending: [id(1), id(2)], primed: true };
    const finished = settle(state, id(1), gen(1, 'REJECTED', 0));
    expect(finished.announce?.id).toBe(id(1));
    expect(finished.state.pending).toEqual([id(2)]);
    const gone = settle(finished.state, id(2), undefined);
    expect(gone.announce).toBeUndefined();
    expect(gone.state.pending).toEqual([]);
    // Still running: it goes to the back, so the next pending one is read first next time.
    expect(settle(state, id(1), gen(1, 'PROCESSING', 0)).state.pending).toEqual([id(2), id(1)]);
  });
});

describe('cursor', () => {
  it('round-trips the watch state and rejects anything else', () => {
    const state = { since: at(0), pending: [id(1)], announced: [id(2)], primed: true };
    expect(decodeCursor(encodeCursor(state))).toEqual(state);
    expect(decodeCursor('not-a-cursor')).toBeUndefined();
    expect(
      decodeCursor(
        Buffer.from(JSON.stringify({ v: 1, s: at(0), p: ['<x>'], a: [] })).toString('base64url'),
      ),
    ).toBeUndefined();
  });
});

describe('eventData', () => {
  it('maps NO_OP to FAILED with its code and hides the unchanged input as output', () => {
    expect(
      eventData({
        id: id(1),
        status: 'NO_OP',
        outputUrl: 'https://cdn.example/input.mp4',
        error: 'No face detected',
        errorCode: 'no_face_detected',
      }),
    ).toMatchObject({
      status: 'FAILED',
      output_url: null,
      error: 'No face detected',
      error_code: 'no_face_detected',
    });
    // The list names the output outputMediaUrl.
    expect(
      eventData({ id: id(3), status: 'COMPLETED', outputMediaUrl: 'https://cdn.example/3.mp4' }),
    ).toMatchObject({ output_url: 'https://cdn.example/3.mp4' });
    expect(eventData(gen(2, 'COMPLETED', 0))).toMatchObject({
      status: 'COMPLETED',
      output_url: 'https://cdn.example/2.mp4',
      error: null,
    });
  });
});

describe('withUndelivered', () => {
  it('keeps announcements not yet sent pending in the cursor', () => {
    const state = { since: at(0), pending: [id(1)], announced: [id(2), id(3)], primed: true };
    expect(withUndelivered(state, [id(3)])).toEqual({
      since: at(0),
      pending: [id(1), id(3)],
      announced: [id(2)],
      primed: true,
    });
    expect(withUndelivered(state, [])).toBe(state);
  });

  it('carries whether the first read ran', () => {
    expect(decodeCursor(encodeCursor(initialState(T0)))?.primed).toBe(false);
  });
});
