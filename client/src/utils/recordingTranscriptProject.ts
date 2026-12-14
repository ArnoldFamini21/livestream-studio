import {
  openRecordingDb,
  RECORDING_SESSION_STORE,
  RECORDING_TRANSCRIPT_STORE,
  transcriptJobKey,
} from './recordingLibraryStorage.ts';
import type { TranscriptJob } from './transcriptProcessing.ts';
import type { LocalRecordingSession } from '../hooks/useRecordingLibrary.ts';
import type { RecordingTranscriptProject } from './transcriptEditing.ts';

export async function readRecordingTranscriptProject(sessionId: string): Promise<RecordingTranscriptProject | null> {
  const db = await openRecordingDb();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(RECORDING_TRANSCRIPT_STORE, 'readonly')
        .objectStore(RECORDING_TRANSCRIPT_STORE).get(sessionId);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function saveRecordingTranscriptProject(sessionId: string, project: RecordingTranscriptProject): Promise<RecordingTranscriptProject> {
  const saved = { ...project, revision: (project.revision ?? 0) + 1 };
  const db = await openRecordingDb();
  try {
    await new Promise<void>((resolve, reject) => {
      let reason: Error | undefined;
      const transaction = db.transaction([RECORDING_SESSION_STORE, RECORDING_TRANSCRIPT_STORE], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(reason ?? transaction.error ?? new Error('The saved take is no longer in the library.'));
      const session = transaction.objectStore(RECORDING_SESSION_STORE).getKey(sessionId);
      session.onsuccess = () => {
        if (session.result === undefined) {
          transaction.abort();
          return;
        }
        const store = transaction.objectStore(RECORDING_TRANSCRIPT_STORE);
        const previous = store.get(sessionId);
        previous.onsuccess = () => {
          if ((previous.result?.revision ?? 0) !== (project.revision ?? 0)) {
            reason = new Error('This transcript changed in another tab. Reopen it before editing.');
            transaction.abort();
          } else store.put(saved, sessionId);
        };
      };
    });
    return saved;
  } finally {
    db.close();
  }
}

export async function readTranscriptJob(sessionId: string): Promise<TranscriptJob | null> {
  const db = await openRecordingDb();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(RECORDING_TRANSCRIPT_STORE).objectStore(RECORDING_TRANSCRIPT_STORE)
        .get(transcriptJobKey(sessionId));
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

/** Compare and write in a single transaction. A delayed worker, deleted session,
 * replaced track or another tab cannot overwrite a newer attempt or project. */
export async function persistTranscriptJob(
  previous: TranscriptJob | null,
  next: TranscriptJob,
  project?: RecordingTranscriptProject,
): Promise<void> {
  if (Boolean(project) !== (next.status === 'completed')
    || (project && (project.sourceId !== next.sourceId || project.sourceSize !== next.bytes
      || !project.transcript.words?.length || project.transcript.words.length !== next.artifact?.words))) {
    throw new Error('The transcript does not match its recording.');
  }
  const db = await openRecordingDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([RECORDING_SESSION_STORE, RECORDING_TRANSCRIPT_STORE], 'readwrite');
      const store = tx.objectStore(RECORDING_TRANSCRIPT_STORE);
      const key = transcriptJobKey(next.projectId);
      const media = tx.objectStore(RECORDING_SESSION_STORE).get(next.projectId);
      const existing = store.get(next.projectId);
      const current = store.get(key);
      let reason: Error | undefined;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(reason ?? tx.error ?? new Error('Could not save the transcription job.'));
      current.onsuccess = () => {
        const session = media.result as LocalRecordingSession | undefined;
        const job = current.result as TranscriptJob | undefined;
        if (!session?.files.some(file => file.id === next.sourceId && file.size === next.bytes)) {
          reason = new Error('This track is no longer in the library.');
        } else if (job?.id !== previous?.id || job?.status !== previous?.status || existing.result) {
          reason = new Error('The recording changed in another tab. Reopen it to continue.');
        }
        if (reason) { tx.abort(); return; }
        if (project) store.put(project, next.projectId);
        store.put(next, key);
      };
    });
  } finally { db.close(); }
}

/** Browser-owned locks are released on process death, including during an
 * IndexedDB write. Manual Colab work holds no lock or background worker. */
export async function withTranscriptProcessor<T>(run: () => Promise<T>): Promise<T> {
  if (!navigator.locks) throw new Error('Use a secure browser with Web Locks to transcribe this recording.');
  return navigator.locks.request('studio-transcription', { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('A recording is being processed in another tab. Wait for it to finish.');
    return run();
  });
}
