import { createReadStream } from 'node:fs';
import { verifyRecordingChunks } from './recording-checksums.mjs';

/** Every recorder failure reaches the report. The first one releases the
 * duration wait and requests the real host Stop, even during startup checks. */
export function observeSoakInterruption(stopHost, report) {
  const first = Promise.withResolvers();
  let stopping;
  function stop() {
    return stopping ??= Promise.resolve().then(stopHost);
  }
  return {
    stop,
    waitForDuration: duration => Promise.race([duration, first.promise]),
    interrupt(fault) {
      report(fault);
      first.resolve();
      // The main harness also awaits stop() and records any failure there.
      void stop().catch(() => {});
    },
  };
}

/** A checkpoint can finish at a recorder chunk boundary, or inside the next
 * chunk. Only complete original chunks can be verified in a truncated file. */
export async function matchRecordingPrefix(file, bytes, sources) {
  for (const source of sources) {
    if (source.bytes < bytes) continue;
    let verifiedBytes = 0;
    let count = 0;
    for (const chunk of source.chunkChecksums) {
      if (verifiedBytes + chunk.bytes > bytes) break;
      verifiedBytes += chunk.bytes;
      count++;
    }
    if (!verifiedBytes) continue;
    const prefixSha256 = await verifyRecordingChunks(createReadStream(file, { end: verifiedBytes - 1 }), source.chunkChecksums.slice(0, count));
    if (prefixSha256) return {
      participant: source.name, recorder: source.id, verifiedBytes, sourceBytes: source.bytes,
      prefixSha256, complete: verifiedBytes === bytes && bytes === source.bytes && count === source.chunks && source.flushed,
    };
  }
  return null;
}
