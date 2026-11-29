import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatTakeFolderName, openTakeFolder, recordingPathSegment, TAKE_MANIFEST_FILE_NAME } from '../src/utils/recordingTakeFolder.ts';
import { createFolderRecordingTrackStoreFactory, getTrackFileName, type RecordingTrackStore, type RecordingTrackStoreFactory } from '../src/utils/recordingTrackStore.ts';
import { MemoryDirectoryHandle, MemoryFileHandle, blobText } from './memoryDirectory.ts';

const startedAt = new Date(2026, 10, 5, 21, 30);

describe('take folder layout', () => {
  it('names folders by studio, local date/time and participant with unicode-safe names', async () => {
    assert.equal(formatTakeFolderName(startedAt), '2026-11-05 2130 take');
    assert.equal(recordingPathSegment('José / Niño: 王', 'Participant'), 'José _ Niño_ 王');
    assert.equal(getTrackFileName('María audio', 'audio/webm'), 'María audio.webm');

    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Café Live', startedAt });
    assert.equal(take.path, 'Café Live/2026-11-05 2130 take');
    const writer = await take.createTrackWriter('María', 'María audio.webm');
    assert.equal(writer.path, 'Café Live/2026-11-05 2130 take/María/María audio.webm');
    const second = await take.createTrackWriter('María', 'María audio.webm');
    assert.equal(second.fileName, 'María audio 2.webm', 'a name already in use is never overwritten');
  });

  it('gives two participants with the same name separate folders', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    // The host's own tracks already use the "Arnold" folder.
    await take.createTrackWriter('Arnold', 'Arnold audio.webm');
    assert.equal(take.participantFolder('guest-1', 'Maria'), 'Maria');
    assert.equal(take.participantFolder('guest-2', 'maria'), 'maria (2)', 'names differing only in case would share a folder on macOS');
    assert.equal(take.participantFolder('guest-1', 'Maria'), 'Maria', 'one participant keeps one folder');
    assert.equal(take.participantFolder('guest-3', 'Arnold'), 'Arnold (2)', 'a guest named like the host gets its own folder');
    const first = await take.createTrackWriter(take.participantFolder('guest-1', 'Maria'), 'mic.webm');
    const second = await take.createTrackWriter(take.participantFolder('guest-2', 'maria'), 'mic.webm');
    assert.equal(first.path, 'Studio/2026-11-05 2130 take/Maria/mic.webm');
    assert.equal(second.path, 'Studio/2026-11-05 2130 take/maria (2)/mic.webm');
  });

  it('reserves distinct filenames for concurrent tracks in the same participant folder', async () => {
    const take = await openTakeFolder(new MemoryDirectoryHandle('SSD'), { studioName: 'Studio', startedAt });
    const writers = await Promise.all([1, 2, 3].map(() => take.createTrackWriter('Host', 'camera.mp4')));
    assert.deepEqual(writers.map(writer => writer.fileName).sort(), ['camera 2.mp4', 'camera 3.mp4', 'camera.mp4']);
  });

  it('never mixes a new take into an earlier take folder from the same minute', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const first = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await first.createTrackWriter('Host', 'Host audio.webm');
    await writer.append(new Blob(['abc']));
    await writer.finish();
    const second = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    assert.equal(second.takeName, '2026-11-05 2130 take 2');
  });

  it('commits small part files while recording and stitches them on finish', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    let clock = 0;
    const writer = await take.createTrackWriter('Host', 'Host ISO.webm', { partBytes: 64 * 1024, partMs: 1_000, now: () => clock });
    await writer.append(new Blob(['header-']));
    clock = 1_500;
    await writer.append(new Blob(['frames-1-']));
    assert.equal(writer.committedBytes(), 16, 'a part is closed after partMs so a crash loses little');
    assert.ok(root.list().some((path) => path.endsWith('Host ISO.webm.parts/000001.part')));
    await writer.append(new Blob(['frames-2']));
    assert.equal(await blobText(await writer.snapshot()), 'header-frames-1-frames-2');
    const file = await writer.finish({ header: new Blob(['HEADER-']) });
    assert.equal(await blobText(file), 'HEADER-frames-1-frames-2');
    assert.deepEqual(root.list(), ['Studio/2026-11-05 2130 take/Host/Host ISO.webm']);
  });

  it('combines separately recovered parts with a header that spans part boundaries', async () => {
    const finalWrites: number[] = [];
    const root = new MemoryDirectoryHandle('SSD', {
      onWrite(name, bytes) {
        if (name === 'track.wav') finalWrites.push(bytes);
      },
    });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'track.wav');
    for (const segment of ['ab', 'cde', 'fghij', 'klmn']) {
      await writer.append(new Blob([segment]));
      await writer.flush();
    }
    const final = await writer.finish({ header: new Blob(['1234567']), mimeType: 'audio/wav' });
    assert.equal(await blobText(final), '1234567hijklmn');
    assert.equal(final.type, 'audio/wav');
    assert.deepEqual(finalWrites, [14]);
    assert.deepEqual(root.list(), [writer.path]);
  });

  it('bounds each final write even when a recorder delivers one oversized chunk', async () => {
    const writes: number[] = [];
    const root = new MemoryDirectoryHandle('SSD', { onWrite(name, size) {
      if (name === 'camera.webm') writes.push(size);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.webm');
    const bytes = new Uint8Array(9 * 1024 * 1024);
    bytes[bytes.length - 1] = 197;
    await writer.append(new Blob([bytes]));
    const saved = await writer.finish();
    assert.deepEqual(writes, [4 << 20, 4 << 20, 1 << 20]);
    assert.deepEqual(new Uint8Array(await saved.arrayBuffer()), bytes);
  });

  it('aborts a failed later batch and removes the placeholder without losing the parts', async () => {
    const finalWrites: number[] = [];
    const fileName = 'camera.webm';
    const root = new MemoryDirectoryHandle('SSD', {
      failWrite: (name) => name === fileName && finalWrites.length > 0,
      onWrite(name, bytes) {
        if (name === fileName) finalWrites.push(bytes);
      },
    });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', fileName);
    const part = new Blob([new Uint8Array(4 * 1024 * 1024)]);
    for (let index = 0; index < 5; index++) await writer.append(part);

    await assert.rejects(writer.finish(), /parts remain in “camera.webm.parts”/);
    assert.deepEqual(finalWrites, [4 * 1024 * 1024]);
    assert.equal(writer.committedBytes(), 5 * part.size);
    assert.equal((await writer.snapshot()).size, 5 * part.size);
    assert.equal(root.list().filter(path => path.endsWith('.part')).length, 5);
    assert.ok(!root.list().includes(writer.path));
  });

  it('preserves a file placed at the destination while recording', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.webm');
    await writer.append(new Blob(['recording']));
    const participant = await take.directory.getDirectoryHandle('Host');
    const existing = await participant.getFileHandle('camera.webm', { create: true });
    const writable = await existing.createWritable();
    await writable.write(new Blob(['existing']));
    await writable.close();

    await assert.rejects(writer.finish(), /already exists/);
    assert.equal(await blobText(await root.readFile(writer.path)), 'existing');
    assert.equal(await blobText(await writer.snapshot()), 'recording');
  });

  it('stages a large video during capture and closes the assembled file without copying again at stop', async () => {
    const finalWrites: number[] = [];
    const root = new MemoryDirectoryHandle('SSD', { onWrite(name, bytes) {
      if (name === 'picture.mp4') finalWrites.push(bytes);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'picture.mp4');
    const data = new Uint8Array(4 * 1024 * 1024);
    for (const value of [11, 37, 98]) { data.fill(value); await writer.append(new Blob([data])); }
    for (let i = 0; i < 200 && finalWrites.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(finalWrites.length, 3);
    assert.equal(root.list().filter(name => name.endsWith('.part')).length, 3, 'recovery parts survive until close');
    assert.equal((await root.readFile(writer.path)).size, 0, 'staged writes remain private until close');
    const saved = await writer.finish();
    assert.equal(finalWrites.length, 3, 'no second whole-file copy at stop');
    const bytes = new Uint8Array(await saved.arrayBuffer());
    assert.deepEqual([bytes[0], bytes[data.length], bytes[data.length * 2]], [11, 37, 98]);
    assert.deepEqual(root.list(), [writer.path]);
  });

  it('preserves another file that replaces the empty destination during progressive capture', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'picture.mp4');
    await writer.append(new Blob([new Uint8Array(8 * 1024 * 1024)]));
    const participant = await take.directory.getDirectoryHandle('Host');
    for (let i = 0; i < 200 && !root.list().includes(writer.path); i++) await new Promise(resolve => setTimeout(resolve, 5));
    await participant.removeEntry!('picture.mp4');
    const replacement = await participant.getFileHandle('picture.mp4', { create: true });
    const edited = await replacement.createWritable();
    await edited.write(new Blob(['existing recording']));
    await edited.close();
    await assert.rejects(writer.finish(), /already exists/);
    assert.equal(await blobText(await replacement.getFile()), 'existing recording');
    assert.equal((await writer.snapshot()).size, 8 * 1024 * 1024);
  });

  it('finishes from the durable parts after a temporary staged write failure', async () => {
    let failNextVideoWrite = true;
    const root = new MemoryDirectoryHandle('SSD', { failWrite(name) {
      if (name !== 'camera.mp4' || !failNextVideoWrite) return false;
      failNextVideoWrite = false;
      return true;
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.mp4');
    const video = new Uint8Array(8 * 1024 * 1024).fill(82);
    await writer.append(new Blob([video]));
    assert.deepEqual(new Uint8Array(await (await writer.finish()).arrayBuffer()), video);
    assert.deepEqual(root.list(), [writer.path]);
  });

  it('discards an active staged video and its original parts on explicit cancellation', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.mp4');
    await writer.append(new Blob([new Uint8Array(8 * 1024 * 1024)]));
    for (let i = 0; i < 200 && !root.list().includes(writer.path); i++) await new Promise(resolve => setTimeout(resolve, 5));
    await writer.abort();
    assert.deepEqual(root.list(), []);
  });

  it('writes the manifest as JSON', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    await take.writeJson(TAKE_MANIFEST_FILE_NAME, { a: 1 });
    await take.writeJson(TAKE_MANIFEST_FILE_NAME, { a: 2 });
    assert.deepEqual(JSON.parse(await blobText(await root.readFile(`${take.path}/${TAKE_MANIFEST_FILE_NAME}`))), { a: 2 });
  });
});

describe('recording storage byte integrity', () => {
  const damage = (data: Blob) => new Blob([data.slice(0, 2), new Uint8Array(Math.min(3, data.size - 2)), data.slice(5)]);

  it('retries a same-size corrupt checkpoint from the original chunks in order', async () => {
    let attempts = 0;
    const root = new MemoryDirectoryHandle('SSD', { savedBytes(name, bytes) {
      return name.endsWith('.part') && ++attempts === 1 ? damage(bytes) : bytes;
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.mp4');
    await writer.append(new Blob(['begin']));
    await writer.append(new Blob(['-middle-end']));
    await writer.flush();
    assert.equal(attempts, 2);
    assert.equal(await (await writer.snapshot()).text(), 'begin-middle-end');
    assert.equal(await (await writer.finish()).text(), 'begin-middle-end');
    assert.deepEqual(root.list(), [writer.path]);
  });

  it('keeps the original input available if both checkpoint writes corrupt bytes', async () => {
    let attempts = 0;
    const root = new MemoryDirectoryHandle('SSD', { savedBytes(name, bytes) {
      if (!name.endsWith('000002.part')) return bytes;
      attempts++;
      return damage(bytes);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'camera.mp4');
    await writer.append(new Blob(['prefix']));
    await writer.flush();
    await writer.append(new Blob(['-tail']));
    await assert.rejects(writer.flush(), /did not match after a retry/);
    assert.equal(await (await writer.snapshot()).text(), 'prefix-tail');
    assert.equal(writer.committedBytes(), 6);
    assert.equal(attempts, 2);
    assert.equal(root.list().filter(name => name.endsWith('.part')).length, 1);
  });

  it('rebuilds a same-length corrupt progressive file from verified parts', async () => {
    let closes = 0;
    const root = new MemoryDirectoryHandle('SSD', { savedBytes(name, bytes) {
      if (name !== 'program.mp4' || ++closes !== 1) return bytes;
      // The observed take had a 126,976-byte zero-filled hole at this offset
      // inside a 4 MiB disk window, with the length and container intact.
      const offset = 1_953_792;
      const hole = new Uint8Array(126_976);
      return new Blob([bytes.slice(0, offset), hole, bytes.slice(offset + hole.length)]);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'program.mp4');
    const bytes = new Uint8Array(8 * 1024 * 1024).fill(73);
    await writer.append(new Blob([bytes]));
    await writer.append(new Blob(['correct tail']));
    const final = await writer.finish();
    assert.equal(closes, 2);
    assert.deepEqual(new Uint8Array(await final.slice(0, bytes.length).arrayBuffer()), bytes);
    assert.equal(await final.slice(bytes.length).text(), 'correct tail');
    assert.deepEqual(root.list(), [writer.path]);
  });

  it('never retries or removes an external replacement during verification', async () => {
    let participant: MemoryDirectoryHandle;
    const replacement = new MemoryFileHandle('track.wav', {}, []);
    replacement.data = new Blob(['external replacement']);
    const root = new MemoryDirectoryHandle('SSD', { savedBytes(name, bytes) {
      if (name !== replacement.name) return bytes;
      participant.files.set(name, replacement);
      return damage(bytes);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'track.wav');
    participant = await (take.directory as MemoryDirectoryHandle).getDirectoryHandle('Host');
    await writer.append(new Blob(['recorded sound']));
    await assert.rejects(writer.finish(), /destination changed/);
    assert.equal(await (await root.readFile(writer.path)).text(), 'external replacement');
    assert.equal(await (await writer.snapshot()).text(), 'recorded sound');
  });

  it('retains the verified parts when a final file repeatedly corrupts data', async () => {
    let attempts = 0;
    const root = new MemoryDirectoryHandle('SSD', { savedBytes(name, bytes) {
      if (name !== 'audio.wav') return bytes;
      attempts++;
      return damage(bytes);
    } });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const writer = await take.createTrackWriter('Host', 'audio.wav');
    await writer.append(new Blob(['original microphone']));
    await assert.rejects(writer.finish(), /did not match after a retry/);
    assert.equal(attempts, 2);
    assert.equal(await (await writer.snapshot()).text(), 'original microphone');
    assert.deepEqual(root.list(), [writer.path + '.parts/000001.part']);
  });
});

describe('folder track store', () => {
  function memoryFallback(): { factory: RecordingTrackStoreFactory; stores: RecordingTrackStore[] } {
    const stores: RecordingTrackStore[] = [];
    const factory: RecordingTrackStoreFactory = (input) => {
      const chunks: Blob[] = [];
      const store: RecordingTrackStore = {
        id: `browser-${stores.length}`,
        append: (data) => { chunks.push(data); },
        flush: async () => {},
        snapshot: async (mimeType = input.mimeType) => new Blob(chunks, { type: mimeType }),
        finish: async (mimeType = input.mimeType) => new Blob(chunks, { type: mimeType }),
        discard: async () => { chunks.length = 0; },
        location: () => 'browser',
      };
      stores.push(store);
      return store;
    };
    return { factory, stores };
  }
  const input = { roomName: 'Studio', label: 'Host audio', kind: 'audio' as const, mimeType: 'audio/webm' };

  it('writes the track into the participant folder and reports the finished path', async () => {
    const root = new MemoryDirectoryHandle('SSD');
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const finished: string[] = [];
    const factory = createFolderRecordingTrackStoreFactory({ take, participantName: 'Arnold', onTrackFinished: ({ path }) => finished.push(path) });
    const warnings: string[] = [];
    const store = factory(input, (message) => warnings.push(message));
    store.append(new Blob(['one-']));
    store.append(new Blob(['two']));
    assert.equal(await blobText(await store.snapshot()), 'one-two');
    const blob = await store.finish();
    assert.equal(await blobText(blob), 'one-two');
    assert.equal(store.location(), 'folder');
    assert.deepEqual(finished, ['Studio/2026-11-05 2130 take/Arnold/Host audio.webm']);
    assert.equal(store.folderPath?.(), finished[0]);
    assert.deepEqual(warnings, []);
  });

  it('returns a playable track from retained parts if the final file write fails', async () => {
    const root = new MemoryDirectoryHandle('SSD', { failWrite: name => name === 'Host audio.wav' });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const finished: string[] = [];
    const warnings: string[] = [];
    const factory = createFolderRecordingTrackStoreFactory({
      take, participantName: 'Host', onTrackFinished: ({ path }) => finished.push(path),
    });
    const store = factory({ ...input, mimeType: 'audio/wav' }, (message) => warnings.push(message));
    store.append(new Blob(['wav-']));
    await store.flush();
    store.append(new Blob(['pcm']));
    const file = await store.finish('audio/wav', { header: new Blob(['WAV-']) });
    assert.equal(await blobText(file), 'WAV-pcm');
    assert.equal(file.type, 'audio/wav');
    assert.deepEqual(finished, []);
    assert.equal(store.folderPath?.(), undefined);
    assert.match(warnings[0], /parts remain/);
    assert.equal(root.list().filter(path => path.endsWith('.part')).length, 2);
    assert.ok(!root.list().some(path => path.endsWith('/Host audio.wav')));
  });

  it('refuses a damaged recovery download while preserving the verified checkpoints', async (t) => {
    const root = new MemoryDirectoryHandle('SSD', { failWrite: name => name === 'Host audio.wav' });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const factory = createFolderRecordingTrackStoreFactory({ take, participantName: 'Host' });
    const store = factory({ ...input, mimeType: 'audio/wav' }, () => {});
    store.append(new Blob(['one-']));
    await store.flush();
    store.append(new Blob(['two!']));
    await store.flush();

    // Simulate a bad read of the composed recovery Blob after the final file
    // failed. Both individual committed Files still hold the original bytes.
    const slice = Blob.prototype.slice;
    t.mock.method(Blob.prototype, 'slice', function (this: Blob, start?: number, end?: number, type?: string) {
      if (this.type === 'audio/wav' && this.size === 8 && start === 0 && end === 4) return new Blob(['bad!']);
      return slice.call(this, start, end, type);
    });
    await assert.rejects(store.finish(), /Unable to verify the recovery data/);
    const checkpoints = root.list().filter(name => name.endsWith('.part'));
    assert.equal(checkpoints.length, 2);
    assert.equal(await (await root.readFile(checkpoints[0])).text(), 'one-');
    assert.equal(await (await root.readFile(checkpoints[1])).text(), 'two!');
  });

  it('continues in browser storage when the drive stops accepting writes, keeping every byte in order', async () => {
    let failing = false;
    const root = new MemoryDirectoryHandle('SSD', { failWrite: () => failing });
    const take = await openTakeFolder(root, { studioName: 'Studio', startedAt });
    const fallback = memoryFallback();
    const factory = createFolderRecordingTrackStoreFactory({
      take, participantName: 'Arnold', fallback: fallback.factory, writerOptions: { partBytes: 64 * 1024, partMs: 250, now: (() => { let t = 0; return () => (t += 300); })() },
    });
    const warnings: string[] = [];
    const store = factory(input, (message) => warnings.push(message));
    store.append(new Blob(['a1-']));
    await store.flush();
    failing = true;
    store.append(new Blob(['b2-']));
    store.append(new Blob(['c3']));
    const blob = await store.finish();
    assert.equal(await blobText(blob), 'a1-b2-c3');
    assert.equal(store.location(), 'browser');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /browser storage/);
    assert.equal(fallback.stores.length, 1);
  });
});
