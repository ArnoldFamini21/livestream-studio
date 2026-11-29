import { useEffect, useRef, useState } from 'react';
import { authorizeYouTube, postYouTubeLiveChatMessage, prepareYouTubeConnection, YOUTUBE_CHAT_MAX_LENGTH } from '../utils/youtubeLiveBroadcast.ts';

export function YouTubeChatComposer({ liveChatId }: { liveChatId: string }) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const sending = useRef(false);
  useEffect(() => { void prepareYouTubeConnection().catch(() => {}); }, []);
  const send = async () => {
    if (sending.current || !draft.trim()) return;
    sending.current = true;
    setBusy(true);
    setNotice('');
    try {
      const token = await authorizeYouTube();
      await postYouTubeLiveChatMessage(liveChatId, draft, token);
      setDraft('');
      setNotice('Sent to YouTube.');
    } catch (error) {
      setNotice(error instanceof TypeError ? 'Delivery unconfirmed. Check YouTube chat before sending again.'
        : error instanceof Error ? error.message : 'YouTube could not confirm delivery.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return <form className="chat-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
    <div className="chat-input-row">
      <input className="chat-input" aria-label="YouTube message" placeholder="Message YouTube viewers…"
        maxLength={YOUTUBE_CHAT_MAX_LENGTH} value={draft} disabled={busy} onChange={event => { setDraft(event.target.value); setNotice(''); }}
        onKeyDown={event => { if (event.nativeEvent.isComposing && event.key === 'Enter') event.preventDefault(); }} />
      <button className="chat-secondary-button" type="submit" disabled={busy || !draft.trim()}>{busy ? 'Sending…' : 'Send to YouTube'}</button>
    </div>
    {notice && <p className="chat-context-note" role="status">{notice}</p>}
  </form>;
}
