import { openCameraFrameRelay } from './cameraFrameRelay.ts';
import { registerRecordingPaintTrack } from './recordingPaintedVideoSource.ts';

export interface CameraCapture {
  output: MediaStreamTrack;
  ready: Promise<void>;
  stop(): void;
}

interface FrameProcessor {
  new(options: { track: MediaStreamTrack; maxBufferSize: number }): { readable: ReadableStream<VideoFrame> };
}

/** A reader with a one-frame queue keeps only the newest camera image when
 * Chrome is busy. Drawing the frame directly avoids a second video playback
 * queue and releases the camera buffer before asking for the next one. */
export function captureCameraFrames(
  camera: MediaStreamTrack, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D,
  path: 'native' | 'recorder' | 'shared', frameAction: () => 'capture' | 'black' | 'skip', onEnded: () => void,
): (CameraCapture & { setEnabled(): void }) | null {
  const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: FrameProcessor }).MediaStreamTrackProcessor;
  if (!Processor) return null;
  let track: MediaStreamTrack | undefined;
  try { [track] = canvas.captureStream(0).getVideoTracks(); }
  catch { return null; }
  const output = track as CanvasCaptureMediaStreamTrack | undefined;
  if (!output || typeof output.requestFrame !== 'function') { output?.stop(); return null; }
  let reader: ReadableStreamDefaultReader<VideoFrame>;
  try {
    reader = new Processor({ track: camera, maxBufferSize: 1 }).readable.getReader();
  } catch {
    output.stop();
    return null;
  }
  const notifyPaint = path !== 'native' ? registerRecordingPaintTrack(output, canvas, { stableBetweenPaints: true }) : null;
  let requestedInitialFrame = false;
  let canvasIsBlack = false;
  const finishPaint = (black: boolean) => {
    canvasIsBlack = black;
    notifyPaint?.();
    // The direct encoder reads the canvas. Prime its private track once so
    // the encoder probe can read the dimensions. Native capture uses every frame.
    if (path !== 'recorder' || !requestedInitialFrame) {
      output.requestFrame();
      requestedInitialFrame = true;
    }
  };
  let stopped = false;
  let drewFrame = false;
  let lastTimestamp = -Infinity;
  let gotFrame!: () => void;
  let noFrame!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    gotFrame = resolve;
    noFrame = () => reject(new Error('Camera did not deliver a frame'));
  });
  let privacyEpoch = 0;
  const paintBlack = () => {
    const action = frameAction();
    if (stopped || action === 'skip' || (action === 'black' && canvasIsBlack)) return;
    context.fillStyle = 'black';
    context.fillRect(0, 0, canvas.width, canvas.height);
    finishPaint(true);
  };
  const setEnabled = () => {
    privacyEpoch++;
    if (!camera.enabled || camera.muted || camera.readyState !== 'live') paintBlack();
  };
  camera.addEventListener('mute', setEnabled);
  camera.addEventListener('unmute', setEnabled);
  const sourceEnded = () => {
    if (path === 'shared') {
      output.enabled = false;
      paintBlack();
    }
    void reader.cancel().catch(() => {});
  };
  camera.addEventListener('ended', sourceEnded);
  void (async () => {
    try {
      while (!stopped) {
        const beforeRead = privacyEpoch;
        const { done, value: frame } = await reader.read();
        if (done) break;
        try {
          if (stopped || frame.timestamp <= lastTimestamp) continue;
          lastTimestamp = frame.timestamp;
          const action = frameAction();
          if (action === 'skip') continue;
          if (action === 'black' || !camera.enabled || camera.muted || camera.readyState !== 'live') paintBlack();
          else if (beforeRead !== privacyEpoch) continue;
          else {
            const { width, height } = canvas;
            const { displayWidth, displayHeight } = frame;
            // Camera dimensions can rotate in place while an ISO take keeps
            // its original encoded dimensions. Preserve the oriented picture.
            if (displayWidth && displayHeight && displayWidth * height !== displayHeight * width) {
              const scale = Math.min(width / displayWidth, height / displayHeight);
              const w = displayWidth * scale, h = displayHeight * scale;
              context.fillStyle = 'black';
              context.fillRect(0, 0, width, height);
              context.drawImage(frame, (width - w) / 2, (height - h) / 2, w, h);
            } else context.drawImage(frame, 0, 0, width, height);
            finishPaint(false);
          }
          if (!drewFrame) { drewFrame = true; gotFrame(); }
        } finally { frame.close(); }
      }
    } catch {
      // The native recorder closes a partial take if its input fails mid-take.
    } finally {
      if (!drewFrame) noFrame();
      if (!stopped && (drewFrame || path === 'shared')) onEnded();
      if (!stopped) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  })();
  return {
    ready, output, setEnabled,
    stop() {
      if (stopped) return;
      stopped = true;
      camera.removeEventListener('mute', setEnabled);
      camera.removeEventListener('unmute', setEnabled);
      camera.removeEventListener('ended', sourceEnded);
      void reader.cancel().catch(() => {});
      output.stop();
    },
  };
}

const sharedCameras = new WeakMap<MediaStreamTrack, { device: MediaStreamTrack; ready: Promise<void> }>();
export const sharedCameraCapture = (track: MediaStreamTrack) => sharedCameras.get(track);
export const sourceCameraDevice = (track: MediaStreamTrack) => sharedCameraCapture(track)?.device ?? track;

/** Preview, WebRTC and the ISO recorder share one draw per actual device
 * frame. The physical reader never waits for a network or encoder consumer. */
export function openDeviceCameraBridge(device: MediaStreamTrack, onFailure: () => void) {
  if (typeof document === 'undefined') return null;
  const { width, height } = device.getSettings();
  if (!width || !height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  if (!context) return null;
  const ended = () => {
    if (!capture) return;
    capture.stop();
    capture.output.dispatchEvent(new Event('ended'));
    if (device.readyState === 'live') onFailure();
  };
  const capture = openCameraFrameRelay(device, canvas, context, ended)
    ?? captureCameraFrames(device, canvas, context, 'shared', () => 'capture', ended);
  if (!capture) return null;
  // Recording may begin much later; a camera that ends before its first
  // picture is still handled immediately by the failure callback above.
  void capture.ready.catch(() => {});
  sharedCameras.set(capture.output, { device, ready: capture.ready });
  const setEnabled = () => {
    capture.output.enabled = device.enabled;
    capture.setEnabled();
  };
  capture.output.enabled = device.enabled;
  if (!device.enabled || device.muted) capture.setEnabled();
  return { device, output: capture.output, setEnabled, stop: capture.stop };
}
