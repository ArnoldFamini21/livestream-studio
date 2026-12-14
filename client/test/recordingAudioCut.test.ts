import assert from 'node:assert/strict';
import test from 'node:test';
import { cloneRecordingMixTrack } from '../src/audio/recordingMixClock.ts';
import { copyRecordingAudioRange, preStartFrameCount } from '../src/utils/recordingAudioCut.ts';
import { createRecordingMixedAudioSource } from '../src/utils/recordingMixedAudioSource.ts';

type PcmInit = {
  format: 's16' | 's16-planar'; sampleRate: number; timestamp: number;
  numberOfChannels: number; numberOfFrames: number; data: Uint8Array;
};
class Pcm {
  readonly format: PcmInit['format'];
  readonly sampleRate: number;
  readonly timestamp: number;
  readonly numberOfChannels: number;
  readonly numberOfFrames: number;
  readonly samples: Int16Array;
  closed = 0;
  constructor(init: PcmInit) {
    this.format = init.format;
    this.sampleRate = init.sampleRate;
    this.timestamp = init.timestamp;
    this.numberOfChannels = init.numberOfChannels;
    this.numberOfFrames = init.numberOfFrames;
    this.samples = new Int16Array(init.data.buffer, init.data.byteOffset, init.data.byteLength / 2);
  }
  allocationSize({ frameCount }: { frameCount: number }) {
    return 2 * frameCount * (this.format === 's16' ? this.numberOfChannels : 1);
  }
  copyTo(dest: Uint8Array, options: { planeIndex: number; frameCount: number; frameOffset: number }) {
    const index = this.format === 's16' ? options.frameOffset * this.numberOfChannels
      : options.planeIndex * this.numberOfFrames + options.frameOffset;
    const length = this.allocationSize(options);
    dest.set(new Uint8Array(this.samples.buffer, this.samples.byteOffset + index * 2, length));
  }
  close() { this.closed++; }
}

test('mixed program cuts only the proven pre-Start PCM frames and anchors all later sound to that cut', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let pending: Pcm[] = [];
  let ended!: () => void;
  class Processor {
    readable = { getReader: () => ({
      async read() { const value = pending.shift(); return value ? { value, done: false } : { done: true }; },
      async cancel() {}, releaseLock() { ended(); },
    }) };
  }
  for (const [key, value] of Object.entries({ AudioData: Pcm, MediaStreamTrackProcessor: Processor })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
  }
  const start = 4204.4;
  const firstRawUs = 4199699;
  const scenarios = [
    { raw: firstRawUs, proof: true, omit: 226, format: 's16-planar', channels: 2 },
    { raw: firstRawUs, proof: true, omit: 226, format: 's16', channels: 2 },
    { raw: firstRawUs, proof: true, omit: 226, format: 's16', channels: 1 },
    { raw: 4194400, proof: true, omit: 480, format: 's16', channels: 1 },
    { raw: 4204650, proof: true, omit: 0, format: 's16', channels: 1 },
    { raw: firstRawUs, proof: false, omit: 0, format: 's16-planar', channels: 2 },
    { raw: 0, proof: true, omit: 0, format: 's16-planar', channels: 2 },
  ] as const;
  for (const { raw, proof, omit, format, channels } of scenarios) {
    const create = (us: number) => {
      const samples = new Int16Array(480 * channels);
      // A distinctive pre-cut impulse and a different first in-take impulse.
      for (const [frame, impulse] of [[225, 16703], [226, 9181], [479, 4352]]) {
        for (let c = 0; c < channels; c++) {
          samples[format === 's16' ? frame * channels + c : c * 480 + frame] = c ? -impulse : impulse;
        }
      }
      return new Pcm({ format, numberOfChannels: channels, numberOfFrames: 480, sampleRate: 48000,
        timestamp: us, data: new Uint8Array(samples.buffer) });
    };
    const first = create(raw), next = create(raw + 10000);
    assert.equal(preStartFrameCount(first as unknown as AudioData, raw / 1000), 0);
    assert.equal(preStartFrameCount(first as unknown as AudioData, raw / 1000 + 1 / 48), 1);
    assert.equal(preStartFrameCount(first as unknown as AudioData, Number.NaN), 0);
    assert.equal(preStartFrameCount(first as unknown as AudioData, raw / 1000 + 20), 480);
    assert.throws(() => copyRecordingAudioRange(first as unknown as AudioData, 480), RangeError);
    const sent: { block: Pcm; timestamp: number }[] = [];
    class Sample {
      timestamp = 0;
      constructor(readonly block: Pcm) {}
      setTimestamp(seconds: number) { this.timestamp = seconds; }
      close() { this.block.close(); }
    }
    class Source { async add(sample: Sample) { sent.push(sample); } }
    const library = { AudioSample: Sample, AudioSampleSource: Source } as unknown as Parameters<typeof createRecordingMixedAudioSource>[2];
    const track = cloneRecordingMixTrack({ clone: () => ({}) } as MediaStreamTrack, {
      state: 'running', getOutputTimestamp: () => ({ contextTime: 2, performanceTime: proof ? now : now + 100000 }),
    });
    now = start;
    const mixed = createRecordingMixedAudioSource(track, { codec: 'opus', bitrate: 256000 }, library)!;
    now += 16;
    pending = [first, next];
    const done = new Promise<void>(resolve => { ended = resolve; });
    mixed.start(seconds => seconds - start / 1000, Promise.resolve());
    await Promise.race([done, mixed.errorPromise]);
    await mixed.stop();
    const stats = mixed.stats();
    assert.equal(stats.framesBeforeStart, omit);
    assert.equal(stats.firstBlockFrames, 480);
    assert.equal(stats.firstSourceMs, raw / 1000);
    assert.equal(stats.inputFrames, 960 - omit);
    assert.equal(stats.outputFrames, 960 - omit);
    assert.equal(stats.gaps, 0);
    assert.deepEqual([first.closed, next.closed], [1, 1]);
    if (omit === 480) {
      assert.equal(sent.length, 1);
      assert.equal(sent[0].block, next);
      assert.ok(Math.abs(sent[0].timestamp) < 1e-9);
    } else {
      assert.equal(sent.length, 2);
      const firstMs = raw === 0 ? 16 : Math.max(0, raw / 1000 + omit / 48 - start);
      assert.ok(Math.abs(sent[0].timestamp * 1000 - firstMs) < 1e-6);
      assert.ok(Math.abs(sent[1].timestamp * 1000 - (firstMs + 10 - omit / 48)) < 1e-6);
      const contents = sent[0].block.samples;
      assert.equal(contents.includes(16703), omit === 0);
      assert.ok(contents.includes(9181) && contents.includes(4352));
      if (channels === 2) assert.ok(contents.includes(-9181) && contents.includes(-4352));
      if (omit) assert.equal(contents[0], 9181);
    }
  }
});

test('Stop drains delayed pre-cut mix samples and cuts the crossing stereo block before its post-stop impulse', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let controller!: ReadableStreamDefaultController<Pcm>;
  let cancelled = false;
  class Processor {
    readable = new ReadableStream<Pcm>({
      start(c) { controller = c; },
      cancel() { cancelled = true; },
    });
  }
  for (const [key, value] of Object.entries({ AudioData: Pcm, MediaStreamTrackProcessor: Processor })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
  }
  const sent: Sample[] = [];
  class Sample {
    time = 0;
    constructor(readonly block: Pcm) {}
    setTimestamp(time: number) { this.time = time; }
    close() { this.block.close(); }
  }
  class Source { async add(sample: Sample) { sent.push(sample); } }
  const library = { AudioSample: Sample, AudioSampleSource: Source } as unknown as Parameters<typeof createRecordingMixedAudioSource>[2];
  const track = cloneRecordingMixTrack({ clone: () => ({}) } as MediaStreamTrack, {
    state: 'running', getOutputTimestamp: () => ({ contextTime: 2, performanceTime: now - 1 }),
  });
  const mixed = createRecordingMixedAudioSource(track, { codec: 'opus', bitrate: 256000 }, library)!;
  const enqueue = (ms: number) => {
    const pcm = new Int16Array(960);
    for (const [frame, impulse] of [[263, 9137], [264, 16498]]) {
      pcm[frame] = impulse;
      pcm[480 + frame] = -impulse;
    }
    const block = new Pcm({ sampleRate: 48_000, numberOfChannels: 2, numberOfFrames: 480, timestamp: ms * 1000,
      format: 's16-planar', data: new Uint8Array(pcm.buffer) });
    controller.enqueue(block);
    return block;
  };
  mixed.start(seconds => seconds - 1, Promise.resolve());
  now = 1017;
  const first = enqueue(1000);
  await new Promise(resolve => setImmediate(resolve));
  now = 1085.5;
  const finish = mixed.stop(now);
  assert.equal(finish, mixed.stop(now + 100));
  // As in the real rehearsal, the input's latest delivery was over 68ms
  // before Stop. The next callback carries queued sound from before Stop.
  now = 1097;
  const late = Array.from({ length: 8 }, (_, index) => enqueue(1010 + index * 10));
  await finish;
  assert.ok(cancelled);
  assert.equal(mixed.stats().framesDrainedAtStop, 7 * 480 + 264);
  assert.equal(mixed.stats().stoppedAtMs, 1085.5);
  assert.equal(sent.length, 9);
  assert.equal(sent[0].block, first);
  assert.deepEqual(sent.slice(1, -1).map(row => row.block), late.slice(0, -1));
  const last = sent.at(-1)!;
  assert.equal(last.time, 0.08);
  assert.equal(last.block.numberOfFrames, 264);
  assert.deepEqual(Array.from(last.block.samples.filter(x => x !== 0)), [9137, -9137]);
  assert.ok([first, ...late, last.block].every(block => block.closed === 1));

  for (const [reason, lateStamp] of [['post-cut', 2100], ['clock reset', 12], ['input stalled', null]] as const) {
    await t.test(reason, async () => {
      now = 2000;
      cancelled = false;
      sent.length = 0;
      const next = createRecordingMixedAudioSource(track, { codec: 'opus', bitrate: 256000 }, library)!;
      next.start(seconds => seconds - 2, Promise.resolve());
      now = 2017;
      const inTake = enqueue(2000);
      await new Promise(resolve => setImmediate(resolve));
      now = 2085.5;
      const complete = next.stop();
      now = 2110;
      const excluded = lateStamp === null ? null : enqueue(lateStamp);
      await complete;
      assert.ok(cancelled);
      assert.deepEqual(sent.map(sample => sample.block), [inTake]);
      assert.equal(next.stats().framesDrainedAtStop, 0);
      if (excluded) assert.equal(excluded.closed, 1);
    });
  }
});
