import { useState, useRef, useCallback, useEffect } from 'react';
import {
  browserRecordingTrackStoreFactory,
  type RecordingTrackStore,
  type RecordingTrackStoreFactory,
} from '../utils/recordingTrackStore.ts';
import type { RecordingUploadTrackKind } from '@studio/shared';
import {
  getPreferredVideoRecordingMimeType,
  getRecordingFileExtension,
} from '../utils/recordingMimeTypes.ts';
import {
  createProgressiveRecordingUploader,
  isProgressiveUploadMimeType,
  toProgressiveUploadTrackId,
  type ProgressiveRecordingUploader,
  type ProgressiveUploadResult,
  type ProgressiveUploadState,
} from '../utils/progressiveRecordingUpload.ts';
import type { LocalProgressiveUploadConfig } from './useLocalRecording.ts';
import { RECORDING_INTERRUPTED_MESSAGE } from '../utils/studioRecordingStatus.ts';
import { timelineNow } from '../utils/recordingTakeManifest.ts';
import { stopPrimaryRecording, type PrimaryRecordingRecorder } from '../utils/primaryRecordingRecorder.ts';

export const PROGRAM_VIDEO_BITS_PER_SECOND = 20_000_000;
export const PROGRAM_AUDIO_BITS_PER_SECOND = 256_000;

export interface RecordingStreamInput {
  stream: MediaStream;
  name: string;
  isLocal: boolean;
  kind?: RecordingUploadTrackKind;
  cleanup?: () => void;
  recorder?: PrimaryRecordingRecorder;
}

export interface RecordingTrackResult {
  name: string;
  blob: Blob;
  kind?: RecordingUploadTrackKind;
  /** Recorded time, excluding pauses. */
  durationSeconds?: number;
}

export interface StartProgramRecordingOptions {
  progressiveUpload?: LocalProgressiveUploadConfig;
  /** Write the program straight into the host's recording folder. */
  storage?: RecordingTrackStoreFactory;
  onCaptureStarted?: (sourceId: string, startedAtMs: number) => void;
}

export interface ProgramProgressiveUploadHandle {
  finish(): Promise<ProgressiveUploadResult>;
}

interface ActiveProgramUpload {
  uploader: ProgressiveRecordingUploader;
  trackIds: Map<string, string>;
}


interface RecordingTrack {
  participantId: string;
  name: string;
  kind?: RecordingUploadTrackKind;
  recorder: PrimaryRecordingRecorder;
  chunkStore: RecordingTrackStore;
  finished: Promise<Blob>;
  cleanup?: () => void;
  cleanedUp?: boolean;
}

export function useRecording(roomName = 'Studio') {
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [recordingTime, setRecordingTime] = useState(0);
  const tracksRef = useRef<Map<string, RecordingTrack>>(new Map());
  const [uploadState, setUploadState] = useState<ProgressiveUploadState | null>(null);
  const progressiveUploadRef = useRef<ActiveProgramUpload | null>(null);
  const finishedUploadRef = useRef<ProgramProgressiveUploadHandle | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startTimeRef = useRef<number>(0);
  const pausedAtRef = useRef<number | null>(null);
  const accumulatedPausedMsRef = useRef<number>(0);

  // Bug fix #11: Guard against double-stop
  const stoppingRef = useRef<boolean>(false);
  const stopPromiseRef = useRef<Promise<Map<string, RecordingTrackResult>> | null>(null);

  const getMimeType = () => getPreferredVideoRecordingMimeType();

  const cleanupTrack = (track: RecordingTrack) => {
    if (track.cleanedUp) return;
    track.cleanedUp = true;
    try {
      track.cleanup?.();
    } catch (err) {
      console.warn(`Failed to clean up recording source for ${track.name}:`, err);
    }
  };

  const getElapsedSeconds = useCallback(() => {
    if (!startTimeRef.current) return 0;
    const endTime = pausedAtRef.current ?? timelineNow();
    return Math.max(0, Math.floor((endTime - startTimeRef.current - accumulatedPausedMsRef.current) / 1000));
  }, []);

  const startProgressiveUpload = (config: LocalProgressiveUploadConfig) => {
    const tracks = [...tracksRef.current.entries()];
    if (tracks.some(([, track]) => !isProgressiveUploadMimeType(track.recorder.mimeType || ''))) return;
    const seen = new Set<string>();
    const trackIds = new Map<string, string>();
    const sources = tracks.map(([id, track], index) => {
      const uploadTrackId = toProgressiveUploadTrackId(id, index, seen);
      trackIds.set(id, uploadTrackId);
      const mimeType = track.recorder.mimeType;
      return {
        id: uploadTrackId,
        label: track.name,
        kind: track.kind || 'iso',
        mimeType,
        snapshot: () => track.chunkStore.snapshot(mimeType),
      };
    });
    const uploader = createProgressiveRecordingUploader({
      ...config,
      onChange: (state) => setUploadState(state),
    });
    progressiveUploadRef.current = { uploader, trackIds };
    uploader.start(sources);
  };

  const pauseUpload = useCallback(() => {
    progressiveUploadRef.current?.uploader.pause();
  }, []);

  const resumeUpload = useCallback(() => {
    progressiveUploadRef.current?.uploader.resume();
  }, []);

  /** Returns the finished take's progressive upload once, after stopRecording() resolves. */
  const takeProgressiveUpload = useCallback((): ProgramProgressiveUploadHandle | null => {
    const handle = finishedUploadRef.current;
    finishedUploadRef.current = null;
    return handle;
  }, []);

  const startRecording = useCallback(
    (streams: Map<string, RecordingStreamInput>, options?: StartProgramRecordingOptions) => {
      // Bug fix #10: Guard against double-start
      if (tracksRef.current.size > 0 || stoppingRef.current) {
        streams.forEach((input) => input.cleanup?.());
        return false;
      }

      const mimeType = getMimeType();
      if (!mimeType && [...streams.values()].some(input => !input.recorder)) {
        console.error('No supported recording MIME type found');
        streams.forEach((input) => input.cleanup?.());
        return false;
      }

      setStorageWarning(null);
      stopPromiseRef.current = null;
      // Clear previous tracks
      tracksRef.current.forEach(cleanupTrack);
      tracksRef.current.clear();

      for (const [id, { stream, name, kind, cleanup, recorder: preparedRecorder }] of streams) {
        let recorder: PrimaryRecordingRecorder;
        try {
          recorder = preparedRecorder ?? new MediaRecorder(stream, {
            mimeType,
            videoBitsPerSecond: PROGRAM_VIDEO_BITS_PER_SECOND,
            audioBitsPerSecond: PROGRAM_AUDIO_BITS_PER_SECOND,
          });
        } catch (err) {
          console.error(`Failed to start recorder for ${name}:`, err);
          cleanup?.();
          continue;
        }

        const chunkStore = (options?.storage || browserRecordingTrackStoreFactory)({
          roomName, label: name, kind: kind || 'iso', mimeType: recorder.mimeType, sourceId: id,
        }, (message) => setStorageWarning(message));
        recorder.ondataavailable = (e) => chunkStore.append(e.data);
        let resolveFinished!: (blob: Blob) => void;
        let rejectFinished!: (error: unknown) => void;
        const finished = new Promise<Blob>((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
        // Attach immediately: recorder errors can stop capture before the user
        // presses Stop. The final data event is delivered before this handler.
        recorder.onstop = () => { void chunkStore.finish(recorder.mimeType).then(resolveFinished, rejectFinished); };
        recorder.onerror = () => setStorageWarning(RECORDING_INTERRUPTED_MESSAGE);
        const track: RecordingTrack = { participantId: id, name, kind, recorder, chunkStore, finished, cleanup };
        void finished.catch(() => {}); // stopRecording reports failures to its caller.
        tracksRef.current.set(id, track);
        const startedAtMs = timelineNow();
        try {
          recorder.start(1000); // Capture in 1-second chunks
        } catch (err) {
          console.error(`Failed to start recording for ${name}:`, err);
          tracksRef.current.delete(id);
          void chunkStore.discard();
          cleanupTrack(track);
          continue;
        }
        if (tracksRef.current.size === 1) startTimeRef.current = startedAtMs;
        options?.onCaptureStarted?.(id, startedAtMs);
      }

      if (tracksRef.current.size === 0) {
        return false;
      }


      pausedAtRef.current = null;
      accumulatedPausedMsRef.current = 0;
      timerRef.current = setInterval(() => {
        setRecordingTime(getElapsedSeconds());
      }, 1000);

      progressiveUploadRef.current?.uploader.stop();
      progressiveUploadRef.current = null;
      finishedUploadRef.current = null;
      setUploadState(null);
      if (options?.progressiveUpload) {
        try {
          startProgressiveUpload(options.progressiveUpload);
        } catch (err) {
          console.warn('Progressive program upload could not start; the program uploads after it ends:', err);
        }
      }

      setIsRecording(true);
      setIsPaused(false);
      return true;
    },
    [getElapsedSeconds, roomName]
  );

  const pauseRecording = useCallback(() => {
    if (!isRecording || isPaused || stoppingRef.current) return;

    let pausedAny = false;
    for (const [, track] of tracksRef.current) {
      if (track.recorder.state !== 'recording') continue;
      try {
        track.recorder.pause();
        pausedAny = true;
      } catch (err) {
        console.warn(`Failed to pause recording for ${track.name}:`, err);
      }
    }

    if (!pausedAny) return;
    pausedAtRef.current = timelineNow();
    setRecordingTime(getElapsedSeconds());
    setIsPaused(true);
  }, [getElapsedSeconds, isPaused, isRecording]);

  const resumeRecording = useCallback(() => {
    if (!isRecording || !isPaused || stoppingRef.current) return;

    let resumedAny = false;
    for (const [, track] of tracksRef.current) {
      if (track.recorder.state !== 'paused') continue;
      try {
        track.recorder.resume();
        resumedAny = true;
      } catch (err) {
        console.warn(`Failed to resume recording for ${track.name}:`, err);
      }
    }

    if (!resumedAny) return;
    const pausedAt = pausedAtRef.current;
    if (pausedAt !== null) {
      accumulatedPausedMsRef.current += timelineNow() - pausedAt;
    }
    pausedAtRef.current = null;
    setRecordingTime(getElapsedSeconds());
    setIsPaused(false);
  }, [getElapsedSeconds, isPaused, isRecording]);

  const stopRecording = useCallback((): Promise<Map<string, RecordingTrackResult>> => {
    if (stopPromiseRef.current) return stopPromiseRef.current;
    stoppingRef.current = true;
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    const tracks = [...tracksRef.current.entries()];
    const durationSeconds = getElapsedSeconds();
    const activeUpload = progressiveUploadRef.current;
    progressiveUploadRef.current = null;
    // Halt background cycles; finish() still uploads the remainder when the caller asks.
    activeUpload?.uploader.stop();
    stopPromiseRef.current = (async () => {
      try {
        const results = await Promise.all(tracks.map(async ([id, track]) => {
          try {
            const drain = stopPrimaryRecording(track.recorder, track.kind === 'program');
            if (drain) await drain;
          } catch {
            return [id, { name: track.name, kind: track.kind, durationSeconds, blob: await track.chunkStore.finish(track.recorder.mimeType) }] as const;
          }
          const blob = await track.finished;
          return [id, { name: track.name, kind: track.kind, durationSeconds, blob }] as const;
        }));
        if (activeUpload) {
          const finalBlobs = new Map<string, Blob>();
          for (const [id, result] of results) {
            const uploadTrackId = activeUpload.trackIds.get(id);
            if (uploadTrackId) finalBlobs.set(uploadTrackId, result.blob);
          }
          finishedUploadRef.current = { finish: () => activeUpload.uploader.finish(finalBlobs) };
        }
        return new Map(results);
      } finally {
        tracks.forEach(([, track]) => cleanupTrack(track));
        tracksRef.current.clear();
        pausedAtRef.current = null;
        accumulatedPausedMsRef.current = 0;
        setIsRecording(false); setIsPaused(false); setRecordingTime(0);
        stoppingRef.current = false;
      }
    })();
    return stopPromiseRef.current;
  }, []);

  const downloadRecordings = useCallback(async () => {
    const recordings = await stopRecording();
    for (const [, { name, blob }] of recordings) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const extension = getRecordingFileExtension(blob.type);
      a.download = `${name.replace(/\s+/g, '_')}_${new Date().toISOString().slice(0, 19)}.${extension}`;
      a.click();
      // Bug fix #13: Delay URL.revokeObjectURL to allow download to initiate
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  }, [stopRecording]);

  const formatTime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  // Bug fix #9: Cleanup on unmount - clear interval, stop recorders, clear tracks
  useEffect(() => {
    return () => {
      progressiveUploadRef.current?.uploader.stop();
      progressiveUploadRef.current = null;
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      pausedAtRef.current = null;
      accumulatedPausedMsRef.current = 0;
      for (const [, track] of tracksRef.current) {
        if (track.recorder.state !== 'inactive') {
          try {
            track.recorder.stop();
          } catch {
            void track.chunkStore.finish(track.recorder.mimeType);
          }
        }
        cleanupTrack(track);
      }
      tracksRef.current.clear();
    };
  }, []);

  return {
    isRecording,
    isPaused,
    storageWarning,
    recordingTime,
    formattedTime: formatTime(recordingTime),
    uploadState,
    pauseUpload,
    resumeUpload,
    takeProgressiveUpload,
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    downloadRecordings,
  };
}
