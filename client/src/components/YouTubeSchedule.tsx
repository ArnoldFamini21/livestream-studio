import { useEffect, useRef, useState } from 'react';
import { ConfirmYouTubeChannel } from './ConfirmYouTubeChannel.tsx';
import { authorizeYouTube, prepareYouTubeConnection, type StudioYouTubeSchedule } from '../utils/youtubeLiveBroadcast.ts';
import { loadStudioYouTubeSchedule, saveStudioYouTubeSchedule, type ScheduledStudioAccess } from '../utils/studioYouTubeSchedule.ts';

function localTime(iso: string) {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function YouTubeSchedule({ studio, onSaved }: {
  studio: ScheduledStudioAccess;
  onSaved: (scheduledFor: string) => void;
}) {
  const { id, hostToken, scheduledFor } = studio;
  const [entry, setEntry] = useState<StudioYouTubeSchedule>();
  const [time, setTime] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void prepareYouTubeConnection().catch(() => {});
    void loadStudioYouTubeSchedule({ id, hostToken, scheduledFor }, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setEntry(value);
      setTime(localTime(value.scheduledFor || scheduledFor));
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [id, hostToken, scheduledFor, refresh]);
  const save = async (token: string, expectedChannelId?: string) => {
    if (!entry?.scheduledFor || !time) return;
    const next = await saveStudioYouTubeSchedule({ id, hostToken, scheduledFor: entry.scheduledFor }, new Date(time).toISOString(), 'unlisted', token, expectedChannelId);
    setEntry(next);
    if (next.scheduledFor) onSaved(next.scheduledFor);
  };
  const update = async (changeAccount = false) => {
    if (pending.current || !entry?.broadcastId) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await save(await authorizeYouTube(changeAccount ? 'select_account' : undefined)); }
    catch (err) { setError(err instanceof Error ? err.message : 'YouTube could not confirm the schedule.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const sameTime = !!entry?.scheduledFor && time === localTime(entry.scheduledFor);
  return <section style={{ display: 'grid', gap: 8 }}>
    {entry?.broadcastId && <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(entry.broadcastId)}`} target="_blank" rel="noreferrer">YouTube watch link ↗</a>}
    {entry && <details open={entry.broadcastId ? undefined : true}>
      <summary>{entry.broadcastId ? 'Change show time' : 'Schedule on YouTube'}</summary>
      <div style={{ display: 'grid', gap: 8 }}>
        <label>Show time<input type="datetime-local" className="ws-input" value={time} onInput={event => setTime(event.currentTarget.value)} disabled={busy} /></label>
        {entry.broadcastId ? <>
          <button type="button" className="workspace-secondary" disabled={busy || !time || (sameTime && !error)} onClick={() => void update()}>
            {busy ? 'Saving…' : sameTime && error ? 'Retry schedule save' : 'Update Studio and YouTube'}
          </button>
          {error && <button type="button" disabled={busy} onClick={() => void update(true)}>Reconnect broadcast owner and update</button>}
        </> : <ConfirmYouTubeChannel disabled={!time} onConfirm={(token, channel) => save(token, channel.id)} />}
      </div>
    </details>}
    {error && <p role="alert" className="workspace-alert">{error}</p>}
    {!entry && (error ? <button type="button" onClick={() => { setError(''); setRefresh(value => value + 1); }}>Reload schedule</button> : <p role="status">Checking YouTube schedule…</p>)}
  </section>;
}
