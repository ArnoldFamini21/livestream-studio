import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { openDeviceCameraBridge, sourceCameraDevice } from '../src/utils/deviceCameraBridge.ts';
import { recordingPaintTrack } from '../src/utils/recordingPaintedVideoSource.ts';
import { getStreamingCaptureEncoder } from '../src/utils/recordingCaptureMetadata.ts';
import { StreamingWebCodecsRecorder } from '../src/utils/streamingWebCodecsRecorder.ts';
import { preparePacedCameraInput, preparePacedCameraRecorder } from '../src/utils/pacedCameraRecording.ts';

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
  const rectangles: number[][] = [];
  const modes: string[] = [];
  let controller: ReadableStreamDefaultController<{ timestamp: number; displayWidth?: number; displayHeight?: number; close(): void }>;
  let processors = 0;
  let cancelled = 0;
  let playbackStarts = 0;
  let failDraw = false;
  const canvas = {
    captureStream: () => new Stream([output]),
    getContext: () => ({
      fillRect: () => frames.push('black'),
      drawImage: (image: { timestamp?: number }, ...rect: number[]) => {
        rectangles.push(rect);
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
  function push(timestamp: number, displayWidth?: number, displayHeight?: number) {
    controller.enqueue({ timestamp, displayWidth, displayHeight, close: () => closes.push(timestamp) });
  }
  class Processor {
    readable = new ReadableStream({
      start(next) { controller = next; push(100); },
      cancel() { cancelled++; },
    });
    constructor(init: { track: Track; maxBufferSize: number }) {
      processors++;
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
    camera, microphone, output, frames, closes, modes, push, rectangles,
    processors: () => processors, cancelled: () => cancelled, playbackStarts: () => playbackStarts, failDraw: () => { failDraw = true; },
    end: () => controller.close(),
    stream: new Stream([camera, microphone]) as unknown as MediaStream,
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

test('the flushable camera recorder receives the canvas and device microphone, with a retained raw-camera identity', async t => {
  const f = fixture(t);
  const take = await preparePacedCameraInput(f.stream, async input => {
    assert.equal(input.getVideoTracks()[0], f.output);
    assert.equal(f.output.requests, 1, 'prime the track before probing the encoder');
    assert.equal(input.getAudioTracks()[0], f.microphone);
    return new MediaRecorder(input);
  }, 'streaming');
  assert.ok(take);
  assert.deepEqual(f.modes, ['processor']);
  assert.equal(f.playbackStarts(), 0);
  take.cleanup();
  assert.equal(f.output.stops, 1);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});

test('identifies a paced H.264/Opus camera in the take metadata, including when its native fallback also produces MP4', async t => {
  const f = fixture(t);
  const take = await preparePacedCameraInput(f.stream, input => new StreamingWebCodecsRecorder(
    input, input.getVideoTracks()[0], input.getAudioTracks()[0],
    { profile: 'h264-opus', videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 256_000 },
    {} as typeof import('mediabunny'),
  ), 'streaming');
  assert.ok(take);
  try {
    const native = new MediaRecorder(f.stream);
    Object.defineProperty(native, 'mimeType', { value: take.recorder.mimeType });
    assert.equal(take.recorder.mimeType, 'video/mp4;codecs=avc1,opus');
    assert.deepEqual(getStreamingCaptureEncoder(take.recorder), { pipeline: 'webcodecs', container: 'mp4', codec: 'h264' });
    assert.equal(getStreamingCaptureEncoder(native), undefined);
  } finally { take.cleanup(); }
});

test('when asynchronous encoder preparation fails, only the sampled canvas and its reader are closed', async t => {
  const f = fixture(t);
  const take = await preparePacedCameraInput(f.stream, async () => null, 'streaming');
  assert.equal(take, null);
  assert.equal(f.cancelled(), 1);
  assert.equal(f.output.stops, 1);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});

test('direct capture notifies real paints, releases paused frames, and primes its native track only once', async t => {
  const f = fixture(t);
  const take = await preparePacedCameraInput(f.stream, async input => new MediaRecorder(input), 'streaming');
  assert.ok(take);
  const paints: Array<number | string> = [];
  const registration = recordingPaintTrack(take.recorder.stream.getVideoTracks()[0]);
  assert.ok(registration);
  registration.listeners.add(() => paints.push(f.frames.at(-1)!));
  take.recorder.start();
  f.push(200);
  await nextTurn();
  take.recorder.pause();
  for (const stamp of [300, 400, 500]) f.push(stamp);
  await nextTurn();
  take.recorder.resume();
  f.push(600);
  await nextTurn();
  f.camera.muted = true;
  f.camera.dispatchEvent(new Event('mute'));
  f.push(700);
  await nextTurn();
  f.camera.muted = false;
  f.push(800);
  await nextTurn();
  assert.deepEqual(f.frames, [100, 200, 'black', 600, 'black', 'black', 800]);
  assert.deepEqual(paints, [200, 'black', 600, 'black', 'black', 800]);
  assert.equal(f.output.requests, 1);
  assert.deepEqual(f.closes, [100, 200, 300, 400, 500, 600, 700, 800]);
  take.recorder.pause();
  f.camera.readyState = 'ended';
  f.camera.dispatchEvent(new Event('ended'));
  await nextTurn();
  assert.equal(take.recorder.state, 'inactive');
  assert.equal(f.output.stops, 1);
  assert.equal(f.microphone.stops, 0);
});

test('the flushable profile requires genuinely fresh frames and releases the reader when the device disappears during setup', async t => {
  const f = fixture(t);
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const take = preparePacedCameraInput(f.stream, async input => {
    preparing.resolve();
    await release.promise;
    return new MediaRecorder(input);
  }, 'streaming');
  await preparing.promise;
  f.camera.readyState = 'ended';
  f.camera.dispatchEvent(new Event('ended'));
  release.resolve();
  assert.equal(await take, null);
  assert.deepEqual(f.modes, []);
  assert.equal(f.output.stops, 1);
  assert.equal(f.microphone.stops, 0);
});

test('unsupported flushable camera capture falls back to the normal recorder without starting a playback sampler', async t => {
  const f = fixture(t, false);
  const build = t.mock.fn((input: MediaStream) => new MediaRecorder(input));
  assert.equal(await preparePacedCameraInput(f.stream, build, 'streaming'), null);
  assert.equal(build.mock.callCount(), 0);
  assert.equal(f.playbackStarts(), 0);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
});


test('the call and each take use one device reader and the same completed camera paints', async t => {
  const f = fixture(t);
  const device = f.camera as unknown as MediaStreamTrack;
  let failures = 0;
  const bridge = openDeviceCameraBridge(device, () => failures++)!;
  assert.equal(sourceCameraDevice(bridge.output), device);
  await nextTurn();
  const paint = recordingPaintTrack(bridge.output)!;
  assert.ok(paint.lastPaintMs !== null);
  const visible: Array<number | string> = [];
  paint.listeners.add(() => visible.push(f.frames.at(-1)!));
  const stream = new MediaStream([bridge.output, f.microphone as unknown as MediaStreamTrack]);
  const take = await preparePacedCameraInput(stream, async input => new MediaRecorder(input), 'streaming');
  assert.ok(take);
  assert.equal(take.recorder.stream.getVideoTracks()[0], bridge.output);
  assert.equal(f.processors(), 1);
  take.recorder.start();
  f.push(200); await nextTurn();
  f.push(201); // Queued when the user turns the camera off and back on.
  f.camera.enabled = false; bridge.setEnabled();
  assert.equal(bridge.output.enabled, false);
  f.camera.enabled = true; bridge.setEnabled(); await nextTurn();
  f.push(300); await nextTurn();
  assert.deepEqual(visible, [200, 'black', 300]);
  take.recorder.stop(); take.cleanup();
  f.push(400); await nextTurn();
  assert.equal(f.output.stops, 0);
  assert.equal(f.output.requests, 5);
  assert.deepEqual(f.closes, [100, 200, 201, 300, 400]);
  f.camera.readyState = 'ended'; f.camera.dispatchEvent(new Event('ended'));
  await nextTurn();
  assert.equal(f.output.enabled, false);
  assert.equal(f.frames.at(-1), 'black');
  assert.equal(f.output.stops, 1);
  assert.equal(failures, 0);
});

test('a shared camera draw failure ends the partial take and releases only the private canvas', async t => {
  const f = fixture(t);
  let failures = 0;
  const bridge = openDeviceCameraBridge(f.camera as unknown as MediaStreamTrack, () => failures++)!;
  const stream = new MediaStream([bridge.output, f.microphone as unknown as MediaStreamTrack]);
  const take = await preparePacedCameraInput(stream, async input => new MediaRecorder(input), 'streaming');
  assert.ok(take);
  take.recorder.start();
  f.failDraw(); f.push(200); await nextTurn();
  assert.equal(take.recorder.state, 'inactive');
  assert.equal(failures, 1);
  assert.equal(f.output.stops, 1);
  assert.equal(f.camera.stops + f.microphone.stops, 0);
  assert.deepEqual(f.closes, [100, 200]);
});


test('a rotated camera picture keeps its aspect inside the active recording size', async t => {
  const f = fixture(t);
  const bridge = openDeviceCameraBridge(f.camera as unknown as MediaStreamTrack, () => assert.fail())!;
  await nextTurn();
  f.push(200, 720, 1280); await nextTurn();
  assert.deepEqual(f.rectangles.at(-1), [437.5, 0, 405, 720]);
  assert.deepEqual(f.frames.slice(-2), ['black', 200]);
  f.push(300, 1280, 720); await nextTurn();
  assert.deepEqual(f.rectangles.at(-1), [0, 0, 1280, 720]);
  assert.deepEqual(f.closes, [100, 200, 300]);
  bridge.stop();
});
