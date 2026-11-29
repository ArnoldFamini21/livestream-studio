import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { beginClipUpload, ClipUploadSessionExpired, getClipPostIssue, getPublishingChannel, transferClip } from '../src/utils/youtubeClipPublish.ts';
import { createGoogleTokenAuthorizer } from '../src/utils/googleOAuth.ts';

const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fixture';
const token = 'unit-test';
const blob = new Blob(['0123456789'], { type: 'video/webm;codecs=vp9' });
const post = { title: '  Opening clip ', description: 'Intro', privacy: 'unlisted' as const };
const success = () => Response.json({ id: 'clip123', status: { privacyStatus: 'private' } }, { status: 201 });

describe('publishing a finished YouTube clip', () => {
  it('confirms the one channel associated with the signed-in account', async () => {
    const channel = { id: 'UCtest', snippet: { title: 'Studio Channel' } };
    const read = (items: typeof channel[]) => getPublishingChannel({ token, fetchImpl: async (url, init) => {
      assert.match(String(url), /channels\?part=snippet&mine=true/);
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer unit-test');
      return Response.json({ items });
    } });
    assert.deepEqual(await read([channel]), { id: 'UCtest', name: 'Studio Channel' });
    const brand = await getPublishingChannel({ token, fetchImpl: async () => Response.json({
      items: [{ id: 'UCbrand', snippet: { title: 'Studio Events', customUrl: '@studioevents' } }],
    }) });
    assert.deepEqual(brand, { id: 'UCbrand', name: 'Studio Events', handle: '@studioevents' });
    await assert.rejects(read([]), /Choose a Google account/);
    await assert.rejects(read([channel, channel]), /Choose a Google account/);
  });

  it('keeps the account picker available when there is already a cached token', async () => {
    const prompts: string[] = [];
    const auth = createGoogleTokenAuthorizer({
      clientId: 'fixture', scope: 'youtube', missingScopeMessage: 'missing scope',
      getOAuth: () => ({ initTokenClient(config) {
        return { requestAccessToken({ prompt }) {
          prompts.push(prompt);
          config.callback({ access_token: 'channel-' + prompts.length, expires_in: 3600, scope: 'youtube' });
        } };
      } }),
    });
    assert.equal(await auth.authorize(), 'channel-1');
    assert.equal(await auth.authorize(), 'channel-1');
    assert.equal(await auth.authorize('select_account'), 'channel-2');
    assert.deepEqual(prompts, ['', 'select_account']);
  });

  it('sends only the chosen post metadata and file information when starting a session', async () => {
    const started = await beginClipUpload(blob, post, { token, fetchImpl: async (url, init) => {
      assert.match(String(url), /\/upload\/youtube\/v3\/videos\?uploadType=resumable&part=snippet,status/);
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('X-Upload-Content-Length'), '10');
      assert.equal(new Headers(init?.headers).get('X-Upload-Content-Type'), 'video/webm');
      assert.deepEqual(JSON.parse(String(init?.body)), { snippet: { title: 'Opening clip', description: 'Intro', categoryId: '22' }, status: { privacyStatus: 'unlisted' } });
      return new Response(null, { headers: { Location: session } });
    } });
    assert.equal(started, session);
  });

  it('rejects invalid metadata, audio and foreign upload URLs', async () => {
    const unexpected = async () => { throw Error('unexpected fetch'); };
    assert.ok(getClipPostIssue({ ...post, description: '🌎'.repeat(1251) }));
    assert.equal(getClipPostIssue({ ...post, description: '🌎'.repeat(1250) }), null);
    await assert.rejects(beginClipUpload(blob, { ...post, title: '<>' }, { token, fetchImpl: unexpected }), /title/);
    await assert.rejects(beginClipUpload(new Blob(['x'], { type: 'audio/webm' }), post, { token, fetchImpl: unexpected }), /video clip/);
    await assert.rejects(transferClip('https://example.com/?upload_id=abc', blob, { token, fetchImpl: unexpected }, true, () => {}), /valid upload session/);
  });

  it('distinguishes an expired upload session from a channel lookup failure before resuming', async () => {
    const missing = async () => new Response(null, { status: 404 });
    await assert.rejects(getPublishingChannel({ token, fetchImpl: missing }), error =>
      error instanceof Error && !(error instanceof ClipUploadSessionExpired));
    for (const resume of [false, true]) {
      await assert.rejects(transferClip(session, blob, { token, fetchImpl: missing }, resume, () => {}), ClipUploadSessionExpired);
    }
  });

  it('resumes from the acknowledged bytes after an interruption and reports actual visibility', async () => {
    const sent: string[] = [];
    const progress: number[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      assert.equal(String(url), session);
      assert.equal(init?.method, 'PUT');
      const range = new Headers(init.headers).get('Content-Range')!;
      sent.push(range);
      if (sent.length === 1) throw new TypeError('connection lost after 4 bytes');
      if (range === 'bytes */10') return new Response(null, { status: 308, headers: { Range: 'bytes=0-3' } });
      assert.equal(await (init.body as Blob).text(), '456789');
      return success();
    };
    await assert.rejects(transferClip(session, blob, { token, fetchImpl }, false, () => {}), /connection lost/);
    assert.deepEqual(await transferClip(session, blob, { token, fetchImpl }, true, p => progress.push(p)),
      { url: 'https://www.youtube.com/watch?v=clip123', visibility: 'private' });
    assert.deepEqual(sent, ['bytes 0-9/10', 'bytes */10', 'bytes 4-9/10']);
    assert.deepEqual(progress, [40]);
  });

  it('recovers a lost final acknowledgment without resending the video', async () => {
    let requests = 0;
    const uploaded = await transferClip(session, blob, { token, fetchImpl: async (_url, init) => {
      requests++;
      assert.equal(new Headers(init?.headers).get('Content-Range'), 'bytes */10');
      assert.equal(init?.body, undefined);
      return success();
    } }, true, () => {});
    assert.equal(requests, 1);
    assert.equal(uploaded.url, 'https://www.youtube.com/watch?v=clip123');
  });

  it('stops if an incomplete upload fails to advance or claims bytes outside the clip', async () => {
    for (const range of ['', 'bytes=0-100']) {
      let calls = 0;
      const fetchImpl = async () => { calls++; return new Response(null, { status: 308, headers: { Range: range } }); };
      await assert.rejects(transferClip(session, blob, { token, fetchImpl }, false, () => {}), /confirm/);
      assert.equal(calls, 1);
    }
  });
});
