import assert from 'node:assert/strict';
import test from 'node:test';
import { RecordingMixContinuity } from '../src/utils/recordingMixContinuity.ts';

// All 180 consecutive Chrome destination blocks held 480 samples at 48kHz.
// These are the measured start-to-start intervals in microseconds.
const intervals = [
  12199, 9000, 9400, 9401, 2099, 9401, 9299, 19201, 12000, 9199, 9400, 9401,
  2099, 9301, 9299, 19301, 12299, 8900, 9500, 9201, 2199, 9301, 9299, 19301,
  12000, 9299, 9300, 9401, 2099, 9401, 9199, 19301, 12000, 9199, 9301, 9400,
  2199, 9301, 9399, 19101, 12100, 9299, 9300, 9301, 2100, 9400, 9399, 19201,
  11900, 9399, 9400, 9201, 2100, 9400, 9399, 19101, 12100, 9299, 9300, 9500,
  2100, 9201, 9399, 19201, 12000, 9199, 9400, 9301, 2199, 9301, 9399, 19101,
  12100, 9299, 9300, 9301, 2100, 9400, 9399, 19201, 12099, 9100, 9400, 9401,
  2099, 9200, 9400, 19301, 12000, 9199, 9400, 9301, 2100, 9400, 9299, 19201,
  12100, 9299, 9300, 9401, 2199, 9100, 9500, 19101, 12199, 9200, 9300, 9301,
  2199, 9200, 9400, 19400, 12000, 9100, 9400, 9301, 2199, 9301, 9299, 19201,
  12000, 9399, 9201, 9400, 2100, 9500, 9199, 19301, 12099, 9200, 9400, 9201,
  2199, 9301, 9399, 19201, 12000, 9299, 9400, 9201, 2100, 9400, 9299, 19201,
  12100, 9299, 9201, 9400, 2100, 9699, 9100, 19201, 12000, 9199, 9400, 9301,
  2100, 9299, 9500, 19101, 12100, 9299, 9300, 9301, 2100, 9299, 9500, 19101,
  12000, 9399, 9300, 9401, 2099, 9301, 9299, 19201, 12100, 9199, 9400,
];

function gaps(stamps: number[]) {
  const detector = new RecordingMixContinuity<number>();
  const found: { index: number; ms: number }[] = [];
  const shift = () => {
    const { value, gapMs } = detector.shift();
    if (gapMs) found.push({ index: value, ms: gapMs });
  };
  for (let i = 0; i < stamps.length; i++) {
    detector.push(i, stamps[i], 10);
    if (detector.ready) shift();
  }
  while (detector.length) shift();
  return found;
}

test('real browser timestamp jitter leaves all 180 PCM blocks contiguous', () => {
  let pts = 0;
  const stamps = [0, ...intervals.map(delta => pts += delta / 1000)];
  assert.deepEqual(gaps(stamps), []);
  // Drop actual blocks at every interior position, including each phase
  // of the render cadence. The outage must precede the first surviving block.
  for (const count of [1, 2, 4, 12]) {
    for (let index = 20; index < stamps.length - 20; index++) {
      const found = gaps([...stamps.slice(0, index), ...stamps.slice(index + count)]);
      assert.equal(found.length, 1);
      assert.equal(found[0].index, index);
      assert.ok(Math.abs(found[0].ms - count * 10) < 1);
    }
  }
});
