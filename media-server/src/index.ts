import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import ffmpegStaticPath from 'ffmpeg-static';
import type {
  RecordingExportSessionRequest,
  RtmpRelayDestination,
  RtmpRelayServerMessage,
  RtmpRelayStartPayload,
  LiveStreamTokenClaims,
  RecordingUploadTokenClaims,
} from '@studio/shared';
import { buildServiceHealthPayload } from '@studio/shared';
import {
  getLiveStreamTokenSecret,
  verifyLiveStreamToken,
  verifyWatchPlaybackToken,
  verifyRecordingUploadToken,
  verifySfuMembershipControlToken,
} from './auth.js';
import { buildMediaRelayPrometheusMetrics } from './metrics.js';
import { checkRtmpDestinationHosts } from './rtmpHostPolicy.js';
import { countActiveRelaySessions, isRelayCapacityAvailable } from './relayAdmission.js';
import { admitSecondaryProgram, getDualOutputIssue, isDualOutputSupported, SECONDARY_INPUT_TIMEOUT_MS } from './dualOutput.js';
import { checkPresentationRenderAdmission } from './presentationAdmission.js';
import { createPremiereHandler } from './premieres.js';
import { createEditReviewHandler } from './editReviews.js';
import { createRecordingRecoveryHandler } from './recordingRecovery.js';
import { authorizePresentationRender, isPresentationRenderAuthRequired } from './presentationAuth.js';
import {
  buildLiveBackupLatestKey,
  buildLiveBackupObjectKeys,
  buildLiveBackupRecordKey,
  buildRecordingExportObjectKey,
  createObjectStoragePresignedGetUrl,
  getObjectStorageText,
  getRecordingObjectStorageConfig,
  putObjectStorageText,
  uploadFileToObjectStorage,
  type ObjectStorageConfig,
} from './objectStorage.js';
import { buildAllowedOrigins, isAllowedOrigin, normalizeOrigin } from './origins.js';
import { parseControlMessage } from './protocol.js';
import { SfuManager } from './sfuManager.js';
import { RecordingUploadRevocations } from './uploadRevocations.js';
import { parseSfuAuthFrame, verifySfuIdentity } from './sfuAuth.js';
import { SfuMediaTransport } from './sfuTransport.js';
import { createSfuIceConfigProvider } from './sfuIceServers.js';
import {
  createFfmpegLiveBackupArgs,
  createLiveBackupRecording,
  fromStoredLiveBackupRecord,
  getLiveBackupMaxBytes,
  isLiveBackupRecordingEnabled,
  parseStoredLiveBackupRecord,
  refreshLiveBackupSize,
  markLiveBackupReady,
  storeLiveBackupRecording,
  toLiveBackupPublicStatus,
  type LiveBackupRecording,
} from './liveBackupRecording.js';
import {
  MAX_RECORDING_UPLOAD_CHUNK_BYTES,
  RecordingUploadError,
  RecordingUploadStore,
} from './recordingUpload.js';
import {
  createFfmpegExportRunner,
  RecordingExportJobError,
  RecordingExportJobStore,
} from './recordingExportJob.js';
import {
  MAX_PRESENTATION_RENDER_BYTES,
  PresentationRenderError,
  getPresentationRenderSourceFormat,
  getPresentationRendererHealth,
  isPresentationRenderQueueFull,
  tryReservePresentationRender,
  renderPresentationPreview,
  convertPresentationToPdf,
  type PresentationRendererHealth,
} from './presentationRender.js';
import {
  bytesForSeconds,
  createFfmpegArgs,
  createFfmpegEncoderArgs,
  createFfmpegSlateArgs,
  createFfmpegPushArgs,
  describeRelayVideoMode,
  getMaxRtmpDestinations,
  getRelayEncoderOptions,
  getRelayVideoMode,
  hasRemainingRelayWork,
  TRANSCODE_MAX_FRAME_RATE,
  TRANSCODE_MAX_PIXELS,
  isEncodeOnceEnabled,
  normalizeAudioConfig,
  normalizeVideoConfig,
  redactDestinationUrl,
  redactFfmpegLine,
  validateDestinations,
} from './rtmp.js';
import { WebmSinkFeed, WebmStreamTracker } from './webmStream.js';
import { FlvSinkFeed } from './flvStream.js';
import { FfmpegProgressParser, FfmpegRateMeter, type FfmpegProgress } from './ffmpegProgress.js';
import { FlvProgram, type FlvProgramSource } from './flvSplice.js';
import { rekeySessionDestinations } from './relayRekey.js';
import { getStudioReconnectHoldMs, isSameRelaySetup, shouldShowSlate } from './relayResume.js';
import { buildHeldBroadcastAnswer } from './heldBroadcast.js';
import {
  createTestWatchId,
  getCapacityRefusal,
  getTestStartIssue,
  getHeldBroadcastRefusal,
  isHeldRealBroadcast,
  isTestStreamSupported,
  mayStartDestination,
} from './testStream.js';
import {
  HLS_PLAYLIST_NAME,
  addWatchPlaybackToken,
  HlsViewerCounter,
  createFfmpegHlsArgs,
  getHlsContentType,
  isServableHlsFile,
  isValidWatchRoomId,
  prepareHlsRoomDir,
  removeHlsWriterDir,
  sweepStaleHlsWriterDirs,
} from './hlsOutput.js';
import {
  DESTINATION_LIVE_CONFIRM_MS,
  MAX_DESTINATION_RECONNECTS,
  MAX_UNCONFIRMED_DESTINATION_RECONNECTS,
  getDestinationReconnectDelayMs,
  getReconnectAttemptsAfterDrop,
} from './destinationReconnect.js';

const PORT = Number(process.env.PORT || process.env.MEDIA_SERVER_PORT || 3002);
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const SHUTDOWN_TIMEOUT_MS = 5_000;
// The MP4 faststart pass moves the media after input ends. Multi-hour
// backups can require minutes of disk I/O. Keep relay deadlines separate.
const BACKUP_FINALIZE_TIMEOUT_MS = 5 * 60_000;
const EXPORT_REQUEST_MAX_BYTES = 256 * 1024;
const MEDIA_HEALTH_CAPABILITY_CACHE_MS = 60_000;
const MAX_ENCODER_RESTARTS = 2;
const ENCODER_RESTART_DELAY_MS = 1_500;
// Seconds of media an FFmpeg input may queue before its feed skips ahead to
// the live edge. Without a bound, a slow destination or a CPU-starved encoder
// grows server memory without limit and viewers fall further behind.
const RELAY_INPUT_BACKLOG_SECONDS = 6;
const isProduction = process.env.NODE_ENV === 'production';

interface RelayProcess {
  destination: RtmpRelayDestination;
  process: ChildProcessByStdio<Writable, null, Readable>;
  /** Per-destination encode: the studio's WebM goes straight in. */
  feed: WebmSinkFeed | null;
  /** Encode-once: the shared encoder's FLV goes in and is copied to RTMP. */
  flvFeed: FlvSinkFeed | null;
  live: boolean;
  /** When this connection went live; a long-healthy connection resets the reconnect count. */
  liveSinceMs: number | null;
  /** Reports "live" once the connection has held (see markRelayReceivingMedia). */
  confirmTimer: ReturnType<typeof setTimeout> | null;
  /** Spawned after media began, so it resumes from the cached init segment. */
  joinedMidStream: boolean;
  /** Replaced because the shared encoder restarted; its exit is expected. */
  retired: boolean;
  exited: boolean;
}

interface EncoderProcess {
  process: ChildProcessByStdio<Writable, Readable, Readable>;
  feed: WebmSinkFeed;
  source: FlvProgramSource;
  exited: boolean;
}

/** "We'll be right back" on the program while the studio reconnects. */
interface SlateProcess {
  process: ChildProcessByStdio<null, Readable, Readable>;
  source: FlvProgramSource;
  startedAtMs: number;
  exited: boolean;
}

/** The watch page's HLS writer: a copy of the shared encode, no re-encode. */
interface HlsProcess {
  /** The studio's private watch id (never the room id, which admits guests). */
  roomId: string;
  dir: string;
  process: ChildProcessByStdio<Writable, null, Readable>;
  feed: FlvSinkFeed;
  exited: boolean;
}

interface BackupProcess {
  recording: LiveBackupRecording;
  process: ChildProcessByStdio<Writable, null, Readable>;
  /** Per-destination encoding: the studio's upload, video copied. */
  feed: WebmSinkFeed | null;
  /** Encode-once: a stream copy of the program the destinations receive. */
  flvFeed: FlvSinkFeed | null;
  exited: boolean;
}

interface RelaySession {
  /** The studio's connection; replaced when a studio that dropped reconnects. */
  client: WebSocket;
  started: boolean;
  stopping: boolean;
  claims: LiveStreamTokenClaims | null;
  /** The primary that owns this second program, including its reconnect hold. */
  secondaryOf: RelaySession | null;
  destinations: RtmpRelayDestination[];
  webm: WebmStreamTracker;
  /** One H.264 encode shared by every destination (RTMP_ENCODE_ONCE). */
  encodeOnce: boolean;
  encoder: EncoderProcess | null;
  encoderRestartAttempts: number;
  encoderRestartTimer: ReturnType<typeof setTimeout> | null;
  relaysStopRequested: boolean;
  relays: Map<string, RelayProcess>;
  backup: BackupProcess | null;
  backupStopTimer: ReturnType<typeof setTimeout> | null;
  hls: HlsProcess | null;
  stopTimers: Map<string, ReturnType<typeof setTimeout>>;
  restartTimers: Map<string, ReturnType<typeof setTimeout>>;
  restartAttempts: Map<string, number>;
  /** Destinations whose RTMP connection has held at least once this session. */
  confirmedDestinations: Set<string>;
  payload: RtmpRelayStartPayload | null;
  /** Encode-once: what the destinations receive, spliced across encoders. */
  program: FlvProgram | null;
  slate: SlateProcess | null;
  lastMediaAtMs: number;
  /** The studio's connection closed; the broadcast waits on the slate. */
  clientGone: boolean;
  /** A private test: no destination ever, no backup, output only at `testWatchId`. */
  test: boolean;
  /** The random private id of a test's HLS output (never the studio's watch id). */
  testWatchId: string | null;
  watchdog: ReturnType<typeof setInterval> | null;
}

const allowedOrigins = buildAllowedOrigins(process.env.CLIENT_URL, process.env.CLIENT_URLS);
const sessions = new Map<WebSocket, RelaySession>();
/** How long a broadcast waits on the slate for its studio: 3 minutes unless a shorter local check says otherwise. */
const STUDIO_RECONNECT_HOLD_MS = getStudioReconnectHoldMs(process.env);
const liveBackups = new Map<string, LiveBackupRecording>();
/** Rooms with a live HLS program, by room id. */
const liveWatchRooms = new Map<string, { dir: string; startedAt: string; viewers: HlsViewerCounter; protected: boolean }>();
const recordingUploads = new RecordingUploadStore();
let recordingExports: RecordingExportJobStore | null = null;
let recordingExportsFfmpegPath = '';
let recordingExportsStorageFingerprint = '';
let presentationRendererHealthCache: {
  expiresAt: number;
  value: PresentationRendererHealth;
} | null = null;

function sendJson(ws: WebSocket, message: RtmpRelayServerMessage) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(message));
}

function sendError(ws: WebSocket, code: string, message: string, destinationId?: string) {
  sendJson(ws, { type: 'error', payload: { code, message, destinationId } });
}

function getFfmpegPath(): string | null {
  return process.env.FFMPEG_PATH || ffmpegStaticPath || null;
}

async function getCachedPresentationRendererHealth(): Promise<PresentationRendererHealth> {
  const now = Date.now();
  if (presentationRendererHealthCache && presentationRendererHealthCache.expiresAt > now) {
    return presentationRendererHealthCache.value;
  }

  const value = await getPresentationRendererHealth();
  presentationRendererHealthCache = {
    expiresAt: now + MEDIA_HEALTH_CAPABILITY_CACHE_MS,
    value,
  };
  return value;
}

async function healthPayload() {
  const presentationRenderer = await getCachedPresentationRendererHealth();
  const dualOutputReady = Boolean(getFfmpegPath()) && isDualOutputSupported();
  return {
    ...buildServiceHealthPayload('media-server', process.env),
    capabilities: {
      liveRelay: {
        encodeOnce: isEncodeOnceEnabled(),
        maxDestinations: getMaxRtmpDestinations(),
        backlogSeconds: RELAY_INPUT_BACKLOG_SECONDS,
        // H.264 from the browser is copied; anything else is re-encoded,
        // capped at this size (and slow on a free instance).
        videoModes: ['copy', 'transcode'],
        transcodeMaxPixels: TRANSCODE_MAX_PIXELS,
        transcodeMaxFrameRate: TRANSCODE_MAX_FRAME_RATE,
      },
      dualOutput: {
        ready: dualOutputReady,
        message: dualOutputReady
          ? 'Send separate landscape and portrait programs in one broadcast.'
          : 'The media server needs FFmpeg, encode-once, and at least two destinations for simultaneous output.',
        details: { maxDestinations: getMaxRtmpDestinations() },
      },
      testStream: {
        ready: isTestStreamSupported(isEncodeOnceEnabled()),
        message: 'A private test stream can run before going live.',
      },
      // GET /rtmp/held: does the studio's room have a broadcast waiting on the slate?
      heldBroadcast: {
        ready: true,
        message: 'The studio can ask whether its broadcast is still on the air after a reload.',
      },
      presentationRenderer: {
        ready: presentationRenderer.ready,
        message: presentationRenderer.message,
        details: {
          dependencies: presentationRenderer.dependencies,
        },
      },
      recordingStorage: await getRecordingStorageHealth(),
    },
  };
}

/** Whether uploaded recordings survive a restart (object storage) or not (temp folder). */
async function getRecordingStorageHealth() {
  const persistent = Boolean(getRecordingObjectStorageConfig(process.env));
  const freeBytes = await recordingUploads.getFreeBytes();
  return {
    ready: persistent,
    // Free space for uploads on this instance's disk (shared with HLS and the live backup).
    ...(freeBytes !== null ? { freeBytes } : {}),
    storedUploadBytes: recordingUploads.getStoredBytes(),
    message: persistent
      ? 'Uploaded recordings are saved to object storage.'
      : 'Uploaded recordings are kept in a temporary folder and are lost when the media server restarts or sleeps. Set the RECORDING_STORAGE_* variables to keep them.',
  };
}

function getStorageFingerprint(config: ObjectStorageConfig | null): string {
  if (!config) return '';
  return JSON.stringify({
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    forcePathStyle: config.forcePathStyle,
    prefix: config.prefix,
    publicBaseUrl: config.publicBaseUrl,
  });
}

function getRecordingExportStore(): RecordingExportJobStore {
  const ffmpegPath = getFfmpegPath();
  if (!ffmpegPath) {
    throw new RecordingExportJobError(503, 'FFMPEG_UNAVAILABLE', 'FFmpeg binary is unavailable');
  }
  const storageConfig = getRecordingObjectStorageConfig();
  const storageFingerprint = getStorageFingerprint(storageConfig);
  if (
    !recordingExports ||
    recordingExportsFfmpegPath !== ffmpegPath ||
    recordingExportsStorageFingerprint !== storageFingerprint
  ) {
    recordingExports = new RecordingExportJobStore(
      createFfmpegExportRunner(ffmpegPath),
      storageConfig
        ? (input) => uploadFileToObjectStorage(storageConfig, {
          filePath: input.filePath,
          contentType: input.contentType,
          key: buildRecordingExportObjectKey({
            prefix: storageConfig.prefix,
            roomId: input.roomId,
            uploadId: input.uploadId,
            exportId: input.exportId,
            artifactId: input.artifactId,
            fileName: path.basename(input.filePath),
          }),
        })
        : undefined,
      recordingUploads.getUploadRoot()
    );
    recordingExportsFfmpegPath = ffmpegPath;
    recordingExportsStorageFingerprint = storageFingerprint;
  }
  return recordingExports;
}

/**
 * Splits FFmpeg's stderr into progress reports (from -progress pipe:2) and
 * log lines. Log lines are redacted and logged as before. Reports carry the
 * bitrate and speed over the last interval, not FFmpeg's running averages.
 */
function watchFfmpegStderr(
  child: { stderr: Readable },
  session: RelaySession,
  label: string,
  onProgress: (progress: FfmpegProgress) => void
) {
  const parser = new FfmpegProgressParser();
  const meter = new FfmpegRateMeter();
  child.stderr.on('data', (chunk: Buffer) => {
    const { reports, logLines } = parser.push(chunk);
    for (const line of logLines) {
      const redacted = redactFfmpegLine(line, session.destinations);
      if (redacted) console.warn(`ffmpeg ${label}: ${redacted}`);
    }
    for (const report of reports) {
      onProgress({ ...report, ...meter.sample(report, Date.now()) });
    }
  });
}

function roundStat(value: number | null, digits = 2): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function stopRelayProcess(session: RelaySession, relay: RelayProcess) {
  if (relay.exited) return;
  try {
    relay.process.stdin.end();
  } catch {
    // Process may already be exiting.
  }

  const timer = setTimeout(() => {
    if (!relay.exited) {
      relay.process.kill('SIGTERM');
    }
  }, SHUTDOWN_TIMEOUT_MS);
  session.stopTimers.set(relay.destination.id, timer);
}

function stopBackupProcess(session: RelaySession) {
  const backup = session.backup;
  if (!backup || backup.exited || backup.recording.status !== 'recording') return;
  backup.recording.status = 'finalizing';
  backup.recording.stoppedAt = new Date().toISOString();
  sendJson(session.client, {
    type: 'backup-recording-status',
    payload: toLiveBackupPublicStatus(backup.recording),
  });

  try {
    backup.process.stdin.end();
  } catch {
    // Process may already be exiting.
  }

  session.backupStopTimer = setTimeout(() => {
    if (!backup.exited) {
      backup.process.kill('SIGTERM');
    }
  }, BACKUP_FINALIZE_TIMEOUT_MS);
}

function stopRelays(session: RelaySession) {
  if (session.relaysStopRequested) return;
  // The shared FLV backup must receive the encoder's final output too.
  stopBackupProcess(session);
  session.relaysStopRequested = true;
  for (const relay of session.relays.values()) {
    stopRelayProcess(session, relay);
  }
}

/** End an FFmpeg input and kill the process if it does not exit on its own. */
function endProcess(child: ChildProcessByStdio<Writable, Readable | null, Readable>, isExited: () => boolean) {
  try {
    child.stdin.end();
  } catch {
    // Process may already be exiting.
  }
  setTimeout(() => {
    if (!isExited()) child.kill('SIGTERM');
  }, SHUTDOWN_TIMEOUT_MS);
}

function stopSession(session: RelaySession, reason?: string) {
  if (session.stopping) return;
  session.stopping = true;
  for (const timer of session.restartTimers.values()) {
    clearTimeout(timer);
  }
  session.restartTimers.clear();
  if (session.encoderRestartTimer) {
    clearTimeout(session.encoderRestartTimer);
    session.encoderRestartTimer = null;
  }
  if (!session.backup?.flvFeed) stopBackupProcess(session);
  stopHlsWriter(session);
  stopSlate(session);
  if (session.watchdog) {
    clearInterval(session.watchdog);
    session.watchdog = null;
  }
  // A broadcast held for a studio that never came back leaves the session list.
  if (session.clientGone && sessions.get(session.client) === session) sessions.delete(session.client);

  const encoder = session.encoder;
  if (encoder && !encoder.exited) {
    // Let the encoder flush its last frames into the destinations first; they
    // are stopped when its output ends, or after the shutdown timeout.
    endProcess(encoder.process, () => encoder.exited);
    setTimeout(() => stopRelays(session), SHUTDOWN_TIMEOUT_MS);
  } else {
    stopRelays(session);
  }

  for (const relay of session.relays.values()) {
    sendJson(session.client, {
      type: 'destination-status',
      payload: { destinationId: relay.destination.id, status: 'idle' },
    });
  }
  sendJson(session.client, { type: 'session-stopped', payload: { reason } });
  stopSecondaryProgram(session);
}

function stopSecondaryProgram(primary: RelaySession) {
  for (const session of new Set(sessions.values())) {
    if (session.secondaryOf === primary) stopSession(session, 'The main program ended.');
  }
}

function stopSessionIfNoRelayWork(session: RelaySession) {
  if (!session.started || session.stopping || session.encoderRestartTimer) return;
  const relayWork = Array.from(session.relays.entries()).map(([destinationId, relay]) => ({
    exited: relay.exited,
    restartPending: session.restartTimers.has(destinationId),
  }));
  if (hasRemainingRelayWork(relayWork)) return;
  stopSession(session, 'All RTMP destinations stopped.');
}

function getHlsPublication(session: RelaySession) {
  // Watch identifiers are separate from the studio ID that admits guests.
  // A test has its own random address and no watch invitation.
  if (session.test) return { watchId: session.testWatchId, protectedWatch: false };
  const protectedWatchId = session.claims?.protectedWatchId;
  return { watchId: protectedWatchId ?? session.claims?.watchId, protectedWatch: Boolean(protectedWatchId) };
}

async function spawnHlsWriter(session: RelaySession, ffmpegPath: string, payload: RtmpRelayStartPayload) {
  const program = session.program;
  const { watchId: roomId, protectedWatch } = getHlsPublication(session);
  if (!program || session.hls || !roomId || !isValidWatchRoomId(roomId) || session.stopping) return;
  let dir: string;
  try {
    dir = await prepareHlsRoomDir(roomId);
  } catch (err) {
    console.warn('Watch page HLS folder could not be prepared:', err instanceof Error ? err.message : err);
    return;
  }
  // The studio may reconnect with different watch claims while the folder is created.
  const current = getHlsPublication(session);
  if (session.stopping || session.hls || session.program !== program ||
      current.watchId !== roomId || current.protectedWatch !== protectedWatch) {
    await removeHlsWriterDir(dir);
    return;
  }
  const child = spawn(ffmpegPath, createFfmpegHlsArgs(dir), { stdio: ['pipe', 'ignore', 'pipe'] });
  const options = { video: normalizeVideoConfig(payload.video), audio: normalizeAudioConfig(payload.audio) };
  const feed = new FlvSinkFeed(child.stdin, program.stream, {
    maxBufferedBytes: bytesForSeconds(RELAY_INPUT_BACKLOG_SECONDS, options),
    onOverflow: () => console.warn('Watch page HLS writer fell behind; skipping ahead'),
    onError: (err) => console.warn(`Watch page HLS input closed: ${err.message}`),
  });
  feed.join();
  const hls: HlsProcess = { roomId, dir, process: child, feed, exited: false };
  session.hls = hls;
  liveWatchRooms.set(roomId, {
    dir,
    startedAt: new Date().toISOString(),
    viewers: new HlsViewerCounter(),
    protected: protectedWatch,
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8').trim();
    if (line) console.warn(`ffmpeg watch-page hls: ${line}`);
  });
  child.on('error', (err) => {
    hls.exited = true;
    console.warn('Watch page HLS writer failed:', err.message);
  });
  child.on('close', () => {
    hls.exited = true;
    if (session.hls === hls) session.hls = null;
    if (liveWatchRooms.get(roomId)?.dir === dir) liveWatchRooms.delete(roomId);
    // Allow segment reads already in progress to finish. Tests clean up immediately.
    setTimeout(() => { void removeHlsWriterDir(dir); }, session.test ? 0 : 15_000);
  });
}

function stopHlsWriter(session: RelaySession) {
  const hls = session.hls;
  if (!hls) return;
  session.hls = null;
  if (liveWatchRooms.get(hls.roomId)?.dir === hls.dir) liveWatchRooms.delete(hls.roomId);
  if (hls.exited) return;
  try {
    hls.process.stdin.end();
  } catch {
    // Already closed.
  }
  setTimeout(() => {
    if (!hls.exited) hls.process.kill('SIGTERM');
  }, SHUTDOWN_TIMEOUT_MS);
}

/**
 * Public watch page endpoints. The studio's private watch id is the
 * capability for open broadcasts. Protected broadcasts also require a signed playback grant.
 */
async function handleWatchRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const match = url.pathname.match(/^\/watch\/([^/]+)\/([^/]+)$/);
  if (!match) return false;
  const [, roomId, file] = match;

  // Public endpoints: a page on the studio origin gets CORS headers; a plain
  // media request with no Origin (Safari's native HLS, VLC) is served as is.
  if (getRequestOrigin(req) && !applyCorsHeaders(req, res)) {
    writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
    return true;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    writeJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  if (!isValidWatchRoomId(roomId)) {
    writeJson(res, 404, { error: 'Not found' });
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');
  const live = liveWatchRooms.get(roomId);
  let watchToken: string | null = null;
  let watchViewerId: string | undefined;
  if (live?.protected) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    watchToken = url.searchParams.get('watchToken');
    const secret = getLiveStreamTokenSecret();
    const grant = secret ? verifyWatchPlaybackToken(watchToken, roomId, secret) : null;
    if (!grant) {
      writeJson(res, 401, { error: 'Watch access required', code: 'WATCH_ACCESS_REQUIRED' });
      return true;
    }
    watchViewerId = grant.nonce;
  }

  if (file === 'status') {
    writeJson(res, 200, live
      ? { live: true, startedAt: live.startedAt, playlistPath: `/watch/${encodeURIComponent(roomId)}/${HLS_PLAYLIST_NAME}?generation=${encodeURIComponent(path.basename(live.dir))}${watchToken ? `&watchToken=${encodeURIComponent(watchToken)}` : ''}`, viewers: live.viewers.count() }
      : { live: false, viewers: 0 });
    return true;
  }
  if (!isServableHlsFile(file)) {
    writeJson(res, 404, { error: 'Not found' });
    return true;
  }
  // A writer directory is storage, never an alternate watch identifier.
  if (!live) {
    writeJson(res, 404, { error: 'This broadcast is not live' });
    return true;
  }
  const filePath = path.join(live.dir, file);
  let size = 0;
  let protectedPlaylist: string | undefined;
  try {
    if (file === HLS_PLAYLIST_NAME && watchToken) {
      protectedPlaylist = addWatchPlaybackToken(await readFile(filePath, 'utf8'), watchToken);
      size = Buffer.byteLength(protectedPlaylist);
    } else {
      size = (await stat(filePath)).size;
    }
  } catch {
    writeJson(res, 404, { error: 'Not ready yet' });
    return true;
  }
  if (liveWatchRooms.get(roomId) !== live) {
    writeJson(res, 404, { error: 'This broadcast is not live' });
    return true;
  }
  if (file === HLS_PLAYLIST_NAME) {
    const forwarded = req.headers['x-forwarded-for'];
    const viewerKey = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    live.viewers.record(watchViewerId || viewerKey);
  }
  res.writeHead(200, {
    'Content-Type': getHlsContentType(file),
    'Content-Length': String(size),
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  if (protectedPlaylist !== undefined) {
    res.end(protectedPlaylist);
    return true;
  }
  createReadStream(filePath)
    .on('error', (err) => {
      console.error('Watch page file stream failed:', err);
      res.destroy(err);
    })
    .pipe(res);
  return true;
}

function spawnRelay(
  session: RelaySession,
  ffmpegPath: string,
  destination: RtmpRelayDestination,
  payload: RtmpRelayStartPayload
) {
  // The last line of defence for a private test: no path may open a destination.
  if (!mayStartDestination(session)) {
    console.warn(`Refused to start destination ${destination.name}: this session is a private test`);
    return;
  }
  const options = getRelayEncoderOptions(payload);
  const program = session.encodeOnce ? session.program : null;
  const args = program ? createFfmpegPushArgs(destination) : createFfmpegArgs(destination, options);
  const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  const onInputError = (err: Error) => {
    console.warn(`ffmpeg ${relay.destination.name} input closed: ${err.message}`);
  };
  const backpressure = {
    maxBufferedBytes: bytesForSeconds(RELAY_INPUT_BACKLOG_SECONDS, options),
    onOverflow: () => {
      console.warn(`RTMP relay ${relay.destination.name} fell ${RELAY_INPUT_BACKLOG_SECONDS}s behind; skipping ahead to the live edge`);
      sendJson(session.client, {
        type: 'destination-status',
        payload: {
          destinationId: relay.destination.id,
          status: 'live',
          message: 'Upload to this destination is falling behind; skipping ahead to stay live.',
        },
      });
    },
    onRecover: (droppedBytes: number) => {
      const seconds = Math.max(1, Math.round(droppedBytes / Math.max(1, bytesForSeconds(1, options))));
      sendJson(session.client, {
        type: 'destination-status',
        payload: {
          destinationId: relay.destination.id,
          status: 'live',
          message: `Caught up: skipped about ${seconds}s to stay live.`,
        },
      });
    },
  };

  let feed: WebmSinkFeed | null = null;
  let flvFeed: FlvSinkFeed | null = null;
  let joinedMidStream: boolean;
  if (program) {
    // Copy-only uploader: a restart rejoins the shared encode at the next
    // keyframe, without re-encoding and without touching other destinations.
    flvFeed = new FlvSinkFeed(child.stdin, program.stream, { ...backpressure, onError: onInputError });
    joinedMidStream = flvFeed.join() === 'resync';
  } else {
    feed = new WebmSinkFeed(child.stdin, onInputError, backpressure);
    // A respawn joins mid-stream: FFmpeg gets the init segment first, then live
    // media from the next Cluster boundary. Other destinations are untouched.
    const join = feed.join(session.webm);
    if (join === 'no-init') {
      console.warn(`RTMP relay ${destination.name} restarted without a WebM init segment; FFmpeg may reject the stream`);
    }
    joinedMidStream = join !== 'from-start';
  }
  const relay: RelayProcess = {
    destination,
    process: child,
    feed,
    flvFeed,
    live: false,
    liveSinceMs: null,
    confirmTimer: null,
    joinedMidStream,
    retired: false,
    exited: false,
  };
  session.relays.set(destination.id, relay);

  sendJson(session.client, {
    type: 'destination-status',
    payload: { destinationId: relay.destination.id, status: 'connecting' },
  });

  console.log(`RTMP relay starting for ${relay.destination.name}: ${redactDestinationUrl(destination)}`);

  // What actually leaves the server for this platform, every ~2 s.
  watchFfmpegStderr(child, session, relay.destination.name, (progress) => {
    if (relay.exited || relay.retired || session.stopping || progress.ended) return;
    sendJson(session.client, {
      type: 'destination-stats',
      payload: {
        destinationId: relay.destination.id,
        bitrateKbps: roundStat(progress.bitrateKbps, 0),
        speed: roundStat(progress.speed),
        at: Date.now(),
      },
    });
  });

  child.on('error', (err) => {
    relay.exited = true;
    if (relay.retired) return;
    sendJson(session.client, {
      type: 'destination-status',
      payload: { destinationId: relay.destination.id, status: 'error', message: err.message },
    });
  });

  child.on('close', (code, signal) => {
    relay.exited = true;
    if (relay.confirmTimer) clearTimeout(relay.confirmTimer);
    relay.confirmTimer = null;
    if (relay.retired) return;
    const timer = session.stopTimers.get(relay.destination.id);
    if (timer) {
      clearTimeout(timer);
      session.stopTimers.delete(relay.destination.id);
    }

    if (session.stopping) return;

    const message = signal
      ? `FFmpeg exited from ${signal}`
      : `FFmpeg exited with code ${code ?? 'unknown'}`;

    const attempts = getReconnectAttemptsAfterDrop(
      session.restartAttempts.get(relay.destination.id) || 0,
      relay.liveSinceMs,
      Date.now()
    );
    // A respawn that dies before its first Cluster was still a live destination.
    // A destination that has never held a connection (a wrong key or URL)
    // gets a short budget so the error shows quickly.
    const maxAttempts = session.confirmedDestinations.has(relay.destination.id)
      ? MAX_DESTINATION_RECONNECTS
      : MAX_UNCONFIRMED_DESTINATION_RECONNECTS;
    if ((relay.live || relay.joinedMidStream) && attempts < maxAttempts) {
      const nextAttempt = attempts + 1;
      session.restartAttempts.set(relay.destination.id, nextAttempt);
      const delayMs = getDestinationReconnectDelayMs(nextAttempt);
      sendJson(session.client, {
        type: 'destination-status',
        payload: {
          destinationId: relay.destination.id,
          status: 'connecting',
          message: `Reconnecting (${nextAttempt}/${maxAttempts}) in ${Math.round(delayMs / 1000)} s`,
        },
      });
      const restartTimer = setTimeout(() => {
        session.restartTimers.delete(relay.destination.id);
        if (session.stopping) return;
        // The studio may have returned under other ids meanwhile: read the current ones.
        spawnRelay(session, ffmpegPath, relay.destination, session.payload ?? payload);
      }, delayMs);
      session.restartTimers.set(relay.destination.id, restartTimer);
      return;
    }

    console.warn(`RTMP relay ${relay.destination.name} stopped: ${message}`);
    sendJson(session.client, {
      type: 'destination-status',
      payload: {
        destinationId: relay.destination.id,
        status: 'error',
        message: session.confirmedDestinations.has(relay.destination.id)
          ? `Lost the connection to ${relay.destination.name} and could not reconnect. The other destinations are still live.`
          : `Could not connect to ${relay.destination.name}. Check the server URL and stream key, and that the platform is ready to receive.`,
      },
    });
    stopSessionIfNoRelayWork(session);
  });
}

/**
 * Media is flowing into a destination's uploader. That alone does not mean
 * the platform accepted the connection: a refused or rejected RTMP connection
 * ends about a second later. Report "live" only once it has held, so the
 * panel never shows a destination live that is not receiving anything.
 */
function markRelayReceivingMedia(session: RelaySession, relay: RelayProcess) {
  relay.live = true;
  relay.liveSinceMs = Date.now();
  relay.confirmTimer = setTimeout(() => {
    relay.confirmTimer = null;
    if (relay.exited || relay.retired || session.stopping) return;
    session.confirmedDestinations.add(relay.destination.id);
    sendJson(session.client, {
      type: 'destination-status',
      payload: { destinationId: relay.destination.id, status: 'live' },
    });
  }, DESTINATION_LIVE_CONFIRM_MS);
}

/**
 * Start the shared encoder. Its FLV output fans out to every destination's
 * copy-only uploader, so CPU cost no longer grows with the destination count.
 */
function spawnEncoder(
  session: RelaySession,
  ffmpegPath: string,
  payload: RtmpRelayStartPayload
): EncoderProcess {
  const options = getRelayEncoderOptions(payload);
  const program = session.program;
  if (!program) throw new Error('The live program is not ready.');
  const child = spawn(ffmpegPath, createFfmpegEncoderArgs(options), { stdio: ['pipe', 'pipe', 'pipe'] });
  const source = program.createSource('encoder');
  const feed = new WebmSinkFeed(child.stdin, (err) => {
    console.warn(`ffmpeg encoder input closed: ${err.message}`);
  }, {
    maxBufferedBytes: bytesForSeconds(RELAY_INPUT_BACKLOG_SECONDS, options),
    onOverflow: () => {
      console.warn(`Live encoder fell ${RELAY_INPUT_BACKLOG_SECONDS}s behind; skipping ahead to the live edge`);
      for (const relay of session.relays.values()) {
        if (relay.exited || relay.retired) continue;
        sendJson(session.client, {
          type: 'destination-status',
          payload: {
            destinationId: relay.destination.id,
            status: 'live',
            message: 'The server encoder is overloaded; skipping ahead to stay live.',
          },
        });
      }
    },
  });
  const join = feed.join(session.webm);
  if (join === 'no-init') {
    console.warn('Live encoder restarted without a WebM init segment; FFmpeg may reject the stream');
  }
  const encoder: EncoderProcess = { process: child, feed, source, exited: false };
  session.encoder = encoder;
  const modeDescription = describeRelayVideoMode(options);
  if (options.videoMode === 'copy') {
    console.log(`Live encoder starting for ${session.destinations.length} destination(s): ${modeDescription}`);
  } else {
    console.warn(`Live encoder starting for ${session.destinations.length} destination(s): ${modeDescription}`);
  }

  // On air at once for a new broadcast; after a restart, at its first keyframe.
  program.switchTo(source);
  child.stdout.on('data', (data: Buffer) => source.push(data));
  child.stdout.on('end', () => {
    if (session.stopping) stopRelays(session);
  });

  watchFfmpegStderr(child, session, 'encoder', (progress) => {
    if (encoder.exited || session.encoder !== encoder || session.stopping || progress.ended) return;
    sendJson(session.client, {
      type: 'encoder-stats',
      payload: {
        videoMode: options.videoMode,
        speed: roundStat(progress.speed),
        fps: roundStat(progress.fps, 1),
        bitrateKbps: roundStat(progress.bitrateKbps, 0),
        droppedFrames: progress.droppedFrames,
        duplicatedFrames: progress.duplicatedFrames,
        at: Date.now(),
      },
    });
  });

  let handled = false;
  const onExit = (message: string) => {
    encoder.exited = true;
    if (handled) return;
    handled = true;
    if (session.stopping) {
      stopRelays(session);
      return;
    }
    if (session.encoder !== encoder) return;
    // The studio is away: the slate is on air, and a new encoder starts when it returns.
    if (session.clientGone) return;

    // The destinations and the watch page stay connected: the program
    // splices the replacement encoder in at its first keyframe.
    const canResume = session.webm.joinPoint() !== null;
    if (canResume && session.encoderRestartAttempts < MAX_ENCODER_RESTARTS) {
      session.encoderRestartAttempts += 1;
      const attempt = session.encoderRestartAttempts;
      console.warn(`Live encoder stopped (${message}); restarting ${attempt}/${MAX_ENCODER_RESTARTS}`);
      for (const destination of session.destinations) {
        sendJson(session.client, {
          type: 'destination-status',
          payload: {
            destinationId: destination.id,
            status: 'live',
            message: `Restarting the encoder (${attempt}/${MAX_ENCODER_RESTARTS})`,
          },
        });
      }
      session.encoderRestartTimer = setTimeout(() => {
        session.encoderRestartTimer = null;
        if (session.stopping || session.clientGone) return;
        spawnEncoder(session, ffmpegPath, session.payload ?? payload);
      }, ENCODER_RESTART_DELAY_MS);
      return;
    }

    for (const destination of session.destinations) {
      sendJson(session.client, {
        type: 'destination-status',
        payload: { destinationId: destination.id, status: 'error', message: `Live encoder stopped: ${message}` },
      });
    }
    stopSession(session, 'The live encoder stopped.');
  };

  child.on('error', (err) => onExit(err.message));
  child.on('close', (code, signal) => {
    onExit(signal ? `FFmpeg exited from ${signal}` : `FFmpeg exited with code ${code ?? 'unknown'}`);
  });
  return encoder;
}

async function spawnLiveBackup(
  session: RelaySession,
  ffmpegPath: string,
  claims: LiveStreamTokenClaims,
  payload: RtmpRelayStartPayload
) {
  // A test leaves no recording behind that could be mistaken for a real one.
  if (session.test) return;
  if (!isLiveBackupRecordingEnabled()) {
    sendJson(session.client, {
      type: 'backup-recording-status',
      payload: {
        backupId: '',
        roomId: claims.roomId,
        fileName: '',
        startedAt: new Date().toISOString(),
        status: 'disabled',
      },
    });
    return;
  }

  const options = getRelayEncoderOptions(payload);
  const program = session.encodeOnce ? session.program : null;
  // The backup is always a stream copy. Without the shared program (per-
  // destination encoding) that needs H.264 from the browser.
  const backupSource = program ? 'program-flv' : 'studio-webm';
  if (!program && options.videoMode !== 'copy') {
    console.warn('Live backup skipped: it would need a second server encode of a VP8 upload');
    sendJson(session.client, {
      type: 'backup-recording-status',
      payload: {
        backupId: '',
        roomId: claims.roomId,
        fileName: '',
        startedAt: new Date().toISOString(),
        status: 'disabled',
        error: 'The server backup needs an H.264 upload from the studio browser.',
      },
    });
    return;
  }

  try {
    const maxBytes = getLiveBackupMaxBytes();
    const recording = await createLiveBackupRecording({
      roomId: claims.roomId,
      video: options.video,
      audio: options.audio,
      maxBytes,
    });
    const args = createFfmpegLiveBackupArgs(recording.filePath, {
      video: options.video,
      audio: options.audio,
      maxBytes,
      source: backupSource,
      videoMode: options.videoMode,
    });
    if (!args) throw new Error('The server backup cannot copy this stream.');
    const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    const onInputError = (err: Error) => {
      console.warn(`ffmpeg live backup ${recording.backupId} input closed: ${err.message}`);
    };
    const backpressure = {
      maxBufferedBytes: bytesForSeconds(RELAY_INPUT_BACKLOG_SECONDS * 2, options),
      onOverflow: () => {
        if (recording.status !== 'recording' || recording.partialReason) return;
        recording.partialReason = 'gap';
        sendJson(session.client, { type: 'backup-recording-status', payload: toLiveBackupPublicStatus(recording) });
        console.warn(`Live backup ${recording.backupId} fell behind; skipping ahead`);
      },
    };
    let feed: WebmSinkFeed | null = null;
    let flvFeed: FlvSinkFeed | null = null;
    if (program) {
      flvFeed = new FlvSinkFeed(child.stdin, program.stream, { ...backpressure, onError: onInputError });
      flvFeed.join();
    } else {
      feed = new WebmSinkFeed(child.stdin, onInputError, backpressure);
      feed.join(session.webm);
    }
    const backup: BackupProcess = {
      recording,
      process: child,
      feed,
      flvFeed,
      exited: false,
    };
    session.backup = backup;
    liveBackups.set(recording.backupId, recording);

    sendJson(session.client, {
      type: 'backup-recording-status',
      payload: toLiveBackupPublicStatus(recording),
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const line = redactFfmpegLine(chunk.toString('utf8').trim(), session.destinations);
      if (line) console.warn(`ffmpeg live backup ${recording.backupId}: ${line}`);
    });

    child.on('error', (err) => {
      backup.exited = true;
      recording.status = 'error';
      recording.error = err.message;
      if (!recording.stoppedAt) recording.stoppedAt = new Date().toISOString();
      sendJson(session.client, {
        type: 'backup-recording-status',
        payload: toLiveBackupPublicStatus(recording),
      });
    });

    child.on('close', (code, signal) => {
      backup.exited = true;
      if (session.backupStopTimer) {
        clearTimeout(session.backupStopTimer);
        session.backupStopTimer = null;
      }
      if (!recording.stoppedAt) recording.stoppedAt = new Date().toISOString();

      void refreshLiveBackupSize(recording).then(() => {
        if (code === 0 && !signal && (recording.sizeBytes || 0) > 0) {
          markLiveBackupReady(recording, maxBytes);
          const storageConfig = getRecordingObjectStorageConfig();
          if (storageConfig) {
            void storeLiveBackupRecording(recording, {
              keys: buildLiveBackupObjectKeys({
                prefix: storageConfig.prefix,
                roomId: recording.roomId,
                backupId: recording.backupId,
                fileName: recording.fileName,
              }),
              uploadFile: (input) => uploadFileToObjectStorage(storageConfig, input),
              putText: (key, body) => putObjectStorageText(storageConfig, key, body),
            }).then(() => {
              if (recording.storageStatus === 'failed') {
                console.warn(`Live backup ${recording.backupId} upload failed: ${recording.storageError}`);
              }
              sendJson(session.client, {
                type: 'backup-recording-status',
                payload: toLiveBackupPublicStatus(recording),
              });
            });
          }
        } else {
          recording.status = 'error';
          recording.error = signal
            ? `Backup recording stopped from ${signal}`
            : `Backup recording exited with code ${code ?? 'unknown'}`;
        }
        sendJson(session.client, {
          type: 'backup-recording-status',
          payload: toLiveBackupPublicStatus(recording),
        });
      }).catch((err) => {
        recording.status = 'error';
        recording.error = err instanceof Error ? err.message : 'Backup recording finalization failed';
        sendJson(session.client, {
          type: 'backup-recording-status',
          payload: toLiveBackupPublicStatus(recording),
        });
      });
    });
  } catch (err) {
    sendJson(session.client, {
      type: 'backup-recording-status',
      payload: {
        backupId: '',
        roomId: claims.roomId,
        fileName: '',
        startedAt: new Date().toISOString(),
        status: 'error',
        error: err instanceof Error ? err.message : 'Backup recording could not start',
      },
    });
  }
}

const SLATE_IMAGE_PATH = fileURLToPath(new URL('../assets/reconnecting-slate.jpg', import.meta.url));

function createRelaySession(ws: WebSocket): RelaySession {
  return {
    client: ws,
    started: false,
    stopping: false,
    claims: null,
    secondaryOf: null,
    destinations: [],
    webm: new WebmStreamTracker(),
    encodeOnce: false,
    encoder: null,
    encoderRestartAttempts: 0,
    encoderRestartTimer: null,
    relaysStopRequested: false,
    relays: new Map(),
    backup: null,
    backupStopTimer: null,
    hls: null,
    stopTimers: new Map(),
    restartTimers: new Map(),
    restartAttempts: new Map(),
    confirmedDestinations: new Set(),
    payload: null,
    program: null,
    slate: null,
    lastMediaAtMs: 0,
    clientGone: false,
    test: false,
    testWatchId: null,
    watchdog: null,
  };
}

/** The program fans out to every destination and the watch page. */
function createProgram(session: RelaySession): FlvProgram {
  return new FlvProgram((chunk) => {
    const hls = session.hls;
    if (hls && !hls.exited) hls.feed.write(chunk);
    const backup = session.backup;
    if (backup && !backup.exited && backup.recording.status === 'recording') backup.flvFeed?.write(chunk);
    for (const relay of session.relays.values()) {
      if (relay.exited || relay.retired || !relay.flvFeed) continue;
      if (!relay.flvFeed.write(chunk) || relay.live) continue;
      markRelayReceivingMedia(session, relay);
    }
  }, (source) => {
    // The studio's video is back on air.
    if (session.slate && source !== session.slate.source) {
      console.log('Studio video is back on air; slate off');
      stopSlate(session);
    }
  });
}

function startSlate(session: RelaySession): boolean {
  if (session.slate && !session.slate.exited) return true;
  const program = session.program;
  const payload = session.payload;
  const ffmpegPath = getFfmpegPath();
  if (!program || !payload || !ffmpegPath || session.stopping || !existsSync(SLATE_IMAGE_PATH)) return false;
  const options = getRelayEncoderOptions(payload);
  const child = spawn(ffmpegPath, createFfmpegSlateArgs(options, SLATE_IMAGE_PATH), { stdio: ['ignore', 'pipe', 'pipe'] });
  const source = program.createSource('slate');
  const slate: SlateProcess = { process: child, source, startedAtMs: Date.now(), exited: false };
  session.slate = slate;
  console.warn('Studio video stopped; the destinations see the reconnecting slate');
  child.stdout.on('data', (data: Buffer) => source.push(data));
  child.stderr.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8').trim();
    if (line) console.warn(`ffmpeg slate: ${line}`);
  });
  const onExit = () => {
    if (slate.exited) return;
    slate.exited = true;
    if (session.slate !== slate) return;
    session.slate = null;
    // Nothing else can keep the destinations going while the studio is away.
    if (session.clientGone) stopSession(session, 'The reconnecting slate stopped.');
  };
  child.on('error', onExit);
  child.on('close', onExit);
  program.switchTo(source);
  return true;
}

function stopSlate(session: RelaySession) {
  const slate = session.slate;
  if (!slate) return;
  session.slate = null;
  if (!slate.exited) slate.process.kill('SIGTERM');
}

/** Checked every second: slate on when the studio goes quiet, and the hold's time limit. */
function checkStudioInput(session: RelaySession) {
  if (!session.started || session.stopping || !session.program) return;
  const now = Date.now();
  if (session.secondaryOf) {
    if (now - session.lastMediaAtMs >= SECONDARY_INPUT_TIMEOUT_MS) {
      stopSession(session, 'The second program stopped sending media.');
    }
    return;
  }
  const slate = session.slate;
  if (slate && now - slate.startedAtMs >= STUDIO_RECONNECT_HOLD_MS) {
    stopSession(session, 'The studio did not reconnect.');
    return;
  }
  if (shouldShowSlate({
    lastMediaAtMs: session.lastMediaAtMs,
    nowMs: now,
    hasLiveDestination: session.confirmedDestinations.size > 0,
    slateOnAir: Boolean(slate),
  })) {
    startSlate(session);
  }
}

/** The studio's connection closed mid-broadcast: keep the destinations on the slate. */
function holdSession(session: RelaySession): boolean {
  if (!session.started || session.stopping || !session.program) return false;
  // The second program uses no slate or reconnect hold of its own.
  if (session.test || session.secondaryOf) return false;
  if (session.confirmedDestinations.size === 0) {
    console.log('Studio disconnected before any destination went live; nothing to hold');
    return false;
  }
  if (!startSlate(session)) return false;
  session.clientGone = true;
  // The returning studio sends a new WebM stream; this backup file ends here.
  stopBackupProcess(session);
  console.warn(`Studio disconnected from a live broadcast; holding for ${Math.round(STUDIO_RECONNECT_HOLD_MS / 1000)} s`);
  return true;
}

function findResumableSession(current: RelaySession, roomId: string, payload: RtmpRelayStartPayload): RelaySession | null {
  for (const candidate of sessions.values()) {
    if (candidate === current || !candidate.started || candidate.stopping || candidate.secondaryOf) continue;
    if (!candidate.program || !candidate.payload || candidate.claims?.roomId !== roomId) continue;
    if (isSameRelaySetup(candidate.payload, payload)) return candidate;
  }
  return null;
}

/** The studio reconnected: continue its broadcast on the new connection. */
async function resumeSession(
  ws: WebSocket,
  held: RelaySession,
  claims: LiveStreamTokenClaims,
  payload: RtmpRelayStartPayload,
  ffmpegPath: string,
  onResume: (session: RelaySession) => void
) {
  const previous = held.client;
  if (sessions.get(previous) === held) sessions.delete(previous);
  sessions.set(ws, held);
  held.client = ws;
  if (held.payload?.dualOutputId !== payload.dualOutputId || held.claims?.participantId !== claims.participantId) {
    stopSecondaryProgram(held);
  }
  const refreshHls = !held.test && (
    held.claims?.watchId !== claims.watchId || held.claims?.protectedWatchId !== claims.protectedWatchId
  );
  if (refreshHls) stopHlsWriter(held);
  held.claims = claims;
  // The returning studio names its destinations with ids of its own: from here
  // on every record and every message of this broadcast uses those.
  if (!rekeySessionDestinations(held, payload.destinations)) {
    console.warn('Resume refused to re-key: the destination lists do not match');
  }
  held.payload = payload;
  held.clientGone = false;
  held.lastMediaAtMs = Date.now();
  held.webm = new WebmStreamTracker();
  held.encoderRestartAttempts = 0;
  if (held.encoderRestartTimer) {
    clearTimeout(held.encoderRestartTimer);
    held.encoderRestartTimer = null;
  }
  onResume(held);
  // A connection that died without closing is replaced; its close is ignored.
  if (previous !== ws && previous.readyState === WebSocket.OPEN) previous.terminate();
  console.log(`Studio reconnected to its live broadcast in room ${claims.roomId}`);

  // The new encoder goes on air at its first keyframe; until then the slate
  // (or the last studio video) stays on.
  const old = held.encoder;
  spawnEncoder(held, ffmpegPath, payload);
  if (old && !old.exited) endProcess(old.process, () => old.exited);

  if (held.backup && !held.backup.exited && held.backup.recording.status !== 'finalizing') stopBackupProcess(held);
  await Promise.all([
    spawnLiveBackup(held, ffmpegPath, claims, payload),
    refreshHls ? spawnHlsWriter(held, ffmpegPath, payload) : undefined,
  ]);
  if (held.stopping) return;

  sendJson(ws, {
    type: 'session-started',
    payload: {
      roomId: claims.roomId,
      destinationIds: payload.destinations.map((destination) => destination.id),
      videoMode: getRelayVideoMode(payload.encoding),
      ...(held.testWatchId ? { test: { watchId: held.testWatchId } } : {}),
    },
  });
  for (const relay of held.relays.values()) {
    const id = relay.destination.id;
    const failed = relay.exited && !held.restartTimers.has(id);
    sendJson(ws, {
      type: 'destination-status',
      payload: {
        destinationId: id,
        status: failed ? 'error' : relay.live && !relay.exited && held.confirmedDestinations.has(id) ? 'live' : 'connecting',
        ...(failed ? { message: `Lost the connection to ${relay.destination.name}.` } : {}),
      },
    });
  }
}

async function handleStart(
  ws: WebSocket,
  session: RelaySession,
  payload: RtmpRelayStartPayload,
  onResume: (session: RelaySession) => void = () => {}
) {
  if (session.started) {
    sendError(ws, 'ALREADY_STARTED', 'This relay session is already live');
    return;
  }

  const secret = getLiveStreamTokenSecret();
  if (!secret) {
    sendError(ws, 'LIVE_STREAM_NOT_CONFIGURED', 'Live streaming is not configured on this server');
    return;
  }

  let claims: LiveStreamTokenClaims;
  try {
    claims = verifyLiveStreamToken(payload.token, secret);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid live stream token';
    sendError(ws, 'UNAUTHORIZED', message);
    ws.close(1008, 'Unauthorized');
    return;
  }

  const isTest = payload.test === true;
  const testIssue = getTestStartIssue(payload, isEncodeOnceEnabled());
  if (testIssue) {
    sendError(ws, 'TEST_NOT_ALLOWED', testIssue);
    return;
  }
  const destinationIssue = isTest
    ? null
    : validateDestinations(payload.destinations) || await checkRtmpDestinationHosts(payload.destinations);
  if (destinationIssue) {
    sendError(ws, 'INVALID_DESTINATIONS', destinationIssue);
    return;
  }
  const dualOutputIssue = getDualOutputIssue(payload);
  if (dualOutputIssue) {
    sendError(ws, 'INVALID_DUAL_OUTPUT', dualOutputIssue);
    return;
  }
  if (payload.dualOutput && !isDualOutputSupported()) {
    sendError(ws, 'DUAL_OUTPUT_UNAVAILABLE', 'This media server does not support simultaneous landscape and portrait.');
    return;
  }
  if (session.started || session.stopping || ws.readyState !== WebSocket.OPEN) {
    if (session.started) sendError(ws, 'ALREADY_STARTED', 'This relay session is already live');
    return;
  }

  const ffmpegPath = getFfmpegPath();
  if (!ffmpegPath) {
    sendError(ws, 'FFMPEG_UNAVAILABLE', 'FFmpeg binary is unavailable');
    return;
  }

  // A test never ends, replaces or resumes the broadcast this room has on hold.
  const heldRefusal = getHeldBroadcastRefusal({
    incomingIsTest: isTest,
    roomHasHeldBroadcast: Array.from(sessions.values()).some((other) => other !== session && isHeldRealBroadcast(other, claims.roomId)),
  });
  if (heldRefusal) {
    sendError(ws, heldRefusal.code, heldRefusal.message);
    return;
  }

  if (payload.dualOutput === 'secondary') {
    const admission = admitSecondaryProgram(sessions.values(), session, claims, payload);
    if (!admission.ok) {
      sendError(ws, admission.code, admission.message);
      return;
    }
    session.secondaryOf = admission.primary;
  } else {
    if (isEncodeOnceEnabled()) {
      const held = findResumableSession(session, claims.roomId, payload);
      if (held) {
        await resumeSession(ws, held, claims, payload, ffmpegPath, onResume);
        return;
      }
    }

    // The same studio restarting with new settings replaces its own held broadcast.
    for (const other of new Set(sessions.values())) {
      if (other !== session && other.started && other.claims?.roomId === claims.roomId) {
        if (other.clientGone) {
          stopSession(other, 'replaced by a new broadcast from the same studio');
        } else if (!isTest && !other.test && !other.secondaryOf && !other.stopping && (payload.dualOutput || other.payload?.dualOutput)) {
          sendError(ws, 'PRIMARY_PROGRAM_ALREADY_LIVE', 'This studio already has a running main program.');
          return;
        }
      }
    }
    if (!isRelayCapacityAvailable(sessions.values(), session)) {
      const running = Array.from(new Set(sessions.values())).find((other) => other !== session && other.started && !other.stopping && !other.secondaryOf);
      const refusal = getCapacityRefusal({ incomingIsTest: isTest, runningIsTest: Boolean(running?.test) });
      sendError(ws, refusal.code, refusal.message);
      return;
    }
  }

  session.started = true;
  session.test = isTest;
  session.testWatchId = isTest ? createTestWatchId() : null;
  session.claims = claims;
  session.destinations = payload.destinations;
  session.encodeOnce = isEncodeOnceEnabled();
  session.payload = payload;
  session.lastMediaAtMs = Date.now();
  if (session.encodeOnce) {
    session.program = createProgram(session);
    session.watchdog = setInterval(() => checkStudioInput(session), 1_000);
    session.watchdog.unref?.();
  }

  if (!session.secondaryOf) await spawnLiveBackup(session, ffmpegPath, claims, payload);
  if (session.stopping) return;

  if (session.encodeOnce) spawnEncoder(session, ffmpegPath, payload);

  for (const destination of payload.destinations) {
    spawnRelay(session, ffmpegPath, destination, payload);
  }
  if (session.encodeOnce && !session.secondaryOf) await spawnHlsWriter(session, ffmpegPath, payload);

  sendJson(session.client, {
    type: 'session-started',
    payload: {
      roomId: claims.roomId,
      destinationIds: payload.destinations.map((destination) => destination.id),
      videoMode: getRelayVideoMode(payload.encoding),
      ...(session.testWatchId ? { test: { watchId: session.testWatchId } } : {}),
    },
  });
}

function handleBinaryChunk(ws: WebSocket, session: RelaySession, data: RawData) {
  if (!session.started || session.stopping) {
    sendError(ws, 'SESSION_NOT_STARTED', 'Start the relay session before sending media');
    return;
  }

  const chunk = Buffer.isBuffer(data)
    ? data
    : Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data);
  const info = session.webm.push(chunk);
  session.lastMediaAtMs = Date.now();
  if (session.encodeOnce) {
    // Destinations go live when the encoder's output reaches them.
    const encoder = session.encoder;
    if (encoder && !encoder.exited) encoder.feed.write(chunk, info);
    // Studio video after a stall on the same connection: back on air at the next keyframe.
    const program = session.program;
    if (session.slate && encoder && !encoder.exited && program) {
      program.switchTo(encoder.source);
      if (program.activeSource === encoder.source) stopSlate(session);
    }
  } else {
    for (const relay of session.relays.values()) {
      if (relay.exited || !relay.feed || !relay.feed.write(chunk, info) || relay.live) continue;
      markRelayReceivingMedia(session, relay);
    }
  }
  const backup = session.backup;
  if (backup && !backup.exited && backup.recording.status === 'recording' && backup.feed) {
    backup.feed.write(chunk, info);
  }
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function getRequestOrigin(req: IncomingMessage): string | undefined {
  const origin = req.headers.origin;
  return Array.isArray(origin) ? origin[0] : origin;
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = getRequestOrigin(req);
  if (!isAllowedOrigin(origin, { allowedOrigins, production: isProduction })) return false;
  const normalized = origin ? normalizeOrigin(origin) : null;
  if (normalized) {
    res.setHeader('Access-Control-Allow-Origin', normalized);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-File-Name');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

function getBearerToken(req: IncomingMessage): string {
  const authorization = req.headers.authorization;
  const header = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || '';
}

const handlePremiereRequest = createPremiereHandler({ applyCors: applyCorsHeaders, writeJson, getFfmpegPath });
const handleEditReviewRequest = createEditReviewHandler({ applyCors: applyCorsHeaders, writeJson, readBody: readRequestBody });
const handleRecordingRecovery = createRecordingRecoveryHandler({ applyCors: applyCorsHeaders, writeJson });

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const recordingUploadRevocations = new RecordingUploadRevocations();

function issuedAtMs(claims: LiveStreamTokenClaims | RecordingUploadTokenClaims): number | undefined {
  return typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? claims.iat : undefined;
}

function authenticateRecordingUpload(
  req: IncomingMessage,
  roomId: string,
  bodyToken?: unknown,
  sessionId?: string,
  participantId?: string
): LiveStreamTokenClaims | RecordingUploadTokenClaims {
  const secret = getLiveStreamTokenSecret();
  if (!secret) {
    throw new RecordingUploadError(503, 'LIVE_STREAM_NOT_CONFIGURED', 'Recording uploads are not configured on this server');
  }
  const token = getBearerToken(req) || (typeof bodyToken === 'string' ? bodyToken.trim() : '');
  if (!token) {
    throw new RecordingUploadError(401, 'UNAUTHORIZED', 'Recording upload token is required');
  }
  let claims: LiveStreamTokenClaims | RecordingUploadTokenClaims;
  try {
    claims = verifyLiveStreamToken(token, secret);
  } catch {
    try {
      claims = verifyRecordingUploadToken(token, secret);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid recording upload token';
      throw new RecordingUploadError(401, 'UNAUTHORIZED', message);
    }
  }
  if (claims.roomId !== roomId) {
    throw new RecordingUploadError(403, 'ROOM_TOKEN_MISMATCH', 'Recording upload token does not match this room');
  }
  if (recordingUploadRevocations.isRevoked(claims.roomId, claims.participantId, issuedAtMs(claims))) {
    throw new RecordingUploadError(403, 'RECORDING_UPLOAD_REVOKED', 'The host removed this participant; their uploads are no longer accepted');
  }
  if ('purpose' in claims && claims.purpose === 'recording-upload') {
    if (!sessionId || claims.sessionId !== sessionId) {
      throw new RecordingUploadError(403, 'RECORDING_SESSION_MISMATCH', 'Recording upload token does not match this session');
    }
    if (participantId && claims.participantId !== participantId) {
      throw new RecordingUploadError(403, 'RECORDING_PARTICIPANT_MISMATCH', 'Recording upload token does not match this participant');
    }
  }
  return claims;
}

function authenticateHostRecordingRequest(req: IncomingMessage, roomId: string): LiveStreamTokenClaims {
  const secret = getLiveStreamTokenSecret();
  if (!secret) {
    throw new RecordingUploadError(503, 'LIVE_STREAM_NOT_CONFIGURED', 'Recording exports are not configured on this server');
  }
  const token = getBearerToken(req);
  if (!token) throw new RecordingUploadError(401, 'UNAUTHORIZED', 'A host recording token is required');
  let claims: LiveStreamTokenClaims;
  try {
    claims = verifyLiveStreamToken(token, secret);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid host recording token';
    throw new RecordingUploadError(401, 'UNAUTHORIZED', message);
  }
  if (claims.roomId !== roomId) {
    throw new RecordingUploadError(403, 'ROOM_TOKEN_MISMATCH', 'Recording token does not match this room');
  }
  return claims;
}

function authenticateLiveBackupRequest(req: IncomingMessage, roomId: string) {
  const claims = authenticateLiveBackupToken(req);
  if (claims.roomId !== roomId) {
    throw new RecordingUploadError(403, 'ROOM_TOKEN_MISMATCH', 'Live backup token does not match this room');
  }
  return claims;
}

function authenticateLiveBackupToken(req: IncomingMessage): LiveStreamTokenClaims {
  const secret = getLiveStreamTokenSecret();
  if (!secret) {
    throw new RecordingUploadError(503, 'LIVE_STREAM_NOT_CONFIGURED', 'Live backup downloads are not configured on this server');
  }
  const token = getBearerToken(req);
  if (!token) {
    throw new RecordingUploadError(401, 'UNAUTHORIZED', 'Live backup download token is required');
  }
  let claims: LiveStreamTokenClaims;
  try {
    claims = verifyLiveStreamToken(token, secret);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid live backup download token';
    throw new RecordingUploadError(401, 'UNAUTHORIZED', message);
  }
  return claims;
}

/** Load a backup from its record in object storage, after a restart or sleep. */
async function loadStoredLiveBackup(config: ObjectStorageConfig, recordKey: string): Promise<LiveBackupRecording | null> {
  const record = parseStoredLiveBackupRecord(await getObjectStorageText(config, recordKey));
  if (!record) return null;
  const backup = liveBackups.get(record.backupId) || fromStoredLiveBackupRecord(record, '');
  liveBackups.set(backup.backupId, backup);
  return backup;
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new RecordingUploadError(413, 'REQUEST_TOO_LARGE', 'Request body is too large');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new RecordingUploadError(413, 'REQUEST_TOO_LARGE', 'Request body is too large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const body = await readRequestBody(req, 32 * 1024);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new RecordingUploadError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
}

async function readOptionalJsonBody(req: IncomingMessage, maxBytes = 32 * 1024): Promise<unknown> {
  const body = await readRequestBody(req, maxBytes);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new RecordingUploadError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
}

function parseNonNegativeInteger(value: string | null, label: string, fallback?: number): number {
  if (value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new RecordingUploadError(400, 'INVALID_RECORDING_CHUNK', `${label} is required`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RecordingUploadError(400, 'INVALID_RECORDING_CHUNK', `${label} must be a non-negative integer`);
  }
  return parsed;
}

function isFinalChunk(value: string | null): boolean {
  return value === '1' || value === 'true';
}

function getArtifactContentType(format: string): string {
  if (format === 'wav') return 'audio/wav';
  if (format === 'mp3') return 'audio/mpeg';
  if (format === 'json') return 'application/json';
  return 'video/mp4';
}

function attachmentName(filePath: string): string {
  return path.basename(filePath).replace(/["\r\n]/g, '_') || 'recording-export';
}

function findLatestLiveBackup(roomId: string): LiveBackupRecording | null {
  const backups = Array.from(liveBackups.values())
    .filter((backup) => backup.roomId === roomId)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return backups[0] || null;
}

async function handleLiveBackupRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/rtmp/backups')) return false;

  if (!applyCorsHeaders(req, res)) {
    writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  try {
    if (url.pathname === '/rtmp/backups/latest' && req.method === 'GET') {
      const roomId = url.searchParams.get('roomId')?.trim() || '';
      if (!roomId) {
        throw new RecordingUploadError(400, 'INVALID_ROOM_ID', 'roomId is required');
      }
      authenticateLiveBackupRequest(req, roomId);
      const storageConfig = getRecordingObjectStorageConfig();
      const latest = findLatestLiveBackup(roomId) || (storageConfig
        ? await loadStoredLiveBackup(storageConfig, buildLiveBackupLatestKey(storageConfig.prefix, roomId)).catch((err) => {
          // A storage outage must not turn "no backup" into an error.
          console.warn('Live backup storage lookup failed:', err instanceof Error ? err.message : err);
          return null;
        })
        : null);
      if (!latest) {
        writeJson(res, 404, { error: 'No live backup recording found', code: 'LIVE_BACKUP_NOT_FOUND' });
        return true;
      }
      if (latest.status === 'ready') await refreshLiveBackupSize(latest);
      writeJson(res, 200, toLiveBackupPublicStatus(latest));
      return true;
    }

    const downloadMatch = url.pathname.match(/^\/rtmp\/backups\/([^/]+)\/download$/);
    if (downloadMatch && req.method === 'GET') {
      const [, backupId] = downloadMatch;
      const backup = liveBackups.get(backupId);
      if (!backup) {
        writeJson(res, 404, { error: 'Live backup recording not found', code: 'LIVE_BACKUP_NOT_FOUND' });
        return true;
      }
      authenticateLiveBackupRequest(req, backup.roomId);
      if (backup.status !== 'ready') {
        writeJson(res, 409, { error: 'Live backup recording is not ready', code: 'LIVE_BACKUP_NOT_READY' });
        return true;
      }
      if (!backup.filePath || !existsSync(backup.filePath)) {
        // Moved to object storage; download-link serves it from there.
        writeJson(res, 409, { error: 'Live backup recording is in storage; request a download link', code: 'LIVE_BACKUP_STORED' });
        return true;
      }
      await refreshLiveBackupSize(backup);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(backup.sizeBytes || 0),
        'Content-Disposition': `attachment; filename="${attachmentName(backup.fileName)}"`,
      });
      createReadStream(backup.filePath)
        .on('error', (err) => {
          console.error('Live backup recording stream failed:', err);
          res.destroy(err);
        })
        .pipe(res);
      return true;
    }

    const linkMatch = url.pathname.match(/^\/rtmp\/backups\/([^/]+)\/download-link$/);
    if (linkMatch && req.method === 'GET') {
      const [, backupId] = linkMatch;
      // Check the token before touching storage.
      const claims = authenticateLiveBackupToken(req);
      const storageConfig = getRecordingObjectStorageConfig();
      const backup = liveBackups.get(backupId) || (storageConfig
        ? await loadStoredLiveBackup(storageConfig, buildLiveBackupRecordKey(storageConfig.prefix, backupId))
        : null);
      if (!backup) {
        writeJson(res, 404, { error: 'Live backup recording not found', code: 'LIVE_BACKUP_NOT_FOUND' });
        return true;
      }
      if (claims.roomId !== backup.roomId) {
        throw new RecordingUploadError(403, 'ROOM_TOKEN_MISMATCH', 'Live backup token does not match this room');
      }
      if (!storageConfig || backup.storageStatus !== 'stored' || !backup.storageKey) {
        writeJson(res, 409, { error: 'Live backup recording is not in storage yet', code: 'LIVE_BACKUP_NOT_STORED' });
        return true;
      }
      const expiresInSeconds = 60 * 60;
      writeJson(res, 200, {
        url: createObjectStoragePresignedGetUrl(storageConfig, {
          key: backup.storageKey,
          expiresInSeconds,
          downloadFileName: attachmentName(backup.fileName),
          contentType: 'video/mp4',
        }),
        fileName: attachmentName(backup.fileName),
        expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      });
      return true;
    }

    const statusMatch = url.pathname.match(/^\/rtmp\/backups\/([^/]+)$/);
    if (statusMatch && req.method === 'GET') {
      const [, backupId] = statusMatch;
      const backup = liveBackups.get(backupId);
      if (!backup) {
        writeJson(res, 404, { error: 'Live backup recording not found', code: 'LIVE_BACKUP_NOT_FOUND' });
        return true;
      }
      authenticateLiveBackupRequest(req, backup.roomId);
      if (backup.status === 'ready') await refreshLiveBackupSize(backup);
      writeJson(res, 200, toLiveBackupPublicStatus(backup));
      return true;
    }

    writeJson(res, 404, { error: 'Live backup recording route not found' });
    return true;
  } catch (err) {
    if (err instanceof RecordingUploadError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    console.error('Live backup recording request failed:', err);
    writeJson(res, 500, { error: 'Live backup recording request failed', code: 'LIVE_BACKUP_REQUEST_FAILED' });
    return true;
  }
}

/**
 * GET /rtmp/held?roomId=ROOM: whether the studio's own room has a broadcast
 * waiting on the slate, authorised exactly like /rtmp/backups/latest. Read-only
 * and secret-free: only destination display names and connection state.
 */
async function handleHeldBroadcastRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/rtmp/held') return false;

  if (!applyCorsHeaders(req, res)) {
    writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  try {
    if (req.method !== 'GET') {
      writeJson(res, 405, { error: 'Held broadcast route not found' });
      return true;
    }
    const roomId = url.searchParams.get('roomId')?.trim() || '';
    if (!roomId) {
      throw new RecordingUploadError(400, 'INVALID_ROOM_ID', 'roomId is required');
    }
    authenticateLiveBackupRequest(req, roomId);
    res.setHeader('Cache-Control', 'no-store');
    writeJson(res, 200, buildHeldBroadcastAnswer({
      roomId,
      sessions: sessions.values(),
      nowMs: Date.now(),
      holdMs: STUDIO_RECONNECT_HOLD_MS,
    }));
    return true;
  } catch (err) {
    if (err instanceof RecordingUploadError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    console.error('Held broadcast request failed:', err instanceof Error ? err.message : 'unknown error');
    writeJson(res, 500, { error: 'Held broadcast request failed', code: 'HELD_BROADCAST_REQUEST_FAILED' });
    return true;
  }
}

async function handleRecordingUploadRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/recordings/')) return false;

  if (!applyCorsHeaders(req, res)) {
    writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  try {
    const distributedSessionMatch = url.pathname.match(/^\/recordings\/sessions\/([^/]+)\/([^/]+)$/);
    if (distributedSessionMatch && req.method === 'GET') {
      const [, roomId, sessionId] = distributedSessionMatch.map((value) => decodeURIComponent(value));
      authenticateHostRecordingRequest(req, roomId);
      writeJson(res, 200, recordingUploads.getDistributedSessionStatus(roomId, sessionId));
      return true;
    }

    const distributedExportMatch = url.pathname.match(/^\/recordings\/sessions\/([^/]+)\/([^/]+)\/exports$/);
    if (distributedExportMatch && req.method === 'POST') {
      const [, roomId, sessionId] = distributedExportMatch.map((value) => decodeURIComponent(value));
      authenticateHostRecordingRequest(req, roomId);
      // Export requests can carry a cleanup edit with up to 2000 kept ranges.
      const body = await readOptionalJsonBody(req, EXPORT_REQUEST_MAX_BYTES);
      const request = isRecord(body) ? body as RecordingExportSessionRequest : {};
      const exportStore = getRecordingExportStore();
      const job = await exportStore.createJob(
        recordingUploads.getDistributedExportSource(roomId, sessionId),
        request
      );
      void exportStore.startJob(job.exportId).catch((err) => {
        console.error('Distributed recording export job failed:', err);
      });
      writeJson(res, 202, job);
      return true;
    }

    if (url.pathname === '/recordings/uploads' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!isRecord(body) || typeof body.roomId !== 'string') {
        throw new RecordingUploadError(400, 'INVALID_RECORDING_UPLOAD', 'Invalid recording upload request');
      }
      const roomId = body.roomId;
      const claims = authenticateRecordingUpload(
        req,
        roomId,
        body.token,
        typeof body.sessionId === 'string' ? body.sessionId : undefined,
        typeof body.participantId === 'string' ? body.participantId : undefined
      );
      if ('purpose' in claims && claims.purpose === 'recording-upload') {
        body.participantId = claims.participantId;
        body.participantName = claims.participantName;
      }
      const session = await recordingUploads.createSession(body);
      writeJson(res, 201, session);
      return true;
    }

    const chunkMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)\/tracks\/([^/]+)\/chunks$/);
    if (chunkMatch && req.method === 'POST') {
      const [, uploadId, trackId] = chunkMatch;
      const session = recordingUploads.getSession(uploadId);
      authenticateRecordingUpload(req, session.roomId, undefined, session.sessionId, session.participantId);
      const data = await readRequestBody(req, MAX_RECORDING_UPLOAD_CHUNK_BYTES);
      const response = await recordingUploads.appendChunk({
        uploadId,
        trackId,
        sequence: parseNonNegativeInteger(url.searchParams.get('sequence'), 'sequence'),
        offset: url.searchParams.has('offset')
          ? parseNonNegativeInteger(url.searchParams.get('offset'), 'offset')
          : undefined,
        final: isFinalChunk(url.searchParams.get('final')),
        data,
      });
      writeJson(res, 200, response);
      return true;
    }

    const completeMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)\/complete$/);
    if (completeMatch && req.method === 'POST') {
      const [, uploadId] = completeMatch;
      const session = recordingUploads.getSession(uploadId);
      authenticateRecordingUpload(req, session.roomId, undefined, session.sessionId, session.participantId);
      const completion = await readOptionalJsonBody(req);
      writeJson(res, 200, recordingUploads.completeSession(uploadId, Date.now(), completion));
      return true;
    }

    const exportMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)\/exports$/);
    if (exportMatch && req.method === 'POST') {
      const [, uploadId] = exportMatch;
      const session = recordingUploads.getSession(uploadId);
      authenticateHostRecordingRequest(req, session.roomId);
      // Export requests can carry a cleanup edit with up to 2000 kept ranges.
      const body = await readOptionalJsonBody(req, EXPORT_REQUEST_MAX_BYTES);
      const request = isRecord(body) ? body as RecordingExportSessionRequest : {};
      const exportStore = getRecordingExportStore();
      const job = await exportStore.createJob(recordingUploads.getExportSource(uploadId), request);
      void exportStore.startJob(job.exportId).catch((err) => {
        console.error('Recording export job failed:', err);
      });
      writeJson(res, 202, job);
      return true;
    }

    const artifactMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)\/exports\/([^/]+)\/artifacts\/([^/]+)$/);
    if (artifactMatch && req.method === 'GET') {
      const [, uploadId, exportId, artifactId] = artifactMatch;
      const session = recordingUploads.getSessionForDelete(uploadId);
      authenticateHostRecordingRequest(req, session.roomId);
      const artifact = getRecordingExportStore().getArtifact(exportId, artifactId, uploadId);
      res.writeHead(200, {
        'Content-Type': getArtifactContentType(artifact.format),
        'Content-Disposition': `attachment; filename="${attachmentName(artifact.path)}"`,
      });
      createReadStream(artifact.path)
        .on('error', (err) => {
          console.error('Recording export artifact stream failed:', err);
          res.destroy(err);
        })
        .pipe(res);
      return true;
    }

    const exportStatusMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)\/exports\/([^/]+)$/);
    if (exportStatusMatch && req.method === 'GET') {
      const [, uploadId, exportId] = exportStatusMatch;
      const session = recordingUploads.getSessionForDelete(uploadId);
      authenticateHostRecordingRequest(req, session.roomId);
      writeJson(res, 200, getRecordingExportStore().getJob(exportId, uploadId));
      return true;
    }

    const sessionMatch = url.pathname.match(/^\/recordings\/uploads\/([^/]+)$/);
    if (sessionMatch && (req.method === 'GET' || req.method === 'DELETE')) {
      const [, uploadId] = sessionMatch;
      const session = req.method === 'DELETE'
        ? recordingUploads.getSessionForDelete(uploadId)
        : recordingUploads.getSession(uploadId);
      authenticateRecordingUpload(req, session.roomId, undefined, session.sessionId, session.participantId);
      if (req.method === 'DELETE') {
        await recordingUploads.deleteSession(uploadId);
        writeJson(res, 200, { uploadId, deleted: true });
      } else {
        writeJson(res, 200, recordingUploads.getStatus(uploadId));
      }
      return true;
    }

    writeJson(res, 404, { error: 'Recording upload route not found' });
    return true;
  } catch (err) {
    if (err instanceof RecordingUploadError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    if (err instanceof RecordingExportJobError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    console.error('Recording upload request failed:', err);
    writeJson(res, 500, { error: 'Recording upload failed', code: 'RECORDING_UPLOAD_FAILED' });
    return true;
  }
}

async function handlePresentationPreviewRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const wantsPdf = url.pathname === '/presentation-pdf';
  if (url.pathname !== '/presentation-preview' && !wantsPdf) return false;

  if (!applyCorsHeaders(req, res)) {
    writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  let releaseReservation: (() => void) | null = null;
  try {
    if (isPresentationRenderAuthRequired()) {
      authorizePresentationRender(getBearerToken(req) || '', getLiveStreamTokenSecret());
    }

    const fileNameHeader = req.headers['x-file-name'];
    const contentTypeHeader = req.headers['content-type'];
    const fileName = (Array.isArray(fileNameHeader) ? fileNameHeader[0] : fileNameHeader) || 'presentation';
    const contentType = (Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader) || 'application/octet-stream';

    if (!getPresentationRenderSourceFormat(fileName, contentType)) {
      throw new PresentationRenderError(415, 'PRESENTATION_UNSUPPORTED', 'Only PDF and PowerPoint files can be rendered');
    }
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PRESENTATION_RENDER_BYTES) {
      throw new PresentationRenderError(413, 'PRESENTATION_TOO_LARGE', 'Presentation file is too large');
    }
    // A PDF asked for as a PDF passes straight through; everything else runs
    // LibreOffice or pdftoppm next to the live relay.
    const passThrough = wantsPdf && getPresentationRenderSourceFormat(fileName, contentType) === 'pdf';
    if (!passThrough) {
      checkPresentationRenderAdmission({ liveRelayActive: countActiveRelaySessions(sessions.values()) > 0 });
    }
    // The slot is taken before the body is buffered, so concurrent uploads cannot pile up in memory.
    releaseReservation = isPresentationRenderQueueFull() ? null : tryReservePresentationRender(declaredLength);
    if (!releaseReservation) {
      throw new PresentationRenderError(429, 'PRESENTATION_RENDER_BUSY', 'Presentation renderer is busy; please try again in a moment.');
    }

    const data = await readRequestBody(req, MAX_PRESENTATION_RENDER_BYTES);

    const input = {
      fileName,
      contentType,
      data,
    };

    if (wantsPdf) {
      // The browser renders the pages; the server only runs LibreOffice.
      const { pdf, cached } = await convertPresentationToPdf(input);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdf.byteLength),
        'Cache-Control': 'no-store',
        'X-Presentation-Cache': cached ? 'hit' : 'miss',
        'Access-Control-Expose-Headers': 'X-Presentation-Cache',
      });
      res.end(pdf);
      return true;
    }

    const preview = await renderPresentationPreview(input);
    writeJson(res, 200, preview);
    return true;
  } catch (err) {
    if (err instanceof PresentationRenderError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    if (err instanceof RecordingUploadError) {
      writeJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    console.error('Presentation preview render failed:', err);
    writeJson(res, 500, { error: 'Presentation preview render failed', code: 'PRESENTATION_RENDER_FAILED' });
    return true;
  } finally {
    releaseReservation?.();
  }
}

async function handleSfuMembershipRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/sfu/membership') return false;
  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  const secret = getLiveStreamTokenSecret();
  if (!secret) {
    writeJson(res, 503, { error: 'SFU control plane is not configured', code: 'SFU_NOT_CONFIGURED' });
    return true;
  }

  try {
    const authHeader = req.headers.authorization;
    const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';
    let token = bearer;
    if (!token) {
      const body = await readRequestBody(req, 16 * 1024);
      const parsed = JSON.parse(body.toString('utf8')) as { token?: unknown };
      if (typeof parsed?.token === 'string') token = parsed.token.trim();
    }
    if (!token) {
      writeJson(res, 401, { error: 'Missing SFU membership control token', code: 'UNAUTHORIZED' });
      return true;
    }

    const claims = verifySfuMembershipControlToken(token, secret);
    if (claims.action === 'revoke-participant') {
      const disconnected = sfuManager.revokeParticipant(
        claims.roomId,
        claims.participantId!,
        claims.reason || 'SFU membership revoked',
        claims.iat
      );
      writeJson(res, 200, { ok: true, action: claims.action, disconnected });
      return true;
    }
    if (claims.action === 'allow-participant') {
      sfuManager.allowParticipant(claims.roomId, claims.participantId!);
      writeJson(res, 200, { ok: true, action: claims.action });
      return true;
    }
    if (claims.action === 'revoke-recording-upload') {
      recordingUploadRevocations.revoke(claims.roomId, claims.participantId!, claims.iat);
      const disconnected = sfuManager.revokeParticipant(
        claims.roomId,
        claims.participantId!,
        claims.reason || 'Removed by host',
        claims.iat
      );
      writeJson(res, 200, { ok: true, action: claims.action, disconnected });
      return true;
    }
    const disconnected = sfuManager.revokeRoom(
      claims.roomId,
      claims.reason || 'Room closed',
      claims.iat
    );
    writeJson(res, 200, { ok: true, action: claims.action, disconnected });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid SFU membership control request';
    writeJson(res, 401, { error: message, code: 'UNAUTHORIZED' });
    return true;
  }
}

async function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url || '/', 'http://media-server.local');
  if (url.pathname === '/health') {
    if (!applyCorsHeaders(req, res)) {
      writeJson(res, 403, { error: 'Forbidden: origin not allowed' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(await healthPayload()));
    return;
  }

  if (req.url === '/metrics') {
    res.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
    res.end(buildMediaRelayPrometheusMetrics(sessions));
    return;
  }

  if (await handleSfuMembershipRequest(req, res, url)) return;
  if (await handleLiveBackupRequest(req, res, url)) return;
  if (await handleHeldBroadcastRequest(req, res, url)) return;
  if (await handleWatchRequest(req, res, url)) return;
  if (await handlePremiereRequest(req, res, url)) return;
  if (await handleEditReviewRequest(req, res, url)) return;
  if (await handleRecordingRecovery(req, res, url)) return;
  if (await handleRecordingUploadRequest(req, res, url)) return;
  if (await handlePresentationPreviewRequest(req, res, url)) return;

  writeJson(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handleHttpRequest(req, res).catch((err) => {
    console.error('Media server request failed:', err);
    if (!res.headersSent) writeJson(res, 500, { error: 'Internal server error' });
    else res.end();
  });
});

// Both WebSocket endpoints share the HTTP server, so each uses noServer and a
// single upgrade router dispatches by path (a path-bound WSS would 400 the other).
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
const MAX_SFU_WS_PAYLOAD_BYTES = 64 * 1024;
const sfuWss = new WebSocketServer({ noServer: true, maxPayload: MAX_SFU_WS_PAYLOAD_BYTES });

server.on('upgrade', (req, socket, head) => {
  const headerOrigin = req.headers.origin;
  const origin = Array.isArray(headerOrigin) ? headerOrigin[0] : headerOrigin;
  if (!isAllowedOrigin(origin, { allowedOrigins, production: isProduction })) {
    console.warn(`WebSocket connection rejected from origin: ${origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  let pathname = '';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    pathname = '';
  }

  if (pathname === '/rtmp') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (pathname === '/sfu') {
    sfuWss.handleUpgrade(req, socket, head, (ws) => sfuWss.emit('connection', ws, req));
  } else {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  }
});

// One TURN credential set for every SFU peer connection (Render has no inbound UDP).
const resolveSfuIceConfig = createSfuIceConfigProvider();
const sfuManager = new SfuManager({}, (roomSend) => new SfuMediaTransport({
  onIceCandidate: (participantId, side, candidate) => {
    roomSend(participantId, { type: 'sfu-transport-ice', side, candidate });
  },
}, undefined, { resolveIceConfig: resolveSfuIceConfig }));

sfuWss.on('connection', (ws) => {
  let sfuParticipantId: string | null = null;
  let sfuConnection: symbol | null = null;

  ws.on('message', (data, isBinary) => {
    if (isBinary || !Buffer.isBuffer(data)) {
      ws.close(1003, 'Binary frames are not supported on /sfu');
      return;
    }

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'sfu-error', message: 'Invalid SFU message' }));
      }
      return;
    }

    if (sfuParticipantId === null) {
      const frame = parseSfuAuthFrame(parsed);
      if (!frame) {
        ws.close(1008, 'Authenticate with sfu-auth first');
        return;
      }
      const secret = getLiveStreamTokenSecret();
      if (!secret) {
        ws.close(1011, 'SFU signaling is not configured');
        return;
      }
      try {
        const identity = verifySfuIdentity(frame.token, secret);
        sfuConnection = sfuManager.connect(
          identity.roomId,
          identity.participantId,
          (message) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
          },
          {
            expiresAtMs: identity.exp,
            issuedAtMs: identity.iat,
            onRevoke: (reason) => {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1008, reason.slice(0, 120));
              }
            },
          }
        );
        sfuParticipantId = identity.participantId;
        ws.send(JSON.stringify({
          type: 'sfu-ready',
          roomId: identity.roomId,
          participantId: identity.participantId,
        }));
      } catch {
        ws.close(1008, 'Unauthorized');
      }
      return;
    }

    if (sfuConnection) sfuManager.handleMessage(sfuParticipantId, parsed, sfuConnection);
  });

  ws.on('close', () => {
    if (sfuParticipantId && sfuConnection) {
      sfuManager.disconnect(sfuParticipantId, sfuConnection);
      sfuParticipantId = null;
      sfuConnection = null;
    }
  });

  ws.on('error', (err) => {
    console.error('SFU socket error:', err.message);
    if (sfuParticipantId && sfuConnection) {
      sfuManager.disconnect(sfuParticipantId, sfuConnection);
      sfuParticipantId = null;
      sfuConnection = null;
    }
  });
});

wss.on('connection', (ws) => {
  // Replaced by the running broadcast when this connection is a studio reconnecting.
  let session = createRelaySession(ws);
  sessions.set(ws, session);

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      handleBinaryChunk(ws, session, data);
      return;
    }

    const message = parseControlMessage(data);
    if (!message) {
      sendError(ws, 'INVALID_MESSAGE', 'Invalid relay message');
      return;
    }

    if (message.type === 'start') {
      void handleStart(ws, session, message.payload, (resumed) => {
        session = resumed;
      }).catch((err) => {
        const message = err instanceof Error ? err.message : 'Unable to start relay session';
        sendError(ws, 'START_FAILED', message);
        stopSession(session, message);
      });
    } else if (message.type === 'ping') {
      sendJson(ws, {
        type: 'pong',
        payload: {
          sentAt: message.payload.sentAt,
          sequence: message.payload.sequence,
          receivedAt: Date.now(),
        },
      });
    } else {
      stopSession(session, 'client requested stop');
      ws.close(1000, 'Relay stopped');
    }
  });

  ws.on('close', () => {
    // A reconnected studio took this broadcast over.
    if (session.client !== ws) {
      if (sessions.get(ws) === session) sessions.delete(ws);
      return;
    }
    if (holdSession(session)) return;
    if (session.started && !session.stopping) console.log('Studio disconnected; ending its relay session');
    stopSession(session, 'client disconnected');
    sessions.delete(ws);
  });

  // 'close' always follows and decides whether the broadcast is held.
  ws.on('error', (err) => {
    console.error('RTMP relay socket error:', err.message);
  });
});

server.listen(PORT, () => {
  console.log(`Media server running on http://localhost:${PORT}`);
  console.log(`RTMP relay WebSocket on ws://localhost:${PORT}/rtmp`);
  console.log(`SFU signaling WebSocket on ws://localhost:${PORT}/sfu`);
  void sweepStaleHlsWriterDirs().then((count) => {
    if (count > 0) console.log(`Removed ${count} watch-page folder(s) left by an earlier run.`);
  });
  void recordingUploads.sweepExpiredSessions().then((count) => {
    if (count > 0) console.log(`Removed ${count} expired recording upload session(s).`);
  });
  const recordingSweepTimer = setInterval(() => {
    void recordingUploads.sweepExpiredSessions().then((count) => {
      if (count > 0) console.log(`Removed ${count} expired recording upload session(s).`);
    });
  }, 15 * 60 * 1000);
  recordingSweepTimer.unref?.();
});

function gracefulShutdown(signal: string) {
  console.log(`Received ${signal}. Shutting down media server...`);
  wss.clients.forEach((ws) => ws.close(1001, 'Server shutting down'));
  sfuWss.clients.forEach((ws) => ws.close(1001, 'Server shutting down'));
  sfuWss.close();
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
