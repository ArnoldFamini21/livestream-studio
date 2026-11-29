const BATCH_BYTES = 4 * 1024 * 1024;
const readNativeBlob = Blob.prototype.arrayBuffer;
export type RecordingHashes = { size: number; digest: Uint8Array }[];

/** Read each recorder Blob independently, including when several chunks share a
 * disk window. A composed, disk-backed Blob is never the source of truth. */
async function* recordingWindows(pieces: Blob[]) {
  let remaining = pieces.reduce((size, piece) => size + piece.size, 0);
  let buffer: Uint8Array<ArrayBuffer> | undefined;
  let used = 0;
  for (const piece of pieces) {
    for (let offset = 0; offset < piece.size;) {
      const windowSize = Math.min(BATCH_BYTES, remaining);
      const size = Math.min(windowSize - used, piece.size - offset);
      const range = offset === 0 && size === piece.size ? piece : piece.slice(offset, offset + size);
      const read = range.arrayBuffer;
      const bytes = await read.call(range);
      if (bytes.byteLength !== size) throw new Error('A recording source returned incomplete bytes.');
      if (!buffer && size === windowSize && read === readNativeBlob && bytes instanceof ArrayBuffer) {
        // The native Blob read returned a fresh buffer for this entire window.
        buffer = new Uint8Array(bytes);
      } else {
        buffer ??= new Uint8Array(windowSize);
        buffer.set(new Uint8Array(bytes), used);
      }
      used += size;
      offset += size;
      if (used === windowSize) {
        remaining -= used;
        yield buffer;
        buffer = undefined;
        used = 0;
      }
    }
  }
}

async function hash(bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** Save digests of the actual recorder input before it can be released. */
export async function copyTakeParts(pieces: Blob[], writable: { write(bytes: Uint8Array<ArrayBuffer>): Promise<void> }, hashes?: RecordingHashes): Promise<void> {
  for await (const bytes of recordingWindows(pieces)) {
    if (hashes) hashes.push({ size: bytes.length, digest: await hash(bytes) });
    await writable.write(bytes);
  }
}

export async function matchesRecordingHashes(file: Blob, hashes: RecordingHashes): Promise<boolean> {
  if (hashes.reduce((total, block) => total + block.size, 0) !== file.size) return false;
  let offset = 0;
  for (const block of hashes) {
    const range = offset === 0 && block.size === file.size ? file : file.slice(offset, offset + block.size);
    const data = new Uint8Array(await range.arrayBuffer());
    if (data.length !== block.size) return false;
    const actual = await hash(data);
    if (!actual.every((byte, index) => byte === block.digest[index])) return false;
    offset += block.size;
  }
  return true;
}

/** New checkpoints reuse digests from the native input. Historic checkpoints
 * and a rewritten WAV prefix are compared against their existing bytes. */
export async function hashesForPieces(pieces: Blob[], known: WeakMap<Blob, RecordingHashes>): Promise<RecordingHashes> {
  const hashes: RecordingHashes = [];
  for (const piece of pieces) {
    let blocks = known.get(piece);
    if (!blocks) {
      blocks = [];
      for await (const data of recordingWindows([piece])) blocks.push({ size: data.length, digest: await hash(data) });
      known.set(piece, blocks);
    }
    for (const block of blocks) hashes.push(block);
  }
  return hashes;
}
