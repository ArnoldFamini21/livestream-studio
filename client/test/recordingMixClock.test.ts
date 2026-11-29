import assert from 'node:assert/strict';
import test from 'node:test';
import { RecordingMixClock } from '../src/audio/recordingMixClock.ts';
import { RecordingMixPcm } from '../src/utils/recordingMixPcm.ts';

test('the rate estimate uses measured PCM and paired graph time, ignores constant output latency, and resets when the clock is stale', t => {
  let page = 1000, graph = 4, audio = 0, stale = false;
  t.mock.method(performance, 'now', () => page);
  const clock = new RecordingMixClock({ state: 'running', getOutputTimestamp: () => ({
    performanceTime: stale ? 1 : page - 34, contextTime: graph,
  }) });
  for (let i = 0; i < 90; i++) {
    // Actual output runs 100 ppm faster; observations have 10ms PCM block jitter.
    page += 1000;
    graph += 1.0001;
    const total = Math.floor(i * 100.01 + Math.sin(i) * 0.3) * 480;
    clock.observe(total - audio, 48000, page);
    audio = total;
  }
  assert.ok(clock.rate && Math.abs(clock.rate - 1.0001) < 1e-7);
  assert.equal(clock.rateReference, 'graph');
  stale = true;
  page += 1000;
  assert.equal(clock.observe(48000, 48000, page), null);
  assert.equal(clock.rateReference, null);
  clock.reset();
  assert.equal(clock.observe(480, 48000, page), null);
  assert.equal(new RecordingMixClock(undefined).observe(480, 48000, page), null);
});

test('a destination delivering fewer real samples than the graph uses its measured PCM rate', t => {
  let now = 1000, total = 0;
  t.mock.method(performance, 'now', () => now);
  const clock = new RecordingMixClock({ state: 'running', getOutputTimestamp: () => ({
    performanceTime: now, contextTime: now / 1000,
  }) });
  for (let i = 0; i < 90; i++) {
    now += 1000;
    const frames = Math.round((i + 1) * 48000 * 0.99995);
    clock.observe(frames - total, 48000, now);
    total = frames;
  }
  assert.equal(clock.rateReference, 'pcm');
  assert.ok(clock.rate && Math.abs(clock.rate - 0.99995) < 1e-7);
});

test('a mismatched timebase, graph discontinuity and callback jitter alone cannot establish a rate', t => {
  let now = 1000, graph = 1, wrongDomain = false;
  t.mock.method(performance, 'now', () => now);
  const clock = new RecordingMixClock({ state: 'running', getOutputTimestamp: () => ({
    performanceTime: wrongDomain ? now + 1e8 : now, contextTime: graph,
  }) });
  for (let i = 0; i < 50; i++) {
    now = 1000 + 1005 * i + 2 * Math.sin(i);
    graph = now / 1000;
    assert.equal(clock.observe(i % 2 ? 48000 : 48480, 48000, now), null);
  }
  wrongDomain = true;
  now += 1005;
  assert.equal(clock.observe(48000, 48000, now), null);
  wrongDomain = false;
  graph = 0;
  now += 1005;
  assert.equal(clock.observe(48000, 48000, now), null);
});

test('continuous stereo conversion preserves the phase and level of a 16kHz interior tone across irregular input blocks', () => {
  const converter = new RecordingMixPcm();
  const rate = 1.00045, sampleRate = 48000;
  let input = 0, output = 0, errorPower = 0, tonePower = 0, crossTalk = 0;
  const check = (result: { data: Float32Array; frames: number }) => {
    for (let i = 0; i < result.frames; i++, output++) {
      const y = result.data[i], other = result.data[i + result.frames];
      if (output > 20 && output * rate < 47980) {
        const ideal = 0.65 * Math.sin(2 * Math.PI * 16000 * output * rate / sampleRate);
        errorPower += (ideal - y) ** 2;
        tonePower += ideal ** 2;
      }
      crossTalk = Math.max(crossTalk, Math.abs(other - 0.25));
    }
  };
  while (input < 48000) {
    const frames = Math.min(input % 2 ? 383 : 481, 48000 - input);
    check(converter.convert({ numberOfFrames: frames, numberOfChannels: 2,
      copyTo(target: Float32Array, { planeIndex }: { planeIndex: number }) {
        for (let i = 0; i < frames; i++) target[i] = planeIndex ? 0.25 : 0.65 * Math.sin(2 * Math.PI * 16000 * (input + i) / sampleRate);
      },
    } as unknown as AudioData, rate));
    input += frames;
  }
  check(converter.finish()!);
  assert.equal(output, Math.ceil(input / rate));
  assert.ok(10 * Math.log10(tonePower / errorPower) > 48, 'low interpolation error on an upper-band studio tone');
  assert.ok(crossTalk < 1e-6);
  assert.equal(converter.finish(), null);
});
