import { YouTubeApiError, type YouTubePrivacyStatus, YOUTUBE_TITLE_MAX_LENGTH } from './youtubeLiveBroadcast.ts';

const API = 'https://www.googleapis.com';
const UPLOAD_PATH = '/upload/youtube/v3/videos';
const CHUNK_BYTES = 4 * 1024 * 1024;

export { getPublishingChannel, type PublishingChannel } from '@studio/shared/youtubeLive';
export interface ClipPost {
  title: string;
  description: string;
  privacy: YouTubePrivacyStatus;
}
export interface UploadedClip { url: string; visibility?: YouTubePrivacyStatus }
export class ClipUploadSessionExpired extends Error {
  constructor() { super('This upload session expired. Check your channel for the clip before starting a new upload.'); }
}
interface Access { token: string; signal?: AbortSignal; fetchImpl?: typeof fetch }

async function checkResponse(response: Response) {
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  const reason = body?.error?.errors?.[0]?.reason || '';
  const message = response.status === 401 ? 'Your YouTube sign-in expired. Reconnect to continue.'
    : body?.error?.message || 'YouTube could not complete this request. Try again.';
  throw new YouTubeApiError(response.status, reason, message);
}

function isPrivacy(value: unknown): value is YouTubePrivacyStatus {
  return value === 'private' || value === 'unlisted' || value === 'public';
}

export function getClipPostIssue(post: ClipPost): string | null {
  if (!post.title.trim() || Array.from(post.title.trim()).length > YOUTUBE_TITLE_MAX_LENGTH || /[<>]/.test(post.title)) {
    return 'Enter a title of up to 100 characters without angle brackets.';
  }
  if (new TextEncoder().encode(post.description).length > 5000 || /[<>]/.test(post.description)) {
    return 'Use up to 5,000 bytes for the description and remove any angle brackets.';
  }
  if (!isPrivacy(post.privacy)) return 'Choose a visibility for this clip.';
  return null;
}

function requireUploadUrl(value: string | null): string {
  if (value) {
    const url = new URL(value, API);
    if (url.origin === API && url.pathname === UPLOAD_PATH && url.searchParams.has('upload_id') && !url.username && !url.password) return url.href;
  }
  throw new Error('YouTube did not provide a valid upload session. Try again.');
}

function mediaType(blob: Blob): string {
  const type = blob.type.split(';')[0].trim().toLowerCase();
  if (!blob.size || !type.startsWith('video/')) throw new Error('Choose a finished video clip to publish.');
  return type;
}

export async function beginClipUpload(blob: Blob, post: ClipPost, { token, signal, fetchImpl = fetch }: Access): Promise<string> {
  const issue = getClipPostIssue(post);
  if (issue) throw new Error(issue);
  const response = await fetchImpl(API + UPLOAD_PATH + '?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Upload-Content-Length': String(blob.size),
      'X-Upload-Content-Type': mediaType(blob),
    },
    body: JSON.stringify({
      snippet: { title: post.title.trim(), description: post.description, categoryId: '22' },
      status: { privacyStatus: post.privacy },
    }),
    signal,
  });
  await checkResponse(response);
  return requireUploadUrl(response.headers.get('Location'));
}

async function completedClip(response: Response): Promise<UploadedClip> {
  if (response.status === 404 || response.status === 410) throw new ClipUploadSessionExpired();
  await checkResponse(response);
  const video = await response.json().catch(() => null);
  if (typeof video?.id !== 'string' || !/^[\w-]+$/.test(video.id)) {
    throw new Error('YouTube has not returned the video link. Retry to check this upload.');
  }
  return {
    url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id),
    visibility: isPrivacy(video.status?.privacyStatus) ? video.status.privacyStatus : undefined,
  };
}

function acknowledgedBytes(response: Response): number {
  const range = response.headers.get('Range');
  if (!range) return 0;
  const acknowledged = /^bytes=0-(\d+)$/i.exec(range);
  if (!acknowledged) throw new Error('YouTube returned an unreadable upload position. Retry to reconnect.');
  const next = Number(acknowledged[1]) + 1;
  if (!Number.isSafeInteger(next)) throw new Error('YouTube returned an invalid upload position.');
  return next;
}

/** A retry probes the same session first, including when the final acknowledgment was lost. */
export async function transferClip(
  session: string, blob: Blob, { token, signal, fetchImpl = fetch }: Access,
  resume: boolean, onProgress: (percent: number) => void,
): Promise<UploadedClip> {
  const url = requireUploadUrl(session);
  const type = mediaType(blob);
  const put = (range: string, body?: Blob) => fetchImpl(url, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': type, 'Content-Range': range },
    body, signal,
  });
  const checkStatus = () => put('bytes */' + blob.size);
  let offset = 0;
  if (resume) {
    const probe = await checkStatus();
    if (probe.status !== 308) return completedClip(probe);
    offset = acknowledgedBytes(probe);
    if (offset > blob.size) throw new Error('YouTube returned an invalid upload position.');
  }
  onProgress(Math.floor(offset / blob.size * 100));
  while (offset < blob.size) {
    const end = Math.min(offset + CHUNK_BYTES, blob.size);
    const response = await put('bytes ' + offset + '-' + (end - 1) + '/' + blob.size, blob.slice(offset, end, type));
    if (response.status !== 308) return completedClip(response);
    const next = acknowledgedBytes(response);
    if (next <= offset || next > end) throw new Error('YouTube could not confirm the last part. Retry to resume.');
    offset = next;
    onProgress(Math.floor(offset / blob.size * 100));
  }
  const final = await checkStatus();
  if (final.status === 308) throw new Error('YouTube is finalizing the clip. Retry to check for its link.');
  return completedClip(final);
}
