import assert from 'node:assert/strict';
import { it } from 'node:test';
import { copyTakeParts, matchesRecordingHashes, type RecordingHashes } from '../src/utils/recordingTakeIntegrity.ts';

it('writes the same native buffer whose length was validated for each whole window', async t => {
  const source = new Uint8Array(4 * 1024 * 1024 + 17);
  source[0] = 11;
  source[source.length - 1] = 29;
  const file = new File([source], 'recording.part');
  const getLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
  const validated = new Set<ArrayBuffer>();
  // Observe the real native read without replacing the Blob method that owns its result.
  t.mock.getter(ArrayBuffer.prototype, 'byteLength', function (this: ArrayBuffer) {
    validated.add(this);
    return getLength.call(this);
  });
  const sizes: number[] = [];
  let offset = 0;
  await copyTakeParts([file], { async write(bytes) {
    assert.ok(validated.has(bytes.buffer), 'the validated buffer reaches the writer directly');
    assert.deepEqual(bytes, source.subarray(offset, offset + bytes.length));
    offset += bytes.length;
    sizes.push(bytes.length);
  } });
  assert.deepEqual(sizes, [4 * 1024 * 1024, 17]);
});

it('copies custom reusable and shared buffers before hashing and writing', async () => {
  for (const buffer of [new ArrayBuffer(3), new SharedArrayBuffer(3)]) {
    const input = new Uint8Array(buffer);
    input.set([17, 22, 31]);
    const piece = new Blob([new Uint8Array(3)]);
    Object.defineProperty(piece, 'arrayBuffer', { value: async () => buffer });
    const hashes: RecordingHashes = [];
    await copyTakeParts([piece], { async write(bytes) {
      assert.notEqual(bytes.buffer, buffer);
      input.fill(0);
      assert.deepEqual([...bytes], [17, 22, 31]);
    } }, hashes);
    assert.ok(await matchesRecordingHashes(new Blob([new Uint8Array([17, 22, 31])]), hashes));
  }
});

it('combines fragmented inputs in native order and rejects incomplete source reads', async () => {
  const hashes: RecordingHashes = [];
  const written: number[][] = [];
  await copyTakeParts([new Blob(['a']), new Blob(['bc'])], { async write(bytes) {
    written.push([...bytes]);
  } }, hashes);
  assert.deepEqual(written, [[97, 98, 99]]);
  assert.ok(await matchesRecordingHashes(new Blob(['abc']), hashes));
  const incomplete = new Blob(['ab']);
  Object.defineProperty(incomplete, 'arrayBuffer', { value: async () => new ArrayBuffer(1) });
  await assert.rejects(copyTakeParts([incomplete], { async write() { assert.fail('incomplete data'); } }), /incomplete bytes/);
});
