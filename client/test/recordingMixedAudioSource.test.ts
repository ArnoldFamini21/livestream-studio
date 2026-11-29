import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingMixedAudioSource, firstMixedAudioTimeMs } from '../src/utils/recordingMixedAudioSource.ts';

test('mixed audio uses capture time on the page clock and arrival for unrelated epochs', () => {
  assert.equal(firstMixedAudioTimeMs(1010, 1024.5, 1000, 10), 1010);
  assert.equal(firstMixedAudioTimeMs(1010, 1010.1, 1000, 10), 1010);
  assert.equal(firstMixedAudioTimeMs(998, 1010, 1000, 10), 1000);
  for (const otherEpoch of [0, 16100000123, 1200, NaN]) {
    assert.equal(firstMixedAudioTimeMs(otherEpoch, 1024.5, 1000, 10), 1024.5);
  }
});

test('the stereo mix preserves every accepted sample at its source time and drains the last block across Stop', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let controller!: ReadableStreamDefaultController<FakeBlock>;
  let cancelled = false;
  class FakeBlock {
    readonly sampleRate = 48000;
    readonly numberOfFrames = 480;
    closed = 0;
    constructor(readonly timestamp: number, readonly pcm: number[]) {}
    close() { this.closed++; }
  }
  class FakeProcessor {
    readable = new ReadableStream<FakeBlock>({
      start(c) { controller = c; },
      cancel() { cancelled = true; },
    });
  }
  for (const [key, value] of Object.entries({ AudioData: FakeBlock, MediaStreamTrackProcessor: FakeProcessor })) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (existing) Object.defineProperty(globalThis, key, existing); else Reflect.deleteProperty(globalThis, key); });
  }
  class FakeSample {
    timestamp = 0;
    constructor(readonly block: FakeBlock) {}
    setTimestamp(seconds: number) { this.timestamp = seconds; }
    close() { this.block.close(); }
  }
  const submitted: { pts: number; block: FakeBlock }[] = [];
  let release!: () => void;
  let pending: Promise<void> = Promise.resolve();
  class FakeSource {
    async add(sample: FakeSample) {
      await pending;
      submitted.push({ pts: Math.round(sample.timestamp * 1000), block: sample.block });
    }
  }
  const library = { AudioSample: FakeSample, AudioSampleSource: FakeSource } as unknown as Parameters<typeof createRecordingMixedAudioSource>[2];
  const mixed = createRecordingMixedAudioSource({} as MediaStreamTrack, { codec: 'opus', bitrate: 256000 }, library);
  assert.ok(mixed);
  mixed.start(seconds => seconds - 1, Promise.resolve());
  const send = async (rawMs: number) => {
    now = rawMs + 14.5;
    const block = new FakeBlock(rawMs * 1000, [0.6, -0.25]);
    controller.enqueue(block);
    await new Promise(resolve => setImmediate(resolve));
    return block;
  };
  const first = await send(1010);
  mixed.pause();
  const paused = await send(1020);
  await send(1030);
  mixed.resume();
  pending = new Promise(resolve => { release = resolve; });
  const last = await send(1040);
  const stop = mixed.stop();
  assert.equal(last.closed, 0);
  release();
  await stop;
  assert.deepEqual(submitted.map(row => row.pts), [10, 20]);
  assert.deepEqual(submitted.map(row => row.block), [first, last]);
  assert.deepEqual(submitted.map(row => row.block.pcm), [[0.6, -0.25], [0.6, -0.25]]);
  assert.deepEqual([first.closed, paused.closed, last.closed], [1, 1, 1]);
  assert.equal(cancelled, true);
});
