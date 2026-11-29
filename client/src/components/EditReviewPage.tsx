import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import type { EditReview } from '@studio/shared';
import { addReviewComment, getReview } from '../utils/editReview.ts';
import { EditReviewPlayer } from './EditReviewPlayer.tsx';

export default function EditReviewPage() {
  const { id = '' } = useParams();
  const access = useLocation().hash.slice(1);
  const [review, setReview] = useState<EditReview | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setReview(null); setError('');
    if (!/^[A-Za-z0-9_-]{43}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(access)) {
      setError('Open the complete review link from the editor.');
      return;
    }
    void getReview(id, access, controller.signal).then(result => { if (!controller.signal.aborted) setReview(result); })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not open this review.'); });
    return () => controller.abort();
  }, [access, id, refresh]);
  return <main className="edit-review-page">
    <h1>{review?.title || 'Review edit'}</h1>
    {error ? <><p role="alert">{error}</p><button onClick={() => setRefresh(n => n + 1)}>Retry</button></> : !review ? <p role="status">Opening edit…</p> :
      <EditReviewPlayer key={review.version} review={review} onRefresh={() => setRefresh(n => n + 1)} onComment={async note => {
        const saved = await addReviewComment(id, access, note);
        setReview(current => current && current.version === review.version && !current.comments.some(comment => comment.id === saved.id)
          ? { ...current, comments: [...current.comments, saved] } : current);
      }} />}
  </main>;
}
