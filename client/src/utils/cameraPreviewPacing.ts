import { recordingPaintTrack } from './recordingPaintedVideoSource.ts';
import type { MeshVideoSendCap } from './webrtcBandwidthAdaptation.ts';

export type CameraLoad = 'normal' | 'recording' | 'busy' | 'overloaded';
const loads = new WeakMap<MediaStreamTrack, CameraLoad>();
export function cameraLoad(track?: MediaStreamTrack | null): CameraLoad {
  if (!track?.enabled || track.readyState !== 'live') return 'normal';
  const level = loads.get(track);
  if (level && level !== 'normal') return level;
  const input = recordingPaintTrack(track);
  return input?.stableBetweenPaints && input.listeners.size ? 'recording' : 'normal';
}

// Every peer consumes a separate camera encode. Preserve the local camera,
// screen share and program output settings, and never raise an existing limit.
export function cameraSendCap(base: MeshVideoSendCap, load: CameraLoad, peers: number): MeshVideoSendCap {
  if (load === 'normal' || peers < 2) return base;
  // When this device is also encoding an ISO, cap only the duplicate
  // network encodes at the size of a tile in a 1080p grid. The camera and
  // recorded frames stay at their selected size and cadence.
  const severe = load === 'overloaded';
  return {
    maxLongEdge: Math.min(base.maxLongEdge, severe ? 640 : 960),
    maxBitrate: Math.min(base.maxBitrate, severe ? 750_000 : 1_200_000),
    maxFramerate: Math.min(base.maxFramerate, 15),
  };
}

/** Any active recording already owns the current image when this runs.
 * Under sustained delivery loss, spend less time displaying and sending
 * previews. Measure incoming frames, never the intentionally paced preview.
 * A quiet interval restores one level at a time to avoid oscillation. */
export function createCameraPreviewPacer(track: MediaStreamTrack, nominal?: number) {
  const expected = Number.isFinite(nominal) && nominal! > 0 ? Math.min(30, nominal!) : 30;
  const period = 1000 / expected;
  let level: CameraLoad = 'normal';
  let previous: number | undefined;
  let start = 0;
  let frames = 0;
  let slow = 0;
  let lastPressure = 0;
  let lastPreview = -Infinity;

  function setLevel(next: CameraLoad) {
    if (level === next) return;
    level = next;
    loads.set(track, next);
  }

  function reset() {
    setLevel('normal');
    previous = undefined;
    lastPreview = -Infinity;
    frames = slow = 0;
  }

  function present(now: number) {
    if (previous === undefined) start = previous = now;
    const gap = now - previous;
    previous = now;
    if (gap >= period * 2.5) slow++;
    const elapsed = now - start;
    if (gap >= Math.max(250, period * 6)) {
      setLevel('overloaded');
      lastPressure = now;
    } else if (elapsed >= 2000) {
      const ratio = frames * period / elapsed;
      if (ratio < .65 || slow >= 4) {
        setLevel('overloaded');
        lastPressure = now;
      } else if (ratio < .88 || slow >= 2) {
        if (level === 'normal') setLevel('busy');
        lastPressure = now;
      } else if (level !== 'normal' && now - lastPressure >= 30_000 && ratio >= .95 && slow === 0) {
        setLevel(level === 'overloaded' ? 'busy' : 'normal');
        lastPressure = now;
      }
    }
    if (elapsed >= 2000) { start = now; frames = slow = 0; }
    frames++;
    if (level !== 'normal' && now - lastPreview < 60) return false;
    lastPreview = now;
    return true;
  }
  return { present, reset };
}
