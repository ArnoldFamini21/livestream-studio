import { createHash } from 'node:crypto';
import { DEFAULT_TRANSCRIPTION_MODEL } from './transcription.js';

export const CHECK_MODEL = 'gpt-transcribe';
const TIMED_RETIREMENT = Date.parse('2027-02-26T00:00:00Z');

/** Estimates from OpenAI's per-minute model pages. Neither API credit nor a
 * subscription balance is exposed by the recording client. */
export function transcriptionCapabilities(env: NodeJS.ProcessEnv, now = Date.now()) {
  const configured = env.OPENAI_TRANSCRIPT_WORKSPACE === 'true' && Boolean(env.OPENAI_API_KEY?.trim());
  const timedModel = env.OPENAI_TRANSCRIPTION_MODEL?.trim() || DEFAULT_TRANSCRIPTION_MODEL;
  const timed = configured && timedModel === 'whisper-1' && now < TIMED_RETIREMENT;
  return {
    timed: timed ? { model: timedModel, pricePerMinute: .006 } : null,
    check: configured ? { model: CHECK_MODEL, pricePerMinute: .0045 } : null,
  };
}

/** Only Studio's canonical mono PCM envelope is accepted on the workspace
 * endpoints. Derive the duration from the samples, not client metadata. */
export function workspaceAudioDuration(bytes: unknown, limitSeconds: number): number | null {
  if (!Buffer.isBuffer(bytes) || bytes.length <= 44 || bytes.length % 2 || bytes.length > 44 + limitSeconds * 32_000
    || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8
    || bytes.toString('latin1', 8, 16) !== 'WAVEfmt ' || bytes.readUInt32LE(16) !== 16
    || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1
    || bytes.readUInt32LE(24) !== 16_000 || bytes.readUInt32LE(28) !== 32_000
    || bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16
    || bytes.toString('latin1', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== bytes.length - 44) return null;
  return (bytes.length - 44) / 32_000;
}

/** Guard against accidental repeats even on disconnect. No audio, plaintext
 * account identifier or result is retained here. Client jobs persist in IDB. */
export class TranscriptionRequests {
  private readonly seen = new Map<string, number>();

  claim(actor: string, id: string, now = Date.now()): boolean {
    if (!actor || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:[0-9]{1,3}$/i.test(id)) return false;
    const key = createHash('sha256').update(actor + '\0' + id).digest('hex');
    for (const [entry, until] of this.seen) if (until <= now) this.seen.delete(entry);
    if (this.seen.size >= 8000 || this.seen.has(key)) return false;
    this.seen.set(key, now + 4 * 60 * 60 * 1000);
    return true;
  }
}
