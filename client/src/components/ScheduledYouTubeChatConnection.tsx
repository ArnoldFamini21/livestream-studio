import { useEffect, useRef, useState } from 'react';
import { loadStudioYouTubeSchedule, type ScheduledStudioAccess } from '../utils/studioYouTubeSchedule.ts';
import { authorizeYouTube, getScheduledYouTubeLiveChatId, prepareYouTubeConnection } from '../utils/youtubeLiveBroadcast.ts';

export function ScheduledYouTubeChatConnection({ studio, onConnect, onOpenConnections }: {
  studio?: ScheduledStudioAccess;
  onConnect: (chatId: string) => void;
  onOpenConnections: () => void;
}) {
  const [broadcastId, setBroadcastId] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState('');
  const connection = useRef<AbortController | null>(null);
  const { id, hostToken, scheduledFor } = studio || {};
  useEffect(() => {
    setBroadcastId('');
    setConnecting(false);
    setError('');
    if (!id || !hostToken || !scheduledFor) return;
    const controller = new AbortController();
    void loadStudioYouTubeSchedule({ id, hostToken, scheduledFor }, controller.signal).then(schedule => {
      if (!controller.signal.aborted && schedule.broadcastId) {
        setBroadcastId(schedule.broadcastId);
        void prepareYouTubeConnection().catch(() => {});
      }
    }).catch(() => { /* Manual chat connections remain available. */ });
    return () => { controller.abort(); connection.current?.abort(); connection.current = null; };
  }, [id, hostToken, scheduledFor]);
  const connect = async () => {
    if (!broadcastId || connection.current) return;
    const controller = new AbortController();
    connection.current = controller;
    setConnecting(true);
    try {
      const token = await authorizeYouTube(error ? 'select_account' : undefined);
      const chatId = await getScheduledYouTubeLiveChatId(broadcastId, token, controller.signal);
      if (!controller.signal.aborted) { setError(''); onConnect(chatId); }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'YouTube chat could not connect.');
    } finally {
      if (!controller.signal.aborted) { connection.current = null; setConnecting(false); }
    }
  };
  return <div className="chat-readonly-note">
    {error && <span role="alert">{error}</span>}
    <button type="button" className="chat-text-button" disabled={connecting}
      onClick={broadcastId ? () => void connect() : onOpenConnections}>
      {broadcastId ? (connecting ? 'Connecting…' : error ? 'Reconnect scheduled YouTube chat' : 'Connect scheduled YouTube chat') : 'Connect platforms'}
    </button>
  </div>;
}
