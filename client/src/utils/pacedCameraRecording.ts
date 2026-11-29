import { correctNativeAacPriming, prewarmNativeAacPriming } from './nativeAacRecording.ts';
import { registerRecordingPaintTrack } from './recordingPaintedVideoSource.ts';
import { createFrameTicker, type FrameTicker } from './frameTicker.ts';
import { getOriginalRecordingMicrophone } from './audioEnhancement.ts';
import { selectProgramHardwareMimeType } from './programHardwareRecording.ts';

interface CameraCapture {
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
function captureCameraFrames(
  camera: MediaStreamTrack, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D,
  directRecording: boolean, frameAction: () => 'capture' | 'black' | 'skip', onEnded: () => void,
): CameraCapture | null {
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
  const notifyPaint = directRecording ? registerRecordingPaintTrack(output, canvas, { stableBetweenPaints: true }) : null;
  let requestedInitialFrame = false;
  let canvasIsBlack = false;
  const finishPaint = (black: boolean) => {
    canvasIsBlack = black;
    notifyPaint?.();
    // The direct encoder reads the canvas. Prime its private track once so
    // the encoder probe can read the dimensions. Native capture uses every frame.
    if (!directRecording || !requestedInitialFrame) {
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
  const paintBlack = () => {
    const action = frameAction();
    if (stopped || action === 'skip' || (action === 'black' && canvasIsBlack)) return;
    context.fillStyle = 'black';
    context.fillRect(0, 0, canvas.width, canvas.height);
    finishPaint(true);
  };
  camera.addEventListener('mute', paintBlack);
  const sourceEnded = () => { void reader.cancel().catch(() => {}); };
  camera.addEventListener('ended', sourceEnded);
  void (async () => {
    try {
      while (!stopped) {
        const { done, value: frame } = await reader.read();
        if (done) break;
        try {
          if (stopped || frame.timestamp <= lastTimestamp) continue;
          lastTimestamp = frame.timestamp;
          const action = frameAction();
          if (action === 'skip') continue;
          if (action === 'black' || !camera.enabled || camera.muted || camera.readyState !== 'live') paintBlack();
          else {
            context.drawImage(frame, 0, 0, canvas.width, canvas.height);
            finishPaint(false);
          }
          if (!drewFrame) { drewFrame = true; gotFrame(); }
        } finally { frame.close(); }
      }
    } catch {
      // The native recorder closes a partial take if its input fails mid-take.
    } finally {
      if (!drewFrame) noFrame();
      if (!stopped && drewFrame) onEnded();
      if (!stopped) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  })();
  return {
    ready, output,
    stop() {
      if (stopped) return;
      stopped = true;
      camera.removeEventListener('mute', paintBlack);
      camera.removeEventListener('ended', sourceEnded);
      void reader.cancel().catch(() => {});
      output.stop();
    },
  };
}

function captureCameraPlayback(
  camera: MediaStreamTrack, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, frameRate: number,
): CameraCapture {
  const { width, height } = canvas;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  const [output] = canvas.captureStream(frameRate).getVideoTracks();
  if (!output) throw new Error('Camera canvas capture is unavailable');
  let ticker: FrameTicker | undefined;
  let stopped = false;
  const ready = (async () => {
    video.srcObject = new MediaStream([camera]);
    await video.play();
    if (stopped || camera.readyState !== 'live' || video.readyState < 2) throw new Error('Camera playback is unavailable');
    let previousFrame = -1;
    let lastNewFrame = performance.now();
    const draw = () => {
      if (!camera.enabled || camera.muted || camera.readyState === 'ended') {
        context.fillStyle = 'black';
        context.fillRect(0, 0, width, height);
        return;
      }
      if (video.readyState < 2) return;
      const presented = video.getVideoPlaybackQuality().totalVideoFrames;
      const now = performance.now();
      if (presented !== previousFrame) {
        previousFrame = presented;
        lastNewFrame = now;
      }
      // Leave a genuine camera interruption visible in the file's timestamps.
      if (now - lastNewFrame < Math.max(150, 2000 / frameRate)) context.drawImage(video, 0, 0, width, height);
    };
    draw();
    ticker = createFrameTicker(frameRate, draw);
  })();
  return {
    output, ready,
    stop() {
      if (stopped) return;
      stopped = true;
      ticker?.stop();
      output.stop();
      video.pause();
      video.srcObject = null;
    },
  };
}

async function waitForCapture(capture: CameraCapture) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([capture.ready, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Camera capture did not start')), 1500);
    })]);
  } finally { clearTimeout(timeout); }
}

/** Sample the camera independently of its WebRTC senders. Keep the microphone
 * on its original clock and leave the call's input tracks owned by the call. */
export async function preparePacedCameraRecorder(stream: MediaStream, videoBitsPerSecond: number, audioBitsPerSecond: number) {
  const inputAudio = stream.getAudioTracks()[0];
  const microphone = inputAudio && getOriginalRecordingMicrophone(inputAudio);
  prewarmNativeAacPriming(microphone, audioBitsPerSecond);
  const mimeType = await selectProgramHardwareMimeType(stream, videoBitsPerSecond);
  if (!mimeType) return null;
  return preparePacedCameraInput(stream, input => correctNativeAacPriming(new MediaRecorder(input, {
    mimeType, videoBitsPerSecond, audioBitsPerSecond, videoKeyFrameIntervalDuration: 1000,
  } as MediaRecorderOptions)), 'native');
}

interface CameraRecorder extends EventTarget { readonly state: RecordingState; stop(): void }

/** The local camera remains owned by the call. Both recorder implementations
 * receive the sampled canvas and the gated, original device microphone. */
export async function preparePacedCameraInput<T extends CameraRecorder>(
  stream: MediaStream,
  prepare: (input: MediaStream) => T | null | Promise<T | null>,
  recorderKind: 'native' | 'streaming',
): Promise<{ recorder: T; cleanup(): void } | null> {
  const [camera, extraCamera] = stream.getVideoTracks();
  const [audio, extraAudio] = stream.getAudioTracks();
  if (!camera || !audio || extraCamera || extraAudio || camera.readyState !== 'live' || audio.readyState !== 'live') return null;
  const { width, height, frameRate: reportedFrameRate = 30 } = camera.getSettings();
  if (!width || !height || !(reportedFrameRate > 0) || (recorderKind === 'native' && reportedFrameRate > 30.05)) return null;
  const frameRate = Math.min(30, reportedFrameRate);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  if (!context || typeof canvas.captureStream !== 'function') return null;
  let capture: CameraCapture | null = null;
  let recorder: T | null = null;
  let started = false;
  let cameraEnded = false;
  try {
    capture = captureCameraFrames(camera, canvas, context, recorderKind === 'streaming', () => {
      if (started && recorder?.state === 'inactive') return 'skip';
      // Keep the private canvas black through a pause. The direct encoder
      // measures the cut itself and resumes on the next live paint.
      if (recorder?.state === 'paused') return recorderKind === 'streaming' ? 'black' : 'skip';
      return 'capture';
    }, () => {
      cameraEnded = true;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    });
    if (capture) {
      try { await waitForCapture(capture); }
      catch { capture.stop(); capture = null; }
    }
    const mode = capture ? 'processor' : 'playback';
    if (!capture) {
      if (recorderKind === 'streaming') return null;
      capture = captureCameraPlayback(camera, canvas, context, frameRate);
      await waitForCapture(capture);
    }
    if (cameraEnded || camera.readyState !== 'live') { capture.stop(); return null; }
    recorder = await prepare(new MediaStream([capture.output, getOriginalRecordingMicrophone(audio)]));
    if (!recorder || cameraEnded || camera.readyState !== 'live') { capture.stop(); return null; }
    recorder.addEventListener('start', () => {
      started = true;
      if (cameraEnded && recorder?.state === 'recording') recorder.stop();
    }, { once: true });
    const cleanup = capture.stop;
    recorder.addEventListener('stop', cleanup, { once: true });
    recorder.dispatchEvent(new CustomEvent('studio-recording-camera-source', { detail: { camera, mode } }));
    return { recorder, cleanup };
  } catch {
    capture?.stop();
    return null;
  }
}
