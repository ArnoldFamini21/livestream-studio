import type { AudioEncodingConfig, AudioSample } from 'mediabunny';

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
  let paused = false;
  let stopped = false;
  let lastRawMs: number | null = null;
  let offsetMs: number | null = null;
  let reading: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let reject!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, fail) => { reject = fail; });

  async function read(mapFirst: (seconds: number) => number, ready: Promise<void>) {
    try {
      while (!stopped) {
        const { done, value: block } = await reader.read();
        if (done) break;
        let sample: AudioSample | undefined;
        try {
          if (stopped) continue;
          const rawMs = block.timestamp / 1000;
          if (paused) {
            if (offsetMs !== null && lastRawMs !== null) offsetMs -= rawMs - lastRawMs;
            lastRawMs = rawMs;
            continue;
          }
          if (offsetMs === null) {
            const first = firstMixedAudioTimeMs(rawMs, performance.now(), startedAt, block.numberOfFrames * 1000 / block.sampleRate);
            offsetMs = Math.max(0, mapFirst(first / 1000) * 1000) - rawMs;
          }
          lastRawMs = rawMs;
          sample = new library.AudioSample(block);
          sample.setTimestamp((rawMs + offsetMs) / 1000);
          // Reserve this complete block at intake, even if Stop is requested
          // while the output starts or the encoder is working on its samples.
          await ready;
          await source.add(sample);
        } finally {
          if (sample) sample.close();
          else block.close();
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    source, errorPromise, startedAt,
    start(mapFirst: (seconds: number) => number, ready: Promise<void>) {
      reading = read(mapFirst, ready).catch(reject);
    },
    pause() { paused = true; },
    resume() { paused = false; },
    stop() {
      stopped = true;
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
