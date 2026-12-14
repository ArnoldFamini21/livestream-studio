import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { registerRecordingPaintTrack } from '../src/utils/recordingPaintedVideoSource.ts';
import {
  prepareStreamingWebCodecsRecorder,
  StreamingWebCodecsRecorder,
  type StreamingWebCodecsRecorderProfile,
} from '../src/utils/streamingWebCodecsRecorder.ts';

class TestBlobEvent extends Event {
  readonly data: Blob;
  constructor(type: string, init: { data: Blob }) {
    super(type);
    this.data = init.data;
  }
}

class TestErrorEvent extends Event {
  readonly message: string;
  constructor(type: string, init: { message: string }) {
    super(type);
    this.message = init.message;
  }
}

function provideGlobals(context: TestContext, values: Record<string, unknown>) {
  for (const [name, value] of Object.entries(values)) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    context.after(() => {
      if (existing) Object.defineProperty(globalThis, name, existing);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

function fixture(context: TestContext, profile?: StreamingWebCodecsRecorderProfile, direct = false, stableBetweenPaints = false, programMix = false, deviceAudio = false, nativeFrames = false) {
  let now = 1000;
  if (direct) context.mock.method(performance, 'now', () => now);
  provideGlobals(context, { BlobEvent: TestBlobEvent, ErrorEvent: TestErrorEvent });

  if (programMix || deviceAudio) provideGlobals(context, {
    MediaStreamTrackProcessor: class { readable = new ReadableStream(); },
    AudioData: class {},
  });

  type Packet = { timestamp: number; duration: number; byteLength: number };
  type TrackSourceOptions = {
    codec: string;
    hardwareAcceleration?: HardwareAcceleration;
    onEncodedPacket: (packet: Packet) => void;
    onEncodedSample?: (sample: { timestamp: number; numberOfFrames: number; sampleRate: number }) => void;
  };
  const sources: FakeSource[] = [];
  const pcmAudioConfigs: TrackSourceOptions[] = [];
  class FakeSource {
    paused = false;
    readonly errorPromise = new Promise<never>(() => {});
    constructor(
      readonly track: EventTarget,
      readonly options: TrackSourceOptions,
      readonly captureOptions?: { frameRate: number | null },
    ) {
      sources.push(this);
    }
    pause() { this.paused = true; }
    resume() { this.paused = false; }
  }

  const canvas = { width: 1280, height: 720, paintId: 0 };
  let releaseEncoder!: () => void;
  const encoderGate = new Promise<void>(resolve => { releaseEncoder = resolve; });
  const encoded: { id: number; ptsMs: number; durationMs: number }[] = [];
  const closed: number[] = [];
  const blockedAdds: (() => void)[] = [];
  let slowAdds = false;
  let omitNextPacket = false;
  class FakeSample {
    readonly id: number;
    duration = 0;
    constructor(input: typeof canvas, readonly init: { timestamp: number }) { this.id = input.paintId; }
    setDuration(seconds: number) { this.duration = seconds; }
    close() { closed.push(this.id); }
  }
  class FakePaintedSource {
    constructor(readonly options: TrackSourceOptions) {}
    async add(sample: FakeSample) {
      await encoderGate;
      if (slowAdds) await new Promise<void>(resolve => blockedAdds.push(resolve));
      if (omitNextPacket) { omitNextPacket = false; return; }
      encoded.push({ id: sample.id, ptsMs: Math.round(sample.init.timestamp * 1000), durationMs: Math.round(sample.duration * 1000) });
      this.options.onEncodedPacket({ timestamp: sample.init.timestamp, duration: sample.duration, byteLength: 1 });
    }
  }
  class FakeTarget {
    constructor(readonly writable: WritableStream<Uint8Array>) {}
  }

  let releaseDrain!: () => void;
  const allowDrain = new Promise<void>((resolve) => { releaseDrain = resolve; });
  let draining = false;
  let formatOptions: unknown;
  class FakeFormat {
    constructor(options: unknown) { formatOptions = options; }
  }

  class FakeOutput {
    // Simulate the active audio source having acquired its first real sample.
    _firstMediaStreamTimestamp = 1;
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
    constructor({ target }: { target: FakeTarget }) {
      this.writer = target.writable.getWriter();
    }
    addVideoTrack() {}
    addAudioTrack() {}
    async start() {
      const header = new Uint8Array([1, 2, 3]);
      await this.writer.write(header);
      header.fill(0);
    }
    async finalize() {
      draining = true;
      assert.ok(sources.every(source => source.paused));
      await allowDrain;
      await this.writer.write(new Uint8Array([4, 5, 6]));
      await this.writer.close();
    }
  }

  function track(kind: 'audio' | 'video') {
    return Object.assign(new EventTarget(), { kind, readyState: 'live' });
  }

  const library = {
    Output: FakeOutput,
    VideoSampleSource: FakePaintedSource,
    VideoSample: FakeSample,
    MediaStreamVideoTrackSource: FakeSource,
    MediaStreamAudioTrackSource: FakeSource,
    AudioSampleSource: class { constructor(config: TrackSourceOptions) { pcmAudioConfigs.push(config); } },
    AppendOnlyStreamTarget: FakeTarget,
    WebMOutputFormat: FakeFormat,
    Mp4OutputFormat: FakeFormat,
  };
  const videoTrack = track('video') as unknown as ConstructorParameters<typeof StreamingWebCodecsRecorder>[1];
  const notify = direct ? registerRecordingPaintTrack(videoTrack, canvas as unknown as HTMLCanvasElement, {
    stableBetweenPaints,
    copyFrame: nativeFrames ? () => {
      assert.ok(canvas.paintId, 'camera buffer was already released');
      return { paintId: canvas.paintId } as unknown as VideoFrame;
    } : undefined,
  }) : null;
  const recorder = new StreamingWebCodecsRecorder(
    {} as MediaStream,
    videoTrack,
    track('audio') as unknown as ConstructorParameters<typeof StreamingWebCodecsRecorder>[2],
    { videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 256_000, profile, programMix },
    library as unknown as typeof import('mediabunny'),
  );
  const chunks: Blob[] = [];
  const started = new Promise<void>((resolve) => { recorder.onstart = () => resolve(); });
  const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });
  recorder.ondataavailable = ({ data }) => chunks.push(data);
  context.after(() => { slowAdds = false; for (const release of blockedAdds) release(); recorder.stop(); releaseDrain(); releaseEncoder(); });
  return {
    recorder, sources, pcmAudioConfigs, chunks, started, stopped, releaseDrain, isDraining: () => draining, getFormatOptions: () => formatOptions,
    paint(id: number, at: number) { now = at; canvas.paintId = id; notify?.(); },
    changeCanvas(id: number) { canvas.paintId = id; },
    slowEncoder() { slowAdds = true; },
    finishEncoder() { slowAdds = false; for (const release of blockedAdds.splice(0)) release(); },
    resizeCanvas(width: number, height: number) { canvas.width = width; canvas.height = height; },
    async finishOneAdd() {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(blockedAdds.length, 1);
      blockedAdds.shift()!();
      await new Promise(resolve => setImmediate(resolve));
    },
    at(at: number) { now = at; }, ended() { videoTrack.dispatchEvent(new Event('ended')); },
    omitPacket() { omitNextPacket = true; }, encoded, closed, releaseEncoder,
  };
}

test('streaming recorder forwards original bytes and waits for both encoder tails', { timeout: 5000 }, async (context) => {
  const run = fixture(context);
  run.recorder.start();
  await run.started;
  assert.equal(run.sources[0].captureOptions?.frameRate, null);
  run.recorder.pause();
  assert.equal(run.recorder.state, 'paused');
  assert.ok(run.sources.every(source => source.paused));
  run.recorder.resume();
  assert.ok(run.sources.every(source => !source.paused));

  run.recorder.stop();
  assert.equal(run.recorder.state, 'inactive');
  await Promise.resolve();
  assert.equal(run.isDraining(), true);
  assert.equal(run.chunks.length, 0);
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual([...new Uint8Array(await new Blob(run.chunks).arrayBuffer())], [1, 2, 3, 4, 5, 6]);
});

for (const programMix of [false, true]) {
  test(`H.264/Opus measures the PCM submitted by the ${programMix ? 'program mix' : 'camera microphone'}`, async context => {
    const run = fixture(context, 'h264-opus', true, false, programMix, !programMix);
    run.recorder.start();
    await run.started;
    assert.equal(Boolean(run.recorder.deviceAudioClockStats), !programMix);
    assert.equal(Boolean(run.recorder.mixedAudioClockStats), programMix);
    const config = run.pcmAudioConfigs[0];
    assert.ok(config?.onEncodedSample);
    assert.equal(run.recorder.encoderPcmStats?.firstTimestampSeconds, null);
    config.onEncodedSample({ timestamp: 0.5, numberOfFrames: 240, sampleRate: 48_000 });
    const first = run.recorder.encoderPcmStats!;
    config.onEncodedSample({ timestamp: 0.75, numberOfFrames: 480, sampleRate: 48_000 });
    assert.equal(first.frames, 240);
    assert.deepEqual(run.recorder.encoderPcmStats, {
      blocks: 2, frames: 720, durationSeconds: 0.015,
      firstTimestampSeconds: 0.5, lastTimestampSeconds: 0.75, lastEndSeconds: 0.76,
      firstSampleRate: 48_000, lastSampleRate: 48_000,
    });
    run.recorder.stop();
    run.releaseDrain();
    await run.stopped;
  });
}

test('direct intake retains every paint when the encoder keeps up and closes on the observed cut', { timeout: 5000 }, async context => {
  const run = fixture(context, 'h264-opus', true);
  run.recorder.start();
  assert.equal(run.recorder.usesPaintedVideoFrames, true);
  run.paint(1, 1005); // Paint even while the muxer is still starting.
  run.paint(2, 1036);
  run.releaseEncoder();
  await new Promise(resolve => setImmediate(resolve));
  run.paint(3, 1090);
  run.at(1101);
  run.recorder.stop();
  run.paint(4, 1140);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.isDraining(), true);
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 5, durationMs: 31 }, { id: 2, ptsMs: 36, durationMs: 54 }, { id: 3, ptsMs: 90, durationMs: 11 },
  ]);
  assert.deepEqual(run.closed, [1, 2, 3]);
});

test('direct intake cuts on pause and natural input end and preserves the real active intervals', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.recorder.start();
  await run.started;
  run.paint(1, 1005);
  run.at(1025);
  run.recorder.pause();
  run.paint(2, 1089);
  run.at(1225);
  run.recorder.resume();
  run.paint(3, 1239);
  run.at(1250);
  run.ended();
  run.paint(4, 1300);
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [{ id: 1, ptsMs: 5, durationMs: 20 }, { id: 3, ptsMs: 39, durationMs: 11 }]);
});

test('a relay disconnect under encoder pressure preserves the last active frame', async context => {
  const run = fixture(context, 'h264-opus', true, true, false, false, true);
  run.recorder.start();
  await run.started;
  run.paint(1, 1005);
  run.paint(2, 1038);
  run.paint(3, 1071);
  run.at(1090);
  run.changeCanvas(0);
  run.ended();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [{ id: 1, ptsMs: 5, durationMs: 33 }, { id: 3, ptsMs: 71, durationMs: 19 }]);
  assert.deepEqual(run.closed.toSorted(), [1, 2, 3]);
  assert.equal(run.recorder.paintedVideoStats!.peakBufferedFrames, 2);
});

test('a stalled camera keeps spaced real pictures and the newest pre-cut paint within a bounded snapshot budget', async context => {
  const run = fixture(context, 'h264-opus', true, true);
  run.recorder.start();
  await run.started;
  for (let i = 1; i <= 24; i++) run.paint(i, 1000 + i * 32);
  assert.equal(run.recorder.state, 'recording');
  run.at(1780);
  run.recorder.stop();
  run.paint(25, 1800);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.isDraining(), false);
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 32, durationMs: 32 }, { id: 12, ptsMs: 384, durationMs: 32 },
    { id: 23, ptsMs: 736, durationMs: 32 }, { id: 24, ptsMs: 768, durationMs: 12 },
  ]);
  const stats = run.recorder.paintedVideoStats!;
  assert.equal(stats.receivedPaints, 24);
  assert.equal(stats.submittedFrames, 4);
  assert.equal(stats.encodedFrames, 4);
  assert.equal(stats.snapshotsTaken, 4);
  assert.equal(stats.supersededFrames, 20);
  assert.equal(stats.supersededBeforeSnapshot, 20);
  assert.equal(stats.overloadEpisodes, 1);
  assert.equal(stats.peakBufferedFrames, 4);
  assert.equal(stats.peakBufferedBytes, 4 * 1280 * 720 * 4);
  assert.deepEqual(run.closed, [1, 12, 23, 24]);
});

test('continued congestion evicts old camera snapshots and preserves the latest real Stop picture', async context => {
  const run = fixture(context, 'h264-opus', true, true);
  run.slowEncoder();
  run.recorder.start();
  run.releaseEncoder();
  for (let i = 1; i <= 30; i++) run.paint(i, 1000 + i * 40);
  await run.finishOneAdd();
  for (let i = 31; i <= 60; i++) run.paint(i, 1000 + i * 40);
  await run.finishOneAdd();
  for (let i = 61; i <= 90; i++) run.paint(i, 1000 + i * 40);
  run.at(4612);
  run.recorder.stop();
  run.finishEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 40, durationMs: 40 }, { id: 19, ptsMs: 760, durationMs: 40 },
    { id: 46, ptsMs: 1840, durationMs: 40 }, { id: 73, ptsMs: 2920, durationMs: 40 },
    { id: 82, ptsMs: 3280, durationMs: 40 }, { id: 90, ptsMs: 3600, durationMs: 12 },
  ]);
  assert.equal(run.closed.length, run.recorder.paintedVideoStats?.snapshotsTaken);
  assert.equal(new Set(run.closed).size, run.closed.length);
  assert.ok(run.recorder.paintedVideoStats!.snapshotsTaken < 15);
});

test('a blocked 1080p program encoder drains genuine interior paints with their original timing and cut', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.resizeCanvas(1920, 1080);
  run.recorder.start();
  await run.started;
  for (let id = 1; id <= 29; id++) run.paint(id, 1000 + id * 40);
  run.changeCanvas(999);
  run.at(2173);
  run.recorder.stop();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 40, durationMs: 40 }, { id: 19, ptsMs: 760, durationMs: 40 },
    { id: 28, ptsMs: 1120, durationMs: 40 }, { id: 29, ptsMs: 1160, durationMs: 13 },
  ]);
  assert.equal(run.recorder.paintedVideoStats?.peakBufferedBytes, 4 * 1920 * 1080 * 4);
  assert.equal(new Set(run.closed).size, 29);
  assert.equal(run.closed.length, 29);
});

test('a program canvas change outside a completed paint never leaks into the final picture', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.recorder.start();
  for (let i = 1; i <= 5; i++) run.paint(i, 1000 + i * 40);
  run.changeCanvas(99); // A resize or incomplete draw that never notified a completed frame.
  run.at(1208);
  run.recorder.stop();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded.map(frame => frame.id), [1, 5]);
  assert.deepEqual(run.closed.sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(run.recorder.paintedVideoStats?.peakBufferedFrames, 2);
});

test('overload drains normally when the encoder catches up during recording', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.recorder.start();
  for (let i = 1; i <= 24; i++) run.paint(i, 1000 + i * 32);
  await run.started;
  run.releaseEncoder();
  await new Promise(resolve => setImmediate(resolve));
  run.paint(25, 1800);
  run.at(1810);
  run.recorder.stop();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded.slice(-2), [
    { id: 24, ptsMs: 768, durationMs: 32 }, { id: 25, ptsMs: 800, durationMs: 10 },
  ]);
});

test('stopping while paused drains the latest overloaded paint only to the original pause cut', async context => {
  const run = fixture(context, 'h264-opus', true, true);
  run.recorder.start();
  for (let i = 1; i <= 24; i++) run.paint(i, 1000 + i * 32);
  run.at(1775);
  run.recorder.pause();
  run.paint(25, 2000);
  run.at(7000);
  run.ended();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded.at(-1), { id: 24, ptsMs: 768, durationMs: 7 });
  assert.equal(run.recorder.paintedVideoStats?.longestDisplayMs, 32);
});

test('a delayed ISO keeps its actual pre-pause boundary and excludes pictures painted while paused', async context => {
  const run = fixture(context, 'h264-opus', true, true);
  run.recorder.start();
  run.paint(1, 1005);
  run.paint(2, 1040);
  run.paint(3, 1075);
  run.at(1085);
  run.recorder.pause();
  run.paint(99, 1200);
  run.at(1285);
  run.recorder.resume();
  run.paint(4, 1300);
  run.at(1311);
  run.recorder.stop();
  run.paint(100, 1350);
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 5, durationMs: 35 }, { id: 3, ptsMs: 75, durationMs: 10 }, { id: 4, ptsMs: 100, durationMs: 11 },
  ]);
  assert.deepEqual(run.closed, [1, 3, 4]);
  assert.equal(run.recorder.paintedVideoStats?.peakBufferedFrames, 3);
});

test('queued interior pictures drain on both sides of a pause in media-time order', async context => {
  const run = fixture(context, 'h264-opus', true, true);
  run.recorder.start();
  await run.started;
  run.paint(1, 1010);
  run.paint(2, 1030);
  run.paint(3, 1400);
  run.paint(4, 1420);
  run.at(1440);
  run.recorder.pause();
  run.paint(99, 1500);
  run.at(2440);
  run.recorder.resume();
  run.paint(5, 2460);
  run.paint(6, 2800);
  run.paint(7, 2820);
  run.at(2850);
  run.recorder.stop();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 1, ptsMs: 10, durationMs: 20 }, { id: 3, ptsMs: 400, durationMs: 20 },
    { id: 4, ptsMs: 420, durationMs: 20 }, { id: 6, ptsMs: 800, durationMs: 20 },
    { id: 7, ptsMs: 820, durationMs: 30 },
  ]);
  assert.deepEqual(run.closed, [1, 3, 4, 6, 7]);
});

test('a recent pre-Start paint is the genuine first displayed image on the shared timeline', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.paint(100, 1045);
  run.at(1050);
  run.recorder.start();
  run.paint(101, 1070);
  run.at(1085);
  run.recorder.stop();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [
    { id: 100, ptsMs: 50, durationMs: 20 }, { id: 101, ptsMs: 70, durationMs: 15 },
  ]);
  assert.equal(run.recorder.paintedVideoStats?.includedStartImage, true);
  assert.equal(run.recorder.paintedVideoStats?.startPaintAgeMs, 5);
});

test('stale pre-roll remains measurable and equal-time paints only display the successor', async context => {
  const run = fixture(context, 'h264-opus', true);
  run.paint(1, 500);
  run.at(1000);
  run.recorder.start();
  run.paint(2, 1005);
  run.paint(3, 1005);
  run.at(1018);
  run.recorder.stop();
  run.releaseEncoder();
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual(run.encoded, [{ id: 3, ptsMs: 5, durationMs: 13 }]);
  assert.equal(run.recorder.paintedVideoStats?.includedStartImage, false);
  assert.equal(run.recorder.paintedVideoStats?.startPaintAgeMs, 500);
  assert.equal(run.recorder.paintedVideoStats?.sameTimestampFrames, 1);
});

test('the encoder must produce every accepted paint even after Stop', async context => {
  const run = fixture(context, 'h264-opus', true);
  const error = new Promise<string>(resolve => { run.recorder.onerror = event => resolve(event.message); });
  run.recorder.start();
  await run.started;
  run.paint(1, 1020);
  run.at(1040);
  run.recorder.stop();
  run.omitPacket();
  run.releaseEncoder();
  run.releaseDrain();
  assert.match(await error, /returned 0 of 1 painted recording frames/);
  await run.stopped;
});

test('streaming recorder reports excessive track holdback and drains existing output', { timeout: 5000 }, async (context) => {
  const run = fixture(context);
  const error = new Promise<string>((resolve) => { run.recorder.onerror = (event) => resolve(event.message); });
  run.recorder.start();
  await run.started;
  run.sources[0].options.onEncodedPacket({ timestamp: 6, duration: 0.033, byteLength: 42 });
  assert.match(await error, /Video is 6\.033s ahead of audio, exceeding the 5s recording limit/);
  assert.equal(run.recorder.state, 'inactive');
  run.releaseDrain();
  await run.stopped;
  assert.deepEqual([...new Uint8Array(await new Blob(run.chunks).arrayBuffer())], [1, 2, 3, 4, 5, 6]);
});

test('streaming recorder reports the amount of unwritten mux data when it hits the byte bound', { timeout: 5000 }, async (context) => {
  const run = fixture(context);
  const error = new Promise<string>((resolve) => { run.recorder.onerror = (event) => resolve(event.message); });
  run.recorder.start();
  await run.started;
  run.sources[0].options.onEncodedPacket({ timestamp: 1, duration: 0.033, byteLength: 32 * 1024 * 1024 + 1 });
  assert.match(await error, /holding 33554433 encoded bytes, exceeding the 33554432-byte limit/);
  run.releaseDrain();
  await run.stopped;
});

for (const [profile, audio, mime] of [
  ['h264', 'aac', 'video/mp4;codecs=avc1,mp4a.40.2'],
  ['h264-opus', 'opus', 'video/mp4;codecs=avc1,opus'],
] as const) test(`H.264 records ${audio} into append-only, one-second MP4 fragments`, { timeout: 5000 }, async (context) => {
  const run = fixture(context, profile);
  run.recorder.start();
  await run.started;
  assert.equal(run.recorder.mimeType, mime);
  assert.deepEqual(run.getFormatOptions(), { fastStart: 'fragmented', minimumFragmentDuration: 1 });
  assert.equal(run.sources[0].options.codec, 'avc');
  assert.equal(run.sources[0].options.hardwareAcceleration, 'prefer-hardware');
  assert.equal(run.sources[0].captureOptions?.frameRate, null);
  assert.equal(run.sources[1].options.codec, audio);
  run.recorder.stop();
  run.releaseDrain();
  await run.stopped;
  assert.equal(run.chunks[0].type, run.recorder.mimeType);
});

test('a canvas the browser cannot snapshot falls back before the direct recorder starts', async context => {
  let attempts = 0;
  provideGlobals(context, {
    MediaStreamTrackProcessor: class {}, VideoEncoder: class {}, AudioEncoder: class {},
    VideoFrame: class { constructor() { attempts++; throw new DOMException('Canvas is unavailable', 'NotSupportedError'); } },
  });
  const video = Object.assign(new EventTarget(), {
    kind: 'video', readyState: 'live', getSettings: () => ({ width: 1280, height: 720, frameRate: 0 }),
  });
  registerRecordingPaintTrack(video as unknown as MediaStreamTrack, {} as HTMLCanvasElement);
  const stream = { getVideoTracks: () => [video], getAudioTracks: () => [{
    kind: 'audio', readyState: 'live', getSettings: () => ({}),
  }] } as unknown as MediaStream;
  assert.equal(await prepareStreamingWebCodecsRecorder(stream, {
    profile: 'h264-opus', videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 256_000,
  }), null);
  assert.equal(attempts, 1);
});

test('preparation passes the exact numeric encoder bitrates to the native support checks', async (context) => {
  let checkedVideo: VideoEncoderConfig | undefined;
  let checkedAudio: AudioEncoderConfig | undefined;
  provideGlobals(context, {
    MediaStreamTrackProcessor: class {},
    VideoEncoder: class {
      static async isConfigSupported(config: VideoEncoderConfig) {
        checkedVideo = config;
        return { supported: true, config };
      }
    },
    AudioEncoder: class {
      static async isConfigSupported(config: AudioEncoderConfig) {
        checkedAudio = config;
        return { supported: true, config };
      }
    },
  });
  const stream = {
    getVideoTracks: () => [{ kind: 'video', readyState: 'live', getSettings: () => ({ width: 1920, height: 1080, frameRate: 30 }) }],
    getAudioTracks: () => [{ kind: 'audio', readyState: 'live', getSettings: () => ({}) }],
  } as unknown as MediaStream;

  const recorder = await prepareStreamingWebCodecsRecorder(stream, {
    videoBitsPerSecond: 20_000_000,
    audioBitsPerSecond: 256_000,
  });

  assert.equal(recorder?.stream, stream);
  assert.equal(checkedVideo?.bitrate, 20_000_000);
  assert.equal(checkedVideo?.width, 1920);
  assert.equal(checkedVideo?.height, 1080);
  assert.equal(checkedAudio?.bitrate, 256_000);
  assert.equal(checkedAudio?.sampleRate, 48_000);
  assert.equal(checkedAudio?.numberOfChannels, 2);

  const h264Recorder = await prepareStreamingWebCodecsRecorder(stream, {
    profile: 'h264',
    videoBitsPerSecond: 20_000_000,
    audioBitsPerSecond: 256_000,
  });

  assert.equal(h264Recorder?.mimeType, 'video/mp4;codecs=avc1,mp4a.40.2');
  assert.match(checkedVideo?.codec || '', /^avc1\./);
  assert.equal(checkedVideo?.hardwareAcceleration, 'prefer-hardware');
  assert.equal(checkedVideo?.bitrate, 20_000_000);
  assert.equal(checkedAudio?.codec, 'mp4a.40.2');
  assert.equal(checkedAudio?.bitrate, 256_000);
});

test('a generated camera starts from real ISO dimensions before preview settings arrive', async context => {
  let probe: VideoEncoderConfig | undefined;
  let released = 0;
  provideGlobals(context, {
    MediaStreamTrackProcessor: class {},
    VideoFrame: class { close() {} },
    VideoEncoder: class {
      constructor(private readonly init: VideoEncoderInit) {}
      static async isConfigSupported(config: VideoEncoderConfig) {
        probe = config;
        return { supported: true, config };
      }
      configure() {}
      encode() { this.init.output({ byteLength: 8 } as EncodedVideoChunk); }
      async flush() {}
      close() {}
    },
    AudioEncoder: class {
      static async isConfigSupported(config: AudioEncoderConfig) { return { supported: true, config }; }
    },
  });
  const camera = { kind: 'video', readyState: 'live', getSettings: () => ({}) } as unknown as MediaStreamTrack;
  const stream = { getVideoTracks: () => [camera], getAudioTracks: () => [{
    kind: 'audio', readyState: 'live', getSettings: () => ({}),
  }] } as unknown as MediaStream;
  const config = { profile: 'h264-opus', videoBitsPerSecond: 3_750_000, audioBitsPerSecond: 192_000 } as const;
  assert.equal(await prepareStreamingWebCodecsRecorder(stream, config), null);
  registerRecordingPaintTrack(camera, {} as HTMLCanvasElement, {
    stableBetweenPaints: true,
    copyFrame: () => ({ displayWidth: 1280, displayHeight: 720, close() { released++; } } as VideoFrame),
  });
  const recorder = await prepareStreamingWebCodecsRecorder(stream, config);
  assert.equal(released, 1);
  assert.equal(probe?.width, 1280);
  assert.equal(probe?.height, 720);
  assert.equal(recorder?.usesPaintedVideoFrames, true);
});
