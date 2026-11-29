import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRecordingDeviceAudioSource } from '../src/utils/recordingDeviceAudioSource.ts';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function fixture(t: TestContext) {
  let now = 1000, cancellations = 0;
  let sourceError: Error | undefined;
  const track = {} as MediaStreamTrack;
  t.mock.method(performance, 'now', () => now);
  class Block {
    sampleRate = 48000;
    numberOfFrames = 480;
    channels = 1;
    closed = 0;
    constructor(readonly timestamp: number, readonly pcm: number) {}
    close() { this.closed++; }
  }
  let controller!: ReadableStreamDefaultController<Block>;
  const stream = new ReadableStream<Block>({ start(c) { controller = c; }, cancel() { cancellations++; } });
  class Processor {
    readonly readable = stream;
    constructor(options: { track: MediaStreamTrack }) { assert.equal(options.track, track); }
  }
  for (const [key, value] of Object.entries({ AudioData: Block, MediaStreamTrackProcessor: Processor })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  const submitted: { ptsMs: number; block: Block }[] = [];
  class Sample {
    timestamp = 0;
    constructor(readonly block: Block) {}
    setTimestamp(seconds: number) { this.timestamp = seconds; }
    close() { this.block.close(); }
  }
  class Source {
    async add(sample: Sample) {
      if (sourceError) throw sourceError;
      submitted.push({ ptsMs: Math.round(sample.timestamp * 100000) / 100, block: sample.block });
    }
  }
  const lib = { AudioSample: Sample, AudioSampleSource: Source } as unknown as Parameters<typeof createRecordingDeviceAudioSource>[2];
  const mic = createRecordingDeviceAudioSource(track, { codec: 'opus', bitrate: 128000 }, lib)!;
  return {
    mic, submitted, stream,
    fail(error: Error) { sourceError = error; },
    cancelled: () => cancellations,
    async send(rawMs: number, arrivedMs: number, pcm = 0.4) {
      now = arrivedMs;
      const block = new Block(rawMs * 1000, pcm);
      controller.enqueue(block);
      await nextTurn();
      return block;
    },
  };
}

test('device capture time survives queued arrivals, mute, a genuine source outage and a pause with no callbacks', async t => {
  const { mic, send, submitted, cancelled, stream } = fixture(t);
  mic.start(Promise.resolve());
  const first = await send(1007.9, 1031.2);
  const muted = await send(1018, 1032.8, 0);
  await send(1028, 1032.9);
  await send(1038, 1038.7);
  assert.equal(mic.stats().anchor, 'capture');
  assert.equal(mic.stats().firstArrivalMs, 1031.2);
  await send(1078, 1082); // A real 30ms gap; do not pack samples together.
  mic.pause(1088);
  const paused = await send(1088, 1091);
  mic.resume(2088);
  const bufferedWhilePaused = await send(2078, 2090);
  await send(2088, 2094);
  await mic.stop();
  assert.deepEqual(submitted.map(s => s.ptsMs), [7.9, 18, 28, 38, 78, 88]);
  assert.equal(submitted[0].block, first);
  assert.equal(submitted[1].block, muted);
  assert.equal(submitted[1].block.pcm, 0);
  assert.ok([paused, bufferedWhilePaused, ...submitted.map(s => s.block)].every(block => block.closed === 1));
  assert.equal(cancelled(), 1);
  assert.equal(stream.locked, false);
});

for (const [description, raw, arrives] of [
  ['unrelated epoch', [10, 20, 30, 40], [1030, 1032, 1033, 1035]],
  ['consistently ambiguous latency', [1004, 1014, 1024, 1034], [1034, 1044, 1054, 1064]],
  ['non-contiguous startup', [1004, 1014, 1034, 1044], [1013, 1015, 1035, 1045]],
] as const) test(`uses first arrival and preserves raw intervals for ${description}`, async t => {
  const { mic, send, submitted } = fixture(t);
  mic.start(Promise.resolve());
  for (let i = 0; i < raw.length; i++) await send(raw[i], arrives[i]);
  await mic.stop();
  assert.equal(mic.stats().anchor, 'arrival');
  assert.deepEqual(submitted.map(s => s.ptsMs), raw.map(stamp => arrives[0] - 1000 + stamp - raw[0]));
});

test('an initial block spanning Start keeps its PCM and cannot place audio before the shared cut', async t => {
  const { mic, send, submitted } = fixture(t);
  mic.start(Promise.resolve());
  for (const raw of [998, 1008, 1018, 1028]) await send(raw, raw + 4);
  await mic.stop();
  assert.equal(mic.stats().anchor, 'capture');
  assert.deepEqual(submitted.map(s => s.ptsMs), [0, 10, 20, 30]);
  assert.equal(submitted.reduce((frames, s) => frames + s.block.numberOfFrames, 0), 1920);
});

test('a sparse microphone releases the startup probe by its deadline while still recording', async t => {
  const { mic, send, submitted } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mic.start(Promise.resolve());
  const first = await send(1002, 1014);
  assert.deepEqual(submitted, []);
  t.mock.timers.tick(100);
  await nextTurn();
  assert.deepEqual(submitted, [{ ptsMs: 14, block: first }]);
  await send(1102, 1103);
  await mic.stop();
  assert.deepEqual(submitted.map(s => s.ptsMs), [14, 114]);
});

test('short capture drains the real initial block using arrival when capture time is unverified', async t => {
  const { mic, send, submitted } = fixture(t);
  let release!: () => void;
  mic.start(new Promise(resolve => { release = resolve; }));
  const block = await send(1003, 1015);
  const stopping = mic.stop();
  assert.equal(block.closed, 0);
  release();
  await stopping;
  assert.deepEqual(submitted, [{ ptsMs: 15, block }]);
  assert.equal(block.closed, 1);
});

test('an encoder rejection releases the processor and every retained original block', async t => {
  const { mic, send, stream, fail, cancelled } = fixture(t);
  const error = new Error('Audio encoder failed');
  fail(error);
  const failed = assert.rejects(mic.errorPromise, error);
  mic.start(Promise.resolve());
  const blocks = [];
  for (const raw of [1002, 1012, 1022, 1032]) blocks.push(await send(raw, raw + 2));
  await failed;
  await mic.stop();
  assert.ok(blocks.every(block => block.closed === 1));
  assert.equal(stream.locked, false);
  assert.equal(cancelled(), 1);
});

test('releases a device processor if the output cannot start', async t => {
  const { mic, stream, cancelled } = fixture(t);
  assert.equal(stream.locked, true);
  await mic.stop();
  assert.equal(stream.locked, false);
  assert.equal(cancelled(), 1);
});
