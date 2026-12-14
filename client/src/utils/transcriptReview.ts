import { buildSrt, formatSrtTime, type SrtCue } from './editListExport.ts';
import type { TranscriptWord } from './transcriptCleanup.ts';
import type { RecordingTranscriptProject } from './transcriptEditing.ts';
import { MAX_TRANSCRIPT_WORDS, validateDuration } from './transcriptProcessing.ts';
import { buildTranscriptTextFromWords } from './transcriptionWindows.ts';

export interface ReviewCue extends SrtCue {
  first: number;
  last: number;
  speaker: string;
  check: boolean;
}

export type TranscriptFormat = 'srt' | 'vtt' | 'txt' | 'md' | 'json';

export function cleanLabel(value: string, limit: number) {
  return value.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** Every provider, including imported JSON, passes this boundary. Keep real
 * overlapping words, but reject backwards, missing or out-of-range times. */
export function validatedWords(value: unknown, duration: number): TranscriptWord[] {
  validateDuration(duration);
  if (!Array.isArray(value) || !value.length) throw new Error('No timed speech was found. Choose another track or model.');
  if (value.length > MAX_TRANSCRIPT_WORDS) throw new Error('This transcript is too large. Use a shorter recording.');
  let lastStart = 0;
  const words = value.map((raw): TranscriptWord => {
    const { word, start, end, confidence } = raw ?? {};
    if (typeof word !== 'string' || word.length > 256 || !cleanLabel(word, 256)
      || !Number.isFinite(start) || !Number.isFinite(end) || start < lastStart || end < start || end > duration + .001
      || (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1))) {
      throw new Error('The transcript contains invalid words or timing. Check the source and try again.');
    }
    lastStart = start;
    return { word: cleanLabel(word, 256), start: Math.min(start, duration), end: Math.min(end, duration),
      ...(confidence !== undefined ? { confidence } : {}) };
  });
  if (words[words.length - 1].end <= words[0].start || words.every(w => w.start === w.end)) {
    throw new Error('The transcript is missing usable timing.');
  }
  return words;
}

export function correctedWords(project: RecordingTranscriptProject): TranscriptWord[] {
  const corrections = project.review?.corrections;
  const words = project.transcript.words ?? [];
  if (!corrections) return words;
  return words.map((item, index) => corrections[index] ? { ...item, word: corrections[index] } : item);
}

/** Use the original positions and punctuation for stable cue keys. Editing a
 * spelling must not move labels, lose flags or change another cue's time. */
export function sourceCues(project: RecordingTranscriptProject): ReviewCue[] {
  const words = project.transcript.words ?? [];
  const corrected = correctedWords(project);
  const cues: ReviewCue[] = [];
  let first = 0;
  let until = 0;
  let characters = 0;
  let uncertain = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i], next = words[i + 1];
    const start = words[first].start;
    if (w.end > w.start) until = Math.max(w.end, until);
    characters += w.word.length + 1;
    const repeat = i > 0 && w.start - words[i - 1].start < .15
      && words[i - 1].word.toLowerCase() === w.word.toLowerCase();
    uncertain ||= repeat || w.end <= w.start || (w.confidence !== undefined && w.confidence < 0.6) || /\[(?:inaudible|unclear)\]/i.test(w.word);
    if (next && (next.start < until || next.start === start || (i - first < 9 && characters + next.word.length < 76
        && next.end - start <= 5.5 && next.start - until <= .85 && !/[.!?。！？]["’”']?$/.test(w.word)))) continue;
    const previous = cues[cues.length - 1];
    const last = i;
    if (Math.round(until * 1000) <= Math.round(start * 1000)) {
      // A zero-duration token belongs to a neighbouring source cue. Never add
      // synthetic time or emit an invalid empty subtitle.
      if (next) continue;
      if (previous) {
        previous.last = last;
        previous.text = buildTranscriptTextFromWords(corrected.slice(previous.first, last + 1));
        if (project.review?.checks?.[previous.first] === undefined) previous.check ||= uncertain;
      }
      break;
    }
    cues.push({ first, last, start, end: until, text: buildTranscriptTextFromWords(corrected.slice(first, last + 1)),
      speaker: cleanLabel(project.review?.speakers?.[first] ?? '', 60),
      check: project.review?.checks?.[first] ?? uncertain });
    first = i + 1;
    characters = 0;
    uncertain = false;
  }
  return cues;
}

export function cueAt(cues: ReviewCue[], seconds: number): number {
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= seconds) lo = mid + 1;
    else hi = mid;
  }
  return lo && seconds < cues[lo - 1].end ? lo - 1 : -1;
}

export const sourceTime = (seconds: number) => formatSrtTime(seconds).replace(',', '.');

function plainCue(cue: ReviewCue) {
  return (cue.speaker ? cue.speaker + ': ' : '') + cue.text;
}

function subtitleText(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function exportTranscript(project: RecordingTranscriptProject, format: TranscriptFormat): string {
  const cues = sourceCues(project);
  if (!cues.length) throw new Error('There are no timed subtitles to export.');
  if (format === 'srt') return buildSrt(cues.map(c => ({ ...c, text: subtitleText(plainCue(c)) })));
  if (format === 'vtt') return 'WEBVTT\n\n' + cues.map(c =>
    sourceTime(c.start) + ' --> ' + sourceTime(c.end) + '\n' + subtitleText(plainCue(c)) + '\n').join('\n');
  if (format === 'json') {
    const { model, language, durationSeconds, task } = project.transcript;
    return JSON.stringify({ version: 1, model, language, durationSeconds, task: task ?? 'transcribe',
      words: correctedWords(project), cues }, null, 2) + '\n';
  }
  return cues.map(c => {
    const label = sourceTime(c.start) + ' – ' + sourceTime(c.end);
    const content = plainCue(c);
    if (format === 'md') return '**' + label + '**  \n' + subtitleText(content).replace(/([\\`*_{}[\]()!|~])/g, '\\$1') + '\n';
    return '[' + label + '] ' + content;
  }).join('\n') + '\n';
}
