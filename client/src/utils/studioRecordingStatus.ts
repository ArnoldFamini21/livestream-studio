export const RECORDING_INTERRUPTED_MESSAGE = 'A recording track stopped early.';

export function getRecordingNotice(warnings: (string | null)[], canStop: boolean) {
  if (warnings.includes(RECORDING_INTERRUPTED_MESSAGE)) {
    const action = canStop ? 'Stop and save this take.' : 'Tell the host so they can stop and save this take.';
    return { type: 'error' as const, message: `${RECORDING_INTERRUPTED_MESSAGE} ${action}` };
  }
  const message = warnings.find(warning => Boolean(warning));
  return message ? { type: 'warning' as const, message } : null;
}

export interface StudioRecordingStatusInput {
  mixRecording: boolean;
  mixPaused?: boolean;
  mixFormattedTime: string;
  localRecording: boolean;
  localPaused?: boolean;
  localFormattedTime: string;
  sessionStartedAt: string | null;
  sessionPaused?: boolean;
  sessionElapsedSeconds: number;
}

export interface StudioRecordingStatus {
  active: boolean;
  paused: boolean;
  formattedTime: string;
  source: 'mix' | 'session' | 'local' | null;
}

export function formatStudioRecordingDuration(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(safeSeconds / 3600);
  const m = Math.floor((safeSeconds % 3600) / 60);
  const s = safeSeconds % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function getStudioRecordingStatus(input: StudioRecordingStatusInput): StudioRecordingStatus {
  if (input.mixRecording) {
    return {
      active: true,
      paused: Boolean(input.mixPaused),
      formattedTime: input.mixFormattedTime || '0:00',
      source: 'mix',
    };
  }

  if (input.sessionStartedAt) {
    return {
      active: true,
      paused: Boolean(input.sessionPaused),
      formattedTime: formatStudioRecordingDuration(input.sessionElapsedSeconds),
      source: 'session',
    };
  }

  if (input.localRecording) {
    return {
      active: true,
      paused: Boolean(input.localPaused),
      formattedTime: input.localFormattedTime || '0:00',
      source: 'local',
    };
  }

  return {
    active: false,
    paused: false,
    formattedTime: '0:00',
    source: null,
  };
}
