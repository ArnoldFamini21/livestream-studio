import { useEffect, useRef, useState } from 'react';
import { authorizeYouTube, prepareYouTubeConnection } from '../utils/youtubeLiveBroadcast.ts';
import { getPublishingChannel, type PublishingChannel } from '../utils/youtubeClipPublish.ts';

/** Creating the Google session only identifies a channel. A separate click schedules the show. */
export function ConfirmYouTubeChannel({ onConfirm, disabled }: {
  onConfirm: (token: string, channel: PublishingChannel) => Promise<void>;
  disabled?: boolean;
}) {
  const [channel, setChannel] = useState<PublishingChannel>();
  const [busy, setBusy] = useState<'choosing' | 'saving'>();
  const [error, setError] = useState('');
  const pending = useRef(false);
  useEffect(() => { void prepareYouTubeConnection().catch(() => {}); }, []);
  const run = async (action: 'choosing' | 'saving') => {
    if (disabled || pending.current || (action === 'saving' && !channel)) return;
    pending.current = true;
    setBusy(action);
    setError('');
    try {
      if (action === 'choosing') {
        setChannel(undefined);
        const token = await authorizeYouTube('select_account');
        setChannel(await getPublishingChannel({ token }));
      } else if (channel) {
        const token = await authorizeYouTube();
        await onConfirm(token, channel);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'YouTube could not confirm this channel.');
    } finally { pending.current = false; setBusy(undefined); }
  };
  return <div style={{ display: 'grid', gap: 8 }}>
    {channel && <div>
      Unlisted · <strong>{channel.name}</strong>{' · '}
      <a href={'https://www.youtube.com/channel/' + encodeURIComponent(channel.id)} target="_blank" rel="noreferrer">{channel.handle || channel.id}</a>
    </div>}
    <button type="button" className="workspace-secondary" disabled={disabled || !!busy} onClick={() => void run('choosing')}>
      {busy === 'choosing' ? 'Checking channel…' : channel ? 'Change channel' : 'Choose YouTube channel'}
    </button>
    {channel && <button type="button" className="btn-primary" disabled={disabled || !!busy} onClick={() => void run('saving')}>
      {busy === 'saving' ? 'Scheduling…' : 'Schedule on ' + (channel.handle || channel.name)}
    </button>}
    {error && <p role="alert" className="workspace-alert">{error}</p>}
  </div>;
}
