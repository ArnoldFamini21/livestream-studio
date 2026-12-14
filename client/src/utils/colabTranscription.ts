import { openTimelineAudioWindowReader, type AudioWindowReader } from './audioWindowReader.ts';
import { cleanLabel, validatedWords } from './transcriptReview.ts';
import { MAX_AUDIO_SECONDS, MAX_IMPORT_BYTES, type ProviderRequest, type ProviderResult, type TranscriptJob, type TranscriptProvider } from './transcriptProcessing.ts';
import { buildTranscriptTextFromWords, WHISPER_SAMPLE_RATE } from './transcriptionWindows.ts';
import { encodePcm16Wav } from './wavEncoder.ts';
import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import type { RecordingTranscriptionResult } from './recordingTranscription.ts';

export const COLAB_MAX_SECONDS = MAX_AUDIO_SECONDS;
const MAX_RETURN_BYTES = 12 * 1024 * 1024;
const PART_SECONDS = 600;
const utf8 = new TextEncoder();
const SOURCE_CHUNK_BYTES = 8 * 1024 * 1024;
const SOURCE_PREFIX = 'STUDIO-MEDIA-1\n';

export async function digestHex(bytes: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function settings({ job, vocabulary }: ProviderRequest) {
  const { language, task, model, hardware, detectSilence } = job.config;
  return { job: job.id, language, task, model, hardware, detectSilence,
    vocabulary: cleanLabel(vocabulary ?? '', 240) };
}

/** A short header followed by the unchanged media Blob. Hash bounded slices
 * with Web Crypto. Never decode, compress or buffer a full recording here.
 * The notebook checks all slices before passing any media to FFmpeg. */
async function sourcePackage(request: ProviderRequest): Promise<ProviderResult> {
  const { file: { blob }, job, report, signal } = request;
  if (blob.size !== job.bytes || blob.size < 1 || blob.size > MAX_IMPORT_BYTES) {
    throw new Error('Choose a recording up to 16 GiB or prepare audio only.');
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < blob.size; offset += SOURCE_CHUNK_BYTES) {
    signal.throwIfAborted();
    const end = Math.min(blob.size, offset + SOURCE_CHUNK_BYTES);
    const part = await blob.slice(offset, end).arrayBuffer();
    signal.throwIfAborted();
    chunks.push(await digestHex(part));
    report({ phase: 'preparing', fraction: end / blob.size, detail: 'Verifying original media' });
  }
  signal.throwIfAborted();
  const manifest = utf8.encode(JSON.stringify({
    format: 'studio-source-v1', ...settings(request), duration: job.duration, size: blob.size, chunks,
  }));
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, manifest.byteLength);
  const manifestSha256 = await digestHex(manifest.buffer);
  signal.throwIfAborted();
  const archive = new Blob([SOURCE_PREFIX, length, manifest, blob], { type: 'application/octet-stream' });
  return { kind: 'handoff', archive, manifestSha256 };
}

/** This provider only returns an archive. It has no Google token or network
 * client. Every upload, runtime allocation and download is owner initiated. */
export async function buildNotebookPackage(
  request: ProviderRequest,
  openReader: (source: Blob, rate: number, signal: AbortSignal) => Promise<AudioWindowReader> = openTimelineAudioWindowReader,
): Promise<ProviderResult> {
  const { job, file, report, signal } = request;
  if (job.config.provider !== 'colab' || !Number.isFinite(job.duration) || job.duration > COLAB_MAX_SECONDS || job.duration <= 0) {
    throw new Error('Colab packages support up to four hours. Choose a shorter recording.');
  }
  signal.throwIfAborted();
  if (job.config.notebookInput === 'source') return sourcePackage(request);
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const reader = await openReader(file.blob, WHISPER_SAMPLE_RATE, signal);
  const parts: { name: string; frames: number; sha256: string }[] = [];
  try {
    if (Math.abs(reader.durationSeconds - job.duration) > .001) throw new Error('The audio duration changed. Reopen the recording.');
    const frames = Math.round(job.duration * WHISPER_SAMPLE_RATE);
    const stride = PART_SECONDS * WHISPER_SAMPLE_RATE;
    for (let first = 0; first < frames; first += stride) {
      signal.throwIfAborted();
      const last = Math.min(first + stride, frames);
      const samples = await reader.readWindow(first / WHISPER_SAMPLE_RATE, last / WHISPER_SAMPLE_RATE);
      signal.throwIfAborted();
      if (samples.length !== last - first) throw new Error('Could not read the complete audio track.');
      const bytes = await encodePcm16Wav([samples], WHISPER_SAMPLE_RATE).arrayBuffer();
      const name = 'audio-' + parts.length + '.wav';
      parts.push({ name, frames: samples.length, sha256: await digestHex(bytes) });
      zip.file(name, bytes);
      report({ phase: 'preparing', fraction: last / frames, detail: 'Extracted ' + Math.round(last / WHISPER_SAMPLE_RATE) + ' seconds of audio' });
    }
  } finally { reader.close(); }
  signal.throwIfAborted();
  const manifest = utf8.encode(JSON.stringify({
    format: 'studio-audio-v1', ...settings(request), parts,
  }));
  zip.file('manifest.json', manifest);
  const manifestSha256 = await digestHex(manifest.buffer);
  const archive = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  signal.throwIfAborted();
  return { kind: 'handoff', archive, manifestSha256 };
}

export const colabTranscriptProvider: TranscriptProvider = {
  id: 'colab',
  inspect: async () => ({ available: Boolean(globalThis.crypto?.subtle),
    reason: 'A secure browser is required to verify the package.' }),
  run: buildNotebookPackage,
};

export async function readNotebookResult(
  job: TranscriptJob,
  source: LocalRecordingFileRecord,
  output: Blob,
): Promise<{ transcript: RecordingTranscriptionResult; device: string }> {
  if (job.status !== 'awaiting-import' || job.config.provider !== 'colab' || !job.manifestSha256
    || source.id !== job.sourceId || source.sessionId !== job.projectId || source.blob.size !== job.bytes) {
    throw new Error('This recording has no matching notebook job. Open the original recording.');
  }
  if (!output.size || output.size > MAX_RETURN_BYTES) throw new Error('Select the notebook transcript JSON, up to 12 MB.');
  let data;
  try { data = JSON.parse(await output.text()); }
  catch { throw new Error('The notebook result is not valid JSON. Download the result again.'); }
  if (data?.format !== 'studio-words-v1' || data.job !== job.id || data.manifestSha256 !== job.manifestSha256
    || data.model !== job.config.model || data.task !== job.config.task
    || !Number.isFinite(data.duration) || Math.abs(data.duration - job.duration) > .001
    || typeof data.language !== 'string' || !/^[a-z]{2,3}$/.test(data.language)
    || (job.config.language !== 'auto' && data.language !== job.config.language)
    || !['cuda', 'cpu'].includes(data.device) || (data.device === 'cpu') !== (job.config.hardware === 'CPU')) {
    throw new Error('This result does not match the waiting job. Select its original notebook download.');
  }
  const words = validatedWords(data.words, job.duration);
  let notebook: RecordingTranscriptionResult['notebook'];
  if (data.metrics !== undefined) {
    const { hardware, precision, loadSeconds, inferenceSeconds } = data.metrics ?? {};
    if (typeof hardware !== 'string' || !hardware.trim() || hardware.length > 180
      || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(hardware)
      || precision !== (data.device === 'cpu' ? 'int8' : 'float16')
      || (data.device === 'cpu') !== (hardware === 'CPU')
      || ![loadSeconds, inferenceSeconds].every(n => Number.isFinite(n) && n >= 0 && n <= 7 * 86400)) {
      throw new Error('Invalid notebook runtime report. Select the unmodified JSON download.');
    }
    notebook = { hardware, precision, loadSeconds, inferenceSeconds };
  }
  return {
    device: data.device === 'cpu' ? 'CPU' : 'CUDA',
    transcript: {
      model: 'Faster Whisper ' + job.config.model, text: buildTranscriptTextFromWords(words),
      words, sourceFileName: source.fileName, sourceLabel: source.label, createdAt: new Date().toISOString(),
      language: data.language, durationSeconds: job.duration, task: data.task,
      ...(notebook ? { notebook } : {}),
    },
  };
}
