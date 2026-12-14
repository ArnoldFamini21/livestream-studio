/** A real Studio host, guest, local media server, RTMP receiver and server
 * backup. Synthetic devices and loopback destinations only. No Colab access. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ffmpegStatic from 'ffmpeg-static';
import { admitGuest, createStudio, eventually, joinStudio, repoRoot, stageGuest, startHarness } from './harness.mjs';
import { env, freePort, launchIn, stopProcess } from './loopback-process.mjs';
import { probeRecording } from './recording-metrics.mjs';

const seconds = Number(process.env.STUDIO_LIVE_SECONDS || 60);
assert.ok(Number.isInteger(seconds) && seconds >= 20 && seconds <= 10800);
const mediaPort = Number(process.env.E2E_DUAL_MEDIA_PORT || 3382);
const dir = path.resolve(process.env.E2E_ARTIFACT_DIR || 'output/live-endurance/' + Date.now());
const ffmpeg = process.env.FFMPEG_PATH || ffmpegStatic;
const backupDir = path.join(dir, 'backups');
const secret = randomUUID() + randomUUID();
const startProcess = launchIn(dir);

// Observe real draws without changing the timer, pixels, streams or encoders.
// The main program requests a 2D context at the start of each draw.
function observeProgram() {
  const programs = new WeakSet();
  const nativeCapture = HTMLCanvasElement.prototype.captureStream;
  const nativeContext = HTMLCanvasElement.prototype.getContext;
  const observed = window.__programProbe = { tracks: 0, draws: 0 };
  HTMLCanvasElement.prototype.captureStream = function (...args) {
    const result = nativeCapture.apply(this, args);
    if (this.width === 1920 && this.height === 1080 && args[0] === 30) {
      programs.add(this);
      observed.tracks++;
    }
    return result;
  };
  HTMLCanvasElement.prototype.getContext = function (...args) {
    if (args[0] === '2d' && programs.has(this)) observed.draws++;
    return nativeContext.apply(this, args);
  };
}
const readProbe = page => page.evaluate(() => ({ ...window.__programProbe }));

async function backupFile() {
  const files = (await readdir(backupDir, { recursive: true })).filter(name => name.endsWith('-live-backup.mp4'));
  assert.equal(files.length, 1, 'Expected one continuous server backup');
  return path.join(backupDir, files[0]);
}

test('live program reaches a local receiver and the server records it without guest composition', {
  timeout: (seconds + 505) * 1000,
}, async () => {
  assert.ok(ffmpeg, 'Set FFMPEG_PATH for the local RTMP receiver');
  assert.notEqual(process.env.E2E_REUSE_SERVER, '1');
  await mkdir(dir, { recursive: true });
  await mkdir(backupDir);
  const fixture = await startHarness({ artifactDir: dir, liveTokenSecret: secret, loopbackMediaPort: mediaPort,
    shareBrowserProcess: true, distinctCameras: true });
  const children = [];
  const result = { requestedSeconds: seconds, samples: [], passed: false };
  try {
    const media = startProcess(process.execPath, [path.join(repoRoot, 'media-server/dist/index.js')], path.join(dir, 'media.log'), {
      ...env, NODE_ENV: 'test', PORT: String(mediaPort), CLIENT_URL: fixture.url, LIVE_STREAM_TOKEN_SECRET: secret,
      FFMPEG_PATH: ffmpeg, RTMP_ENCODE_ONCE: '1', RTMP_ALLOW_PRIVATE_HOSTS: 'true', MAX_RELAY_SESSIONS: '1',
      RTMP_MAX_DESTINATIONS: '2', HLS_OUTPUT_DIR: path.join(dir, 'hls'),
      RTMP_BACKUP_RECORDING_DIR: backupDir, RTMP_BACKUP_RECORDING_ENABLED: 'true',
    });
    children.push(media);
    await eventually(async () => {
      assert.equal(media.exitCode, null);
      const response = await fetch('http://localhost:' + mediaPort + '/health', { redirect: 'error' });
      return response.ok && (await response.json()).capabilities?.dualOutput?.ready;
    }, { message: 'Local media server did not become ready' });

    const port = await freePort();
    const target = { platform: 'custom', name: 'Local receiver', rtmpUrl: 'rtmp://127.0.0.1:' + port + '/live',
      streamKey: randomUUID(), rememberStreamKey: true, enabled: true };
    const hostContext = await fixture.browser('host', { extraArgs: ['--disable-audio-output'], initScript: observeProgram });
    await hostContext.addInitScript(({ origin, target }) => {
      if (self === top && self.origin === origin) {
        localStorage.setItem('livestream-studio:stream-destinations:v1', JSON.stringify([target]));
      }
    }, { origin: fixture.url, target });
    const { page: host, studioId } = await createStudio(hostContext, { url: fixture.url,
      name: 'Loopback rehearsal', cameraLabel: 'fake_device_0' });
    const guestContext = await fixture.browser('guest', { initScript: observeProgram });
    result.guestReceivedLive = false;
    guestContext.on('page', page => page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('live-stream-state-changed')) return;
      try {
        const message = JSON.parse(payload);
        if (message.type === 'live-stream-state-changed' && message.payload?.live === true) result.guestReceivedLive = true;
      } catch { /* Other socket frames are unrelated to this check. */ }
    })));
    const guest = await joinStudio(guestContext, { url: fixture.url, studioId,
      name: 'Test Guest', cameraLabel: 'fake_device_1' });
    await admitGuest(host, 'Test Guest');
    await eventually(async () => (await readProbe(host)).draws > 5, { message: 'Missing backstage return' });
    const first = await readProbe(host);
    const firstAt = performance.now();
    await delay(2200);
    result.backstageFps = ((await readProbe(host)).draws - first.draws) * 1000 / (performance.now() - firstAt);
    await stageGuest(host, 'Test Guest');
    await host.getByRole('button', { name: 'Go live: open stream destinations' }).click();
    const receiver = startProcess(ffmpeg, [
      '-nostdin', '-hide_banner', '-nostats', '-stats_period', '2', '-progress', 'pipe:1',
      '-listen', '1', '-timeout', '90', '-i', target.rtmpUrl + '/' + target.streamKey,
      '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-',
    ], path.join(dir, 'receiver.log'));
    children.push(receiver);
    let received = 0;
    let advancedAt = performance.now();
    createInterface({ input: receiver.stdout }).on('line', line => {
      const match = line.match(/^out_time_us=(\d+)$/);
      if (match && Number(match[1]) / 1e6 > received) {
        received = Number(match[1]) / 1e6;
        advancedAt = performance.now();
      }
    });
    const go = host.getByRole('button', { name: 'Go Live to 1 Destination', exact: true });
    await go.click();
    const live = host.locator('.participant-item').filter({ hasText: target.name }).getByText('live', { exact: true });
    await live.waitFor({ timeout: 32_000 });
    await eventually(() => received > 0, { message: 'No real RTMP packets received' });
    await eventually(() => result.guestReceivedLive, { message: 'Guest never received the live signal' });
    const guestBefore = await readProbe(guest);
    const hostBefore = await readProbe(host);
    assert.ok(guestBefore.tracks && hostBefore.tracks, 'Expected both compositor probes to be installed');
    const start = performance.now();
    const file = await eventually(backupFile);
    let reportedAt = -60;
    while (received < seconds + 1 || performance.now() - start < seconds * 1000) {
      await delay(2000);
      const now = performance.now();
      assert.equal(media.exitCode, null, 'Media server stopped');
      assert.equal(receiver.exitCode, null, 'Receiver exited before Stop');
      assert.ok(now - advancedAt < 18000, 'RTMP stopped advancing');
      assert.ok(now - start < (seconds + 40) * 1000, 'RTMP did not keep pace');
      assert.ok(await live.isVisible(), 'The destination must stay live');
      const elapsed = (now - start) / 1000;
      if (elapsed - reportedAt >= 60) {
        const sample = { elapsed, received, bytes: (await stat(file)).size };
        result.samples.push(sample);
        console.log(JSON.stringify(sample));
        reportedAt = elapsed;
      }
    }
    result.wallSeconds = (performance.now() - start) / 1000;
    result.hostDraws = (await readProbe(host)).draws - hostBefore.draws;
    result.guestDraws = (await readProbe(guest)).draws - guestBefore.draws;
    await host.getByRole('button', { name: 'Stop Streaming (1 destination)', exact: true }).click();
    const end = host.getByRole('button', { name: 'End now', exact: true });
    await end.or(go).first().waitFor();
    if (await end.isVisible()) await end.click();
    await go.waitFor();
    await eventually(() => receiver.exitCode !== null, { timeout: 45_000, message: 'Receiver did not finish' });
    await host.getByRole('button', { name: 'Download Backup' }).waitFor({ timeout: 315_000 });
    assert.equal(await host.getByText(/server backup (stopped|fell behind)/i).count(), 0, 'Studio flagged missing media');
    result.receivedSeconds = received;
    assert.equal(file, await backupFile());
    await eventually(async () => {
      const size = (await stat(file)).size;
      await delay(500);
      return size && (await stat(file)).size === size;
    });
    result.backupBytes = (await stat(file)).size;
    result.metrics = await probeRecording(file, {
      minimumSeconds: seconds, expectedVideoSize: { width: 1920, height: 1080 }, maxEndpointOffsetMs: 40,
    }).catch(error => { result.metrics = error.packetMetrics; throw error; });
    const backupEnd = Math.max(...result.metrics.timelines.map(t => t.endSeconds));
    result.backupTailDifference = backupEnd - result.receivedSeconds;
    assert.ok(result.backupTailDifference >= -1, 'The backup lost the end of the broadcast');
    assert.equal(result.metrics.timelines.find(t => t.kind === 'video').codec, 'h264');
    assert.equal(result.metrics.timelines.find(t => t.kind === 'audio').codec, 'aac');
    assert.ok(result.hostDraws > result.wallSeconds * 20, 'The broadcast must retain its full-rate draw loop');
    assert.equal(result.guestDraws, 0, 'A guest receiving the live status must not draw another program');
    assert.ok(result.backstageFps > 5 && result.backstageFps <= 17, 'Only a 15 fps return was needed backstage');
    assert.deepEqual(fixture.pageErrors, []);
    assert.deepEqual(fixture.cspViolations, []);
    result.passed = true;
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    await fixture.close();
    await Promise.allSettled(children.reverse().map(stopProcess));
    await writeFile(path.join(dir, 'live-result.json'), JSON.stringify(result, null, 2));
  }
});
