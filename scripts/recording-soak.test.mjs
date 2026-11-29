import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyRecordingChunks } from "../e2e/recording-checksums.mjs";
import { inspectPacketTimeline } from "../e2e/recording-metrics.mjs";

function fixture({ audioEnd = 1.99, videoEnd = 1.98 } = {}) {
  return {
    streams: [{ index: 0, codec_type: "video" }, { index: 1, codec_type: "audio" }],
    packets: [
      ...[0, 0.5, 1, 1.5, videoEnd].map(pts => ({ stream_index: 0, pts_time: String(pts), duration_time: "0.02" })),
      ...[0, 0.5, 1, 1.5, audioEnd].map(pts => ({ stream_index: 1, pts_time: String(pts), duration_time: "0.01" })),
    ],
  };
}

test("recording soak checks actual encoded A/V packet spans", () => {
  const result = inspectPacketTimeline(fixture(), { minimumSeconds: 2 });
  assert.equal(result.avDriftMs, 0);
  assert.equal(result.timelines.length, 2);
  assert.equal(result.timelines[0].maxGapSeconds, 0.5);
  assert.ok(Math.abs(result.avTimestampSpanDifferenceMs + 10) < 1e-6);
  assert.equal(result.timelines[0].medianPacketGapSeconds, 0.5);
});

test("recording soak rejects missing tracks and non-finite timestamps", () => {
  assert.throws(() => inspectPacketTimeline({ streams: [], packets: [] }), /encoded audio or video/);
  const probe = fixture();
  probe.packets[1].pts_time = "N/A";
  assert.throws(() => inspectPacketTimeline(probe), /finite presentation timestamp/);
});

test("recording soak rejects timestamp regressions rather than sorting them away", () => {
  const probe = fixture();
  probe.packets[2].pts_time = "0.4";
  assert.throws(() => inspectPacketTimeline(probe), /timestamp regressed/);
});

test("recording soak rejects packet gaps above one second", () => {
  const probe = fixture();
  probe.packets[4].pts_time = "2.7";
  assert.throws(() => inspectPacketTimeline(probe), error => {
    assert.match(error.message, /1\.200s packet gap/);
    assert.equal(error.packetMetrics.timelines[0].maxGapStartSeconds, 1.5);
    assert.equal(error.packetMetrics.timelines[0].lastSeconds, 2.7);
    assert.equal(error.packetMetrics.timelines[0].lastPacketDurationSeconds, 0.02);
    assert.deepEqual(error.packetMetrics.timelines[0].tailPacketTimestamps, [0, 0.5, 1, 1.5, 2.7]);
    assert.equal(error.packetMetrics.timelines[1].packets, 5);
    return true;
  });
});

test("recording soak detects a stalled final picture even if audio ends with it", () => {
  const probe = fixture();
  probe.packets[4].duration_time = "1.5";
  probe.packets.push({ stream_index: 1, pts_time: "2.7", duration_time: "0.01" },
    { stream_index: 1, pts_time: "3.47", duration_time: "0.01" });
  assert.throws(() => inspectPacketTimeline(probe), /held its final picture for 1.500s/);
});

test("recording soak fails at forty milliseconds of A/V drift", () => {
  assert.throws(() => inspectPacketTimeline(fixture({ audioEnd: 2.04 })), /media-clock drift/);
  assert.throws(() => inspectPacketTimeline(fixture({ audioEnd: 2.03 })), /media-clock drift/);
});

test("recording soak fails when a capture ends early", () => {
  assert.throws(() => inspectPacketTimeline(fixture(), { minimumSeconds: 1200 }), /expected at least 1200/);
});

test("recording soak checks the encoded video dimensions rather than the input settings", () => {
  const probe = fixture();
  Object.assign(probe.streams[0], { width: 1280, height: 720 });
  assert.equal(inspectPacketTimeline(probe, { expectedVideoSize: { width: 1280, height: 720 } }).timelines[0].width, 1280);
  assert.throws(() => inspectPacketTimeline(probe, { expectedVideoSize: { width: 1920, height: 1080 } }), /1280x720, expected 1920x1080/);
});

test("recording soak ignores a fixed initial A/V offset when measuring drift", () => {
  const probe = fixture();
  for (const packet of probe.packets.filter(packet => packet.stream_index === 1)) packet.pts_time = String(Number(packet.pts_time) + 0.15);
  assert.ok(inspectPacketTimeline(probe).avDriftMs < 1e-6);
  assert.throws(() => inspectPacketTimeline(probe, { maxEndpointOffsetMs: 40 }), /A\/V start offset/);
});


test("recording soak measures playable audio and retains the raw encoder packets", () => {
  const probe = fixture();
  probe.streams[1].sample_rate = "48000";
  const audio = probe.packets.filter(row => row.stream_index === 1);
  audio[0].pts_time = "-0.044";
  assert.throws(() => inspectPacketTimeline(probe, { maxEndpointOffsetMs: 40 }), /start offset/);
  audio[0].side_data_list = [{ side_data_type: "Skip Samples", skip_samples: 2112 }];
  audio.at(-1).duration_time = "0.060";
  assert.throws(() => inspectPacketTimeline(probe, { maxEndpointOffsetMs: 40 }), /end offset/);
  audio.at(-1).side_data_list = [{ side_data_type: "Skip Samples", discard_padding: 2400 }];
  const result = inspectPacketTimeline(probe, { minimumSeconds: 2, maxEndpointOffsetMs: 40 });
  assert.equal(result.timelines[1].firstPacketSeconds, -0.044);
  assert.equal(result.timelines[1].firstSeconds, 0);
  assert.equal(result.timelines[1].packetEndSeconds, 2.05);
  assert.ok(Math.abs(result.timelines[1].endSeconds - 2) < 1e-9);
  delete probe.streams[1].sample_rate;
  assert.throws(() => inspectPacketTimeline(probe), /sample rate/);
});

test("recording soak rejects absent or empty timestamps rather than coercing them to zero", () => {
  for (const value of [null, undefined, "", " "]) {
    const probe = fixture();
    probe.packets[0].pts_time = value;
    assert.throws(() => inspectPacketTimeline(probe), /numeric presentation timestamp/);
  }
});

test("recording soak compares bytes at exact recorder chunk boundaries", async () => {
  const chunks = [Buffer.from("first"), Buffer.from("chunk"), Buffer.from("last")];
  const sha256 = buffer => createHash("sha256").update(buffer).digest("hex");
  const checksums = chunks.map(chunk => ({ bytes: chunk.length, sha256: sha256(chunk) }));
  const file = Buffer.concat(chunks);
  // One recorder chunk spans two file reads and one file read spans two chunks.
  const reads = [file.subarray(0, 3), file.subarray(3, 11), file.subarray(11)];
  assert.equal(await verifyRecordingChunks(reads, checksums), sha256(file));
  assert.equal(await verifyRecordingChunks([file.subarray(0, -1)], checksums), null);
  assert.equal(await verifyRecordingChunks([file, Buffer.from("extra")], checksums), null);
  assert.equal(await verifyRecordingChunks([chunks[1], chunks[0], chunks[2]], checksums), null);
  const altered = Buffer.from(file);
  altered[6] ^= 1;
  assert.equal(await verifyRecordingChunks([altered], checksums), null);
});

test("native integrity permits exactly one AAC priming edit and detects changed media", async () => {
  const { verifyAacPrimingEdit } = await import("../e2e/recording-checksums.mjs");
  const words = (...values) => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((n, index) => bytes.writeUInt32BE(n, index * 4));
    return bytes;
  };
  const box = (tag, ...children) => {
    const content = Buffer.concat(children);
    return Buffer.concat([words(content.length + 8), Buffer.from(tag), content]);
  };
  const audio = box("mdia", box("hdlr", words(0, 0, 0x736f756e)));
  const edit = box("edts", box("elst", words(0, 1, 0, 2112, 65536)));
  const media = box("mdat", Buffer.from([17, 18, 19, 20]));
  const build = (edited, payload = media) => Buffer.concat([box("moov", box("trak", ...(edited ? [edit] : []), audio)), payload]);
  const original = build(false);
  const corrected = build(true);
  assert.deepEqual(verifyAacPrimingEdit(original, original), { samples: 0 });
  assert.deepEqual(verifyAacPrimingEdit(original, corrected), { samples: 2112 });
  const altered = Buffer.from(corrected);
  altered[altered.length - 1] ^= 1;
  assert.equal(verifyAacPrimingEdit(original, altered), null);
  const wrongRate = Buffer.from(corrected);
  wrongRate.writeUInt32BE(0, wrongRate.indexOf("elst") + 20);
  assert.equal(verifyAacPrimingEdit(original, wrongRate), null);
  assert.equal(verifyAacPrimingEdit(corrected, original), null);
});

test("camera diagnostics validate complete native 720p Y4M frames before opening browsers", async () => {
  const { inspectSoakCameraFile } = await import("../e2e/recording-camera-fixture.mjs");
  const { mkdtemp, open, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "soak-camera-"));
  try {
    const fixture = join(dir, "moving camera.y4m");
    const header = Buffer.from("YUV4MPEG2 W1280 H720 F30:1 Ip A1:1 C420jpeg\n");
    const frame = Buffer.alloc(1280 * 720 * 3 / 2);
    await writeFile(fixture, Buffer.concat([header, Buffer.from("FRAME\n"), frame, Buffer.from("FRAME\n"), frame]));
    assert.equal((await inspectSoakCameraFile(fixture)).frames, 2);
    const handle = await open(fixture, "r+");
    try { await handle.write("BROKEN", header.length + frame.length + 6, "ascii"); } finally { await handle.close(); }
    await assert.rejects(inspectSoakCameraFile(fixture), /simple FRAME delimiter/);
    await writeFile(fixture, Buffer.concat([header, Buffer.from("FRAME\n"), frame]));
    await assert.rejects(inspectSoakCameraFile(fixture), /at least two complete frames/);
    await writeFile(fixture, Buffer.concat([Buffer.from(header.toString().replace("F30:1", "F24:1")), Buffer.alloc(256)]));
    await assert.rejects(inspectSoakCameraFile(fixture), /progressive 1280x720, 30 fps/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
