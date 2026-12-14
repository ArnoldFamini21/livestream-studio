/**
 * Real-browser, three-seat recording qualification. Run after the local target build documented in e2e/README.md:
 *   npm run test:recording-soak                  # 20 minutes, qualification
 *   SOAK_SECONDS=35 npm run test:recording-soak  # development smoke only
 *   SOAK_BROWSER_LOCAL=1 SOAK_SECONDS=35 npm run test:recording-soak  # I/O diagnostic
 *
 * The picker returns a native OPFS directory. All capture, incremental folder
 * writes, RTC transfer, reconnect, finalization and manifests remain production
 * code. Artifacts include original recorder checksums, received files and metrics.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { startHarness, createStudio, joinStudio, admitGuest, stageGuest, eventually, screenshot, repoRoot } from "./harness.mjs";
import { probeRecording } from "./recording-metrics.mjs";
import { verifyAacPrimingEdit, verifyRecordingChunks } from "./recording-checksums.mjs";
import { inspectActiveSoakCamera, inspectSoakCameraFile } from "./recording-camera-fixture.mjs";
import { observeCaptureResources } from "./recording-resources.mjs";
import { startSeatTrace, stopSeatTrace } from "./recording-trace.mjs";
import { installFrameWitness } from "./recording-frame-witness.mjs";
import { matchRecordingPrefix, observeSoakInterruption } from "./recording-soak-interruption.mjs";

const requestedSeconds = Number(process.env.SOAK_SECONDS || 1200);
assert.ok(Number.isFinite(requestedSeconds) && requestedSeconds >= 15, "SOAK_SECONDS must be at least 15 seconds");
const artifactDir = path.resolve(process.env.SOAK_ARTIFACT_DIR || path.join(repoRoot, "output/recording-soak", new Date().toISOString().replaceAll(":", "-")));
const shareBrowserProcess = process.env.SOAK_SHARED_BROWSER === "1";
const browserLocal = process.env.SOAK_BROWSER_LOCAL === "1";
assert.ok(!browserLocal || requestedSeconds < 1200, "Browser-local diagnostics require a short SOAK_SECONDS and cannot qualify a release");
// Chromium frame tracing is a diagnostic: it adds trace buffering to every seat.
const traceSeats = process.env.SOAK_TRACE === "1";
assert.ok(!traceSeats || requestedSeconds < 1200, "SOAK_TRACE requires a short SOAK_SECONDS and cannot qualify a release");
const qualification = requestedSeconds >= 1200;
const cameraFile = process.env.SOAK_CAMERA_Y4M;
const distinctCameras = process.env.SOAK_DISTINCT_CAMERAS === "1";
assert.ok(!distinctCameras || (shareBrowserProcess && !cameraFile), "Distinct cameras use Chromium's generated devices in one shared browser");
const cameraLabel = index => distinctCameras ? `fake_device_${index}` : undefined;
assert.ok(!cameraFile || !qualification, "SOAK_CAMERA_Y4M is a short capture-source comparison; use the normal camera for qualification");
const cameraFixture = cameraFile ? await inspectSoakCameraFile(cameraFile) : null;
const meshProbe = process.env.SOAK_MESH_PROBE || null;
assert.ok(!meshProbe || (!qualification && ["observe", "single", "prefer-h264"].includes(meshProbe)), "SOAK_MESH_PROBE requires a short run and a supported probe");
const useVp8Fallback = process.env.SOAK_COMPARE_VP8 === "1";
const useH264Fallback = process.env.SOAK_COMPARE_H264 === "1";
assert.ok(!useVp8Fallback || !useH264Fallback, "Select only one encoder comparison");
assert.ok(!qualification || (!useVp8Fallback && !useH264Fallback), "Qualification must use the product's own encoder selection");
const h264MimeType = useH264Fallback ? "video/mp4;codecs=avc1,mp4a.40.2" : null;
// Diagnostic only: record the 1080p program canvas with another MediaRecorder type
// (for example a hardware H.264 type) while every other recorder is unchanged.
const programMimeType = process.env.SOAK_PROGRAM_MIME || null;
assert.ok(!programMimeType || (!qualification && !useVp8Fallback && !useH264Fallback), "SOAK_PROGRAM_MIME is a short diagnostic and cannot qualify a release");
const expectNativeDrain = process.env.VITE_RECORDING_ENCODER === "browser-drain";
// Opt-in build: the program uses a hardware H.264 MediaRecorder where the browser has one.
const expectPacedCamera = process.env.VITE_RECORDING_ENCODER === "paced-h264";
const expectProgramHardware = expectPacedCamera || process.env.VITE_RECORDING_ENCODER === "program-hardware-h264";
const PROGRAM_HARDWARE_MIME = "video/mp4;codecs=avc3.640028,mp4a.40.2";
assert.ok(!expectProgramHardware || (!programMimeType && !useVp8Fallback && !useH264Fallback), "The hardware program build requires the product's own MIME selection");
const expectWebCodecsOpus = process.env.VITE_RECORDING_ENCODER === "webcodecs-h264-opus";
const witnessFrames = process.env.SOAK_FRAME_WITNESS === "1";
assert.ok(!witnessFrames || (expectWebCodecsOpus && requestedSeconds <= 120),
  "SOAK_FRAME_WITNESS requires the H.264/Opus build and a short run of at most 120 seconds");
const expectWebCodecsH264 = expectWebCodecsOpus || process.env.VITE_RECORDING_ENCODER === "webcodecs-h264";
const expectOwnedCameraFrames = process.env.VITE_RECORDING_ENCODER === "webcodecs-owned";
const expectWebCodecs = expectWebCodecsH264 || expectOwnedCameraFrames || process.env.SOAK_EXPECT_WEBCODECS === "1" || process.env.VITE_RECORDING_ENCODER === "webcodecs";
assert.ok(!expectWebCodecs || (!useVp8Fallback && !useH264Fallback), "Encoder comparisons require native MediaRecorder");
assert.ok(!expectNativeDrain || (!useVp8Fallback && !useH264Fallback), "Native drain comparison requires the product codec selection");
assert.ok(!browserLocal || (!expectNativeDrain && !expectWebCodecs && !useVp8Fallback && !useH264Fallback), "Browser-local diagnostics require the default native recorder");
const encoderProfile = expectWebCodecsOpus ? "studio-webcodecs-h264-opus"
  : expectWebCodecsH264 ? "studio-webcodecs-h264"
  : expectOwnedCameraFrames ? "studio-webcodecs-owned"
  : expectWebCodecs ? "studio-webcodecs"
  : expectNativeDrain ? "browser-drain"
  : expectPacedCamera ? "paced-h264"
  : expectProgramHardware ? "program-hardware-h264"
  : useVp8Fallback ? "vp8-fallback"
  : h264MimeType ? "h264-aac-fallback"
  : programMimeType ? `program-${programMimeType}` : "studio-default";
const result = { qualification, shareBrowserProcess, distinctCameras, captureDestination: browserLocal ? "browser-local" : "host-folder", requestedSeconds, cameraPreset: "720p", ...(cameraFixture ? { cameraFixture } : {}), encoderProfile, startedAt: new Date().toISOString(), passed: false, reconnect: null, tracks: [], errors: [] };
await mkdir(path.join(artifactDir, "received"), { recursive: true });
const seatNames = ["Soak Host", "Soak Guest A", "Soak Guest B"];
const pages = [];
let harness;
let progressTimer;
let captureStarted;
let seatTraces = null;
const resultPath = path.join(artifactDir, "result.json");

async function finishSeatTraces() {
  if (!seatTraces) return;
  const active = seatTraces;
  seatTraces = null;
  result.traces = await Promise.all(active.map(async ({ cdp, participant }) => {
    const file = path.join(artifactDir, `trace-${participant.replaceAll(" ", "-")}.json`);
    try { return { participant, file, ...(await stopSeatTrace(cdp, file)) }; }
    catch (error) { return { participant, error: String(error) }; }
  }));
}

async function saveResult() {
  const next = resultPath + ".tmp";
  await writeFile(next, JSON.stringify(result, null, 2));
  await rename(next, resultPath);
}

const take = observeSoakInterruption(async () => {
  const host = pages[0];
  await host.waitForFunction(() => {
    const button = document.querySelector('button[aria-label="Stop recording"]');
    if (!(button instanceof HTMLButtonElement) || button.disabled || !button.getClientRects().length) return false;
    button.click();
    return true;
  }, undefined, { timeout: 60_000, polling: 500 });
  clearInterval(progressTimer);
  result.captureElapsedSeconds = (Date.now() - captureStarted) / 1000;
  console.log(JSON.stringify({ event: "stopping-recording", elapsedSeconds: result.captureElapsedSeconds }));
}, fault => {
  (result.recorderInterruptions ||= []).push(fault);
  result.errors.push(`${fault.participant} recording: ${fault.message}`);
  console.error(JSON.stringify({ event: "recorder-interrupted", ...fault }));
});

async function collectSourceChecksums() {
  const collected = await Promise.all(pages.map(async (page, index) => {
    const name = seatNames[index];
    try {
      await page.waitForFunction(() => window.__soak.recorders.every(row => row.startRequested === null || (row.stopped !== null && row.flushed)),
        undefined, { timeout: 120_000, polling: 500 });
    } catch (error) {
      result.errors.push(`${name}: original recorders did not finish flushing: ${error.message}`);
    }
    return page.evaluate(name => window.__soak.recorders.filter(row => row.chunks > 0)
      .map(({ id, settings, mimeType, pipeline, cameraSource, usesOwnedCameraFrames, kinds, bytes, chunks, chunkChecksums, aacPrimingEdit, flushed }) => ({
        name, id, width: settings.find(track => track.kind === 'video')?.width, mimeType, pipeline,
        cameraSource, usesOwnedCameraFrames, kinds, bytes, chunks, chunkChecksums, aacPrimingEdit, flushed,
      })), name).catch(error => {
      result.errors.push(`${name}: could not read original checksums: ${error.message}`);
      return [];
    });
  }));
  result.sourceChecksums = collected.flat();
  for (const source of result.sourceChecksums) {
    if (!source.flushed || source.chunkChecksums.length !== source.chunks || source.chunkChecksums.reduce((total, chunk) => total + chunk.bytes, 0) !== source.bytes) {
      result.errors.push(`${source.name} recorder ${source.id}: original chunk checksums are incomplete`);
    }
  }
  return result.sourceChecksums;
}

// Passive observers: preserve original recorder calls, timing and handlers.
function installObserver({ folder, useVp8Fallback, h264MimeType, programMimeType, meshProbe }) {
  // Exercise the real user-selectable preset, matching the short CI suite.
  // The program remains the production 1920x1080 compositor output.
  try { sessionStorage.setItem("preferredVideoQuality", "720p"); } catch { /* storage unavailable */ }
  const state = window.__soak = { recorders: [], channels: [], sockets: [], peers: new Map(), errors: [], transferSignals: [] };
  function attachRecorder(recorder, stream, pipeline) {
    const tracks = stream.getTracks();
    // Read-only references for the passive MediaStreamTrack.stats sampler.
    (state.recorderTracks ||= []).push(...tracks.map(track => ({ recorderId: state.recorders.length, track })));
    const row = {
      id: state.recorders.length,
      mimeType: recorder.mimeType,
      pipeline,
      usesPaintedVideoFrames: recorder.usesPaintedVideoFrames === true,
      usesOwnedCameraFrames: pipeline === "webcodecs" && recorder.usesOwnedCameraFrames === true,
      kinds: tracks.map(track => track.kind),
      settings: tracks.map(track => {
        const { width, height, frameRate, sampleRate, channelCount } = track.getSettings();
        return { kind: track.kind, ...(track.kind === "video" ? { trackId: track.id } : {}), width, height, frameRate, sampleRate, channelCount };
      }),
      startRequested: null,
      started: null,
      firstChunkDispatchedAt: null,
      lastChunkDispatchedAt: null,
      pauseRequested: null,
      stopRequested: null,
      stopped: null,
      chunks: 0,
      bytes: 0,
      peakHashQueueBytes: 0,
      largestChunkDispatchGapMs: 0,
      largestChunkDispatchGapStartedAtMs: null,
      flushed: false,
      chunkChecksums: [],
    };
    state.recorders.push(row);
    recorder.addEventListener("studio-recording-camera-source", ({ detail: { camera, deliveryTrack = camera, mode } }) => {
      row.cameraSource = { trackId: camera.id, deliveryTrackId: deliveryTrack.id, mode };
      state.recorderTracks.push({ recorderId: row.id, track: camera });
      if (deliveryTrack !== camera) state.recorderTracks.push({ recorderId: row.id, track: deliveryTrack });
    });
    // Marks place recorder calls on the Chromium trace clock (SOAK_TRACE).
    const video = row.settings.find(track => track.kind === "video");
    const markSuffix = `${row.id}:${video ? `${video.width}x${video.height}` : "audio"}`;
    recorder.addEventListener("error", event => {
      const message = `Recorder ${row.id}: ${event.error?.message || event.message || "error"}`;
      state.errors.push(message);
      if (row.startRequested !== null) void window.__soakRecorderInterrupted({ recorder: row.id, atMs: performance.now(), message }).catch(() => {});
    });
    let hashing = Promise.resolve();
    let pendingHashBytes = 0;
    recorder.addEventListener("start", () => { row.started = performance.now(); });
    const nativeChunks = [];
    if (pipeline === "media-recorder") {
      // Capture native input even if the product suppresses this event before
      // replacing its initialization segment. Subsequent media must survive intact.
      recorder.addEventListener("dataavailable", event => {
        if (event.isTrusted && event.data.size) nativeChunks.push(event.data);
      }, true);
    }
    const observeChunk = ({ data }) => {
      if (!data.size) return;
      const original = pipeline === "media-recorder" ? nativeChunks.shift() : null;
      if (pipeline === "media-recorder" && !original) state.errors.push(`Recorder ${row.id} emitted a chunk without native input`);
      row.chunks += 1;
      row.bytes += data.size;
      const at = performance.now();
      row.firstChunkDispatchedAt ??= at;
      if (row.lastChunkDispatchedAt !== null && at - row.lastChunkDispatchedAt > row.largestChunkDispatchGapMs) {
        row.largestChunkDispatchGapMs = at - row.lastChunkDispatchedAt;
        row.largestChunkDispatchGapStartedAtMs = row.lastChunkDispatchedAt;
      }
      row.lastChunkDispatchedAt = at;
      pendingHashBytes += data.size;
      row.peakHashQueueBytes = Math.max(row.peakHashQueueBytes, pendingHashBytes);
      // Only one original capture chunk per recorder is read at a time.
      // Native hashing avoids sending the media itself through Playwright.
      hashing = hashing.then(async () => {
        const outputBytes = new Uint8Array(await data.arrayBuffer());
        if (original && original !== data) {
          const originalBytes = new Uint8Array(await original.arrayBuffer());
          const verified = window.__verifyAacPrimingEdit(originalBytes, outputBytes);
          if (!verified) throw new Error(`Recorder ${row.id} changed native bytes outside the AAC priming edit`);
          if (verified.samples) {
            const nativeHash = new Uint8Array(await crypto.subtle.digest("SHA-256", originalBytes));
            row.aacPrimingEdit = { nativeBytes: original.size, outputBytes: data.size, samples: verified.samples,
              nativeSha256: Array.from(nativeHash, byte => byte.toString(16).padStart(2, "0")).join("") };
          }
        }
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", outputBytes));
        const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
        row.chunkChecksums.push({ bytes: data.size, sha256 });
      }).catch(error => state.errors.push(String(error))).finally(() => { pendingHashBytes -= data.size; });
    };
    const observeStop = () => {
      if (nativeChunks.length) state.errors.push(`Recorder ${row.id} ended with ${nativeChunks.length} native chunks undelivered`);
      row.stopped = performance.now();
      if (recorder.usesPaintedVideoFrames) row.paintedVideoStats = recorder.paintedVideoStats;
      if (recorder.mixedAudioClockStats) row.mixedAudioClock = recorder.mixedAudioClockStats;
      if (recorder.encoderPcmStats) row.encoderPcm = recorder.encoderPcmStats;
      if (recorder.deviceAudioClockStats) row.deviceAudioClock = recorder.deviceAudioClockStats;
      performance.mark(`soak:stopped:${markSuffix}`);
      void hashing.then(() => { row.flushed = true; });
    };

    const start = recorder.start;
    recorder.start = function (...args) {
      // Attach to the fully prepared recorder before the first native byte.
      // These listeners now see the same finalized events as storage and transfer.
      recorder.addEventListener("dataavailable", observeChunk);
      recorder.addEventListener("stop", observeStop);
      row.startRequested = performance.now();
      performance.mark(`soak:start:${markSuffix}`);
      const program = row.settings.some(track => track.kind === "video" && track.width === 1920 && track.height === 1080);
      if (program) {
        const lastPaint = window.__captureResources?.programCanvases[0]?.lastFrameAtMs;
        row.programPaintAgeAtStartMs = typeof lastPaint === "number" ? row.startRequested - lastPaint : null;
      }
      return start.apply(this, args);
    };
    const pause = recorder.pause;
    recorder.pause = function (...args) {
      row.pauseRequested = performance.now();
      performance.mark(`soak:pause:${markSuffix}`);
      return pause.apply(this, args);
    };
    const stop = recorder.stop;
    recorder.stop = function (...args) {
      row.stopRequested = performance.now();
      if (window.__frameWitness) row.frameWitness = window.__frameWitness.cut(stream.getVideoTracks()[0]?.id);
      performance.mark(`soak:stop:${markSuffix}`);
      return stop.apply(this, args);
    };
  }

  const nativeRecorder = window.MediaRecorder;
  window.MediaRecorder = class extends nativeRecorder {
    static isTypeSupported(mimeType) {
      if (useVp8Fallback && /\bvp9\b/i.test(mimeType)) return false;
      if (h264MimeType && mimeType.startsWith("video/") && mimeType !== h264MimeType) return false;
      return super.isTypeSupported(mimeType);
    }
    constructor(stream, ...args) {
      const video = stream?.getVideoTracks?.()[0]?.getSettings?.();
      if (programMimeType && video?.width === 1920 && video?.height === 1080 && args[0]?.mimeType) {
        args[0] = { ...args[0], mimeType: programMimeType };
      }
      super(stream, ...args);
      attachRecorder(this, stream, "media-recorder");
    }
  };
  window.addEventListener("studio-recording-recorder", ({ detail: { recorder, stream } }) => {
    attachRecorder(recorder, stream, "webcodecs");
  });
  const nativeSocket = window.WebSocket;
  window.WebSocket = class extends nativeSocket {
    constructor(...args) {
      super(...args);
      state.sockets.push(this);
      this.addEventListener("message", event => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === "recording-transfer-signal") state.transferSignals.push({ kind: message.payload.kind, at: performance.now() });
        } catch { /* Only the signaling message type is observed. */ }
      });
    }
  };
  const nativePeer = window.RTCPeerConnection;
  function observeChannel(channel) {
    const row = { channel, label: channel.label, opened: null, closed: null, messages: 0, receivedBytes: 0, sentMediaBytes: 0, sentMediaFrames: 0, control: [], rejections: [] };
    state.channels.push(row);
    function noteControl(direction, data) {
      if (row.label !== "rec-transfer" || typeof data !== "string") return;
      try {
        const message = JSON.parse(data);
        if (message.t === "ping" || message.t === "pong") return;
        const id = message.id ?? message.track?.id;
        const record = {
          direction, kind: message.t, at: performance.now(), offset: message.offset,
          available: message.track?.available, trackCount: message.tracks?.length, ok: message.ok,
          ...(typeof id === "string" && { trackId: id.slice(0, 128) }),
          ...(typeof message.totalBytes === "number" && { totalBytes: message.totalBytes }),
          ...(message.t === "done" && !message.ok && typeof message.error === "string" && { error: message.error.slice(0, 512) }),
        };
        row.control.push(record);
        if (message.t === "done" && message.ok === false && row.rejections.length < 8) row.rejections.push(record);
        if (row.control.length > 40) row.control.shift();
      } catch { /* Only protocol state is recorded. */ }
    }
    const nativeSend = channel.send.bind(channel);
    channel.send = data => {
      nativeSend(data);
      if (typeof data !== "string") { row.sentMediaBytes += data.byteLength || data.size || 0; row.sentMediaFrames += 1; }
      else noteControl("sent", data);
    };
    channel.addEventListener("open", () => { row.opened = performance.now(); });
    channel.addEventListener("close", () => { row.closed = performance.now(); });
    channel.addEventListener("message", event => {
      row.messages += 1;
      row.receivedBytes += typeof event.data === "string" ? event.data.length : event.data.byteLength || event.data.size || 0;
      noteControl("received", event.data);
    });
  }
  let nextPeerId = 0;
  window.RTCPeerConnection = class extends nativePeer {
    constructor(...args) {
      super(...args);
      state.peers.set(this, nextPeerId++);
      this.addEventListener("datachannel", event => observeChannel(event.channel));
    }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); observeChannel(channel); return channel; }
    close() {
      state.peers.delete(this);
      return super.close();
    }
  };
  if (meshProbe === "single" || meshProbe === "prefer-h264") {
    window.RTCPeerConnection.prototype.addTransceiver = function (track, init) {
      const camera = (track === "video" || track?.kind === "video") && init?.sendEncodings?.length > 1;
      if (camera && meshProbe === "single") {
        const { maxBitrate, maxFramerate } = init.sendEncodings[0];
        init = { ...init, sendEncodings: [{ maxBitrate, maxFramerate }] };
      }
      const transceiver = nativePeer.prototype.addTransceiver.call(this, track, init);
      if (camera && meshProbe === "prefer-h264") {
        const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs || [];
        const h264 = codec => codec.mimeType.toLowerCase() === "video/h264";
        if (codecs.some(h264)) transceiver.setCodecPreferences([...codecs.filter(h264), ...codecs.filter(codec => !h264(codec))]);
      }
      return transceiver;
    };
  }
  if (folder) window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("soak-recording-folder", { create: true });
}

async function instrument(context, name, folder = false) {
  await context.exposeBinding("__soakRecorderInterrupted", (_source, fault) => take.interrupt({ participant: name, ...fault }));
  if (witnessFrames) await context.addInitScript(installFrameWitness);
  context.on("page", page => page.on("console", message => {
    if (["warning", "error"].includes(message.type()) && /recording|recorder|transfer|storage|folder/i.test(message.text())) {
      (result.consoleWarnings ||= []).push({ participant: name, type: message.type(), message: message.text() });
    }
  }));
  await context.addInitScript({ content: "window.__verifyAacPrimingEdit = " + verifyAacPrimingEdit.toString() + ";" });
  await context.addInitScript(installObserver, { folder, useVp8Fallback, h264MimeType, programMimeType, meshProbe });
  await context.addInitScript(observeCaptureResources);
}

async function folderFiles(page, includeParts = false) {
  return page.evaluate(async includeParts => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("soak-recording-folder");
    const files = [];
    async function scan(directory, prefix = "") {
      for await (const [name, handle] of directory.entries()) {
        const relative = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "directory") {
          if (!name.endsWith(".parts")) {
            await scan(handle, relative);
          } else if (includeParts) {
            const summary = { path: relative, committedParts: 0, bytes: 0 };
            try {
              for await (const [partName, part] of handle.entries()) {
                if (part.kind !== "file" || !/^\d{6}\.part$/.test(partName)) continue;
                const file = await part.getFile();
                if (file.size) {
                  summary.committedParts++;
                  summary.bytes += file.size;
                }
              }
            } catch (error) {
              summary.scanError = String(error);
            }
            files.push(summary);
          }
        } else if (!name.endsWith(".crswap")) {
          const file = await handle.getFile();
          const entry = { path: relative, bytes: file.size };
          if (name === "take-manifest.json") {
            try { entry.manifest = JSON.parse(await file.text()); }
            catch (error) {
              if (!includeParts) throw error;
              entry.manifestError = String(error);
            }
          }
          files.push(entry);
        }
      }
    }
    await scan(root);
    return files;
  }, includeParts);
}

async function exportFile(page, relative, openObjectUrl, argument) {
  assert.ok(!relative.split("/").some(part => part === ".." || !part), "safe recording path");
  const target = path.join(artifactDir, "received", relative);
  await mkdir(path.dirname(target), { recursive: true });
  // Chromium streams disk-backed data without copying recording bytes through CDP.
  const objectUrl = await page.evaluate(openObjectUrl, argument);
  const filename = `studio-evidence-${randomUUID()}${path.extname(relative)}`;
  try {
    const [download] = await Promise.all([
      page.waitForEvent("download", {
        predicate: item => item.suggestedFilename() === filename,
        timeout: 30_000,
      }),
      page.evaluate(({ objectUrl, filename }) => {
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = filename;
        link.click();
      }, { objectUrl, filename }),
    ]);
    await download.saveAs(target);
  } finally {
    await page.evaluate(url => URL.revokeObjectURL(url), objectUrl).catch(() => {});
  }
  return target;
}

function exportFolderFile(page, relative) {
  return exportFile(page, relative, async relative => {
    let directory = await (await navigator.storage.getDirectory()).getDirectoryHandle("soak-recording-folder");
    const parts = relative.split("/");
    for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
    const file = await (await directory.getFileHandle(parts.at(-1))).getFile();
    return URL.createObjectURL(file);
  }, relative);
}

// When an exported copy differs, read the selected host file directly while
// the browser profile is still open. This locates loss before or after download.
async function inspectHostFile(page, relative, source) {
  return page.evaluate(async ({ relative, chunks }) => {
    let directory = await (await navigator.storage.getDirectory()).getDirectoryHandle("soak-recording-folder");
    const parts = relative.split("/");
    for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
    const file = await (await directory.getFileHandle(parts.at(-1))).getFile();
    let offset = 0;
    for (const [index, expected] of chunks.entries()) {
      const bytes = await file.slice(offset, offset + expected.bytes).arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
      if (sha256 !== expected.sha256) return { matches: false, index, offset, sha256, expected: expected.sha256 };
      offset += expected.bytes;
    }
    return { matches: offset === file.size, bytes: file.size };
  }, { relative, chunks: source.chunkChecksums });
}

// A failed rehearsal can leave finalized files, complete checkpoints, or only
// a committed prefix. Export the available evidence using the original floor.
async function inspectUnfinishedTracks(page, entries, sources) {
  const evidence = [];
  const inspected = new Set(result.tracks.filter(track => track.sha256).map(track => track.path));
  for (const entry of entries) {
    const isCheckpoint = entry.path.endsWith('.parts');
    const mediaPath = isCheckpoint ? entry.path.slice(0, -6) : entry.path;
    if (entry.bytes === 0 || entry.scanError || inspected.has(mediaPath) || !/\.(mp4|m4a|webm|ogg|wav)$/i.test(mediaPath)) continue;
    const row = { path: mediaPath, ...(isCheckpoint && { parts: entry.path }), availableBytes: entry.bytes };
    evidence.push(row);
    try {
      if (browserLocal) {
        row.file = await exportBrowserLocalFile(pages[seatNames.indexOf(entry.participantName)], entry);
      } else if (isCheckpoint) {
        row.file = await exportFile(page, 'checkpoints/' + mediaPath, async relative => {
          let directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('soak-recording-folder');
          for (const segment of relative.split('/')) directory = await directory.getDirectoryHandle(segment);
          const names = [];
          for await (const name of directory.keys()) if (/^\d{6}\.part$/.test(name)) names.push(name);
          const parts = [];
          for (const [i, name] of names.sort().entries()) {
            if (Number(name.slice(0, 6)) !== i + 1) break;
            const part = await (await directory.getFileHandle(name)).getFile();
            if (!part.size) break;
            parts.push(part);
          }
          return URL.createObjectURL(new Blob(parts));
        }, entry.path);
      } else {
        row.file = await exportFolderFile(page, mediaPath);
      }
      row.bytes = (await stat(row.file)).size;
      if (isCheckpoint && row.bytes < entry.bytes) row.checkpointError = 'A part is missing. Only the contiguous prefix was exported.';
      const directory = mediaPath.split('/').at(-2);
      const participant = entry.participantName || (directory === 'Program' ? seatNames[0] : directory);
      const kind = entry.kind || (directory === 'Program' ? 'program' : / ISO\./i.test(mediaPath) ? 'iso' : 'audio');
      const candidates = sources.filter(source => source.name === participant && (
        kind === 'program' ? source.width === 1920 : kind === 'iso' ? source.width === 1280 : !source.kinds.includes('video')
      ));
      const match = await matchRecordingPrefix(row.file, row.bytes, candidates);
      if (match) {
        Object.assign(row, match);
        if (match.firstMismatch) row.checksumError = `Original chunk ${match.firstMismatch.index} beginning at byte ${match.firstMismatch.offset} failed its checksum.`;
        else if (match.verifiedBytes === row.bytes) row.sha256 = match.prefixSha256;
      } else {
        row.checksumError = 'No whole original recorder chunks could be verified.';
      }
      row.metrics = await probeRecording(row.file, { minimumSeconds: requestedSeconds, maxEndpointOffsetMs: 40 });
    } catch (error) {
      row.error = error.message;
      if (error.packetMetrics) row.metrics = error.packetMetrics;
    }
  }
  return evidence;
}

async function browserLocalTracks(includePartial = false) {
  const bySeat = await Promise.all(pages.map((page, index) => eventually(() => page.evaluate(async ({ count, includePartial }) => {
    let recovery;
    try { recovery = await (await navigator.storage.getDirectory()).getDirectoryHandle("studio-recording-recovery"); }
    catch (error) { if (error.name === "NotFoundError") return includePartial ? [] : null; throw error; }
    const tracks = [];
    for await (const [id, directory] of recovery.entries()) {
      if (directory.kind !== "directory" || !/^take-[a-zA-Z0-9_-]+$/.test(id)) continue;
      const manifest = await directory.getFileHandle("recording.json");
      const { complete, kind, label, mimeType } = JSON.parse(await (await manifest.getFile()).text());
      if (complete || includePartial) tracks.push({ id, kind, label, mimeType });
    }
    return includePartial || tracks.length >= count ? tracks : null;
  }, { count: index === 0 ? 3 : 2, includePartial }), {
    timeout: 180_000, interval: 1000, message: `${seatNames[index]} finished its browser-local originals`,
  })));
  return bySeat.flatMap((tracks, index) => tracks.map(track => ({
    ...track, participantName: seatNames[index],
    origin: track.kind === "program" ? "program" : "browser-local",
    path: `${seatNames[index]}/${track.id}.${/^(audio|video)\/mp4/.test(track.mimeType) ? "mp4" : "webm"}`,
  })));
}

function exportBrowserLocalFile(page, track) {
  return exportFile(page, track.path, async ({ id, mimeType }) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("studio-recording-recovery");
    const directory = await root.getDirectoryHandle(id);
    const names = [];
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === "file" && /^chunk-\d{6,}\.part$/.test(name)) names.push(name);
    }
    names.sort();
    const chunks = [];
    for (const name of names) chunks.push(await (await directory.getFileHandle(name)).getFile());
    return URL.createObjectURL(new Blob(chunks, { type: mimeType }));
  }, { id: track.id, mimeType: track.mimeType });
}

try {
  harness = await startHarness({ artifactDir, shareBrowserProcess, distinctCameras, cameraFile: cameraFixture?.path, ...(process.env.SOAK_DIST_DIR ? { distDir: process.env.SOAK_DIST_DIR } : {}) });
  const hostContext = await harness.browser("soak-host");
  await instrument(hostContext, seatNames[0], !browserLocal);
  const { page: host, studioId } = await createStudio(hostContext, { url: harness.url, name: "Three-seat recording soak", hostName: seatNames[0], cameraLabel: cameraLabel(0) });
  pages.push(host);
  if (h264MimeType) {
    const supported = await host.evaluate(mimeType => MediaRecorder.isTypeSupported(mimeType), h264MimeType);
    result.nativeH264Supported = supported;
    assert.ok(supported, "Chromium must natively support H.264 and AAC MediaRecorder");
  }
  for (const name of seatNames.slice(1)) {
    const context = await harness.browser(name.replaceAll(" ", "-"));
    await instrument(context, name);
    // On a single machine the third browser can take longer to open its devices.
    const guest = await joinStudio(context, { url: harness.url, studioId, name, prejoinTimeout: 90_000, cameraLabel: cameraLabel(pages.length) });
    pages.push(guest);
    await admitGuest(host, name);
    await stageGuest(host, name);
    await guest.getByRole("region", { name: "Broadcast canvas", exact: true })
      .getByRole("group", { name: `Video feed: ${name} (you)`, exact: true }).waitFor();
  }
  // A staged tile can mount before a device has delivered a single picture.
  // Verify that every local preview plays before timing the complete take.
  // Cold-device readiness has separate coverage in the direct camera tests.
  result.previewReady = await Promise.all(pages.map(async (page, index) => {
    const label = `Video feed: ${seatNames[index]} (you)`;
    const preview = await page.waitForFunction(label => {
      const el = [...document.querySelectorAll('[role="group"]')].find(group => group.getAttribute('aria-label') === label)?.querySelector('video');
      if (!el || el.paused || el.readyState < 2 || !el.videoWidth || !el.videoHeight || el.currentTime < 0.1) return false;
      const [camera] = el.srcObject?.getVideoTracks?.() ?? [];
      if (!camera?.enabled || camera.muted || camera.readyState !== 'live') return false;
      return { label, width: el.videoWidth, height: el.videoHeight, seconds: el.currentTime };
    }, label, { timeout: 60_000, polling: 200 });
    try { return await preview.jsonValue(); } finally { await preview.dispose(); }
  }));
  await host.getByRole("button", { name: "More tools", exact: true }).click();
  await host.getByRole("button", { name: "Recordings", exact: true }).click();
  const destination = host.getByRole("region", { name: "Recording destination", exact: true });
  if (browserLocal) {
    await destination.getByText("Recordings save in this browser.", { exact: false }).waitFor();
  } else {
    await destination.getByRole("button", { name: "Choose recording folder", exact: true }).click();
    await destination.getByRole("status").filter({ hasText: "soak-recording-folder" }).waitFor();
  }
  await host.getByRole("button", { name: "Close recordings", exact: true }).click();
  if (traceSeats) seatTraces = await Promise.all(pages.map(async (page, index) => ({ cdp: await startSeatTrace(page), participant: seatNames[index] })));
  captureStarted = Date.now();
  await host.getByRole("button", { name: "Start recording", exact: true }).click();
  await host.getByRole("button", { name: "Stop recording", exact: true }).waitFor();
  // Readiness waits poll on a timer, not requestAnimationFrame: a GPU-less CI
  // host compositing the 1080p program can stop producing frames for long
  // periods, which starved rAF-polled checks (and Playwright click actionability)
  // while its recorders and JavaScript kept running. Assertions are unchanged.
  await Promise.all(pages.map(page => page.waitForFunction(() => window.__soak.recorders.filter(row => row.started !== null && row.stopped === null).length >= 2, undefined, { timeout: 60_000, polling: 500 })));
  if (!result.recorderInterruptions) captureStarted = Date.now();
  progressTimer = setInterval(() => console.log(JSON.stringify({ event: "recording-progress", elapsedSeconds: Math.round((Date.now() - captureStarted) / 1000), requestedSeconds })), 30_000);
  console.log(JSON.stringify({ event: "recording-started", qualification, captureDestination: result.captureDestination, requestedSeconds, artifactDir }));

  if (cameraFixture || distinctCameras || (expectWebCodecsOpus && !shareBrowserProcess)) {
    result.cameraDevices = await Promise.all(pages.map(async (page, i) => ({
      participant: seatNames[i], source: await page.evaluate(inspectActiveSoakCamera),
    })));
    await saveResult();
    for (const { participant, source } of result.cameraDevices) {
      // Separate browser processes each own a camera service with its own default device.
      const expectedLabel = cameraLabel(seatNames.indexOf(participant)) ?? cameraFixture?.name ?? "fake_device_0";
      const labelMatches = source?.label === expectedLabel || Boolean(cameraFixture && source?.label === cameraFixture.path);
      assert.ok(source?.live && source.enumerated && source.width === 1280 && source.height === 720
        && Math.abs(source.frameRate - 30) < 0.1 && labelMatches,
      `${participant}'s recording must use the selected native 720p30 camera (${expectedLabel}): ${JSON.stringify(source)}`);
    }
  }
  if (expectWebCodecs) {
    const testPages = expectWebCodecsOpus ? pages : [host];
    result.liveWebCodecsRecorders = (await Promise.all(testPages.map(async (page, index) => {
      const captures = await page.waitForFunction(expectedCount => {
        const video = window.__soak.recorders.filter(row => row.kinds.includes("video") && row.started !== null);
        if (video.length !== expectedCount || video.some(row => row.chunks < 2 || row.stopped !== null)) return null;
        return video.map(({ mimeType, pipeline, usesOwnedCameraFrames, usesPaintedVideoFrames, chunks }) => ({ mimeType, pipeline, usesOwnedCameraFrames, usesPaintedVideoFrames, chunks }));
      }, index === 0 ? 2 : 1, { timeout: 15_000, polling: 500 });
      const rows = await captures.jsonValue();
      await captures.dispose();
      return rows.map(row => ({ ...row, participant: seatNames[index] }));
    }))).flat();
    const unexpected = result.liveWebCodecsRecorders.filter(row => row.pipeline !== "webcodecs" || (expectWebCodecsOpus && !row.usesPaintedVideoFrames));
    // A live fallback is a qualification failure. Let healthy recorders finish
    // so their final files, transfer receipts and packet timing remain testable.
    if (unexpected.length) {
      result.errors.push(`The requested video recorder did not start for ${unexpected.map(row => `${row.participant} (${row.mimeType})`).join(", ")}`);
      await saveResult();
    }
    console.log(JSON.stringify({ event: unexpected.length ? "recording-profile-mismatch" : "incremental-webcodecs-video-confirmed", tracks: result.liveWebCodecsRecorders }));
  }

  if (h264MimeType) {
    // Support alone is insufficient if the MP4 recorder buffers video until Stop.
    await Promise.all(pages.map((page, index) => page.waitForFunction(expectedCount => {
      const video = window.__soak.recorders.filter(row => row.kinds.includes("video") && row.started !== null);
      return video.length === expectedCount && video.every(row => row.chunks >= 2 && row.stopped === null);
    }, index === 0 ? 2 : 1, { timeout: 15_000, polling: 500 })));
    result.liveVideoFragments = await Promise.all(pages.map((page, index) => page.evaluate(participant => ({
      participant,
      recorders: window.__soak.recorders.filter(row => row.kinds.includes("video") && row.started !== null)
        .map(({ mimeType, chunks }) => ({ mimeType, chunks })),
    }), seatNames[index])));
    console.log(JSON.stringify({ event: "incremental-h264-video-confirmed", tracks: result.liveVideoFragments }));
  }

  if (expectProgramHardware) {
    const available = await host.evaluate(async mimeType => {
      try {
        const support = await VideoEncoder.isConfigSupported({ codec: "avc1.640028", width: 1920, height: 1080, bitrate: 20_000_000, framerate: 30, hardwareAcceleration: "prefer-hardware" });
        return support.supported === true && /(?:Chrome|Chromium)\/\d+/.test(navigator.userAgent) && MediaRecorder.isTypeSupported(mimeType);
      } catch { return false; }
    }, PROGRAM_HARDWARE_MIME);
    // MP4 must arrive in fragments while recording (folder writes and crash recovery).
    const program = await host.waitForFunction(() => {
      const row = window.__soak.recorders.find(candidate => candidate.started !== null
        && candidate.settings.some(track => track.kind === "video" && track.width === 1920 && track.height === 1080));
      return row && row.chunks >= 2 && row.stopped === null ? { mimeType: row.mimeType, chunks: row.chunks } : null;
    }, undefined, { timeout: 15_000, polling: 500 });
    const constructorFallback = (result.consoleWarnings || []).some(warning => warning.participant === seatNames[0]
      && warning.message.includes("H.264 program recorder could not be created"));
    result.programHardware = { available, constructorFallback, ...(await program.jsonValue()) };
    await program.dispose();
    const programType = result.programHardware.mimeType.replace(/\s+/g, "").toLowerCase();
    assert.ok(available ? programType === PROGRAM_HARDWARE_MIME : programType.includes("vp9"),
      constructorFallback ? "The native H.264 program constructor failed after the browser reported support"
        : "The program recorder must match the reported H.264 recording capability");
    console.log(JSON.stringify({ event: "program-recorder-confirmed", programHardware: result.programHardware }));
  }

  if (!browserLocal) {
    const reconnectGuest = pages[1];
    await reconnectGuest.waitForFunction(seconds => window.__soak.recorders.some(row => row.started !== null && row.stopped === null && performance.now() - row.started >= seconds * 1000), Math.min(30, requestedSeconds / 3), { timeout: 60_000, polling: 500 });
    await reconnectGuest.waitForFunction(() => window.__soak.channels.some(row => row.label === "rec-transfer" && row.channel.readyState === "open" && row.sentMediaBytes > 0), undefined, { timeout: 60_000, polling: 500 });
    result.reconnect = await reconnectGuest.evaluate(() => {
      const state = window.__soak;
      const transfers = state.channels.filter(row => row.channel.readyState === "open" && row.label === "rec-transfer");
      if (!transfers.length) throw new Error("No open real recording data channel to interrupt");
      const sockets = state.sockets.filter(socket => socket.readyState === WebSocket.OPEN);
      if (!sockets.length) throw new Error("No open signaling socket to interrupt");
      const sentMediaBytesBefore = transfers.reduce((sum, row) => sum + row.sentMediaBytes, 0);
      if (!sentMediaBytesBefore) throw new Error("Reconnect must interrupt an active media transfer");
      const previousChannels = state.channels.length;
      for (const row of transfers) row.channel.close();
      for (const socket of sockets) socket.close(3001, "Synthetic soak reconnect");
      return { atSeconds: performance.now() / 1000, interruptedChannels: transfers.length, interruptedSockets: sockets.length, sentMediaBytesBefore, previousChannels };
    });
    result.reconnect.participant = seatNames[1];
    await reconnectGuest.waitForFunction(previous => window.__soak.channels.slice(previous).some(row => row.label === "rec-transfer" && row.channel.readyState === "open" && row.messages > 0 && row.sentMediaBytes > 0), result.reconnect.previousChannels, { timeout: 60_000, polling: 500 });
    result.reconnect.reconnected = true;
    result.reconnect.sentMediaBytesAfter = await reconnectGuest.evaluate(previous => window.__soak.channels.slice(previous).filter(row => row.label === "rec-transfer").reduce((sum, row) => sum + row.sentMediaBytes, 0), result.reconnect.previousChannels);
    console.log(JSON.stringify({ event: "guest-reconnected", reconnect: result.reconnect }));
  }
  await saveResult();
  if (meshProbe) {
    const seats = await Promise.all(pages.map((page, index) => page.evaluate(async participant => {
      const streams = [];
      for (const [peer, peerId] of window.__soak.peers) {
        if (peer.connectionState !== "connected") continue;
        const stats = await peer.getStats();
        for (const report of stats.values()) {
          if (report.type !== "outbound-rtp" || report.kind !== "video" || !report.framesEncoded) continue;
          streams.push({ peerId, rid: report.rid ?? null, frames: report.framesEncoded, codec: stats.get(report.codecId)?.mimeType,
            width: report.frameWidth, height: report.frameHeight, fps: report.framesPerSecond, encoder: report.encoderImplementation,
            powerEfficient: report.powerEfficientEncoder, encodeMsPerFrame: report.totalEncodeTime * 1000 / report.framesEncoded,
            limitation: report.qualityLimitationReason });
        }
      }
      return { participant, streams };
    }, seatNames[index])));
    result.meshProbe = { mode: meshProbe, seats };
    await saveResult();
  }
  // A genuine recorder error requests Stop independently, without waiting for
  // the other seats to reach a duration the failed seat can no longer reach.
  await take.waitForDuration(Promise.all(pages.map(page => page.waitForFunction(seconds => {
    const started = window.__soak.recorders.filter(row => row.started !== null);
    // Release the other Playwright polls during finalization after an error.
    if (started.length && started.every(row => row.stopRequested !== null || row.stopped !== null)) return true;
    const active = started.filter(row => row.stopped === null);
    return active.length >= 2 && active.every(row => performance.now() - row.started >= seconds * 1000);
  }, requestedSeconds + 0.5, { timeout: (requestedSeconds + 120) * 1000, polling: 500 }))));
  await take.stop();
  await saveResult();
  console.log(JSON.stringify({ event: "waiting-for-source-checksums" }));
  const sourceCaptures = await collectSourceChecksums();
  await finishSeatTraces();
  await saveResult();
  console.log(JSON.stringify({ event: "source-checksums-ready", recorders: sourceCaptures.map(({ name, id, bytes, chunks }) => ({ name, id, bytes, chunks })) }));
  let tracks;
  if (browserLocal) {
    tracks = await browserLocalTracks();
  } else {
    console.log(JSON.stringify({ event: "waiting-for-host-files" }));
    const files = await eventually(async () => {
      const files = await folderFiles(host);
      const manifest = files.find(file => file.manifest)?.manifest;
      return manifest?.tracks.length >= 7 && manifest.tracks.every(track => track.status === "complete" && track.startOffsetMs !== null
        && files.some(file => file.path === track.path && file.bytes === track.bytes)) ? files : null;
    }, { timeout: 180_000, interval: 1000, message: "All seven program/ISO/audio tracks and their capture timing must finish in the host folder" });
    result.manifest = files.find(file => file.manifest).manifest;
    tracks = result.manifest.tracks;
    assert.equal(tracks.filter(track => track.origin === "guest-transfer").length, 4, "both guests transfer their ISO and audio tracks");
  }
  assert.equal(tracks.length, 7, "exactly seven original tracks are saved");
  assert.equal(tracks.filter(track => track.origin === "program").length, 1, "one program mix is saved");
  for (const name of seatNames) {
    assert.ok(tracks.some(track => track.participantName === name && track.kind === "iso"), `${name} has an isolated camera/audio recording`);
    assert.ok(tracks.some(track => track.participantName === name && track.kind === "audio"), `${name} has an isolated microphone recording`);
  }
  const diagnostics = await Promise.all(pages.map((page, index) => page.evaluate(participant => ({
    participant,
    recorders: window.__soak.recorders.map(({ chunkChecksums, ...row }) => row),
    channels: window.__soak.channels.map(({ channel, ...row }) => ({ ...row, state: channel.readyState })),
    transferSignals: window.__soak.transferSignals,
    errors: window.__soak.errors,
    resources: window.__captureResources,
    ...(window.__frameWitness && { frameWitnessEncoders: window.__frameWitness.encoders }),
  }), seatNames[index])));
  result.diagnostics = diagnostics;
  if (expectNativeDrain) {
    const completed = diagnostics.flatMap(seat => seat.recorders.filter(row => row.stopped !== null));
    const video = completed.filter(row => row.kinds.includes("video"));
    assert.equal(video.length, 4, "All four video sources use the native drain comparison");
    assert.ok(video.every(row => row.pipeline === "media-recorder" && /\bvp9\b/i.test(row.mimeType)
      && row.pauseRequested !== null && row.pauseRequested < row.stopRequested),
      "Each native VP9 video source pauses intake before its recorder stops");
    assert.ok(completed.filter(row => !row.kinds.includes("video")).every(row => row.pauseRequested === null),
      "Audio-only sources still stop immediately");
  }
  if (browserLocal) {
    assert.equal(sourceCaptures.length, 7, "browser-local diagnostics require the same seven recording sources");
    assert.ok(sourceCaptures.every(source => source.pipeline === "media-recorder"), "all recorders use the native pipeline");
    assert.ok(diagnostics.every(seat => seat.channels.every(row => row.label !== "rec-transfer") && seat.transferSignals.length === 0),
      "browser-local capture does not start RTC recording collection");
  } else {
    assert.ok(diagnostics[0].channels.filter(row => row.label === "rec-transfer").reduce((sum, row) => sum + row.receivedBytes, 0) > 1_000_000, "host received recording bytes through real RTC data channels");
  }
  for (const { participant, errors } of diagnostics) {
    for (const error of errors) {
      const message = `${participant} recording: ${error}`;
      if (!result.errors.includes(message)) result.errors.push(message);
    }
  }
  console.log(JSON.stringify({ event: "checking-recorded-packets", tracks: tracks.length }));
  for (const track of tracks) {
    const name = track.origin === "program" ? seatNames[0] : track.participantName;
    let file;
    if (browserLocal) {
      file = await exportBrowserLocalFile(pages[seatNames.indexOf(name)], track);
      track.bytes = (await stat(file)).size;
    } else {
      assert.notEqual(track.startOffsetMs, null, `${track.label} has host-timeline start alignment`);
      file = await exportFolderFile(host, track.path);
    }
    assert.ok(track.bytes > 0, `${track.label} is non-empty`);
    const sources = sourceCaptures.filter(source => source.name === name && source.bytes === track.bytes);
    let matching;
    let digest;
    for (const source of sources) {
      digest = await verifyRecordingChunks(createReadStream(file, { highWaterMark: 256 * 1024 }), source.chunkChecksums);
      if (digest) {
        matching = source;
        break;
      }
    }
    let hostFileChecks;
    if (!matching && !browserLocal && sources.length) {
      hostFileChecks = [];
      for (const source of sources) {
        const check = await inspectHostFile(host, track.path, source);
        hostFileChecks.push({ recorder: source.id, ...check });
        if (!check.matches) continue;
        // Keep the first copy for diagnosis and export again from verified storage.
        await rename(file, file + ".first-export");
        file = await exportFolderFile(host, track.path);
        digest = await verifyRecordingChunks(createReadStream(file), source.chunkChecksums);
        if (digest) matching = source;
        break;
      }
    }
    // Preserve the other files and their timing evidence if one checksum fails.
    if (!matching) result.errors.push(`${track.label}: ${hostFileChecks?.some(check => check.matches)
      ? "downloaded bytes differ from the verified host file" : "saved bytes differ from the original recorder chunks"}`);
    // Capture runs an extra half second to allow endpoint packet quantization;
    // every encoded stream still must cover the full requested duration.
    const evidence = {
      ...track, file, sha256: digest, ...(hostFileChecks ? { hostFileChecks } : {}),
      source: matching ? { participant: matching.name, recorder: matching.id, pipeline: matching.pipeline, cameraSource: matching.cameraSource, usesOwnedCameraFrames: matching.usesOwnedCameraFrames, bytes: matching.bytes } : null,
    };
    try {
      const expectedVideoSize = track.origin === "program" ? { width: 1920, height: 1080 }
        : track.kind === "iso" ? { width: 1280, height: 720 } : undefined;
      evidence.metrics = await probeRecording(file, { minimumSeconds: requestedSeconds, expectedVideoSize, maxEndpointOffsetMs: 40 });
      if (matching && expectWebCodecs && (track.origin === "program" || ((expectWebCodecsOpus || track.origin === "host") && track.kind === "iso"))) {
        assert.equal(matching.pipeline, "webcodecs", `${track.label} must be captured with the studio WebCodecs encoder`);
      }
      if (matching && expectOwnedCameraFrames && (track.kind === "iso" || track.origin === "program")) {
        assert.equal(matching.usesOwnedCameraFrames, track.kind === "iso", `${name} ${track.label} must use the selected video frame ownership`);
      }
      if (matching && (expectPacedCamera || expectWebCodecsOpus) && track.kind === "iso") {
        const modes = expectWebCodecsOpus ? ["processor"] : ["processor", "playback"];
        assert.ok(modes.includes(matching.cameraSource?.mode), `${track.label} must use the paced camera capture path`);
      }
      const hardwareProgram = expectProgramHardware && track.origin === "program" && result.programHardware?.available;
      if (expectedVideoSize && (expectPacedCamera || h264MimeType || expectWebCodecsH264 && matching?.pipeline === "webcodecs" || hardwareProgram)) {
        const video = evidence.metrics.timelines.find(stream => stream.kind === "video");
        assert.equal(video?.codec, "h264", "Encoded H.264 video");
        if (hardwareProgram) assert.equal(video.codecTag, "avc3", "Program MP4 preserves in-band H.264 configuration");
        assert.equal(evidence.metrics.timelines.find(stream => stream.kind === "audio")?.codec, expectWebCodecsOpus ? "opus" : "aac", "Encoded audio matches the selected recording profile");
      }
      if (track.kind === "iso" || track.origin === "program") assert.notEqual(evidence.metrics.avDriftMs, null, `${track.label} contains both A/V streams`);
    } catch (error) {
      evidence.metricError = error.message;
      if (error.packetMetrics) evidence.metrics = error.packetMetrics;
      result.errors.push(`${track.label}: ${error.message}`);
    }
    result.tracks.push(evidence);
    await saveResult();
  }
  for (const [width, height] of [[1000, 625], [1440, 900], [390, 844]]) {
    await host.setViewportSize({ width, height });
    await screenshot(host, artifactDir, `soak-complete-${width}`);
  }
  assert.deepEqual(harness.pageErrors, [], "no browser application errors during soak");
  assert.deepEqual(harness.cspViolations, [], "no CSP violations during soak");
  assert.equal(result.errors.length, 0, "Every recorder and track must pass capture and packet integrity checks; see per-track evidence");
  result.passed = true;
  result.completedAt = new Date().toISOString();
  console.log(JSON.stringify({ event: "recording-soak-complete", qualification, tracks: result.tracks.length, artifactDir }));
} catch (error) {
  clearInterval(progressTimer);
  result.errors.push(error.stack || String(error));
  console.error(error);
  process.exitCode = 1;
  await finishSeatTraces().catch(() => {});
  await saveResult();
  if (result.recorderInterruptions && !result.sourceChecksums) {
    // A recorder may fail during the initial live-fragment or reconnect
    // checks. Its error binding already requested the same real host Stop.
    await take.stop().catch(failure => result.errors.push(`Host Stop failed: ${failure.message}`));
    await collectSourceChecksums();
    await saveResult();
  }
  if (!browserLocal && pages[0]) result.failureFolder = await folderFiles(pages[0], true).catch(failure => ({ error: String(failure) }));
  if (browserLocal && result.recorderInterruptions) result.failureFolder = await browserLocalTracks(true).catch(failure => ({ error: String(failure) }));
  await saveResult();
  result.failureDiagnostics = await Promise.all(pages.map((page, index) => page.evaluate(participant => ({
    participant,
    recorders: window.__soak?.recorders.map(({ chunkChecksums, ...row }) => row),
    errors: window.__soak?.errors,
    channels: window.__soak?.channels.map(({ channel, ...row }) => ({ ...row, state: channel.readyState })),
    transferSignals: window.__soak?.transferSignals,
    resources: window.__captureResources,
  }), seatNames[index]).catch(failure => ({ participant: seatNames[index], error: String(failure) }))));
  await saveResult();
  if (Array.isArray(result.failureFolder) && result.sourceChecksums) {
    result.unfinishedTrackEvidence = await inspectUnfinishedTracks(pages[0], result.failureFolder, result.sourceChecksums);
    await saveResult();
  }
  await Promise.allSettled(pages.map((page, index) => screenshot(page, artifactDir, `failure-${index}`)));
} finally {
  clearInterval(progressTimer);
  await saveResult();
  await harness?.close();
}
