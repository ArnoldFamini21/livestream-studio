import type { VideoEncodingConfig, VideoSample } from 'mediabunny';

type Paint = (paintedAtMs: number) => void;
type Canvas = HTMLCanvasElement | OffscreenCanvas;
type PaintTrack = { canvas: Canvas; listeners: Set<Paint>; lastPaintMs: number | null };
const tracks = new WeakMap<MediaStreamTrack, PaintTrack>();

/** Notify synchronously once all pixels for this output track have been drawn. */
export function registerRecordingPaintTrack(track: MediaStreamTrack, canvas: Canvas): (paintedAtMs?: number) => void {
  const registered: PaintTrack = { canvas, listeners: new Set(), lastPaintMs: null };
  tracks.set(track, registered);
  return (paintedAtMs = performance.now()) => {
    registered.lastPaintMs = paintedAtMs;
    for (const listener of registered.listeners) listener(paintedAtMs);
  };
}

export function recordingPaintTrack(track: MediaStreamTrack) {
  return tracks.get(track);
}

const MAX_FRAMES = 16;
const MAX_PIXEL_BYTES = 64 * 1024 * 1024;
const MAX_START_IMAGE_AGE_MS = 100;

type Snapshot = { sample: VideoSample; atMs: number; bytes: number; cutMs?: number };

/** Snapshot each completed paint in its producer's turn. After a queue fills,
 * at most one additional canvas-sized snapshot follows the newest image. */
export function createRecordingPaintedVideoSource(
  track: PaintTrack,
  config: VideoEncodingConfig,
  library: Pick<typeof import('mediabunny'), 'VideoSample' | 'VideoSampleSource'>,
) {
  const source = new library.VideoSampleSource({ ...config, latencyMode: 'realtime' });
  let rejectCapture!: (reason: unknown) => void;
  const errorPromise = new Promise<never>((_, reject) => { rejectCapture = reject; });
  let queue = Promise.resolve();
  let held: Snapshot | undefined;
  let latest: Snapshot | undefined;
  let pending = 0;
  let pendingBytes = 0;
  let failed = false;
  let encoderFailed = false;
  let stopped = false;
  let pausedAtMs: number | null = null;
  let firstPaintMs: number | null = null;
  let firstTimestamp = 0;
  let pausedMs = 0;
  let lastPaintMs = -Infinity;
  let mapFirstTimestamp: (seconds: number) => number;
  const stats = {
    receivedPaints: 0, submittedFrames: 0, supersededFrames: 0, sameTimestampFrames: 0,
    overloadEpisodes: 0, peakBufferedFrames: 0, peakBufferedBytes: 0,
    longestEncoderAddMs: 0, longestDisplayMs: 0, startPaintAgeMs: null as number | null, includedStartImage: false,
  };

  function fail(reason: unknown) {
    if (failed) return;
    failed = true;
    rejectCapture(reason);
  }

  function hasRoom(bytes: number) {
    return pending < MAX_FRAMES && pendingBytes + bytes <= MAX_PIXEL_BYTES;
  }

  function hold(frame: Snapshot) {
    held = frame;
    pending++;
    pendingBytes += frame.bytes;
  }

  function promoteLatest(force = false) {
    if (!latest || (!force && !hasRoom(latest.bytes))) return;
    const frame = latest;
    latest = undefined;
    hold(frame);
    if (frame.cutMs !== undefined) seal(frame.cutMs);
  }

  function seal(cutMs: number, successor = false) {
    if (!held) return;
    const { sample, atMs, bytes } = held;
    held = undefined;
    const displayMs = Math.max(0, cutMs - atMs);
    if (successor && Math.round(displayMs * 1000) === 0) {
      stats.sameTimestampFrames++;
      sample.close();
      pending--;
      pendingBytes -= bytes;
      return;
    }
    stats.submittedFrames++;
    stats.longestDisplayMs = Math.max(stats.longestDisplayMs, displayMs);
    sample.setDuration(displayMs / 1000);
    queue = queue.then(async () => {
      if (encoderFailed) return;
      const before = performance.now();
      await source.add(sample);
      stats.longestEncoderAddMs = Math.max(stats.longestEncoderAddMs, performance.now() - before);
    }).catch(reason => { encoderFailed = true; fail(reason); }).finally(() => {
      sample.close();
      pending--;
      pendingBytes -= bytes;
      promoteLatest();
    });
  }

  function paint(atMs: number, starting = false) {
    if (stopped || failed || pausedAtMs !== null) return;
    if (!starting) stats.receivedPaints++;
    try {
      if (!Number.isFinite(atMs) || atMs < lastPaintMs) throw new Error('The recording canvas clock moved backwards.');
      lastPaintMs = atMs;
      seal(atMs, true);
      const replacing = Boolean(latest);
      if (latest) {
        // The queue remained full between these real paints. Release the
        // unsubmitted pixels first so the extra slot never grows.
        latest.sample.close();
        stats.supersededFrames++;
        latest = undefined;
      }
      const bytes = track.canvas.width * track.canvas.height * 4;
      if (bytes > MAX_PIXEL_BYTES) throw new Error('The recording canvas exceeds the frame memory budget.');
      if (firstPaintMs === null) {
        firstPaintMs = atMs;
        firstTimestamp = Math.max(0, mapFirstTimestamp(atMs / 1000) - pausedMs / 1000);
        pausedMs = 0;
      }
      const timestamp = firstTimestamp + (atMs - firstPaintMs - pausedMs) / 1000;
      const frame = { sample: new library.VideoSample(track.canvas, { timestamp }), bytes, atMs };
      if (hasRoom(bytes)) {
        hold(frame);
      } else {
        if (!replacing) stats.overloadEpisodes++;
        latest = frame;
      }
      stats.peakBufferedFrames = Math.max(stats.peakBufferedFrames, pending + (latest ? 1 : 0));
      stats.peakBufferedBytes = Math.max(stats.peakBufferedBytes, pendingBytes + (latest?.bytes ?? 0));
    } catch (reason) { fail(reason); }
  }

  function pause() {
    if (pausedAtMs !== null || stopped) return;
    pausedAtMs = performance.now();
    seal(pausedAtMs);
    if (latest) latest.cutMs = pausedAtMs;
  }

  return {
    source,
    errorPromise,
    stats: () => ({ ...stats }),
    start(mapFirst: (seconds: number) => number, ready: Promise<void>) {
      mapFirstTimestamp = mapFirst;
      queue = ready.catch(reason => { encoderFailed = true; fail(reason); });
      track.listeners.add(paint);
      const now = performance.now();
      if (track.lastPaintMs === null) return;
      stats.startPaintAgeMs = now - track.lastPaintMs;
      if (stats.startPaintAgeMs >= 0 && stats.startPaintAgeMs <= MAX_START_IMAGE_AGE_MS) {
        // These exact pixels were already on the canvas at Start. The
        // recording begins displaying them at the cut, on the audio clock.
        paint(now, true);
        stats.includedStartImage = !failed;
      }
    },
    pause,
    resume() {
      if (pausedAtMs === null || stopped) return;
      pausedMs += performance.now() - pausedAtMs;
      pausedAtMs = null;
    },
    stop(): Promise<void> {
      pause();
      stopped = true;
      track.listeners.delete(paint);
      // Consume the one reserved slot even if all ordinary slots are busy.
      // Its duration was observed at the Stop (or most recent pause) cut.
      promoteLatest(true);
      return queue;
    },
    verifyEncoded(count: number) {
      if (!failed && stats.submittedFrames !== count) {
        throw new Error(`The video encoder returned ${count} of ${stats.submittedFrames} painted recording frames.`);
      }
    },
  };
}
