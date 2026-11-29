import { copyTakeParts, hashesForPieces, matchesRecordingHashes, type RecordingHashes } from './recordingTakeIntegrity.ts';
import { safeName, type RecordingFolderDirectoryHandle, type RecordingFolderFileHandle } from './recordingFolderSave.ts';

/**
 * Direct-to-folder recording: every track is written progressively into the
 * host's chosen folder (an external SSD) while it records, organised as
 *
 *   <folder>/<Studio name>/<YYYY-MM-DD HHmm take>/<participant>/<track>.webm
 *
 * Crash safety: browsers stage FileSystemWritableFileStream data in a hidden
 * swap file until close(), so one long-lived writable would lose the whole
 * take on a crash. Instead, footage is committed in small part files
 * (`<track>.webm.parts/000001.part`) that are closed every few seconds.
 * Large videos also build their final file progressively while those parts
 * remain on disk. Other tracks stitch the parts on stop. A crash leaves at most
 * the last few seconds uncommitted; the parts can be joined by any tool
 * (`cat 0*.part > track.webm`).
 */

export interface TakeFileWritable {
  write(data: Blob | Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface TakeFileHandle extends RecordingFolderFileHandle {
  createWritable(options?: { keepExistingData?: boolean; mode?: 'exclusive' }): Promise<TakeFileWritable>;
  isSameEntry?(other: TakeFileHandle): Promise<boolean>;
}

export interface TakeDirectoryHandle extends RecordingFolderDirectoryHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<TakeDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<TakeFileHandle>;
  removeEntry?(name: string, options?: { recursive?: boolean }): Promise<void>;
}

export const TAKE_MANIFEST_FILE_NAME = 'take-manifest.json';
export const DEFAULT_PART_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PART_MS = 5_000;
const PROGRESSIVE_VIDEO_BYTES = 8 * 1024 * 1024;

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

/** "2026-11-05 2130 take" in the host's local time. */
export function formatTakeFolderName(date: Date, suffix = 'take'): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())} ${suffix}`;
}

/** Folder or file name segment that keeps non-ASCII names (José, Niño, 王) intact. */
export function recordingPathSegment(value: unknown, fallback: string, maxLength = 80): string {
  return safeName(typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ') : value, fallback, maxLength);
}

function isNamedError(error: unknown, name: string): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name: string }).name === name);
}

async function entryExists(directory: TakeDirectoryHandle, name: string): Promise<boolean> {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (isNamedError(error, 'TypeMismatchError')) return true;
    if (!isNamedError(error, 'NotFoundError')) throw error;
  }
  return false;
}

async function directoryIsEmpty(directory: TakeDirectoryHandle): Promise<boolean> {
  for await (const _name of directory.keys()) return false;
  return true;
}

/** Creates `<base>`, or `<base> 2`, `<base> 3`… so an earlier take is never mixed in. */
async function createFreshDirectory(parent: TakeDirectoryHandle, baseName: string) {
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const name = attempt === 1 ? baseName : `${baseName} ${attempt}`;
    let existing: TakeDirectoryHandle | undefined;
    try {
      existing = await parent.getDirectoryHandle(name);
    } catch (error) {
      if (isNamedError(error, 'TypeMismatchError')) continue;
      if (!isNamedError(error, 'NotFoundError')) throw error;
    }
    if (existing && !(await directoryIsEmpty(existing))) continue;
    const directory = existing || await parent.getDirectoryHandle(name, { create: true });
    return { name, directory };
  }
  throw new Error(`Could not create a new folder for “${baseName}”.`);
}

async function uniqueFileName(directory: TakeDirectoryHandle, fileName: string, reserved: Set<string>): Promise<string> {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const extension = dot > 0 ? fileName.slice(dot) : '';
  for (let suffix = 1; suffix < 1000; suffix += 1) {
    const candidate = suffix === 1 ? fileName : `${stem} ${suffix}${extension}`;
    const key = candidate.toLowerCase();
    if (reserved.has(key)) continue;
    if (await entryExists(directory, candidate) || await entryExists(directory, `${candidate}.parts`)) continue;
    if (reserved.has(key)) continue;
    reserved.add(key);
    return candidate;
  }
  throw new Error(`Could not find a free file name for “${fileName}”.`);
}

async function writeWholeFile(directory: TakeDirectoryHandle, name: string, data: Blob): Promise<Blob> {
  const handle = await directory.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  try {
    await copyTakeParts([data], writable);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(error); } catch { /* Keep the original failure. */ }
    throw error;
  }
  const file = await handle.getFile();
  if (file.size !== data.size) throw new Error(`“${name}” was not written completely (${file.size} of ${data.size} bytes).`);
  return file;
}

/** Check both file identity and its version before retrying or removing a
 * failed write. A replacement in the user's folder must survive the retry. */
async function ownsFile(directory: TakeDirectoryHandle, name: string, handle: TakeFileHandle, size: number, modified: number | undefined) {
  if (!handle.isSameEntry) return false;
  const current = await directory.getFileHandle(name);
  if (!await handle.isSameEntry(current)) return false;
  const file = await current.getFile();
  return file.size === size && (file as File).lastModified === modified;
}

/** Inputs remain available until close and read-back both succeed. One
 * verified rewrite repairs a transient same-size write failure. */
async function writeVerifiedTrackFile(directory: TakeDirectoryHandle, name: string, pieces: Blob[], known?: RecordingHashes) {
  const handle = await directory.getFileHandle(name, { create: true });
  const empty = await handle.getFile();
  if (empty.size) throw new Error('A file with this name already exists.');
  let written = empty;
  let expected = known;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt && !await ownsFile(directory, name, handle, written.size, (written as File).lastModified)) {
        throw new Error('The recording destination changed during verification.');
      }
      const writable = await handle.createWritable({ keepExistingData: false, mode: 'exclusive' });
      const hashes: RecordingHashes = [];
      try {
        await copyTakeParts(pieces, writable, expected ? undefined : hashes);
        await writable.close();
      } catch (error) {
        try { await writable.abort?.(error); } catch { /* Already closed. */ }
        throw error;
      }
      expected ??= hashes;
      written = await handle.getFile();
      if (await matchesRecordingHashes(written, expected)) {
        if (handle.isSameEntry && !await ownsFile(directory, name, handle, written.size, (written as File).lastModified)) {
          throw new Error('The recording destination changed during verification.');
        }
        return { file: written, hashes: expected };
      }
    }
    throw new FolderRecordingIntegrityError('The saved recording bytes did not match after a retry.', expected!);
  } catch (error) {
    try {
      if (await ownsFile(directory, name, handle, written.size, (written as File).lastModified)) await directory.removeEntry?.(name);
    } catch { /* Leave the file alone when ownership cannot be established. */ }
    if (known && isNamedError(error, 'NotReadableError')) {
      throw new FolderRecordingIntegrityError('The saved recording could not be read for verification.', known);
    }
    throw error;
  }
}

/** Keep the final browser swap file caught up with durable parts during a long take.
 * The public filename remains empty until close. Parts stay authoritative after a crash. */
function createProgressiveVideoFile(directory: TakeDirectoryHandle, fileName: string, parts: Blob[], verified: WeakMap<Blob, RecordingHashes>) {
  let handle: TakeFileHandle | undefined;
  let writable: TakeFileWritable | undefined;
  let originalModified: number | undefined;
  let copied = 0;
  let disabled = !/\.(?:mp4|webm)$/i.test(fileName);
  let settling = false;
  let work: Promise<void> | undefined;

  const stillOwnsTarget = async (size: number, modified: number | undefined) =>
    handle ? ownsFile(directory, fileName, handle, size, modified) : false;
  const release = async () => {
    try { await writable?.abort?.(); } catch { /* Closing may already have failed. */ }
    try {
      if (await stillOwnsTarget(0, originalModified)) await directory.removeEntry?.(fileName);
    } catch { /* Never delete another file when ownership cannot be verified. */ }
    writable = undefined;
    handle = undefined;
  };
  const catchUp = async () => {
    while (writable && copied < parts.length && !disabled) {
      await copyTakeParts([parts[copied]], writable);
      copied++;
    }
  };
  const advance = (bytes: number) => {
    if (settling || disabled || work || bytes < PROGRESSIVE_VIDEO_BYTES) return;
    work = (async () => {
      if (!handle) {
        const checkpoints = await directory.getDirectoryHandle(fileName + '.parts');
        if (!(await checkpoints.getFileHandle('000001.part')).isSameEntry) {
          disabled = true;
          return;
        }
        if (await entryExists(directory, fileName)) throw new Error('Destination already exists.');
        const fresh = await directory.getFileHandle(fileName, { create: true });
        const empty = await fresh.getFile();
        if (empty.size) throw new Error('Destination already contains data.');
        handle = fresh;
        originalModified = (empty as File).lastModified;
        writable = await fresh.createWritable({ keepExistingData: false, mode: 'exclusive' });
      }
      await catchUp();
    })().catch(async () => { disabled = true; await release(); }).finally(() => {
      work = undefined;
      if (copied < parts.length) advance(bytes);
    });
  };
  return {
    advance,
    async discard() {
      settling = true;
      disabled = true;
      await work;
      await release();
    },
    async finish(expected: number, header?: Blob, originalHashes?: RecordingHashes): Promise<Blob | null> {
      settling = true;
      await work;
      if (!writable || !handle) return null;
      try {
        // Header rewriting is used by WAV; the regular copy path handles it.
        if (header) { await release(); return null; }
        await catchUp();
        if (!await stillOwnsTarget(0, originalModified)) { await release(); return null; }
        await writable.close();
        const file = await handle.getFile();
        if (file.size !== expected || !await matchesRecordingHashes(file, originalHashes ?? await hashesForPieces(parts, verified))) {
          if (await stillOwnsTarget(file.size, (file as File).lastModified)) await directory.removeEntry?.(fileName);
          throw new Error('The staged video did not match its verified checkpoints.');
        }
        if (!await stillOwnsTarget(file.size, (file as File).lastModified)) throw new Error('Destination changed during verification.');
        writable = undefined;
        handle = undefined;
        return file;
      } catch {
        await release();
        return null;
      }
    },
  };
}

export interface FolderTrackWriterOptions {
  partBytes?: number;
  partMs?: number;
  now?: () => number;
}

export class FolderRecordingIntegrityError extends Error {
  constructor(message: string, readonly originalHashes: RecordingHashes) {
    super(message);
    this.name = 'FolderRecordingIntegrityError';
  }
}

export interface FolderTrackFinishOptions {
  /** A replacement guest transfer must reproduce the original input byte for byte. */
  originalHashes?: RecordingHashes;
  mimeType?: string;
  /** Replaces the first `header.size` bytes (e.g. a WAV header with real sizes). */
  header?: Blob;
}

export class FolderTrackWriteError extends Error {
  constructor(message: string, readonly unwritten: Blob[], cause?: unknown) {
    super(message, { cause });
    this.name = 'FolderTrackWriteError';
  }
}

export interface FolderTrackWriter {
  readonly fileName: string;
  /** Path relative to the chosen recording folder. */
  readonly path: string;
  /** Bytes accepted so far (committed parts plus the buffered tail). */
  acceptedBytes(): number;
  committedBytes(): number;
  /** Queue bytes; commits a part once enough is buffered. Rejects after a failure. */
  append(data: Blob): Promise<void>;
  /** Commit everything buffered now. */
  flush(): Promise<void>;
  snapshot(mimeType?: string, verify?: boolean): Promise<Blob>;
  /** Stitch the parts into the final file, verify its size and remove the parts. */
  finish(options?: FolderTrackFinishOptions): Promise<Blob>;
  /** Remove the parts and any partial final file. */
  abort(): Promise<void>;
  readonly failed: boolean;
}

export function createFolderTrackWriter(
  directory: TakeDirectoryHandle,
  fileName: string,
  path: string,
  options: FolderTrackWriterOptions = {},
  savedParts: Blob[] = [],
): FolderTrackWriter {
  const partBytes = Math.max(64 * 1024, options.partBytes ?? DEFAULT_PART_BYTES);
  const partMs = Math.max(250, options.partMs ?? DEFAULT_PART_MS);
  const now = options.now ?? (() => Date.now());
  const partsName = `${fileName}.parts`;
  let partsDirectory: Promise<TakeDirectoryHandle> | undefined;
  const committed = [...savedParts];
  const verified = new WeakMap<Blob, RecordingHashes>();
  const progressive = createProgressiveVideoFile(directory, fileName, committed, verified);
  let committedSize = committed.reduce((total, part) => total + part.size, 0);
  let pending: Blob[] = [];
  let pendingSize = 0;
  let firstPendingAt = 0;
  let queue: Promise<void> = Promise.resolve();
  let failure: FolderTrackWriteError | undefined;
  let finished: Promise<Blob> | undefined;
  let aborted = false;

  const getPartsDirectory = () => partsDirectory ??= directory.getDirectoryHandle(partsName, { create: true });

  const commit = () => {
    if (!pendingSize) return queue;
    const batch = pending;
    const batchSize = pendingSize;
    pending = [];
    pendingSize = 0;
    firstPendingAt = 0;
    queue = queue.then(async () => {
      if (failure) { failure.unwritten.push(...batch); return; }
      try {
        const parts = await getPartsDirectory();
        const { file, hashes } = await writeVerifiedTrackFile(parts, `${String(committed.length + 1).padStart(6, '0')}.part`, batch);
        verified.set(file, hashes);
        if (file.size !== batchSize) throw new Error('Recording part size mismatch');
        committed.push(file);
        committedSize += file.size;
        if (!finished && !aborted) progressive.advance(committedSize);
      } catch (error) {
        failure = new FolderTrackWriteError(
          `Could not write “${path}”: ${error instanceof Error ? error.message : 'the folder is not writable'}`,
          [...batch],
          error,
        );
        await progressive.discard();
      }
    });
    return queue;
  };

  const assertWritable = () => {
    if (failure) throw failure;
    if (aborted) throw new Error('This recording file was discarded.');
    if (finished) throw new Error('This recording file is already finished.');
  };

  return {
    fileName,
    path,
    get failed() { return Boolean(failure); },
    acceptedBytes: () => committedSize + pendingSize + (failure ? failure.unwritten.reduce((sum, blob) => sum + blob.size, 0) : 0),
    committedBytes: () => committedSize,
    async append(data) {
      assertWritable();
      if (!data.size) return;
      if (!pendingSize) firstPendingAt = now();
      pending.push(data);
      pendingSize += data.size;
      if (pendingSize >= partBytes || now() - firstPendingAt >= partMs) await commit();
      if (failure) throw failure;
    },
    async flush() {
      await commit();
      if (failure) throw failure;
    },
    async snapshot(mimeType = '', verify = false) {
      await queue;
      const pieces = [...committed, ...(failure ? failure.unwritten : []), ...pending];
      const result = new Blob(pieces, { type: mimeType });
      if (verify && !await matchesRecordingHashes(result, await hashesForPieces(pieces, verified))) {
        throw new Error(`Unable to verify the recovery data for “${path}”. Its checkpoints remain in “${partsName}”.`);
      }
      return result;
    },
    finish(finishOptions = {}) {
      return finished ??= (async () => {
        await commit();
        if (failure) throw failure;
        const header = finishOptions.header;
        const expected = committedSize;
        const staged = await progressive.finish(expected, header, finishOptions.originalHashes);
        if (staged) {
          try { await directory.removeEntry?.(partsName, { recursive: true }); } catch { /* The verified final file is ready. */ }
          return mimeTypeBlob(staged, finishOptions.mimeType);
        }
        const pieces: Blob[] = [];
        let skip = header ? Math.min(header.size, expected) : 0;
        if (header && skip) pieces.push(header.slice(0, skip));
        for (const part of committed) {
          if (skip >= part.size) { skip -= part.size; continue; }
          pieces.push(skip ? part.slice(skip) : part);
          skip = 0;
        }
        let file: Blob;
        try {
          if (await entryExists(directory, fileName)) throw new Error('A file with this name already exists.');
          const hashes = finishOptions.originalHashes ?? await hashesForPieces(pieces, verified);
          ({ file } = await writeVerifiedTrackFile(directory, fileName, pieces, hashes));
        } catch (error) {
          const message = `Could not finish “${path}”. Its parts remain in “${partsName}”. ${error instanceof Error ? error.message : ''}`.trim();
          if (error instanceof FolderRecordingIntegrityError) throw new FolderRecordingIntegrityError(message, error.originalHashes);
          throw new Error(message, { cause: error });
        }
        if (committed.length) {
          try { await directory.removeEntry?.(partsName, { recursive: true }); } catch { /* Parts are a harmless leftover. */ }
        }
        return mimeTypeBlob(file, finishOptions.mimeType);
      })();
    },
    async abort() {
      aborted = true;
      pending = [];
      pendingSize = 0;
      await queue.catch(() => {});
      await progressive.discard();
      try { await directory.removeEntry?.(partsName, { recursive: true }); } catch { /* Already gone. */ }
    },
  };
}

function mimeTypeBlob(file: Blob, mimeType: string | undefined): Blob {
  // A File read back from disk carries a type inferred from its extension;
  // keep it (a disk-backed File is cheaper than a copy) unless it is empty.
  if (!mimeType || file.type === mimeType || file.type) return file;
  return file.slice(0, file.size, mimeType);
}

export interface TakeFolder {
  /** "<Studio>/<YYYY-MM-DD HHmm take>" relative to the recording folder. */
  readonly path: string;
  readonly studioName: string;
  readonly takeName: string;
  readonly directory: TakeDirectoryHandle;
  createTrackWriter(participantName: string, fileName: string, options?: FolderTrackWriterOptions): Promise<FolderTrackWriter>;
  reopenTrackWriter(path: string, available: number): Promise<FolderTrackWriter | null>;
  /**
   * The folder name for one participant (by a stable key such as the
   * participant id), unique within the take: two guests both called "Maria"
   * get "Maria" and "Maria (2)", and a guest named like the host does not
   * write into the host's folder.
   */
  participantFolder(ownerKey: string, participantName: string): string;
  reserveExistingParticipants(): Promise<void>;
  writeJson(name: string, value: unknown): Promise<void>;
}

export async function openTakeFolder(
  root: TakeDirectoryHandle,
  input: { studioName: string; startedAt: Date; suffix?: string },
): Promise<TakeFolder> {
  const studioName = recordingPathSegment(input.studioName, 'Studio', 64);
  const studio = await root.getDirectoryHandle(studioName, { create: true });
  const take = await createFreshDirectory(studio, formatTakeFolderName(input.startedAt, input.suffix));
  return createTakeFolder(studioName, take.name, take.directory);
}

export async function reopenTakeFolder(
  root: TakeDirectoryHandle,
  studioName: string,
  takeName: string,
): Promise<TakeFolder> {
  const studio = await root.getDirectoryHandle(studioName);
  const take = await studio.getDirectoryHandle(takeName);
  return createTakeFolder(studioName, takeName, take);
}

export function takeTrackSegments(folder: string, path: string): [string, string] | null {
  if (!path.startsWith(folder + '/')) return null;
  const parts = path.slice(folder.length + 1).split('/');
  if (parts.length !== 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) return null;
  return [parts[0], parts[1]];
}

async function readCommittedTakeParts(directory: TakeDirectoryHandle, fileName: string): Promise<Blob[] | null> {
  let parts: TakeDirectoryHandle;
  try { parts = await directory.getDirectoryHandle(fileName + '.parts'); }
  catch (error) {
    if (isNamedError(error, 'NotFoundError')) return [];
    throw error;
  }
  const indexed: string[] = [];
  for await (const name of parts.keys()) {
    if (/^\d{6}\.part$/.test(name)) indexed.push(name);
    if (indexed.length > 50_000) return null;
  }
  indexed.sort();
  const files: Blob[] = [];
  for (const [index, name] of indexed.entries()) {
    if (name !== String(index + 1).padStart(6, '0') + '.part') return null;
    const chunk = await (await parts.getFileHandle(name)).getFile();
    // A browser may have created a zero-length tail before crashing.
    if (!chunk.size && index === indexed.length - 1) break;
    if (!chunk.size) return null;
    files.push(chunk);
  }
  return files;
}

function createTakeFolder(studioName: string, takeName: string, directory: TakeDirectoryHandle): TakeFolder {
  const takePath = `${studioName}/${takeName}`;
  const participantDirectories = new Map<string, Promise<{ name: string; directory: TakeDirectoryHandle }>>();
  const reservedNames = new Map<string, Set<string>>();
  let jsonQueue: Promise<void> = Promise.resolve();

  const participantDirectory = (participantName: string) => {
    const name = recordingPathSegment(participantName, 'Participant', 64);
    const key = name.toLowerCase();
    let entry = participantDirectories.get(key);
    if (!entry) {
      entry = directory.getDirectoryHandle(name, { create: true }).then((directory) => ({ name, directory }));
      participantDirectories.set(key, entry);
      entry.catch(() => participantDirectories.delete(key));
    }
    return entry;
  };

  const folderOwners = new Map<string, string>();
  const ownedFolders = new Set<string>();
  const participantFolder = (ownerKey: string, participantName: string) => {
    const assigned = folderOwners.get(ownerKey);
    if (assigned) return assigned;
    const base = recordingPathSegment(participantName, 'Participant', 56);
    let candidate = base;
    for (let index = 2; ownedFolders.has(candidate.toLowerCase()) || participantDirectories.has(candidate.toLowerCase()); index += 1) {
      candidate = `${base} (${index})`;
    }
    folderOwners.set(ownerKey, candidate);
    ownedFolders.add(candidate.toLowerCase());
    return candidate;
  };

  return {
    path: takePath,
    studioName,
    takeName,
    directory,
    participantFolder,
    async reserveExistingParticipants() {
      for await (const name of directory.keys()) ownedFolders.add(name.toLowerCase());
    },
    async createTrackWriter(participantName, fileName, options) {
      const { name, directory } = await participantDirectory(participantName);
      const reserved = reservedNames.get(name.toLowerCase()) || new Set<string>();
      reservedNames.set(name.toLowerCase(), reserved);
      const unique = await uniqueFileName(directory, recordingPathSegment(fileName, 'track.webm', 120), reserved);
      return createFolderTrackWriter(directory, unique, `${takePath}/${name}/${unique}`, options);
    },
    async reopenTrackWriter(path, available) {
      const segments = takeTrackSegments(takePath, path);
      if (!segments) return null;
      const [name, file] = segments;
      let participant: TakeDirectoryHandle;
      try { participant = await directory.getDirectoryHandle(name); }
      catch (error) {
        if (isNamedError(error, 'NotFoundError')) return null;
        throw error;
      }
      const parts = await readCommittedTakeParts(participant, file);
      if (!parts || parts.reduce((sum, part) => sum + part.size, 0) > available) return null;
      try {
        const existing = await (await participant.getFileHandle(file)).getFile();
        // An empty target is recoverable only alongside the take's verified parts.
        if (existing.size || !parts.length || !participant.removeEntry) return null;
        await participant.removeEntry(file);
      } catch (error) {
        // A different tab may still own an exclusive unfinished writer.
        if (isNamedError(error, 'TypeMismatchError') || isNamedError(error, 'NoModificationAllowedError')) return null;
        if (!isNamedError(error, 'NotFoundError')) throw error;
      }
      const reserved = reservedNames.get(name.toLowerCase()) || new Set<string>();
      reserved.add(file.toLowerCase());
      reservedNames.set(name.toLowerCase(), reserved);
      return createFolderTrackWriter(participant, file, path, {}, parts);
    },
    writeJson(name, value) {
      // Serialise writes: the manifest is rewritten as tracks arrive.
      const run = jsonQueue.then(() => writeWholeFile(directory, name, new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' })).then(() => {}));
      jsonQueue = run.catch(() => {});
      return run;
    },
  };
}
