/** Measure decoded content sync in a real, single-host Studio take (requires the selected H.264 build). */
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeRecordingCues, cueSourceOnTime, inspectCueAgreement, readRecordingCues, recordingCuePlan } from './recording-cues.mjs';
import { createStudio, eventually, startHarness } from './harness.mjs';

const checkControls = process.env.CUE_CHECK_CONTROLS === '1';
const plan = recordingCuePlan(checkControls, process.env.CUE_SPAN_SECONDS);
const cueTimeout = plan.wide ? 20_000 + Math.ceil(plan.frames.at(-1) * 1000 / plan.fps) : 20_000;
const harness = await startHarness();
const streamingOpus = process.env.VITE_RECORDING_ENCODER === 'webcodecs-h264-opus';
const report = { passed: false, profile: streamingOpus ? 'webcodecs-h264-opus' : 'paced-h264' };

function installCueSource({ fps, frames, wide }) {
  if (!/^https?:$/.test(location.protocol)) return;
  sessionStorage.setItem('preferredVideoQuality', '720p');
  const NativeRecorder = window.MediaRecorder;
  const state = window.__cueSource = { recorders: [] };
  const microphoneInputs = new Set();
  async function openSource() {
    // Author both tracks in the same monotonic timestamp domain. Wall-clock
    // delivery is timed, but each pulse sample and white frame carries its own PTS.
    const camera = new MediaStreamTrackGenerator({ kind: 'video' });
    const mic = new MediaStreamTrackGenerator({ kind: 'audio' });
    const videoWriter = camera.writable.getWriter();
    const audioWriter = mic.writable.getWriter();
    const width = 1280, height = 720;
    const swatch = luma => {
      const data = new Uint8Array(width * height * 3 / 2);
      data.fill(luma, 0, width * height);
      data.fill(128, width * height);
      return data;
    };
    const black = swatch(16);
    const white = swatch(235);
    const delivered = [];
    const deliveredAudio = [];
    const stream = new MediaStream([camera, mic]);
    const origin = Math.round(performance.now() * 1000);
    // This common NTSC cadence is also reported by physical cameras.
    let cueTimes = [];
    let videoFrames = 0;
    let audioBlocks = 0;
    const flashes = [];
    const pulses = [];
    let wasWhite = false;
    let wasLoud = false;
    const sourceSeconds = () => (performance.now() * 1000 - origin) / 1e6;
    const isCue = seconds => cueTimes.some(t => seconds >= t && seconds < t + 0.23);
    const silence = new Float32Array(480);
    const makeVideo = async () => {
      const t = videoFrames++ / fps;
      const timestamp = origin + Math.round(t * 1e6);
      const on = isCue(t);
      const frame = new VideoFrame(on ? white : black, { format: 'I420', codedWidth: width, codedHeight: height,
        timestamp, duration: Math.round(1e6 / fps) });
      const onset = on && !wasWhite;
      if (onset) {
        flashes.push(frame.timestamp / 1e6);
        delivered.push({ lateMs: performance.now() - timestamp / 1000 });
      }
      wasWhite = on;
      try {
        await videoWriter.write(frame);
        if (wide && onset) delivered.at(-1).writtenLateMs = performance.now() - timestamp / 1000;
      } finally { frame.close(); }
    };
    const makeAudio = async () => {
      const t = audioBlocks++ / 100;
      const timestamp = origin + Math.round(t * 1e6);
      const cueBlock = cueTimes.some(start => t < start + 0.23 && t + 0.01 > start);
      if (!cueBlock) wasLoud = false;
      const previousPulseCount = pulses.length;
      const samples = cueBlock ? silence.map((_, i) => {
        const sampleTime = t + i / 48000;
        const on = isCue(sampleTime);
        if (on && !wasLoud) pulses.push(timestamp / 1e6 + i / 48000);
        wasLoud = on;
        return on ? 0.65 * Math.sin(2 * Math.PI * (i + 1) / 48) : 0;
      }) : silence;
      const block = new AudioData({ format: 'f32', sampleRate: 48000, numberOfFrames: 480, numberOfChannels: 1, timestamp, data: samples });
      try {
        await audioWriter.write(block);
        // The block is handed off at its first sample, including for a tone
        // that begins partway through the ten-millisecond block.
        if (wide && pulses.length > previousPulseCount) deliveredAudio.push({ writtenLateMs: performance.now() - timestamp / 1000 });
      } finally { block.close(); }
    };
    const pump = async () => {
      const due = sourceSeconds();
      while (audioBlocks / 100 <= due || videoFrames / fps <= due) {
        if (audioBlocks / 100 <= videoFrames / fps) await makeAudio();
        else await makeVideo();
      }
      setTimeout(() => void pump().catch(err => { state.error = err.message; }), 2);
    };
    await pump();
    state.startCues = async () => {
      const recorder = new NativeRecorder(stream, { mimeType: 'video/mp4;codecs=avc3.640028,mp4a.40.2', videoKeyFrameIntervalDuration: 1000 });
      const chunks = [];
      recorder.addEventListener('dataavailable', event => { if (event.data.size) chunks.push(event.data); });
      state.finishControl = () => new Promise(resolve => {
        recorder.addEventListener('stop', () => { state.control = new Blob(chunks, { type: 'video/mp4' }); resolve(); }, { once: true });
        recorder.stop();
      });
      recorder.start(1000);
      await new Promise(resolve => recorder.addEventListener('start', resolve, { once: true }));
      const firstFrame = Math.ceil((sourceSeconds() + 1) * fps);
      cueTimes = frames.map(offset => (firstFrame + offset) / fps);
      state.after = (index, seconds) => sourceSeconds() >= cueTimes[index] + seconds;
      state.cuesComplete = () => Math.min(audioBlocks / 100, videoFrames / fps) > cueTimes.at(-1) + 1;
      state.written = () => ({ flashes, pulses, cueTimes, delivered, ...(wide ? { deliveredAudio } : {}), error: state.error });
    };
    return stream;
  }
  let source;
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await (source ??= openSource());
    const requested = new MediaStream([
      ...(constraints.video ? stream.getVideoTracks() : []),
      ...(constraints.audio ? stream.getAudioTracks() : []),
    ].map(track => track.clone()));
    for (const microphone of requested.getAudioTracks()) microphoneInputs.add(microphone.id);
    return requested;
  };
  function observe(recorder, stream, pipeline) {
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const { width, height, frameRate } = track.getSettings();
    const row = {
      width, height, frameRate, canvas: 'canvas' in track, mimeType: recorder.mimeType, started: false, pipeline,
      deviceMicrophone: microphoneInputs.has(stream.getAudioTracks()[0]?.id), ownedCameraFrames: recorder.usesOwnedCameraFrames === true, paintedFrames: recorder.usesPaintedVideoFrames === true,
    };
    recorder.addEventListener('studio-recording-camera-source', ({ detail }) => { row.cameraSource = detail.mode; });
    state.recorders.push(row);
    recorder.addEventListener('start', () => { row.started = true; }, { once: true });
    recorder.addEventListener('stop', () => {
      if (recorder.mixedAudioClockStats) row.mixedAudioClock = recorder.mixedAudioClockStats;
      if (recorder.encoderPcmStats) row.encoderPcm = recorder.encoderPcmStats;
      if (recorder.deviceAudioClockStats) row.deviceAudioClock = recorder.deviceAudioClockStats;
    }, { once: true });
  }
  window.MediaRecorder = class extends NativeRecorder {
    constructor(stream, options) {
      super(stream, options);
      observe(this, stream, 'native');
    }
  };
  window.addEventListener('studio-recording-recorder', ({ detail: { recorder, stream } }) => observe(recorder, stream, 'webcodecs'));
}

async function readFinishedTrack(expectedKind) {
  let root;
  try { root = await (await navigator.storage.getDirectory()).getDirectoryHandle('studio-recording-recovery'); }
  catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
  for await (const directory of root.values()) {
    if (directory.kind !== 'directory') continue;
    let manifest;
    try { manifest = await directory.getFileHandle('recording.json'); }
    catch (error) { if (error.name === 'NotFoundError') continue; throw error; }
    const { complete, kind, mimeType } = JSON.parse(await (await manifest.getFile()).text());
    if (!complete || kind !== expectedKind) continue;
    const parts = [];
    for await (const [name, handle] of directory.entries()) {
      if (/^chunk-\d{6,}\.part$/.test(name)) parts.push({ name, handle });
    }
    parts.sort((left, right) => left.name.localeCompare(right.name));
    const blob = new Blob(await Promise.all(parts.map(item => item.handle.getFile())), { type: mimeType });
    window.__cueSource[kind] = blob;
    return { mimeType, bytes: blob.size };
  }
  return null;
}

async function exportRecording(page, kind) {
  // The Studio can also download the take on Stop. Read this exact short
  // fixture blob so an unrelated download can never substitute for the ISO.
  const base64 = await page.evaluate(async kind => {
    const bytes = new Uint8Array(await window.__cueSource[kind].arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }, kind);
  const target = path.join(harness.artifactDir, kind + '.mp4');
  await writeFile(target, Buffer.from(base64, 'base64'));
  return target;
}

try {
  const context = await harness.browser('paced-cue-host');
  await context.addInitScript(installCueSource, plan);
  const { page } = await createStudio(context, { url: harness.url, name: 'Recording cue test', hostName: 'Cue host' });
  await page.getByRole('button', { name: 'Start recording', exact: true }).click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).waitFor();
  await page.waitForFunction(() => window.__cueSource.recorders.filter(row => row.started).length >= 2, undefined, { polling: 100, timeout: 15000 });
  report.recorders = await page.evaluate(() => window.__cueSource.recorders);
  const camera = report.recorders.find(record => record.started && record.width === 1280 && record.height === 720);
  const programRecorder = report.recorders.find(record => record.started && record.width === 1920 && record.height === 1080);
  assert.ok(camera?.deviceMicrophone, 'Expected the 720p isolated camera with the original device microphone.');
  if (streamingOpus) {
    assert.ok(camera.canvas && camera.cameraSource === 'processor' && !camera.ownedCameraFrames, 'The isolated camera must release each source frame to its recording canvas.');
    assert.ok([camera, programRecorder].every(record => record?.pipeline === 'webcodecs' && record.paintedFrames && /avc1,opus/i.test(record.mimeType)),
      'Both saved pictures must come from the Studio H.264/Opus encoder.');
  } else {
    assert.ok(camera.canvas && camera.mimeType.includes('avc3'), 'Expected paced H.264 camera capture.');
  }
  await page.evaluate(() => window.__cueSource.startCues());
  if (checkControls) {
    const after = (index, seconds) => page.waitForFunction(([i, s]) => window.__cueSource.after(i, s), [index, seconds], { polling: 25, timeout: cueTimeout });
    await after(1, -1);
    await page.getByRole('button', { name: 'Mute microphone', exact: true }).click();
    await after(1, 0.7);
    await page.getByRole('button', { name: 'Unmute microphone', exact: true }).click();
    await after(3, -1);
    await page.getByRole('button', { name: 'More tools', exact: true }).click();
    await page.getByRole('button', { name: 'Pause recording', exact: true }).click();
    await after(3, 0.7);
    await page.getByRole('button', { name: 'More tools', exact: true }).click();
    await page.getByRole('button', { name: 'Resume recording', exact: true }).click();
  }
  await page.waitForFunction(() => window.__cueSource.cuesComplete() || window.__cueSource.error, undefined, { polling: 40, timeout: cueTimeout });
  const source = await page.evaluate(() => window.__cueSource.written());
  report.generated = source;
  // Record whether both authored tracks arrived on time even if a later
  // decode reports a missing cue and the test exits early.
  report.sourceOnTime = cueSourceOnTime(source, plan);
  assert.ok(!source.error, source.error);
  const cueCount = plan.frames.length;
  report.input = inspectCueAgreement(source.flashes, source.pulses, cueCount);
  await page.evaluate(() => window.__cueSource.finishControl());
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  report.saved = {};
  for (const kind of ['program', 'iso']) {
    report.saved[kind] = await eventually(() => page.evaluate(readFinishedTrack, kind), {
      timeout: 20000, message: 'Expected the completed ' + kind + ' track in the local recording folder.',
    });
  }
  report.recorders = await page.evaluate(() => window.__cueSource.recorders);
  const control = await exportRecording(page, 'control');
  const iso = await exportRecording(page, 'iso');
  const program = await exportRecording(page, 'program');
  await context.close();
  report.control = await analyzeRecordingCues(control, cueCount);
  for (const [kind, file] of [['iso', iso], ['program', program]]) {
    const { flashes, pulses } = await readRecordingCues(file);
    if (checkControls) {
      (report.muteAndPause ??= {})[kind] = { flashes, pulses };
      assert.equal(flashes.length, plan.visible.length, 'The paused flash must be absent and the muted flash visible on ' + kind);
      assert.equal(pulses.length, plan.audible.length, 'Both the muted pulse and the paused pulse must be absent on ' + kind);
    }
    const audibleFlashes = checkControls ? plan.audible.map(index => flashes[plan.visible.indexOf(index)]) : flashes;
    report[kind] = inspectCueAgreement(audibleFlashes, pulses, plan.audible.length);
  }
  if (plan.wide) {
    report.wideSpacedCues = plan.audible.map((sourceIndex, index) => {
      const origin = report.input.cues[sourceIndex];
      const saved = kind => {
        const cue = report[kind].cues[index];
        return { flashSeconds: cue.flashSeconds, pulseSeconds: cue.pulseSeconds, offsetMs: cue.offsetMs,
          offsetFromInputMs: cue.offsetMs - origin.offsetMs };
      };
      return { sourceCue: sourceIndex + 1, sourceElapsedSeconds: origin.flashSeconds - report.input.cues[0].flashSeconds,
        sourceOffsetMs: origin.offsetMs, iso: saved('iso'), program: saved('program') };
    });
  }
  report.passed = report.sourceOnTime && report.input.passed && report.iso.passed && report.program.passed;
  if (!report.passed) process.exitCode = 1;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  await writeFile(path.join(harness.artifactDir, 'cue-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await harness.close();
}
