import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { cameraLoad, cameraSendCap, createCameraPreviewPacer } from '../src/utils/cameraPreviewPacing.ts';
import { openDeviceCameraBridge, sharedCameraCapture } from '../src/utils/deviceCameraBridge.ts';
import { recordingPaintTrack } from '../src/utils/recordingPaintedVideoSource.ts';

function fixture(t: TestContext) {
  let controller!: ReadableStreamDefaultController<Frame>;
  let writing: Promise<void> | undefined;
  const originals: Frame[] = [];
  const writes: Frame[] = [];
  const copies: Frame[] = [];
  const scratch: ArrayBuffer[] = [];
  const draws: number[][] = [];
  let closures = 0;
  let failures = 0;
  const canvas = { width: 0, height: 0, getContext: () => ({
    fillRect() {}, drawImage(_frame: Frame, ...coords: number[]) { draws.push(coords); },
  }) };
  class Frame {
    closed = false;
    format = 'NV12';
    displayWidth = 1280;
    displayHeight = 720;
    visibleRect = { width: 1280, height: 720 };
    colorSpace = { toJSON: () => ({}) };
    copyWait?: Promise<void>;
    timestamp: number;
    constructor(public source: unknown, init: { timestamp: number }) {
      this.timestamp = init.timestamp;
      if (source instanceof ArrayBuffer) this.source = source.slice(0);
      if (source instanceof ArrayBuffer || source === canvas) copies.push(this);
    }
    close() { this.closed = true; }
    clone() { assert.ok(!this.closed); return new Frame(this, { timestamp: this.timestamp }); }
    allocationSize() { return 8; }
    async copyTo(bytes: ArrayBuffer) {
      await this.copyWait;
      scratch.push(bytes);
      new Uint8Array(bytes)[0] = this.timestamp;
      return [];
    }
  }
  class Camera extends EventTarget {
    enabled = true;
    muted = false;
    readyState = 'live';
    getSettings() { return { width: 1280, height: 720 }; }
    stop() { this.readyState = 'ended'; }
  }
  const camera = new Camera();
  class Processor {
    readable = new ReadableStream<Frame>({
      start(c) { controller = c; },
      cancel() { closures++; },
    });
    constructor(init: { track: Camera; maxBufferSize: number }) {
      assert.equal(init.track, camera); assert.equal(init.maxBufferSize, 1);
    }
  }
  class Output extends Camera {
    writable = new WritableStream<Frame>({
      async write(value) { writes.push(value); await writing; },
    });
  }
  for (const [key, value] of Object.entries({
    VideoFrame: Frame, MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Output,
    document: { createElement: () => canvas },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  const bridge = openDeviceCameraBridge(camera as unknown as MediaStreamTrack, () => failures++)!;
  const paints = recordingPaintTrack(bridge.output)!;
  const stamps: number[] = [];
  paints.listeners.add(() => {
    const image = paints.copyFrame!();
    stamps.push(image.timestamp);
    image.close();
  });
  t.after(() => bridge.stop());
  function send(timestamp: number, options: Partial<Frame> = {}) {
    const source = Object.assign(new Frame('device', { timestamp }), options);
    originals.push(source);
    controller.enqueue(source);
    return source;
  }
  return { camera, bridge, writes, originals, copies, stamps, draws, send, canvas, scratch,
    hold: (pause: Promise<void>) => { writing = pause; },
    end: () => controller.close(), closures: () => closures, failures: () => failures };
}

test('native plane copies release the device before a slow preview and publish the newest picture', async t => {
  const f = fixture(t);
  let resume!: () => void;
  f.hold(new Promise<void>(ok => { resume = ok; }));
  let ready = false;
  void sharedCameraCapture(f.bridge.output)!.ready.then(() => { ready = true; });
  f.send(10); f.send(20); f.send(30); f.send(30); f.send(29);
  await tick();
  assert.equal(ready, true, 'ISO recording can start before the preview accepts the first frame');
  assert.deepEqual(f.stamps, [10, 20, 30]);
  assert.deepEqual(f.draws, []);
  assert.ok(f.originals.every(frame => frame.closed));
  assert.deepEqual(f.writes.map(image => image.timestamp), [10]);
  assert.deepEqual(f.copies.map(image => image.closed), [true, true, false]);
  resume();
  await tick();
  assert.deepEqual(f.writes.map(image => image.timestamp), [10, 30]);
  f.bridge.stop(); f.bridge.stop(); await tick();
  assert.ok(f.copies.every(frame => frame.closed));
  assert.ok(f.writes.every(frame => frame.closed));
  assert.equal(f.camera.readyState, 'live');
  assert.equal(f.closures(), 1);
  assert.equal(f.failures(), 0);
});

test('the device scratch space is reused without changing earlier images and discarded on mute', async t => {
  const f = fixture(t);
  f.send(1); f.send(2); f.send(3);
  await tick();
  assert.equal(new Set(f.scratch).size, 1);
  assert.deepEqual(f.copies.map(image => new Uint8Array(image.source as ArrayBuffer)[0]), [1, 2, 3]);
  f.camera.muted = true;
  f.camera.dispatchEvent(new Event('mute'));
  f.camera.muted = false;
  f.camera.dispatchEvent(new Event('unmute'));
  f.send(5); f.send(6);
  await tick();
  assert.equal(new Set(f.scratch).size, 2);
  assert.equal(f.stamps.at(-1), 6);
});

test('quick camera toggles cannot release a stale copy into a recording', async t => {
  const f = fixture(t);
  f.send(100); await tick();
  let release!: () => void;
  f.send(200, { copyWait: new Promise<void>(ok => { release = ok; }) });
  await tick();
  f.camera.enabled = false;
  f.bridge.setEnabled();
  assert.equal(f.bridge.output.enabled, false);
  f.camera.enabled = true;
  f.bridge.setEnabled();
  release(); await tick();
  f.send(300); await tick();
  assert.deepEqual(f.stamps, [100, 201, 300]);
  assert.equal(f.copies[1].source, f.canvas);
  assert.ok(f.originals.every(frame => frame.closed));
  assert.equal(f.failures(), 0);
});

test('orientation change uses a letterboxed image and a device failure ends the bridge', async t => {
  const f = fixture(t);
  f.send(1, { displayWidth: 720, displayHeight: 1280 }); await tick();
  assert.deepEqual(f.draws[0], [437.5, 0, 405, 720]);
  assert.equal(f.copies[0].source, f.canvas);
  f.send(2); await tick();
  assert.deepEqual(f.stamps, [1, 2]);
  assert.ok(f.copies[1].source instanceof ArrayBuffer);
  f.end(); await tick();
  assert.equal(f.bridge.output.readyState, 'ended');
  assert.equal(f.failures(), 1);
  assert.ok(f.copies.every(frame => frame.closed));
});

test('full-rate delivery is unchanged, sustained gaps only pace the preview and recover with hysteresis', () => {
  const track = { enabled: true, readyState: 'live' } as MediaStreamTrack;
  const pacer = createCameraPreviewPacer(track, 30);
  const cap = { maxLongEdge: 1280, maxBitrate: 2000000, maxFramerate: 30 };
  for (let n = 0; n <= 180; n++) assert.equal(pacer.present(n * 1000 / 30), true);
  assert.equal(cameraLoad(track), 'normal');
  assert.deepEqual(cameraSendCap(cap, cameraLoad(track), 2), cap);
  assert.equal(pacer.present(6520), true);
  assert.equal(cameraLoad(track), 'overloaded');
  assert.equal(pacer.present(6553), false);
  assert.equal(pacer.present(6586), true);
  assert.deepEqual(cameraSendCap(cap, cameraLoad(track), 1), cap);
  assert.deepEqual(cameraSendCap(cap, cameraLoad(track), 2), { maxLongEdge: 640, maxBitrate: 750000, maxFramerate: 15 });
  const lower = { maxLongEdge: 480, maxBitrate: 330000, maxFramerate: 10 };
  assert.deepEqual(cameraSendCap(lower, cameraLoad(track), 3), lower);
  for (let n = 1; n <= 990; n++) pacer.present(6586 + n * 1000 / 30);
  assert.equal(cameraLoad(track), 'busy');
  for (let n = 991; n <= 1980; n++) pacer.present(6586 + n * 1000 / 30);
  assert.equal(cameraLoad(track), 'normal');
  pacer.present(80000);
  assert.equal(cameraLoad(track), 'overloaded');
  pacer.reset();
  assert.equal(pacer.present(80033), true);
  assert.equal(cameraLoad(track), 'normal');
});

test('slow preview delivery leaves all native camera images available for local recording', async t => {
  const f = fixture(t);
  const times = [0, 33, 66, 365, 398, 432, 465, 499];
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const ms of times) {
    now = ms;
    f.send(ms * 1000);
    await tick();
  }
  assert.equal(cameraLoad(f.bridge.output), 'overloaded');
  assert.deepEqual(f.stamps, times.map(ms => ms * 1000));
  assert.deepEqual(f.writes.map(image => image.timestamp), [0, 33000, 66000, 365000, 432000, 499000]);
  f.camera.enabled = false;
  f.bridge.setEnabled(); await tick();
  assert.equal(cameraLoad(f.bridge.output), 'normal');
  assert.equal(f.writes.at(-1)?.timestamp, 499001);
  assert.ok(f.originals.every(frame => frame.closed));
});

test('a live camera can relieve sustained preview load without a local recording', async t => {
  const f = fixture(t);
  recordingPaintTrack(f.bridge.output)!.listeners.clear();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const ms of [0, 33, 66, 365, 398, 432]) {
    now = ms;
    f.send(ms * 1000);
    await tick();
  }
  assert.equal(cameraLoad(f.bridge.output), 'overloaded');
  assert.deepEqual(f.writes.map(image => image.timestamp), [0, 33000, 66000, 365000, 432000]);
  assert.ok(f.originals.every(frame => frame.closed));
});

test('a recording limits duplicate peer encodes while local previews keep the full frame rate', async t => {
  const f = fixture(t);
  const cap = { maxLongEdge: 1280, maxBitrate: 2000000, maxFramerate: 30 };
  for (let i = 0; i < 6; i++) { f.send(i * 33333); await tick(); }
  assert.equal(f.writes.length, 6);
  assert.equal(cameraLoad(f.bridge.output), 'recording');
  assert.equal(cameraSendCap(cap, cameraLoad(f.bridge.output), 1), cap);
  assert.deepEqual(cameraSendCap(cap, cameraLoad(f.bridge.output), 2), {
    maxLongEdge: 960, maxBitrate: 1200000, maxFramerate: 15,
  });
  recordingPaintTrack(f.bridge.output)!.listeners.clear();
  assert.equal(cameraLoad(f.bridge.output), 'normal');
  assert.equal(cameraSendCap(cap, cameraLoad(f.bridge.output), 2), cap);
});
