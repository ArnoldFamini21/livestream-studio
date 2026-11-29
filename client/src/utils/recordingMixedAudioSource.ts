import type { AudioEncodingConfig, AudioSample } from 'mediabunny';
import { RecordingMixClock, recordingMixContext } from '../audio/recordingMixClock.ts';
import { RecordingMixPcm } from './recordingMixPcm.ts';

type Library = Pick<typeof import('mediabunny'), 'AudioSample' | 'AudioSampleSource'>;
type AudioProcessor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<AudioData>;
};

/** Web Audio destinations in Chromium timestamp the beginning of each PCM
 * block on the page clock. A browser using a different epoch keeps the
 * arrival-based mapping. An initial block spanning Start retains every sample. */
export function firstMixedAudioTimeMs(captured: number, arrived: number, started: number, duration: number): number {
  if (!Number.isFinite(captured) || captured < started - duration || captured > arrived) return arrived;
  return Math.max(started, captured);
}

export function createRecordingMixedAudioSource(track: MediaStreamTrack, config: AudioEncodingConfig, library: Library) {
  const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: AudioProcessor }).MediaStreamTrackProcessor;
  if (!Processor || typeof AudioData !== 'function') return null;
  const source = new library.AudioSampleSource(config);
  const startedAt = performance.now();
  let reader: ReadableStreamDefaultReader<AudioData>;
  try { reader = new Processor({ track, maxBufferSize: 32 }).readable.getReader(); }
  catch { return null; }
  let pausedAtMs: number | null = null;
  let pausedMs = 0;
  let stopped = false;
  let offsetMs: number | null = null;
  let reading: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let reject!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, fail) => { reject = fail; });
  const clock = new RecordingMixClock(recordingMixContext(track));
  const converter = new RecordingMixPcm();
  const stats = {
    inputFrames: 0,
    outputFrames: 0,
    inputDurationMs: 0,
    correctedInputFrames: 0,
    correctedBlocks: 0,
    gaps: 0,
    forwardGapMs: 0,
    startedAtMs: startedAt,
    stoppedAtMs: null as number | null,
    firstSourceMs: null as number | null,
    firstBlockFrames: 0,
    firstBlockArrivedMs: null as number | null,
    lastSourceMs: null as number | null,
    lastSourceEndMs: null as number | null,
    lastBlockFrames: 0,
    lastBlockArrivedMs: null as number | null,
    outputEndMs: null as number | null,
    lastMeasuredPpm: null as number | null,
    uncertaintyPpm: null as number | null,
    rateReference: null as 'graph' | 'pcm' | null,
  };
  let previousSourceEndMs: number | null = null;
  let calibrated = false;
  let newSegment = false;
  let channels = 0, sampleRate = 0;

  async function addPcm(data: Float32Array<ArrayBuffer>, frames: number) {
    if (!frames) return;
    const timestamp = stats.outputEndMs! / 1000;
    const sample = new library.AudioSample({ format: 'f32-planar', data, sampleRate, numberOfChannels: channels, timestamp });
    try { await source.add(sample); } finally { sample.close(); }
    stats.outputFrames += frames;
    stats.outputEndMs = (timestamp + frames / sampleRate) * 1000;
  }

  async function finishInterval() {
    const tail = converter.finish();
    if (tail) await addPcm(tail.data, tail.frames);
  }

  async function writeBlock(block: AudioData, sample: AudioSample, stamp: number, arrived: number) {
    const frames = block.numberOfFrames;
    const duration = frames * 1000 / block.sampleRate;
    const gap = previousSourceEndMs === null ? 0 : stamp - previousSourceEndMs;
    // Destination timestamps are quantized to render quanta. A missing PCM
    // block produces a full block's step. Split across that discontinuity
    // rather than estimating a clock rate from an outage or filling it with sound.
    const discontinuity = previousSourceEndMs !== null && Math.abs(gap) > duration / 2;
    const formatChanged = sampleRate !== 0 && (sampleRate !== block.sampleRate || channels !== block.numberOfChannels);
    if (newSegment || discontinuity || formatChanged) {
      await finishInterval();
      clock.reset();
      if (discontinuity) {
        stats.gaps++;
        stats.forwardGapMs += Math.max(0, gap);
        if (calibrated) stats.outputEndMs! += Math.max(0, gap);
      }
      newSegment = false;
    }
    previousSourceEndMs = stamp + duration;
    channels = block.numberOfChannels;
    sampleRate = block.sampleRate;
    stats.inputFrames += frames;
    stats.inputDurationMs += duration;
    if (stats.firstSourceMs === null) {
      stats.firstSourceMs = block.timestamp / 1000;
      stats.firstBlockFrames = frames;
      stats.firstBlockArrivedMs = arrived;
    }
    stats.lastSourceMs = block.timestamp / 1000;
    stats.lastSourceEndMs = block.timestamp / 1000 + duration;
    stats.lastBlockFrames = frames;
    stats.lastBlockArrivedMs = arrived;
    const rate = clock.observe(frames, sampleRate, arrived);
    if (rate !== null) {
      calibrated = true;
      stats.lastMeasuredPpm = (rate - 1) * 1e6;
      stats.uncertaintyPpm = clock.uncertaintyPpm;
      stats.rateReference = clock.rateReference;
    }
    if (!calibrated || stats.outputEndMs === null) stats.outputEndMs = stamp;
    if (rate !== null) {
      stats.correctedInputFrames += frames;
      stats.correctedBlocks++;
      const output = converter.convert(block, rate);
      await addPcm(output.data, output.frames);
    } else {
      if (converter.hasRemainder) await finishInterval();
      sample.setTimestamp(stats.outputEndMs / 1000);
      await source.add(sample);
      stats.outputFrames += frames;
      stats.outputEndMs += duration;
    }
  }

  async function read(mapFirst: (seconds: number) => number, ready: Promise<void>) {
    try {
      while (!stopped) {
        const { done, value: block } = await reader.read();
        if (done) break;
        let sample: AudioSample | undefined;
        try {
          if (stopped) continue;
          const rawMs = block.timestamp / 1000;
          const arrived = performance.now();
          if (pausedAtMs !== null) continue;
          if (offsetMs === null) {
            const first = firstMixedAudioTimeMs(rawMs, arrived, startedAt, block.numberOfFrames * 1000 / block.sampleRate);
            offsetMs = Math.max(0, mapFirst(first / 1000) * 1000 - pausedMs) - rawMs;
          }
          const stamp = rawMs + offsetMs;
          sample = new library.AudioSample(block);
          // Reserve this complete block at intake, even if Stop is requested
          // while the output starts or the encoder is working on its samples.
          await ready;
          await writeBlock(block, sample, stamp, arrived);
        } finally {
          if (sample) sample.close();
          else block.close();
        }
      }
      await finishInterval();
    } finally {
      reader.releaseLock();
    }
  }

  return {
    source, errorPromise, startedAt,
    stats: () => ({ ...stats, clockMeasurements: clock.measurements }),
    start(mapFirst: (seconds: number) => number, ready: Promise<void>) {
      reading = read(mapFirst, ready).catch(reject);
    },
    pause() { pausedAtMs ??= performance.now(); },
    resume() {
      if (pausedAtMs === null) return;
      // Use the same intentional cut as painted video, even if the browser
      // delivered no paused blocks. Do not calibrate through this interval.
      const elapsed = performance.now() - pausedAtMs;
      pausedMs += elapsed;
      if (offsetMs !== null) offsetMs -= elapsed;
      pausedAtMs = null;
      newSegment = true;
    },
    stop() {
      stopped = true;
      stats.stoppedAtMs ??= performance.now();
      return stopping ??= (async () => {
        if (reading) {
          try { await reader.cancel(); } catch { /* reader already ended */ }
          await reading;
        } else {
          try { await reader.cancel(); } finally { reader.releaseLock(); }
        }
      })();
    },
  };
}
