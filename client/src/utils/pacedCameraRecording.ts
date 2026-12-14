import { captureCameraFrames, sharedCameraCapture, sourceCameraDevice, type CameraCapture } from './deviceCameraBridge.ts';
import { correctNativeAacPriming, prewarmNativeAacPriming } from './nativeAacRecording.ts';
import { createFrameTicker, type FrameTicker } from './frameTicker.ts';
import { getOriginalRecordingMicrophone } from './audioEnhancement.ts';
import { selectProgramHardwareMimeType } from './programHardwareRecording.ts';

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
  const device = sourceCameraDevice(camera);
  const { width, height, frameRate: reportedFrameRate = 30 } = device.getSettings();
  if (!width || !height || !(reportedFrameRate > 0) || (recorderKind === 'native' && reportedFrameRate > 30.05)) return null;
  const frameRate = Math.min(30, reportedFrameRate);

  let capture: CameraCapture | null = null;
  let recorder: T | null = null;
  let started = false;
  let cameraEnded = false;
  const ended = () => {
    cameraEnded = true;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  };
  let mode: 'processor' | 'playback' = 'processor';
  try {
    const shared = recorderKind === 'streaming' && sharedCameraCapture(camera);
    if (shared) {
      // All live consumers already share this painted canvas. The recorder
      // only subscribes to its ground-truth paint events for this take.
      camera.addEventListener('ended', ended);
      capture = { output: camera, ready: shared.ready, stop: () => camera.removeEventListener('ended', ended) };
      await waitForCapture(capture);
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!context || typeof canvas.captureStream !== 'function') return null;
      capture = captureCameraFrames(camera, canvas, context, recorderKind === 'streaming' ? 'recorder' : 'native', () => {
        if (started && recorder?.state === 'inactive') return 'skip';
        if (recorder?.state === 'paused') return recorderKind === 'streaming' ? 'black' : 'skip';
        return 'capture';
      }, ended);
      if (capture) {
        try { await waitForCapture(capture); }
        catch { capture.stop(); capture = null; }
      }
      if (!capture) {
        if (recorderKind === 'streaming') return null;
        mode = 'playback';
        capture = captureCameraPlayback(camera, canvas, context, frameRate);
        await waitForCapture(capture);
      }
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
    recorder.dispatchEvent(new CustomEvent('studio-recording-camera-source', { detail: { camera: device, deliveryTrack: camera, mode } }));
    return { recorder, cleanup };
  } catch {
    capture?.stop();
    return null;
  }
}
