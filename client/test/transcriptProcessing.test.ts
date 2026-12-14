import test from 'node:test';
import { mapWindowWords, planTranscriptionWindows, stitchTranscriptWords } from '../src/utils/transcriptionWindows.ts';
import assert from 'node:assert/strict';
import {
  advanceTranscriptJob, createTranscriptJob, DEFAULT_TRANSCRIPTION_CONFIG, executeTranscription,
  validateDuration, validateImport, type ProviderRequest, type TranscriptProvider,
} from '../src/utils/transcriptProcessing.ts';
import { createTranscriptEditDraft, type RecordingTranscriptProject } from '../src/utils/transcriptEditing.ts';
import { correctedWords, cueAt, exportTranscript, sourceCues, validatedWords } from '../src/utils/transcriptReview.ts';

const config = { ...DEFAULT_TRANSCRIPTION_CONFIG, provider: 'browser' } as const;
const asset = { projectId: 'local', sourceId: 'track', duration: 8, bytes: 3 };
const metadata = { sourceLabel: 'Program', sourceFileName: 'recording.mp4', durationSeconds: 8, createdAt: '2026-01-01', model: 'test-only' };
const project: RecordingTranscriptProject = {
  sourceId: 'track', sourceSize: 3, edit: createTranscriptEditDraft(false),
  transcript: { ...metadata, text: 'A name. Old', words: [
    { word: 'A', start: 0, end: .25 }, { word: 'name.', start: .26, end: 1.2 },
    { word: 'Old', start: 3, end: 5.9999, confidence: .32 },
  ] },
};
function fixture() {
  const request: ProviderRequest = {
    job: createTranscriptJob(asset, config, null),
    file: { sessionId: 'local', id: 'track', size: 3, type: 'audio/wav', blob: new Blob(['abc']), label: 'Track', fileName: 't.wav' },
    signal: new AbortController().signal, report() {},
  };
  let runs = 0;
  // Test-only adapter. No fake engine is exported by the application.
  const provider: TranscriptProvider = {
    id: 'browser',
    inspect: async () => ({ available: true }),
    run: async () => { runs++; return { kind: 'transcript', transcript: project.transcript }; },
  };
  return { request, provider, ran: () => runs };
}

test('the initial provider is interactive Colab and preparing the source still requires approval', async () => {
  const { request } = fixture();
  const job = createTranscriptJob(asset, DEFAULT_TRANSCRIPTION_CONFIG, null);
  assert.equal(job.config.provider, 'colab');
  assert.equal(job.config.hardware, 'L4');
  assert.equal(job.config.notebookInput, 'source');
  let calls = 0;
  const provider: TranscriptProvider = { id: 'colab', inspect: async () => ({ available: true }),
    run: async () => { calls++; throw new Error('Should never start'); } };
  await assert.rejects(executeTranscription(provider, { ...request, job }, false), /Approve/);
  assert.equal(calls, 0);
});

test('job identity, transitions, duplicate submissions and bounded progress', () => {
  const start = createTranscriptJob(asset, config, null, undefined, 20);
  const processing = advanceTranscriptJob(start, { status: 'processing', progress: { phase: 'transcribing', fraction: .5, detail: 'One window' } });
  assert.throws(() => createTranscriptJob(asset, config, processing));
  assert.throws(() => advanceTranscriptJob(processing, { status: 'processing', progress: { phase: 'transcribing', fraction: 1.1, detail: '' } }));
  const failed = advanceTranscriptJob(processing, { status: 'interrupted', error: 'Tab closed' }, 30);
  const next = createTranscriptJob(asset, config, failed, undefined, 32);
  assert.equal(next.retries, 1);
  assert.equal(next.createdAt, 20);
  assert.equal(next.startedAt, 32);
  assert.notEqual(next.id, start.id);
  assert.throws(() => advanceTranscriptJob(next, { status: 'completed', artifact: { model: 'test', words: 0 } }));
  const end = advanceTranscriptJob(next, { status: 'completed', artifact: { model: 'test', words: 1 } });
  assert.throws(() => advanceTranscriptJob(end, { status: 'failed', error: 'late worker' }));
  assert.throws(() => createTranscriptJob(asset, config, end));
  const cancelled = advanceTranscriptJob(start, { status: 'cancelled', error: 'Stop' });
  assert.throws(() => advanceTranscriptJob(cancelled, { status: 'completed', artifact: { model: 'late', words: 9 } }));
});

test('backend availability cannot authorize a different provider, track, changed price or cancelled request', async () => {
  const { provider, request, ran } = fixture();
  await assert.rejects(executeTranscription({ ...provider, id: 'openai' }, request, true), /track changed/);
  await assert.rejects(executeTranscription(provider, { ...request, file: { ...request.file, id: 'other' } }, true));
  await assert.rejects(executeTranscription(provider, { ...request, signal: AbortSignal.abort() }, true), /abort/i);
  await assert.rejects(executeTranscription({ ...provider, inspect: async () => ({ available: false, reason: 'Missing hardware' }) }, request, false), /hardware/);
  const cloud = { ...provider, id: 'openai' as const, inspect: async () => ({ available: true, pricePerMinute: .006 }) };
  const paid = { ...request, job: createTranscriptJob(asset, { ...config, provider: 'openai' }, null, .006) };
  assert.throws(() => createTranscriptJob(asset, { ...config, provider: 'openai' }, null), /pricing/);
  await assert.rejects(executeTranscription(cloud, paid, false), /Approve/);
  await assert.rejects(executeTranscription({ ...cloud, inspect: async () => ({ available: true, pricePerMinute: .007 }) }, paid, true), /estimate changed/);
  await assert.rejects(executeTranscription({ ...cloud, inspect: async () => ({
    available: true, pricePerMinute: .006, monthlyEstimate: { limitMicros: 10000, reservedMicros: 9500 },
  }) }, paid, true), /monthly estimate/);
  assert.equal(ran(), 0);
  await executeTranscription(provider, request, false);
  await executeTranscription(cloud, paid, true);
  assert.equal(ran(), 2);
});

test('Colab needs a matching, explicit handoff before completion', () => {
  const start = createTranscriptJob(asset, { ...config, provider: 'colab' }, null);
  const completed = { status: 'completed' as const, artifact: { model: 'test', words: 3 } };
  assert.throws(() => advanceTranscriptJob(start, completed));
  assert.throws(() => advanceTranscriptJob(start, { status: 'awaiting-import', manifestSha256: 'invalid' }));
  const ready = advanceTranscriptJob(start, { status: 'awaiting-import', manifestSha256: 'a'.repeat(64) });
  assert.throws(() => createTranscriptJob(asset, config, ready));
  assert.equal(advanceTranscriptJob(ready, completed).status, 'completed');
});

test('rejects invalid input and incomplete or out-of-order provider results without dropping words', () => {
  for (const name of ['a.MP4', 'a.mp3', 'a.wav', 'a.webm']) validateImport({ name, size: 120 });
  for (const size of [8, 16]) validateImport({ name: 'sermon.mp4', size: size * 1024 ** 3 });
  for (const size of [-1, 0, NaN, 16 * 1024 ** 3 + 1]) assert.throws(() => validateImport({ name: 'a.mp4', size }));
  assert.throws(() => validateImport({ name: 'file.mp4.js', size: 2 }));
  for (const time of [0, -1, NaN, Infinity, 14401]) assert.throws(() => validateDuration(time));
  const word = { word: 'Speech', start: 1, end: 2 };
  for (const bad of [null, [], [{}], [{ ...word, word: '\n' }], [{ ...word, start: null }], [{ ...word, end: Infinity }],
    [{ ...word, end: 22 }], [{ ...word, confidence: 1.2 }], [word, { ...word, start: .1 }], [{ ...word, start: 2 }]]) {
    assert.throws(() => validatedWords(bad, 8));
  }
  assert.deepEqual(validatedWords([word], 8), [word]);
});

test('corrected text, labels, review flags and cues preserve original words and media time', () => {
  const edited = { ...project, review: { corrections: { 2: 'Faith & hope' }, speakers: { 2: 'Ana' } } };
  const cues = sourceCues(edited);
  assert.equal(cueAt(cues, .5), 0);
  assert.equal(cueAt(cues, 1.2), -1);
  assert.equal(cueAt(cues, 3), 1);
  assert.equal(cueAt(cues, 9), -1);
  assert.equal(cues[1].check, true);
  assert.deepEqual(correctedWords(edited)[2], { ...project.transcript.words![2], word: 'Faith & hope' });
  assert.equal(project.transcript.words![2].word, 'Old');
  assert.match(exportTranscript(edited, 'srt'), /2\n00:00:03,000 --> 00:00:06,000\nAna: Faith &amp; hope/);
  assert.match(exportTranscript(edited, 'vtt'), /^WEBVTT\n\n00:00:00\.000 --> 00:00:01\.200/);
  assert.match(exportTranscript(edited, 'txt'), /Ana: Faith & hope/);
  assert.match(exportTranscript(edited, 'md'), /00:00:03.000/);
  assert.deepEqual(JSON.parse(exportTranscript(edited, 'json')).cues, cues);
  assert.equal(sourceCues({ ...edited, review: { checks: { 2: false } } })[1].check, false);
});

test('subtitle fragments cannot inject markup or new cues, hour rounding is stable', () => {
  const input = { ...project, transcript: { ...project.transcript, words: [
    { start: 3599.9997, end: 3600.4, word: '<b>\n\n00 --> 01' },
    { start: 3601, end: 3601, word: 'tail' },
  ] } };
  const vtt = exportTranscript(input, 'vtt');
  assert.match(vtt, /01:00:00.000 --> 01:00:00.400\n&lt;b&gt; 00 --&gt; 01 tail/);
  assert.doesNotMatch(vtt, /<b>/);
});

test('verbatim review keeps rapid repetitions and flags them for a human decision', () => {
  const words = [{ word: 'We', start: .1, end: .19 }, { word: 'we', start: .2, end: .4 }];
  const source = stitchTranscriptWords([words], true);
  assert.equal(stitchTranscriptWords([words]).length, 1);
  assert.deepEqual(source, words);
  const next = { ...project, transcript: { ...project.transcript, words: source } };
  assert.equal(sourceCues(next)[0].check, true);
  assert.match(exportTranscript(next, 'txt'), /We we/);
});

test('verbatim review marks an unknown word end without manufacturing a duration', () => {
  const [window] = planTranscriptionWindows(8);
  const words = mapWindowWords(window, [
    { text: 'Hello', timestamp: [.1, .5] }, { text: 'again', timestamp: [.55, null] },
  ], true);
  assert.deepEqual(words[1], { word: 'again', start: .55, end: .55 });
  const cues = sourceCues({ ...project, transcript: { ...project.transcript, words: validatedWords(words, 8) } });
  assert.equal(cues[0].check, true);
  assert.equal(cues[0].text, 'Hello again');
  assert.equal(cues[0].end, .5);
  assert.throws(() => mapWindowWords(window, [{ text: 'word', timestamp: [NaN, .2] }], true), /starting time/);
});
