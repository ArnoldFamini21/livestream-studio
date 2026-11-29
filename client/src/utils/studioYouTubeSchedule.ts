import type { StudioYouTubeSchedule, YouTubePrivacyStatus } from '@studio/shared/youtubeLive';
import { getJson, postJson } from './apiClient.ts';

export interface ScheduledStudioAccess { id: string; hostToken: string; scheduledFor: string }

export function loadStudioYouTubeSchedule({ id, hostToken }: ScheduledStudioAccess, signal?: AbortSignal) {
  return getJson<StudioYouTubeSchedule>(`/api/rooms/${encodeURIComponent(id)}/youtube-schedule`, {
    headers: { 'x-host-token': hostToken }, signal, cache: 'no-store',
  });
}

export function saveStudioYouTubeSchedule(studio: ScheduledStudioAccess, scheduledFor: string, privacyStatus: YouTubePrivacyStatus, token: string, expectedChannelId?: string) {
  return postJson<StudioYouTubeSchedule>(`/api/rooms/${encodeURIComponent(studio.id)}/youtube-schedule`, {
    expectedScheduledFor: studio.scheduledFor, scheduledFor, privacyStatus, expectedChannelId,
  }, { headers: { 'x-host-token': studio.hostToken, Authorization: `Bearer ${token}` } });
}
