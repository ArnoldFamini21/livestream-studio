import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { preparePacedCameraRecorder } from '../src/utils/pacedCameraRecording.ts';

class Track extends EventTarget {
  enabled = true;
  muted = false;
  readyState = 'live';
  stops = 0;
  requests = 0;
  constructor(public id: string, public kind: string) { super(); }
  getSettings() { return { width: 1280, height: 720, frameRate: 30 }; }
  stop() { this.stops++; this.readyState = 'ended'; }
  requestFrame() { this.requests++; }
}

class Stream {
  constructor(public tracks: Track[]) {}
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
}

function fixture(t: TestContext, processor = true) {
  const camera = new Track('camera', 'video');
  const microphone = new Track('microphone', 'audio');
  const output = new Track('canvas', 'video');
  const frames: Array<number | string> = [];
  const closes: number[] = [];
  const modes: string[] = [];
  let controller: ReadableStreamDefaultController<{ timestamp: number; close(): void }>;
  let cancelled = 0;
  let playbackStarts = 0;
  let failDraw = false;
  const canvas = {
    captureStream: () => new Stream([output]),
    getContext: () => ({
      fillRect: () => frames.push('black'),
      drawImage: (image: { timestamp?: number }) => {
        if (failDraw) throw Error('lost canvas');
        frames.push(image.timestamp ?? 'playback');
      },
    }),
  };
  const video = {
    readyState: 2,
    play: async () => { playbackStarts++; },
    pause: () => {},
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 1 }),
  };
  function push(timestamp: number) { controller.enqueue({ timestamp, close: () => closes.push(timestamp) }); }
  class Processor {
    readable = new ReadableStream({
      start(next) { controller = next; push(100); },
      cancel() { cancelled++; },
    });
    constructor(init: { track: Track; maxBufferSize: number }) {
      assert.equal(init.track, camera);
      assert.equal(init.maxBufferSize, 1);
    }
  }
  class Recorder extends EventTarget {
    static isTypeSupported() { return true; }
    state = 'inactive';
    constructor(public stream: Stream) {
      super();
      this.addEventListener('studio-recording-camera-source', event => {
        const detail = (event as CustomEvent).detail;
        assert.equal(detail.camera, camera);
        modes.push(detail.mode);
      });
    }
    start() { this.state = 'recording'; this.dispatchEvent(new Event('start')); }
    stop() { this.state = 'inactive'; this.dispatchEvent(new Event('stop')); }
    pause() { this.state = 'paused'; }
    resume() { this.state = 'recording'; }
  }
  for (const [key, value] of Object.entries({
    document: { createElement: (tag: string) => tag === 'canvas' ? canvas : video },
    MediaStream: Stream, MediaRecorder: Recorder, MediaStreamTrackProcessor: processor ? Processor : undefined,
    VideoEncoder: { isConfigSupported: async () => ({ supported: true }) }, navigator: { userAgent: 'Chrome/150' },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key));
  }
  return {
    camera, microphone, output, frames, closes, modes, push,
    cancelled: () => cancelled, playbackStarts: () => playbackStarts, failDraw: () => { failDraw = true; },
    end: () => controller.close(),
    prepare: () => preparePacedCameraRecorder(new Stream([camera, microphone]) as unknown as MediaStream, 8_500_000, 128_000),
  };
}

test('each new camera frame drives one capture, while a stalled source and repeated timestamps drive none', async t => {
  const f = fixture(t);
  const take = await f.prepare();
  assert.ok(take);
  take.recorder.start();
  for (const stamp of [100, 99, 200, 2_500_000]) f.push(stamp);
  await nextTurn();
  assert.deepEqual(f.frames, [100, 200, 2_500_000]);
  assert.equal(f.output.requests, 3);
  assert.deepEqual(f.closes, [100, 100, 99, 200, 2_500_000]);
  assert.deepEqual(f.modes, ['processor']);
  assert.equal(f.playbackStarts(), 0);
  assert.equal(take.recorder.stream.getAudioTracks()[0], f.microphone);
  take.recorder.stop();
  take.cleanup();
  await nextTurn();
  assert.equal(f.cancelled(), 1);
  assert.equal(f.output.stops, 1);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});

test('paused frames are released and camera-off frames contain no camera pixels', async t => {
  const f = fixture(t);
  const take = await f.prepare();
  assert.ok(take);
  take.recorder.start();
  take.recorder.pause();
  f.push(200);
  await nextTurn();
  take.recorder.resume();
  f.push(200);
  f.camera.enabled = false;
  f.push(300);
  await nextTurn();
  f.camera.enabled = true;
  f.camera.muted = true;
  f.camera.dispatchEvent(new Event('mute'));
  f.push(400);
  await nextTurn();
  f.camera.muted = false;
  f.push(500);
  await nextTurn();
  assert.deepEqual(f.frames, [100, 'black', 'black', 'black', 500]);
  assert.deepEqual(f.closes, [100, 200, 200, 300, 400, 500]);
  f.end();
  await nextTurn();
  assert.equal(take.recorder.state, 'inactive');
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});

test('a failed frame draw still releases the frame and finishes the partial take', async t => {
  const f = fixture(t);
  const take = await f.prepare();
  assert.ok(take);
  take.recorder.start();
  f.failDraw();
  f.push(200);
  await nextTurn();
  assert.deepEqual(f.closes, [100, 200]);
  assert.equal(take.recorder.state, 'inactive');
  assert.equal(f.cancelled(), 1);
});

test('an ended camera closes its recorder even without a final input frame', async t => {
  const f = fixture(t);
  const take = await f.prepare();
  assert.ok(take);
  take.recorder.start();
  f.camera.readyState = 'ended';
  f.camera.dispatchEvent(new Event('ended'));
  await nextTurn();
  assert.equal(take.recorder.state, 'inactive');
  assert.equal(f.cancelled(), 1);
  assert.equal(f.output.stops, 1);
  assert.deepEqual(f.frames, [100]);
  assert.equal(f.microphone.stops, 0);
});

test('browsers without main-thread frame access use camera playback and keep their input tracks', async t => {
  const f = fixture(t, false);
  const take = await f.prepare();
  assert.ok(take);
  try {
    assert.deepEqual(f.modes, ['playback']);
    assert.equal(f.playbackStarts(), 1);
    assert.deepEqual(f.frames, ['playback']);
  } finally { take.cleanup(); }
  assert.equal(f.output.stops, 1);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});
