import { createHash } from 'node:crypto';
import pg from 'pg';
import { getPostgresAccountAuthConfig } from './accountAuth.js';

export interface EstimateSummary {
  limitMicros: number;
  reservedMicros: number;
}

export interface TranscriptBudget {
  summary(): Promise<EstimateSummary>;
  reserve(actor: string, id: string, seconds: number, ratePerMinute: number): Promise<'reserved' | 'duplicate' | 'exceeded'>;
  close(): Promise<void>;
}

// Estimated US dollars in integer millionths. A zero setting pauses new work.
// The amount is an operator preference. OpenAI does not supply a balance here.
export function parseEstimateLimit(value: string): number | null {
  const parts = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!parts) return null;
  return Number(parts[1]) * 1_000_000 + Number((parts[2] ?? '').padEnd(2, '0')) * 10_000;
}

export function estimateReservation(seconds: number, ratePerMinute: number) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) throw new Error('Invalid duration.');
  // Both approved rates are whole microdollars per second. Charge time to
  // the next whole second so a series of short requests still counts.
  const perSecond = ratePerMinute * 1_000_000 / 60;
  if (!Number.isSafeInteger(perSecond) || perSecond <= 0) throw new Error('Invalid estimate rate.');
  return Math.ceil(seconds) * perSecond;
}

const month = "date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC')::date";
const total = 'SELECT COALESCE(sum(micros), 0) AS reserved FROM studio_transcript_reservations WHERE billing_month = ' + month;
const lock = 'SELECT pg_advisory_xact_lock(1937012068, 1954051186)';

// A global estimate across the new timed and passage endpoints on every
// instance sharing this database. Keep a reservation on an ambiguous failure.
// Never store an account name, file identifier, transcript or audio here.
export class PostgresTranscriptBudget implements TranscriptBudget {
  private ready?: Promise<void>;

  constructor(private readonly pool: pg.Pool, private readonly limitMicros: number) {}

  private async transaction<T>(work: (db: pg.PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await db.query(lock);
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => { discard = true; });
      throw error;
    } finally { db.release(discard); }
  }

  private ensureTable() {
    this.ready ??= this.transaction(async db => {
      await db.query(`CREATE TABLE IF NOT EXISTS studio_transcript_reservations (
        request_hash BYTEA PRIMARY KEY, billing_month DATE NOT NULL,
        micros INTEGER NOT NULL CHECK (micros > 0)
      )`);
      await db.query('CREATE INDEX IF NOT EXISTS studio_transcript_month ON studio_transcript_reservations(billing_month)');
    }).catch(error => { this.ready = undefined; throw error; });
    return this.ready;
  }

  async summary() {
    await this.ensureTable();
    const result = await this.pool.query(total);
    return { limitMicros: this.limitMicros, reservedMicros: Number(result.rows[0].reserved) };
  }

  async reserve(actor: string, id: string, seconds: number, ratePerMinute: number) {
    const cost = estimateReservation(seconds, ratePerMinute);
    const digest = createHash('sha256').update(actor + '\0' + id).digest();
    await this.ensureTable();
    return this.transaction<'reserved' | 'duplicate' | 'exceeded'>(async db => {
      // One statement selects the UTC month and consumes the available
      // estimate. Concurrent instances wait on the transaction lock above.
      const row = await db.query(`WITH budget AS (SELECT (${total}) AS used)
        INSERT INTO studio_transcript_reservations (request_hash, billing_month, micros)
        SELECT $1, ${month}, $2::integer FROM budget WHERE used + $2::integer <= $3::bigint
        ON CONFLICT DO NOTHING RETURNING billing_month`, [digest, cost, this.limitMicros]);
      if (!row.rowCount) {
        const previous = await db.query('SELECT 1 FROM studio_transcript_reservations WHERE request_hash = $1', [digest]);
        return previous.rowCount ? 'duplicate' : 'exceeded';
      }
      // This new ledger contains only opaque request digests and estimates.
      await db.query(`DELETE FROM studio_transcript_reservations WHERE billing_month < ${month} - interval '1 month'`);
      return 'reserved';
    });
  }

  close() { return this.pool.end(); }
}

export function createTranscriptBudget(env: NodeJS.ProcessEnv): TranscriptBudget | undefined {
  if (env.OPENAI_TRANSCRIPT_WORKSPACE !== 'true' || !env.OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD?.trim()) return;
  const limit = parseEstimateLimit(env.OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD);
  const config = getPostgresAccountAuthConfig(env);
  if (limit === null || !config) return; // Configured but unavailable is rejected at the route.
  const pool = new pg.Pool({ ...config, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  pool.on('error', () => console.error('Transcript estimate database connection failed.'));
  return new PostgresTranscriptBudget(pool, limit);
}
