import { randomUUID } from 'node:crypto';
import { mkdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  RtmpRelayAudioConfig,
  RtmpRelayBackupPartialReason,
  RtmpRelayVideoConfig,
  RtmpRelayVideoMode,
} from '@studio/shared';
import { normalizeAudioConfig } from './rtmp.js';

const DEFAULT_LIVE_BACKUP_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const MIN_LIVE_BACKUP_MAX_BYTES = 64 * 1024 * 1024;
const MAX_LIVE_BACKUP_MAX_BYTES = 64 * 1024 * 1024 * 1024;

export type LiveBackupRecordingStatus = 'recording' | 'finalizing' | 'ready' | 'error';
export type LiveBackupStorageStatus = 'uploading' | 'stored' | 'failed';
export type LiveBackupRecordingPublicStatusValue = LiveBackupRecordingStatus | 'disabled';

export interface LiveBackupRecordingOptions {
  roomId: string;
  video: RtmpRelayVideoConfig;
  audio: RtmpRelayAudioConfig;
  now?: Date;
  rootDir?: string;
  maxBytes?: number;
}

export interface LiveBackupRecording {
  backupId: string;
  roomId: string;
  fileName: string;
  filePath: string;
  startedAt: string;
  stoppedAt?: string;
  status: LiveBackupRecordingStatus;
  sizeBytes?: number;
  partialReason?: RtmpRelayBackupPartialReason;
  error?: string;
  storageStatus?: LiveBackupStorageStatus;
  /** Object key of the MP4 once it is in storage. */
  storageKey?: string;
  storageError?: string;
}

export interface LiveBackupRecordingPublicStatus {
  backupId: string;
  roomId: string;
  fileName: string;
  startedAt: string;
  stoppedAt?: string;
  status: LiveBackupRecordingPublicStatusValue;
  sizeBytes?: number;
  partialReason?: RtmpRelayBackupPartialReason;
  downloadPath?: string;
  error?: string;
  storageStatus?: LiveBackupStorageStatus;
}

export interface FfmpegLiveBackupOptions {
  video: RtmpRelayVideoConfig;
  audio: RtmpRelayAudioConfig;
  maxBytes?: number;
  /** Where the backup reads from; see createFfmpegLiveBackupArgs. */
  source?: 'program-flv' | 'studio-webm';
  videoMode?: RtmpRelayVideoMode;
}

export function isLiveBackupRecordingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.RTMP_BACKUP_RECORDING_ENABLED || env.LIVE_BACKUP_RECORDING_ENABLED;
  if (!value) return true;
  return !/^(0|false|no|off)$/i.test(value.trim());
}

export function getLiveBackupRootDir(env: Record<string, string | undefined> = process.env): string {
  return env.RTMP_BACKUP_RECORDING_DIR?.trim() || path.join(os.tmpdir(), 'livestream-studio-live-backups');
}

export function getLiveBackupMaxBytes(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.RTMP_BACKUP_RECORDING_MAX_BYTES || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIVE_BACKUP_MAX_BYTES;
  return Math.min(MAX_LIVE_BACKUP_MAX_BYTES, Math.max(MIN_LIVE_BACKUP_MAX_BYTES, parsed));
}

export function sanitizeLiveBackupFilePart(value: string, fallback: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || fallback;
}

export async function createLiveBackupRecording(options: LiveBackupRecordingOptions): Promise<LiveBackupRecording> {
  const started = options.now || new Date();
  const backupId = `backup-${randomUUID()}`;
  const safeRoom = sanitizeLiveBackupFilePart(options.roomId, 'room');
  const stamp = started.toISOString().replace(/[:.]/g, '-');
  const fileName = `${safeRoom}-${stamp}-live-backup.mp4`;
  const rootDir = options.rootDir || getLiveBackupRootDir();
  const roomDir = path.join(rootDir, safeRoom);
  await mkdir(roomDir, { recursive: true });

  return {
    backupId,
    roomId: options.roomId,
    fileName,
    filePath: path.join(roomDir, fileName),
    startedAt: started.toISOString(),
    status: 'recording',
  };
}

/**
 * The backup never runs an encode of its own: a second real-time x264 encode
 * next to the live one is more than a free instance's CPU can give.
 *
 * - program-flv (encode-once, the default): a stream copy of the H.264/AAC
 *   program the destinations receive, like the watch page's HLS writer.
 * - studio-webm (per-destination encoding): the studio's upload, with the
 *   video copied; only possible when the browser sent H.264.
 *
 * Returns null when no copy is possible (studio-webm with VP8 input).
 */
export function createFfmpegLiveBackupArgs(outputPath: string, options: FfmpegLiveBackupOptions): string[] | null {
  const audio = normalizeAudioConfig(options.audio);
  const maxBytes = Math.max(MIN_LIVE_BACKUP_MAX_BYTES, Math.round(options.maxBytes || DEFAULT_LIVE_BACKUP_MAX_BYTES));
  const output = ['-movflags', '+faststart', '-fs', String(maxBytes), '-f', 'mp4', outputPath];
  const source = options.source ?? 'program-flv';

  if (source === 'program-flv') {
    return [
      '-hide_banner',
      '-loglevel', 'warning',
      '-f', 'flv',
      '-i', 'pipe:0',
      '-c', 'copy',
      ...output,
    ];
  }

  if (options.videoMode !== 'copy') return null;
  return [
    '-hide_banner',
    '-loglevel', 'warning',
    '-fflags', '+genpts',
    '-f', 'webm',
    '-i', 'pipe:0',
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', `${Math.round(audio.audioBitsPerSecond / 1000)}k`,
    '-ar', String(audio.sampleRate),
    '-ac', String(audio.channelCount),
    ...output,
  ];
}

export async function refreshLiveBackupSize(recording: LiveBackupRecording): Promise<LiveBackupRecording> {
  try {
    const file = await stat(recording.filePath);
    recording.sizeBytes = file.size;
  } catch {
    // A failed FFmpeg run may not create a file.
  }
  return recording;
}

/** FFmpeg -fs can stop with exit code zero while the studio is still live.
 * Retain the playable download, and carry the warning through cloud recovery.
 * A normal Stop always moves the backup to finalizing before closing stdin. */
export function markLiveBackupReady(recording: LiveBackupRecording, maxBytes: number): void {
  if (recording.status === 'recording') {
    recording.partialReason = (recording.sizeBytes ?? 0) >= maxBytes ? 'size-limit' : 'ended-early';
  }
  recording.status = 'ready';
}

export function toLiveBackupPublicStatus(recording: LiveBackupRecording): LiveBackupRecordingPublicStatus {
  return {
    backupId: recording.backupId,
    roomId: recording.roomId,
    fileName: recording.fileName,
    startedAt: recording.startedAt,
    ...(recording.stoppedAt ? { stoppedAt: recording.stoppedAt } : {}),
    status: recording.status,
    ...(recording.partialReason ? { partialReason: recording.partialReason } : {}),
    ...(recording.sizeBytes !== undefined ? { sizeBytes: recording.sizeBytes } : {}),
    ...(recording.status === 'ready' ? { downloadPath: `/rtmp/backups/${encodeURIComponent(recording.backupId)}/download` } : {}),
    ...(recording.error ? { error: recording.error } : {}),
    ...(recording.storageStatus ? { storageStatus: recording.storageStatus } : {}),
  };
}

/** What is kept in object storage so a backup can be found after a restart. */
export interface StoredLiveBackupRecord {
  backupId: string;
  roomId: string;
  fileName: string;
  startedAt: string;
  stoppedAt?: string;
  sizeBytes?: number;
  partialReason?: RtmpRelayBackupPartialReason;
  storageKey: string;
}

export function toStoredLiveBackupRecord(recording: LiveBackupRecording, storageKey: string): StoredLiveBackupRecord {
  return {
    backupId: recording.backupId,
    roomId: recording.roomId,
    fileName: recording.fileName,
    startedAt: recording.startedAt,
    ...(recording.stoppedAt ? { stoppedAt: recording.stoppedAt } : {}),
    ...(recording.partialReason ? { partialReason: recording.partialReason } : {}),
    ...(recording.sizeBytes !== undefined ? { sizeBytes: recording.sizeBytes } : {}),
    storageKey,
  };
}

export function parseStoredLiveBackupRecord(text: string | null): StoredLiveBackupRecord | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<StoredLiveBackupRecord>;
    const strings = [value.backupId, value.roomId, value.fileName, value.startedAt, value.storageKey];
    if (!strings.every((item) => typeof item === 'string' && item.length > 0)) return null;
    return {
      backupId: value.backupId!,
      roomId: value.roomId!,
      fileName: value.fileName!,
      startedAt: value.startedAt!,
      ...(typeof value.stoppedAt === 'string' ? { stoppedAt: value.stoppedAt } : {}),
      ...(value.partialReason === 'size-limit' || value.partialReason === 'gap' || value.partialReason === 'ended-early'
        ? { partialReason: value.partialReason } : {}),
      ...(typeof value.sizeBytes === 'number' ? { sizeBytes: value.sizeBytes } : {}),
      storageKey: value.storageKey!,
    };
  } catch {
    return null;
  }
}

/** Rebuild a finished backup from its stored record (the local file is gone). */
export function fromStoredLiveBackupRecord(record: StoredLiveBackupRecord, filePath: string): LiveBackupRecording {
  return {
    backupId: record.backupId,
    roomId: record.roomId,
    fileName: record.fileName,
    filePath,
    startedAt: record.startedAt,
    ...(record.stoppedAt ? { stoppedAt: record.stoppedAt } : {}),
    ...(record.partialReason ? { partialReason: record.partialReason } : {}),
    ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
    status: 'ready',
    storageStatus: 'stored',
    storageKey: record.storageKey,
  };
}

export interface LiveBackupStorageTarget {
  /** Object keys for the MP4, the record by backup id, and the room's latest record. */
  keys: { video: string; record: string; latest: string };
  uploadFile: (input: { filePath: string; key: string; contentType: string }) => Promise<unknown>;
  putText: (key: string, body: string) => Promise<void>;
  removeFile?: (filePath: string) => Promise<void>;
}

/**
 * Copy a finished backup to object storage, so it survives a restart or the
 * free instance going to sleep. The local copy is then removed to free disk;
 * downloads come from storage.
 */
export async function storeLiveBackupRecording(
  recording: LiveBackupRecording,
  target: LiveBackupStorageTarget
): Promise<void> {
  recording.storageStatus = 'uploading';
  try {
    await target.uploadFile({ filePath: recording.filePath, key: target.keys.video, contentType: 'video/mp4' });
  } catch (err) {
    recording.storageStatus = 'failed';
    recording.storageError = err instanceof Error ? err.message : 'Backup upload failed';
    return;
  }
  recording.storageKey = target.keys.video;

  // The records only help find the backup after a restart; the MP4 is safe.
  const record = JSON.stringify(toStoredLiveBackupRecord(recording, target.keys.video));
  try {
    await target.putText(target.keys.record, record);
    await target.putText(target.keys.latest, record);
  } catch (err) {
    console.warn(`Live backup ${recording.backupId} record was not saved:`, err instanceof Error ? err.message : err);
  }
  await (target.removeFile || unlink)(recording.filePath).catch(() => undefined);
  // Last, so "stored" means downloads come from storage from now on.
  recording.storageStatus = 'stored';
}
