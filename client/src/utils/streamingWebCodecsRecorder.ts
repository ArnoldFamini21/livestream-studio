import type { AudioEncodingConfig, MediaStreamAudioTrackSource, MediaStreamVideoTrackSource, Output, VideoEncodingConfig } from 'mediabunny';
import { createRecordingDeviceAudioSource } from './recordingDeviceAudioSource.ts';
import { createRecordingMixedAudioSource } from './recordingMixedAudioSource.ts';
import { createRecordingOwnedVideoSource } from './recordingOwnedVideoSource.ts';
import { recordingPaintTrack, createRecordingPaintedVideoSource } from './recordingPaintedVideoSource.ts';
import { warmRecordingH264Encoder } from './warmRecordingH264Encoder.ts';

type Mediabunny = typeof import('mediabunny');
type VideoTrack = ConstructorParameters<Mediabunny['MediaStreamVideoTrackSource']>[0];
type AudioTrack = ConstructorParameters<Mediabunny['MediaStreamAudioTrackSource']>[0];

const ENCODER_PROFILES = {
  vp9: { mimeType: 'video/webm;codecs=vp9,opus', video: 'vp9', audio: 'opus', hardwareAcceleration: 'no-preference' },
  h264: { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', video: 'avc', audio: 'aac', hardwareAcceleration: 'prefer-hardware' },
  'h264-opus': { mimeType: 'video/mp4;codecs=avc1,opus', video: 'avc', audio: 'opus', hardwareAcceleration: 'prefer-hardware' },
} as const;

export type StreamingWebCodecsRecorderProfile = keyof typeof ENCODER_PROFILES;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_UNWRITTEN_BYTES = 32 * 1024 * 1024;
const MAX_TRACK_LEAD_SECONDS = 5;

export interface StreamingWebCodecsRecorderOptions {
  profile?: StreamingWebCodecsRecorderProfile;
  copyCameraFrames?: boolean;
  programMix?: boolean;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
}

/** A single take. Support checks are asynchronous, but capture starts in the caller's start turn. */
export async function prepareStreamingWebCodecsRecorder(
  stream: MediaStream,
  options: StreamingWebCodecsRecorderOptions,
): Promise<StreamingWebCodecsRecorder | null> {
  if (!('MediaStreamTrackProcessor' in globalThis) || typeof VideoEncoder !== 'function' || typeof AudioEncoder !== 'function') return null;
  if (options.copyCameraFrames && (typeof VideoFrame !== 'function' || typeof VideoFrame.prototype.copyTo !== 'function')) return null;
  if (!Number.isInteger(options.videoBitsPerSecond) || options.videoBitsPerSecond <= 0
    || !Number.isInteger(options.audioBitsPerSecond) || options.audioBitsPerSecond <= 0) return null;

  const [video, extraVideo] = stream.getVideoTracks();
  const [audio, extraAudio] = stream.getAudioTracks();
  if (!video || !audio || extraVideo || extraAudio || video.kind !== 'video' || audio.kind !== 'audio'
    || video.readyState !== 'live' || audio.readyState !== 'live') return null;
  try {
    const settings = video.getSettings();
    let { width, height } = settings;
    // Web Audio destination tracks can omit nominal settings. The encoder
    // still uses the actual AudioData sample format when capture starts.
    const { sampleRate = 48_000, channelCount = 2 } = audio.getSettings();
    const profile = ENCODER_PROFILES[options.profile ?? 'vp9'];
    if (!profile) return null;
    const paint = options.profile === 'h264-opus' ? recordingPaintTrack(video) : undefined;
    if (paint) {
      // Check actual canvas read permission and browser support before the
      // caller commits to this profile. Its normal recorder can still open.
      const frame = paint.copyFrame?.() ?? new VideoFrame(paint.canvas, { timestamp: 0 });
      try {
        // A TrackGenerator can already be delivering frames while getSettings
        // still lacks dimensions. Its paced preview is independent of the ISO.
        if (paint.copyFrame) {
          width = frame.displayWidth;
          height = frame.displayHeight;
        }
      } finally { frame.close(); }
    }
    if (!width || !height) return null;
    const library = await import('mediabunny');
    // A manually driven canvas reports zero even though it delivers real frames.
    const probeFrameRate = paint?.copyFrame || (options.profile === 'h264-opus' && settings.frameRate === 0)
      ? undefined : settings.frameRate;
    const [videoSupported, audioSupported] = await Promise.all([
      library.canEncodeVideo(profile.video, {
        width, height, frameRate: probeFrameRate, bitrate: options.videoBitsPerSecond, latencyMode: 'realtime', hardwareAcceleration: profile.hardwareAcceleration,
      }),
      library.canEncodeAudio(profile.audio, { sampleRate, numberOfChannels: channelCount, bitrate: options.audioBitsPerSecond }),
    ]);
    if (!videoSupported || !audioSupported) return null;
    if (options.profile === 'h264-opus' && !await warmRecordingH264Encoder()) return null;
    return new StreamingWebCodecsRecorder(stream, video as VideoTrack, audio as AudioTrack, options, library);
  } catch {
    return null;
  }
}

/** Emits the append-only container bytes created from the actual input samples. */
export class StreamingWebCodecsRecorder extends EventTarget {
  readonly mimeType: string;
  readonly usesOwnedCameraFrames: boolean;
  readonly usesPaintedVideoFrames: boolean;
  private readonly profile: (typeof ENCODER_PROFILES)[StreamingWebCodecsRecorderProfile];
  state: RecordingState = 'inactive';
  onstart: ((event: Event) => void) | null = null;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: ((event: Event) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  private output: Output | null = null;
  private video: MediaStreamVideoTrackSource | ReturnType<typeof createRecordingOwnedVideoSource> | ReturnType<typeof createRecordingPaintedVideoSource> | null = null;
  private ownedVideo: ReturnType<typeof createRecordingOwnedVideoSource> | null = null;
  private paintedVideo: ReturnType<typeof createRecordingPaintedVideoSource> | null = null;
  private encodedPaints = 0;
  get paintedVideoStats() {
    return this.paintedVideo ? { ...this.paintedVideo.stats(), encodedFrames: this.encodedPaints } : null;
  }
  private audio: MediaStreamAudioTrackSource | ReturnType<typeof createRecordingMixedAudioSource> | ReturnType<typeof createRecordingDeviceAudioSource> = null;
  private deviceAudio: ReturnType<typeof createRecordingDeviceAudioSource> = null;
  get deviceAudioClockStats() { return this.deviceAudio?.stats() ?? null; }
  private mixedAudio: ReturnType<typeof createRecordingMixedAudioSource> = null;
  get mixedAudioClockStats() { return this.mixedAudio?.stats() ?? null; }
  private readonly inputPcm = {
    blocks: 0, frames: 0, durationSeconds: 0,
    firstTimestampSeconds: null as number | null, lastTimestampSeconds: null as number | null,
    lastEndSeconds: null as number | null, firstSampleRate: null as number | null, lastSampleRate: null as number | null,
  };
  get encoderPcmStats() { return this.options.profile === 'h264-opus' ? { ...this.inputPcm } : null; }
  private starting: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: Blob[] = [];
  private pendingBytes = 0;
  private unwrittenBytes = 0;
  private trackTime = { video: 0, audio: 0 };
  private failed = false;

  constructor(
    readonly stream: MediaStream,
    private readonly videoTrack: VideoTrack,
    private readonly audioTrack: AudioTrack,
    private readonly options: StreamingWebCodecsRecorderOptions,
    private readonly library: Mediabunny,
  ) {
    super();
    this.profile = ENCODER_PROFILES[options.profile ?? 'vp9'];
    this.mimeType = this.profile.mimeType;
    this.usesPaintedVideoFrames = options.profile === 'h264-opus' && Boolean(recordingPaintTrack(videoTrack));
    this.usesOwnedCameraFrames = !this.usesPaintedVideoFrames && options.copyCameraFrames === true;
    this.addEventListener('start', (event) => this.onstart?.(event));
    this.addEventListener('dataavailable', (event) => this.ondataavailable?.(event as BlobEvent));
    this.addEventListener('stop', (event) => this.onstop?.(event));
    this.addEventListener('error', (event) => this.onerror?.(event as ErrorEvent));
  }

  start(timeslice = 1000): void {
    if (this.output) throw new DOMException('This recorder has already started.', 'InvalidStateError');
    if (this.videoTrack.readyState !== 'live' || this.audioTrack.readyState !== 'live') {
      throw new DOMException('The recording input ended before capture started.', 'NotSupportedError');
    }
    const { Output, Mp4OutputFormat, WebMOutputFormat, AppendOnlyStreamTarget, MediaStreamVideoTrackSource, MediaStreamAudioTrackSource } = this.library;
    const target = new AppendOnlyStreamTarget(new WritableStream({
      write: (bytes) => this.append(bytes),
    }));
    const format = this.profile.video === 'avc'
      ? new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 })
      : new WebMOutputFormat({ appendOnly: true });
    const output = new Output({ format, target });
    const videoConfig: VideoEncodingConfig = {
      codec: this.profile.video,
      hardwareAcceleration: this.profile.hardwareAcceleration,
      bitrate: this.options.videoBitsPerSecond,
      keyFrameInterval: 1,
      onEncodedPacket: (packet) => {
        if (this.usesPaintedVideoFrames) this.encodedPaints++;
        this.notePacket('video', packet);
      },
    };
    const ownedVideo = this.usesOwnedCameraFrames
      ? createRecordingOwnedVideoSource(this.videoTrack, { ...videoConfig, latencyMode: 'realtime' }, this.library)
      : null;
    const paint = this.usesPaintedVideoFrames && recordingPaintTrack(this.videoTrack);
    const paintedVideo = paint ? createRecordingPaintedVideoSource(paint, videoConfig, this.library) : null;
    const video = paintedVideo ?? ownedVideo ?? new MediaStreamVideoTrackSource(this.videoTrack, videoConfig, { frameRate: null });
    const audioConfig: AudioEncodingConfig = {
      codec: this.profile.audio,
      bitrate: this.options.audioBitsPerSecond,
      onEncodedPacket: (packet) => this.notePacket('audio', packet),
    };
    if (this.options.profile === 'h264-opus') {
      // MediaBunny calls this after any resampling or gap fill, immediately
      // before encoder submission. Keep counts without retaining PCM samples.
      audioConfig.onEncodedSample = ({ timestamp, numberOfFrames, sampleRate }) => {
        const duration = numberOfFrames / sampleRate;
        const stats = this.inputPcm;
        stats.blocks++;
        stats.frames += numberOfFrames;
        stats.durationSeconds += duration;
        stats.firstTimestampSeconds ??= timestamp;
        stats.firstSampleRate ??= sampleRate;
        stats.lastTimestampSeconds = timestamp;
        stats.lastSampleRate = sampleRate;
        stats.lastEndSeconds = timestamp + duration;
      };
    }
    const mixedAudio = paintedVideo && this.options.programMix
      ? createRecordingMixedAudioSource(this.audioTrack, audioConfig, this.library) : null;
    const deviceAudio = paintedVideo && !this.options.programMix
      ? createRecordingDeviceAudioSource(this.audioTrack, audioConfig, this.library) : null;
    const pcmAudio = mixedAudio ?? deviceAudio;
    const audio = pcmAudio ?? new MediaStreamAudioTrackSource(this.audioTrack, audioConfig);
    try {
      output.addVideoTrack('source' in video ? video.source : video);
      output.addAudioTrack('source' in audio ? audio.source : audio);
    } catch (error) {
      void pcmAudio?.stop();
      throw error;
    }
    this.output = output;
    this.video = video;
    this.ownedVideo = ownedVideo;
    this.paintedVideo = paintedVideo;
    this.audio = audio;
    this.mixedAudio = mixedAudio;
    this.deviceAudio = deviceAudio;
    this.state = 'recording';
    void video.errorPromise.catch((error) => this.fail(error));
    void audio.errorPromise.catch((error) => this.fail(error));
    try { this.starting = output.start(); }
    catch (error) { this.starting = Promise.reject(error); }
    // Use the same monotonic origin as the live MediaStream audio source.
    const mapFirstTimestamp = (receivedAt: number) => {
      if (pcmAudio) return receivedAt - pcmAudio.startedAt / 1000;
      const timeline = output as Output & { _firstMediaStreamTimestamp?: number | null };
      timeline._firstMediaStreamTimestamp ??= receivedAt;
      return receivedAt - timeline._firstMediaStreamTimestamp;
    };
    paintedVideo?.start(mapFirstTimestamp, this.starting, deviceAudio?.startedAt);
    deviceAudio?.start(this.starting);
    mixedAudio?.start(mapFirstTimestamp, this.starting);
    if (ownedVideo) {
      this.starting = this.starting.then(() => {
        if (this.state !== 'inactive') ownedVideo.start(mapFirstTimestamp);
      });
    }
    void this.starting.then(() => {
      if (this.state !== 'inactive') this.dispatchEvent(new Event('start'));
    }, error => this.fail(error));
    const interval = Number.isFinite(timeslice) ? Math.max(50, Math.min(timeslice, 1000)) : 1000;
    this.timer = setInterval(() => this.flushBatch(), interval);
    this.videoTrack.addEventListener('ended', this.onInputEnded, { once: true });
    this.audioTrack.addEventListener('ended', this.onInputEnded, { once: true });
  }

  pause(): void {
    if (this.state !== 'recording') return;
    this.state = 'paused';
    const cutMs = performance.now();
    this.video?.pause(cutMs);
    this.audio?.pause(cutMs);
    this.dispatchEvent(new Event('pause'));
  }

  resume(): void {
    if (this.state !== 'paused') return;
    this.state = 'recording';
    const cutMs = performance.now();
    this.video?.resume(cutMs);
    this.audio?.resume(cutMs);
    this.dispatchEvent(new Event('resume'));
  }

  stop(): void {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    // Close intake for both sources in this turn. Output.finalize drains both
    // encoders before it closes the muxer and the append-only byte stream.
    const cutMs = performance.now();
    this.video?.pause(cutMs);
    const pcmAudio = this.mixedAudio ?? this.deviceAudio;
    if (pcmAudio) void pcmAudio.stop(cutMs);
    else this.audio?.pause(cutMs);
    void this.finish();
  }

  private readonly onInputEnded = (): void => this.stop();

  private notePacket(lane: 'video' | 'audio', packet: { timestamp: number; duration: number; byteLength: number }): void {
    if (this.state === 'inactive') return;
    this.trackTime[lane] = Math.max(this.trackTime[lane], packet.timestamp + packet.duration);
    this.unwrittenBytes += packet.byteLength;
    const lead = this.trackTime.video - this.trackTime.audio;
    let message: string;
    if (Math.abs(lead) > MAX_TRACK_LEAD_SECONDS) {
      const [ahead, behind] = lead > 0 ? ['Video', 'audio'] : ['Audio', 'video'];
      message = `${ahead} is ${Math.abs(lead).toFixed(3)}s ahead of ${behind}, exceeding the ${MAX_TRACK_LEAD_SECONDS}s recording limit.`;
    } else if (this.unwrittenBytes > MAX_UNWRITTEN_BYTES) {
      message = `The recording muxer is holding ${this.unwrittenBytes} encoded bytes, exceeding the ${MAX_UNWRITTEN_BYTES}-byte limit.`;
    } else {
      return;
    }
    // Leave the current encoder callback before asking it to drain.
    queueMicrotask(() => {
      if (this.state !== 'inactive') this.fail(new Error(message));
    });
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    const message = error instanceof Error ? error.message : String(error);
    this.dispatchEvent(new ErrorEvent('error', { error, message }));
    this.stop();
  }

  private append(bytes: Uint8Array): void {
    if (!bytes.byteLength) return;
    // Snapshot the muxer's byte range before its writer can reuse the buffer.
    this.pending.push(new Blob([bytes as Uint8Array<ArrayBuffer>]));
    this.pendingBytes += bytes.byteLength;
    this.unwrittenBytes = Math.max(0, this.unwrittenBytes - bytes.byteLength);
    if (this.pendingBytes >= MAX_BATCH_BYTES) this.flushBatch();
  }

  private flushBatch(): void {
    if (!this.pendingBytes) return;
    const data = new Blob(this.pending, { type: this.mimeType });
    this.pending = [];
    this.pendingBytes = 0;
    this.dispatchEvent(new BlobEvent('dataavailable', { data }));
  }

  private async finish(): Promise<void> {
    const pcmAudio = this.mixedAudio ?? this.deviceAudio;
    try {
      await this.starting;
      if (pcmAudio) await pcmAudio.stop();
      if (this.paintedVideo) await this.paintedVideo.stop();
      if (this.ownedVideo) await this.ownedVideo.stop();
      await this.output?.finalize();
      this.paintedVideo?.verifyEncoded(this.encodedPaints);
    } catch (error) {
      this.fail(error);
      if (this.output?.state === 'started') await this.output.cancel().catch(() => {});
    } finally {
      if (pcmAudio) await pcmAudio.stop();
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      // A failed muxer startup can skip the normal drain above. Release any
      // snapshots captured in the same turn as start().
      if (this.paintedVideo) await this.paintedVideo.stop();
      this.audioTrack.removeEventListener('ended', this.onInputEnded);
      this.videoTrack.removeEventListener('ended', this.onInputEnded);
      this.flushBatch();
      this.dispatchEvent(new Event('stop'));
    }
  }
}
