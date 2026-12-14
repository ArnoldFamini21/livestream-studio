import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  advanceTranscriptJob, createTranscriptJob, DEFAULT_TRANSCRIPTION_CONFIG, exceedsStudioEstimate, type ProviderRequest,
} from '../src/utils/transcriptProcessing.ts';
import { buildNotebookPackage, digestHex, readNotebookResult } from '../src/utils/colabTranscription.ts';
import { requestCloudRecordingTranscription } from '../src/utils/recordingTranscription.ts';
import { transcriptProviders } from '../src/utils/transcriptProviders.ts';

const asset = { projectId: 'local', sourceId: 'audio', bytes: 4, duration: 1.25 };
const file = {
  sessionId: 'local', id: 'audio', fileName: 'private-name.mp4', size: 4, type: 'video/mp4',
  label: 'Private session', blob: new Blob(['abcd'], { type: 'video/mp4' }),
};
const config = { ...DEFAULT_TRANSCRIPTION_CONFIG, provider: 'colab', hardware: 'CPU', notebookInput: 'audio', model: 'tiny' } as const;
const request = (): ProviderRequest => ({
  job: createTranscriptJob(asset, config, null),
  file, signal: new AbortController().signal, vocabulary: '  Test name ', report() {},
});

function audio(duration = asset.duration) {
  let closed = false;
  return {
    wasClosed: () => closed, durationSeconds: duration,
    async readWindow(start: number, end: number) { return new Float32Array(Math.round((end - start) * 16000)).fill(.15); },
    close() { closed = true; },
  };
}

test('a real uncompressed notebook ZIP binds job and audio without exporting file or session names', async () => {
  const req = request(), reader = audio();
  const result = await buildNotebookPackage(req, async () => reader);
  assert.equal(reader.wasClosed(), true);
  assert.equal(result.kind, 'handoff');
  const zip = await JSZip.loadAsync(await result.archive.arrayBuffer(), { checkCRC32: true });
  assert.deepEqual(Object.keys(zip.files).sort(), ['audio-0.wav', 'manifest.json']);
  const manifest = await zip.file('manifest.json')!.async('arraybuffer');
  assert.equal(await digestHex(manifest), result.manifestSha256);
  const raw = new TextDecoder().decode(manifest);
  assert.doesNotMatch(raw, /private|local|\.mp4/i);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.job, req.job.id);
  assert.equal(parsed.vocabulary, 'Test name');
  const part = await zip.file('audio-0.wav')!.async('arraybuffer');
  assert.equal(part.byteLength, 44 + asset.duration * 32000);
  assert.equal(await digestHex(part), parsed.parts[0].sha256);
  assert.equal(new DataView(part).getUint32(24, true), 16000);
});

test('original media reaches the notebook without local decoding or transcoding and hashes bounded parts', async () => {
  const requestData = request();
  const blob = new Blob([new Uint8Array(8 * 1024 ** 2), 'tail'], { type: 'video/mp4' });
  const original = {
    ...requestData, file: { ...file, blob, size: blob.size },
    job: createTranscriptJob({ ...asset, duration: 3 * 3600, bytes: blob.size }, DEFAULT_TRANSCRIPTION_CONFIG, null),
  };
  const result = await buildNotebookPackage(original, async () => { throw new Error('must not decode'); });
  assert.equal(result.kind, 'handoff');
  const archive = result.archive;
  const prefix = 'STUDIO-MEDIA-1\n';
  assert.equal(await archive.slice(0, prefix.length).text(), prefix);
  const size = new DataView(await archive.slice(prefix.length, prefix.length + 4).arrayBuffer()).getUint32(0);
  const start = prefix.length + 4;
  const raw = archive.slice(start, start + size);
  assert.equal(await digestHex(await raw.arrayBuffer()), result.manifestSha256);
  const manifest = JSON.parse(await raw.text());
  assert.doesNotMatch(await raw.text(), /private|local|\.mp4/i);
  assert.equal(manifest.format, 'studio-source-v1');
  assert.equal(manifest.size, blob.size);
  assert.equal(manifest.duration, 10800);
  assert.equal(manifest.chunks.length, 2);
  assert.equal(manifest.chunks[1], await digestHex(await blob.slice(-4).arrayBuffer()));
  assert.equal(await digestHex(await archive.slice(start + size).arrayBuffer()), await digestHex(await blob.arrayBuffer()));
  const abort = new AbortController();
  await assert.rejects(buildNotebookPackage({ ...original, signal: abort.signal, report: () => abort.abort() }), /abort/i);
  await assert.rejects(buildNotebookPackage({ ...original, file }), /16 GiB/);
});

test('incomplete, failed or cancelled preparation never yields a package and closes the reader', async () => {
  const reader = audio(1);
  await assert.rejects(buildNotebookPackage(request(), async () => reader), /duration changed/);
  assert.ok(reader.wasClosed());
  const broken = audio();
  broken.readWindow = async () => new Float32Array(10);
  await assert.rejects(buildNotebookPackage(request(), async () => broken), /complete audio/);
  assert.ok(broken.wasClosed());
  const oom = audio();
  oom.readWindow = async () => { throw new RangeError('out of memory'); };
  await assert.rejects(buildNotebookPackage(request(), async () => oom), /out of memory/);
  assert.ok(oom.wasClosed());
  const cancelled = audio(), abort = new AbortController();
  await assert.rejects(buildNotebookPackage({ ...request(), signal: abort.signal, report: () => abort.abort() }, async () => cancelled), /abort/i);
  assert.ok(cancelled.wasClosed());
  assert.deepEqual(Object.keys(transcriptProviders).sort(), ['browser', 'colab', 'openai']);
});

test('only the expected return artifact imports and a malformed return can be tried again', async () => {
  const { job } = request();
  const waiting = advanceTranscriptJob(job, { status: 'awaiting-import', manifestSha256: 'b'.repeat(64) });
  const data = {
    format: 'studio-words-v1', job: job.id, manifestSha256: waiting.manifestSha256,
    task: 'transcribe', model: 'tiny', device: 'cpu', language: 'tl', duration: asset.duration,
    words: [{ word: 'Kumusta', start: 0, end: 1, confidence: .9 }],
  };
  const encode = (patch = {}) => new Blob([JSON.stringify({ ...data, ...patch })]);
  await assert.rejects(readNotebookResult(job, file, encode()));
  await assert.rejects(readNotebookResult(waiting, { ...file, id: 'other' }, encode()));
  await assert.rejects(readNotebookResult(waiting, file, new Blob(['not-json'])), /valid JSON/);
  for (const patch of [{ job: 'other' }, { model: 'large' }, { manifestSha256: 'e'.repeat(64) },
    { device: 'cuda' }, { task: 'translate' }, { duration: 1.3 }, { words: [] },
    { words: [{ word: 'Oops', start: 0, end: 2 }] }]) {
    await assert.rejects(readNotebookResult(waiting, file, encode(patch)));
  }
  const metrics = { hardware: 'CPU', precision: 'int8', loadSeconds: .7, inferenceSeconds: 2.5 };
  for (const invalid of [null, {}, { ...metrics, precision: 'float16' },
    { ...metrics, hardware: 'GPU' }, { ...metrics, inferenceSeconds: -1 }]) {
    await assert.rejects(readNotebookResult(waiting, file, encode({ metrics: invalid })), /report/);
  }
  await assert.rejects(readNotebookResult({ ...waiting, config: { ...config, language: 'en' } }, file, encode()), /match/);
  const reported = await readNotebookResult(waiting, file, encode({ metrics }));
  assert.deepEqual(reported.transcript.notebook, metrics);
  const output = await readNotebookResult(waiting, file, encode());
  assert.equal(output.device, 'CPU');
  assert.equal(output.transcript.text, 'Kumusta');
  assert.deepEqual(output.transcript.words, data.words);
});

const timedJob = { id: crypto.randomUUID(), pricePerMinute: .006 };
const speech = { model: 'whisper-1', text: 'Welcome.', words: [{ word: 'Welcome.', start: .1, end: .9 }] };

test('the estimate ceiling is checked before paid requests', () => {
  const pricing = { ...config, provider: 'openai', estimateLimitCents: 36 } as const;
  const hour = { ...asset, duration: 3600 };
  assert.equal(createTranscriptJob(hour, pricing, null, .006).estimatedUsd, .36);
  assert.throws(() => createTranscriptJob(hour, { ...pricing, estimateLimitCents: 35 }, null, .006), /limit/);
  assert.throws(() => createTranscriptJob(hour, { ...pricing, estimateLimitCents: -1 }, null, .006), /limit/);
});

test('Studio estimates use the remaining allowance and round each started second up', () => {
  const capability = { available: true, pricePerMinute: .006, monthlyEstimate: { limitMicros: 10000, reservedMicros: 9700 } };
  assert.equal(exceedsStudioEstimate(capability, 3), false);
  assert.equal(exceedsStudioEstimate(capability, 3.01), true);
  assert.equal(exceedsStudioEstimate({ available: true, pricePerMinute: .006 }, 3600), false);
  assert.equal(exceedsStudioEstimate(null, 3600), false);
});

test('timed upload contains only audio and reuses its part ID after a pre-provider rate limit', async () => {
  const reader = audio();
  const ids: string[] = [];
  const result = await requestCloudRecordingTranscription(file, {
    timedJob, openReader: async () => reader,
    fetchImpl: async (url, options) => {
      assert.match(String(url), /transcriptions\/timed$/);
      const headers = new Headers(options?.headers);
      assert.equal(headers.get('X-File-Name'), 'speech.wav');
      assert.equal(headers.get('X-Studio-Audio-Consent'), 'whisper-1');
      assert.equal(headers.get('X-Studio-Audio-Rate'), '0.006');
      assert.equal(headers.get('Content-Type'), 'audio/wav');
      assert.equal((options?.body as Blob).size, 44 + asset.duration * 32000);
      ids.push(headers.get('X-Studio-Transcription-Request')!);
      return ids.length === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '.001' } }) : Response.json(speech);
    },
  });
  assert.deepEqual(ids, [timedJob.id + ':0', timedJob.id + ':0']);
  assert.equal(result.sourceFileName, file.fileName);
  assert.deepEqual(result.words, speech.words);
  assert.equal(reader.wasClosed(), true);
});

test('paid uploads do not auto-retry ambiguous failures, bad results, expired accounts or budgets', async () => {
  for (const fail of [
    () => { throw new TypeError('network disconnected'); },
    () => new Response('', { status: 401 }),
    () => new Response('', { status: 429, headers: { 'Retry-After': '300' } }),
    () => new Response('', { status: 502 }),
    () => Response.json({ ...speech, words: [] }),
    () => Response.json({ ...speech, model: 'gpt-transcribe' }),
    () => Response.json({ model: 'whisper-1', text: '', words: [] }),
  ]) {
    const reader = audio();
    let attempts = 0;
    await assert.rejects(requestCloudRecordingTranscription(file, {
      timedJob, openReader: async () => reader, fetchImpl: async () => { attempts++; return fail(); },
    }));
    assert.equal(attempts, 1);
    assert.ok(reader.wasClosed());
  }
});

test('aborting a timed upload cancels the request and releases local audio', async () => {
  const controller = new AbortController(), reader = audio();
  await assert.rejects(requestCloudRecordingTranscription(file, {
    timedJob, signal: controller.signal, openReader: async () => reader,
    fetchImpl: async (_url, options) => {
      controller.abort();
      assert.ok(options?.signal?.aborted);
      throw new DOMException('cancelled', 'AbortError');
    },
  }), /cancelled/);
  assert.ok(reader.wasClosed());
});
