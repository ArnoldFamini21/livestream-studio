/**
 * Attribute recording frame loss to a pipeline stage from a SOAK_TRACE run:
 *   node e2e/recording-trace-analysis.mjs ARTIFACT_DIR
 *
 * Chromium runs MediaRecorder encoders on shared pool threads, so frames are
 * attributed by the work inside each Encoder::StartFrameEncode: a nested
 * PreEncodeFrame marks canvas (converted) or camera (unconverted) input, and the
 * nested libvpx calls carry the frame's media timestamp. A StartFrameEncode
 * without PreEncodeFrame is a frame the recorder dropped at intake.
 *
 * Per recorder, relative to its start mark: camera buffers reaching the browser
 * process (source), frames accepted and encoded, intake drops, encode time,
 * and the muxed packets. Encoded frames missing from the file were lost after
 * encoding (Chromium discards in-flight encoder work on Stop).
 */
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const dir = path.resolve(process.argv[2] || ".");
const result = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
const GAP_MS = 200;

function gapsIn(times, from, to) {
  const found = [];
  let previous = from;
  for (const t of [...times.filter(value => value >= from && value <= to), to]) {
    if (t - previous > GAP_MS) found.push({ atMs: Math.round(previous - from), ms: Math.round(t - previous) });
    previous = t;
  }
  return found.sort((a, b) => b.ms - a.ms).slice(0, 6);
}

function perSecond(times, from, to) {
  const bins = new Array(Math.max(1, Math.ceil((to - from) / 1000))).fill(0);
  for (const t of times) if (t >= from && t < to) bins[Math.floor((t - from) / 1000)]++;
  return bins.join(" ");
}

function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(1));
}

async function packets(file, stream) {
  const { stdout } = await execFileAsync(process.env.FFPROBE_PATH || "ffprobe", [
    "-v", "error", "-select_streams", stream, "-show_entries", "packet=pts_time,duration_time", "-of", "json", file,
  ], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout).packets.map(packet => ({ ptsMs: Number(packet.pts_time) * 1000, durMs: Number(packet.duration_time || 0) * 1000 }));
}

const report = { artifactDir: dir, encoderProfile: result.encoderProfile, seats: [] };
for (const trace of result.traces || []) {
  if (!trace.file) { report.seats.push({ participant: trace.participant, error: trace.error }); continue; }
  const { events, dataLossOccurred } = JSON.parse(await readFile(trace.file, "utf8"));
  const ms = event => event.ts / 1000;
  const marks = events.filter(event => event.name.startsWith("soak:")).map(event => {
    const [, kind, id, size] = event.name.split(":");
    return { kind, id: Number(id), size, ms: ms(event) };
  });
  const capture = events.filter(event => event.name === "VideoCaptureController::OnFrameReadyInBuffer").map(ms).sort((a, b) => a - b);
  const byThread = new Map();
  for (const event of events) {
    if (!byThread.has(event.tid)) byThread.set(event.tid, []);
    byThread.get(event.tid).push(event);
  }
  const accepted = [];
  const dropped = [];
  for (const threadEvents of byThread.values()) {
    threadEvents.sort((a, b) => a.ts - b.ts);
    for (const [index, event] of threadEvents.entries()) {
      if (event.name !== "Encoder::StartFrameEncode") continue;
      const end = event.ts + (event.dur || 0);
      const nested = [];
      for (let next = index + 1; next < threadEvents.length && threadEvents[next].ts <= end; next++) nested.push(threadEvents[next]);
      const pre = nested.find(item => item.name === "PreEncodeFrame");
      if (!pre) { dropped.push(ms(event)); continue; }
      const encodes = nested.filter(item => item.name === "vpx_codec_encode");
      const mediaUs = encodes[0]?.args?.timestamp;
      if (!Number.isFinite(mediaUs)) continue;
      accepted.push({
        ms: ms(event), mediaUs, converted: Boolean(pre.args?.converted),
        encodeMs: encodes.reduce((sum, item) => sum + (item.dur || 0) / 1000, 0), totalMs: (event.dur || 0) / 1000,
      });
    }
  }
  // Each recorder input has its own capture timebase, so (encode start - media
  // time) is constant per input apart from pipeline latency. Inputs differ by
  // seconds; split the sorted offsets at gaps over one second.
  accepted.sort((a, b) => (a.ms - a.mediaUs / 1000) - (b.ms - b.mediaUs / 1000));
  const clusters = [];
  for (const frame of accepted) {
    const offset = frame.ms - frame.mediaUs / 1000;
    const last = clusters.at(-1);
    if (last && offset - last.lastOffset <= 1000) { last.frames.push(frame); last.lastOffset = offset; }
    else clusters.push({ frames: [frame], firstOffset: offset, lastOffset: offset });
  }
  const frames = { canvas: [], camera: [], dropped };
  for (const cluster of clusters) {
    const kind = cluster.frames.filter(frame => frame.converted).length * 2 > cluster.frames.length ? "canvas" : "camera";
    if (cluster.frames.length > frames[kind].length) {
      frames[kind] = cluster.frames.map(frame => ({ ...frame, latencyMs: frame.ms - frame.mediaUs / 1000 - cluster.firstOffset }));
    }
  }
  const seat = { participant: trace.participant, dataLossOccurred, droppedAtIntake: frames.dropped.length, recorders: [] };
  for (const kind of ["canvas", "camera"]) {
    const list = frames[kind].sort((a, b) => a.ms - b.ms);
    if (!list.length) continue;
    const size = kind === "canvas" ? "1920x1080" : "1280x720";
    const start = marks.find(mark => mark.kind === "start" && mark.size === size);
    const stop = marks.find(mark => mark.kind === "stop" && mark.size === size);
    const pause = marks.find(mark => mark.kind === "pause" && mark.size === size);
    if (!start || !stop) { seat.recorders.push({ kind, error: "missing start/stop mark" }); continue; }
    const intakeEnd = pause?.ms ?? stop.ms;
    const label = kind === "canvas" ? "Program mix" : `${trace.participant} ISO`;
    const row = {
      label, kind,
      windowMs: Math.round(intakeEnd - start.ms),
      source: kind === "camera" ? { frames: capture.filter(t => t >= start.ms && t <= intakeEnd).length, gaps: gapsIn(capture, start.ms, intakeEnd), perSecond: perSecond(capture, start.ms, intakeEnd) } : null,
      encoded: { frames: list.filter(frame => frame.ms >= start.ms && frame.ms <= intakeEnd).length, gaps: gapsIn(list.map(frame => frame.ms), start.ms, intakeEnd), perSecond: perSecond(list.map(frame => frame.ms), start.ms, intakeEnd) },
      encodeMs: { mean: Number((list.reduce((sum, frame) => sum + frame.encodeMs, 0) / list.length).toFixed(1)), p95: quantile(list.map(frame => frame.encodeMs), 0.95), max: quantile(list.map(frame => frame.encodeMs), 1) },
      // Capture-to-encode-start delay above the input's fastest frame.
      extraLatencyMs: { p50: quantile(list.map(frame => frame.latencyMs), 0.5), p95: quantile(list.map(frame => frame.latencyMs), 0.95), max: quantile(list.map(frame => frame.latencyMs), 1) },
      busy: Number((list.filter(frame => frame.ms >= start.ms && frame.ms <= intakeEnd).reduce((sum, frame) => sum + frame.totalMs, 0) / (intakeEnd - start.ms)).toFixed(2)),
      atStop: {
        lastSourceFrameBeforeStopMs: kind === "camera" ? Math.round(stop.ms - Math.max(...capture.filter(t => t <= stop.ms))) : null,
        lastEncodeStartBeforeStopMs: Math.round(stop.ms - Math.max(...list.filter(frame => frame.ms <= stop.ms).map(frame => frame.ms))),
        encodesStartedAfterPause: pause ? list.filter(frame => frame.ms > pause.ms && frame.ms <= stop.ms).length : null,
        encodesStartedAfterStop: list.filter(frame => frame.ms > stop.ms).length,
        sourceFramesInLast500ms: kind === "camera" ? capture.filter(t => t > intakeEnd - 500 && t <= intakeEnd).length : null,
        encodedInLast500ms: list.filter(frame => frame.ms > intakeEnd - 500 && frame.ms <= intakeEnd).length,
      },
    };
    const track = (result.tracks || []).find(candidate => candidate.label === label);
    if (track?.file) {
      const video = await packets(track.file, "v:0");
      const audio = await packets(track.file, "a:0");
      const pts = video.map(packet => packet.ptsMs);
      const firstEncoded = list.find(frame => frame.ms >= start.ms - 100 && Number.isFinite(frame.mediaUs));
      const media = list.filter(frame => frame.ms >= (firstEncoded?.ms ?? start.ms) && Number.isFinite(frame.mediaUs));
      // Muxed PTS and encoder timestamps share the capture timebase; align the first frames.
      const offset = (firstEncoded?.mediaUs ?? 0) / 1000 - pts[0];
      const inFile = new Set(pts.map(value => Math.round(value)));
      const missing = media.filter(frame => ![-1, 0, 1].some(delta => inFile.has(Math.round(frame.mediaUs / 1000 - offset) + delta)));
      const audioEnd = audio.length ? audio.at(-1).ptsMs + audio.at(-1).durMs : null;
      row.file = {
        videoPackets: pts.length, encodedFrames: media.length,
        encodedNotInFile: missing.length,
        encodedNotInFileStartedBeforeStopMs: missing.slice(-6).map(frame => Math.round(stop.ms - frame.ms)),
        videoEndMs: Math.round(pts.at(-1) + (video.at(-1).durMs || 33)),
        audioEndMs: audioEnd === null ? null : Math.round(audioEnd),
        audioMinusVideoEndMs: audioEnd === null ? null : Math.round(audioEnd - (pts.at(-1) + (video.at(-1).durMs || 33))),
        fileGaps: (() => {
          const found = [];
          for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > GAP_MS) found.push({ atMs: Math.round(pts[i - 1]), ms: Math.round(pts[i] - pts[i - 1]) });
          return found.sort((a, b) => b.ms - a.ms).slice(0, 6);
        })(),
      };
    }
    seat.recorders.push(row);
  }
  // Passive MediaStreamTrack.stats samples (camera totals and discards per second).
  const diagnostics = (result.diagnostics || result.failureDiagnostics || []).find(item => item.participant === trace.participant);
  const samples = diagnostics?.resources?.trackStats?.samples?.filter(sample => sample.kind === "video") || [];
  if (samples.length > 1) {
    const deltas = [];
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].id !== samples[i - 1].id) continue;
      const seconds = (samples[i].at - samples[i - 1].at) / 1000;
      deltas.push(`${Math.round((samples[i].total - samples[i - 1].total) / seconds)}/${Math.round((samples[i].discarded - samples[i - 1].discarded) / seconds)}`);
    }
    seat.cameraTrackStats = { note: "per second: totalFrames/discardedFrames", series: deltas.join(" ") };
  }
  report.seats.push(seat);
}
await writeFile(path.join(dir, "trace-analysis.json"), JSON.stringify(report, null, 2));
for (const seat of report.seats) {
  console.log(`\n## ${seat.participant}${seat.dataLossOccurred ? " (trace data loss)" : ""}${seat.error ? ` ${seat.error}` : ""} intake drops (all recorders): ${seat.droppedAtIntake}`);
  if (seat.cameraTrackStats) console.log(`  track.stats ${seat.cameraTrackStats.note}: ${seat.cameraTrackStats.series}`);
  for (const row of seat.recorders || []) {
    if (row.error) { console.log(`  ${row.kind}: ${row.error}`); continue; }
    console.log(`  ${row.label} (${row.kind}) window ${row.windowMs} ms busy=${row.busy} encodeMs=${JSON.stringify(row.encodeMs)} extraLatencyMs=${JSON.stringify(row.extraLatencyMs)}`);
    if (row.source) console.log(`    source   n=${row.source.frames} gaps=${JSON.stringify(row.source.gaps)}\n             /s ${row.source.perSecond}`);
    console.log(`    encoded  n=${row.encoded.frames} gaps=${JSON.stringify(row.encoded.gaps)}\n             /s ${row.encoded.perSecond}`);
    console.log(`    atStop   ${JSON.stringify(row.atStop)}`);
    if (row.file) console.log(`    file     ${JSON.stringify(row.file)}`);
  }
}
