type Clock = Pick<AudioContext, 'state' | 'getOutputTimestamp'>;
export const MAX_MIX_CLOCK_RATE_ERROR = 0.005;
const contexts = new WeakMap<MediaStreamTrack, Clock>();

export function cloneRecordingMixTrack(track: MediaStreamTrack, context: Clock) {
  const clone = track.clone();
  contexts.set(clone, context);
  return clone;
}

export function recordingMixContext(track: MediaStreamTrack) { return contexts.get(track); }

type Point = { page: number; graph: number; pcm: number };

const SAMPLE_INTERVAL_MS = 1000;
const INITIAL_OBSERVATIONS = 16;
const MAX_OBSERVATIONS = 120;

function fit(points: Point[], lane: 'graph' | 'pcm') {
  const n = points.length;
  const xMean = points.reduce((sum, point) => sum + point.page, 0) / n;
  const yMean = points.reduce((sum, point) => sum + point[lane], 0) / n;
  let xx = 0, xy = 0;
  for (const point of points) {
    xx += (point.page - xMean) ** 2;
    xy += (point.page - xMean) * (point[lane] - yMean);
  }
  const slope = xy / xx;
  const residual = points.reduce((sum, point) => sum + (point[lane] - yMean - slope * (point.page - xMean)) ** 2, 0);
  return { slope, uncertainty: 3 * Math.sqrt(residual / (n - 2) / xx) };
}

/** Estimate the mix rate in nominal seconds of PCM per page-clock second.
 * Output latency contributes a constant intercept to the graph clock. Only
 * its slope is used. The separate PCM fit accounts for destination resampling. */
export class RecordingMixClock {
  private points: Point[] = [];
  private lastRead = -Infinity;
  private inputSeconds = 0;
  rate: number | null = null;
  measurements = 0;
  uncertaintyPpm: number | null = null;
  rateReference: 'graph' | 'pcm' | null = null;

  constructor(private context: Clock | undefined) {}

  reset() {
    this.points.length = 0;
    this.inputSeconds = 0;
    this.rate = null;
    this.uncertaintyPpm = null;
    this.rateReference = null;
  }

  private invalidate() {
    this.reset();
    return null;
  }

  capture(now: number): Pick<Point, 'page' | 'graph'> | false | null {
    if (!this.context || this.context.state !== 'running' || typeof this.context.getOutputTimestamp !== 'function') {
      return null;
    }
    if (now - this.lastRead < SAMPLE_INTERVAL_MS) return false;
    this.lastRead = now;
    let pair: AudioTimestamp;
    try { pair = this.context.getOutputTimestamp(); } catch { return null; }
    const { performanceTime, contextTime } = pair;
    if (performanceTime === undefined || contextTime === undefined || !Number.isFinite(performanceTime)
      || !Number.isFinite(contextTime) || performanceTime <= 0 || contextTime <= 0
      || performanceTime > performance.now() || Math.abs(now - performanceTime) > SAMPLE_INTERVAL_MS) {
      return null;
    }
    return { page: performanceTime / 1000, graph: contextTime };
  }

  observe(frames: number, sampleRate: number, now: number, capture = this.capture(now)): number | null {
    this.inputSeconds += frames / sampleRate;
    if (capture === false) return this.rate;
    if (!capture) return this.invalidate();
    const point = { ...capture, pcm: this.inputSeconds };
    const prev = this.points.at(-1);
    if (prev && (point.page <= prev.page || point.graph <= prev.graph || point.page - prev.page > 3
      || Math.abs((point.graph - prev.graph) - (point.page - prev.page)) > 0.05)) {
      return this.invalidate();
    }
    this.points.push(point);
    this.measurements++;
    if (this.points.length > MAX_OBSERVATIONS) this.points.shift();
    if (this.points.length < INITIAL_OBSERVATIONS) return null;
    const graph = fit(this.points, 'graph'), pcm = fit(this.points, 'pcm');
    // A discontinuity or a stalled reader is not a hardware clock rate.
    if (Math.abs(graph.slope - 1) > MAX_MIX_CLOCK_RATE_ERROR || Math.abs(pcm.slope - 1) > MAX_MIX_CLOCK_RATE_ERROR) {
      return this.invalidate();
    }
    const agree = Math.abs(graph.slope - pcm.slope) <= graph.uncertainty + pcm.uncertainty;
    const measured = agree && graph.uncertainty < pcm.uncertainty ? graph : pcm;
    this.uncertaintyPpm = measured.uncertainty * 1e6;
    this.rateReference = measured === graph ? 'graph' : 'pcm';
    this.rate = Math.abs(measured.slope - 1) > Math.max(1e-9, measured.uncertainty) ? measured.slope : null;
    return this.rate;
  }
}
