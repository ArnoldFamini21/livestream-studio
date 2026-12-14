import type { VideoEncodingConfig, VideoSample } from 'mediabunny';

type Paint = (paintedAtMs: number) => void;
type Canvas = HTMLCanvasElement | OffscreenCanvas;
type PaintOptions = {
  stableBetweenPaints?: boolean;
  /** A camera can retain a private copy in its native format. Each caller owns and closes the returned clone. */
  copyFrame?: () => VideoFrame;
};
type PaintTrack = { canvas: Canvas; copyFrame?: PaintOptions['copyFrame']; stableBetweenPaints: boolean; listeners: Set<Paint>; lastPaintMs: number | null };
const tracks = new WeakMap<MediaStreamTrack, PaintTrack>();

/** Notify synchronously after a completed draw. Only fixed canvases whose
 * producer notifies every mutation can defer a snapshot between notifications. */
export function registerRecordingPaintTrack(
  track: MediaStreamTrack, canvas: Canvas, { stableBetweenPaints = false, copyFrame }: PaintOptions = {},
): (paintedAtMs?: number) => void {
  const registered: PaintTrack = { canvas, stableBetweenPaints, copyFrame, listeners: new Set(), lastPaintMs: null };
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
// Keep brief encoder stalls from discarding an entire interval of real paints.
// Two extra 1080p RGBA pictures fit this limit. Larger canvases keep fewer.
const MAX_INTERMEDIATE_BYTES = 16 * 1024 * 1024;
const INTERMEDIATE_SPACING_SECONDS = 0.35;
const MAX_INTERMEDIATE_AGE_SECONDS = 3 * INTERMEDIATE_SPACING_SECONDS;
const MAX_INTERMEDIATES = 2;
const MAX_START_IMAGE_AGE_MS = 100;

/** Storage setup and encoder probing can leave the last preview paint many
 * frames behind. Arm the ISO on a real camera draw before starting its two
 * clocks. Do not wait for program graphics or hold up an absent camera forever.
 * Timeout preserves the real gap and the normal recorder failure handling. */
export function waitForCameraPaint(
  recorder: { stream: MediaStream; usesPaintedVideoFrames?: boolean },
  timeoutMs = 800,
): Promise<void> | undefined {
  if (!recorder.usesPaintedVideoFrames) return;
  const video = recorder.stream.getVideoTracks()[0];
  const track = video && tracks.get(video);
  if (!track?.stableBetweenPaints || video.readyState !== 'live' || !video.enabled || video.muted) return;
  if (track.lastPaintMs !== null && performance.now() - track.lastPaintMs <= MAX_START_IMAGE_AGE_MS) return;

  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      track.listeners.delete(done);
      video.removeEventListener('ended', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    video.addEventListener('ended', done, { once: true });
    track.listeners.add(done);
  });
}

type PaintFrame = { atMs: number; timestamp: number; bytes: number; sample?: VideoSample; cutMs?: number };

/** Keep one encoder add in flight. Retain the current picture and cut, plus
 * a bounded sample of recent real paints when the encoder stalls. */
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
  const intermediates: PaintFrame[] = [];
  let lastSubmittedTimestamp = -Infinity;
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
    const owned = track.copyFrame?.();
    try {
      const options = { timestamp: frame.timestamp };
      frame.sample = owned ? new library.VideoSample(owned, options) : new library.VideoSample(track.canvas, options);
    } catch (error) {
      owned?.close();
      throw error;
    }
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

  function sampleIntermediate(frame: PaintFrame) {
    const mostRecent = Math.max(lastSubmittedTimestamp, intermediates.at(-1)?.timestamp ?? -Infinity,
      pauseBoundary?.timestamp ?? -Infinity);
    return frame.bytes <= MAX_INTERMEDIATE_BYTES &&
      frame.timestamp - mostRecent >= INTERMEDIATE_SPACING_SECONDS;
  }

  function keepIntermediate(frame: PaintFrame, cutMs: number) {
    if (!frame.sample || !sampleIntermediate(frame)) return false;
    // A new size may leave less space available to the earlier snapshots.
    let bytes = frame.bytes + intermediates.reduce((sum, value) => sum + value.bytes, 0);
    while (intermediates.length >= MAX_INTERMEDIATES || bytes > MAX_INTERMEDIATE_BYTES) {
      const older = intermediates.shift()!;
      bytes -= older.bytes;
      supersede(older);
    }
    frame.cutMs = cutMs;
    intermediates.push(frame);
    return true;
  }

  function submit(frame: PaintFrame, cutMs: number) {
    lastSubmittedTimestamp = frame.timestamp;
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
        const intermediate = intermediates[0];
        if (intermediate && (!pauseBoundary || intermediate.timestamp < pauseBoundary.timestamp)) {
          intermediates.shift();
          submit(intermediate, intermediate.cutMs!);
        } else if (pauseBoundary) {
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
    for (const frame of intermediates.splice(0)) release(frame);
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
          if (!keepIntermediate(previous, atMs)) supersede(previous);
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
      // Discard obsolete queued pictures during continued congestion. This is
      // the time of a new real paint, not wall time elapsed during a pause.
      while (intermediates.length && latest.timestamp - intermediates[0].timestamp > MAX_INTERMEDIATE_AGE_SECONDS) {
        supersede(intermediates.shift()!);
      }
      // A camera relay can close its current VideoFrame before dispatching
      // ended. Retain a reference now so we still have the last real image
      // if the encoder is busy. Only a fixed canvas can defer its snapshot.
      if (track.copyFrame || !track.stableBetweenPaints || !inFlight || sampleIntermediate(latest)) freeze(latest);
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
