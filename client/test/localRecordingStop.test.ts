import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { useLocalRecording, type LocalRecordingSource, type RecordingResult } from '../src/hooks/useLocalRecording.ts';
import type { RecordingTrackStoreFactory } from '../src/utils/recordingTrackStore.ts';
import { timelineNow } from '../src/utils/recordingTakeManifest.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function setup(t: TestContext) {
  const recorders: TestRecorder[] = [];
  const starts: string[] = [];
  const discards: string[] = [];
  const saves = new Map<string, Promise<Blob>>();
  const notifications: { onStart?: (id: string) => void; onPrepare?: (id: string) => void; onFinish?: (label: string) => void } = {};
  let elapsed = 1000;
  t.mock.method(performance, 'now', () => elapsed);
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
    constructor(readonly stream: TestStream) { recorders.push(this); notifications.onPrepare?.(stream.getTracks()[0].id); }
    start() {
      this.state = 'recording';
      const id = this.stream.getTracks()[0].id;
      starts.push(id);
      notifications.onStart?.(id);
    }
    stop() { assert.notEqual(this.state, 'inactive'); this.state = 'inactive'; this.onstop?.(); }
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
  const mic = (deviceId: string, id = 'mic', label = 'Host audio'): LocalRecordingSource => {
    const track = Object.assign(new EventTarget(), { id: deviceId, kind: 'audio', readyState: 'live', getSettings: () => ({}) });
    const stream = new TestStream([track as unknown as MediaStreamTrack]) as unknown as MediaStream;
    return { id, label, kind: 'audio', stream };
  };
  const storage: RecordingTrackStoreFactory = ({ label }) => ({
    id: label, location: () => 'folder', append() {}, flush: async () => {},
    snapshot: async () => new Blob([label]),
    finish: () => { notifications.onFinish?.(label); return saves.get(label) ?? Promise.resolve(new Blob([label])); },
    discard: async () => { discards.push(label); },
  });
  const start = (...sources: LocalRecordingSource[]) => act(async () => { await recording.startRecording(sources, null, { storage }); });
  return { get recording() { return recording; }, clock: (time: number) => { elapsed = time; return timelineNow(); },
    recorders, starts, discards, saves, notifications, mic, start };
}

it('keeps the capture stop time when the recording folder takes longer to finish', async t => {
  const fixture = await setup(t);
  const writing = deferred<Blob>();
  fixture.saves.set('Host audio', writing.promise);
  await fixture.start(fixture.mic('device-1'));
  assert.equal(fixture.recording.isRecording, true);

  await act(async () => {
    const stopAt = fixture.clock(3000);
    const result = fixture.recording.stopRecording();
    fixture.clock(183_000);
    writing.resolve(new Blob(['recorded bytes']));
    const capture = (await result).files[0].capture!;
    assert.equal(capture.timeline!.stopMs, stopAt);
    assert.equal(capture.stoppedAt, new Date(stopAt).toISOString());
  });
});

it('timestamps an unexpected recorder stop when the device ends, even if the host presses Stop much later', async t => {
  const fixture = await setup(t);
  const writing = deferred<Blob>();
  fixture.saves.set('Host audio', writing.promise);
  await fixture.start(fixture.mic('unplugged'));
  const hardwareStop = fixture.clock(3700);
  fixture.recorders[0].stop();
  fixture.clock(80_000);
  await act(async () => {
    const result = fixture.recording.stopRecording();
    fixture.clock(180_000);
    writing.resolve(new Blob(['unplugged audio']));
    const [file] = (await result).files;
    assert.equal(file.capture!.timeline!.stopMs, hardwareStop);
    assert.equal(file.capture!.stoppedAt, new Date(hardwareStop).toISOString());
    assert.equal(await file.blob.text(), 'unplugged audio');
  });
});

it('returns both device segments in capture order when Stop arrives while the old segment is saving', async t => {
  const fixture = await setup(t);
  const writing = deferred<Blob>();
  fixture.saves.set('Host audio', writing.promise);
  await fixture.start(fixture.mic('first'));
  const switched = fixture.clock(4000);
  const retiring = deferred<void>();
  fixture.notifications.onFinish = label => { if (label === 'Host audio') retiring.resolve(); };
  await act(async () => {
    const switching = fixture.recording.updateSources([fixture.mic('replacement')]);
    await retiring.promise;
    assert.deepEqual(fixture.starts, ['first', 'replacement']);
    const stopped = fixture.clock(8000);
    const result = fixture.recording.stopRecording();
    fixture.clock(40_000);
    writing.resolve(new Blob(['original']));
    const { files } = await result;
    await switching;
    assert.deepEqual(files.map(f => f.sourceId), ['mic', 'mic-part2']);
    assert.deepEqual(files.map(f => f.capture!.timeline!.stopMs), [switched, stopped]);
    assert.deepEqual(await Promise.all(files.map(f => f.blob.text())), ['original', 'Host audio (part 2)']);
    assert.deepEqual(fixture.discards, []);
  });
});

it('keeps every already-started replacement if Stop interrupts preparation of several devices', async t => {
  const fixture = await setup(t);
  await fixture.start(fixture.mic('first'));
  let stopping!: Promise<RecordingResult>;
  fixture.notifications.onStart = id => {
    if (id === 'replacement') queueMicrotask(() => { stopping = fixture.recording.stopRecording(); });
  };
  await act(async () => {
    await fixture.recording.updateSources([fixture.mic('replacement'), fixture.mic('other', 'other', 'Second audio')]);
    const { files } = await stopping;
    assert.deepEqual(fixture.starts, ['first', 'replacement']);
    assert.deepEqual(files.map(f => f.sourceId), ['mic', 'mic-part2']);
    assert.deepEqual(fixture.discards, ['Second audio'], 'only the unstarted track is discarded');
  });
});

it('can continue the same take after all inputs disappear and a microphone reconnects', async t => {
  const fixture = await setup(t);
  await fixture.start(fixture.mic('first'));
  fixture.recorders[0].stop();
  await act(async () => { await fixture.recording.updateSources([]); });
  await act(async () => { await fixture.recording.updateSources([fixture.mic('reconnected')]); });
  await act(async () => {
    const { files } = await fixture.recording.stopRecording();
    assert.deepEqual(files.map(f => f.sourceId), ['mic', 'mic-part2']);
  });
});

it('finishes Stop without waiting for an onstop event from an input that never started', async t => {
  const fixture = await setup(t);
  let stopping!: Promise<RecordingResult>;
  fixture.notifications.onPrepare = id => {
    if (id === 'second') queueMicrotask(() => { stopping = fixture.recording.stopRecording(); });
  };
  await fixture.start(fixture.mic('first'), fixture.mic('second', 'other', 'Second audio'));
  const result = await Promise.race([stopping, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
  assert.deepEqual(result?.files, []);
  assert.deepEqual(fixture.starts, []);
  assert.deepEqual(fixture.discards.sort(), ['Host audio', 'Second audio']);
});
