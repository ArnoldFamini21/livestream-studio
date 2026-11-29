import { getAacRecordingPriming } from './aacRecordingPriming.ts';

type Box = { start: number; end: number; type: string };
type Measure = (rate: number, channels: number, bitrate: number) => Promise<number>;
const HEADER_LIMIT = 128 * 1024;

function boxes(bytes: Uint8Array, start: number, end: number): Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result: Box[] = [];
  for (let i = start; i + 8 <= end;) {
    const size = view.getUint32(i);
    if (size < 8 || i + size > end) break;
    result.push({ start: i, end: i + size, type: String.fromCharCode(...bytes.subarray(i + 4, i + 8)) });
    i += size;
  }
  return result;
}

/** Add the audio editor's standard open-ended media edit to Chromium's fragmented MP4.
 * Only the small initialization segment changes. The fragments use moof-relative data offsets. */
export async function editNativeAacHeader(blob: Blob, bitrate: number, measure: Measure = getAacRecordingPriming, precedingFtyp = false): Promise<Blob> {
  const bytes = new Uint8Array(await blob.slice(0, HEADER_LIMIT).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const top = boxes(bytes, 0, bytes.length);
  const moov = top.find(box => box.type === 'moov');
  if (!moov || !(top[0]?.type === 'ftyp' || (precedingFtyp && moov.start === 0))
    || top.some(box => ['sidx', 'mfra', 'uuid'].includes(box.type))) return blob;
  const children = (parent: Box) => boxes(bytes, parent.start + 8, parent.end);
  const child = (parent: Box | undefined, type: string) => parent && children(parent).find(box => box.type === type);
  if (!child(moov, 'mvex')) return blob;
  const fragment = top.find(box => box.type === 'moof');
  // Chromium can dispatch ftyp, moov, and its first media fragment separately.
  if (!fragment && moov.end !== blob.size) return blob;
  const fragments = fragment ? children(fragment).filter(box => box.type === 'traf') : [];
  if ((fragment && !fragments.length) || fragments.some(traf => {
    const header = child(traf, 'tfhd');
    if (!header || header.end < header.start + 16) return true;
    const flags = view.getUint32(header.start + 8) & 0xffffff;
    return !(flags & 0x020000) || Boolean(flags & 1);
  })) return blob;

  for (const track of children(moov).filter(box => box.type === 'trak')) {
    const mdia = child(track, 'mdia');
    const handler = child(mdia, 'hdlr');
    if (!handler || handler.start + 20 > handler.end || view.getUint32(handler.start + 16) !== 0x736f756e) continue;
    const mediaHeader = child(mdia, 'mdhd');
    const table = child(child(mdia, 'minf'), 'stbl');
    const description = child(table, 'stsd');
    if (!mediaHeader || !description || child(track, 'edts') || child(table, 'sgpd') || child(table, 'sbgp')
      || description.end - description.start < 52 || view.getUint32(description.start + 12) !== 1) return blob;
    const [entry] = boxes(bytes, description.start + 16, description.end);
    if (entry?.type !== 'mp4a' || entry.end - entry.start < 36) return blob;
    const channels = view.getUint16(entry.start + 24);
    const rate = view.getUint32(entry.start + 32) / 65536;
    const version = view.getUint8(mediaHeader.start + 8);
    const scaleOffset = mediaHeader.start + (version === 1 ? 28 : 20);
    if (version > 1 || scaleOffset + 4 > mediaHeader.end || view.getUint32(scaleOffset) !== rate
      || ![44_100, 48_000].includes(rate) || ![1, 2].includes(channels)) return blob;
    const samples = await measure(rate, channels, bitrate);
    if (!Number.isInteger(samples) || samples <= 0 || samples > 4096) return blob;
    // edts { elst(version=0, count=1, duration=0, media_time=samples, rate=1) }.
    const edit = new ArrayBuffer(36);
    const fields = new DataView(edit);
    [36, 0x65647473, 28, 0x656c7374, 0, 1, 0, samples, 0x10000].forEach((value, i) => fields.setUint32(i * 4, value));
    view.setUint32(moov.start, moov.end - moov.start + edit.byteLength);
    view.setUint32(track.start, track.end - track.start + edit.byteLength);
    return new Blob([bytes.subarray(0, mdia!.start), edit, bytes.subarray(mdia!.start, moov.end), blob.slice(moov.end)], { type: blob.type });
  }
  return blob;
}

function supportsMeasuredAacPriming(): boolean {
  return typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent)
    && /(?:Chrome|Chromium)\/\d+/.test(navigator.userAgent);
}

/** Begin calibration during recorder preparation. When the initialization
 * segment reports a different format, its actual sample rate and channel count win. */
export function prewarmNativeAacPriming(track: MediaStreamTrack | undefined, bitrate: number): void {
  if (!track || !supportsMeasuredAacPriming()) return;
  const { sampleRate = 48000, channelCount = 2 } = track.getSettings();
  if ([44100, 48000].includes(sampleRate) && [1, 2].includes(channelCount)) {
    void getAacRecordingPriming(sampleRate, channelCount, bitrate);
  }
}

/** Preserve the native recorder and put the completed initialization segment on
 * its normal data event before disk writes, live transfers and integrity observers. */
export function correctNativeAacPriming(recorder: MediaRecorder): MediaRecorder {
  if (!supportsMeasuredAacPriming() || !recorder.mimeType.toLowerCase().includes('mp4a.40.2')) return recorder;
  let lookingForHeader = true;
  let precedingFtyp = false;
  let forwarding: Event | null = null;
  let pending: Promise<void> | null = null;
  const forward = (event: Event) => {
    forwarding = event;
    try { recorder.dispatchEvent(event); } finally { forwarding = null; }
  };
  const queue = (work: () => Promise<void> | void) => {
    const next = (pending ?? Promise.resolve()).then(work);
    pending = next;
    void next.finally(() => { if (pending === next) pending = null; });
  };
  recorder.addEventListener('dataavailable', event => {
    if (event === forwarding || (!lookingForHeader && !pending) || (lookingForHeader && !event.data.size)) return;
    event.stopImmediatePropagation();
    queue(async () => {
      let data = event.data;
      if (lookingForHeader) {
        try {
          const prefix = new DataView(await data.slice(0, 8).arrayBuffer());
          const onlyFtyp = !precedingFtyp && prefix.byteLength === 8 && prefix.getUint32(0) === data.size && prefix.getUint32(4) === 0x66747970;
          if (onlyFtyp) precedingFtyp = true;
          else {
            lookingForHeader = false;
            data = await editNativeAacHeader(data, recorder.audioBitsPerSecond, getAacRecordingPriming, precedingFtyp);
          }
        } catch { lookingForHeader = false; /* Preserve the original capture. */ }
      }
      forward(new BlobEvent('dataavailable', { data, timecode: event.timecode }));
    });
  }, true);
  recorder.addEventListener('stop', event => {
    if (event === forwarding || !pending) return;
    event.stopImmediatePropagation();
    queue(() => forward(new Event('stop')));
  }, true);
  return recorder;
}
