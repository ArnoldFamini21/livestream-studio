/** Number of sample starts strictly preceding a cut on a verified source clock. */
export function preStartFrameCount(block: AudioData, cutMs: number): number {
  if (!Number.isFinite(cutMs) || !Number.isFinite(block.timestamp)) return 0;
  const startMs = block.timestamp / 1000;
  const floor = Math.floor((cutMs - startMs) * block.sampleRate / 1000);
  const frame = Math.min(block.numberOfFrames, Math.max(0, floor));
  if (frame === block.numberOfFrames) return frame;
  // Explicitly compare the boundary sample in the source clock. A cut that
  // equals its timestamp keeps it despite floating-point division rounding.
  return startMs + frame * 1000 / block.sampleRate < cutMs ? frame + 1 : frame;
}

/** Copy a nonempty native PCM range. The caller owns both blocks. */
export function copyRecordingAudioRange(block: AudioData, firstFrame: number, frameCount = block.numberOfFrames - firstFrame): AudioData {
  if (!Number.isInteger(firstFrame) || !Number.isInteger(frameCount) || firstFrame < 0 || frameCount <= 0
    || firstFrame + frameCount > block.numberOfFrames || !block.format) {
    throw new RangeError('Expected a nonempty range of live audio samples.');
  }
  const options = { frameOffset: firstFrame, frameCount, planeIndex: 0 };
  const planeSize = block.allocationSize(options);
  const planes = block.format.endsWith('-planar') ? block.numberOfChannels : 1;
  const data = new Uint8Array(planeSize * planes);
  for (let planeIndex = 0; planeIndex < planes; planeIndex++) {
    block.copyTo(data.subarray(planeIndex * planeSize, (planeIndex + 1) * planeSize), { ...options, planeIndex });
  }
  return new AudioData({ format: block.format, sampleRate: block.sampleRate, numberOfChannels: block.numberOfChannels,
    numberOfFrames: frameCount, timestamp: Math.round(block.timestamp + firstFrame * 1e6 / block.sampleRate), data });
}
