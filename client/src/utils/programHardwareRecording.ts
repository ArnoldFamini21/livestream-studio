import { correctNativeAacPriming, prewarmNativeAacPriming } from './nativeAacRecording.ts';

/**
 * Opt-in H.264 program capture (VITE_RECORDING_ENCODER=program-hardware-h264).
 * Select MP4 only on Chromium builds that accept the requested H.264 parameters
 * with a hardware preference. MediaRecorder chooses its own encoder.
 */

/** avc3 permits updated H.264 parameter sets in-band during a long take. */
export const PROGRAM_HARDWARE_H264_MIME_TYPE = 'video/mp4;codecs=avc3.640028,mp4a.40.2';
const WEBCODECS_H264_PROBE_CODEC = 'avc1.640028';

export interface ProgramHardwareEnvironment {
  userAgent?: string;
  isTypeSupported?: (mimeType: string) => boolean;
  isConfigSupported?: (config: {
    codec: string;
    width: number;
    height: number;
    bitrate: number;
    framerate: number;
    hardwareAcceleration: 'prefer-hardware';
  }) => Promise<{ supported?: boolean }>;
}

function browserEnvironment(): ProgramHardwareEnvironment {
  const encoder = (globalThis as { VideoEncoder?: { isConfigSupported?: ProgramHardwareEnvironment['isConfigSupported'] } }).VideoEncoder;
  return {
    userAgent: typeof navigator === 'undefined' ? undefined : navigator.userAgent,
    isTypeSupported: typeof MediaRecorder === 'undefined' ? undefined : (mimeType) => MediaRecorder.isTypeSupported(mimeType),
    isConfigSupported: typeof encoder?.isConfigSupported === 'function' ? encoder.isConfigSupported.bind(encoder) : undefined,
  };
}

export async function selectProgramHardwareMimeType(
  stream: MediaStream,
  videoBitsPerSecond: number,
  environment: ProgramHardwareEnvironment = browserEnvironment(),
): Promise<string | null> {
  if (!/(?:Chrome|Chromium)\/\d+/.test(environment.userAgent || '')) return null;
  const [video, extraVideo] = stream.getVideoTracks();
  const [audio, extraAudio] = stream.getAudioTracks();
  if (!video || extraVideo || video.readyState !== 'live' || !audio || extraAudio || audio.readyState !== 'live') return null;
  const { width, height, frameRate } = video.getSettings();
  if (!width || !height || !Number.isInteger(videoBitsPerSecond) || videoBitsPerSecond <= 0) return null;
  try {
    if (!environment.isTypeSupported?.(PROGRAM_HARDWARE_H264_MIME_TYPE)) return null;
    const support = await environment.isConfigSupported?.({
      codec: WEBCODECS_H264_PROBE_CODEC,
      width,
      height,
      bitrate: videoBitsPerSecond,
      framerate: frameRate || 30,
      hardwareAcceleration: 'prefer-hardware',
    });
    return support?.supported === true ? PROGRAM_HARDWARE_H264_MIME_TYPE : null;
  } catch {
    return null;
  }
}

/** Return null so each recording workflow can construct its normal recorder. */
export async function prepareProgramHardwareRecorder(
  stream: MediaStream,
  videoBitsPerSecond: number,
  audioBitsPerSecond: number,
  environment: ProgramHardwareEnvironment = browserEnvironment(),
): Promise<MediaRecorder | null> {
  prewarmNativeAacPriming(stream.getAudioTracks()[0], audioBitsPerSecond);
  const mimeType = await selectProgramHardwareMimeType(stream, videoBitsPerSecond, environment);
  if (!mimeType) return null;
  try {
    return correctNativeAacPriming(new MediaRecorder(stream, { mimeType, videoBitsPerSecond, audioBitsPerSecond }));
  } catch (error) {
    console.warn('The H.264 program recorder could not be created. Using the default recorder.', error);
    return null;
  }
}
