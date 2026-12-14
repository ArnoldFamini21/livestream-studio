import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import { readNotebookResult } from './colabTranscription.ts';
import type { RecordingTranscriptionResult } from './recordingTranscription.ts';
import { persistTranscriptJob, readTranscriptJob, withTranscriptProcessor } from './recordingTranscriptProject.ts';
import { createTranscriptEditDraft, type RecordingTranscriptProject } from './transcriptEditing.ts';
import {
  advanceTranscriptJob, createTranscriptJob, executeTranscription, isRunning,
  type TranscriptJob, type TranscriptionConfig,
} from './transcriptProcessing.ts';
import { transcriptProviders } from './transcriptProviders.ts';
import { sourceCues, validatedWords } from './transcriptReview.ts';
import { buildTranscriptTextFromWords } from './transcriptionWindows.ts';

type Listener = (job: TranscriptJob) => void;

/** Only the lock holder can mark a previous run interrupted. An active task in
 * another tab keeps ownership. Never auto-resubmit an upload after a reload. */
export async function reopenTranscriptJob(sessionId: string): Promise<TranscriptJob | null> {
  const current = await readTranscriptJob(sessionId);
  if (!current || !isRunning(current)) return current;
  return withTranscriptProcessor(async () => {
    const previous = await readTranscriptJob(sessionId);
    if (!previous || !isRunning(previous)) return previous;
    const next = advanceTranscriptJob(previous, {
      status: 'interrupted', error: previous.config.provider === 'openai'
        ? 'Processing was interrupted. Check OpenAI usage before starting again. Your source is safe.'
        : 'Processing was interrupted. Your source is safe. Start again when ready.',
    });
    await persistTranscriptJob(previous, next);
    return next;
  });
}

async function finish(
  job: TranscriptJob, transcript: RecordingTranscriptionResult, device?: string,
): Promise<RecordingTranscriptProject> {
  const words = validatedWords(transcript.words, job.duration);
  const project = {
    sourceId: job.sourceId, sourceSize: job.bytes, revision: 1,
    transcript: { ...transcript, words, text: buildTranscriptTextFromWords(words), durationSeconds: job.duration },
    edit: createTranscriptEditDraft(false),
  };
  if (!sourceCues(project).length) throw new Error('No usable subtitle timings were found.');
  const next = advanceTranscriptJob(job, { status: 'completed', artifact: { model: transcript.model, words: words.length, device } });
  await persistTranscriptJob(job, next, project);
  return project;
}

export async function importNotebookTranscript(previous: TranscriptJob, source: LocalRecordingFileRecord, output: Blob) {
  return withTranscriptProcessor(async () => {
    const result = await readNotebookResult(previous, source, output);
    return finish(previous, result.transcript, result.device);
  });
}

export async function cancelNotebook(previous: TranscriptJob) {
  return withTranscriptProcessor(async () => {
    const next = advanceTranscriptJob(previous, {
      status: 'cancelled',
      error: 'Import cancelled. Disconnect and delete the dedicated runtime in Colab if it is still running.',
    });
    await persistTranscriptJob(previous, next);
    return next;
  });
}

export async function runTranscriptJob(input: {
  file: LocalRecordingFileRecord;
  duration: number;
  config: TranscriptionConfig;
  previous: TranscriptJob | null;
  approved: boolean;
  pricePerMinute?: number;
  vocabulary?: string;
  signal: AbortSignal;
  onJob: Listener;
}) {
  return withTranscriptProcessor(async () => {
    const { file, duration, config, previous, onJob } = input;
    const deadline = AbortSignal.timeout(config.timeoutMinutes * 60_000);
    const storageFailure = new AbortController();
    const signal = AbortSignal.any([input.signal, deadline, storageFailure.signal]);
    signal.throwIfAborted();
    const initial = createTranscriptJob({
      projectId: file.sessionId, sourceId: file.id, bytes: file.blob.size, duration,
    }, config, previous, input.pricePerMinute);
    await persistTranscriptJob(previous, initial);
    onJob(initial);
    let saved = initial;
    let writing: Promise<void> | undefined;
    let writeError: unknown;
    let lastWrite = 0;
    try {
      const result = await executeTranscription(transcriptProviders[config.provider], {
        job: initial, file, signal, vocabulary: input.vocabulary,
        report(progress) {
          if (signal.aborted) return;
          const next = advanceTranscriptJob(saved, { status: 'processing', progress });
          onJob(next);
          const now = Date.now();
          if (writing || writeError || (saved.progress?.phase === progress.phase && now - lastWrite < 5000)) return;
          lastWrite = now;
          writing = persistTranscriptJob(saved, next)
            .then(() => { saved = next; })
            .catch(error => { writeError = error; storageFailure.abort(); })
            .finally(() => { writing = undefined; });
        },
      }, input.approved);
      await writing;
      if (writeError) throw writeError;
      signal.throwIfAborted();
      if (result.kind === 'handoff') {
        const next = advanceTranscriptJob(saved, { status: 'awaiting-import', manifestSha256: result.manifestSha256 });
        await persistTranscriptJob(saved, next);
        onJob(next);
        return { archive: result.archive };
      }
      return { project: await finish(saved, result.transcript, result.device) };
    } catch (error) {
      await writing;
      const cancelled = input.signal.aborted;
      const timedOut = deadline.aborted && !cancelled;
      const summary = cancelled ? 'Processing cancelled.' : timedOut ? 'Processing reached its time limit.'
        : 'Processing stopped. Check the audio or use a smaller model.';
      const next = advanceTranscriptJob(saved, {
        status: cancelled ? 'cancelled' : 'failed',
        error: summary + (config.provider === 'openai' ? ' Check OpenAI usage before retrying.' : ''),
      });
      await persistTranscriptJob(saved, next);
      onJob(next);
      if (writeError) throw writeError;
      if (!signal.aborted) throw error;
      return {};
    }
  });
}
