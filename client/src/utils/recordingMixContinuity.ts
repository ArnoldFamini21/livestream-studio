// Chrome can batch multiple Web Audio render quanta into regular 10ms PCM
// blocks. Their timestamps may advance by as little as 2ms or as much as
// 19ms, including an eight-block cycle on a 48kHz destination.
const WINDOW = 8;

export class RecordingMixContinuity<T> {
  private history: number[] = [];
  private arrivalHistory: number[] = [];
  private pending: { value: T; phase: number; arrivalPhase: number; stampMs: number; durationMs: number }[] = [];
  private pcmMs = 0;

  get length() { return this.pending.length; }
  get ready() { return this.length > WINDOW; }

  push(value: T, stampMs: number, durationMs: number, arrivedMs = stampMs) {
    this.pending.push({ value, phase: stampMs - this.pcmMs, arrivalPhase: arrivedMs - this.pcmMs, stampMs, durationMs });
    this.pcmMs += durationMs;
  }

  shift() {
    const front = this.pending[0];
    const gapMs = this.detectGap(front.durationMs);
    // Average a full render cadence in the new interval. Each later stamp
    // refers back to the first surviving sample using the PCM between them.
    // A single batched callback is an unreliable absolute time anchor.
    let firstSourceMs: number | null = null;
    if (gapMs > 0 && this.pending.length >= WINDOW) {
      let elapsed = 0, total = 0;
      for (let i = 0; i < WINDOW; i++) {
        total += this.pending[i].stampMs - elapsed;
        elapsed += this.pending[i].durationMs;
      }
      firstSourceMs = total / WINDOW;
    }
    // If the source stamp claims to be in the future, use the independently
    // observed receipt cadence to distinguish a real dropout from a jump
    // in the browser's timestamp. Contiguous PCM has no arrival-phase step.
    let receiptStepMs: number | null = null;
    if (gapMs > 0 && this.pending.length >= WINDOW && this.arrivalHistory.length >= WINDOW) {
      let total = 0;
      for (let i = 0; i < WINDOW; i++) {
        total += this.pending[i].arrivalPhase - this.arrivalHistory[this.arrivalHistory.length - WINDOW + i];
      }
      receiptStepMs = total / WINDOW;
    }
    this.pending.shift();
    if (gapMs) { this.history = []; this.arrivalHistory = []; }
    this.arrivalHistory.push(front.arrivalPhase);
    if (this.arrivalHistory.length > WINDOW + 1) this.arrivalHistory.shift();
    this.history.push(front.phase);
    if (this.history.length > WINDOW + 1) this.history.shift();
    return { value: front.value, gapMs, firstSourceMs, receiptStepMs };
  }

  reset() {
    this.history = [];
    this.arrivalHistory = [];
    this.pcmMs = 0;
  }

  private detectGap(durationMs: number) {
    const boundary = this.history.length;
    if (!boundary) return 0;
    const current = this.pending[0].phase;
    if (boundary <= WINDOW || !this.ready) {
      // A cut can leave too little context to distinguish a single missed
      // block from ordinary timestamp jitter. Keep an unmistakable outage.
      const spread = Math.max(...this.history) - Math.min(...this.history);
      const step = current - this.history[boundary - 1];
      return Math.abs(step) > Math.max(durationMs * 2, spread + durationMs) ? step : 0;
    }
    const phase = (index: number) => index < boundary ? this.history[index] : this.pending[index - boundary].phase;
    // The persistent change in timestamp minus accepted PCM is real missing
    // source time. A delayed callback followed by a compensating callback
    // leaves the two means aligned. Pairing cancels periodic render jitter.
    let sum = 0, squares = 0;
    for (let i = 0; i < WINDOW; i++) {
      const change = phase(boundary + i) - phase(boundary - WINDOW + i);
      sum += change;
      squares += change * change;
    }
    const change = sum / WINDOW;
    const error = 3 * Math.sqrt(Math.max(0, squares - sum * change) / (WINDOW * (WINDOW - 1)));
    if (Math.abs(change) <= Math.max(durationMs / 2, error)) return 0;
    // Place the change at its strongest boundary so a real gap stays before
    // the first affected sound, including when a single callback bounced.
    const previous = sum + 2 * phase(boundary - 1) - phase(boundary - WINDOW - 1) - phase(boundary + WINDOW - 1);
    const following = sum + phase(boundary + WINDOW) + phase(boundary - WINDOW) - 2 * phase(boundary);
    return Math.abs(sum) > Math.abs(previous) && Math.abs(sum) >= Math.abs(following) ? change : 0;
  }
}
