import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocalRecordingFileRecord } from '../hooks/useRecordingLibrary.ts';
import type { RecordingTranscriptProject } from '../utils/transcriptEditing.ts';
import { exceedsStudioEstimate } from '../utils/transcriptProcessing.ts';
import { checkPassage, inspectOpenAI } from '../utils/transcriptProviders.ts';
import {
  cleanLabel, cueAt, exportTranscript, sourceCues, sourceTime,
  type ReviewCue, type TranscriptFormat,
} from '../utils/transcriptReview.ts';
import { StudioIcon } from './StudioIcon.tsx';

const pageSize = 60;
const formats: Record<TranscriptFormat, [string, string]> = {
  srt: ['Subtitles · SRT', 'application/x-subrip'],
  vtt: ['Web captions · VTT', 'text/vtt'],
  txt: ['Plain text · TXT', 'text/plain'],
  md: ['Markdown · MD', 'text/markdown'],
  json: ['Words and timing · JSON', 'application/json'],
};

interface Props {
  project: RecordingTranscriptProject;
  source: LocalRecordingFileRecord;
  onChange: (value: RecordingTranscriptProject) => void;
  onDownload: (blob: Blob, filename: string) => void;
}

function PassageCheck({ source, cue }: { source: LocalRecordingFileRecord; cue: ReviewCue }) {
  const [rate, setRate] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const seconds = cue.end - cue.start;
  if (seconds <= 0 || seconds > 30) return null;

  const check = async () => {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setError('');
    try {
      if (!rate) {
        const status = await inspectOpenAI(abort.signal, 'check');
        if (!status.available || !status.pricePerMinute) throw new Error(status.reason);
        if (exceedsStudioEstimate(status, seconds)) throw new Error('This passage would exceed the Studio monthly estimate limit.');
        setRate(status.pricePerMinute);
      } else {
        setSuggestion(await checkPassage(source, cue.start, cue.end, rate, abort.signal));
      }
    } catch (reason) {
      setRate(undefined);
      setError(abort.signal.aborted ? 'Cancelled. Check usage before retrying.'
        : reason instanceof Error ? reason.message : 'OpenAI is unavailable.');
    } finally {
      request.current = null;
      setBusy(false);
    }
  };
  return <div className="tx-compare">
    {suggestion ? <><strong>OpenAI suggestion</strong><p>{suggestion}</p><p>Review against the audio. Your text is unchanged.</p></>
      : busy ? <button type="button" className="tx-button" onClick={() => request.current?.abort()}>
        {rate ? 'Cancel passage check' : 'Cancel availability check'}</button>
        : rate ? <>
          <p>Send only these {seconds.toFixed(1)} seconds of audio to OpenAI through Studio. GPT-Transcribe costs about ${(seconds / 60 * rate).toFixed(5)} for this passage. Share only authorized material.</p>
          <button type="button" className="tx-button" onClick={() => void check()}>Approve and send</button>
          <button type="button" className="tx-button" onClick={() => setRate(undefined)}>Cancel</button>
        </> : <button type="button" className="tx-link" onClick={() => void check()}>Check passage with OpenAI</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function WordEditor({ project, cue, index, onChange, onSelect }: Omit<Props, 'onDownload' | 'source'> & {
  cue: ReviewCue; index: number; onSelect: (index: number) => void;
}) {
  const review = project.review ?? {};
  const original = project.transcript.words![index].word;
  const value = review.corrections?.[index] ?? original;
  const [text, setText] = useState(value);
  const [speaker, setSpeaker] = useState(cue.speaker);
  const update = (wordValue: string, speakerValue: string) => {
    const correction = cleanLabel(wordValue, 256) || value;
    const name = cleanLabel(speakerValue, 60);
    if (correction === value && name === cue.speaker) return;
    const corrections = { ...review.corrections };
    if (correction === original) delete corrections[index];
    else corrections[index] = correction;
    const speakers = { ...review.speakers };
    if (name) speakers[cue.first] = name;
    else delete speakers[cue.first];
    onChange({ ...project, review: { ...review, speakers, corrections } });
  };
  return <section className="tx-inspector" aria-label="Correct passage">
    <div className="tx-row"><strong>Correct passage</strong>
      <span>{sourceTime(cue.start).slice(0, 8)}</span></div>
    <div className="tx-tokens" role="group" aria-label="Choose word to correct">
      {project.transcript.words!.slice(cue.first, cue.last + 1).map((word, offset) => {
        const id = cue.first + offset;
        return <button key={id} type="button" aria-pressed={id === index} onClick={() => onSelect(id)}>
          {review.corrections?.[id] ?? word.word}
        </button>;
      })}
    </div>
    <div className="tx-fields">
      <label>Correct word<input type="text" value={text} maxLength={256} onChange={e => {
        setText(e.target.value);
        update(e.target.value, speaker);
      }} onBlur={() => setText(value)} /></label>
      {value !== original && <button type="button" className="tx-link" onClick={() => {
        setText(original);
        update(original, speaker);
      }}>Restore “{original}”</button>}
      <label>Speaker for this passage<input type="text" value={speaker} maxLength={60} placeholder="Optional" onChange={e => {
        setSpeaker(e.target.value);
        update(text, e.target.value);
      }} onBlur={() => setSpeaker(cue.speaker)} /></label>
    </div>
    <label className="tx-check"><input type="checkbox" checked={cue.check}
      onChange={e => onChange({ ...project, review: { ...review, checks: { ...review.checks, [cue.first]: e.target.checked } } })} />
      Needs review
    </label>
  </section>;
}

export function TranscriptReview({ project, source, onChange, onDownload }: Props) {
  const [url, setUrl] = useState('');
  const [time, setTime] = useState(0);
  const [selected, setSelected] = useState(0);
  const [word, setWord] = useState(0);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [checksOnly, setChecksOnly] = useState(false);
  const [follow, setFollow] = useState(true);
  const [error, setError] = useState('');
  const [format, setFormat] = useState<TranscriptFormat>('srt');
  const [canCheck, setCanCheck] = useState(false);
  const player = useRef<HTMLMediaElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const { transcript } = project;
  const words = transcript.words ?? [];
  const cues = useMemo(() => sourceCues(project), [project]);
  const current = cueAt(cues, time);
  const selectedCue = cues[selected];
  const flagged = useMemo(() => cues.filter(c => c.check).length, [cues]);
  const search = query.trim().toLocaleLowerCase();
  const matches = useMemo(() => cues.map((cue, index) => ({ cue, index }))
    .filter(({ cue }) => (!checksOnly || cue.check) && (!search
      || (cue.speaker + ' ' + cue.text).toLocaleLowerCase().includes(search))), [cues, checksOnly, search]);
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const visiblePage = Math.min(page, pages - 1);
  const pageStart = visiblePage * pageSize;

  // Eligibility reads only the Studio session. Never send audio or start a
  // provider on playback. A separate explicit approval is tied to one cue.
  useEffect(() => {
    const abort = new AbortController();
    void inspectOpenAI(abort.signal, 'check').then(status => {
      if (!abort.signal.aborted) setCanCheck(status.available);
    }).catch(() => { /* Optional service. Offline editing still works. */ });
    return () => abort.abort();
  }, []);

  useEffect(() => {
    const href = URL.createObjectURL(source.blob);
    setUrl(href);
    return () => URL.revokeObjectURL(href);
  }, [source.blob]);

  useEffect(() => {
    if (current < 0 || !follow || search || checksOnly) return;
    const desired = Math.floor(current / pageSize);
    if (desired !== visiblePage) { setPage(desired); return; }
    const row = list.current?.querySelector('[aria-current="true"]');
    if (row && list.current) {
      const box = row.getBoundingClientRect(), bounds = list.current.getBoundingClientRect();
      if (box.top < bounds.top || box.bottom > bounds.bottom) list.current.scrollTop += box.top - bounds.top - bounds.height / 3;
    }
  }, [current, follow, visiblePage, search, checksOnly]);

  const seek = (index: number, token: number) => {
    setSelected(index);
    setWord(token);
    const at = words[token].start;
    if (player.current) player.current.currentTime = at;
    setTime(at);
  };
  const download = () => {
    try {
      const body = exportTranscript(project, format);
      const base = source.fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 96) || 'transcript';
      onDownload(new Blob([body], { type: formats[format][1] + ';charset=utf-8' }),
        base + (transcript.task === 'translate' ? '-english' : '-transcript') + '.' + format);
    } catch { setError('Cannot export the selected format. Check this transcript and try again.'); }
  };
  const metrics = transcript.notebook;
  const description = <>{transcript.task === 'translate' ? 'English translation' : project.review?.corrections && Object.keys(project.review.corrections).length ? 'Corrected draft' : 'Verbatim draft'}
        {" · "}{transcript.model.replace(/^whisper-(tiny|base|small)_timestamped \(in browser, (CPU|WebGPU)\)$/, 'Whisper $1 · $2')}{transcript.language && ' · ' + transcript.language.toUpperCase()}</>;
  const mediaProps = {
    controls: true, src: url || undefined, preload: 'metadata',
    'aria-label': 'Original recording', ref: (node: HTMLMediaElement | null) => { player.current = node; },
    onTimeUpdate: () => setTime(player.current?.currentTime ?? 0),
    onError: () => setError('This browser cannot play the original track. Your transcript is still available.'),
  } as const;

  return <div className="tx-review">
    <div className="tx-source">
      <div className="tx-preview">
        {source.kind === 'audio' || source.blob.type.startsWith('audio/')
          ? <audio {...mediaProps} /> : <video {...mediaProps} playsInline />}
      </div>
      {metrics ? <details className="tx-meta">
        <summary>{description}</summary>
        <p>Reported by notebook · {metrics.hardware} · {metrics.precision}</p>
        <p>Model load {metrics.loadSeconds.toFixed(1)} s · Processing {metrics.inferenceSeconds.toFixed(1)} s</p>
      </details> : <p className="tx-meta">{description}</p>}
      {selectedCue && <WordEditor key={'word-' + word} project={project} cue={selectedCue} index={word}
        onChange={onChange} onSelect={id => seek(selected, id)} />}
      {canCheck && selectedCue && <PassageCheck key={'cue-' + selectedCue.first} source={source} cue={selectedCue} />}
    </div>
    <div className="tx-transcript">
      <div className="tx-row tx-toolbar">
        <label className="tx-search"><StudioIcon name="search" />
          <input type="search" aria-label="Search transcript" placeholder="Search transcript" value={query} onChange={event => {
            setQuery(event.target.value); setPage(0);
          }} />
        </label>
        <button type="button" className="tx-button" aria-pressed={checksOnly} disabled={!flagged && !checksOnly} onClick={() => { setChecksOnly(!checksOnly); setPage(0); }}>
          Needs review · {flagged}
        </button>
      </div>
      <div className="tx-cues" ref={list} tabIndex={0} role="region" aria-label="Source transcript">
        {matches.length === 0 && <p role="status">{search ? 'No matching passages.' : 'No passages marked for review.'}</p>}
        {matches.slice(pageStart, pageStart + pageSize).map(({ cue, index }) =>
          <button key={cue.first} type="button" className={'tx-cue' + (index === selected ? ' is-selected' : '')}
            aria-current={index === current} onClick={() => seek(index, cue.first)}>
            <span className="tx-time">{sourceTime(cue.start).slice(0, 8)}</span>
            <span>{cue.speaker && <strong>{cue.speaker} · </strong>}
              {cue.text}{cue.check && <span className="tx-flag">Needs review</span>}</span>
          </button>)}
      </div>
      <div className="tx-row tx-navigation">
        <label className="tx-check"><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)} />Follow playback</label>
        {pages > 1 && <>
          <button type="button" className="tx-link" disabled={visiblePage === 0} onClick={() => { setFollow(false); setPage(visiblePage - 1); list.current?.scrollTo(0, 0); }}>Previous</button>
          <span>{visiblePage + 1} / {pages}</span>
          <button type="button" className="tx-link" disabled={visiblePage + 1 >= pages} onClick={() => { setFollow(false); setPage(visiblePage + 1); list.current?.scrollTo(0, 0); }}>Next</button>
        </>}
      </div>
      <div className="tx-row tx-export">
        <label>Original timing<select aria-label="Transcript export format" value={format} onChange={e => setFormat(e.target.value as TranscriptFormat)}>
          {Object.entries(formats).map(([id, [name]]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <button type="button" className="tx-button is-primary" onClick={download}>Download {format.toUpperCase()}</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}
