import { EDIT_REVIEW_MAX_BYTES, type EditReview, type EditReviewComment, type ManagedEditReview } from '@studio/shared';
import { resolveMediaHttpUrl } from './apiClient.ts';

export interface FinishedEdit {
  name: string;
  type: 'audio/mp4' | 'video/mp4';
  durationSeconds: number;
  getBlob(): Promise<Blob>;
}
export async function openFinishedEdit(file: File): Promise<FinishedEdit> {
  if (file.size > EDIT_REVIEW_MAX_BYTES) throw new Error('Choose a finished edit of up to 512 MB.');
  if (!/\.(mp4|m4a)$/i.test(file.name)) throw new Error('Choose an MP4 or M4A export.');
  const type = /\.m4a$/i.test(file.name) ? 'audio/mp4' : 'video/mp4';
  const media = document.createElement('video');
  const source = URL.createObjectURL(file);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const durationSeconds = await new Promise<number>((resolve, reject) => {
      const failed = () => reject(new Error('The duration of this export could not be read.'));
      media.preload = 'metadata';
      media.onloadedmetadata = () => Number.isFinite(media.duration) && media.duration > 0 ? resolve(media.duration) : failed();
      media.onerror = failed;
      timeout = setTimeout(failed, 15_000);
      media.src = source;
    });
    return { name: file.name, type, durationSeconds, getBlob: async () => file };
  } finally {
    clearTimeout(timeout);
    media.onloadedmetadata = null; media.onerror = null;
    media.removeAttribute('src'); media.load();
    URL.revokeObjectURL(source);
  }
}
async function reviewRequest<T>(path: string, access: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(resolveMediaHttpUrl() + '/edit-reviews/' + path, {
    ...options, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { ...options.headers, Authorization: 'Bearer ' + access },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || 'The review service could not complete the request.');
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}
export const getReview = (id: string, access: string, signal?: AbortSignal) => reviewRequest<EditReview>(encodeURIComponent(id), access, { signal });
export const addReviewComment = (id: string, access: string, note: EditReviewComment) =>
  reviewRequest<EditReviewComment>(encodeURIComponent(id) + '/comments', access, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(note),
  });
const managementPath = (session: string) => 'manage/' + encodeURIComponent(session);
export const getManagedReview = (session: string, token: string) =>
  reviewRequest<ManagedEditReview | null>(managementPath(session), token);
export const revokeReview = (session: string, version: string, token: string) =>
  reviewRequest<void>(managementPath(session) + '?version=' + encodeURIComponent(version), token, { method: 'DELETE' });
export async function createReview(session: string, token: string, edit: FinishedEdit) {
  const file = await edit.getBlob();
  if (file.size > EDIT_REVIEW_MAX_BYTES) throw new Error('Choose a finished edit of up to 512 MB.');
  const params = new URLSearchParams({ durationMs: String(Math.round(edit.durationSeconds * 1000)) });
  return reviewRequest<ManagedEditReview>(managementPath(session) + '?' + params, token, {
    method: 'POST', headers: { 'Content-Type': edit.type, 'X-File-Name': encodeURIComponent(edit.name.slice(0, 120)) }, body: file,
  });
}
export function buildReviewUrl(review: ManagedEditReview) {
  return new URL('/review/' + encodeURIComponent(review.id) + '#' + review.access, window.location.origin).href;
}
export function reviewTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
