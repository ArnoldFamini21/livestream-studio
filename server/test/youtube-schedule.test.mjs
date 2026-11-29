import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { roomRouter } from '../dist/routes/rooms.js';
import { configureRoomSnapshotStore, createRoom, getRooms, restoreRoomSnapshots } from '../dist/services/signaling.js';

test('host schedules one YouTube event, retries after persistence failure, and edits the original watch link', async t => {
  const fetchServer = globalThis.fetch;
  const started = new Date(Date.now() + 3600_000).toISOString();
  const changed = new Date(Date.now() + 7200_000).toISOString();
  const { room, hostToken } = createRoom('Show', 'Host', { status: 'scheduled', scheduledFor: started, creatorIp: '127.0.0.46' });
  const app = express();
  app.use(express.json());
  app.use('/rooms', roomRouter);
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => new Promise(resolve => http.close(resolve)));
  const base = `http://127.0.0.1:${http.address().port}/rooms/${room.id}`;
  const key = 'test-ephemeral-google-token';
  const hostHeaders = { 'x-host-token': hostToken, Authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const save = (scheduledFor, expectedScheduledFor = started, headers = hostHeaders, expectedChannelId = 'UCcorrect') => fetchServer(base + '/youtube-schedule', {
    method: 'POST', headers, body: JSON.stringify({ scheduledFor, expectedScheduledFor, privacyStatus: 'unlisted', expectedChannelId }),
  });
  let saveFailed = false;
  let latest;
  configureRoomSnapshotStore({ async saveRoomSnapshot(snapshot) {
    if (!saveFailed) { saveFailed = true; throw new Error('Temporary save failure'); }
    latest = snapshot;
  } });
  t.after(() => configureRoomSnapshotStore(null));
  const requests = [];
  let release;
  let startedRequest;
  const reachedProvider = new Promise(resolve => { startedRequest = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const provider = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'www.googleapis.com');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${key}`);
    if (url.pathname.endsWith('/channels')) return Response.json({ items: [{ id: 'UCcorrect', snippet: { title: 'Studio Events', customUrl: '@studioevents' } }] });
    requests.push(init.method);
    if (init.method === 'GET') return Response.json({ items: [{ id: 'abc', snippet: { description: 'From owner' } }] });
    if (init.method === 'PUT') { assert.equal(JSON.parse(init.body).id, 'abc'); return Response.json({ id: 'abc' }); }
    if (url.pathname.endsWith('/liveBroadcasts')) {
      startedRequest(); await hold;
      assert.equal(JSON.parse(init.body).snippet.scheduledStartTime, started);
      return Response.json({ id: 'abc', snippet: { title: 'Show' } });
    }
    if (url.pathname.endsWith('/liveStreams')) return Response.json({ id: 'stream', cdn: { ingestionInfo: { streamName: 'private-stream-key', ingestionAddress: 'rtmp://example.test/ingest' } } });
    return Response.json({ id: 'abc' });
  };
  globalThis.fetch = provider;
  t.after(() => { globalThis.fetch = fetchServer; });
  assert.equal((await save(started, started, { ...hostHeaders, 'x-host-token': 'invalid' })).status, 403);
  assert.equal((await fetchServer(base + '/youtube-schedule')).status, 403);
  assert.equal((await save(started, started, hostHeaders, '')).status, 400);
  assert.equal((await save(started, started, hostHeaders, 'UCwrong')).status, 409);
  assert.deepEqual(requests, [], 'a mistaken Brand Account must never create a remote broadcast');
  const first = save(started);
  await reachedProvider;
  assert.equal((await save(started)).status, 409, 'concurrent setup must not create a second event');
  release();
  assert.equal((await first).status, 502);
  assert.deepEqual(await (await save(started)).json(), { title: 'Show', broadcastId: 'abc', scheduledFor: started });
  assert.deepEqual(requests, ['POST', 'POST', 'POST']);
  assert.equal(latest.sessionState.youtubeBroadcastId, 'abc');
  assert.ok(!JSON.stringify(latest).includes('private-stream-key'));
  assert.ok(!JSON.stringify(latest).includes(key));
  getRooms().delete(room.id);
  assert.equal(restoreRoomSnapshots([latest]), 1);
  assert.deepEqual(await (await save(changed)).json(), { title: 'Show', broadcastId: 'abc', scheduledFor: changed });
  assert.equal((await save(changed)).status, 200);
  assert.equal((await save(new Date(Date.now() + 10800_000).toISOString(), started)).status, 409);
  assert.deepEqual(requests, ['POST', 'POST', 'POST', 'GET', 'PUT']);
  assert.equal((await (await fetchServer(base)).json()).scheduledFor, changed);
  assert.equal((await fetchServer(base)).headers.get('content-type').includes('json'), true);
  assert.ok(!(await (await fetchServer(base)).text()).includes('abc'), 'unlisted broadcast id is private to the host');
});
