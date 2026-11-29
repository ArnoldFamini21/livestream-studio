import assert from 'node:assert/strict';
import test from 'node:test';
import { cloneRecordingMixTrack } from '../src/audio/recordingMixClock.ts';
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
  mixed.pause();
  now += 1000; // The input may also stop delivering blocks during pause.
  mixed.resume();
  pending = new Promise(resolve => { release = resolve; });
  const last = await send(2040);
  const stop = mixed.stop();
  assert.equal(last.closed, 0);
  release();
  await stop;
  assert.deepEqual(submitted.map(row => row.pts), [10, 20]);
  assert.deepEqual(submitted.map(row => row.block), [first, last]);
  assert.deepEqual(submitted.map(row => row.block.pcm), [[0.6, -0.25], [0.6, -0.25]]);
  assert.deepEqual([first.closed, paused.closed, last.closed], [1, 1, 1]);
  assert.equal(cancelled, true);
  assert.equal(mixed.stats().correctedBlocks, 0);
  assert.equal(mixed.stats().outputFrames, mixed.stats().inputFrames);
});

for (const pageClock of [false, true]) test(pageClock
  ? 'recurring capture timestamp reversals cannot repeatedly insert silence into a verified program clock'
  : 'corrects a measured fast mix through long interior cues, keeps a real source gap and excludes a paused cue', async t => {
  const Hz = 8000, frames = Hz / 100, fast = 1.0004;
  // The capture hardware produces 400 extra samples per million. Pulses are
  // placed on the true capture clock, independent of destination timestamps.
  const cues = [4, 44, 75, 90.2, 116];
  const visible = [4, 44, 75, 116 - 0.5 / fast];
  const rawJitterMs = [0, 2.199, 1.199, 0.599, 0, -7.901, -8.5, -9.201];
  const receiveJitterMs = [9.4, 9.4, 9.3, 9.5, 11.8, 2.0, 0.1, 0.1];
  let now = 1000, index = 0, acceptedBlocks = 0;
  let mixed: NonNullable<ReturnType<typeof createRecordingMixedAudioSource>>;
  let consumed!: () => void;
  const complete = new Promise<void>(resolve => { consumed = resolve; });
  t.mock.method(performance, 'now', () => now);
  class Block {
    numberOfChannels = 2;
    numberOfFrames = frames;
    sampleRate = Hz;
    timestamp: number;
    constructor(readonly sequence: number) {
      // PCM keeps playing through a temporary shift in callback timestamps.
      // Only the twelve genuinely missing blocks represent missing audio.
      const reversal = pageClock && sequence >= 2400 && sequence < 4200 && sequence % 60 < 25
        ? (sequence % 120 < 60 ? 45 : -45) : 0;
      const beforeFinalBlock = pageClock && sequence >= 11975 && sequence < 11999 ? 45 : 0;
      const elapsed = sequence * 10 / (pageClock ? fast : 1);
      this.timestamp = 1e6 + (elapsed + rawJitterMs[sequence % 8] - reversal - beforeFinalBlock) * 1000;
    }
    copyTo(plane: Float32Array, { planeIndex }: { planeIndex: number }) {
      const start = this.sequence * frames;
      for (let i = 0; i < frames; i++) {
        const wall = (start + i) / (Hz * fast);
        const signal = cues.some(cue => wall >= cue && wall < cue + 0.08);
        plane[i] = signal ? (planeIndex ? -0.6 : 0.8) : 0;
      }
    }
    close() {}
  }
  class Processor {
    readable = { getReader: () => ({
      read() {
        if (index === 5000) index += 12; // Genuine 120ms outage.
        if (index === 9000 || index === 9050) {
          now = 1000 + index * 10 / fast;
          if (index === 9000) mixed.pause(); else mixed.resume();
        }
        if (index === 12000) return Promise.resolve({ done: true });
        now = 1000 + index * 10 / fast + receiveJitterMs[index % 8];
        if (index < 9000 || index >= 9050) acceptedBlocks++;
        return Promise.resolve({ done: false, value: new Block(index++) });
      },
      async cancel() {}, releaseLock() { consumed(); },
    }) };
  }
  for (const [key, value] of Object.entries({ AudioData: Block, MediaStreamTrackProcessor: Processor })) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (existing) Object.defineProperty(globalThis, key, existing); else Reflect.deleteProperty(globalThis, key); });
  }
  type Init = { data: Float32Array; timestamp: number };
  class Sample {
    timestamp: number;
    data: Float32Array;
    constructor(input: Block | Init) {
      if (input instanceof Block) {
        this.timestamp = input.timestamp / 1e6;
        this.data = new Float32Array(frames * 2);
        input.copyTo(this.data.subarray(0, frames), { planeIndex: 0 });
        input.copyTo(this.data.subarray(frames), { planeIndex: 1 });
      } else {
        this.timestamp = input.timestamp;
        this.data = input.data;
      }
    }
    setTimestamp(time: number) { this.timestamp = time; }
    close() {}
  }
  const heard: number[] = [], gaps: number[] = [];
  let active = false, end = 0;
  class Source {
    async add(sample: Sample) {
      const samples = sample.data.length / 2;
      if (sample.timestamp > end + 0.010) gaps.push(sample.timestamp - end);
      for (let i = 0; i < samples; i++) {
        const high = sample.data[i] >= 0.4;
        if (high && !active) {
          assert.ok(sample.data[i + samples] < -0.25, 'independent stereo mix is preserved');
          heard.push(sample.timestamp + i / Hz);
        }
        active = high;
      }
      end = sample.timestamp + samples / Hz;
    }
  }
  const context = { state: 'running' as const, getOutputTimestamp: () => ({
    performanceTime: now - 1, contextTime: 8 + (now - 1001) * fast / 1000,
  }) };
  const track = cloneRecordingMixTrack({ clone: () => ({}) } as MediaStreamTrack, context);
  const library = { AudioSample: Sample, AudioSampleSource: Source } as unknown as Parameters<typeof createRecordingMixedAudioSource>[2];
  mixed = createRecordingMixedAudioSource(track, { codec: 'opus', bitrate: 256000 }, library)!;
  mixed.start(seconds => seconds - 1, Promise.resolve());
  await Promise.race([complete, mixed.errorPromise]);
  await mixed.stop();
  const stats = mixed.stats();
  assert.equal(stats.inputFrames, acceptedBlocks * frames);
  assert.ok(stats.correctedBlocks > (pageClock ? 3500 : 5000), `corrected ${stats.correctedBlocks} PCM blocks`);
  assert.ok(Math.abs(stats.lastMeasuredPpm! - 400) < 0.01);
  assert.ok(stats.outputFrames < stats.inputFrames);
  if (pageClock) {
    assert.ok(stats.gaps > 20, 'exercised repeated signed timestamp changes');
    assert.ok(stats.forwardGapMs > 1000, 'positive steps alone overstate missing audio by a second');
    assert.ok(Math.abs(stats.insertedGapMs - 120) < 12, `measured missing PCM: ${stats.insertedGapMs}ms`);
  } else assert.equal(stats.gaps, 1);
  assert.equal(stats.firstBlockTimings.length, 32);
  assert.ok(stats.clockMeasurements < 126, 'paired clock sampled at most once per second');
  assert.equal(stats.finalBlockTimings.length, 8);
  assert.equal(gaps.length, 1);
  assert.ok(Math.abs(gaps[0] - 0.120) < (pageClock ? 0.012 : 1 / Hz));
  assert.equal(heard.length, visible.length, 'paused cue stays absent');
  // Each new, independent clock interval needs 15s of evidence at startup.
  // The uncorrected mix would accumulate 46ms by this final interior cue.
  for (let i = 0; i < visible.length; i++) {
    const limit = (i === 0 ? 0.003 : i === 1 ? 0.008 : i === 2 ? 0.015 : 0.021);
    assert.ok(Math.abs(heard[i] - visible[i]) < limit, `cue ${i}: heard ${heard[i]} vs ${visible[i]}`);
  }
  assert.ok(Math.abs(end - (120 - 0.5) / fast) < 0.021, 'last real sound stays on the measured clock');
  assert.equal(stats.stoppedAtMs, now);
});
