import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import { COLAB_MAX_SECONDS } from '../utils/colabTranscription.ts';
import { BROWSER_WHISPER_MODELS, getBrowserWhisperModel } from '../utils/transcriptionSettings.ts';
import { formatWorkspaceDuration, formatWorkspaceFileSize } from '../utils/workspaceDashboard.ts';
import {
  DEFAULT_TRANSCRIPTION_CONFIG, PROVIDER_NAMES, exceedsStudioEstimate, isRunning,
  type ComputeCapability, type ComputeProvider, type TranscriptJob, type TranscriptionConfig,
} from '../utils/transcriptProcessing.ts';
import { probeRecording, transcriptProviders } from '../utils/transcriptProviders.ts';
import { cancelNotebook, importNotebookTranscript, reopenTranscriptJob, runTranscriptJob } from '../utils/transcriptRunner.ts';
import type { RecordingTranscriptProject } from '../utils/transcriptEditing.ts';

const PREFERENCES = 'studio.transcript.compute.v1';
function preferences(): TranscriptionConfig {
  const d = DEFAULT_TRANSCRIPTION_CONFIG;
  try {
    const saved = JSON.parse(localStorage.getItem(PREFERENCES) || '{}');
    return { ...d,
      provider: saved.provider === 'openai' || saved.provider === 'browser' ? saved.provider : d.provider,
      notebookInput: saved.notebookInput === 'audio' ? 'audio' : d.notebookInput,
      estimateLimitCents: Number.isSafeInteger(saved.estimateLimitCents) && saved.estimateLimitCents >= 0
        ? saved.estimateLimitCents : undefined,
      model: getBrowserWhisperModel(saved.model).id, device: saved.device === 'cpu' ? 'cpu' : 'auto',
      hardware: ['CPU', 'T4', 'L4', 'A100', 'G4'].includes(saved.hardware) ? saved.hardware : d.hardware,
      timeoutMinutes: [15, 30, 60, 90, 120, 240].includes(saved.timeoutMinutes) ? saved.timeoutMinutes : d.timeoutMinutes,
    };
  } catch { return d; }
}

interface Props {
  files: LocalRecordingFileRecord[];
  preferredId: string;
  onDownload: (blob: Blob, name: string) => void;
  onReady: (project: RecordingTranscriptProject) => void;
}

const message = (reason: unknown) => reason instanceof Error ? reason.message : 'Could not process this recording.';

export function TranscriptSetup({ files, preferredId, onDownload, onReady }: Props) {
  const [config, setConfig] = useState(preferences);
  const [sourceId, setSourceId] = useState(preferredId);
  const [current, setCurrent] = useState<TranscriptJob | null>(null);
  const [opening, setOpening] = useState(true);
  const [duration, setDuration] = useState(0);
  const [capability, setCapability] = useState<ComputeCapability | null>(null);
  const [approved, setApproved] = useState(false);
  const [vocabulary, setVocabulary] = useState('');
  const [error, setError] = useState('');
  const [audioError, setAudioError] = useState('');
  const [busy, setBusy] = useState(false);
  const [archive, setArchive] = useState<Blob | null>(null);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(false);
  const file = files.find(item => item.id === sourceId) ?? files[0];
  const manual = config.provider === 'colab';
  const original = manual && config.notebookInput === 'source';
  const cloud = config.provider === 'openai';
  const awaiting = current?.status === 'awaiting-import';
  const running = Boolean(current && isRunning(current));
  const progress = running ? current?.progress : undefined;
  const estimate = (capability?.pricePerMinute ?? 0) * duration / 60;
  const tooLong = cloud ? duration > 2 * 3600 : manual && duration > COLAB_MAX_SECONDS;
  const monthly = cloud ? capability?.monthlyEstimate : undefined;
  const overMonthly = cloud && exceedsStudioEstimate(capability, duration);
  const overLimit = cloud && config.estimateLimitCents !== undefined && estimate * 100 > config.estimateLimitCents + 1e-9;
  const eligible = !opening && !busy && !running && !awaiting && Boolean(duration && capability?.available)
    && !tooLong && !overMonthly && !overLimit && (config.provider === 'browser' || approved);

  useEffect(() => {
    active.current = true;
    let mounted = true;
    void reopenTranscriptJob(file.sessionId).then(job => {
      if (!mounted) return;
      setCurrent(job);
      if (job && files.some(f => f.id === job.sourceId)) {
        setSourceId(job.sourceId);
        setConfig(job.config);
      }
      setOpening(false);
    }).catch(e => { if (mounted) setError(message(e)); });
    return () => {
      mounted = false;
      active.current = false;
      controller.current?.abort();
    };
  }, [file.sessionId, files]);

  useEffect(() => {
    if (opening || awaiting) return;
    const abort = new AbortController();
    setDuration(0);
    setAudioError('');
    setApproved(false);
    void probeRecording(file.blob, abort.signal).then(seconds => {
      if (!abort.signal.aborted) setDuration(seconds);
    }).catch(() => {
      if (!abort.signal.aborted) setAudioError('Choose another track with decodable audio up to four hours long.');
    });
    return () => abort.abort();
  }, [file, opening, awaiting]);

  useEffect(() => {
    if (opening || awaiting) return;
    const abort = new AbortController();
    setCapability(null);
    setApproved(false);
    void transcriptProviders[config.provider].inspect(abort.signal).then(value => {
      if (!abort.signal.aborted) setCapability(value);
    }).catch(() => {
      if (!abort.signal.aborted) setCapability({ available: false, reason: 'Cannot verify the processor. Check your connection or select this device.' });
    });
    return () => abort.abort();
  }, [config.provider, opening, awaiting]);

  function update(patch: Partial<TranscriptionConfig>) {
    setConfig(value => ({ ...value, ...patch }));
    setApproved(false);
    setError('');
  }
  async function generate(event: FormEvent) {
    event.preventDefault();
    if (!eligible || controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError('');
    try {
      const { provider, model, device, hardware, notebookInput, timeoutMinutes, estimateLimitCents } = config;
      try { localStorage.setItem(PREFERENCES, JSON.stringify({ provider, model, device, hardware, notebookInput, timeoutMinutes, estimateLimitCents })); }
      catch { /* Private windows can still process the current recording. */ }
      const result = await runTranscriptJob({
        file, duration, config, previous: current, approved, vocabulary, signal: abort.signal,
        pricePerMinute: capability?.pricePerMinute, onJob: job => { if (active.current) setCurrent(job); },
      });
      if (!active.current) return;
      if (result.project) onReady(result.project);
      else if (result.archive) setArchive(result.archive);
    } catch (reason) {
      if (active.current) setError(message(reason));
    } finally {
      controller.current = null;
      if (active.current) { setApproved(false); setBusy(false); }
    }
  }

  async function finishManual(output?: File) {
    if (!current || busy) return;
    setBusy(true);
    setError('');
    try {
      if (output) {
        const project = await importNotebookTranscript(current, file, output);
        if (active.current) onReady(project);
      } else {
        const cancelled = await cancelNotebook(current);
        if (active.current) { setCurrent(cancelled); setArchive(null); }
      }
    } catch (reason) { if (active.current) setError(message(reason)); }
    finally { if (active.current) setBusy(false); }
  }

  return <div className="tx-setup">
    {opening && !error && <p role="status">Opening this recording…</p>}
    {!opening && awaiting && current && <>
      <h3>Continue in Colab</h3>
      <p>{file.label} · {formatWorkspaceDuration(current.duration)} · {current.config.model} · {current.config.hardware} preferred</p>
      <ol className="tx-handoff">
        <li>
          <p>{archive ? 'Save the package and reusable notebook.' : 'Use your saved package. If you lost it, cancel this import and prepare a new one.'}</p>
          {archive && <button className="tx-button is-primary" onClick={() => onDownload(archive, 'studio-' + current.id + (original ? '.studio' : '.zip'))}>
            {original ? 'Download source package' : 'Download audio ZIP'}
          </button>}
          {' '}<a className="tx-button" download="studio-transcribe.ipynb" href="/studio-transcribe.ipynb">Download notebook</a>
        </li>
        <li>
          <p><a target="_blank" rel="noopener noreferrer" href="https://colab.research.google.com/">Open Google Colab ↗</a> and choose File → Upload notebook. Verify your allowance and use a private runtime. {original
            ? 'In the Files panel, upload the .studio package to /content. Wait for it to finish, then run the notebook.'
            : 'Run the notebook and select the audio ZIP when asked.'}</p>
        </li>
        <li>
          <p>Import the downloaded JSON here. After verifying it, disconnect and delete your dedicated runtime in Colab.</p>
          <label className="tx-file">Import transcript JSON<input disabled={busy} type="file" accept="application/json,.json" onChange={e => {
            const chosen = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (chosen) void finishManual(chosen);
          }} /></label>
        </li>
      </ol>
      <p>Studio cannot see your Google account, assigned GPU, balance or runtime status. Closing this window keeps the import pending.</p>
      <button className="tx-button" disabled={busy} onClick={() => void finishManual()}>Cancel import</button>
    </>}
    {!opening && !awaiting && <form onSubmit={generate}>
      <fieldset disabled={busy}>
        <legend>Generate transcript</legend>
        {files.length > 1 && <label>Recording track
          <select value={file.id} onChange={event => {
            if (event.target.value === file.id) return;
            setSourceId(event.target.value); setDuration(0); setError(''); setApproved(false);
          }}>
            {files.map(f => <option key={f.id} value={f.id}>{f.label} · {f.fileName}</option>)}
          </select>
        </label>}
        <div className="tx-grid">
          <label>Process with
            <select value={config.provider} onChange={e => {
              if (e.target.value === config.provider) return;
              setCapability(null);
              update({ provider: e.target.value as ComputeProvider, task: 'transcribe' });
            }}>
              {Object.entries(PROVIDER_NAMES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label>Spoken language
            <select value={config.language} onChange={e => update({ language: e.target.value as TranscriptionConfig['language'] })}>
              <option value="auto">Auto · including Taglish</option>
              <option value="en">English</option><option value="tl">Filipino / Tagalog</option>
            </select>
          </label>
        </div>
        {manual && <label>Send to Colab
          <select value={config.notebookInput ?? 'audio'} onChange={e => update({ notebookInput: e.target.value === 'source' ? 'source' : 'audio' })}>
            <option value="source">Original media · {formatWorkspaceFileSize(file.blob.size)} · least local processing</option>
            <option value="audio">Audio only · extract on this device</option>
          </select>
        </label>}
        <p className="tx-hint">{duration ? formatWorkspaceDuration(duration) + ' · ' : ''}
          {manual ? 'You upload the package yourself. Colab may use compute units.'
            : cloud ? 'Audio only via the Studio server. API credits and remaining balance are unverified.'
            : 'Audio stays in this browser. The first run downloads about ' + getBrowserWhisperModel(config.model).approxDownloadMb + ' MB of model data.'}
        </p>
        <details>
          <summary>Processing options</summary>
          <div className="tx-grid">
            {!cloud && <label>Whisper model<select value={config.model} onChange={e => update({ model: e.target.value as TranscriptionConfig['model'] })}>
              {BROWSER_WHISPER_MODELS.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select></label>}
            {manual ? <>
              <label>Preferred runtime<select value={config.hardware} onChange={e => update({ hardware: e.target.value as TranscriptionConfig['hardware'] })}>
                <option value="L4">L4 · Balanced</option><option value="T4">T4 · Economy</option>
                <option value="A100">A100 · Performance</option><option value="G4">G4 · Maximum</option><option value="CPU">CPU · int8</option>
              </select></label>
              <label>Output<select value={config.task} onChange={e => update({ task: e.target.value as TranscriptionConfig['task'] })}>
                <option value="transcribe">Verbatim draft</option><option value="translate">English translation</option>
              </select></label>
              <label>Vocabulary hints<input value={vocabulary} maxLength={240} placeholder="Names and uncommon terms" onChange={e => { setVocabulary(e.target.value); setApproved(false); }} /></label>
              <label className="tx-check"><input type="checkbox" checked={config.detectSilence} onChange={e => update({ detectSilence: e.target.checked })} />Detect silence</label>
            </> : !cloud && <label>Hardware<select value={config.device} onChange={e => update({ device: e.target.value as TranscriptionConfig['device'] })}>
              <option value="auto">WebGPU or local CPU</option><option value="cpu">Local CPU only</option>
            </select></label>}
            {cloud && <label>Limit per estimate (USD)
              <input type="number" min={0} step={.01} placeholder="Optional" defaultValue={
                config.estimateLimitCents === undefined ? '' : config.estimateLimitCents / 100
              } onChange={e => update({ estimateLimitCents: e.target.value === '' ? undefined : Math.round(e.target.valueAsNumber * 100) })} />
            </label>}
            <label>{manual ? 'Preparation limit' : 'Time limit'}
              <select value={config.timeoutMinutes} onChange={e => update({ timeoutMinutes: Number(e.target.value) })}>
                {[15, 30, 60, 90, 120, 240].map(n => <option key={n} value={n}>{n} minutes</option>)}
              </select>
            </label>
          </div>
          <p>One job at a time. No automatic paid fallback. {cloud && 'The limit checks this estimate. Actual billing and monthly credits are managed by OpenAI.'} {manual && 'Colab must provide the selected GPU or you must approve a different one. Verify the unit rate there. Disconnect after use.'}</p>
          {monthly && <p>Studio transcript estimates this month · ${(monthly.reservedMicros / 1_000_000).toFixed(4)} reserved of ${(monthly.limitMicros / 1_000_000).toFixed(2)}. Resets in UTC.</p>}
        </details>
        {overMonthly && <p role="alert">This recording would exceed the Studio monthly estimate limit. Choose this device.</p>}
        {tooLong && <p role="alert">OpenAI supports up to two hours here. Choose Google Colab for longer recordings.</p>}
        {overLimit && <p role="alert">The estimated ${estimate.toFixed(4)} exceeds your limit. Choose this device or adjust Processing options.</p>}
        {audioError && <p role="alert">{audioError}</p>}
        {capability && !capability.available && <p role="alert">{capability.reason}</p>}
        {capability?.available && config.provider !== 'browser' && !!duration && !tooLong && !overMonthly && !overLimit && !busy && <label className="tx-check">
          <input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
          {cloud ? 'Send this audio to OpenAI with Whisper 1. Estimated API cost $' + estimate.toFixed(4) + '. I have permission to share it.'
            : original ? 'I have permission to prepare the full recording for Colab, including video, audio, metadata and any hints.'
            : 'I have permission to prepare this audio and any hints for a private Colab session.'}
        </label>}
      </fieldset>
      {busy ? <div className="tx-progress">
        <p role="status">{progress?.detail || 'Preparing the recording…'}</p>
        {progress && progress.fraction > 0 ? <progress aria-label={progress.detail} value={progress.fraction} max={1} /> : <progress aria-label="Processing" />}
        <button type="button" className="tx-button" onClick={() => controller.current?.abort()}>Cancel</button>
      </div> : <>
        {current?.error && <p role="status">{current.error}</p>}
        <button className="tx-button is-primary" type="submit" disabled={!eligible}>
          {manual ? 'Prepare Colab package' : current ? 'Retry transcription' : 'Generate transcript'}
        </button>
      </>}
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
