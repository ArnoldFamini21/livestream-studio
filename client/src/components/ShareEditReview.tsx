import { useRef, useState } from 'react';
import type { ManagedEditReview } from '@studio/shared';
import { buildReviewUrl, createReview, getManagedReview, openFinishedEdit, revokeReview, type FinishedEdit } from '../utils/editReview.ts';
import { recordingReviewStudio, type ReviewStudio } from '../hooks/useRecordingLibrary.ts';
import { EditReviewPlayer } from './EditReviewPlayer.tsx';

export function ShareEditReview({ session, studio, getToken, files }: {
  session: string; studio: ReviewStudio; getToken: () => Promise<string>; files: FinishedEdit[];
}) {
  const [owner, setOwner] = useState<ReviewStudio>();
  const foreignStudio = owner && owner.id !== studio.id ? owner : undefined;
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<ManagedEditReview | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [selected, setSelected] = useState('');
  const [picked, setPicked] = useState<FinishedEdit | null>(null);
  const [error, setError] = useState('');
  const link = useRef<HTMLInputElement>(null);
  const run = async (action: (token: string) => Promise<void>, locationAction: 'read' | 'claim' = 'read') => {
    if (busy) return;
    setBusy(true); setError(''); setCopied(false);
    const perform = async () => {
      const location = await recordingReviewStudio(session, locationAction, studio);
      setOwner(location);
      if (location && location.id !== studio.id) { setReview(null); setReady(false); return; }
      await action(await getToken());
    };
    try {
      if (navigator.locks) await navigator.locks.request('studio-edit-review:' + session, perform);
      else await perform();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not open review sharing.'); }
    finally { setBusy(false); }
  };
  const refresh = () => run(async token => {
    const current = await getManagedReview(session, token);
    const location = await recordingReviewStudio(session, current ? 'claim' : 'release', studio);
    setOwner(location); setReview(current); setReady(true);
  });
  const candidates = picked ? [picked, ...files.filter(item => item.name !== picked.name)] : files;
  const file = candidates.find(item => item.name === selected) ?? candidates[0];
  return <div className="edit-review-host">
    <button type="button" className="transcript-cleanup__button" aria-expanded={open} onClick={() => {
      if (!open) { setConfirmRevoke(false); void refresh(); }
      setOpen(!open);
    }}>Share for review</button>
    {open && <section aria-label="Private edit review" aria-busy={busy}>
      {busy && <p role="status">Preparing review…</p>}
      {error && <p role="alert">{error} <button type="button" onClick={() => void refresh()} disabled={busy}>Refresh</button></p>}
      {foreignStudio && <p>Manage this recording’s review link in <a href={'/studio/' + encodeURIComponent(foreignStudio.id)} target="_blank" rel="noreferrer">{foreignStudio.name}</a>.</p>}
      {!foreignStudio && !review && ready && <>
        {file && <><p>Anyone with the link can watch this export and leave feedback until you revoke it.</p>
          {candidates.length > 1 ? <label>Finished edit<select value={file.name} onChange={event => setSelected(event.target.value)}>
            {candidates.map(item => <option key={item.name}>{item.name}</option>)}
          </select></label> : <p>{file.name}</p>}
          <button type="button" disabled={busy} onClick={() => void run(async token => setReview(await createReview(session, token, file)), 'claim')}>Create private link</button>
        </>}
        {(!file || picked || error) && <label>{file ? 'Choose another export' : 'Choose your finished export'}<input type="file" accept=".mp4,.m4a" disabled={busy} onChange={event => {
          const chosen = event.target.files?.[0];
          if (!chosen) return;
          event.target.value = '';
          setBusy(true); setError('');
          void openFinishedEdit(chosen).then(edit => { setPicked(edit); setSelected(edit.name); })
            .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not open that export.'))
            .finally(() => setBusy(false));
        }} /></label>}
      </>}
      {review && <>
        <label>Review link<input ref={link} readOnly value={buildReviewUrl(review)} onFocus={event => event.target.select()} /></label>
        <div className="transcript-cleanup__actions">
          <button type="button" onClick={() => {
            if (navigator.clipboard) void navigator.clipboard.writeText(buildReviewUrl(review)).then(() => setCopied(true)).catch(() => link.current?.select());
            else { link.current?.focus(); link.current?.select(); }
          }}>{copied ? 'Copied' : 'Copy link'}</button>
          <button type="button" disabled={busy} onClick={() => void refresh()}>Refresh feedback</button>
          <button type="button" disabled={busy} onClick={() => setConfirmRevoke(true)}>Revoke link</button>
        </div>
        {confirmRevoke && <div>
          <p>Delete this review copy and its comments?</p>
          <button type="button" disabled={busy} onClick={() => setConfirmRevoke(false)}>Keep link</button>{' '}
          <button type="button" disabled={busy} onClick={() => void run(async token => {
            await revokeReview(session, review.version, token);
            setOwner(await recordingReviewStudio(session, 'release', studio));
            setReview(null); setConfirmRevoke(false);
          })}>Delete review copy</button>
        </div>}
        <EditReviewPlayer review={review} onRefresh={() => void refresh()} />
        {!review.comments.length && <p>No feedback yet.</p>}
      </>}
    </section>}
  </div>;
}
