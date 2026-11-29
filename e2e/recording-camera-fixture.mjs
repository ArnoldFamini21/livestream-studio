import assert from "node:assert/strict";
import { open } from "node:fs/promises";
import path from "node:path";

/** Chromium's file device accepts uncompressed, six-byte FRAME-delimited I420.
 * Validate before starting three browsers so an invalid file cannot silently
 * select a fallback source or fail inside the capture process. */
export async function inspectSoakCameraFile(file) {
  const absolute = path.resolve(file);
  assert.equal(path.extname(absolute).toLowerCase(), ".y4m", "The recording camera fixture must be a .y4m file");
  const handle = await open(absolute, "r");
  try {
    const info = await handle.stat();
    assert.ok(info.isFile(), "The recording camera fixture must be a regular file");
    const prefix = Buffer.alloc(200);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const headerEnd = prefix.subarray(0, bytesRead).indexOf(10);
    assert.ok(headerEnd > 0 && headerEnd + 6 < bytesRead, "The Y4M header must fit Chromium's first 200 bytes");
    const [magic, ...tokens] = prefix.toString("ascii", 0, headerEnd).split(" ");
    const format = Object.fromEntries(tokens.map(token => [token[0], token.slice(1)]));
    assert.ok(magic === "YUV4MPEG2" && format.W === "1280" && format.H === "720" && format.F === "30:1"
      && format.I === "p" && [undefined, "420", "420jpeg", "420mpeg2", "420paldv"].includes(format.C),
    "Use progressive 1280x720, 30 fps, 8-bit I420 Y4M");
    const frameBytes = 1280 * 720 * 3 / 2;
    const stride = 6 + frameBytes;
    const frames = (info.size - headerEnd - 1) / stride;
    assert.ok(Number.isSafeInteger(frames) && frames >= 2, "The Y4M fixture must contain at least two complete frames");
    const marker = Buffer.alloc(6);
    for (const n of new Set([0, 1, frames - 1])) {
      await handle.read(marker, 0, marker.length, headerEnd + 1 + n * stride);
      assert.equal(marker.toString("ascii"), "FRAME\n", "Y4M frames must use Chromium's simple FRAME delimiter");
    }
    return { path: absolute, name: path.basename(absolute), bytes: info.size, frames, width: 1280, height: 720, fps: 30 };
  } finally {
    await handle.close();
  }
}

/** Browser-side inspection of the actual capture track after recording starts. */
export async function inspectActiveSoakCamera() {
  const { recorders, recorderTracks } = window.__soak;
  const recorder = recorders.find(row => row.started !== null && row.stopped === null
    && row.settings.some(track => track.kind === "video" && track.width === 1280 && track.height === 720));
  const originalId = recorder?.cameraSource?.trackId ?? recorder?.settings.find(track => track.kind === "video")?.trackId;
  const input = recorderTracks.find(entry => entry.recorderId === recorder?.id && entry.track.id === originalId)?.track;
  if (!input) return null;
  const { deviceId, width, height, frameRate } = input.getSettings();
  const enumerated = (await navigator.mediaDevices.enumerateDevices())
    .find(device => device.kind === "videoinput" && device.deviceId === deviceId);
  return {
    label: input.label, width, height, frameRate, trackId: input.id, live: input.readyState === "live",
    enumerated: Boolean(deviceId && enumerated?.label === input.label), cameraPath: recorder.cameraSource?.mode ?? "direct",
  };
}
