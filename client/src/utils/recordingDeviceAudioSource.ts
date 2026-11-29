import type { AudioEncodingConfig, AudioSample } from 'mediabunny';
import { copyRecordingAudioSuffix, preStartFrameCount } from './recordingAudioCut.ts';

type Library = Pick<typeof import('mediabunny'), 'AudioSample' | 'AudioSampleSource'>;
type AudioProcessor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<AudioData> };

export function openRecordingAudioReader(track: MediaStreamTrack) {
  const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: AudioProcessor }).MediaStreamTrackProcessor;
  if (!Processor || typeof AudioData !== 'function') return null;
  try { return new Processor({ track, maxBufferSize: 32 }).readable.getReader(); }
  catch { return null; }
}

const PROBE_BLOCKS = 4;
const PROBE_DEADLINE_MS = 100;
const MAX_CAPTURE_LATENCY_MS = 50;
const NEAR_ARRIVAL_MS = 5;
type Input = { block: AudioData; rawMs: number; durationMs: number; arrivedMs: number; activeFromMs: number; pausedMs: number };

// Chromium can expose capture time relative to this page's performance origin.
// Other implementations and devices can use an unrelated epoch. Require a
// short contiguous run and a near-arrival observation before trusting it.
function hasCaptureClock(inputs: Input[]) {
  const first = inputs[0];
  return inputs.length === PROBE_BLOCKS && first.rawMs >= first.activeFromMs - first.durationMs
    && inputs.some(input => input.arrivedMs - input.rawMs <= NEAR_ARRIVAL_MS)
    && inputs.every((input, i) => {
      const latency = input.arrivedMs - input.rawMs;
      if (latency < 0 || latency > MAX_CAPTURE_LATENCY_MS || !Number.isFinite(latency)
        || input.activeFromMs !== first.activeFromMs || input.arrivedMs - first.arrivedMs > PROBE_DEADLINE_MS) return false;
      const previous = inputs[i - 1];
      return !previous || Math.abs(input.rawMs - previous.rawMs - previous.durationMs) <= Math.min(1, previous.durationMs / 4);
    });
}

/** Timestamp the original microphone PCM with one fixed source offset. This
 * source never applies the Web Audio program mix's drift resampler. */
export function createRecordingDeviceAudioSource(track: MediaStreamTrack, config: AudioEncodingConfig, library: Library) {
  const source = new library.AudioSampleSource(config);
  const startedAt = performance.now();
  const reader = openRecordingAudioReader(track);
  if (!reader) return null;
  let pausedAt: number | null = null;
  let pausedMs = 0;
  let activeFromMs = startedAt;
  let stopped = false;
  let reading: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let reject!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, fail) => { reject = fail; });
  let anchor: 'capture' | 'arrival' | null = null;
  let offsetMs = 0;
  let firstCaptureMs: number | null = null;
  let firstArrivalMs: number | null = null;
  let preStartFrames = 0;

  async function read(input: ReadableStreamDefaultReader<AudioData>, ready: Promise<void>) {
    const probe: Input[] = [];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let deadline: Promise<'deadline'> | undefined;
    let pending: Promise<ReadableStreamReadResult<AudioData>> | undefined;

    async function add({ block, rawMs, activeFromMs, pausedMs }: Input) {
      let pcm = block;
      let sample: AudioSample | undefined;
      try {
        const firstFrame = anchor === 'capture' && rawMs < activeFromMs ? preStartFrameCount(block, activeFromMs) : 0;
        if (activeFromMs === startedAt) preStartFrames += firstFrame;
        if (firstFrame === block.numberOfFrames) return;
        const retainedMs = rawMs + firstFrame * 1000 / block.sampleRate;
        const stampMs = Math.max(activeFromMs, retainedMs + offsetMs) - startedAt - pausedMs;
        await ready;
        if (firstFrame) pcm = copyRecordingAudioSuffix(block, firstFrame);
        sample = new library.AudioSample(pcm);
        sample.setTimestamp(Math.max(0, stampMs) / 1000);
        await source.add(sample);
      } finally {
        if (sample) sample.close(); else pcm.close();
        if (pcm !== block) block.close();
      }
    }

    async function finishProbe() {
      clearTimeout(timeout);
      deadline = undefined;
      if (!probe.length) return;
      anchor = hasCaptureClock(probe) ? 'capture' : 'arrival';
      const first = probe[0];
      firstCaptureMs = first.rawMs;
      firstArrivalMs = first.arrivedMs;
      offsetMs = anchor === 'capture' ? 0 : first.arrivedMs - first.rawMs;
      while (probe.length) await add(probe.shift()!);
    }

    try {
      while (!stopped) {
        pending ??= input.read();
        const result = deadline ? await Promise.race([pending, deadline]) : await pending;
        if (result === 'deadline') { await finishProbe(); continue; }
        pending = undefined;
        if (result.done) break;
        const block = result.value;
        if (stopped || pausedAt !== null) { block.close(); continue; }
        const entry = { block, rawMs: block.timestamp / 1000, durationMs: block.numberOfFrames * 1000 / block.sampleRate,
          arrivedMs: performance.now(), activeFromMs, pausedMs };
        if (anchor) { await add(entry); continue; }
        probe.push(entry);
        if (probe.length === PROBE_BLOCKS) await finishProbe();
        else deadline ??= new Promise(resolve => { timeout = setTimeout(() => resolve('deadline'), PROBE_DEADLINE_MS); });
      }
      await finishProbe();
    } finally {
      clearTimeout(timeout);
      for (const { block } of probe) block.close();
      try { await input.cancel(); } catch { /* Already closed or errored. */ }
      if (pending) await pending.then(result => result.value?.close(), () => {});
      input.releaseLock();
    }
  }

  return {
    source, startedAt, errorPromise,
    stats: () => ({ anchor, startedAtMs: startedAt, firstCaptureMs, firstArrivalMs, preStartFrames }),
    start(ready: Promise<void>) { reading = read(reader, ready).catch(reject); },
    pause(atMs: number) { pausedAt ??= atMs; },
    resume(atMs: number) {
      if (pausedAt === null) return;
      pausedMs += atMs - pausedAt;
      activeFromMs = atMs;
      pausedAt = null;
    },
    stop() {
      stopped = true;
      return stopping ??= (async () => {
        try { await reader.cancel(); } catch { /* Already closed or errored. */ }
        if (reading) await reading; else reader.releaseLock();
      })();
    },
  };
}
