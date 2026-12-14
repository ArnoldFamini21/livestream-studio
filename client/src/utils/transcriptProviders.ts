import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import { readAccountSessionToken } from './accountAuth.ts';
import { buildApiUrl } from './apiClient.ts';
import { openTimelineAudioWindowReader, openAudioWindowReader } from './audioWindowReader.ts';
import { colabTranscriptProvider } from './colabTranscription.ts';
import { isLocalTranscriptionSupported, transcribeRecordingLocally } from './localTranscription.ts';
import { requestCloudRecordingTranscription } from './recordingTranscription.ts';
import { validateDuration, type TranscriptProvider, type ComputeCapability, type ComputeProvider } from './transcriptProcessing.ts';
import { WHISPER_SAMPLE_RATE } from './transcriptionWindows.ts';
import { encodePcm16Wav } from './wavEncoder.ts';

export function openTranscriptAudio(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  return typeof AudioDecoder === 'function'
    ? openTimelineAudioWindowReader(blob, WHISPER_SAMPLE_RATE, signal)
    : openAudioWindowReader(blob, WHISPER_SAMPLE_RATE);
}

export async function probeRecording(blob: Blob, signal: AbortSignal): Promise<number> {
  const reader = await openTranscriptAudio(blob, signal);
  try {
    validateDuration(reader.durationSeconds);
    const sample = await reader.readWindow(0, Math.min(reader.durationSeconds, 1));
    signal.throwIfAborted();
    if (!sample.length) throw new Error('Choose a file with a playable audio track.');
    return reader.durationSeconds;
  } finally { reader.close(); }
}

const local: TranscriptProvider = {
  id: 'browser',
  inspect: async () => ({
    available: isLocalTranscriptionSupported(),
    reason: 'This browser cannot run local Whisper. Use a current desktop browser.',
  }),
  async run({ job, file, signal, report }) {
    const { language, device, model } = job.config;
    const out = await transcribeRecordingLocally(file.blob, {
      model, verbatim: true, preferWebGpu: device !== 'cpu',
      language: language === 'auto' ? undefined : language,
      signal, onProgress: report, openReader: blob => openTranscriptAudio(blob, signal),
    });
    return { kind: 'transcript', device: out.device === 'wasm' ? 'CPU' : 'WebGPU',
      transcript: { text: out.text, words: out.words, model: out.model, language: out.language,
        durationSeconds: out.durationSeconds, createdAt: new Date().toISOString(),
        sourceFileName: file.fileName, sourceLabel: file.label, task: 'transcribe' } };
  },
};

function accountHeaders(): Record<string, string> {
  const token = readAccountSessionToken();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

export async function inspectOpenAI(signal: AbortSignal, mode: 'timed' | 'check'): Promise<ComputeCapability> {
  const response = await fetch(buildApiUrl('/api/transcriptions/capabilities'), {
    headers: accountHeaders(), credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (!response.ok) return { available: false, reason: response.status === 401 || response.status === 403
    ? 'Sign in to an authorized Studio account to use OpenAI.' : 'OpenAI is unavailable on this Studio server.' };
  const data = await response.json();
  const option = data?.[mode];
  if (!option || option.model !== (mode === 'timed' ? 'whisper-1' : 'gpt-transcribe')
    || !Number.isFinite(option.pricePerMinute) || option.pricePerMinute <= 0) {
    return { available: false, reason: mode === 'timed'
      ? 'OpenAI word timings are unavailable. Choose this device or Colab.' : 'OpenAI is unavailable on this Studio server.' };
  }
  const monthlyEstimate = data.monthlyEstimate;
  if (monthlyEstimate !== undefined) {
    if (![monthlyEstimate?.limitMicros, monthlyEstimate?.reservedMicros].every(value => Number.isSafeInteger(value) && value >= 0)) {
      return { available: false, reason: 'Cannot verify the Studio estimate limit. Choose this device.' };
    }
    if (monthlyEstimate.reservedMicros >= monthlyEstimate.limitMicros) {
      return { available: false, reason: 'The Studio monthly estimate limit has been reached. Choose this device.', monthlyEstimate };
    }
  }
  return { available: true, pricePerMinute: option.pricePerMinute as number, monthlyEstimate };
}

const openai: TranscriptProvider = {
  id: 'openai',
  inspect: signal => inspectOpenAI(signal, 'timed'),
  async run({ job, file, signal, report }) {
    const { language } = job.config;
    const transcript = await requestCloudRecordingTranscription(file, {
      language: language === 'auto' ? undefined : language,
      signal, onProgress: report, audioOnly: true,
      openReader: blob => openTranscriptAudio(blob, signal),
      timedJob: { id: job.id, pricePerMinute: job.pricePerMinute! },
    });
    return { kind: 'transcript', transcript: { ...transcript, task: 'transcribe' } };
  },
};

export const transcriptProviders: Record<ComputeProvider, TranscriptProvider> = {
  browser: local, colab: colabTranscriptProvider, openai,
};

/** A current text-only model can offer a second opinion on one source cue.
 * Never replace the timed words, assign new times or call it on playback. */
export async function checkPassage(
  file: LocalRecordingFileRecord, start: number, end: number, approvedRate: number, signal: AbortSignal,
): Promise<string> {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 30
    || !Number.isFinite(approvedRate) || approvedRate <= 0) throw new Error('Choose a passage up to 30 seconds.');
  const reader = await openTranscriptAudio(file.blob, signal);
  try {
    const samples = await reader.readWindow(start, end);
    signal.throwIfAborted();
    const response = await fetch(buildApiUrl('/api/transcriptions/check'), {
      method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      body: encodePcm16Wav([samples], WHISPER_SAMPLE_RATE),
      headers: {
        ...accountHeaders(), 'Content-Type': 'audio/wav', 'X-Studio-Audio-Consent': 'gpt-transcribe',
        'X-Studio-Audio-Rate': String(approvedRate), 'X-Studio-Transcription-Request': crypto.randomUUID() + ':0',
      },
    });
    if (!response.ok) throw new Error('Could not check this passage. Check your OpenAI usage before trying again.');
    const data = await response.json();
    if (data?.model !== 'gpt-transcribe' || typeof data.text !== 'string' || !data.text.trim() || data.text.length > 4096) {
      throw new Error('No usable suggestion was returned.');
    }
    return data.text.trim();
  } finally { reader.close(); }
}
