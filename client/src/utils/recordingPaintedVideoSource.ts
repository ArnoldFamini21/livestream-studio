import type { VideoEncodingConfig, VideoSample } from 'mediabunny';

type Paint = (paintedAtMs: number) => void;
type Canvas = HTMLCanvasElement | OffscreenCanvas;
type PaintTrack = { canvas: Canvas; stableBetweenPaints: boolean; listeners: Set<Paint>; lastPaintMs: number | null };
const tracks = new WeakMap<MediaStreamTrack, PaintTrack>();

/** Notify synchronously after a completed draw. Only fixed canvases whose
 * producer notifies every mutation can defer a snapshot between notifications. */
export function registerRecordingPaintTrack(
  track: MediaStreamTrack, canvas: Canvas, { stableBetweenPaints = false } = {},
): (paintedAtMs?: number) => void {
  const registered: PaintTrack = { canvas, stableBetweenPaints, listeners: new Set(), lastPaintMs: null };
  tracks.set(track, registered);
  return (paintedAtMs = performance.now()) => {
    registered.lastPaintMs = paintedAtMs;
    for (const listener of registered.listeners) listener(paintedAtMs);
  };
}

export function recordingPaintTrack(track: MediaStreamTrack) {
  return tracks.get(track);
}

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_START_IMAGE_AGE_MS = 100;

type PaintFrame = { atMs: number; timestamp: number; bytes: number; sample?: VideoSample; cutMs?: number };

/** Keep one encoder add in flight. While it is busy only the latest picture
 * stays eligible, plus a frozen boundary if the user paused and resumed. */
export function createRecordingPaintedVideoSource(
  track: PaintTrack,
  config: VideoEncodingConfig,
  library: Pick<typeof import('mediabunny'), 'VideoSample' | 'VideoSampleSource'>,
) {
  const source = new library.VideoSampleSource({ ...config, latencyMode: 'realtime' });
  let rejectCapture!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, reject) => { rejectCapture = reject; });
  let ready: Promise<void>;
  let inFlight: Promise<void> | null = null;
  let latest: PaintFrame | undefined;
  let pauseBoundary: PaintFrame | undefined;
  let buffered = 0;
  let bufferedBytes = 0;
  let failed = false;
  let encoderFailed = false;
  let overloaded = false;
  let stopped = false;
  let pausedAtMs: number | null = null;
  let firstPaintMs: number | null = null;
  let firstTimestamp = 0;
  let pausedMs = 0;
  let lastPaintMs = -Infinity;
  let mapFirstTimestamp: (seconds: number) => number;
  const stats = {
    receivedPaints: 0, submittedFrames: 0, supersededFrames: 0, sameTimestampFrames: 0,
    snapshotsTaken: 0, supersededBeforeSnapshot: 0, overloadEpisodes: 0, peakBufferedFrames: 0, peakBufferedBytes: 0,
    longestEncoderAddMs: 0, longestDisplayMs: 0, startPaintAgeMs: null as number | null, includedStartImage: false,
  };

  function fail(reason: unknown) {
    if (failed) return;
    failed = true;
    rejectCapture(reason);
  }

  function freeze(frame: PaintFrame) {
    if (frame.sample) return frame.sample;
    frame.sample = new library.VideoSample(track.canvas, { timestamp: frame.timestamp });
    stats.snapshotsTaken++;
    stats.peakBufferedFrames = Math.max(stats.peakBufferedFrames, ++buffered);
    bufferedBytes += frame.bytes;
    stats.peakBufferedBytes = Math.max(stats.peakBufferedBytes, bufferedBytes);
    return frame.sample;
  }

  function release(frame: PaintFrame) {
    if (!frame.sample) return;
    frame.sample.close();
    frame.sample = undefined;
    buffered--;
    bufferedBytes -= frame.bytes;
  }

  function supersede(frame: PaintFrame, sameTimestamp = false) {
    if (!frame.sample) stats.supersededBeforeSnapshot++;
    if (sameTimestamp) stats.sameTimestampFrames++;
    else stats.supersededFrames++;
    release(frame);
  }

  function submit(frame: PaintFrame, cutMs: number) {
    const sample = freeze(frame);
    const displayMs = Math.max(0, cutMs - frame.atMs);
    sample.setDuration(displayMs / 1000);
    stats.longestDisplayMs = Math.max(stats.longestDisplayMs, displayMs);
    stats.submittedFrames++;
    inFlight = ready.then(async () => {
      const before = performance.now();
      await source.add(sample);
      stats.longestEncoderAddMs = Math.max(stats.longestEncoderAddMs, performance.now() - before);
    }).catch(reason => { encoderFailed = true; fail(reason); }).finally(() => {
      release(frame);
      inFlight = null;
      overloaded = false;
      pump();
    });
  }

  function pump() {
    if (inFlight) return;
    try {
      if (!encoderFailed) {
        if (pauseBoundary) {
          const frame = pauseBoundary;
          pauseBoundary = undefined;
          submit(frame, frame.cutMs!);
        } else if (latest) {
          // Once the encoder is ready, preserve the current completed pixels.
          // Their display duration ends at the next real draw, pause, or Stop.
          freeze(latest);
          if (latest.cutMs !== undefined) {
            const frame = latest;
            latest = undefined;
            submit(frame, frame.cutMs!);
          }
        }
        return;
      }
    } catch (reason) { fail(reason); }
    if (pauseBoundary) release(pauseBoundary);
    if (latest) release(latest);
    pauseBoundary = latest = undefined;
  }

  function paint(atMs: number, starting = false) {
    if (stopped || failed || pausedAtMs !== null) return;
    if (!starting) stats.receivedPaints++;
    try {
      if (!Number.isFinite(atMs) || atMs < lastPaintMs) throw new Error('The recording canvas clock moved backwards.');
      lastPaintMs = atMs;
      if (latest) {
        const previous = latest;
        latest = undefined;
        if (previous.cutMs !== undefined) {
          // Its pixels were frozen at pause. A series of quick pause/resume
          // cycles under backpressure keeps only the newest waiting boundary.
          if (pauseBoundary) supersede(pauseBoundary);
          pauseBoundary = previous;
        } else if (Math.round((atMs - previous.atMs) * 1000) === 0) {
          supersede(previous, true);
        } else if (inFlight) {
          if (!overloaded) stats.overloadEpisodes++;
          overloaded = true;
          supersede(previous);
        } else {
          submit(previous, atMs);
        }
      }
      const bytes = track.canvas.width * track.canvas.height * 4;
      if (bytes > MAX_FRAME_BYTES) throw new Error('The recording canvas exceeds the frame memory budget.');
      if (firstPaintMs === null) {
        firstPaintMs = atMs;
        firstTimestamp = Math.max(0, mapFirstTimestamp(atMs / 1000) - pausedMs / 1000);
        pausedMs = 0;
      }
      latest = { atMs, bytes, timestamp: firstTimestamp + (atMs - firstPaintMs - pausedMs) / 1000 };
      // A program canvas can resize independently of a completed paint. Its
      // last completed picture must survive even if that resize precedes Stop.
      if (!track.stableBetweenPaints || !inFlight) freeze(latest);
    } catch (reason) { fail(reason); }
  }

  function pause(atMs = performance.now()) {
    if (pausedAtMs !== null || stopped) return;
    pausedAtMs = atMs;
    if (!latest) return;
    try {
      // Freeze on the user's cut, before a paused camera can paint black or
      // the program continues drawing. A later drain must never read those pixels.
      freeze(latest);
      latest.cutMs = pausedAtMs;
      pump();
    } catch (reason) { fail(reason); }
  }

  return {
    source,
    errorPromise,
    stats: () => ({ ...stats }),
    start(mapFirst: (seconds: number) => number, outputReady: Promise<void>, startAtMs = performance.now()) {
      mapFirstTimestamp = mapFirst;
      ready = outputReady;
      void ready.catch(reason => { encoderFailed = true; fail(reason); });
      track.listeners.add(paint);
      if (track.lastPaintMs === null) return;
      stats.startPaintAgeMs = startAtMs - track.lastPaintMs;
      if (stats.startPaintAgeMs >= 0 && stats.startPaintAgeMs <= MAX_START_IMAGE_AGE_MS) {
        paint(startAtMs, true);
        stats.includedStartImage = !failed;
      }
    },
    pause,
    resume(atMs = performance.now()) {
      if (pausedAtMs === null || stopped) return;
      pausedMs += atMs - pausedAtMs;
      pausedAtMs = null;
    },
    async stop() {
      pause();
      stopped = true;
      track.listeners.delete(paint);
      // Completion can submit the frozen pause boundary and final paint.
      while (inFlight) await inFlight;
    },
    verifyEncoded(count: number) {
      if (!failed && stats.submittedFrames !== count) {
        throw new Error(`The video encoder returned ${count} of ${stats.submittedFrames} painted recording frames.`);
      }
    },
  };
}
