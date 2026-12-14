import assert from 'node:assert/strict';
import test from 'node:test';
import { recordingPaintTrack, registerRecordingPaintTrack, waitForCameraPaint } from '../src/utils/recordingPaintedVideoSource.ts';

function setup(stable = true) {
  const video = Object.assign(new EventTarget(), { readyState: 'live', enabled: true, muted: false }) as MediaStreamTrack;
  const stream = { getVideoTracks: () => [video] } as MediaStream;
  const recorder = { stream, usesPaintedVideoFrames: true };
  const draw = registerRecordingPaintTrack(video, {} as HTMLCanvasElement, { stableBetweenPaints: stable });
  return { recorder, draw, video, track: recordingPaintTrack(video)! };
}

test('camera setup waits for real pixels after a stale preview and detaches after a draw', async () => {
  const { recorder, draw, track } = setup();
  draw(performance.now() - 400);
  const next = waitForCameraPaint(recorder);
  assert.ok(next);
  assert.equal(track.listeners.size, 1);
  draw();
  await next;
  assert.equal(track.listeners.size, 0);
  assert.equal(waitForCameraPaint(recorder), undefined);
});

test('never blocks native, program or muted tracks, nor fabricates a starting image on timeout or end', async () => {
  assert.equal(waitForCameraPaint(setup(false).recorder), undefined);
  const { recorder, video, track } = setup();
  assert.equal(waitForCameraPaint({ ...recorder, usesPaintedVideoFrames: false }), undefined);
  video.enabled = false;
  assert.equal(waitForCameraPaint(recorder), undefined);
  video.enabled = true;
  await waitForCameraPaint(recorder, 3);
  assert.equal(track.listeners.size, 0);
  assert.equal(track.lastPaintMs, null);
  const pending = waitForCameraPaint(recorder);
  video.dispatchEvent(new Event('ended'));
  await pending;
  assert.equal(track.listeners.size, 0);
  assert.equal(track.lastPaintMs, null);
});
