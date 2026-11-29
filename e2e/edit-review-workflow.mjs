import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';

/** Drive the editor and a separate reviewer through the real handler using local, private object storage. */
export async function reviewFinishedEdit(harness, host, editor, referenceBytes, sessionId) {
  const { listen, startObjectStore } = await tsImport('../media-server/src/fixtures/privateObjectStore.ts', import.meta.url);
  const { createEditReviewHandler } = await tsImport('../media-server/src/editReviews.ts', import.meta.url);
  const storage = await startObjectStore();
  const headers = {
    'Access-Control-Allow-Origin': harness.url, 'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-File-Name',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  };
  const handle = createEditReviewHandler({
    env: storage.env, applyCors: (_req, res) => { for (const [name, value] of Object.entries(headers)) res.setHeader(name, value); return true; },
    readBody: async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); },
    writeJson: (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)),
  });
  const media = await listen((req, res) => { void handle(req, res, new URL(req.url, 'http://media')); });
  try {
    const guest = await harness.browser('edit-review-guest', { viewport: { width: 390, height: 844 } });
    const videoUrl = harness.url + '/review-test.mp4';
    const connect = async context => {
      await context.route('**/edit-reviews/**', async route => {
        const request = route.request();
        const target = new URL(request.url());
        const response = await route.fetch({ url: media.url + target.pathname + target.search });
        if (response.ok() && response.headers()['content-type']?.includes('application/json')) {
          const body = await response.json();
          if (body?.playbackUrl) {
            const storageUrl = body.playbackUrl;
            await context.route(videoUrl, async mediaRoute => {
              const bytes = await fetch(storageUrl);
              const file = Buffer.from(await bytes.arrayBuffer());
              const range = /^bytes=(\d+)-(\d*)$/.exec(mediaRoute.request().headers().range || '');
              if (bytes.ok && range) {
                const start = Number(range[1]);
                const end = Math.min(range[2] ? Number(range[2]) : file.length - 1, file.length - 1);
                if (start > end) return mediaRoute.fulfill({ status: 416, headers: { 'Content-Range': 'bytes */' + file.length } });
                return mediaRoute.fulfill({ status: 206, contentType: 'video/mp4',
                  headers: { 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.length }, body: file.subarray(start, end + 1) });
              }
              return mediaRoute.fulfill({ status: bytes.status, contentType: 'video/mp4', headers: { 'Accept-Ranges': 'bytes' }, body: file });
            });
            body.playbackUrl = videoUrl;
            return route.fulfill({ response, json: body });
          }
        }
        return route.fulfill({ response });
      });
    };
    await connect(host);
    await connect(guest);
    await editor.getByRole('button', { name: 'Share for review' }).click();
    await editor.getByRole('button', { name: 'Create private link' }).click();
    const link = editor.getByRole('textbox', { name: 'Review link' });
    await link.waitFor();
    const url = await link.inputValue();
    assert.match(url, /\/review\/[A-Za-z0-9_-]{43}#[A-Za-z0-9_-]{43}$/);
    // The library spans studios. A second tab must keep the host entry until its private copy is revoked.
    const library = await host.newPage();
    try {
      await library.goto(harness.url);
      await library.getByRole('button', { name: 'Recordings', exact: true }).click();
      const take = library.locator('.workspace-recording').filter({ hasText: 'Saved sermon' });
      await take.locator('summary').click();
      library.once('dialog', dialog => dialog.accept());
      await take.getByRole('button', { name: 'Delete', exact: true }).click();
      await library.getByText(/revoke the review link before deleting this recording/).waitFor();
      assert.equal(await take.count(), 1);
    } finally {
      await library.close();
    }
    const participant = await guest.newPage();
    await participant.goto(url);
    const player = participant.locator('video');
    await player.waitFor();
    await player.evaluate(async video => {
      if (!video.readyState) await new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true }));
      await new Promise(resolve => { video.addEventListener('seeked', resolve, { once: true }); video.currentTime = 0.5; });
    });
    await participant.getByLabel('Your name').fill('Guest reviewer');
    await participant.getByRole('textbox', { name: /Comment at/ }).fill('Hold this shot.');
    await participant.getByRole('button', { name: 'Add comment' }).click();
    await participant.getByText('Hold this shot.', { exact: false }).last().waitFor();
    await editor.getByRole('button', { name: 'Refresh feedback' }).click();
    await editor.getByRole('button', { name: /Go to .*Guest reviewer: Hold this shot/ }).click();
    const recorded = [...storage.files.entries()].find(([key]) => key.endsWith('/review.json'));
    assert.equal(JSON.parse(recorded[1].bytes).comments[0].atMs, 500, 'feedback stores the exact paused frame');
    await editor.page().waitForFunction(() => Math.abs(document.querySelector('.edit-review-player video')?.currentTime - 0.5) < 0.03);
    const assets = [...storage.files.entries()].filter(([key]) => key.endsWith('.mp4'));
    assert.equal(assets.length, 1);
    assert.deepEqual(assets[0][1].bytes, referenceBytes, 'shared version is exactly the finished export');
    await editor.getByRole('button', { name: 'Revoke link' }).click();
    await editor.getByRole('button', { name: 'Delete review copy' }).click();
    await editor.getByRole('button', { name: 'Create private link' }).waitFor();
    await participant.reload();
    await participant.getByText('This review link is no longer available.').waitFor();
    assert.equal([...storage.files.keys()].some(key => key.endsWith('.mp4')), false);

    // Reopen a take whose private review was created in a different studio on this browser.
    await editor.page().evaluate(async session => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('livestream-studio-recording-library');
        open.onerror = () => reject(open.error); open.onsuccess = () => resolve(open.result);
      });
      const tx = db.transaction('sessions', 'readwrite');
      const store = tx.objectStore('sessions');
      const query = store.get(session);
      query.onsuccess = () => {
        if (!query.result || query.result.reviewStudio) { tx.abort(); return; }
        store.put({ ...query.result, reviewStudio: { id: 'other-studio', name: 'Other studio' } });
      };
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(tx.error || new Error('Review ownership was not released.'));
      });
      db.close();
    }, sessionId);
    await editor.getByRole('button', { name: 'Share for review' }).click();
    await editor.getByRole('button', { name: 'Share for review' }).click();
    const owner = editor.getByRole('link', { name: 'Other studio' });
    await owner.waitFor();
    assert.equal(await owner.getAttribute('href'), '/studio/other-studio');
    assert.equal(await editor.getByRole('button', { name: 'Create private link' }).count(), 0);
  } finally {
    await media.close();
    await storage.server.close();
  }
}
