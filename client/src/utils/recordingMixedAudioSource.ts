import type { AudioEncodingConfig, AudioSample } from 'mediabunny';
import { RecordingMixClock, recordingMixContext } from '../audio/recordingMixClock.ts';
import { openRecordingAudioReader } from './recordingDeviceAudioSource.ts';
import { RecordingMixPcm } from './recordingMixPcm.ts';
import { RecordingMixContinuity } from './recordingMixContinuity.ts';
import { copyRecordingAudioRange, preStartFrameCount } from './recordingAudioCut.ts';

// The input queue holds 32 typical 10ms blocks. A stopped or disconnected
// device must still finalize if no subsequent capture ever reaches the cut.
const STOP_DRAIN_TIMEOUT_MS = 350;

type Library = Pick<typeof import('mediabunny'), 'AudioSample' | 'AudioSampleSource'>;

/** Web Audio destinations in Chromium timestamp the beginning of each PCM
 * block on the page clock. A browser using a different epoch keeps the
 * arrival-based mapping. A pre-Start crop additionally requires a reading
 * from the actual mix context on the page clock. */
export function firstMixedAudioTimeMs(captured: number, arrived: number, started: number, duration: number): number {
  if (!Number.isFinite(captured) || captured < started - duration || captured > arrived) return arrived;
  return Math.max(started, captured);
}

export function createRecordingMixedAudioSource(track: MediaStreamTrack, config: AudioEncodingConfig, library: Library) {
  const source = new library.AudioSampleSource(config);
  const startedAt = performance.now();
  const opened = openRecordingAudioReader(track);
  if (!opened) return null;
  const reader = opened;
  let pausedAtMs: number | null = null;
  let pausedMs = 0;
  let stopped = false;
  let offsetMs: number | null = null;
  let verifiedStartClock = false;
  let reading: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let reject!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, fail) => { reject = fail; });
  const context = recordingMixContext(track);
  const canMeasure = typeof context?.getOutputTimestamp === 'function';
  const clock = new RecordingMixClock(context);
  const converter = new RecordingMixPcm();
  type Input = { block: AudioData; stamp: number; arrived: number; capture: ReturnType<RecordingMixClock['capture']> };
  const continuity = new RecordingMixContinuity<Input>();
  type BlockTiming = { rawMs: number; arrivedMs: number; frames: number; sampleRate: number };
  const firstBlockTimings: BlockTiming[] = [];
  const finalBlockTimings: BlockTiming[] = [];
  let finalTimingIndex = 0;
  const stats = {
    inputFrames: 0,
    outputFrames: 0,
    inputDurationMs: 0,
    correctedInputFrames: 0,
    correctedBlocks: 0,
    gaps: 0,
    forwardGapMs: 0,
    insertedGapMs: 0,
    gapEvents: [] as { sourceMs: number; stepMs: number; insertedMs: number; previousOutputMs: number | null }[],
    startedAtMs: startedAt,
    stoppedAtMs: null as number | null,
    firstSourceMs: null as number | null,
    firstBlockFrames: 0,
    framesBeforeStart: 0,
    framesDrainedAtStop: 0,
    firstKeptSourceMs: null as number | null,
    firstOutputMs: null as number | null,
    startAnchor: null as 'mix-context' | 'source-timestamp' | 'arrival' | null,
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
  let calibrated = false;
  let newSegment = false;
  let inputChannels = 0, inputRate = 0;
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

  function noteNativeBlock(block: AudioData, arrived: number) {
    const frames = block.numberOfFrames;
    const duration = frames * 1000 / block.sampleRate;
    // Bounded timing evidence for the real destination's callback cadence.
    // No PCM or other identifying media is retained.
    const timing = { rawMs: block.timestamp / 1000, arrivedMs: arrived, frames, sampleRate: block.sampleRate };
    if (firstBlockTimings.length < 32) firstBlockTimings.push(timing);
    finalBlockTimings[finalTimingIndex] = timing;
    finalTimingIndex = (finalTimingIndex + 1) % 8;
    if (stats.firstSourceMs === null) {
      stats.firstSourceMs = timing.rawMs;
      stats.firstBlockFrames = frames;
      stats.firstBlockArrivedMs = arrived;
    }
    stats.lastSourceMs = timing.rawMs;
    stats.lastSourceEndMs = timing.rawMs + duration;
    stats.lastBlockFrames = frames;
    stats.lastBlockArrivedMs = arrived;
  }

  async function writeBlock({ block, stamp, arrived, capture }: Input, sample: AudioSample, gapMs: number, firstSourceMs: number | null, receiptStepMs: number | null) {
    const frames = block.numberOfFrames;
    const duration = frames * 1000 / block.sampleRate;
    if (gapMs) {
      await finishInterval();
      stats.gaps++;
      stats.forwardGapMs += Math.max(0, gapMs);
      const previousOutputMs = stats.outputEndMs;
      let insertedMs = 0;
      if (calibrated && previousOutputMs !== null && gapMs > 0) {
        insertedMs = gapMs;
        // Missing PCM may advance the timeline only as far as the source
        // clock permits. A timestamp jump that later reverses must not buy
        // the same silence again. Never rewind or discard accepted sound.
        const nativeMs = block.timestamp / 1000;
        if (stats.startAnchor === 'mix-context') {
          if (nativeMs > arrived) insertedMs = Math.min(gapMs, Math.max(0, receiptStepMs ?? 0));
          // At Stop the observed suffix may be shorter than a render cadence.
          // The available source stamp still bounds a positive terminal step.
          else insertedMs = Math.min(gapMs, Math.max(0, (firstSourceMs ?? stamp) - previousOutputMs));
        }
        stats.outputEndMs = previousOutputMs + insertedMs;
      }
      // The independent PCM-to-page rate remains valid across a callback
      // clock reversal when every sample still arrived. Clear its history
      // when the source actually lost time, including before calibration.
      if (insertedMs > 0 || (!calibrated && gapMs > 0)) clock.reset();
      stats.insertedGapMs += insertedMs;
      if (stats.gapEvents.length < 64) stats.gapEvents.push({ sourceMs: stamp, stepMs: gapMs, insertedMs, previousOutputMs });
    }
    channels = block.numberOfChannels;
    sampleRate = block.sampleRate;
    stats.inputFrames += frames;
    stats.inputDurationMs += duration;
    const rate = clock.observe(frames, sampleRate, arrived, capture);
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

  async function writeNext() {
    const { value, gapMs, firstSourceMs, receiptStepMs } = continuity.shift();
    let sample: AudioSample | undefined;
    try {
      sample = new library.AudioSample(value.block);
      await writeBlock(value, sample, gapMs, firstSourceMs, receiptStepMs);
    } finally {
      if (sample) sample.close();
      else value.block.close();
    }
  }

  async function drain() {
    while (continuity.length) await writeNext();
    await finishInterval();
  }

  async function cancelInput() {
    stopped = true;
    try { await reader.cancel(); } catch { /* reader already ended */ }
  }

  async function read(mapFirst: (seconds: number) => number, ready: Promise<void>) {
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        let block = value;
        let transferred = false;
        try {
          if (stopped) continue;
          let rawMs = block.timestamp / 1000;
          const arrived = performance.now();
          if (pausedAtMs !== null) continue;
          const cut = stats.stoppedAtMs;
          if (cut !== null) {
            // A delivery callback can run after Stop even though the mix
            // produced its samples before the shared picture/sound cut.
            // Read only actual samples on the verified clock until that cut.
            // A device clock can reset while the context is live. An old
            // epoch or a reversed timestamp cannot prove this audio is in-take.
            if (!Number.isFinite(rawMs) || rawMs < (stats.lastSourceMs ?? rawMs)
              || rawMs > arrived || arrived - rawMs > STOP_DRAIN_TIMEOUT_MS) {
              await cancelInput();
              break;
            }
            const keptFrames = preStartFrameCount(block, cut);
            if (keptFrames < block.numberOfFrames) {
              await cancelInput();
              if (!keptFrames) break;
              const kept = copyRecordingAudioRange(block, 0, keptFrames);
              block.close();
              block = kept;
            }
            stats.framesDrainedAtStop += keptFrames;
          }
          noteNativeBlock(block, arrived);
          const capture = clock.capture(arrived);
          if (offsetMs === null) {
            const duration = block.numberOfFrames * 1000 / block.sampleRate;
            if (capture !== false) verifiedStartClock = capture !== null;
            const pageTimestamp = Number.isFinite(rawMs) && rawMs > 0 && rawMs >= startedAt - duration && rawMs <= arrived;
            const trusted = pageTimestamp && verifiedStartClock && pausedMs === 0;
            stats.startAnchor = trusted ? 'mix-context' : pageTimestamp ? 'source-timestamp' : 'arrival';
            if (trusted) {
              const omitted = preStartFrameCount(block, startedAt);
              stats.framesBeforeStart += omitted;
              if (omitted === block.numberOfFrames) continue;
              if (omitted > 0) {
                rawMs += omitted * 1000 / block.sampleRate;
                const kept = copyRecordingAudioRange(block, omitted);
                block.close();
                block = kept;
              }
            }
            const first = trusted ? rawMs : firstMixedAudioTimeMs(rawMs, arrived, startedAt, duration);
            offsetMs = Math.max(0, mapFirst(first / 1000) * 1000 - pausedMs) - rawMs;
            stats.firstKeptSourceMs = rawMs;
            stats.firstOutputMs = rawMs + offsetMs;
          }
          const stamp = Math.max(0, rawMs + offsetMs);
          const formatChanged = inputRate !== 0 && (inputRate !== block.sampleRate || inputChannels !== block.numberOfChannels);
          const separate = newSegment || formatChanged;
          newSegment = false;
          inputRate = block.sampleRate;
          inputChannels = block.numberOfChannels;
          // Reserve this complete block at intake, even if Stop is requested
          // while the output starts or the encoder is working on its samples.
          await ready;
          if (separate) {
            await drain();
            clock.reset();
            continuity.reset();
          }
          continuity.push({ block, stamp, arrived, capture }, stamp, block.numberOfFrames * 1000 / block.sampleRate, arrived);
          transferred = true;
          if (!canMeasure || continuity.ready) await writeNext();
        } finally {
          if (!transferred) block.close();
        }
      }
      await drain();
    } finally {
      while (continuity.length) continuity.shift().value.block.close();
      reader.releaseLock();
    }
  }

  return {
    source, errorPromise, startedAt,
    stats: () => ({ ...stats, clockMeasurements: clock.measurements, firstBlockTimings: firstBlockTimings.slice(),
      finalBlockTimings: [...finalBlockTimings.slice(finalTimingIndex), ...finalBlockTimings.slice(0, finalTimingIndex)] }),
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
    stop(cutMs = performance.now()) {
      if (stopping) return stopping;
      stats.stoppedAtMs = cutMs;
      const drainToCut = reading && pausedAtMs === null && stats.startAnchor === 'mix-context'
        && stats.lastSourceEndMs !== null && stats.lastSourceEndMs < cutMs
        && cutMs - stats.lastSourceEndMs <= STOP_DRAIN_TIMEOUT_MS;
      return stopping = (async () => {
        if (drainToCut) {
          const deadline = setTimeout(() => { void cancelInput(); }, STOP_DRAIN_TIMEOUT_MS);
          try { await reading; } finally { clearTimeout(deadline); }
        } else {
          await cancelInput();
          if (reading) await reading; else reader.releaseLock();
        }
      })();
    },
  };
}
