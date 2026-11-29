/** Decode the frame witnesses from the exact, checksum-verified take files. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

assert.ok(process.argv[2], 'Provide the result.json path from a SOAK_FRAME_WITNESS run');
const resultFile = path.resolve(process.argv[2]);
const result = JSON.parse(await readFile(resultFile, 'utf8'));
const report = [];
const videoTracks = result.tracks.filter(track => track.origin === 'program' || track.kind === 'iso');
assert.equal(videoTracks.length, 4, 'The witness requires all four finished video files');
const round = number => Math.round(number * 10) / 10;
const median = numbers => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)];
for (const track of videoTracks) {
  assert.ok(track.sha256 && track.source, 'The decoded file must match the original recorder bytes');
  const seat = result.diagnostics.find(seat => seat.participant === track.source.participant);
  const recorder = seat.recorders.find(recorder => recorder.id === track.source.recorder);
  const cut = recorder.frameWitness;
  assert.ok(cut?.frames.length, `Missing source frames for ${track.label}`);
  const picture = track.metrics.timelines.find(stream => stream.kind === 'video');
  const sound = track.metrics.timelines.find(stream => stream.kind === 'audio');
  const frames = JSON.parse(execFileSync(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries',
    'frame=best_effort_timestamp_time,duration_time', '-of', 'json', track.file,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).frames;
  const cells = execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v', 'error', '-threads', '2', '-i', track.file, '-map', '0:v:0', '-an', '-sn',
    '-vf', 'crop=216:12:8:8,scale=36:1:flags=area,format=gray', '-enc_time_base', 'demux', '-fps_mode', 'passthrough',
    '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(cells.length, frames.length * 36, 'Every decoded frame needs a witness row');
  const decoded = frames.map((frame, index) => {
    const bits = Array.from(cells.subarray(index * 36, index * 36 + 36), level => Number(level >= 128)).join('');
    const id = parseInt(bits.slice(4, 20), 2);
    const valid = bits.startsWith('0110') && (id ^ parseInt(bits.slice(20), 2)) === 0xffff;
    return { id: valid ? id : null, ptsMs: Number(frame.best_effort_timestamp_time) * 1000 };
  });
  const last = decoded.at(-1);
  const painted = new Map(cut.frames.map(frame => [frame.id, frame]));
  const lastPaint = cut.frames.at(-1);
  const savedPaint = painted.get(last.id);
  assert.ok(savedPaint, `Could not identify the final picture for ${track.label}: ${last.id}`);
  const matched = decoded.filter(frame => painted.has(frame.id));
  const mappingOffsets = matched.map(frame => painted.get(frame.id).paintMs - frame.ptsMs);
  const medianOffset = median(mappingOffsets);
  const encoder = seat.frameWitnessEncoders.find(encoder => encoder.width === picture.width && encoder.height === picture.height && encoder.inputs.length > 1);
  assert.ok(encoder, `Missing encoder observations for ${track.label}`);
  const outputTimes = new Set(encoder.outputs.map(frame => frame.us));
  const lastInput = encoder?.inputs.at(-1);
  const lastOutput = encoder?.outputs.at(-1);
  const sourceEndDeltaMs = lastPaint.sourceUs !== null && savedPaint.sourceUs !== null
    ? (lastPaint.sourceUs - savedPaint.sourceUs) / 1000 : null;
  report.push({
    label: track.label, verifiedSha256: track.sha256, frames: frames.length, validWitnesses: decoded.filter(row => row.id !== null).length,
    lastPaintedId: lastPaint.id, lastDecodedId: last.id, laterPaintsBeforeStop: cut.frames.filter(frame => frame.paintMs > savedPaint.paintMs).length,
    savedPictureAgeAtStopMs: round(cut.stopMs - savedPaint.paintMs), newestPictureAgeAtStopMs: round(cut.stopMs - lastPaint.paintMs),
    latestVsSavedSourceMs: sourceEndDeltaMs === null ? null : round(sourceEndDeltaMs), latestSourceDurationUs: lastPaint.durationUs,
    lastDecodedPtsMs: round(last.ptsMs), lastPacketDurationMs: picture.lastPacketDurationSeconds * 1000,
    videoMinusAudioEndMs: round(1000 * (picture.endSeconds - sound.endSeconds)),
    paintToTimelineOffsetMedianMs: round(medianOffset), lastPaintToTimelineOffsetMs: round(savedPaint.paintMs - last.ptsMs),
    estimatedStopToVideoEndMs: round(cut.stopMs - (1000 * picture.endSeconds + medianOffset)),
    observedEncoderInputs: encoder.inputs.length,
    unmatchedEncoderInputsInTail: encoder.inputs.filter(frame => !outputTimes.has(frame.us)).length,
    observedEncoderInputToStopMs: lastInput ? round(cut.stopMs - lastInput.at) : null,
    observedLastEncoderInputUs: lastInput?.us, observedLastEncoderOutputUs: lastOutput?.us,
    encoderInputDurationUs: lastInput?.durationUs, encoderOutputDurationUs: lastOutput?.durationUs,
    decodedTail: decoded.slice(-6), paintedTail: cut.frames.slice(-6), stopMs: cut.stopMs,
  });
}
const out = path.join(path.dirname(resultFile), 'frame-witness-report.json');
await writeFile(out, JSON.stringify(report, null, 2) + '\n');
console.table(report.map(({ label, lastPaintedId, lastDecodedId, laterPaintsBeforeStop, savedPictureAgeAtStopMs,
  newestPictureAgeAtStopMs, latestVsSavedSourceMs, lastPacketDurationMs, videoMinusAudioEndMs }) => ({
  label, lastPaintedId, lastDecodedId, laterPaintsBeforeStop, savedPictureAgeAtStopMs,
  newestPictureAgeAtStopMs, latestVsSavedSourceMs, lastPacketDurationMs, videoMinusAudioEndMs,
})));
if (process.argv.includes('--require-final-pictures')) {
  const missing = report.filter(row => row.lastDecodedId !== row.lastPaintedId);
  assert.deepEqual(missing.map(row => row.label), [], 'Recordings missing the last picture presented before Stop');
}
