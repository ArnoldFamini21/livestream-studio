import assert from 'node:assert/strict';
import test from 'node:test';
import { warmRecordingH264Encoder } from '../src/utils/warmRecordingH264Encoder.ts';

test('checks actual H.264 output, retries failed probes and shares successful startup across studio sources', async t => {
  let probeFrames = 0, closedFrames = 0, closedEncoders = 0;
  let release = Promise.withResolvers<void>();
  let sendOutput = false;
  class Encoder {
    state = 'unconfigured';
    constructor(private init: VideoEncoderInit) {}
    configure(options: VideoEncoderConfig) {
      assert.equal(options.hardwareAcceleration, 'prefer-hardware');
      assert.equal(options.latencyMode, 'realtime');
      this.state = 'configured';
    }
    encode(_frame: VideoFrame, options: VideoEncoderEncodeOptions) {
      assert.equal(options.keyFrame, true);
      probeFrames++;
    }
    async flush() {
      await release.promise;
      if (sendOutput) this.init.output({ byteLength: 20 } as EncodedVideoChunk, {});
    }
    close() { this.state = 'closed'; closedEncoders++; }
  }
  class Frame { close() { closedFrames++; } }
  for (const [name, value] of Object.entries({ VideoFrame: Frame, VideoEncoder: Encoder })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  const missing = warmRecordingH264Encoder();
  assert.equal(missing, warmRecordingH264Encoder());
  release.resolve();
  assert.equal(await missing, false);
  release = Promise.withResolvers<void>();
  sendOutput = true;
  const working = warmRecordingH264Encoder();
  assert.equal(closedFrames, 2);
  release.resolve();
  assert.equal(await working, true);
  assert.equal(await warmRecordingH264Encoder(), true);
  assert.equal(probeFrames, 2);
  assert.equal(closedEncoders, 2);
});
