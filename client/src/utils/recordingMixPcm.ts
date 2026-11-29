import { MAX_MIX_CLOCK_RATE_ERROR } from '../audio/recordingMixClock.ts';

const RADIUS = 16;
const TAPS = RADIUS * 2;
const PHASES = 256;
let kernel: Float32Array | undefined;

function interpolationKernel() {
  if (kernel) return kernel;
  kernel = new Float32Array((PHASES + 1) * TAPS);
  // Blackman-windowed sinc for the near-unity rates accepted by the measured
  // clock. The cutoff accommodates the largest accepted downsampling ratio.
  const cutoff = 1 / (1 + MAX_MIX_CLOCK_RATE_ERROR);
  for (let phase = 0; phase <= PHASES; phase++) {
    let sum = 0;
    for (let tap = 0; tap < TAPS; tap++) {
      const x = tap - RADIUS + 1 - phase / PHASES;
      const window = 0.42 + 0.5 * Math.cos(Math.PI * x / RADIUS) + 0.08 * Math.cos(2 * Math.PI * x / RADIUS);
      const value = window * (x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x));
      kernel[phase * TAPS + tap] = value;
      sum += value;
    }
    for (let tap = 0; tap < TAPS; tap++) kernel[phase * TAPS + tap] /= sum;
  }
  return kernel;
}

/** One fractional position for every stereo channel, continuous across
 * input blocks. At a cut the truncated kernel uses only actual input samples
 * and drains to the real last sample interval. */
export class RecordingMixPcm {
  private history: Float32Array<ArrayBuffer>[] = [];
  private position = 0;
  private step = 1;
  get hasRemainder() { return this.history.length > 0; }

  convert(block: AudioData, inputFramesPerOutputFrame: number) {
    this.step = inputFramesPerOutputFrame;
    const planes = Array.from({ length: block.numberOfChannels }, (_, planeIndex) => {
      const old = this.history[planeIndex];
      const data = new Float32Array((old?.length ?? 0) + block.numberOfFrames);
      if (old) data.set(old);
      block.copyTo(data.subarray(old?.length ?? 0), { planeIndex, format: 'f32-planar' });
      return data;
    });
    const result = this.render(planes, planes[0].length - RADIUS);
    const keepFrom = Math.max(0, Math.floor(this.position) - RADIUS);
    this.history = planes.map(plane => plane.slice(keepFrom));
    this.position -= keepFrom;
    return result;
  }

  finish() {
    if (!this.history.length) return null;
    const output = this.render(this.history, this.history[0].length);
    this.history = [];
    this.position = 0;
    return output;
  }

  private render(planes: Float32Array<ArrayBuffer>[], end: number) {
    const frames = Math.max(0, Math.ceil((end - this.position) / this.step));
    const data = new Float32Array(frames * planes.length);
    const table = interpolationKernel();
    for (let i = 0; i < frames; i++) {
      // The final input sample covers its entire interval at Stop.
      const position = Math.min(this.position + i * this.step, planes[0].length - 1);
      const center = Math.floor(position);
      const start = center - RADIUS + 1;
      const phase = Math.round((position - center) * PHASES) * TAPS;
      const first = Math.max(0, -start);
      const last = Math.min(TAPS, planes[0].length - start);
      let weight = 1;
      if (first || last < TAPS) {
        weight = 0;
        for (let tap = first; tap < last; tap++) weight += table[phase + tap];
      }
      for (let c = 0; c < planes.length; c++) {
        let value = 0;
        for (let tap = first; tap < last; tap++) value += planes[c][start + tap] * table[phase + tap];
        data[c * frames + i] = value / weight;
      }
    }
    this.position += frames * this.step;
    return { data, frames };
  }
}
