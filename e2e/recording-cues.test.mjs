import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cueSourceOnTime, inspectCueAgreement, readFlashCues, readPulseCues, recordingCuePlan } from './recording-cues.mjs';

test('uses the first illuminated frame and ignores isolated bright frames', () => {
  const input = [30, 160, 32, 211, 210, 30].map((luma, index) => (
    `frame:${index} pts:${index} pts_time:${index / 25}\nlavfi.signalstats.YAVG=${luma}\n`
  )).join('');
  assert.deepEqual(readFlashCues(input, 150), [0.12]);
  assert.throws(() => readFlashCues(input, 0), /dark background/);
});

test('ignores a silence endpoint at the end of the captured audio', () => {
  assert.deepEqual(readPulseCues('silence_end: 1.2\nsilence_end: 3.1\nsilence_end: 9.9999', 10), [1.2, 3.1]);
});

test('requires matching cue counts and checks absolute offset and change independently', () => {
  const pulses = [1, 10, 20];
  assert.equal(inspectCueAgreement([1.01, 10.02, 20.02], pulses, 3).passed, true);
  assert.equal(inspectCueAgreement([1.05, 10.05, 20.05], pulses, 3).passed, false);
  assert.equal(inspectCueAgreement([1.03, 9.97, 20.001], pulses, 3).passed, false);
  assert.throws(() => inspectCueAgreement([1, 10], pulses, 3), /Found 2 flashes/);
});

test('keeps the short cue cadence and places seven wide cues across real active capture', () => {
  assert.deepEqual(recordingCuePlan(false).frames, [0, 90, 180]);
  assert.deepEqual(recordingCuePlan(true).frames, [0, 90, 180, 270, 360]);
  for (const span of [120, 180, 240]) {
    const wide = recordingCuePlan(true, String(span));
    assert.equal(wide.frames.length, 7);
    wide.frames.forEach((frame, i) => assert.ok(Math.abs(frame / wide.fps - span * i / 6) < 1 / wide.fps));
    assert.deepEqual(wide.visible, [0, 1, 2, 4, 5, 6]);
    assert.deepEqual(wide.audible, [0, 2, 4, 5, 6]);
    assert.deepEqual(recordingCuePlan(false, span).audible, [0, 1, 2, 3, 4, 5, 6]);
  }
  for (const bad of ['', 'abc', '119', '240.3', '241']) assert.throws(() => recordingCuePlan(false, bad), /120 through 240/);
});

test('invalidates a wide recording when either authored cue misses its delivery window', () => {
  const wide = recordingCuePlan(false, '180');
  const source = { delivered: wide.frames.map(() => ({ lateMs: 3, writtenLateMs: 4 })),
    deliveredAudio: wide.frames.map(() => ({ writtenLateMs: 4 })) };
  assert.equal(cueSourceOnTime(source, wide), true);
  source.deliveredAudio[3].writtenLateMs = 34;
  assert.equal(cueSourceOnTime(source, wide), false);
  assert.equal(cueSourceOnTime(source, recordingCuePlan(false)), true);
  source.deliveredAudio[3].writtenLateMs = 4;
  source.delivered[5].writtenLateMs = 34;
  assert.equal(cueSourceOnTime(source, wide), false);
  source.delivered[5].writtenLateMs = 4;
  source.deliveredAudio.pop();
  assert.equal(cueSourceOnTime(source, wide), false);
});
