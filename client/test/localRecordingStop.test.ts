import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { useLocalRecording } from '../src/hooks/useLocalRecording.ts';

it('keeps the capture stop time when the recording folder takes longer to finish', async (t) => {
  const track = Object.assign(new EventTarget(), { id: 'mic', kind: 'audio', readyState: 'live', getSettings: () => ({}) });
  class TestStream {
    constructor(private tracks: MediaStreamTrack[]) {}
    getTracks() { return this.tracks; }
    getVideoTracks() { return []; }
    getAudioTracks() { return this.tracks; }
  }
  class TestRecorder {
    static isTypeSupported() { return true; }
    state = 'inactive';
    mimeType = 'audio/webm';
    onstop?: () => void;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.onstop?.(); }
  }
  const globals = globalThis as Record<string, unknown>;
  for (const [name, replacement] of Object.entries({ MediaStream: TestStream, MediaRecorder: TestRecorder })) {
    const original = Object.getOwnPropertyDescriptor(globals, name);
    Object.defineProperty(globals, name, { configurable: true, value: replacement });
    t.after(() => {
      if (original) Object.defineProperty(globals, name, original);
      else delete globals[name];
    });
  }

  let recording!: ReturnType<typeof useLocalRecording>;
  function Probe() { recording = useLocalRecording(); return null; }
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(createElement(Probe)); });
  t.after(() => act(() => renderer.unmount()));

  const stream = new TestStream([track as unknown as MediaStreamTrack]) as unknown as MediaStream;
  const file = new Blob(['recorded bytes']);
  let finishWrite!: (file: Blob) => void;
  const writing = new Promise<Blob>(resolve => { finishWrite = resolve; });
  await act(async () => {
    await recording.startRecording([{ id: 'mic', label: 'Host audio', kind: 'audio', stream }], null, {
      storage: () => ({
        id: 'host-mic', location: () => 'folder', append() {}, flush: async () => {},
        snapshot: async () => file, finish: () => writing, discard: async () => {},
      }),
    });
  });
  assert.equal(recording.isRecording, true);

  await act(async () => {
    const result = recording.stopRecording();
    const savedAt = Date.now() + 180_000;
    t.mock.method(Date, 'now', () => savedAt);
    finishWrite(file);
    const capture = (await result).files[0].capture!;
    assert.equal(capture.stoppedAt, new Date(capture.timeline!.stopMs!).toISOString());
    assert.ok(Date.parse(capture.stoppedAt!) < savedAt);
  });
});
