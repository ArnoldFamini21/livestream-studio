/** Stamp existing camera and program draws in a diagnostic page. The witness
 * neither consumes a second track nor schedules another captured frame. */
export function installFrameWitness() {
  const canvases = new WeakMap();
  const tracks = new Map();
  const encoders = [];
  const append = (items, item) => {
    if (items.length >= 240) items.shift();
    items.push(item);
  };
  const capture = HTMLCanvasElement.prototype.captureStream;
  HTMLCanvasElement.prototype.captureStream = function (...args) {
    const stream = capture.apply(this, args);
    const kind = args[0] === 0 && this.width === 1280 && this.height === 720 ? 'iso'
      : this.width === 1920 && this.height === 1080 ? 'program' : null;
    if (kind) {
      const state = canvases.get(this) || { kind, counter: 0, frames: [], queued: false };
      canvases.set(this, state);
      for (const track of stream.getVideoTracks()) tracks.set(track.id, state);
    }
    return stream;
  };
  const clone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function () {
    const track = clone.call(this);
    if (tracks.has(this.id)) tracks.set(track.id, tracks.get(this.id));
    return track;
  };
  const context = CanvasRenderingContext2D.prototype;
  const fillRect = context.fillRect;
  function markerBits(id) {
    const bits = [0, 1, 1, 0];
    for (const value of [id, ~id]) {
      for (let bit = 15; bit >= 0; --bit) bits.push((value >>> bit) & 1);
    }
    return bits;
  }
  function mark(ctx, state, source) {
    const id = ++state.counter;
    const now = performance.now();
    const bits = markerBits(id);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = '#000';
    fillRect.call(ctx, 8, 8, 216, 12);
    ctx.fillStyle = '#fff';
    for (let start = 0; start < bits.length;) {
      let end = start + 1;
      while (bits[end] === bits[start]) end++;
      if (bits[start]) fillRect.call(ctx, 8 + 6 * start, 8, (end - start) * 6, 12);
      start = end;
    }
    ctx.restore();
    append(state.frames, { id, paintMs: now, sourceUs: source?.timestamp ?? null, durationUs: source?.duration ?? null });
  }
  // In the native-format path, stamp the independent camera copy just
  // before it becomes a VideoFrame. No extra camera read or synthetic draw.
  const Generator = window.MediaStreamTrackGenerator;
  const cameras = new Map();
  if (Generator) window.MediaStreamTrackGenerator = new Proxy(Generator, {
    construct(target, args, newTarget) {
      const track = Reflect.construct(target, args, newTarget);
      if (track.kind === 'video') {
        const state = { kind: 'iso', counter: 0, frames: [] };
        cameras.set(track, state);
        tracks.set(track.id, state);
      }
      return track;
    },
  });
  function markPlane(source, init) {
    if (!(source instanceof ArrayBuffer) || !['NV12', 'I420'].includes(init?.format)
        || init.codedWidth !== 1280 || init.codedHeight !== 720 || !init.layout) return;
    const active = [...cameras].filter(([track]) => track.readyState === 'live');
    if (active.length !== 1) return;
    const state = active[0][1];
    const id = ++state.counter;
    const bits = markerBits(id);
    const pixels = new Uint8Array(source);
    const [y, ...chroma] = init.layout;
    for (let row = 8; row < 20; row++) {
      const line = y.offset + row * y.stride + 8;
      for (let i = 0; i < bits.length; i++) pixels.fill(bits[i] ? 235 : 16, line + 6 * i, line + 6 * (i + 1));
    }
    for (const plane of chroma) {
      const factor = init.format === 'NV12' ? 1 : 2;
      for (let row = 4; row < 10; row++) {
        const offset = plane.offset + row * plane.stride;
        pixels.fill(128, offset + 8 / factor, offset + 224 / factor);
      }
    }
    append(state.frames, { id, paintMs: performance.now(), sourceUs: init.timestamp, durationUs: init.duration ?? null });
  }
  const drawImage = context.drawImage;
  const NativeFrame = window.VideoFrame;
  context.drawImage = function (source, ...args) {
    const result = drawImage.call(this, source, ...args);
    const state = canvases.get(this.canvas);
    if (state?.kind === 'iso' && source instanceof NativeFrame) mark(this, state, source);
    return result;
  };
  context.fillRect = function (x, y, width, height) {
    const result = fillRect.call(this, x, y, width, height);
    const state = canvases.get(this.canvas);
    if (state?.kind === 'program' && !state.queued && x === 0 && y === 0 && width === this.canvas.width && height === this.canvas.height) {
      state.queued = true;
      // The compositor paints overlays after its background in the same call.
      queueMicrotask(() => finishProgramPaint(this, state));
    }
    return result;
  };
  function finishProgramPaint(ctx, state) {
    if (!state?.queued) return;
    state.queued = false;
    mark(ctx, state, null);
  }
  // A direct handoff snapshots the canvas inside the compositor task. Finish
  // that paint now so both the immediate and asynchronous capture paths copy
  // the same marker. A native VideoFrame still owns the actual media snapshot.
  window.VideoFrame = new Proxy(NativeFrame, {
    construct(target, args, newTarget) {
      const [source, init] = args;
      markPlane(source, init);
      const state = canvases.get(source);
      if (state?.kind === 'program' && state.queued) finishProgramPaint(source.getContext('2d'), state);
      return Reflect.construct(target, args, newTarget);
    },
  });
  const NativeEncoder = window.VideoEncoder;
  if (NativeEncoder) window.VideoEncoder = class extends NativeEncoder {
    constructor(options) {
      const row = { width: 0, height: 0, inputs: [], outputs: [] };
      super({ ...options, output(chunk, meta) {
        append(row.outputs, { at: performance.now(), us: chunk.timestamp, durationUs: chunk.duration });
        options.output(chunk, meta);
      } });
      this.witness = row;
      encoders.push(row);
    }
    configure(config) {
      this.witness.width = config.width;
      this.witness.height = config.height;
      return super.configure(config);
    }
    encode(frame, options) {
      append(this.witness.inputs, { at: performance.now(), us: frame.timestamp, durationUs: frame.duration });
      return super.encode(frame, options);
    }
  };
  window.__frameWitness = {
    encoders,
    cut(id) {
      const state = tracks.get(id);
      return state ? { kind: state.kind, stopMs: performance.now(), frames: [...state.frames] } : null;
    },
  };
}
