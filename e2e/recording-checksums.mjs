import { createHash } from "node:crypto";

/** Verify each original MediaRecorder chunk and hash the final file in one bounded stream pass. */
export async function verifyRecordingChunks(buffers, expectedChunks, difference) {
  if (!expectedChunks.length) return null;
  const fileHash = createHash("sha256");
  let chunkHash = createHash("sha256");
  let chunkIndex = 0;
  let chunkBytes = 0;
  let totalBytes = 0;
  let prefixHash;
  if (difference) Object.assign(difference, { verifiedBytes: 0, matchedChunks: 0, mismatchedChunks: 0, mismatchRanges: [] });
  for await (const buffer of buffers) {
    if (!difference) fileHash.update(buffer);
    let offset = 0;
    while (offset < buffer.length) {
      const expected = expectedChunks[chunkIndex];
      if (!expected || !Number.isSafeInteger(expected.bytes) || expected.bytes < 1) return null;
      const length = Math.min(expected.bytes - chunkBytes, buffer.length - offset);
      const piece = buffer.subarray(offset, offset + length);
      chunkHash.update(piece);
      if (difference) fileHash.update(piece);
      chunkBytes += length;
      totalBytes += length;
      offset += length;
      if (chunkBytes === expected.bytes) {
        const actual = chunkHash.digest("hex");
        if (actual !== expected.sha256) {
          if (!difference) return null;
          difference.mismatchedChunks++;
          difference.firstMismatch ??= { index: chunkIndex, offset: totalBytes - chunkBytes, bytes: chunkBytes, expected: expected.sha256, actual };
          const previous = difference.mismatchRanges.at(-1);
          if (previous?.lastIndex === chunkIndex - 1) {
            previous.lastIndex = chunkIndex;
            previous.endOffset = totalBytes;
          } else if (difference.mismatchRanges.length < 16) {
            difference.mismatchRanges.push({ firstIndex: chunkIndex, lastIndex: chunkIndex, offset: totalBytes - chunkBytes, endOffset: totalBytes });
          }
        } else if (difference) {
          difference.matchedChunks++;
          if (!difference.firstMismatch) {
            difference.verifiedBytes = totalBytes;
            prefixHash = fileHash.copy();
          }
        }
        chunkIndex += 1;
        chunkBytes = 0;
        chunkHash = createHash("sha256");
      }
    }
  }
  if (difference?.firstMismatch) {
    difference.prefixSha256 = prefixHash?.digest("hex") ?? null;
    return null;
  }
  return chunkIndex === expectedChunks.length ? fileHash.digest("hex") : null;
}

/** Independently recover the native bytes of an initialization segment bearing
 * one AAC priming edit. Everything else, including any media after the header,
 * must compare byte for byte. This function is also installed in the soak page. */
export function verifyAacPrimingEdit(original, corrected) {
  const equal = (left, right) => left.length === right.length && left.every((value, i) => value === right[i]);
  if (equal(original, corrected)) return { samples: 0 };
  if (corrected.length !== original.length + 36) return null;
  const view = new DataView(corrected.buffer, corrected.byteOffset, corrected.byteLength);
  function children(start, end) {
    const list = [];
    for (let i = start; i + 8 <= end;) {
      const size = view.getUint32(i);
      if (size < 8 || size > end - i) break;
      list.push({ start: i, size, tag: String.fromCharCode(...corrected.subarray(i + 4, i + 8)) });
      i += size;
    }
    return list;
  }
  const childBoxes = box => children(box.start + 8, box.start + box.size);
  const moov = children(0, corrected.length).find(box => box.tag === "moov");
  if (!moov) return null;
  for (const track of childBoxes(moov).filter(box => box.tag === "trak")) {
    const trackBoxes = childBoxes(track);
    const mdia = trackBoxes.find(box => box.tag === "mdia");
    const handler = mdia && childBoxes(mdia).find(box => box.tag === "hdlr");
    if (!handler || handler.size < 20 || view.getUint32(handler.start + 16) !== 0x736f756e) continue;
    const edits = trackBoxes.filter(box => box.tag === "edts");
    if (edits.length !== 1 || edits[0].size !== 36) return null;
    const edit = edits[0].start;
    const fields = Array.from({ length: 7 }, (_, i) => view.getUint32(edit + 8 + i * 4));
    const [size, tag, flags, count, duration, samples, rate] = fields;
    if (size !== 28 || tag !== 0x656c7374 || flags !== 0 || count !== 1 || duration !== 0
      || samples < 1 || samples > 4096 || rate !== 0x10000) return null;
    const restored = new Uint8Array(original.length);
    restored.set(corrected.subarray(0, edit));
    restored.set(corrected.subarray(edit + 36), edit);
    const fieldsBeforeEdit = new DataView(restored.buffer);
    fieldsBeforeEdit.setUint32(moov.start, moov.size - 36);
    fieldsBeforeEdit.setUint32(track.start, track.size - 36);
    return equal(original, restored) ? { samples } : null;
  }
  return null;
}
