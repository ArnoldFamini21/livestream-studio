import assert from 'node:assert/strict';
import test from 'node:test';
import { measureDecodedPriming } from '../src/utils/aacRecordingPriming.ts';
import { editNativeAacHeader } from '../src/utils/nativeAacRecording.ts';

function words(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => bytes.writeUInt32BE(value, i * 4));
  return bytes;
}
function box(tag: string, ...children: Buffer[]): Buffer {
  const contents = Buffer.concat(children);
  return Buffer.concat([words(contents.length + 8), Buffer.from(tag), contents]);
}
function file({ edited = false, tag = 'mp4a', fragmented = true } = {}) {
  const entry = Buffer.alloc(28);
  entry.writeUInt16BE(2, 16);
  entry.writeUInt32BE(48000 * 65536, 24);
  const stbl = box('stbl', box('stsd', words(0, 1), box(tag, entry)));
  const mdia = box('mdia', box('mdhd', words(0, 0, 0, 48000, 0)), box('hdlr', words(0, 0), Buffer.from('soun')), box('minf', stbl));
  const trak = box('trak', box('tkhd'), ...(edited ? [box('edts', box('elst'))] : []), mdia);
  const ftyp = box('ftyp', Buffer.from('isom'));
  const moov = box('moov', box('mvhd'), trak, ...(fragmented ? [box('mvex', box('trex'))] : []));
  const fragment = box('moof', box('traf', box('tfhd', words(0x020000, 1))));
  const media = Buffer.concat([fragment, box('mdat', Buffer.from([1, 2, 3, 4]))]);
  return { ftyp, moov, media, blob: new Blob([ftyp, moov, media], { type: 'video/mp4' }) };
}
const measured = async (rate: number, channels: number, bitrate: number) => {
  assert.deepEqual([rate, channels, bitrate], [48000, 2, 128000]);
  return 2112;
};

test('inserts a media-time edit before AAC media, preserving the exact fragments and sample bytes', async () => {
  const input = file();
  const result = await editNativeAacHeader(input.blob, 128000, measured);
  const bytes = Buffer.from(await result.arrayBuffer());
  assert.equal(result.type, 'video/mp4');
  assert.equal(result.size - input.blob.size, 36);
  assert.equal(bytes.readUInt32BE(bytes.indexOf('elst') + 16), 2112);
  assert.deepEqual(bytes.subarray(-input.media.length), input.media);
  assert.equal(await editNativeAacHeader(result, 128000, measured), result);
});

test('handles one initialization event and a separately dispatched ftyp', async () => {
  const { ftyp, moov } = file();
  const joined = new Blob([ftyp, moov]);
  assert.equal((await editNativeAacHeader(joined, 128000, measured)).size, joined.size + 36);
  const alone = new Blob([moov]);
  assert.equal(await editNativeAacHeader(alone, 128000, measured), alone);
  assert.equal((await editNativeAacHeader(alone, 128000, measured, true)).size, alone.size + 36);
});

test('keeps existing edits, other codecs, non-fragmented, incomplete, and uncalibrated recordings byte-identical', async () => {
  const inputs = [file({ edited: true }).blob, file({ tag: 'Opus' }).blob, file({ fragmented: false }).blob, file().blob.slice(0, 32)];
  for (const blob of inputs) assert.equal(await editNativeAacHeader(blob, 128000, measured), blob);
  const { blob } = file();
  for (const samples of [0, -1, 5000, NaN]) assert.equal(await editNativeAacHeader(blob, 128000, async () => samples), blob);
});

test('measures sample-accurate encoder delay and rejects silence', () => {
  const signal = Float32Array.from({ length: 256 }, (_, i) => Math.sin(i * i / 375) * Math.sin(Math.PI * i / 256));
  for (const lag of [0, 1024, 2112]) {
    const decoded = new Float32Array(9000);
    decoded.set(signal, 2000 + lag);
    assert.equal(measureDecodedPriming(decoded, signal, 2000), lag);
  }
  assert.equal(measureDecodedPriming(new Float32Array(9000), signal, 2000), 0);
});
