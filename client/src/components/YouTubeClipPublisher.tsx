import { useEffect, useRef, useState } from 'react';
import { createGoogleTokenAuthorizer, getGoogleOAuthApi } from '../utils/googleOAuth.ts';
import {
  isYouTubeConnectionConfigured, prepareYouTubeConnection, sanitizeYouTubeText, YouTubeApiError, YOUTUBE_SCOPE, YOUTUBE_TITLE_MAX_LENGTH,
} from '../utils/youtubeLiveBroadcast.ts';
import {
  beginClipUpload, ClipUploadSessionExpired, getClipPostIssue, getPublishingChannel, transferClip,
  type ClipPost, type PublishingChannel, type UploadedClip,
} from '../utils/youtubeClipPublish.ts';
import { StudioIcon } from './StudioIcon.tsx';

// Choosing another channel for an export must leave the live show's connection alone.
const authorization = createGoogleTokenAuthorizer({
  clientId: import.meta.env?.VITE_GOOGLE_CLIENT_ID || '',
  scope: YOUTUBE_SCOPE,
  getOAuth: getGoogleOAuthApi,
  missingScopeMessage: 'Allow YouTube access to publish to your channel.',
});

export function YouTubeClipPublisher({ blob, label, disabled, onUploadingChange }: {
  blob: Blob | (() => Promise<Blob>);
  label: string;
  disabled?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [prepared, setPrepared] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [channel, setChannel] = useState<PublishingChannel | null>(null);
  const [post, setPost] = useState<ClipPost>({
    title: sanitizeYouTubeText(label, YOUTUBE_TITLE_MAX_LENGTH), description: '', privacy: 'private',
  });
  const [result, setResult] = useState<UploadedClip | null>(null);
  const [busy, setBusy] = useState<'connect' | 'upload' | null>(null);
  const [session, setSession] = useState('');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const uploadFile = useRef<Blob | null>(null);
  const configured = isYouTubeConnectionConfigured();

  useEffect(() => {
    if (!open || !configured) return;
    let mounted = true;
    void prepareYouTubeConnection().then(
      () => { if (mounted) setPrepared(true); },
      () => { if (mounted) setError('Google sign-in could not load. Check your connection and try again.'); },
    );
    return () => { mounted = false; };
  }, [open, configured, loadAttempt]);

  useEffect(() => () => active.current?.abort(), []);

  async function run(kind: 'connect' | 'upload', operation: (signal: AbortSignal) => Promise<void>) {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(kind);
    setError('');
    if (kind === 'upload') onUploadingChange?.(true);
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof YouTubeApiError && cause.status === 401) authorization.clear();
      if (cause instanceof ClipUploadSessionExpired) { setSession(''); setProgress(0); }
      setError(cause instanceof TypeError ? 'Connection interrupted. Try again to continue.'
        : cause instanceof Error ? cause.message : 'YouTube could not finish. Try again.');
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(null);
      if (kind === 'upload') onUploadingChange?.(false);
    }
  }

  async function chooseChannel(signal: AbortSignal) {
    const token = await authorization.authorize('select_account');
    const chosen = await getPublishingChannel({ token, signal });
    if (session && channel && chosen.id !== channel.id) {
      throw new Error('This upload belongs to ' + channel.name + '. Choose that channel to resume.');
    }
    if (!signal.aborted) setChannel(chosen);
  }

  async function publish(signal: AbortSignal) {
    if (!channel || result) return;
    const token = await authorization.authorize();
    const access = { token, signal };
    const current = await getPublishingChannel(access);
    if (current.id !== channel.id) {
      throw new Error('Reconnect ' + channel.name + ' before publishing this clip.');
    }
    const file = uploadFile.current ?? (typeof blob === 'function' ? await blob() : blob);
    uploadFile.current = file;
    let url = session;
    if (!url) {
      url = await beginClipUpload(file, post, access);
      if (signal.aborted) return;
      setSession(url);
    }
    const uploaded = await transferClip(url, file, access, Boolean(session), setProgress);
    if (!signal.aborted) setResult(uploaded);
  }

  if (result) return <div role="status" className="clip-youtube-result">
    Uploaded{result.visibility ? ' · ' + result.visibility : ''} · <a href={result.url} target="_blank" rel="noreferrer">Open on YouTube</a>
  </div>;
  if (!open) return <button type="button" className="clip-youtube-launch" disabled={disabled} onClick={() => setOpen(true)}>
    <StudioIcon name="recordings" style={{ width: 15, height: 15 }} /> Publish to YouTube
  </button>;

  const issue = getClipPostIssue(post);
  const locked = Boolean(session || busy);
  return <section className="clip-youtube-form" aria-label={'Publish ' + label + ' to YouTube'}>
    <div className="clip-youtube-heading">
      <strong>Publish to YouTube</strong>
      <button type="button" aria-label="Close YouTube publishing" onClick={() => setOpen(false)} disabled={Boolean(busy)}><StudioIcon name="close" style={{ width: 14, height: 14 }} /></button>
    </div>
    {!configured ? <span>YouTube publishing hasn’t been configured for this studio.</span> : <>
      <div className="clip-youtube-channel">
        {channel && <span>Channel · <strong>{channel.name}</strong>{' · '}
          <a href={'https://www.youtube.com/channel/' + encodeURIComponent(channel.id)} target="_blank" rel="noreferrer">{channel.handle || channel.id}</a>
        </span>}
        <button type="button" disabled={!prepared || Boolean(busy) || disabled} onClick={() => void run('connect', chooseChannel)}>
          {busy === 'connect' ? 'Connecting…' : channel ? (session ? 'Reconnect channel' : 'Change channel') : 'Choose channel'}
        </button>
      </div>
      {channel && <>
        <label>Title<input value={post.title} disabled={locked} maxLength={100} onChange={event => setPost({ ...post, title: event.currentTarget.value })} /></label>
        <label>Description (optional)<textarea rows={2} value={post.description} disabled={locked} onChange={event => setPost({ ...post, description: event.currentTarget.value })} /></label>
        <label>Visibility<select value={post.privacy} disabled={locked} onChange={event => setPost({ ...post, privacy: event.currentTarget.value as ClipPost['privacy'] })}>
          <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
        </select></label>
        {issue && <small>{issue}</small>}
        {busy === 'upload' && <div role="status">Uploading {progress}% <progress aria-label="Uploading clip to YouTube" max={100} value={progress} /></div>}
        <button type="button" className="btn-primary" disabled={Boolean(busy || issue || disabled)} onClick={() => void run('upload', publish)}>
          {busy === 'upload' ? 'Uploading…' : session ? 'Resume upload' : 'Publish to YouTube'}
        </button>
      </>}
      {error && <div role="alert">{error}</div>}
      {!prepared && error && <button type="button" onClick={() => { setError(''); setLoadAttempt(n => n + 1); }}>Retry sign-in</button>}
    </>}
  </section>;
}
