const API_BASE = 'https://www.googleapis.com/youtube/v3';
export const YOUTUBE_TITLE_MAX_LENGTH = 100;
export const YOUTUBE_DESCRIPTION_MAX_LENGTH = 5000;

export type YouTubePrivacyStatus = 'public' | 'unlisted' | 'private';
export type YouTubeLatencyPreference = 'normal' | 'low' | 'ultraLow';

export interface YouTubeBroadcastRequest {
  title: string;
  description?: string;
  privacyStatus: YouTubePrivacyStatus;
  latencyPreference?: YouTubeLatencyPreference;
  scheduledStartTime?: string;
  madeForKids?: boolean;
}

export interface YouTubeConnectedBroadcast {
  broadcastId: string;
  streamId: string;
  title: string;
  privacyStatus: YouTubePrivacyStatus;
  rtmpUrl: string;
  streamKey: string;
  watchUrl: string;
  studioUrl: string;
  liveChatId?: string;
}

interface GoogleApiErrorBody {
  error?: { code?: number; message?: string; errors?: Array<{ reason?: string; message?: string }> };
}

export class YouTubeApiError extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) {
    super(message);
    this.name = 'YouTubeApiError';
  }
}

/** YouTube rejects angle brackets in titles and descriptions; keep within its limits. */
export function sanitizeYouTubeText(value: string, maxLength: number): string {
  return value.replace(/[<>]/g, '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim().slice(0, maxLength);
}

export function describeYouTubeApiError(status: number, reason: string, fallback: string): string {
  switch (reason) {
    case 'liveChatDisabled':
    case 'liveChatEnded':
      return 'This YouTube chat is closed.';
    case 'messageTextInvalid':
    case 'messageTextTooLong':
      return 'YouTube could not accept this message. Shorten it and try again.';
    case 'liveStreamingNotEnabled':
      return 'Live streaming is not enabled on this YouTube channel yet. Enable it in YouTube Studio; approval can take up to 24 hours.';
    case 'insufficientPermissions':
    case 'forbidden':
      return 'This Google account cannot manage live broadcasts for the channel. Choose the channel owner or manager account.';
    case 'invalidScheduledStartTime':
      return 'YouTube rejected the start time. Choose a time in the future and try again.';
    case 'quotaExceeded':
    case 'rateLimitExceeded':
    case 'userRequestsExceedRateLimit':
      return 'YouTube is limiting requests right now. Wait a minute and try again.';
    case 'titleRequired':
    case 'invalidTitle':
      return 'Enter a YouTube title of 100 characters or fewer.';
    case 'invalidDescription':
      return 'Shorten the YouTube description to 5,000 characters or fewer.';
    default:
      if (status === 401) return 'Your YouTube sign-in expired. Connect YouTube again.';
      return fallback || `YouTube returned ${status}.`;
  }
}

async function youtubeRequest<T>(
  fetchImpl: typeof fetch,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetchImpl(`${API_BASE}${path}`, {
    method,
    ...(signal ? { signal } : {}),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text().catch(() => '');
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  if (!response.ok) {
    const error = (parsed as GoogleApiErrorBody | null)?.error;
    const reason = error?.errors?.[0]?.reason || '';
    throw new YouTubeApiError(response.status, reason, describeYouTubeApiError(response.status, reason, error?.message || ''));
  }
  return parsed as T;
}

interface LiveBroadcastResource {
  id?: string;
  snippet?: { title?: string; description?: string; categoryId?: string; scheduledStartTime?: string; scheduledEndTime?: string; liveChatId?: string };
  contentDetails?: { boundStreamId?: string };
  status?: { privacyStatus?: YouTubePrivacyStatus; lifeCycleStatus?: string };
}

interface LiveStreamResource {
  id?: string;
  cdn?: {
    ingestionInfo?: {
      streamName?: string;
      ingestionAddress?: string;
    };
  };
}

export function buildYouTubeBroadcastBody(input: YouTubeBroadcastRequest, now = new Date()) {
  const title = sanitizeYouTubeText(input.title, YOUTUBE_TITLE_MAX_LENGTH);
  if (!title) throw new Error('Enter a title for the YouTube broadcast.');
  const description = sanitizeYouTubeText(input.description || '', YOUTUBE_DESCRIPTION_MAX_LENGTH);
  const requestedStart = input.scheduledStartTime ? Date.parse(input.scheduledStartTime) : Number.NaN;
  const scheduledStartTime = Number.isFinite(requestedStart) && requestedStart > now.getTime()
    ? new Date(requestedStart).toISOString()
    : now.toISOString();
  return {
    snippet: { title, description, scheduledStartTime },
    status: {
      privacyStatus: input.privacyStatus,
      selfDeclaredMadeForKids: input.madeForKids === true,
    },
    contentDetails: {
      enableAutoStart: true,
      enableAutoStop: true,
      enableDvr: true,
      recordFromStart: true,
      latencyPreference: input.latencyPreference || 'normal',
    },
  };
}

/**
 * Create a broadcast plus a single-use RTMP stream and bind them. Anything
 * created before a failure is deleted so the channel is not left with
 * orphaned upcoming broadcasts.
 */
export async function createYouTubeLiveBroadcast(
  input: YouTubeBroadcastRequest,
  options: { token: string; fetchImpl?: typeof fetch; now?: Date }
): Promise<YouTubeConnectedBroadcast> {
  const fetchImpl = options.fetchImpl ?? ((request: RequestInfo | URL, init?: RequestInit) => fetch(request, init));
  const body = buildYouTubeBroadcastBody(input, options.now);
  let broadcastId = '';
  let streamId = '';
  try {
    const broadcast = await youtubeRequest<LiveBroadcastResource>(
      fetchImpl, options.token, 'POST', '/liveBroadcasts?part=snippet,status,contentDetails', body
    );
    broadcastId = broadcast.id || '';
    if (!broadcastId) throw new Error('YouTube did not return the new broadcast.');

    const stream = await youtubeRequest<LiveStreamResource>(
      fetchImpl, options.token, 'POST', '/liveStreams?part=snippet,cdn,contentDetails',
      {
        snippet: { title: `${body.snippet.title} (studio)`.slice(0, YOUTUBE_TITLE_MAX_LENGTH) },
        cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
        contentDetails: { isReusable: false },
      }
    );
    streamId = stream.id || '';
    const rtmpUrl = stream.cdn?.ingestionInfo?.ingestionAddress || '';
    const streamKey = stream.cdn?.ingestionInfo?.streamName || '';
    if (!streamId || !rtmpUrl || !streamKey) throw new Error('YouTube did not return stream ingestion settings.');

    await youtubeRequest<unknown>(
      fetchImpl, options.token, 'POST',
      `/liveBroadcasts/bind?id=${encodeURIComponent(broadcastId)}&part=id,contentDetails&streamId=${encodeURIComponent(streamId)}`
    );

    return {
      broadcastId,
      streamId,
      title: broadcast.snippet?.title || body.snippet.title,
      privacyStatus: input.privacyStatus,
      rtmpUrl,
      streamKey,
      watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(broadcastId)}`,
      studioUrl: `https://studio.youtube.com/video/${encodeURIComponent(broadcastId)}/livestreaming`,
      ...(broadcast.snippet?.liveChatId ? { liveChatId: broadcast.snippet.liveChatId } : {}),
    };
  } catch (error) {
    const cleanup: Promise<unknown>[] = [];
    if (streamId) {
      cleanup.push(youtubeRequest(fetchImpl, options.token, 'DELETE', `/liveStreams?id=${encodeURIComponent(streamId)}`).catch(() => {}));
    }
    if (broadcastId) {
      cleanup.push(youtubeRequest(fetchImpl, options.token, 'DELETE', `/liveBroadcasts?id=${encodeURIComponent(broadcastId)}`).catch(() => {}));
    }
    await Promise.all(cleanup);
    throw error;
  }
}

export const YOUTUBE_CHAT_MAX_LENGTH = 200;

export async function postYouTubeLiveChatMessage(liveChatId: string, text: string, token: string, fetchImpl = fetch): Promise<void> {
  const messageText = text.trim();
  if (!liveChatId || !messageText || Array.from(messageText).length > YOUTUBE_CHAT_MAX_LENGTH) {
    throw new Error('Enter a YouTube message of 1 to 200 characters.');
  }
  const result = await youtubeRequest<{ id?: string }>(fetchImpl, token, 'POST', '/liveChat/messages?part=snippet', {
    snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText } },
  });
  if (!result?.id) throw new Error('YouTube did not confirm delivery. Check the chat before sending again.');
}

async function getYouTubeBroadcast(broadcastId: string, token: string, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const result = await youtubeRequest<{ items?: LiveBroadcastResource[] }>(
    fetchImpl, token, 'GET', `/liveBroadcasts?part=snippet,status,contentDetails&id=${encodeURIComponent(broadcastId)}`, undefined, signal
  );
  const item = result.items?.find(item => item.id === broadcastId);
  if (!item) throw new Error('Sign in with the YouTube channel that owns this scheduled broadcast.');
  return item;
}

export async function getScheduledYouTubeLiveChatId(broadcastId: string, token: string, signal?: AbortSignal): Promise<string> {
  const broadcast = await getYouTubeBroadcast(broadcastId, token, fetch, signal);
  if (!broadcast.snippet?.liveChatId || broadcast.status?.privacyStatus === 'private' ||
      broadcast.status?.lifeCycleStatus === 'complete' || broadcast.status?.lifeCycleStatus === 'revoked') {
    throw new Error('Chat is unavailable for this YouTube broadcast.');
  }
  return broadcast.snippet.liveChatId;
}

export async function rescheduleYouTubeBroadcast(broadcastId: string, title: string, scheduledStartTime: string, token: string, fetchImpl = fetch) {
  const previous = await getYouTubeBroadcast(broadcastId, token, fetchImpl);
  const snippet = previous.snippet;
  // YouTube replaces mutable fields in the requested part. Retain the existing description
  // and end time (shifting it with the start when the channel owner supplied one).
  const updated = {
    title: sanitizeYouTubeText(title, YOUTUBE_TITLE_MAX_LENGTH),
    description: snippet?.description || '',
    ...(snippet?.categoryId ? { categoryId: snippet.categoryId } : {}),
    scheduledStartTime,
    ...(snippet?.scheduledEndTime && snippet.scheduledStartTime
      ? { scheduledEndTime: new Date(Date.parse(scheduledStartTime) + Date.parse(snippet.scheduledEndTime) - Date.parse(snippet.scheduledStartTime)).toISOString() } : {}),
  };
  await youtubeRequest(fetchImpl, token, 'PUT', '/liveBroadcasts?part=snippet', { id: broadcastId, snippet: updated });
}

export async function reconnectYouTubeBroadcast(broadcastId: string, token: string, fetchImpl = fetch): Promise<YouTubeConnectedBroadcast> {
  const item = await getYouTubeBroadcast(broadcastId, token, fetchImpl);
  const streamId = item.contentDetails?.boundStreamId;
  if (!streamId || item.status?.lifeCycleStatus === 'complete' || item.status?.lifeCycleStatus === 'revoked') {
    throw new Error('The scheduled broadcast is no longer available for streaming.');
  }
  const streams = await youtubeRequest<{ items?: LiveStreamResource[] }>(
    fetchImpl, token, 'GET', `/liveStreams?part=cdn&id=${encodeURIComponent(streamId)}`
  );
  const ingest = streams.items?.find(stream => stream.id === streamId)?.cdn?.ingestionInfo;
  if (!ingest?.ingestionAddress || !ingest.streamName) throw new Error('YouTube could not return stream settings. Check your channel and retry.');
  return { broadcastId, streamId, title: item.snippet?.title || 'YouTube', privacyStatus: item.status?.privacyStatus || 'private',
    rtmpUrl: ingest.ingestionAddress, streamKey: ingest.streamName,
    watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(broadcastId)}`,
    studioUrl: `https://studio.youtube.com/video/${encodeURIComponent(broadcastId)}/livestreaming`,
    liveChatId: item.snippet?.liveChatId };
}

/** Only this reference and the studio time are saved. Access tokens and stream keys are transient. */
export interface StudioYouTubeSchedule {
  title: string;
  scheduledFor?: string;
  broadcastId?: string;
}

export interface PublishingChannel { id: string; name: string; handle?: string }

/** Google account chooser labels can differ from their associated YouTube Brand channels. */
export async function getPublishingChannel({ token, signal, fetchImpl = fetch }: {
  token: string; signal?: AbortSignal; fetchImpl?: typeof fetch;
}): Promise<PublishingChannel> {
  const { items } = await youtubeRequest<{ items?: Array<{ id?: string; snippet?: { title?: string; customUrl?: string } }> }>(
    fetchImpl, token, 'GET', '/channels?part=snippet&mine=true&maxResults=2', undefined, signal
  );
  const selected = items?.[0];
  if (items?.length !== 1 || !selected?.id || !selected.snippet?.title) {
    throw new Error('Choose a Google account or Brand Account with one YouTube channel.');
  }
  const handle = selected.snippet.customUrl;
  return { id: selected.id, name: selected.snippet.title, ...(typeof handle === 'string' && handle.startsWith('@') ? { handle } : {}) };
}
