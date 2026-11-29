import { useRef, useState } from 'react';
import { EDIT_REVIEW_MAX_COMMENT_LENGTH, type EditReview, type EditReviewComment } from '@studio/shared';
import { reviewTime } from '../utils/editReview.ts';
import '../styles/edit-review.css';

export function EditReviewPlayer({ review, onComment, onRefresh }: {
  review: EditReview;
  onRefresh: () => void;
  onComment?: (note: EditReviewComment) => Promise<void>;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState('');
  const [atMs, setAtMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const pending = useRef<EditReviewComment | null>(null);
  const getTime = () => Math.min(review.durationMs, Math.round((player.current?.currentTime || 0) * 1000));
  const seekToFeedback = () => {
    const media = player.current;
    if (!media || media.readyState < 1 || pendingSeek.current === null) return;
    media.pause();
    media.currentTime = Math.min(pendingSeek.current / 1000, Number.isFinite(media.duration) ? media.duration : Infinity);
    pendingSeek.current = null;
    media.focus();
  };
  const submit = async () => {
    if (!onComment || !name.trim() || !draft.trim() || busy) return;
    const fields = { name: name.trim(), text: draft.trim(), atMs };
    // Keep the same id if a completed request lost its response.
    if (!pending.current || pending.current.name !== fields.name || pending.current.text !== fields.text || pending.current.atMs !== fields.atMs) {
      pending.current = { ...fields, id: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try { await onComment(pending.current); setDraft(''); pending.current = null; }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save the comment.'); }
    finally { setBusy(false); }
  };
  return <div className="edit-review-player">
    <video ref={player} src={review.playbackUrl} controls playsInline preload="metadata" aria-label={review.title}
      onError={() => setPlaybackFailed(true)} onLoadedMetadata={() => { setPlaybackFailed(false); seekToFeedback(); }}
      onTimeUpdate={() => { if (!draft) setAtMs(getTime()); }} />
    {playbackFailed && <p role="alert">Playback is unavailable. <button type="button" onClick={onRefresh}>Reload edit</button></p>}
    {onComment && <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>Your name<input required disabled={busy} maxLength={50} autoComplete="name" value={name} onChange={event => setName(event.target.value)} /></label>
      <label>Comment at {reviewTime(atMs)}<textarea required disabled={busy} maxLength={EDIT_REVIEW_MAX_COMMENT_LENGTH} value={draft}
        onFocus={() => { player.current?.pause(); if (!draft) setAtMs(getTime()); }}
        onChange={event => setDraft(event.target.value)} /></label>
      <button type="submit" disabled={busy || !name.trim() || !draft.trim()}>{busy ? 'Saving…' : 'Add comment'}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {review.comments.length > 0 && <ul aria-label="Feedback">
      {[...review.comments].sort((a, b) => a.atMs - b.atMs).map(comment => <li key={comment.id}>
        <button type="button" aria-label={'Go to ' + reviewTime(comment.atMs) + ', ' + comment.name + ': ' + comment.text}
          onClick={() => { pendingSeek.current = comment.atMs; seekToFeedback(); }}>{reviewTime(comment.atMs)}</button>
        <span><strong>{comment.name}</strong> {comment.text}</span>
      </li>)}
    </ul>}
  </div>;
}
