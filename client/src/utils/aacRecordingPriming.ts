/** A native AAC encoder can put silent warm-up samples ahead of the input at PTS zero.
 * Measure the active encoder with a private in-memory signal, once per configuration. */
const measurements = new Map<string, Promise<number>>();
const BLOCK = 1024;
const BURST_BLOCK = 8;
const MAX_PRIMING = 4096;

function referenceSignal(): Float32Array<ArrayBuffer> {
  const signal = new Float32Array(512);
  let phase = 0;
  for (let i = 0; i < signal.length; i++) {
    phase += 0.05 + 0.6 * i / signal.length;
    signal[i] = 0.7 * Math.sin(phase) * Math.sin(Math.PI * i / signal.length);
  }
  return signal;
}

export function measureDecodedPriming(samples: Float32Array, reference: Float32Array, start: number): number {
  let energy = 0;
  for (const sample of reference) energy += sample * sample;
  let best = 0;
  let lag = 0;
  for (let offset = 0; offset <= MAX_PRIMING && start + offset + reference.length <= samples.length; offset++) {
    let dot = 0, received = 0;
    for (let i = 0; i < reference.length; i++) {
      const sample = samples[start + offset + i];
      dot += sample * reference[i];
      received += sample * sample;
    }
    const correlation = dot / Math.sqrt(received * energy);
    if (correlation > best) { best = correlation; lag = offset; }
  }
  return best >= 0.9 ? lag : 0;
}

async function probe(sampleRate: number, channels: number, bitrate: number, abort: AbortSignal): Promise<number> {
  if (typeof AudioEncoder !== 'function' || typeof AudioDecoder !== 'function' || typeof AudioData !== 'function') return 0;
  const signal = referenceSignal();
  const chunks: EncodedAudioChunk[] = [];
  let config: AudioDecoderConfig | undefined;
  let failed = false;
  const encoder = new AudioEncoder({ error: () => { failed = true; }, output(chunk, metadata) {
    chunks.push(chunk);
    if (metadata?.decoderConfig) config = metadata.decoderConfig;
  } });
  const decoded = new Float32Array((BURST_BLOCK + 10) * BLOCK + MAX_PRIMING);
  let count = 0;
  let decoder: AudioDecoder | undefined;
  const close = () => {
    if (encoder.state !== 'closed') encoder.close();
    if (decoder && decoder.state !== 'closed') decoder.close();
  };
  abort.addEventListener('abort', close, { once: true });
  try {
    encoder.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, bitrate });
    const silence = new Float32Array(BLOCK * channels);
    const burst = new Float32Array(BLOCK * channels);
    for (let c = 0; c < channels; c++) burst.set(signal, c * BLOCK);
    for (let block = 0; block < BURST_BLOCK + 10; block++) {
      const frame = new AudioData({ format: 'f32-planar', sampleRate, numberOfChannels: channels, numberOfFrames: BLOCK,
        timestamp: Math.round(block * BLOCK / sampleRate * 1e6), data: block === BURST_BLOCK ? burst : silence });
      try { encoder.encode(frame); } finally { frame.close(); }
    }
    await encoder.flush();
    if (failed || !config || chunks[0]?.timestamp !== 0) return 0;
    decoder = new AudioDecoder({ error: () => { failed = true; }, output(frame) {
      try {
        if (count === 0 && frame.timestamp !== 0) failed = true;
        if (count + frame.numberOfFrames > decoded.length) { failed = true; return; }
        frame.copyTo(decoded.subarray(count, count + frame.numberOfFrames), { planeIndex: 0, format: 'f32-planar' });
        count += frame.numberOfFrames;
      } finally { frame.close(); }
    } });
    decoder.configure(config);
    for (const chunk of chunks) decoder.decode(chunk);
    await decoder.flush();
    return failed ? 0 : measureDecodedPriming(decoded.subarray(0, count), signal, BLOCK * BURST_BLOCK);
  } finally {
    abort.removeEventListener('abort', close);
    close();
  }
}

export function getAacRecordingPriming(sampleRate: number, channels: number, bitrate: number): Promise<number> {
  const key = [sampleRate, channels, bitrate].join('/');
  const cached = measurements.get(key);
  if (cached) return cached;
  const controller = new AbortController();
  // A sleeping or unavailable codec must never hold the take's first disk write.
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<number>(resolve => {
    timer = setTimeout(() => { resolve(0); controller.abort(); }, 1200);
  });
  const measured = Promise.race([probe(sampleRate, channels, bitrate, controller.signal).catch(() => 0), timeout])
    .finally(() => clearTimeout(timer));
  measurements.set(key, measured);
  return measured;
}
