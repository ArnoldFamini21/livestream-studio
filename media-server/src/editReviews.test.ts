import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { EditReview, ManagedEditReview } from '@studio/shared';
import { getLiveStreamTokenSecret, signLiveStreamToken } from './auth.js';
import { createEditReviewHandler } from './editReviews.js';
import { listen, startObjectStore } from './fixtures/privateObjectStore.js';

test('only a scoped review link opens the edited media, concurrent timestamped comments persist and revocation removes the copy', async t => {
  const storage = await startObjectStore();
  t.after(storage.server.close);
  const handler = createEditReviewHandler({
    env: storage.env, applyCors: () => true,
    writeJson: (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)),
    readBody: async req => { const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); },
  });
  const media = await listen((req, res) => { void handler(req, res, new URL(req.url || '/', 'http://test')); });
  t.after(media.close);
  const access = (roomId: string) => signLiveStreamToken({
    v: 1, roomId, role: 'host', nonce: 'test', exp: Date.now() + 10 * 60_000, participantId: 'host',
  }, getLiveStreamTokenSecret(storage.env)!);
  const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
  const manage = media.url + '/edit-reviews/manage/take-1';
  const host = auth(access('one'));
  const headers = { ...host, 'Content-Type': 'video/mp4', 'X-File-Name': 'Episode.mp4' };
  const bytes = Buffer.from('0000ftypisomtest');
  const create = () => fetch(manage + '?durationMs=8500', { method: 'POST', headers, body: bytes });
  assert.equal((await fetch(manage)).status, 401);
  assert.equal(await (await fetch(manage, { headers: host })).json(), null);
  const upload = request(manage + '?durationMs=8500', { method: 'POST', headers: { ...headers, 'Content-Length': bytes.length } });
  t.after(() => upload.destroy());
  const uploaded = new Promise<Response>((resolve, reject) => {
    upload.on('error', reject);
    upload.on('response', async response => {
      const parts = [];
      for await (const part of response) parts.push(Buffer.from(part));
      resolve(new Response(Buffer.concat(parts), { status: response.statusCode }));
    });
  });
  upload.write(bytes.subarray(0, 4));
  let pending = 200;
  for (let i = 0; i < 100 && pending === 200; i++) {
    pending = (await fetch(manage, { headers: host })).status;
    if (pending === 200) await delay(10);
  }
  upload.end(bytes.subarray(4));
  const created = await uploaded;
  assert.equal(pending, 409, 'a second tab cannot treat an in-progress review as gone');
  assert.equal(created.status, 201, await created.clone().text());
  const owner = await created.json() as ManagedEditReview;
  const view = media.url + '/edit-reviews/' + owner.id;
  const guest = auth(owner.access);
  assert.equal((await fetch(view)).status, 404);
  assert.equal((await fetch(manage, { headers: guest })).status, 401);
  assert.equal((await fetch(manage, { headers: auth(access('two')) })).status, 200);
  assert.equal(await (await fetch(manage, { headers: auth(access('two')) })).json(), null);
  const shared = await (await fetch(view, { headers: guest })).json() as EditReview;
  assert.equal(shared.title, 'Episode.mp4');
  assert.equal('access' in shared, false);
  assert.deepEqual(Buffer.from(await (await fetch(shared.playbackUrl)).arrayBuffer()), bytes);
  const unsigned = new URL(shared.playbackUrl);
  unsigned.search = '';
  assert.equal((await fetch(unsigned)).status, 403);
  const note = (text: string, atMs: number) => ({ id: randomUUID(), name: 'Reviewer', text, atMs });
  const send = (body: ReturnType<typeof note>) => fetch(view + '/comments', {
    method: 'POST', headers: { ...guest, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const first = note('Hold this shot.', 1500);
  const second = note('Keep this pause.', 3250);
  assert.deepEqual((await Promise.all([send(first), send(second), send(first)])).map(r => r.status), [200, 200, 200]);
  assert.equal((await send(note('Past the end.', 8501))).status, 400);
  const feedback = await (await fetch(manage, { headers: host })).json() as ManagedEditReview;
  assert.deepEqual(feedback.comments.sort((a, b) => a.atMs - b.atMs), [first, second]);
  assert.equal((await create()).status, 409);
  storage.interruptNextDelete();
  assert.equal((await fetch(manage + '?version=' + owner.version, { method: 'DELETE', headers: host })).status, 502);
  assert.equal((await fetch(view, { headers: guest })).status, 404);
  storage.interruptNextDelete();
  assert.equal((await fetch(manage, { headers: host })).status, 502);
  assert.equal(await (await fetch(manage, { headers: host })).json(), null);
  assert.equal((await fetch(shared.playbackUrl)).status, 404);
  const deleted = [...storage.files].find(([name]) => name.endsWith('/review.json'))?.[1];
  assert.ok(deleted);
  assert.equal(JSON.parse(deleted.bytes.toString()).title, '');
  assert.deepEqual(JSON.parse(deleted.bytes.toString()).comments, []);
  assert.equal((await fetch(manage + '?version=' + owner.version, { method: 'DELETE', headers: host })).status, 204);
  assert.equal((await send(first)).status, 404);
  const recreated = await create();
  assert.equal(recreated.status, 201, await recreated.clone().text());
  const next = await recreated.json() as ManagedEditReview;
  assert.notEqual(next.access, owner.access);
  assert.equal((await fetch(view, { headers: guest })).status, 404);
  assert.equal((await fetch(manage + '?version=' + owner.version, { method: 'DELETE', headers: host })).status, 409);
});
