import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openGuestTrackSink } from '../src/utils/recordingTakeChecklist.ts';
import { openTakeFolder } from '../src/utils/recordingTakeFolder.ts';
import { MemoryDirectoryHandle, MemoryFileHandle } from './memoryDirectory.ts';
import { createRecordingChunkStore } from '../src/utils/recordingChunkStore.ts';
import {
  createTransferReceiver,
  createTransferSender,
  HostTransferRegistry,
  TRANSFER_READ_AHEAD_BYTES,
  type ReceivedTrackSink,
  type TransferChannel,
  type TransferSourceTrack,
} from '../src/utils/recordingTransferSession.ts';
import { decodeDataFrame, parseControlMessage } from '../src/utils/recordingTransferProtocol.ts';

type Listener = (event?: { data: unknown }) => void;

class FakeChannel implements TransferChannel {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType = 'blob';
  maxMessageSize: number | undefined = 1024;
  peer: FakeChannel | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];
  /** Drop binary frames whose index matches (simulates a lost connection mid-flight). */
  dropBinary: (index: number) => boolean = () => false;
  private binaryCount = 0;
  private listeners = new Map<string, Set<Listener>>();

  send(data: string | ArrayBuffer) {
    if (this.readyState !== 'open') throw new Error('Channel is not open');
    this.sent.push(data);
    if (typeof data !== 'string' && this.dropBinary(this.binaryCount++)) return;
    const peer = this.peer;
    setTimeout(() => { if (peer?.readyState === 'open') peer.emit('message', { data }); }, 0);
  }
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
  emit(type: string, event?: { data: unknown }) { for (const listener of this.listeners.get(type) || []) listener(event); }
  close() {
    this.readyState = 'closed';
    if (this.peer) this.peer.readyState = 'closed';
  }
}

function channelPair() {
  const guest = new FakeChannel();
  const host = new FakeChannel();
  guest.peer = host;
  host.peer = guest;
  return { guest, host };
}

function memorySink() {
  const sinks: Array<{ chunks: Uint8Array[]; finished?: Uint8Array; header?: Uint8Array }> = [];
  const open = async (): Promise<ReceivedTrackSink> => {
    const state: { chunks: Uint8Array[]; finished?: Uint8Array; header?: Uint8Array } = { chunks: [] };
    sinks.push(state);
    const size = () => state.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    return {
      write: async (bytes) => { state.chunks.push(bytes); },
      accepted: size,
      finish: async ({ header }) => {
        const all = new Uint8Array(size());
        let offset = 0;
        for (const chunk of state.chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
        if (header) all.set(header.subarray(0, Math.min(header.byteLength, all.byteLength)), 0);
        state.finished = all;
        return { bytes: all.byteLength, path: 'Studio/take/Maria/Maria audio.webm', file: new Blob([all]) };
      },
    };
  };
  return { sinks, open };
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, timeoutMs = 3_000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for the transfer');
    await wait(5);
  }
}

function bytes(length: number, seed = 0) {
  return Uint8Array.from({ length }, (_, index) => (index * 7 + seed) % 256);
}

function growingTrack(id: string, total: Uint8Array): TransferSourceTrack & { grow(to: number): void; finish(header?: Uint8Array): void } {
  let available = 0;
  const track: TransferSourceTrack & { grow(to: number): void; finish(header?: Uint8Array): void } = {
    id,
    sessionId: 'recording-1',
    label: 'Maria audio',
    kind: 'audio',
    mimeType: 'audio/webm',
    read: async () => new Blob([total.slice(0, available)]),
    grow(to) { available = to; },
    finish(header) {
      available = total.byteLength;
      track.finished = { totalBytes: total.byteLength, ...(header ? { header } : {}), capture: { sourceId: 'maria-audio' } };
    },
  };
  return track;
}

describe('peer-to-peer recording transfer', () => {
  for (const [negotiatedLimit, expectedFrameSize] of [[24 * 1024, 24 * 1024], [256 * 1024, 64 * 1024], [undefined, 16 * 1024]] as const) {
    it(`uses ${expectedFrameSize} byte frames with an SCTP limit of ${negotiatedLimit ?? 'unknown'}`, async (t) => {
      const { guest, host } = channelPair();
      guest.maxMessageSize = undefined;
      guest.readyState = 'connecting';
      let maxMessageSize: number | undefined;
      const sink = memorySink();
      const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry: new HostTransferRegistry(sink.open) });
      const payload = bytes(160 * 1024 + 73);
      const track = growingTrack('sctp-limit', payload);
      track.finish();
      const sender = createTransferSender({
        channel: guest, getMaxMessageSize: () => maxMessageSize, participantName: 'Maria', getTracks: () => [track],
      });
      t.after(() => { sender.close(); receiver.close(); });

      maxMessageSize = negotiatedLimit;
      guest.readyState = 'open';
      guest.emit('open');
      await until(() => sender.progress().deliveredAll);
      const frames = guest.sent.filter((message): message is ArrayBuffer => typeof message !== 'string');
      assert.equal(frames[0]?.byteLength, expectedFrameSize);
      assert.ok(frames.every(frame => frame.byteLength <= expectedFrameSize));
      assert.deepEqual(sink.sinks[0].finished, payload);
    });
  }

  it('streams a growing track during the take and verifies the final size', async () => {
    const { guest, host } = channelPair();
    const sink = memorySink();
    const completed: string[] = [];
    const registry = new HostTransferRegistry(sink.open, (entry) => { completed.push(entry.id); });
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const payload = bytes(10_000);
    const track = growingTrack('take-maria', payload);
    track.grow(3_000);
    const delivered: string[] = [];
    const sender = createTransferSender({
      channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onDelivered: (id) => delivered.push(id),
    });

    await until(() => (registry.tracks.get('take-maria')?.received ?? 0) >= 3_000);
    const [summary] = registry.summaries();
    assert.equal(summary.participantName, 'Maria');
    assert.ok(summary.percent > 0 && summary.percent <= 100);

    track.grow(7_000);
    sender.refresh();
    await until(() => (registry.tracks.get('take-maria')?.received ?? 0) >= 7_000);

    const header = new Uint8Array([9, 9, 9, 9]);
    track.finish(header);
    sender.refresh();
    await until(() => delivered.length === 1);
    const expected = payload.slice();
    expected.set(header, 0);
    assert.deepEqual([...sink.sinks[0].finished!], [...expected]);
    assert.deepEqual(completed, ['take-maria']);
    assert.equal(registry.tracks.get('take-maria')?.status, 'complete');
    assert.equal(registry.isSettled(), true);
    assert.equal(registry.summaries()[0].percent, 100);
    assert.equal(sender.progress().deliveredAll, true);
    sender.close();
    receiver.close();
  });

  it('limits a retry to its requested take and waits for the host manifest before acknowledging', async (t) => {
    const { guest, host } = channelPair();
    const sink = memorySink();
    let allowManifest!: () => void;
    const manifest = new Promise<void>((resolve) => { allowManifest = resolve; });
    let writingManifest = false;
    const registry = new HostTransferRegistry(sink.open, async () => {
      writingManifest = true;
      await manifest;
    });
    const receiver = createTransferReceiver({
      channel: host, participantId: 'guest-1', registry, allowedSessionId: 'recording-1', pingIntervalMs: 60_000,
    });
    const wanted = growingTrack('wanted', bytes(2048));
    wanted.finish();
    const unrelated = growingTrack('unrelated', bytes(512));
    unrelated.finish();
    unrelated.sessionId = 'recording-2';
    const delivered: string[] = [];
    const sender = createTransferSender({
      channel: guest, participantName: 'Maria', getTracks: () => [wanted, unrelated],
      pollMs: 20, onDelivered: (id) => delivered.push(id),
    });
    t.after(() => { allowManifest(); sender.close(); receiver.close(); });

    await until(() => writingManifest);
    assert.equal(registry.tracks.has(unrelated.id), false);
    assert.deepEqual(delivered, []);
    assert.ok(registry.tracks.get(wanted.id)?.finishing);
    allowManifest();
    await until(() => delivered.length === 1);
    assert.deepEqual(delivered, [wanted.id]);
    assert.equal(registry.tracks.get(wanted.id)?.status, 'complete');
  });

  it('resumes from the bytes the host already saved after a reconnect, without duplicates', async () => {
    const sink = memorySink();
    const registry = new HostTransferRegistry(sink.open);
    const payload = bytes(8_000, 3);
    const track = growingTrack('take-resume', payload);
    track.grow(8_000);

    // First connection loses every frame after the third one, then drops.
    const first = channelPair();
    first.guest.dropBinary = (index) => index >= 3;
    const receiver1 = createTransferReceiver({ channel: first.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender1 = createTransferSender({ channel: first.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    await until(() => (registry.tracks.get('take-resume')?.received ?? 0) > 0);
    await wait(50);
    const savedBeforeDrop = registry.tracks.get('take-resume')!.received;
    assert.ok(savedBeforeDrop > 0 && savedBeforeDrop < payload.byteLength);
    sender1.close();
    first.guest.close();
    receiver1.close();
    assert.equal(registry.summaries()[0].connected, false);

    // The guest reloads and sends again from its browser backup.
    track.finish();
    const second = channelPair();
    const receiver2 = createTransferReceiver({ channel: second.host, participantId: 'guest-1b', registry, pingIntervalMs: 60_000 });
    const delivered: string[] = [];
    const sender2 = createTransferSender({ channel: second.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onDelivered: (id) => delivered.push(id) });
    await until(() => delivered.length === 1);
    const resume = second.host.sent.map((message) => typeof message === 'string' ? parseControlMessage(message) : null)
      .find((message) => message?.t === 'resume');
    assert.deepEqual(resume, { t: 'resume', id: 'take-resume', offset: savedBeforeDrop });
    assert.deepEqual([...sink.sinks[0].finished!], [...payload]);
    assert.equal(sink.sinks.length, 1, 'the same file continues');
    sender2.close();
    receiver2.close();
  });

  it('resumes the committed guest recording while its next disk write is pending', async (t) => {
    let allowCommit!: () => void;
    const pendingCommit = new Promise<void>((resolve) => { allowCommit = resolve; });
    let pendingWriteStarted = false;
    const store = createRecordingChunkStore({
      async getFileHandle(name) {
        let data = new Blob();
        return {
          async createWritable() {
            return {
              async write(blob) { data = blob; },
              async close() {
                if (name.endsWith('-000001.part')) {
                  pendingWriteStarted = true;
                  await pendingCommit;
                }
              },
            };
          },
          async getFile() { return data; },
        };
      },
    }, 'guest');
    const payload = bytes(8_000, 4);
    const prefixSize = 5_000;
    const mimeType = 'audio/webm';
    store.append(new Blob([payload.slice(0, prefixSize)]));
    await store.flush();
    t.after(allowCommit);

    const track: TransferSourceTrack = {
      id: 'take-writing', sessionId: 'recording-1', label: 'Maria audio', kind: 'audio', mimeType,
      read: async () => store.readCommitted(),
    };
    const memory = memorySink();
    const registry = new HostTransferRegistry(memory.open);
    const first = channelPair();
    first.guest.dropBinary = (index) => index >= 1;
    const receiver1 = createTransferReceiver({ channel: first.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender1 = createTransferSender({ channel: first.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    t.after(() => { sender1.close(); receiver1.close(); });
    const hostBytes = () => registry.tracks.get(track.id)?.received ?? 0;
    await until(() => hostBytes() > 0);
    const savedBeforeDrop = hostBytes();
    assert.ok(savedBeforeDrop < prefixSize);
    sender1.close();
    first.guest.close();
    receiver1.close();

    store.append(new Blob([payload.slice(prefixSize)]));
    await until(() => pendingWriteStarted);
    let finalSize: number | undefined;
    const finishing = store.finish(mimeType).then((blob) => { finalSize = blob.size; return blob; });
    const second = channelPair();
    const receiver2 = createTransferReceiver({ channel: second.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender2 = createTransferSender({ channel: second.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    t.after(() => { sender2.close(); receiver2.close(); });

    await until(() => hostBytes() === prefixSize);
    const hello = controlMessages(second.guest).find((message) => message.t === 'hello');
    assert.equal(hello?.tracks[0].available, prefixSize);
    assert.deepEqual(
      controlMessages(second.host).find((message) => message.t === 'resume'),
      { t: 'resume', id: track.id, offset: savedBeforeDrop },
    );
    assert.equal(finalSize, undefined);
    assert.equal(registry.tracks.get(track.id)?.status, 'receiving');

    allowCommit();
    const final = await finishing;
    track.read = async () => final;
    track.finished = { totalBytes: final.size };
    sender2.refresh();
    await until(() => sender2.progress().deliveredAll);
    assert.equal(finalSize, payload.byteLength);
    assert.equal(memory.sinks.length, 1);
    assert.deepEqual(memory.sinks[0].finished, payload);
  });

  it('measures the guest clock offset with ping/pong', async () => {
    const { guest, host } = channelPair();
    const registry = new HostTransferRegistry(memorySink().open);
    let hostClock = 1_000_000;
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, now: () => hostClock, pingIntervalMs: 60_000 });
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [], now: () => hostClock + 4_000, pollMs: 1_000 });
    await until(() => registry.getClockOffset('guest-1') !== undefined, 2_000);
    hostClock += 1;
    assert.equal(registry.getClockOffset('guest-1'), 4_000);
    sender.close();
    receiver.close();
  });

  it('tells the guest when the host cannot save a track so it keeps its copy', async () => {
    const { guest, host } = channelPair();
    const registry = new HostTransferRegistry(async () => { throw new Error('Drive unplugged'); });
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const track = growingTrack('take-fail', bytes(100));
    track.finish();
    const failures: string[] = [];
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onFailed: (_id, error) => failures.push(error) });
    await until(() => failures.length === 1);
    assert.match(failures[0], /Drive unplugged/);
    assert.equal(registry.summaries()[0].failedTracks, 1);
    sender.close();
    receiver.close();
  });

  it('keeps two guests with the same name apart in progress and files', async () => {
    const opened: Array<{ participantId: string; participantName: string }> = [];
    const registry = new HostTransferRegistry(async (input) => {
      opened.push({ participantId: input.participantId, participantName: input.participantName });
      return memorySink().open();
    });
    const announce = (id: string) => ({ id, lane: 1, sessionId: 'rec-1', label: 'mic', kind: 'audio', mimeType: 'audio/webm', available: 10 });
    registry.ensureTrack('guest-a', 'Maria', announce('a-mic'));
    registry.ensureTrack('guest-b', 'Maria', announce('b-mic'));
    const rows = registry.summaries();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.participantId).sort(), ['guest-a', 'guest-b']);
    assert.deepEqual(opened.map((input) => input.participantId), ['guest-a', 'guest-b'], 'each file knows whose it is');
  });

  const controlMessages = (channel: FakeChannel) => channel.sent
    .map((message) => typeof message === 'string' ? parseControlMessage(message) : null)
    .filter((message): message is NonNullable<typeof message> => Boolean(message));

  for (const [fault, title] of [
    ['changed', 'replays the guest original once when a previously verified host checkpoint changes'],
    ['unreadable', 'recovers from a previously verified host checkpoint that can no longer be read'],
    ['changed-guest', 'rejects a changed replay and preserves the original checksums across host recovery'],
  ]) {
    it(title, async t => {
      const root = new MemoryDirectoryHandle('SSD');
      const folder = await openTakeFolder(root, { studioName: 'Studio', startedAt: new Date(2026, 10, 29) });
      const original = bytes(2_400, 17);
      const guestOriginal = original.slice();
      const source = growingTrack('guest-audio-repair', guestOriginal);
      source.finish();

      const getFile = MemoryFileHandle.prototype.getFile;
      let injected = false;
      t.mock.method(MemoryFileHandle.prototype, 'getFile', async function(this: MemoryFileHandle) {
        const file = await getFile.call(this);
        if (injected || !file.size || this.name !== '000001.part') return file;
        injected = true;
        // The first read validates the just-closed checkpoint. Later reads of that
        // same stored File silently lose a byte's value without changing its length.
        const read = file.arrayBuffer.bind(file);
        let reads = 0;
        file.arrayBuffer = async () => {
          const buffer = await read();
          if (++reads > 1) {
            new Uint8Array(buffer)[100] ^= 0xff;
            if (fault === 'unreadable') throw new DOMException('Checkpoint snapshot is unavailable', 'NotReadableError');
            if (fault === 'changed-guest') guestOriginal[100] = 0;
          }
          return buffer;
        };
        return file;
      });

      const registry = new HostTransferRegistry(({ participantId, participantName, track }) =>
        openGuestTrackSink(folder, participantId, participantName, track));
      const { guest, host } = channelPair();
      const receiver = createTransferReceiver({ channel: host, participantId: 'maria', registry });
      const successes: string[] = [];
      const failures: string[] = [];
      const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [source], pollMs: 10,
        onDelivered: id => successes.push(id), onFailed: (_id, message) => failures.push(message) });
      t.after(() => { sender.close(); receiver.close(); });
      await until(() => successes.length + failures.length > 0);
      const control = controlMessages(host);
      assert.equal(control.filter(m => m.t === 'resume' && m.offset === 0).length, 2, 'initial transfer and one full replay');
      const saved = registry.tracks.get(source.id)!;
      assert.ok(root.list().some(path => path.endsWith('Maria audio.webm.parts/000001.part')), 'original checkpoints retained');
      if (fault !== 'changed-guest') {
        assert.equal(saved.status, 'complete');
        assert.deepEqual(successes, [source.id]);
        assert.deepEqual(new Uint8Array(await saved.file!.arrayBuffer()), original);
        assert.ok(saved.path!.endsWith('Maria audio 2.webm'));
      } else {
        assert.equal(saved.status, 'failed');
        assert.deepEqual(successes, []);
        assert.match(failures[0], /did not match after a retry/);
        assert.equal(control.filter(m => m.t === 'done' && m.ok).length, 0);
        assert.ok(root.list().some(path => path.endsWith('Maria audio 2.webm.parts/000001.part')));
        const reopened = await openGuestTrackSink(folder, 'maria', 'Maria', { ...saved.announcement, totalBytes: original.length });
        assert.equal(reopened.accepted(), 0, 'a later recovery cannot trust the failed replacement as an original');
        await reopened.write(original);
        const corrected = await reopened.finish({ totalBytes: original.length });
        assert.deepEqual(new Uint8Array(await corrected.file!.arrayBuffer()), original);
      }
    });
  }

  it('writes a failed track into a fresh file when the guest reconnects', async () => {
    const memory = memorySink();
    let opened = 0;
    // The first file stops accepting bytes after one write (e.g. disk full).
    const registry = new HostTransferRegistry(async () => {
      opened += 1;
      const sink = await memory.open();
      if (opened > 1) return sink;
      let writes = 0;
      return { ...sink, write: async (chunk) => { if (++writes > 1) throw new Error('Disk full'); await sink.write(chunk); } };
    });
    const payload = bytes(6_000, 5);
    const track = growingTrack('take-retry', payload);
    track.finish();

    const first = channelPair();
    const receiver1 = createTransferReceiver({ channel: first.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const failures: string[] = [];
    const sender1 = createTransferSender({ channel: first.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onFailed: (_id, error) => failures.push(error) });
    await until(() => failures.length === 1);
    await wait(60);
    assert.match(failures[0], /Disk full/);
    assert.equal(controlMessages(first.host).filter((message) => message.t === 'done').length, 1, 'one refusal per connection');
    assert.equal(registry.tracks.get('take-retry')!.status, 'failed');
    sender1.close();
    first.guest.close();
    receiver1.close();

    const second = channelPair();
    const receiver2 = createTransferReceiver({ channel: second.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const delivered: string[] = [];
    const sender2 = createTransferSender({ channel: second.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onDelivered: (id) => delivered.push(id) });
    await until(() => delivered.length === 1);
    assert.equal(opened, 2, 'a fresh file was opened for the retry');
    assert.deepEqual([...memory.sinks[1].finished!], [...payload]);
    assert.equal(registry.tracks.get('take-retry')!.status, 'complete');
    sender2.close();
    receiver2.close();
  });

  it('stops writing once a participant reaches the byte cap and refuses extra tracks', async () => {
    const memory = memorySink();
    const registry = new HostTransferRegistry(memory.open);
    const { guest, host } = channelPair();
    const limits = { maxTracks: 1, maxSessions: 1, maxBytes: 2_000 };
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000, limits });
    const big = growingTrack('take-big', bytes(5_000, 1));
    big.finish();
    const extra = growingTrack('take-extra', bytes(10, 2));
    extra.finish();
    const failures: string[] = [];
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [big, extra], pollMs: 20, onFailed: (id) => failures.push(id) });
    await until(() => failures.length === 2);
    await wait(60);
    const written = memory.sinks.reduce((sum, sink) => sum + sink.chunks.reduce((total, chunk) => total + chunk.byteLength, 0), 0);
    assert.ok(written <= limits.maxBytes, `wrote ${written} bytes`);
    assert.deepEqual(failures.sort(), ['take-big', 'take-extra']);
    assert.equal(registry.tracks.has('take-extra'), false, 'no file is opened for a refused track');
    assert.equal(memory.sinks.length, 1);
    sender.close();
    receiver.close();
  });

  it('refuses a failed track once, without a resend loop, when no file can be opened', async () => {
    const memory = memorySink();
    let opened = 0;
    const registry = new HostTransferRegistry(async () => {
      opened += 1;
      if (opened > 1) throw new Error('Folder access was revoked');
      const sink = await memory.open();
      return { ...sink, write: async () => { throw new Error('Folder access was revoked'); } };
    });
    const track = growingTrack('take-gone', bytes(3_000, 9));
    track.finish();

    const first = channelPair();
    const receiver1 = createTransferReceiver({ channel: first.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender1 = createTransferSender({ channel: first.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    await until(() => controlMessages(first.host).some((message) => message.t === 'done'));
    await wait(150);
    const firstMessages = controlMessages(first.host);
    assert.equal(firstMessages.filter((message) => message.t === 'done').length, 1);
    assert.equal(firstMessages.filter((message) => message.t === 'resume').length, 1, 'only the initial resume, no resend loop');
    sender1.close();
    first.guest.close();
    receiver1.close();

    const second = channelPair();
    const receiver2 = createTransferReceiver({ channel: second.host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const failures: string[] = [];
    const sender2 = createTransferSender({ channel: second.guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20, onFailed: (_id, error) => failures.push(error) });
    await until(() => failures.length === 1);
    await wait(150);
    const secondMessages = controlMessages(second.host);
    assert.equal(secondMessages.filter((message) => message.t === 'done' && !message.ok).length, 1);
    assert.equal(secondMessages.filter((message) => message.t === 'resume').length, 0, 'a lane that cannot accept data is never resumed');
    assert.equal(second.guest.sent.filter((message) => typeof message !== 'string').length, 0, 'the guest sends no data');
    sender2.close();
    receiver2.close();
  });
  it('reads bounded blocks instead of opening a disk-backed Blob for every network packet', async () => {
    const { guest, host } = channelPair();
    guest.maxMessageSize = 16 * 1024;
    const payload = bytes(1024 * 1024 + 71, 17);
    const readSizes: number[] = [];
    class ObservedBlob extends Blob {
      override slice(start?: number, end?: number, type?: string): Blob {
        const slice = super.slice(start, end, type);
        const read = slice.arrayBuffer.bind(slice);
        slice.arrayBuffer = async () => { readSizes.push(slice.size); return read(); };
        return slice;
      }
    }
    const blob = new ObservedBlob([payload]);
    const track: TransferSourceTrack = {
      id: 'disk-blocks', sessionId: 'rec-blocks', label: 'ISO', kind: 'iso', mimeType: 'video/webm',
      read: async () => blob, finished: { totalBytes: payload.length },
    };
    const sink = memorySink();
    const registry = new HostTransferRegistry(sink.open);
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    try {
      await until(() => sender.progress().deliveredAll);
      assert.deepEqual(sink.sinks[0].finished, payload, 'read-ahead preserves every original byte');
      assert.ok(guest.sent.filter(message => typeof message !== 'string').length > 50);
      assert.ok(readSizes.length <= 6, `used ${readSizes.length} disk reads for 1 MiB`);
      assert.ok(readSizes.every(size => size <= TRANSFER_READ_AHEAD_BYTES), 'memory is bounded independently of take length');
    } finally { sender.close(); receiver.close(); }
  });

  it('discards an in-flight read when a resume changes the requested offset', async () => {
    const { guest, host } = channelPair();
    const payload = bytes(6_000, 11);
    let finishFirst!: () => void;
    let reads = 0;
    class DelayedBlob extends Blob {
      override slice(start?: number, end?: number, type?: string): Blob {
        const slice = super.slice(start, end, type);
        const read = slice.arrayBuffer.bind(slice);
        slice.arrayBuffer = async () => {
          reads += 1;
          if (reads === 1) await new Promise<void>(resolve => { finishFirst = resolve; });
          return read();
        };
        return slice;
      }
    }
    const blob = new DelayedBlob([payload]);
    const track: TransferSourceTrack = {
      id: 'read-race', sessionId: 'rec-race', label: 'mic', kind: 'audio', mimeType: 'audio/webm',
      read: async () => blob, finished: { totalBytes: payload.length },
    };
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    try {
      await until(() => guest.sent.some(message => typeof message === 'string' && parseControlMessage(message)?.t === 'hello'));
      host.send(JSON.stringify({ t: 'resume', id: track.id, offset: 0 }));
      await until(() => reads === 1);
      host.send(JSON.stringify({ t: 'resume', id: track.id, offset: 2_000 }));
      await until(() => sender.progress().tracks[0].sent === 2_000);
      finishFirst();
      await until(() => sender.progress().tracks[0].sent === payload.length);
      const frames = guest.sent.filter((message): message is ArrayBuffer => typeof message !== 'string').map(message => decodeDataFrame(message)!);
      assert.equal(frames[0].offset, 2_000, 'no stale offset-zero data crosses the resumed attempt');
      assert.ok(frames.every(frame => frame.epoch === 2));
      const received = new Uint8Array(frames.reduce((sum, frame) => sum + frame.payload.length, 0));
      let offset = 0;
      for (const frame of frames) { received.set(frame.payload, offset); offset += frame.payload.length; }
      assert.deepEqual(received, payload.slice(2_000));
      assert.equal(reads, 2);
    } finally { finishFirst?.(); sender.close(); }
  });

  it('uses the replacement source snapshot after the immutable prefix grows', async () => {
    const { guest, host } = channelPair();
    const payload = bytes(9_000, 23);
    let track: TransferSourceTrack = {
      id: 'replace-source', sessionId: 'rec-replace', label: 'ISO', kind: 'iso', mimeType: 'video/webm',
      read: async () => new Blob([payload.slice(0, 3_000)]),
    };
    const sink = memorySink();
    const registry = new HostTransferRegistry(sink.open);
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    try {
      await until(() => registry.tracks.get(track.id)?.received === 3_000);
      track = { ...track, read: async () => new Blob([payload]), finished: { totalBytes: payload.length } };
      sender.refresh();
      await until(() => sender.progress().deliveredAll);
      assert.deepEqual(sink.sinks[0].finished, payload);
    } finally { sender.close(); receiver.close(); }
  });

  it('does not send or cache an in-flight read after the sender is closed', async () => {
    const { guest, host } = channelPair();
    const payload = bytes(6_000, 29);
    let release!: () => void;
    let reading = false;
    class DelayedBlob extends Blob {
      override slice(start?: number, end?: number, type?: string): Blob {
        const slice = super.slice(start, end, type);
        const read = slice.arrayBuffer.bind(slice);
        slice.arrayBuffer = async () => {
          reading = true;
          await new Promise<void>(resolve => { release = resolve; });
          return read();
        };
        return slice;
      }
    }
    const track: TransferSourceTrack = {
      id: 'close-read', sessionId: 'rec-close', label: 'ISO', kind: 'iso', mimeType: 'video/webm',
      read: async () => new DelayedBlob([payload]), finished: { totalBytes: payload.length },
    };
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    try {
      await until(() => guest.sent.some(message => typeof message === 'string' && parseControlMessage(message)?.t === 'hello'));
      host.send(JSON.stringify({ t: 'resume', id: track.id, offset: 0 }));
      await until(() => reading);
      sender.close();
      release();
      await wait(20);
      assert.equal(guest.sent.filter(message => typeof message !== 'string').length, 0);
      assert.equal(sender.progress().tracks[0].sent, 0);
    } finally { release?.(); sender.close(); }
  });

  it('stops reading a superseded snapshot once the finished file replaces its source', async () => {
    const { guest, host } = channelPair();
    guest.maxMessageSize = 16 * 1024;
    const payload = bytes(3 * TRANSFER_READ_AHEAD_BYTES + 101, 31);
    let partsRemoved = false;
    let staleReads = 0;
    // Like a folder writer: snapshots reference part files that finishing removes.
    class PartBackedBlob extends Blob {
      override slice(start?: number, end?: number, type?: string): Blob {
        const slice = super.slice(start, end, type);
        const read = slice.arrayBuffer.bind(slice);
        slice.arrayBuffer = async () => {
          if (partsRemoved) { staleReads += 1; throw new DOMException('The file was removed', 'NotReadableError'); }
          const result = await read();
          // The recorder finishes right after the first block is read.
          const finalBlob = new Blob([payload]);
          track.read = async () => finalBlob;
          track.finished = { totalBytes: payload.length };
          partsRemoved = true;
          return result;
        };
        return slice;
      }
    }
    // Production mutates the same registered entry when a track finishes.
    const track: TransferSourceTrack = {
      id: 'finished-swap', sessionId: 'rec-swap', label: 'ISO', kind: 'iso', mimeType: 'video/webm',
      read: async () => new PartBackedBlob([payload]),
    };
    const sink = memorySink();
    const registry = new HostTransferRegistry(sink.open);
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    try {
      await until(() => sender.progress().deliveredAll);
      assert.deepEqual(sink.sinks[0].finished, payload);
      assert.equal(staleReads, 0, 'the removed snapshot is never read again');
    } finally { sender.close(); receiver.close(); }
  });

  it('takes a fresh snapshot after a disk read fails instead of retrying the unreadable one', async () => {
    const { guest, host } = channelPair();
    guest.maxMessageSize = 16 * 1024;
    const payload = bytes(2 * TRANSFER_READ_AHEAD_BYTES + 57, 37);
    let failures = 0;
    // The first snapshot the sender reads from becomes unreadable after its
    // first block (as when a disk-backed File changes underneath it).
    let unreadable: Blob | null = null;
    class FlakyBlob extends Blob {
      override slice(start?: number, end?: number, type?: string): Blob {
        unreadable ??= this;
        const slice = super.slice(start, end, type);
        const read = slice.arrayBuffer.bind(slice);
        const fails = unreadable === this && (start ?? 0) > 0;
        slice.arrayBuffer = async () => {
          if (fails) { failures += 1; throw new DOMException('Changed on disk', 'NotReadableError'); }
          return read();
        };
        return slice;
      }
    }
    const track: TransferSourceTrack = {
      id: 'fresh-after-error', sessionId: 'rec-error', label: 'ISO', kind: 'iso', mimeType: 'video/webm',
      read: async () => new FlakyBlob([payload]),
      finished: { totalBytes: payload.length },
    };
    const sink = memorySink();
    const registry = new HostTransferRegistry(sink.open);
    const receiver = createTransferReceiver({ channel: host, participantId: 'guest-1', registry, pingIntervalMs: 60_000 });
    const sender = createTransferSender({ channel: guest, participantName: 'Maria', getTracks: () => [track], pollMs: 20 });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await until(() => sender.progress().deliveredAll);
      assert.deepEqual(sink.sinks[0].finished, payload);
      assert.equal(failures, 1, 'one failed read, then a fresh snapshot');
    } finally { console.warn = warn; sender.close(); receiver.close(); }
  });

});
