/** Browser tests run against the real local client/server with an isolated
 * browser profile. The harness blocks external traffic and omits all secrets.
 * See docs/TESTING.md for optional CPU fixtures and the offline model cache. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { startHarness, createStudio, eventually, repoRoot } from './harness.mjs';

const enabled = process.env.VITE_TRANSCRIPT_WORKSPACE === 'true';
const speech = process.env.STUDIO_TEST_MEDIA;
const modelRoot = process.env.STUDIO_TEST_MODEL;
const python = process.env.STUDIO_TEST_PYTHON;
const cache = process.env.HF_HUB_CACHE;
const artifactDir = path.resolve(process.env.E2E_ARTIFACT_DIR || path.join(repoRoot, 'output/e2e'), 'transcript');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const importInput = page => page.locator('input[aria-label="Choose media to import"]');
const editor = page => page.getByRole('dialog', { name: 'Transcript editor' });
const player = page => editor(page).getByLabel('Original recording');
const sourceList = page => editor(page).getByRole('region', { name: 'Source transcript' });
const setup = page => editor(page).getByLabel('Process with');
const provider = (page, id) => setup(page).selectOption(id);

function tone() {
  const buffer = Buffer.alloc(32044);
  buffer.write('RIFF');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  [16, 1, 1, 16000, 32000, 2, 16].forEach((v, i) => {
    const position = [16, 20, 22, 24, 28, 32, 34][i];
    if ([0, 3, 4].includes(i)) buffer.writeUInt32LE(v, position);
    else buffer.writeUInt16LE(v, position);
  });
  buffer.write('data', 36);
  buffer.writeUInt32LE(32000, 40);
  for (let i = 0; i < 16000; i++) buffer.writeInt16LE(Math.round(4000 * Math.sin(i * Math.PI / 25)), 44 + 2 * i);
  return { name: 'Audio test.wav', mimeType: 'audio/wav', buffer };
}

async function opened(page, name) {
  const row = page.locator('.workspace-recording').filter({ hasText: name }).first();
  await row.locator('summary').waitFor();
  if (!await row.evaluate(el => el.open)) await row.locator('summary').click();
  return row;
}

async function reopen(page, name) {
  const row = await opened(page, name);
  await button(row, 'Edit transcript').click();
  await editor(page).waitFor();
}

async function readRecords(page) {
  return page.evaluate(async () => {
    const load = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await load(indexedDB.open('livestream-studio-recording-library'));
    try {
      const items = await load(db.transaction('transcript-projects').objectStore('transcript-projects').getAll());
      const sessions = await load(db.transaction('sessions').objectStore('sessions').getAll());
      return { sessions: sessions.map(s => ({ id: s.id, name: s.roomName, trackCount: s.files.length })),
        jobs: items.filter(s => s.operation === 'transcription'),
        projects: items.filter(s => s.transcript).map(s => ({ id: s.sourceId, revision: s.revision, words: s.transcript.words.length })) };
    } finally { db.close(); }
  });
}

async function advanced(page) {
  const menu = editor(page).locator('details').filter({ hasText: 'Processing options' });
  if (!await menu.evaluate(el => el.open)) await menu.locator('summary').click();
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(artifactDir, name + '.png'), animations: 'disabled' });
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll('dialog[open], dialog[open] .recording-transcript-editor__body, .tx-cues, .tx-setup, .tx-review, .tx-export')]
      .filter(n => n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 2).map(n => n.className));
  assert.deepEqual(overflow, [], 'Editor should fit horizontally');
}

async function saveDownload(page, control, name) {
  const wait = page.waitForEvent('download');
  await control.click();
  const download = await wait;
  const destination = path.join(artifactDir, name);
  assert.ok(download.suggestedFilename().endsWith(path.extname(name)));
  await download.saveAs(destination);
  assert.ok((await stat(destination)).size > 0);
  return destination;
}

async function prepareManual(page, original = false, silence = false) {
  await provider(page, 'colab');
  await editor(page).getByRole('combobox', { name: 'Send to Colab' }).selectOption(original ? 'source' : 'audio');
  await advanced(page);
  await editor(page).getByLabel('Whisper model').selectOption('tiny');
  await editor(page).getByLabel('Preferred runtime').selectOption('CPU');
  await editor(page).getByLabel('Spoken language').selectOption('en');
  if (silence) await editor(page).getByLabel('Detect silence').check();
  const start = button(page, 'Prepare Colab package');
  assert.ok(await start.isDisabled());
  await editor(page).getByRole('checkbox', { name: /permission to prepare/ }).check();
  await start.click();
  await button(page, original ? 'Download source package' : 'Download audio ZIP').waitFor();
}

async function withStudio(name, run, args = []) {
  const h = await startHarness({ artifactDir: path.join(artifactDir, name) });
  const ctx = await h.browser(name, { extraArgs: args });
  const cloudWrites = [];
  ctx.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/transcriptions')) cloudWrites.push(request.url());
  });
  const library = h.url + '/?view=recordings';
  try {
    await run(ctx, h, library);
    assert.deepEqual(h.pageErrors, []);
    assert.deepEqual(h.cspViolations, []);
    assert.deepEqual(cloudWrites, [], 'No media may leave the browser in these tests');
  } catch (error) {
    for (const [i, page] of ctx.pages().entries()) {
      if (page.isClosed()) continue;
      await page.screenshot({ path: path.join(artifactDir, name + '-failure-' + i + '.png'), timeout: 5000 }).catch(() => {});
      const problem = await page.locator('dialog[open] [role=alert], .workspace-alert').allTextContents().catch(() => []);
      if (problem.length) console.error('Visible errors', problem);
    }
    throw error;
  } finally { await h.close(); }
}

test('local import, denied paid provider, ZIP, pending import recovery and atomic deletion', {
  skip: !enabled && 'Build with VITE_TRANSCRIPT_WORKSPACE=true', timeout: 120_000,
}, () => withStudio('handoff', async (ctx, h, library) => {
  const page = await ctx.newPage();
  await page.goto(library);
  await importInput(page).setInputFiles({ name: 'broken.mp4', mimeType: 'video/mp4', buffer: Buffer.from('broken') });
  await page.locator('.workspace-alert').waitFor();
  await importInput(page).setInputFiles(tone());
  await setup(page).waitFor();
  assert.equal((await readRecords(page)).sessions.length, 1);
  assert.equal(await setup(page).inputValue(), 'colab');
  assert.equal(await editor(page).getByRole('combobox', { name: 'Send to Colab' }).inputValue(), 'source');
  assert.ok(await button(page, 'Prepare Colab package').isDisabled());
  await provider(page, 'openai');
  await editor(page).getByRole('alert').filter({ hasText: /OpenAI|sign in/i }).waitFor();
  assert.ok(await button(page, 'Generate transcript').isDisabled());
  await prepareManual(page);
  const zipPath = await saveDownload(page, button(page, 'Download audio ZIP'), 'tone.zip');
  const zip = await JSZip.loadAsync(await readFile(zipPath), { checkCRC32: true });
  const manifest = JSON.parse(await zip.file('manifest.json').async('text'));
  assert.equal(manifest.hardware, 'CPU');
  assert.equal(manifest.parts[0].frames, 16000);
  const notebook = await saveDownload(page, page.getByText('Download notebook', { exact: true }), 'studio-transcribe.ipynb');
  assert.deepEqual(await readFile(notebook), await readFile(path.join(repoRoot, 'client/public/studio-transcribe.ipynb')));
  await page.reload();
  await reopen(page, 'Audio test');
  const input = editor(page).locator('input[type=file]');
  await input.setInputFiles({ name: 'mismatch.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await editor(page).getByRole('alert').filter({ hasText: /does not match/ }).waitFor();
  assert.equal((await readRecords(page)).jobs[0].status, 'awaiting-import');
  await button(page, 'Cancel import').click();
  await setup(page).waitFor();
  assert.equal((await readRecords(page)).jobs[0].status, 'cancelled');
  await button(page, 'Close editor').click();
  const row = await opened(page, 'Audio test');
  page.once('dialog', prompt => prompt.accept());
  await button(row, 'Delete').click();
  await row.waitFor({ state: 'detached' });
  assert.deepEqual(await readRecords(page), { sessions: [], jobs: [], projects: [] });
}));

test('real Studio take through browser Whisper, synchronized review, save, reopen and subtitle exports', {
  skip: !(enabled && modelRoot && speech) && 'Set the synthetic speech and local Whisper fixture paths', timeout: 360_000,
}, async () => {
  const audio = path.resolve(speech, 'lesson.wav');
  await stat(audio);
  await withStudio('studio-draft', async (ctx, h, library) => {
    let modelTraffic = 0;
    const modelOrigin = 'https://huggingface.co/onnx-community/whisper-tiny_timestamped/resolve/main/';
    await ctx.route(modelOrigin + '**', async route => {
      const relative = new URL(route.request().url()).pathname.split('/resolve/main/')[1];
      if (!/^(?:[a-z_]+\.json|onnx\/[a-z_]+\.onnx)$/.test(relative)) return route.abort();
      const local = path.resolve(modelRoot, relative);
      const info = await stat(local).catch(() => null);
      if (!info) return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
      modelTraffic++;
      return route.fulfill({ path: local, contentType: relative.endsWith('json') ? 'application/json' : 'application/octet-stream',
        headers: { 'access-control-allow-origin': '*', 'content-length': String(info.size) } });
    });
    const title = 'Bible study · John 3';
    const { page } = await createStudio(ctx, { url: h.url, name: title, hostName: 'Studio Host' });
    await button(page, 'Start recording').click();
    await button(page, 'Stop recording').waitFor();
    await delay(21_000);
    await button(page, 'Stop recording').click();
    await button(page, 'Start recording').waitFor({ timeout: 90_000 });
    await eventually(async () => (await readRecords(page)).sessions.some(s => s.trackCount >= 2), {
      message: 'Studio did not save the recording in the local library',
    });
    await page.goto(library);
    const takeTitle = title + (process.env.STUDIO_TEST_TRACK === 'participant' ? ' - Studio Host' : ' - Program');
    await opened(page, takeTitle);
    await screenshot(page, '00-library');
    await reopen(page, takeTitle);
    await provider(page, 'browser');
    await advanced(page);
    await editor(page).getByLabel('Whisper model').selectOption('tiny');
    await editor(page).getByLabel('Hardware').selectOption('cpu');
    await editor(page).getByLabel('Spoken language').selectOption('en');
    await screenshot(page, '01-existing-recording');
    const started = Date.now();
    await button(page, 'Generate transcript').click();
    await Promise.race([
      sourceList(page).waitFor({ timeout: 150_000 }),
      editor(page).getByRole('alert').first().waitFor({ timeout: 150_000 }).then(() => {
        throw new Error('Browser transcription failed');
      }),
    ]);
    const inferenceMs = Date.now() - started;
    assert.ok(modelTraffic >= 2);
    const saved = await readRecords(page);
    assert.equal(saved.jobs[0].status, 'completed');
    assert.equal(saved.jobs[0].artifact.device, 'CPU');
    assert.ok(saved.projects[0].words >= 10);
    await reviewAndExport(page, takeTitle, saved, { inferenceMs, modelTraffic });
  }, ['--use-file-for-fake-audio-capture=' + audio]);
});

async function reviewAndExport(page, takeTitle, saved, { inferenceMs, modelTraffic, hosted = false }) {
  const original = (await sourceList(page).innerText()).toLowerCase();
  assert.match(original, /study|chapter|john|bible|neighbor/i);
  await eventually(async () => player(page).evaluate(p => p.readyState > 0));
  await screenshot(page, '02-original-transcript');
  if (!hosted && process.env.STUDIO_TEST_SAVE_TAKE === '1') {
    // An explicit local evidence option for the generated test recording.
    // Use the editor's own playback blob, never the input speech fixture.
    const wait = page.waitForEvent('download');
    await player(page).evaluate(media => {
      if (!media.currentSrc.startsWith('blob:')) throw new Error('Expected a local recording');
      const link = document.createElement('a');
      link.href = media.currentSrc;
      link.download = 'take';
      link.click();
    });
    const clip = await wait;
    const ext = path.extname(clip.suggestedFilename()) || '.bin';
    assert.match(ext, /^\.[a-z0-9]+$/i);
    await clip.saveAs(path.join(artifactDir, 'take' + ext));
  }
  const before = JSON.parse(await readFile(await saveDownloadAs(page, 'json', 'original'), 'utf8'));
  // Where possible, restore the spoken word 'three' instead of a numeral.
  const usable = before.cues.filter(c => c.start > .1 && c.end - c.start > .5);
  const numeral = before.words.findIndex((w, i) => /^3[.,]?$/u.test(w.word)
    && usable.some(c => c.first <= i && i <= c.last));
  const expected = usable.find(c => c.first <= numeral && numeral <= c.last)
    ?? usable.find(c => c.start > 1);
  assert.ok(expected);
  await sourceList(page).locator('.tx-cue').nth(before.cues.indexOf(expected)).click();
  await eventually(async () => Math.abs(await player(page).evaluate(p => p.currentTime) - expected.start) < .1);
  await player(page).evaluate(async p => { await p.play(); });
  await eventually(async () => await player(page).evaluate(p => p.currentTime) > expected.start + .25);
  await player(page).evaluate(p => { p.pause(); });
  assert.equal(await sourceList(page).locator('[aria-current=true]').count(), 1);
  const target = expected.first <= numeral && numeral <= expected.last ? numeral : expected.first;
  const previous = before.words[target].word;
  const correction = target === numeral ? previous.replace('3', 'three') : '[' + previous + ']';
  await editor(page).getByRole('group', { name: 'Choose word to correct' }).getByRole('button').nth(target - expected.first).click();
  assert.equal(await editor(page).getByLabel('Correct word').inputValue(), previous);
  await editor(page).getByLabel('Speaker for this passage').fill('Host');
  await editor(page).getByLabel('Correct word').fill(correction);
  await screenshot(page, '02-correction');
  await editor(page).getByLabel('Search transcript').fill('Host');
  assert.equal(await sourceList(page).locator('.tx-cue').count(), 1);
  await editor(page).getByLabel('Search transcript').fill('');
  await button(page, 'Close editor').click();
  await button(page, 'Keep editing').click();
  await button(page, 'Save edit').click();
  await page.getByText('Edit saved on this device', { exact: true }).waitFor();
  await page.reload();
  await reopen(page, takeTitle);
  await sourceList(page).getByText('Host ·', { exact: true }).first().waitFor();
  await screenshot(page, '03-saved-review');
  for (const format of ['srt', 'vtt', 'md', 'txt', 'json']) {
    const content = await readFile(await saveDownloadAs(page, format, 'reviewed'), 'utf8');
    assert.match(content, /Host/);
    if (format === 'srt') assert.match(content, /^1\n\d\d:\d\d:\d\d,\d{3} --> /);
    if (format === 'vtt') assert.match(content, /^WEBVTT\n\n/);
    if (format === 'json') {
      const after = JSON.parse(content);
      assert.equal(after.words[target].word, correction);
      assert.deepEqual(after.words.map(({ start, end }) => [start, end]), before.words.map(({ start, end }) => [start, end]));
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, '04-mobile');
  await page.setViewportSize({ width: 1024, height: 720 });
  await screenshot(page, '05-laptop');
  await button(page, 'Cuts & clips').click();
  await editor(page).locator('.transcript-cleanup').first().waitFor();
  await button(page, 'Transcript').click();
  await sourceList(page).waitFor();
  await writeFile(path.join(artifactDir, 'browser-evidence.json'), JSON.stringify({
    inferenceMs, modelTraffic, input: !hosted && process.env.STUDIO_TEST_TRACK === 'participant' ? 'participant' : 'program', hosted,
    edit: { index: target, original: previous, correction, start: before.words[target].start, end: before.words[target].end }, duration: saved.jobs[0].duration, artifact: saved.jobs[0].artifact,
    selectedTracks: saved.sessions.find(s => s.id === saved.jobs[0].projectId).trackCount,
    totalTracks: saved.sessions.reduce((n, s) => n + s.trackCount, 0), exports: ['srt', 'vtt', 'txt', 'md', 'json'],
  }, null, 2));
}

// Optional offline replay of a real owner-run synthetic round trip. The test
// restores only its original waiting job and verified source. No substitute
// provider, rewritten IDs, synthetic transcript or Google login is involved.
const hostedFixture = process.env.STUDIO_TEST_HOSTED_DIR;
if (hostedFixture) test('hosted GPU result replay, persistent edits and real downloads', {
  skip: !enabled && 'Build with VITE_TRANSCRIPT_WORKSPACE=true', timeout: 120_000,
}, () => withStudio('hosted-replay', async (ctx, h, library) => {
  const load = async name => readFile(path.join(hostedFixture, name));
  const job = JSON.parse(await load('job.json'));
  assert.equal(job.status, 'awaiting-import');
  assert.equal(job.config.notebookInput, 'source');
  assert.ok(job.bytes > 0 && job.bytes < 32 * 1024 ** 2, 'Small synthetic fixtures only');
  const evidence = JSON.parse(await load('studio-evidence.json'));
  const pack = await load('program.studio');
  const prefix = Buffer.from('STUDIO-MEDIA-1\n');
  assert.ok(pack.subarray(0, prefix.length).equals(prefix));
  const end = prefix.length + 4 + pack.readUInt32BE(prefix.length);
  const manifest = pack.subarray(prefix.length + 4, end);
  const data = JSON.parse(manifest);
  const media = pack.subarray(end);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(data.job, job.id);
  assert.equal(job.bytes, media.length);
  assert.equal(hash(manifest), job.manifestSha256);
  const step = 8 * 1024 ** 2;
  assert.deepEqual(data.chunks, Array.from({ length: Math.ceil(media.length / step) },
    (_, i) => hash(media.subarray(i * step, (i + 1) * step))));
  const raw = await load('studio-words.json');
  assert.equal(hash(raw), evidence.words.hash);
  const returned = JSON.parse(raw);
  assert.equal(returned.device, 'cuda');
  const page = await ctx.newPage();
  await page.goto(library);
  await importInput(page).waitFor({ state: 'attached' });
  const takeTitle = 'Bible study · Studio program';
  const upload = await page.evaluateHandle(() => document.body.appendChild(Object.assign(document.createElement('input'), { type: 'file', hidden: true })));
  await upload.asElement().setInputFiles({ name: 'take.mp4', mimeType: 'video/mp4', buffer: media });
  await upload.evaluate(async (input, { job, takeTitle }) => {
    const db = await new Promise((ok, fail) => {
      const request = indexedDB.open('livestream-studio-recording-library', 2);
      request.onsuccess = () => ok(request.result);
      request.onerror = () => fail(request.error);
    });
    try {
      const file = { id: job.sourceId, label: 'Program', fileName: 'take.mp4', type: 'video/mp4', size: job.bytes, kind: 'program' };
      await new Promise((ok, fail) => {
        const tx = db.transaction(['sessions', 'files', 'transcript-projects'], 'readwrite');
        tx.oncomplete = ok;
        tx.onabort = () => fail(tx.error);
        tx.objectStore('sessions').add({ id: job.projectId, roomName: takeTitle, createdAt: new Date(job.createdAt).toISOString(),
          trackCount: 1, totalBytes: job.bytes, files: [file], durationSeconds: job.duration, markers: [] });
        tx.objectStore('files').add({ ...file, sessionId: job.projectId, blob: input.files[0] });
        tx.objectStore('transcript-projects').add(job, ['transcription-job', job.projectId]);
      });
    } finally { db.close(); }
  }, { job, takeTitle });
  await page.reload();
  await opened(page, takeTitle);
  await screenshot(page, '00-library');
  await reopen(page, takeTitle);
  const picker = editor(page).locator('input[type=file]');
  await picker.waitFor({ state: 'attached' });
  await screenshot(page, '01-existing-recording');
  await picker.setInputFiles(path.join(hostedFixture, 'studio-words.json'));
  await sourceList(page).waitFor();
  const saved = await readRecords(page);
  assert.equal(saved.jobs[0].status, 'completed');
  assert.equal(saved.jobs[0].artifact.device, 'CUDA');
  assert.equal(saved.projects[0].words, returned.words.length);
  await editor(page).locator('details.tx-meta summary').click();
  assert.equal(returned.metrics.precision, 'float16');
  assert.equal(returned.metrics.hardware, evidence.device.accelerator);
  await editor(page).getByText('Reported by notebook · ' + evidence.device.accelerator + ' · float16', { exact: true }).waitFor();
  await reviewAndExport(page, takeTitle, saved, {
    inferenceMs: returned.metrics.inferenceSeconds * 1000, modelTraffic: 0, hosted: true,
  });
}));

async function saveDownloadAs(page, format, base) {
  await editor(page).getByLabel('Transcript export format').selectOption(format);
  return saveDownload(page, button(page, 'Download ' + format.toUpperCase()), base + '.' + format);
}

for (const originalMedia of [true, false]) test('actual MP4, WAV and MP3 in the library, offline Faster Whisper with ' +
  (originalMedia ? 'source media' : 'audio ZIP'), {
  skip: !(enabled && speech && python && cache) && 'Provide the offline Python model cache and synthetic media', timeout: 240_000,
}, () => withStudio(originalMedia ? 'notebook' : 'audio-only', async (ctx, h, library) => {
  const page = await ctx.newPage();
  await page.goto(library);
  for (const kind of ['mp3', 'wav', 'mp4']) {
    await importInput(page).setInputFiles(path.resolve(speech, 'lesson.' + kind));
    await setup(page).waitFor();
    await editor(page).getByRole('checkbox', { name: /permission to prepare/ }).waitFor();
    assert.ok(await button(page, 'Prepare Colab package').isDisabled());
    assert.equal(await editor(page).getByRole('combobox', { name: 'Recording track' }).count(), 0);
    const displayedDuration = (await editor(page).locator('.tx-hint').innerText()).split(' · ')[0];
    assert.match(displayedDuration, /^\d+:\d\d(?::\d\d)?$/);
    const summary = page.locator('.workspace-recording summary').first();
    assert.ok((await summary.innerText()).includes(' · ' + displayedDuration), 'Library and editor durations should agree');
    if (kind !== 'mp4') await button(page, 'Close editor').click();
  }
  assert.equal((await readRecords(page)).sessions.length, 3);
  await prepareManual(page, originalMedia);
  const file = originalMedia
    ? await saveDownload(page, button(page, 'Download source package'), 'speech.studio')
    : await saveDownload(page, button(page, 'Download audio ZIP'), 'speech.zip');
  const original = await readFile(path.resolve(speech, 'lesson.mp4'));
  const packageBytes = await readFile(file);
  if (originalMedia) assert.deepEqual(packageBytes.subarray(-original.length), original, 'Original media must be unchanged');
  else assert.ok(packageBytes.length < original.length);
  await screenshot(page, originalMedia ? '06-interactive-handoff' : '06-audio-handoff');
  await page.reload();
  await reopen(page, 'lesson');
  const dir = path.join(artifactDir, 'local-return-' + Date.now());
  await mkdir(dir, { recursive: true });
  await promisify(execFile)(python, [
    '-B', path.join(repoRoot, 'scripts/transcript-qa.py'), 'process', '--package', file,
    '--output-dir', dir, '--model-cache', cache,
  ], { timeout: 120_000 });
  const returned = path.join(dir, 'studio-words.json');
  const content = JSON.parse(await readFile(returned, 'utf8'));
  assert.equal(content.device, 'cpu');
  assert.equal(content.model, 'tiny');
  assert.ok(content.words.length > 10);
  await editor(page).locator('input[type=file]').setInputFiles(returned);
  await sourceList(page).waitFor();
  assert.match(await sourceList(page).innerText(), /study|chapter|john|bible|neighbor/i);
  await editor(page).locator('details.tx-meta summary').click();
  await editor(page).getByText('Reported by notebook · CPU · int8', { exact: true }).waitFor();
  const resultBase = originalMedia ? 'notebook' : 'audio-only';
  await screenshot(page, '07-' + resultBase + '-return');
  await saveDownloadAs(page, 'srt', resultBase);
  await saveDownloadAs(page, 'txt', resultBase);
  assert.equal((await readRecords(page)).jobs[0].status, 'completed');
  await writeFile(path.join(artifactDir, resultBase + '-evidence.json'), JSON.stringify({
    duration: content.duration, model: content.model, device: content.device, ...content.metrics, words: content.words.length,
  }, null, 2));
}));

// This exercises a complete three-hour file with sparse speech. It never
// allocates a runtime and is separate from the live capture release checks.
if (process.env.STUDIO_TEST_LONG === '1') test('three-hour media round trip preserves late speech and subtitle times', {
  skip: !(enabled && speech && python && cache) && 'Provide the local model cache and synthetic speech', timeout: 720_000,
}, () => withStudio('three-hour-import', async (ctx, h, library) => {
  const run = promisify(execFile);
  const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
  const dir = path.join(artifactDir, 'synthetic-long-' + Date.now());
  await mkdir(dir, { recursive: true });
  const loop = path.join(dir, 'ten-seconds.mp4');
  const video = path.join(dir, 'hour-markers.mp4');
  const marks = [5, 3605, 7205, 10780];
  const setup = ['-nostdin', '-v', 'error', '-n'];
  // Mux 324,000 actual packets, encoding the ten-second test pattern once.
  await run(ffmpeg, [...setup, '-f', 'lavfi', '-i', 'color=c=0x16485e:s=1280x720:r=30:d=10',
    '-vf', "drawbox=x=530:y=280:w=220:h=160:color=white:t=fill:enable='lt(t,0.2)'",
    '-an', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-g', '30', '-bf', '0', loop]);
  await run(ffmpeg, [...setup, '-stream_loop', '1079', '-i', loop, '-i', path.join(speech, 'lesson-16k.wav'),
    // Give the mixer an explicit three-hour base. With apad alone some FFmpeg
    // versions stop at the last voiced sample, several seconds before the video.
    '-filter_complex', 'anullsrc=r=16000:cl=mono:d=10800[base];'
      + marks.map((at, i) => '[1:a]atrim=0:16,adelay=' + at * 1000 + '[s' + i + ']').join(';')
      + ';[base][s0][s1][s2][s3]amix=inputs=5:duration=first:normalize=0[out]',
    '-map', '0:v:0', '-map', '[out]', '-t', '10800', '-c:v', 'copy', '-c:a', 'aac', '-threads:a', '1',
    '-b:a', '64k', '-movflags', '+faststart', video], { timeout: 180_000 });
  const page = await ctx.newPage();
  await page.goto(library);
  await importInput(page).setInputFiles(video);
  await editor(page).getByText(/3:00:00/).first().waitFor({ timeout: 120_000 });
  await prepareManual(page, true, true);
  const file = await saveDownload(page, button(page, 'Download source package'), 'hours.studio');
  const waiting = (await readRecords(page)).jobs[0];
  assert.equal(waiting.status, 'awaiting-import');
  assert.ok(Math.abs(waiting.duration - 10800) < .1);
  assert.equal(waiting.config.detectSilence, true);
  const elapsed = Date.now();
  await run(python, ['-B', path.join(repoRoot, 'scripts/transcript-qa.py'), 'process', '--package', file,
    '--output-dir', dir, '--model-cache', cache, '--threads', '2'], { timeout: 420_000 });
  const processingMs = Date.now() - elapsed;
  await page.reload();
  await reopen(page, 'hour-markers');
  const json = path.join(dir, 'studio-words.json');
  const output = JSON.parse(await readFile(json));
  assert.equal(output.device, 'cpu');
  await editor(page).locator('input[type=file]').setInputFiles(json);
  await sourceList(page).waitFor();
  const transcript = JSON.parse(await readFile(await saveDownloadAs(page, 'json', 'hours')));
  const positions = marks.map(at => {
    const passage = transcript.words.filter(w => w.start >= at - 1 && w.end <= at + 17);
    assert.match(passage.map(w => w.word).join(' '), /study|chapter|john|bible|neighbor/i);
    assert.ok(Math.abs(passage[0].start - at) < 1, 'Speech must retain its position within one second');
    return passage[0].start;
  });
  const late = transcript.cues.findIndex(c => c.start > 10780);
  assert.ok(late > 0);
  await sourceList(page).locator('.tx-cue').nth(late).click();
  await eventually(async () => Math.abs(await player(page).evaluate(p => p.currentTime) - transcript.cues[late].start) < .1);
  const subtitles = await readFile(await saveDownloadAs(page, 'srt', 'hours'), 'utf8');
  for (const stamp of ['00:00:', '01:00:', '02:00:', '02:59:']) assert.ok(subtitles.includes(stamp));
  await screenshot(page, '08-hours');
  await writeFile(path.join(artifactDir, 'hours-evidence.json'), JSON.stringify({
    bytes: (await stat(video)).size, seconds: output.duration, processingMs, ...output.metrics,
    words: transcript.words.length, cues: transcript.cues.length, signals: marks, positions,
  }, null, 2));
}));

test('real blocked model download, cancellation, interrupted task recovery and cross-tab exclusion', {
  skip: !enabled && 'Build with VITE_TRANSCRIPT_WORKSPACE=true', timeout: 150_000,
}, () => withStudio('recovery', async (ctx, h, library) => {
  const page = await ctx.newPage();
  await page.goto(library);
  await importInput(page).setInputFiles(tone());
  await setup(page).waitFor();
  await provider(page, 'browser');
  await advanced(page);
  await editor(page).getByLabel('Whisper model').selectOption('tiny');
  await editor(page).getByLabel('Hardware').selectOption('cpu');
  await button(page, 'Generate transcript').click();
  await button(page, 'Retry transcription').waitFor({ timeout: 60_000 });
  assert.equal((await readRecords(page)).jobs[0].status, 'failed');
  const gate = Promise.withResolvers();
  const requests = [];
  await ctx.route('https://huggingface.co/**', async route => {
    requests.push(route.request().url());
    await gate.promise;
    await route.abort().catch(() => {});
  });
  try {
    await button(page, 'Retry transcription').click();
    await eventually(() => requests.length > 0);
    const second = await ctx.newPage();
    await second.goto(library);
    await reopen(second, 'Audio test');
    await editor(second).getByRole('alert').filter({ hasText: 'another tab' }).waitFor();
    await second.close();
    await button(editor(page), 'Cancel').click();
    await button(page, 'Retry transcription').waitFor();
    assert.equal((await readRecords(page)).jobs[0].status, 'cancelled');
    const count = requests.length;
    await button(page, 'Retry transcription').click();
    await eventually(() => requests.length > count);
    await page.reload();
    await reopen(page, 'Audio test');
    await editor(page).getByText(/Processing was interrupted/).waitFor();
    const items = await readRecords(page);
    assert.equal(items.sessions.length, 1);
    assert.equal(items.projects.length, 0);
    assert.equal(items.jobs[0].status, 'interrupted');
    assert.equal(items.jobs[0].retries, 2);
  } finally { gate.resolve(); }
}));
