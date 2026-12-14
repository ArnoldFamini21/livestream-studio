export const DEFAULT_TRANSCRIPTION_MODEL = 'whisper-1';
export const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;

type FetchLike = typeof fetch;

const SUPPORTED_TRANSCRIPTION_MIME_TYPES = new Set([
  'audio/aac',
  'audio/flac',
  'audio/m4a',
  'audio/mp3',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/x-m4a',
  'audio/x-wav',
  'video/mp4',
  'video/webm',
]);

const EXTENSION_MIME_TYPES: Record<string, string> = {
  aac: 'audio/aac',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  mpeg: 'audio/mpeg',
  mpga: 'audio/mpeg',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  webm: 'audio/webm',
};

export interface TranscriptionUploadValidationInput {
  byteLength: number;
  mimeType?: string;
  fileName?: string;
}

export interface OpenAITranscriptionInput {
  apiKey: string;
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  language?: string;
  model?: string;
  signal?: AbortSignal;
  /** Avoid conditioning a source transcript on the quick-cleanup sample text. */
  verbatim?: boolean;
  fetchImpl?: FetchLike;
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface RecordingTranscriptionResponse {
  text: string;
  language?: string;
  model: string;
  durationSeconds?: number;
  /** Word-level timings, when the model provides them; they drive transcript cleanup. */
  words?: TranscriptWord[];
}

/** Models that return word timestamps through `verbose_json`. */
const WORD_TIMESTAMP_MODELS = new Set(['whisper-1']);
const MAX_TRANSCRIPT_WORDS = 60_000;

/**
 * Whisper tends to drop disfluencies from its output. A prompt written in the
 * same style keeps "um" and "uh" in the transcript, which cleanup needs to see.
 * (Suggested in OpenAI's speech-to-text prompting guide.)
 */
export const FILLER_PRESERVING_PROMPT = 'Umm, let me think like, hmm... Okay, here\'s what I\'m, like, thinking. Uh, so, you know, I mean.';

export function supportsWordTimestamps(model: string): boolean {
  return WORD_TIMESTAMP_MODELS.has(model);
}

export function normalizeTranscriptWords(value: unknown): TranscriptWord[] {
  if (!Array.isArray(value)) return [];
  const words: TranscriptWord[] = [];
  let lastEnd = 0;
  for (const item of value.slice(0, MAX_TRANSCRIPT_WORDS)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { word?: unknown; start?: unknown; end?: unknown };
    const word = typeof raw.word === 'string' ? raw.word.trim() : '';
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!word || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    // Keep timings monotonic so cut ranges never overlap backwards.
    const safeStart = Math.max(start, lastEnd);
    const safeEnd = Math.max(end, safeStart);
    words.push({ word: word.slice(0, 64), start: Math.round(safeStart * 1000) / 1000, end: Math.round(safeEnd * 1000) / 1000 });
    lastEnd = safeEnd;
  }
  return words;
}

// Preserve overlaps and the actual word positions for source-timed captions.
// The original quick-cleanup endpoint keeps its backwards-compatible normalizer.
function validateSourceWords(value: unknown, seconds: number): TranscriptWord[] {
  if (!Array.isArray(value) || !value.length) return [];
  if (value.length > MAX_TRANSCRIPT_WORDS) throw new Error('Too many source words');
  let previous = 0;
  return value.map(item => {
    const { word, start, end } = item ?? {};
    if (typeof word !== 'string' || !word.trim() || word.length > 256
      || !Number.isFinite(start) || !Number.isFinite(end)
      || start < previous || end < start || end > seconds + .001) {
      throw new Error('Invalid source word');
    }
    previous = start;
    return { word: word.trim(), start, end };
  });
}

function getFileExtension(fileName: string): string {
  const match = fileName.toLowerCase().match(/\.([a-z0-9]+)$/);
  return match?.[1] || '';
}

function normalizeMimeType(value: string | undefined): string {
  return (value || '').split(';')[0].trim().toLowerCase();
}

export function sanitizeTranscriptionFileName(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const sanitized = raw
    .trim()
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/[\x00-\x1F\x7F]/g, '')
    .slice(0, 120);
  return sanitized || 'recording-audio.webm';
}

export function resolveTranscriptionMimeType(mimeType: string | undefined, fileName: string): string {
  const normalized = normalizeMimeType(mimeType);
  if (SUPPORTED_TRANSCRIPTION_MIME_TYPES.has(normalized)) return normalized;
  return EXTENSION_MIME_TYPES[getFileExtension(fileName)] || normalized || 'application/octet-stream';
}

export function normalizeTranscriptionLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const primary = value.trim().split(/[-_]/)[0]?.toLowerCase();
  return primary && /^[a-z]{2}$/.test(primary) ? primary : undefined;
}

export function validateTranscriptionUpload(input: TranscriptionUploadValidationInput): string | null {
  if (!Number.isFinite(input.byteLength) || input.byteLength <= 0) {
    return 'Upload an audio track before generating a transcript.';
  }
  if (input.byteLength > MAX_TRANSCRIPTION_BYTES) {
    return 'Audio track is too large for transcription. Use a track under 25 MB.';
  }

  const fileName = sanitizeTranscriptionFileName(input.fileName);
  const mimeType = resolveTranscriptionMimeType(input.mimeType, fileName);
  if (!SUPPORTED_TRANSCRIPTION_MIME_TYPES.has(mimeType)) {
    return 'Transcription supports AAC, FLAC, M4A, MP3, MP4, MPEG, OGG, WAV, and WebM audio.';
  }

  return null;
}

export async function createOpenAITranscription(input: OpenAITranscriptionInput): Promise<RecordingTranscriptionResponse> {
  const model = input.model?.trim() || DEFAULT_TRANSCRIPTION_MODEL;
  const wordTimestamps = supportsWordTimestamps(model);
  const form = new FormData();
  form.set('model', model);
  if (wordTimestamps) {
    form.set('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    // The prompt nudges toward keeping fillers; it is English-styled, so only
    // send it when the language is English or unspecified.
    if (!input.verbatim && (!input.language || input.language === 'en')) form.set('prompt', FILLER_PRESERVING_PROMPT);
  } else {
    form.set('response_format', 'json');
  }
  if (input.language) form.set(model === 'gpt-transcribe' ? 'languages[]' : 'language', input.language);
  const bytes = new Uint8Array(input.buffer.byteLength);
  bytes.set(input.buffer);
  form.set('file', new Blob([bytes.buffer], { type: input.mimeType }), input.fileName);

  const response = await (input.fetchImpl || fetch)('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
    },
    body: form,
    signal: input.signal,
  });

  if (!response.ok) {
    throw new Error(`OpenAI transcription request failed with status ${response.status}`);
  }

  const data = await response.json().catch(() => null) as {
    text?: unknown;
    language?: unknown;
    duration?: unknown;
    words?: unknown;
  } | null;
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  // A long recording can contain an entire silent part. Accept this only when
  // the timed model explicitly returns an empty transcript and empty word list.
  if (!text && input.verbatim && wordTimestamps && typeof data?.text === 'string'
    && Array.isArray(data.words) && data.words.length === 0) return { text: '', words: [], model };
  if (!text) throw new Error('OpenAI transcription response did not include transcript text');

  const durationSeconds = Number(data?.duration);
  const words = input.verbatim && wordTimestamps
    ? validateSourceWords(data?.words, (input.buffer.byteLength - 44) / 32_000)
    : normalizeTranscriptWords(data?.words);
  return {
    text,
    model,
    ...(words.length ? { words } : {}),
    ...(typeof data?.language === 'string' && data.language.trim() ? { language: data.language.trim() } : {}),
    ...(Number.isFinite(durationSeconds) && durationSeconds >= 0 ? { durationSeconds } : {}),
  };
}
