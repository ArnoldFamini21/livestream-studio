import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { EDIT_REVIEW_MAX_BYTES, EDIT_REVIEW_MAX_COMMENT_LENGTH, type EditReviewComment } from '@studio/shared';
import { getLiveStreamTokenSecret, verifyLiveStreamToken } from './auth.js';
import { createObjectStoragePresignedGetUrl, deleteObjectStorageKey, getRecordingObjectStorageConfig, uploadFileToObjectStorage } from './objectStorage.js';
import { createPrivateStorageResolver, type RecordingRecoveryStorage } from './recordingRecoveryStorage.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface ReviewRecord {
  version: string;
  title: string;
  durationMs: number;
  type: string;
  revoked: boolean;
  comments: EditReviewComment[];
}
class ReviewError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function boundedText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(text) ? text : '';
}
export function parseReviewComment(value: unknown, durationMs: number): EditReviewComment {
  const item = value as Partial<EditReviewComment> | null;
  const name = boundedText(item?.name, 50);
  const text = boundedText(item?.text, EDIT_REVIEW_MAX_COMMENT_LENGTH);
  if (!name || !text || !item || typeof item.id !== 'string' || !UUID.test(item.id) ||
      !Number.isSafeInteger(item.atMs) || item.atMs! < 0 || item.atMs! > durationMs) {
    throw new ReviewError(400, 'Enter a name, comment, and a time within the edit.');
  }
  return { id: item.id, name, text, atMs: item.atMs! };
}
const sign = (secret: string, parts: string[]) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
const notFound = () => new ReviewError(404, 'This review link is no longer available.');
function viewerAccess(secret: string, id: string, version: string) { return sign(secret, ['edit-review-access', id, version]); }
function validAccess(value: string, expected: string) {
  return /^[A-Za-z0-9_-]{43}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
export async function appendReviewComment(store: Pick<RecordingRecoveryStorage, 'readJson' | 'writeJson'>,
  key: string, authorize: (record: ReviewRecord) => boolean, input: unknown) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await store.readJson<ReviewRecord>(key);
    if (!row || row.value.revoked || !authorize(row.value)) throw notFound();
    const note = parseReviewComment(input, row.value.durationMs);
    const existing = row.value.comments.find(comment => comment.id === note.id);
    if (existing) return existing;
    if (row.value.comments.length >= 80) throw new ReviewError(409, 'This edit has reached its feedback limit.');
    if (await store.writeJson(key, { ...row.value, comments: [...row.value.comments, note] }, row.version)) return note;
  }
  throw new ReviewError(409, 'Another reviewer just added feedback. Please retry.');
}
interface Options {
  applyCors(req: IncomingMessage, res: ServerResponse): boolean;
  writeJson(res: ServerResponse, status: number, body: unknown): void;
  readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer>;
  env?: NodeJS.ProcessEnv;
}

export function createEditReviewHandler({ applyCors, writeJson, readBody, env = process.env }: Options) {
  const config = getRecordingObjectStorageConfig(env);
  const privateBucket = env.RECORDING_RECOVERY_ENABLED === 'true' || env.PREMIERE_STORAGE_PRIVATE === 'true';
  const resolveStore = createPrivateStorageResolver(env, privateBucket, 'edit-reviews');
  let uploading: string | undefined;
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith('/edit-reviews/')) return false;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!applyCors(req, res)) { writeJson(res, 403, { error: 'Origin not allowed.' }); return true; }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return true; }
    try {
      const secret = getLiveStreamTokenSecret(env);
      if (!secret) throw new ReviewError(503, 'Private review storage is unavailable.');
      const host = /^\/edit-reviews\/manage\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
      const viewer = /^\/edit-reviews\/([A-Za-z0-9_-]{43})(\/comments)?$/.exec(url.pathname);
      if (!host && !viewer) throw notFound();
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
      let id: string;
      if (host) {
        let claims;
        try { claims = verifyLiveStreamToken(token, secret); } catch { throw new ReviewError(401, 'Host access is required.'); }
        id = sign(secret, ['edit-review', claims.roomId, host[1]]);
      } else {
        if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw notFound();
        id = viewer![1];
      }
      const store = await resolveStore();
      if (!config || !store) throw new ReviewError(503, 'Private review storage is unavailable.');
      const key = store.key(id, 'review.json');
      const mediaKey = (version: string) => store.key(id, version + '.mp4');
      const authorized = (record: ReviewRecord) => validAccess(token, viewerAccess(secret, id, record.version));
      const present = (record: ReviewRecord) => ({
        title: record.title, durationMs: record.durationMs, version: record.version, comments: record.comments,
        playbackUrl: createObjectStoragePresignedGetUrl(config, { key: mediaKey(record.version), contentType: record.type, expiresInSeconds: 3600 }),
        ...(host ? { id, access: viewerAccess(secret, id, record.version) } : {}),
      });
      if (viewer?.[2] && req.method === 'POST') {
        if (!req.headers['content-type']?.startsWith('application/json')) throw new ReviewError(415, 'Send a JSON comment.');
        let input: unknown;
        try { input = JSON.parse((await readBody(req, 4096)).toString('utf8')); }
        catch { throw new ReviewError(400, 'Invalid review comment.'); }
        writeJson(res, 200, await appendReviewComment(store, key, authorized, input));
        return true;
      }
      const stored = await store.readJson<ReviewRecord>(key);
      const active = stored && !stored.value.revoked ? stored.value : null;
      if (req.method === 'GET' && !viewer?.[2]) {
        if (!host && (!active || !authorized(active))) throw notFound();
        // Revocation closes the link first. Finish an interrupted file deletion before reporting it gone.
        if (host && !active && uploading === id) throw new ReviewError(409, 'This review is still uploading. Refresh shortly.');
        if (host && stored?.value.revoked) await deleteObjectStorageKey(config, mediaKey(stored.value.version));
        writeJson(res, 200, active ? present(active) : null);
        return true;
      }
      if (host && req.method === 'DELETE') {
        if (!stored || stored.value.version !== url.searchParams.get('version')) throw new ReviewError(409, 'Refresh this review before removing it.');
        if (active && !await store.writeJson(key, { ...active, revoked: true, title: '', durationMs: 0, comments: [] }, stored.version)) {
          throw new ReviewError(409, 'The review changed. Refresh and retry.');
        }
        await deleteObjectStorageKey(config, mediaKey(stored.value.version));
        res.writeHead(204).end();
        return true;
      }
      if (!host || req.method !== 'POST') throw new ReviewError(405, 'Method not allowed.');
      if (active) throw new ReviewError(409, 'A link already exists. Refresh to open it.');
      if (uploading) throw new ReviewError(429, 'Another edit is uploading. Please retry shortly.');
      const bytes = Number(req.headers['content-length']);
      const type = req.headers['content-type'];
      let title = '';
      try { title = boundedText(decodeURIComponent(String(req.headers['x-file-name'] || '')), 120); } catch { /* Invalid encoded title. */ }
      const durationMs = Number(url.searchParams.get('durationMs'));
      if (!Number.isSafeInteger(bytes) || bytes < 12 || bytes > EDIT_REVIEW_MAX_BYTES || req.headers['content-encoding']) {
        throw new ReviewError(413, 'Choose a finished edit of up to 512 MB.');
      }
      if (type !== 'video/mp4' && type !== 'audio/mp4') throw new ReviewError(415, 'Choose a finished MP4 or M4A edit.');
      if (!title || !Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 86_400_000) {
        throw new ReviewError(400, 'The edit needs a title and a valid duration.');
      }
      uploading = id;
      let directory: string | undefined;
      try {
        if (stored?.value.revoked) await deleteObjectStorageKey(config, mediaKey(stored.value.version));
        const disk = await statfs(tmpdir());
        if (disk.bavail * disk.bsize < bytes + 1024 ** 3) throw new ReviewError(503, 'The review service needs more temporary space.');
        directory = await mkdtemp(join(tmpdir(), 'studio-review-'));
        const filePath = join(directory, 'edit.mp4');
        await pipeline(req, createWriteStream(filePath), { signal: AbortSignal.timeout(15 * 60_000) });
        if ((await stat(filePath)).size !== bytes) throw new ReviewError(400, 'The upload was interrupted.');
        const file = await open(filePath, 'r');
        try {
          const header = Buffer.alloc(12);
          await file.read(header, 0, header.length, 0);
          if (header.toString('ascii', 4, 8) !== 'ftyp') throw new ReviewError(415, 'Choose a finished MP4 or M4A edit.');
        } finally { await file.close(); }
        const version = randomUUID();
        const record: ReviewRecord = { title, durationMs, type, version, revoked: false, comments: [] };
        await uploadFileToObjectStorage(config, { key: mediaKey(version), filePath, contentType: type });
        let created: boolean;
        try { created = await store.writeJson(key, record, stored?.version || null); }
        catch (error) {
          const observed = await store.readJson<ReviewRecord>(key);
          if (observed?.value.version !== version) { await deleteObjectStorageKey(config, mediaKey(version)); throw error; }
          created = true;
        }
        if (!created) {
          await deleteObjectStorageKey(config, mediaKey(version));
          throw new ReviewError(409, 'A review was just created. Refresh to open it.');
        }
        writeJson(res, 201, present(record));
      } finally {
        uploading = undefined;
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      if (!res.destroyed) writeJson(res, error instanceof ReviewError ? error.status : 502,
        { error: error instanceof ReviewError ? error.message : 'Review storage could not be reached. Please retry.' });
    }
    return true;
  };
}
