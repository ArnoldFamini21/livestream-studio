import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import type { TranscriptionProgress } from './localTranscription.ts';
import type { BrowserWhisperModelId } from './transcriptionSettings.ts';
import type { RecordingTranscriptionResult } from './recordingTranscription.ts';

export const MAX_AUDIO_SECONDS = 4 * 60 * 60;
export const MAX_IMPORT_BYTES = 16 * 1024 ** 3;
export const MAX_TRANSCRIPT_WORDS = 100_000;
export const TRANSCRIPT_WORKSPACE = import.meta.env?.VITE_TRANSCRIPT_WORKSPACE === 'true';

export type ComputeProvider = 'browser' | 'openai' | 'colab';
export type TranscriptLanguage = 'auto' | 'en' | 'tl';
export type NotebookGpu = 'T4' | 'L4' | 'A100' | 'G4' | 'CPU';
export interface TranscriptionConfig {
  provider: ComputeProvider;
  model: BrowserWhisperModelId;
  language: TranscriptLanguage;
  device: 'auto' | 'cpu';
  hardware: NotebookGpu;
  /** Older saved jobs only support the audio-only ZIP. Full source is never inferred on reopen. */
  notebookInput?: 'source' | 'audio';
  task: 'transcribe' | 'translate';
  detectSilence: boolean;
  timeoutMinutes: number;
  /** User's per-job estimate ceiling in cents, independent of account balance. */
  estimateLimitCents?: number;
}

export const DEFAULT_TRANSCRIPTION_CONFIG: TranscriptionConfig = {
  provider: 'colab', model: 'base', language: 'auto', device: 'auto',
  hardware: 'L4', notebookInput: 'source', task: 'transcribe', detectSilence: false, timeoutMinutes: 90,
};

export const PROVIDER_NAMES: Record<ComputeProvider, string> = {
  browser: 'This device', openai: 'OpenAI', colab: 'Google Colab',
};

export interface ComputeCapability {
  available: boolean;
  reason?: string;
  pricePerMinute?: number;
  monthlyEstimate?: { limitMicros: number; reservedMicros: number };
}

export function exceedsStudioEstimate(capability: ComputeCapability | null, duration: number) {
  if (!capability?.monthlyEstimate || !capability.pricePerMinute) return false;
  const { reservedMicros, limitMicros } = capability.monthlyEstimate;
  return reservedMicros + Math.ceil(duration) * (capability.pricePerMinute * 1_000_000 / 60) > limitMicros;
}

export interface AudioAsset {
  projectId: string;
  sourceId: string;
  bytes: number;
  duration: number;
}

type JobStatus = 'preparing' | 'processing' | 'awaiting-import' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export interface TranscriptJob extends AudioAsset {
  id: string;
  operation: 'transcription';
  config: TranscriptionConfig;
  status: JobStatus;
  progress?: TranscriptionProgress;
  createdAt: number;
  startedAt: number;
  endedAt?: number;
  retries: number;
  error?: string;
  /** Hash of the exact notebook manifest, which itself binds every audio part. */
  manifestSha256?: string;
  estimatedUsd?: number;
  pricePerMinute?: number;
  artifact?: { model: string; words: number; device?: string };
}

export interface ProviderRequest {
  job: TranscriptJob;
  file: LocalRecordingFileRecord;
  signal: AbortSignal;
  report: (value: TranscriptionProgress) => void;
  /** Kept out of job/status metadata. Included in an explicitly requested notebook only. */
  vocabulary?: string;
}
export type ProviderResult =
  | { kind: 'transcript'; transcript: RecordingTranscriptionResult; device?: string }
  | { kind: 'handoff'; archive: Blob; manifestSha256: string };

export interface TranscriptProvider {
  id: ComputeProvider;
  inspect: (signal: AbortSignal) => Promise<ComputeCapability>;
  run: (request: ProviderRequest) => Promise<ProviderResult>;
}

export function validateDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_AUDIO_SECONDS) {
    throw new Error('Choose a playable audio track up to four hours long.');
  }
}

export function validateImport(file: Pick<File, 'name' | 'size'>) {
  if (!/\.(mp4|m4a|mp3|wav|webm|ogg|flac|mov)$/i.test(file.name)) {
    throw new Error('Choose an MP4, MOV, WebM, WAV, MP3, M4A, FLAC or Ogg recording.');
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_IMPORT_BYTES) throw new Error('Choose a non-empty recording up to 16 GiB.');
}

export function canRetry(job: TranscriptJob): boolean {
  return job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted';
}

export function isRunning(job: TranscriptJob) {
  return job.status === 'preparing' || job.status === 'processing';
}

export function createTranscriptJob(
  asset: AudioAsset, config: TranscriptionConfig, previous: TranscriptJob | null,
  pricePerMinute?: number, now = Date.now(),
): TranscriptJob {
  validateDuration(asset.duration);
  if (!asset.projectId || !asset.sourceId || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1) {
    throw new Error('This recording is missing. Reopen the library.');
  }
  if (previous && !canRetry(previous)) throw new Error('This recording already has a transcript or a pending job. Reopen it to continue.');
  if (!Number.isInteger(config.timeoutMinutes) || config.timeoutMinutes < 1 || config.timeoutMinutes > 240) {
    throw new Error('Set a processing limit from 1 to 240 minutes.');
  }
  if (config.provider === 'openai' && !(pricePerMinute && pricePerMinute > 0 && Number.isFinite(pricePerMinute))) {
    throw new Error('OpenAI pricing is unavailable. Choose this device instead.');
  }
  if (config.provider === 'openai' && config.estimateLimitCents !== undefined
    && (!Number.isSafeInteger(config.estimateLimitCents) || config.estimateLimitCents < 0
      || asset.duration / 60 * pricePerMinute! * 100 > config.estimateLimitCents + 1e-9)) {
    throw new Error('This estimate exceeds your limit. Use this device or adjust the estimate limit.');
  }
  const sameSource = previous && previous.sourceId === asset.sourceId && previous.bytes === asset.bytes;
  return {
    ...asset, id: crypto.randomUUID(), operation: 'transcription', config: { ...config },
    status: 'preparing', createdAt: sameSource ? previous.createdAt : now, startedAt: now,
    retries: sameSource ? previous.retries + 1 : 0,
    ...(config.provider === 'openai' && pricePerMinute ? { pricePerMinute, estimatedUsd: asset.duration / 60 * pricePerMinute } : {}),
  };
}

type Transition =
  | { status: 'processing'; progress: TranscriptionProgress }
  | { status: 'awaiting-import'; manifestSha256: string }
  | { status: 'completed'; artifact: NonNullable<TranscriptJob['artifact']> }
  | { status: 'failed' | 'interrupted' | 'cancelled'; error: string };

export function advanceTranscriptJob(job: TranscriptJob, event: Transition, now = Date.now()): TranscriptJob {
  if (!isRunning(job) && !(job.status === 'awaiting-import' && (event.status === 'completed' || event.status === 'cancelled'))) {
    throw new Error('This processing attempt has already ended.');
  }
  if (event.status === 'processing') {
    const { fraction } = event.progress;
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('Invalid progress report.');
    return { ...job, ...event };
  }
  if (event.status === 'awaiting-import') {
    if (job.config.provider !== 'colab' || !/^[a-f0-9]{64}$/.test(event.manifestSha256)) {
      throw new Error('The notebook package is incomplete.');
    }
    return { ...job, ...event, progress: undefined };
  }
  if (event.status === 'completed' && (!event.artifact.model || !Number.isInteger(event.artifact.words)
    || event.artifact.words < 1 || event.artifact.words > MAX_TRANSCRIPT_WORDS
    || (job.config.provider === 'colab' && job.status !== 'awaiting-import'))) {
    throw new Error('A validated transcript is required.');
  }
  return { ...job, ...event, endedAt: now, progress: undefined };
}

/** An explicit click is required even when an external engine was used last time. */
export async function executeTranscription(
  provider: TranscriptProvider,
  request: ProviderRequest,
  authorized: boolean,
): Promise<ProviderResult> {
  const { job, signal, file } = request;
  signal.throwIfAborted();
  if (job.status !== 'preparing' || provider.id !== job.config.provider
    || job.projectId !== file.sessionId || job.sourceId !== file.id || job.bytes !== file.blob.size) {
    throw new Error('The selected track changed. Reopen the recording.');
  }
  if (provider.id !== 'browser' && !authorized) throw new Error('Approve this use of the recording first.');
  const capability = await provider.inspect(signal);
  signal.throwIfAborted();
  if (!capability.available) throw new Error(capability.reason || 'This processor is unavailable.');
  if (provider.id === 'openai' && (!capability.pricePerMinute || job.pricePerMinute !== capability.pricePerMinute)) {
    throw new Error('The OpenAI estimate changed. Refresh before approving.');
  }
  if (provider.id === 'openai' && exceedsStudioEstimate(capability, job.duration)) {
    throw new Error('This recording would exceed the Studio monthly estimate limit. Choose this device.');
  }
  const result = await provider.run(request);
  signal.throwIfAborted();
  if ((provider.id === 'colab') !== (result.kind === 'handoff')) throw new Error('Unexpected processor output.');
  return result;
}
