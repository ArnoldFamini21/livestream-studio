import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { matchRecordingPrefix, observeSoakInterruption } from '../e2e/recording-soak-interruption.mjs';

test('a guest error ends the long duration wait promptly and concurrent errors share one host Stop', async () => {
  const reports = [];
  let clicks = 0;
  const cut = Promise.withResolvers();
  const gate = observeSoakInterruption(() => { clicks++; return cut.promise; }, fault => reports.push(fault));
  const waiting = gate.waitForDuration(new Promise(() => {}));
  gate.interrupt('Guest A: encoder failed');
  gate.interrupt('Guest B: encoder failed');
  await waiting;
  assert.equal(clicks, 1);
  assert.deepEqual(reports, ['Guest A: encoder failed', 'Guest B: encoder failed']);
  const finish = gate.stop();
  cut.resolve('stopped');
  assert.equal(await finish, 'stopped');
  assert.equal(clicks, 1);
});

test('a healthy take waits for the requested duration, then the caller stops it once', async () => {
  const duration = Promise.withResolvers();
  let clicked = false;
  const gate = observeSoakInterruption(() => { clicked = true; }, assert.fail);
  const waiting = gate.waitForDuration(duration.promise);
  duration.resolve('full duration');
  assert.equal(await waiting, 'full duration');
  assert.equal(clicked, false);
  await gate.stop();
  assert.equal(clicked, true);
});

test('failure evidence distinguishes complete, truncated, partially verified, and corrupt output', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'soak-prefix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'guest.mp4');
  const sha = text => createHash('sha256').update(text).digest('hex');
  const source = { name: 'Guest B', id: 1, bytes: 6, chunks: 2, flushed: true, chunkChecksums: [
    { bytes: 3, sha256: sha('abc') }, { bytes: 3, sha256: sha('def') },
  ] };
  async function inspect(contents, candidate = source) {
    await writeFile(file, contents);
    return matchRecordingPrefix(file, contents.length, [candidate]);
  }
  assert.equal((await inspect('abcdef')).complete, true);
  assert.equal((await inspect('abcdef', { ...source, flushed: false })).complete, false);
  assert.deepEqual(await inspect('abcXY'), {
    participant: 'Guest B', recorder: 1, sourceBytes: 6, verifiedBytes: 3, prefixSha256: sha('abc'), complete: false,
  });
  assert.equal((await inspect('abc')).complete, false);
  const wrongFirst = await inspect('axcdef');
  assert.equal(wrongFirst.verifiedBytes, 0);
  assert.equal(wrongFirst.prefixSha256, null);
  assert.equal(wrongFirst.firstMismatch.offset, 0);
  assert.equal(wrongFirst.matchedChunks, 1);
  assert.equal(await inspect('ab'), null);
  const chunks = ['abc', 'defg', 'hi', 'jk', 'lmn'];
  const damaged = await inspect('abcxyzw!!jklmn', {
    ...source, bytes: 14, chunks: chunks.length, chunkChecksums: chunks.map(chunk => ({ bytes: chunk.length, sha256: sha(chunk) })),
  });
  assert.equal(damaged.complete, false);
  assert.equal(damaged.verifiedBytes, 3);
  assert.equal(damaged.prefixSha256, sha('abc'));
  assert.equal(damaged.matchedChunks, 3);
  assert.equal(damaged.mismatchedChunks, 2);
  assert.deepEqual(damaged.firstMismatch, { index: 1, offset: 3, bytes: 4, expected: sha('defg'), actual: sha('xyzw') });
  assert.deepEqual(damaged.mismatchRanges, [{ firstIndex: 1, lastIndex: 2, offset: 3, endOffset: 9 }]);
});
