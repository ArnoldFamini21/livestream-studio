import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PROGRAM_HARDWARE_H264_MIME_TYPE,
  selectProgramHardwareMimeType,
  prepareProgramHardwareRecorder,
  type ProgramHardwareEnvironment,
} from '../src/utils/programHardwareRecording.ts';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

function track(kind: 'audio' | 'video', settings: MediaTrackSettings = {}, readyState: MediaStreamTrackState = 'live') {
  return { kind, readyState, getSettings: () => settings } as unknown as MediaStreamTrack;
}

function program({ video = [track('video', { width: 1920, height: 1080, frameRate: 30 })], audio = [track('audio')] } = {}) {
  return { getVideoTracks: () => video, getAudioTracks: () => audio } as unknown as MediaStream;
}

function environment(overrides: Partial<ProgramHardwareEnvironment> = {}) {
  const configs: unknown[] = [];
  const types: string[] = [];
  const env: ProgramHardwareEnvironment = {
    userAgent: CHROME,
    isTypeSupported: (type) => { types.push(type); return true; },
    isConfigSupported: async (config) => { configs.push(config); return { supported: true }; },
    ...overrides,
  };
  return { env, configs, types };
}

test('requests avc3 with AAC from MediaRecorder and probes the H.264 encoder using avc1', async () => {
  const { env, configs, types } = environment();
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, env), PROGRAM_HARDWARE_H264_MIME_TYPE);
  assert.deepEqual(types, ['video/mp4;codecs=avc3.640028,mp4a.40.2']);
  assert.deepEqual(configs, [{
    codec: 'avc1.640028', width: 1920, height: 1080, bitrate: 20_000_000, framerate: 30, hardwareAcceleration: 'prefer-hardware',
  }]);

  const unsupported = environment({ isConfigSupported: async () => ({ supported: false }) });
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, unsupported.env), null);
});

test('keeps the default recorder when native MP4 only supports avc1', async () => {
  const { env, configs } = environment({
    isTypeSupported: (mimeType) => mimeType === 'video/mp4;codecs=avc1.640028,mp4a.40.2',
  });
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, env), null);
  assert.deepEqual(configs, []);
});

test('keeps the default recorder outside Chromium and when support cannot be confirmed', async () => {
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, environment({ userAgent: SAFARI }).env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, environment({ isTypeSupported: () => false }).env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, environment({ isConfigSupported: undefined }).env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, environment({
    isConfigSupported: async () => { throw new Error('GPU process unavailable'); },
  }).env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 20_000_000, environment({
    isTypeSupported: () => { throw new Error('MediaRecorder unavailable'); },
  }).env), null);
});

test('requires one live sized video track, one live audio track and a valid bitrate', async () => {
  const { env } = environment();
  assert.equal(await selectProgramHardwareMimeType(program({ video: [] }), 20_000_000, env), null);
  assert.equal(await selectProgramHardwareMimeType(program({ video: [track('video', { width: 1920, height: 1080 }, 'ended')] }), 20_000_000, env), null);
  assert.equal(await selectProgramHardwareMimeType(program({ video: [track('video', {})] }), 20_000_000, env), null);
  assert.equal(await selectProgramHardwareMimeType(program({ audio: [] }), 20_000_000, env), null);
  assert.equal(await selectProgramHardwareMimeType(program({ audio: [track('audio', {}, 'ended')] }), 20_000_000, env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 0, env), null);
  assert.equal(await selectProgramHardwareMimeType(program(), 1.5, env), null);
  const twoCameras = program({ video: [track('video', { width: 1920, height: 1080 }), track('video', { width: 1280, height: 720 })] });
  assert.equal(await selectProgramHardwareMimeType(twoCameras, 20_000_000, env), null);
});

test('uses 30 fps when the canvas track omits its frame rate', async () => {
  const { env, configs } = environment();
  await selectProgramHardwareMimeType(program({ video: [track('video', { width: 1920, height: 1080 })] }), 10_000_000, env);
  assert.equal((configs[0] as { framerate: number }).framerate, 30);
});

test('preserves the requested rates and allows the normal recorder when native H.264 construction fails', async (t) => {
  const stream = program();
  const { env } = environment();
  const options: MediaRecorderOptions[] = [];
  let rejectH264 = false;
  class StubRecorder {
    constructor(public stream: MediaStream, init: MediaRecorderOptions) {
      options.push(init);
      if (rejectH264) throw new DOMException('Encoder unavailable', 'NotSupportedError');
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder');
  Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: StubRecorder });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'MediaRecorder', original);
    else Reflect.deleteProperty(globalThis, 'MediaRecorder');
  });
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal((await prepareProgramHardwareRecorder(stream, 10_000_000, 256_000, env))?.stream, stream);
  rejectH264 = true;
  assert.equal(await prepareProgramHardwareRecorder(stream, 20_000_000, 128_000, env), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(options, [
    { mimeType: PROGRAM_HARDWARE_H264_MIME_TYPE, videoBitsPerSecond: 10_000_000, audioBitsPerSecond: 256_000 },
    { mimeType: PROGRAM_HARDWARE_H264_MIME_TYPE, videoBitsPerSecond: 20_000_000, audioBitsPerSecond: 128_000 },
  ]);
});
