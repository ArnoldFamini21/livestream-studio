import { createCameraPreviewPacer } from './cameraPreviewPacing.ts';
import { registerRecordingPaintTrack } from './recordingPaintedVideoSource.ts';
import type { CameraCapture } from './deviceCameraBridge.ts';

type Processor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<VideoFrame>;
};
type Output = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
type Generator = new (options: { kind: 'video' }) => Output;

/** Copy the visible planes, not a reference to a camera-owned pool slot.
 * A single independent image can then be shared by preview, peers and the ISO
 * encoder without converting every incoming YUV frame to RGB and back. */
async function copyPlanes(
  frame: VideoFrame & { rotation?: number; flip?: boolean }, width: number, height: number,
  scratch: { bytes?: ArrayBuffer },
) {
  const { format, visibleRect, displayWidth, displayHeight, timestamp, colorSpace } = frame;
  if (!format || !visibleRect || visibleRect.width !== width || visibleRect.height !== height ||
    displayWidth !== width || displayHeight !== height || frame.rotation || frame.flip ||
    !['I420', 'NV12'].includes(format)) return null;
  // The relay reads one frame at a time. Keep one scratch area instead of
  // transferring a new 1.3 MiB JS allocation on every 720p frame. The
  // VideoFrame constructor copies into native storage before it returns.
  const size = frame.allocationSize();
  if (scratch.bytes?.byteLength !== size) scratch.bytes = new ArrayBuffer(size);
  const bytes = scratch.bytes;
  const layout = await frame.copyTo(bytes);
  return new VideoFrame(bytes, {
    format, timestamp, layout, codedWidth: width, codedHeight: height,
    colorSpace: colorSpace.toJSON(),
  });
}

export function openCameraFrameRelay(
  camera: MediaStreamTrack, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, onEnded: () => void,
): (CameraCapture & { setEnabled(): void }) | null {
  const api = globalThis as typeof globalThis & { MediaStreamTrackProcessor?: Processor; MediaStreamTrackGenerator?: Generator };
  if (!api.MediaStreamTrackProcessor || !api.MediaStreamTrackGenerator ||
    typeof VideoFrame === 'undefined' || typeof VideoFrame.prototype.copyTo !== 'function') return null;

  let generator: Output | undefined;
  let writer: WritableStreamDefaultWriter<VideoFrame>;
  let reader: ReadableStreamDefaultReader<VideoFrame>;
  try {
    generator = new api.MediaStreamTrackGenerator({ kind: 'video' });
    writer = generator.writable.getWriter();
    reader = new api.MediaStreamTrackProcessor({ track: camera, maxBufferSize: 1 }).readable.getReader();
  } catch {
    generator?.stop();
    return null;
  }

  const output = generator;
  const pacer = createCameraPreviewPacer(output, camera.getSettings().frameRate);
  let current: VideoFrame | undefined;
  let stopped = false;
  let writing = false;
  let publishLatest = false;
  let black = false;
  let privacyEpoch = 0;
  let lastTimestamp = -Infinity;
  let planeCopy = true;
  const scratch: { bytes?: ArrayBuffer } = {};
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const notify = registerRecordingPaintTrack(output, canvas, {
    stableBetweenPaints: true,
    copyFrame() {
      if (!current) throw new Error('Camera stopped delivering frames.');
      return current.clone();
    },
  });

  // A slow preview must never hold the original camera buffer or queue up
  // old images. If a write is pending, publish only the newest image next.
  function publish() {
    if (!publishLatest || writing || stopped || !current) return;
    publishLatest = false;
    writing = true;
    const sent = current;
    const clone = sent.clone();
    void writer.write(clone).catch(end).finally(() => {
      clone.close();
      writing = false;
      if (current !== sent) publish();
    });
  }

  function commit(frame: VideoFrame, isBlack: boolean) {
    current?.close();
    current = frame;
    // The ISO can take a real image even if the track generator hasn't
    // delivered that image to the preview or a network sender yet.
    resolveReady();
    black = isBlack;
    const at = performance.now();
    notify(at);
    if (isBlack) pacer.reset();
    // A live-only room and a room draining its last local file may both
    // still have several active WebRTC encoders.
    publishLatest = isBlack || pacer.present(at);
    publish();
  }

  const hidden = () => !camera.enabled || camera.muted || camera.readyState !== 'live';
  function setEnabled() {
    privacyEpoch++;
    if (stopped || !hidden() || black) return;
    scratch.bytes = undefined;
    context.fillStyle = 'black';
    context.fillRect(0, 0, canvas.width, canvas.height);
    commit(new VideoFrame(canvas, { timestamp: Number.isFinite(lastTimestamp) ? lastTimestamp + 1 : 0 }), true);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    scratch.bytes = undefined;
    pacer.reset();
    camera.removeEventListener('ended', end);
    camera.removeEventListener('mute', setEnabled);
    camera.removeEventListener('unmute', setEnabled);
    rejectReady(new Error('Camera stopped before its first frame.'));
    current?.close();
    current = undefined;
    void reader.cancel().catch(() => {});
    void writer.abort().catch(() => {}).finally(() => writer.releaseLock());
    output.stop();
  }
  function end() {
    if (stopped) return;
    output.enabled = false;
    onEnded();
  }

  camera.addEventListener('mute', setEnabled);
  camera.addEventListener('unmute', setEnabled);
  camera.addEventListener('ended', end);
  void (async () => {
    try {
      while (!stopped) {
        const epoch = privacyEpoch;
        const { value: frame, done } = await reader.read();
        if (done) break;
        let owned: VideoFrame | null = null;
        try {
          if (stopped || frame.timestamp <= lastTimestamp) continue;
          lastTimestamp = frame.timestamp;
          if (hidden()) {
            if (!black) setEnabled();
            continue;
          }
          if (epoch !== privacyEpoch) continue;
          const { width, height } = canvas;
          if (planeCopy) {
            try { owned = await copyPlanes(frame, width, height, scratch); }
            catch { planeCopy = false; scratch.bytes = undefined; }
          }
          // A disable, stop or device change during copy invalidates the
          // pending pixels, even if the device is subsequently re-enabled.
          if (stopped || epoch !== privacyEpoch || hidden()) { owned?.close(); continue; }
          if (!owned) {
            const scale = Math.min(width / frame.displayWidth, height / frame.displayHeight);
            const w = frame.displayWidth * scale, h = frame.displayHeight * scale;
            context.fillStyle = 'black';
            context.fillRect(0, 0, width, height);
            context.drawImage(frame, (width - w) / 2, (height - h) / 2, w, h);
            owned = new VideoFrame(canvas, { timestamp: lastTimestamp });
          }
        } finally { frame.close(); }
        commit(owned, false);
      }
    } catch {
      // The bridge owner stops any in-progress take and restores the camera.
    } finally {
      end();
      reader.releaseLock();
    }
  })();
  return { output, ready, stop, setEnabled };
}
