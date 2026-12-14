import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { configureAccountAuthStore } from '../dist/routes/auth.js';
import { PostgresAccountAuthStore, registerAccount } from '../dist/services/accountAuth.js';
import { createTranscriptBudget, estimateReservation, parseEstimateLimit, PostgresTranscriptBudget } from '../dist/services/transcriptBudget.js';
import { createTranscriptComputeRouter } from '../dist/routes/transcriptCompute.js';
import { AiUsageGuard } from '../dist/services/aiAccess.js';
import {
  transcriptionCapabilities, TranscriptionRequests, workspaceAudioDuration,
} from '../dist/services/transcriptCompute.js';
import { createOpenAITranscription } from '../dist/services/transcription.js';

const owner = { email: 'owner@example.invalid', id: 'owner' };
const config = {
  OPENAI_TRANSCRIPT_WORKSPACE: 'true',
  OPENAI_ALLOWED_ACCOUNT_EMAILS: owner.email,
  OPENAI_TRANSCRIPT_OWNER_ID: owner.id,
  OPENAI_API_KEY: 'unit-test-only',
};
const timed = { model: 'whisper-1', pricePerMinute: .006 };
const check = { model: 'gpt-transcribe', pricePerMinute: .0045 };
const beforeRetirement = Date.parse('2026-12-14T00:00:00Z');

function wav(seconds = 1) {
  const audio = Buffer.alloc(44 + seconds * 32000);
  audio.write('RIFF');
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  return audio;
}

function consent(model = timed) {
  return {
    'Content-Type': 'audio/wav', 'X-Studio-Audio-Consent': model.model,
    'X-Studio-Audio-Rate': String(model.pricePerMinute),
    'X-Studio-Transcription-Request': randomUUID() + ':0',
  };
}

describe('transcript compute boundaries', () => {
  it('advertises only enabled models and retires timed uploads independently', () => {
    assert.deepEqual(transcriptionCapabilities({}, beforeRetirement), { timed: null, check: null });
    assert.deepEqual(transcriptionCapabilities({ OPENAI_API_KEY: 'test' }, beforeRetirement), { timed: null, check: null });
    assert.deepEqual(transcriptionCapabilities(config, beforeRetirement), { timed, check });
    assert.deepEqual(transcriptionCapabilities({ ...config, OPENAI_TRANSCRIPTION_MODEL: 'other' }, beforeRetirement), { timed: null, check });
    assert.deepEqual(transcriptionCapabilities(config, Date.parse('2027-02-26T00:00:00Z')), { timed: null, check });
  });

  it('bounds duration from canonical PCM samples and rejects changed headers', () => {
    assert.equal(workspaceAudioDuration(wav(.25), 30), .25);
    for (const bytes of [null, 'data', Buffer.alloc(128), wav(0), wav(31), wav().subarray(1)]) {
      assert.equal(workspaceAudioDuration(bytes, 30), null);
    }
    for (const offset of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
      const bytes = wav();
      bytes[offset] ^= 1;
      assert.equal(workspaceAudioDuration(bytes, 30), null);
    }
  });

  it('reserves each part once per account even after a disconnect, then expires it', () => {
    const seen = new TranscriptionRequests();
    const id = randomUUID();
    for (const bad of ['', 'bad:1', id + ':1000', id]) assert.equal(seen.claim('a', bad, 0), false);
    assert.equal(seen.claim('a', id + ':0', 0), true);
    assert.equal(seen.claim('a', id + ':0', 1000), false);
    assert.equal(seen.claim('b', id + ':0', 1000), true);
    assert.equal(seen.claim('a', id + ':1', 1000), true);
    assert.equal(seen.claim('a', id + ':0', 14_400_000), true);
  });

  it('preserves overlapping source words, accepts explicit silence and rejects malformed results', async () => {
    const perform = data => createOpenAITranscription({
      apiKey: 'test', buffer: wav(), mimeType: 'audio/wav', fileName: 'speech.wav', verbatim: true,
      fetchImpl: async (_url, init) => {
        assert.equal(init.body.has('prompt'), false);
        return Response.json(data);
      },
    });
    const words = [{ word: 'We', start: .02, end: .34 }, { word: 'read', start: .3, end: .9 }];
    assert.deepEqual((await perform({ text: 'We read', words })).words, words);
    assert.deepEqual((await perform({ text: '', words: [] })).words, []);
    for (const bad of [{}, { text: 'ok', words: [{ word: 'a', start: 0, end: 40 }] },
      { text: 'ok', words: words.toReversed() }, { text: 'ok', words: [null] }]) {
      await assert.rejects(perform(bad));
    }
  });
});

describe('real HTTP and access middleware with a stubbed account session and OpenAI transport', () => {
  let server, url, env, user, calls, handle;
  const post = (headers, path = 'timed', body = wav(), signal) =>
    fetch(url + path, { method: 'POST', headers, body, signal });
  beforeEach(async t => {
    t.mock.timers.enable({ apis: ['Date'], now: beforeRetirement });
    env = { ...config };
    user = owner;
    calls = [];
    handle = async input => ({ model: input.model, text: 'Word', ...(input.model === 'whisper-1'
      ? { words: [{ word: 'Word', start: 0, end: .5 }] } : {}) });
    const app = express();
    app.use('/api/transcriptions', createTranscriptComputeRouter((_req, _res, next) => next(), {
      env, guard: new AiUsageGuard({ maxConcurrent: 1, actorHourlyBudget: 12 }),
      resolveAccountUser: async () => user,
      transcribe: async input => { calls.push(input); return handle(input); },
    }));
    app.use((err, req, res, next) => res.sendStatus(err.status ?? 500));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = 'http://127.0.0.1:' + server.address().port + '/api/transcriptions/';
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  it('denies unconfigured, expired, unauthorized, and anonymously enabled callers', async () => {
    env.OPENAI_TRANSCRIPT_WORKSPACE = 'false';
    assert.equal((await post(consent())).status, 503);
    Object.assign(env, config);
    user = null;
    assert.equal((await post(consent())).status, 401);
    assert.equal((await fetch(url + 'capabilities')).status, 401);
    user = { id: 'other', email: 'other@example.invalid' };
    assert.equal((await post(consent())).status, 403);
    user = { ...owner, id: 'different-id' };
    assert.equal((await post(consent())).status, 403);
    user = owner;
    delete env.OPENAI_TRANSCRIPT_OWNER_ID;
    assert.equal((await fetch(url + 'capabilities')).status, 403);
    assert.equal((await post(consent())).status, 403);
    env.OPENAI_TRANSCRIPT_OWNER_ID = owner.id;
    delete env.OPENAI_ALLOWED_ACCOUNT_EMAILS;
    env.OPENAI_ALLOW_ANONYMOUS = 'true';
    assert.equal((await post(consent())).status, 403);
    assert.equal(calls.length, 0);
  });

  it('fails closed if a monthly estimate limit is configured without storage', async () => {
    env.OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD = '8.50';
    assert.equal((await fetch(url + 'capabilities')).status, 503);
    assert.equal((await post(consent())).status, 503);
    assert.equal(calls.length, 0);
  });

  it('does not spend the request budget on discovery and binds consent to price, format and model', async () => {
    for (let i = 0; i < 15; i++) {
      const info = await fetch(url + 'capabilities');
      assert.match(info.headers.get('cache-control'), /no-store/);
      assert.deepEqual(await info.json(), { timed, check });
    }
    for (const headers of [{}, consent(check), { ...consent(), 'X-Studio-Audio-Rate': '.002' },
      { ...consent(), 'Content-Type': 'video/mp4' }]) assert.equal((await post(headers)).status, 400);
    assert.equal((await post(consent(), 'timed', Buffer.alloc(50))).status, 400);
    assert.equal((await post(consent(check), 'check', wav(31))).status, 413);
    assert.equal(calls.length, 0);
    const headers = { ...consent(), 'X-File-Name': 'private.mp4', 'X-Transcription-Language': 'tl-PH' };
    assert.equal((await post(headers)).status, 200);
    assert.equal((await post(headers)).status, 409);
    assert.equal((await post(consent(check), 'check')).status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].fileName, 'speech.wav');
    assert.equal(calls[0].language, 'tl');
    assert.equal(calls[0].verbatim, true);
    assert.equal(calls[1].model, 'gpt-transcribe');
  });

  it('withholds upstream errors and prevents automatic repeats of ambiguous requests', async () => {
    handle = async () => { throw new Error('Private upstream payload'); };
    const headers = consent();
    const out = await post(headers);
    assert.equal(out.status, 502);
    assert.doesNotMatch(await out.text(), /Private upstream|unit-test-only/);
    assert.equal((await post(headers)).status, 409);
    handle = async () => ({ model: 'whisper-1', text: 'Missing timing' });
    assert.equal((await post(consent())).status, 422);
    assert.equal(calls.length, 2);
  });

  it('aborts the transport on disconnect and releases the single active slot', { timeout: 5000 }, async () => {
    const starting = Promise.withResolvers(), stopped = Promise.withResolvers();
    handle = ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true });
      starting.resolve();
    });
    const client = new AbortController();
    const first = post(consent(), 'timed', wav(), client.signal);
    await starting.promise;
    const busy = await post(consent());
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get('retry-after'), '5');
    client.abort();
    await assert.rejects(first, /abort/i);
    await stopped.promise;
    handle = async () => ({ model: 'gpt-transcribe', text: 'Word' });
    assert.equal((await post(consent(check), 'check')).status, 200);
  });
});

describe('monthly Studio estimate reservations', () => {
  it('accepts explicit dollar and cent limits without silently rounding invalid input', () => {
    assert.equal(parseEstimateLimit('0'), 0);
    assert.equal(parseEstimateLimit('100'), 100000000);
    assert.equal(parseEstimateLimit('8.5'), 8500000);
    assert.equal(parseEstimateLimit('0.01'), 10000);
    for (const invalid of ['', '.2', '1e2', '1,000', '-1', '1.234', 'abc', '8888888888888']) {
      assert.equal(parseEstimateLimit(invalid), null);
    }
    assert.equal(estimateReservation(.01, check.pricePerMinute), 75);
    assert.equal(estimateReservation(600, timed.pricePerMinute), 60000);
    assert.throws(() => estimateReservation(601, timed.pricePerMinute));
    assert.throws(() => estimateReservation(3, NaN));
    assert.equal(createTranscriptBudget({ ...config, OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD: '1' }), undefined);
  });

  const connectionString = process.env.STUDIO_TEST_DATABASE_URL;
  it('charges at most the cap across real concurrent database connections and restarts', {
    skip: connectionString ? false : 'STUDIO_TEST_DATABASE_URL is not set',
  }, async t => {
    const db = new pg.Pool({ connectionString });
    const schema = 'test_transcript_' + randomUUID().replaceAll('-', '');
    await db.query('CREATE SCHEMA ' + schema);
    const connect = () => new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    const account = new PostgresAccountAuthStore(connect());
    const ledger = () => new PostgresTranscriptBudget(connect(), 10000);
    const one = ledger(), two = ledger();
    let restarted;
    t.after(async () => {
      configureAccountAuthStore(null);
      await Promise.all([one.close(), account.close(), restarted?.close()]);
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
      await db.end();
    });

    await account.init();
    configureAccountAuthStore(account);
    const session = await registerAccount(account, { ...owner, name: 'Test owner', password: randomUUID() });
    const id = randomUUID() + ':0';
    try {
      const claims = await Promise.all([one, two].map(b => b.reserve('owner', id, 10, .006)));
      assert.deepEqual(claims.sort(), ['duplicate', 'reserved']);
      const more = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? one : two).reserve('owner', randomUUID() + ':0', 10, .006)));
      assert.equal(more.filter(x => x === 'reserved').length, 9);
      assert.equal(more.filter(x => x === 'exceeded').length, 11);
      assert.deepEqual(await one.summary(), { limitMicros: 10000, reservedMicros: 10000 });
    } finally { await two.close(); }

    restarted = ledger();
    assert.equal(await restarted.reserve('owner', id, 10, .006), 'duplicate');
    assert.equal(await restarted.reserve('owner', randomUUID() + ':0', 1, .0045), 'exceeded');
    // A new month resets the estimate. Keep recent request hashes for replay protection.
    await db.query('UPDATE ' + schema + ".studio_transcript_reservations SET billing_month = (billing_month - interval '1 month')::date");
    assert.equal((await restarted.summary()).reservedMicros, 0);
    assert.equal(await restarted.reserve('owner', id, 10, .006), 'duplicate');

    const app = express();
    let sent = 0;
    app.use(createTranscriptComputeRouter((_req, _res, next) => next(), {
      budget: restarted, env: { ...config, OPENAI_TRANSCRIPT_OWNER_ID: session.user.id, OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD: '0.01' },
      transcribe: async () => { sent++; throw new Error('Transport interrupted after reservation'); },
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const headers = { Authorization: 'Bearer ' + session.session.token };
    const part = { ...headers, ...consent(check) };
    const upload = (h, seconds) => fetch(url + '/check', { method: 'POST', headers: h, body: wav(seconds) });
    try {
      assert.equal((await fetch(url + '/capabilities')).status, 401);
      assert.equal((await upload(part, 20)).status, 502);
      assert.equal((await upload(part, 20)).status, 409);
      const status = await (await fetch(url + '/capabilities', { headers })).json();
      assert.deepEqual(status.monthlyEstimate, { limitMicros: 10000, reservedMicros: 1500 });
      assert.equal(await one.reserve('owner', randomUUID() + ':0', 85, .006), 'reserved');
      assert.equal((await upload({ ...headers, ...consent(check) }, 1)).status, 403);
      assert.equal(sent, 1);
      const rows = await db.query('SELECT * FROM ' + schema + '.studio_transcript_reservations');
      assert.ok(rows.rows.every(row => row.request_hash.length === 32));
      assert.deepEqual(Object.keys(rows.rows[0]).sort(), ['billing_month', 'micros', 'request_hash']);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});
