import express from 'express';
import cors from 'cors';
import http from 'http';
import { WebSocketServer } from 'ws';
import { buildServiceHealthPayload, SIGNALING_MAX_PAYLOAD_BYTES, STAGE_IMAGE_KIND_HEADER } from '@studio/shared';
import {
  configureRoomSnapshotStore,
  isRoomMemberCredential,
  readStageImage,
  restoreRoomSnapshots,
  setupSignalingServer,
  STAGE_IMAGE_MAX_BYTES,
  storeStageImage,
} from './services/signaling.js';
import { authRouter, configureAccountAuthStore } from './routes/auth.js';
import { configureInviteEmailOrigins, roomRouter } from './routes/rooms.js';
import { watchRouter } from './routes/watch.js';
import { networkKeyFor, WATCH_LIVE_LIMIT_MAX } from './services/viewerChat.js';
import { configureRecordingCatalogStore, recordingRouter } from './routes/recordings.js';
import { brandKitRouter, configureBrandKitCatalogStore } from './routes/brandKits.js';
import { configureWorkspaceStudioCatalogStore, workspaceStudioRouter } from './routes/workspaceStudios.js';
import { configureWorkspaceTeamCatalogStore, workspaceTeamRouter } from './routes/workspaceTeam.js';
import { createTranscriptBudget } from './services/transcriptBudget.js';
import { createTranscriptComputeRouter } from './routes/transcriptCompute.js';
import { transcriptionRouter } from './routes/transcriptions.js';
import { highlightRouter } from './routes/highlights.js';
import { episodeContentRouter } from './routes/episodeContent.js';
import { captionTranslationRouter } from './routes/captionTranslation.js';
import { createAiRouteAccessMiddleware } from './services/aiAccess.js';
import { buildIceConfigStatusFromEnv, buildStunOnlyIceConfigWithStatus, mintCloudflareTurnForSfu, resolveIceConfigWithStatus } from './services/ice-config.js';
import { getInternalTurnSecret, INTERNAL_TURN_PATH, INTERNAL_TURN_SIGNATURE_HEADER, verifyInternalTurnSignature } from './services/internalTurn.js';
import { warnIfStudioCreationOpen } from './services/studioAccess.js';
import { buildSignalingPrometheusMetrics } from './services/metrics.js';
import { buildProductionReadiness, getStrictStartupFailure } from './services/productionReadiness.js';
import { flushClientErrors, parseClientErrorReport, recordClientError } from './services/clientErrors.js';
import { createAccountAuthStoreFromEnv } from './services/accountAuth.js';
import { createRoomSnapshotStoreFromEnv } from './services/roomPersistence.js';
import { createRecordingCatalogStoreFromEnv } from './services/recordingCatalog.js';
import { createBrandKitCatalogStoreFromEnv } from './services/brandKitCatalog.js';
import { createWorkspaceStudioCatalogStoreFromEnv } from './services/workspaceStudioCatalog.js';
import { createWorkspaceTeamCatalogStoreFromEnv } from './services/workspaceTeamCatalog.js';

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3001;
const persistenceFallbacks: string[] = [];
const readiness = () => buildProductionReadiness(
  process.env,
  buildIceConfigStatusFromEnv(process.env),
  { persistenceFallbacks }
);
const healthPayload = () => ({
  ...buildServiceHealthPayload('signaling-server', process.env),
  ice: buildIceConfigStatusFromEnv(process.env),
  readiness: readiness(),
});

// Allowed origins for CORS (HTTP) and WebSocket origin checking.
// CLIENT_URL and CLIENT_URLS accept one URL or a comma-separated list.
const allowedOrigins = new Set<string>([
  'https://studio.arnoldfamini.com',
  'http://localhost:5173',
]);

function normalizeOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function addAllowedOrigins(value?: string) {
  if (!value) return;
  for (const item of value.split(',')) {
    const origin = normalizeOrigin(item.trim());
    if (origin) allowedOrigins.add(origin);
  }
}

addAllowedOrigins(process.env.CLIENT_URL);
addAllowedOrigins(process.env.CLIENT_URLS);
configureInviteEmailOrigins(allowedOrigins);

function isAllowedOrigin(origin?: string): boolean {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  return Boolean(normalized && allowedOrigins.has(normalized));
}

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. server-to-server, curl, health checks)
      if (isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`CORS: origin ${origin} not allowed`));
      }
    },
    credentials: true,
  })
);
// Browsers never compress request bodies; refusing gzip/deflate bodies closes the
// decompression-bomb path in body-parser (GHSA-27r3-jxmh-p828).
const parseJsonBody = express.json({ limit: '256kb', inflate: false });
const VIEWER_WRITE_PATH = /^\/api\/watch\/[^/]+\/(?:chat|questions|reactions|call-ins|call-ins\/[A-Za-z0-9_-]{24}\/cancel)\/?$/i;
const WATCH_POLL_PATH = /^\/api\/watch\/[^/]+\/poll(?:-votes)?\/?$/i;
const VIEWER_LIVE_PATH = /^\/api\/watch\/[^/]+\/(?:live|captions|call-ins\/[A-Za-z0-9_-]{24})\/?$/i;
app.use((req, res, next) => {
  // Diagnostic JSON is parsed privately below. Besides enforcing its smaller
  // size budget, this avoids body-parser logging a malformed payload excerpt.
  if (/^\/api\/client-errors\/?$/i.test(req.path)) next();
  // Viewer chat posts have their own 2 kB intake (and plain 400/413/415 answers) in the watch routes.
  else if (VIEWER_WRITE_PATH.test(req.path)) next();
  else parseJsonBody(req, res, next);
});

// Security headers (CSP, X-Frame-Options, etc.).
// Note: the SPA is served from a separate static host (Hostinger), so this CSP
// primarily protects the API surface. The SPA itself should set CSP via meta or
// host configuration. We still emit a hardened policy as defense in depth:
// no 'unsafe-inline' for scripts; allow only the third parties the client actually uses.
const CSP_DIRECTIVES = [
  "default-src 'self'",
  // jsdelivr is allow-listed so MediaPipe's selfie_segmentation WASM/binarypb can load
  // for the virtual background feature.
  "script-src 'self' https://accounts.google.com https://apis.google.com https://cdn.jsdelivr.net",
  // Inline styles are required for React inline style={...} usage; not a meaningful XSS vector.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // Google APIs for OAuth + Drive uploads; jsdelivr/storage.googleapis.com for MediaPipe assets;
  // ws/wss for our own signaling.
  "connect-src 'self' wss: ws: https://accounts.google.com https://www.googleapis.com https://oauth2.googleapis.com https://cdn.jsdelivr.net https://storage.googleapis.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

app.use((_req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP_DIRECTIVES);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Health check endpoint (before rate limiter to avoid false downtime)
app.get('/health', (_req, res) => res.json(healthPayload()));
app.get('/metrics', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(buildSignalingPrometheusMetrics());
});

// Simple in-memory rate limiter for REST endpoints.
// Bounded map size so an attacker spreading requests across many IPs cannot exhaust memory.
const RATE_LIMIT_MAP_MAX = 50_000;
const RATE_LIMIT_WINDOW = 60_000; // 1 minute
// General REST budget per IP. A church or office shares one public IP, so
// this allows a team opening the studio together; password and room-create
// endpoints keep their own tight limits below.
const RATE_LIMIT_MAX = 120; // requests per minute per IP (general)
const ROOM_CREATE_LIMIT_MAX = 10; // 10 room-create attempts per minute per IP
const TRANSCRIPTION_LIMIT_MAX = 5; // 5 audio transcription attempts per minute per IP
const CLIENT_ERROR_LIMIT_MAX = 20; // 20 browser error reports per minute per IP
const ACCOUNT_CREDENTIAL_LIMIT_MAX = 10; // 10 sign-in/password attempts per minute per IP
// Studio traffic that scales with the number of people in a room. Guests at
// one venue share a public IP, so these get their own, larger budgets instead
// of the general 30/min: every guest loads every slide the host shows.
const STAGE_IMAGE_LIMIT_MAX = 600; // slide pictures read and uploaded per minute per IP
const ICE_CONFIG_LIMIT_MAX = 120; // connection setups per minute per IP
const WATCH_POLL_LIMIT_MAX = 1200; // watch-page poll reads and votes per minute per network
// Viewer chat (P1.7). A whole congregation can share one public address, and every watch page asks for chat
// every few seconds, so the read budget is large; the real limits per viewer, network and room are in the
// chat service. Writes are small and already capped there, so this is only a per-network backstop.
// 2400 a minute is 40 asks a second: about 160 devices asking every 4 s from one Wi-Fi (more at the slower
// asking the server suggests). The costly kind of read (the whole recent list) has its own, smaller budget
// inside the chat service.
const WATCH_VIEWER_WRITE_LIMIT_MAX = 1500; // watch-page chat, reaction and question posts per minute per network

interface RateEntry {
  count: number;
  resetAt: number;
}

function makeRateLimiter(maxPerWindow: number, keyForAddress: (address: string | undefined) => string = (address) => address || 'unknown') {
  const buckets = new Map<string, RateEntry>();

  function set(key: string, entry: RateEntry) {
    // Bound the map: drop the oldest entry once we hit the ceiling.
    if (buckets.size >= RATE_LIMIT_MAP_MAX && !buckets.has(key)) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    buckets.set(key, entry);
  }

  return {
    middleware(req: express.Request, res: express.Response, next: express.NextFunction): void {
      const key = keyForAddress(req.ip || req.socket.remoteAddress);
      const now = Date.now();
      const entry = buckets.get(key);

      if (!entry || now > entry.resetAt) {
        set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
        next();
        return;
      }

      entry.count++;
      if (entry.count > maxPerWindow) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({ error: 'Too many requests. Please try again later.' });
        return;
      }
      next();
    },
    sweep() {
      const now = Date.now();
      for (const [key, e] of buckets) {
        if (now > e.resetAt) buckets.delete(key);
      }
    },
  };
}

const generalLimiter = makeRateLimiter(RATE_LIMIT_MAX);
const roomCreateLimiter = makeRateLimiter(ROOM_CREATE_LIMIT_MAX);
const transcriptionLimiter = makeRateLimiter(TRANSCRIPTION_LIMIT_MAX);
const clientErrorLimiter = makeRateLimiter(CLIENT_ERROR_LIMIT_MAX);
const clientErrorFlushTimer = setInterval(flushClientErrors, 60_000);
clientErrorFlushTimer.unref();
const accountCredentialLimiter = makeRateLimiter(ACCOUNT_CREDENTIAL_LIMIT_MAX);
const stageImageLimiter = makeRateLimiter(STAGE_IMAGE_LIMIT_MAX);
const iceConfigLimiter = makeRateLimiter(ICE_CONFIG_LIMIT_MAX);
const watchPollLimiter = makeRateLimiter(WATCH_POLL_LIMIT_MAX, networkKeyFor);
const watchLiveLimiter = makeRateLimiter(WATCH_LIVE_LIMIT_MAX, networkKeyFor);
const watchViewerWriteLimiter = makeRateLimiter(WATCH_VIEWER_WRITE_LIMIT_MAX, networkKeyFor);

const STAGE_IMAGE_PATH = /^\/api\/rooms\/[^/]+\/stage-images(\/[^/]+)?$/;
app.use((req, res, next) => {
  if (STAGE_IMAGE_PATH.test(req.path)) {
    stageImageLimiter.middleware(req, res, next);
    return;
  }
  if (req.path === '/api/ice-config' || req.path === INTERNAL_TURN_PATH) {
    iceConfigLimiter.middleware(req, res, next);
    return;
  }
  if (WATCH_POLL_PATH.test(req.path)) {
    watchPollLimiter.middleware(req, res, next);
    return;
  }
  if (VIEWER_LIVE_PATH.test(req.path)) {
    watchLiveLimiter.middleware(req, res, next);
    return;
  }
  if (VIEWER_WRITE_PATH.test(req.path)) {
    watchViewerWriteLimiter.middleware(req, res, next);
    return;
  }
  generalLimiter.middleware(req, res, next);
});

// Clean up rate-limit entries every 5 minutes
const rateLimitSweepTimer = setInterval(() => {
  generalLimiter.sweep();
  roomCreateLimiter.sweep();
  transcriptionLimiter.sweep();
  clientErrorLimiter.sweep();
  accountCredentialLimiter.sweep();
  stageImageLimiter.sweep();
  iceConfigLimiter.sweep();
  watchPollLimiter.sweep();
  watchLiveLimiter.sweep();
  watchViewerWriteLimiter.sweep();
}, 5 * 60_000);

// REST API routes — room creation gets its own tighter cap.
// Endpoints that take a password or send email get a tighter cap than the
// general limiter, to slow password guessing and reset-email floods.
const ACCOUNT_CREDENTIAL_PATHS = new Set(['/login', '/register', '/password', '/password-reset/request', '/password-reset/confirm']);
app.use('/api/auth', (req, res, next) => {
  if (req.method === 'POST' && ACCOUNT_CREDENTIAL_PATHS.has(req.path)) {
    accountCredentialLimiter.middleware(req, res, next);
    return;
  }
  next();
}, authRouter);

app.use('/api/rooms', (req, res, next) => {
  if (req.method === 'POST') {
    // Emailing invites shares the tight credential budget, not the room budget.
    (/\/invites\/email$/.test(req.path) ? accountCredentialLimiter : roomCreateLimiter).middleware(req, res, next);
    return;
  }
  next();
}, roomRouter);

// The public watch page, addressed by its private watch id. Registering shares the room budget.
app.use('/api/watch', (req, res, next) => {
  // Poll and viewer chat requests use the watch limits above. Registration
  // and other watch posts share the room-creation budget.
  const watchPath = req.baseUrl + req.path;
  if (req.method === 'POST' && !WATCH_POLL_PATH.test(watchPath) && !VIEWER_WRITE_PATH.test(watchPath)) {
    roomCreateLimiter.middleware(req, res, next);
    return;
  }
  next();
}, watchRouter);

app.use('/api/recordings', recordingRouter);
app.use('/api/brand-kits', brandKitRouter);
app.use('/api/workspace-studios', workspaceStudioRouter);
app.use('/api/workspace-team', workspaceTeamRouter);

const aiRouteAccessMiddleware = createAiRouteAccessMiddleware();
// Read-only eligibility checks never consume the AI request budget.
const transcriptBudget = createTranscriptBudget(process.env);
app.use('/api/transcriptions', createTranscriptComputeRouter(transcriptionLimiter.middleware, { budget: transcriptBudget }));

app.use(
  '/api/transcriptions',
  transcriptionLimiter.middleware,
  aiRouteAccessMiddleware,
  express.raw({
    type: ['audio/*', 'video/mp4', 'video/webm', 'application/octet-stream'],
    limit: '25mb',
    inflate: false,
  }),
  transcriptionRouter
);

app.use('/api/highlights', transcriptionLimiter.middleware, aiRouteAccessMiddleware, highlightRouter);
app.use('/api/episode-content', transcriptionLimiter.middleware, aiRouteAccessMiddleware, episodeContentRouter);
app.use('/api/translate-captions', transcriptionLimiter.middleware, aiRouteAccessMiddleware, captionTranslationRouter);

app.get('/api/health', (_req, res) => {
  res.json({
    ...healthPayload(),
    timestamp: new Date().toISOString(),
  });
});

// Browser error reports. navigator.sendBeacon posts text/plain to avoid a CORS
// preflight, so the body is parsed here rather than by express.json().
const parseClientErrorText = express.text({ type: ['text/plain', 'application/json'], limit: '16kb', inflate: false });
app.post(
  '/api/client-errors',
  clientErrorLimiter.middleware,
  (req, res, next) => parseClientErrorText(req, res, (error?: { status?: number }) => {
    if (error) {
      // Parser errors can include untrusted charset/header text. Do not send
      // them to Express's default response or error logger.
      res.status(error.status === 413 || error.status === 415 ? error.status : 400).json({ error: 'Invalid error report.' });
      return;
    }
    next();
  }),
  (req, res) => {
    let body: unknown = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = null;
      }
    }
    const report = parseClientErrorReport(body);
    if (!report) {
      res.status(400).json({ error: 'Invalid error report.' });
      return;
    }
    recordClientError(report);
    res.status(204).end();
  }
);

// Pictures of the host's stage (slides, images) for guests. The upload is
// authorized by the per-join token the host or co-host received on join.
app.post(
  '/api/rooms/:roomId/stage-images',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: STAGE_IMAGE_MAX_BYTES, inflate: false }),
  (req, res) => {
    const header = (name: string) => {
      const value = req.headers[name];
      return (Array.isArray(value) ? value[0] : value) || '';
    };
    const result = storeStageImage({
      roomId: req.params.roomId,
      participantId: header('x-participant-id'),
      token: header('x-stage-token'),
      contentType: header('content-type'),
      data: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      kind: header(STAGE_IMAGE_KIND_HEADER) === 'logo' ? 'logo' : 'stage',
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json({ imageId: result.imageId });
  }
);

// Reading needs the per-participant token admitted participants receive on
// join, so the room id alone (or a seat in the green room) shows nothing.
app.get('/api/rooms/:roomId/stage-images/:imageId', (req, res) => {
  const header = req.headers['x-stage-token'];
  const token = (Array.isArray(header) ? header[0] : header) || '';
  const result = readStageImage(req.params.roomId, req.params.imageId, token);
  if (!result.ok) {
    res.status(result.status).end();
    return;
  }
  const { image } = result;
  // Ids are random and never reused, so the picture can be cached for good.
  res.setHeader('Content-Type', image.contentType);
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(image.data);
});

// TURN credentials only for someone holding a seat in a studio: the browser sends
// the room id and its per-seat credential (the resume token from room-joined).
// Anyone else, such as a pre-join device check, gets STUN servers only.
app.get('/api/ice-config', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const header = (name: string) => {
    const value = req.headers[name];
    return (Array.isArray(value) ? value[0] : value) || '';
  };
  if (!isRoomMemberCredential(header('x-room-id'), header('x-room-credential'))) {
    res.json(buildStunOnlyIceConfigWithStatus(process.env));
    return;
  }
  res.json(await resolveIceConfigWithStatus(process.env, {
    onError: (error) => console.warn('Cloudflare TURN unavailable; using the fallback relay:', error instanceof Error ? error.message : error),
  }));
});

// Cloudflare TURN credentials for the media server's SFU, so the Cloudflare
// key only has to live on this service. Signed with the shared
// LIVE_STREAM_TOKEN_SECRET (services/internalTurn.ts); never used by browsers.
app.post(INTERNAL_TURN_PATH, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = req.headers[INTERNAL_TURN_SIGNATURE_HEADER];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!verifyInternalTurnSignature(header, getInternalTurnSecret(process.env))) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const minted = await mintCloudflareTurnForSfu(process.env);
    if (!minted) {
      res.status(404).json({ error: 'Cloudflare TURN is not configured on the signaling server' });
      return;
    }
    res.json(minted);
  } catch (error) {
    console.warn('Could not mint SFU TURN credentials:', error instanceof Error ? error.message : error);
    res.status(502).json({ error: 'Cloudflare TURN unavailable' });
  }
});

// Error-handling middleware (must be last in the middleware chain)
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if ((err as { type?: string }).type === 'entity.too.large') {
    res.status(413).json({ error: 'Audio track is too large for transcription. Use a track under 25 MB.' });
    return;
  }
  console.error('Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// Create HTTP server and attach WebSocket
const server = http.createServer(app);

// Fix #4: Add maxPayload to limit incoming WebSocket message size to 64KB
// verifyClient checks the Origin header on WebSocket upgrade requests for CORS
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: SIGNALING_MAX_PAYLOAD_BYTES,
  verifyClient: (info, done) => {
    const headerOrigin = info.req.headers.origin;
    const origin = info.origin || (Array.isArray(headerOrigin) ? headerOrigin[0] : headerOrigin);
    if (isAllowedOrigin(origin)) {
      done(true);
    } else {
      console.warn(`WebSocket connection rejected from origin: ${origin}`);
      done(false, 403, 'Forbidden: origin not allowed');
    }
  },
});

setupSignalingServer(wss);

const accountAuthStore = createAccountAuthStoreFromEnv(process.env);
const roomSnapshotStore = createRoomSnapshotStoreFromEnv(process.env);
const recordingCatalogStore = createRecordingCatalogStoreFromEnv(process.env);
const brandKitCatalogStore = createBrandKitCatalogStoreFromEnv(process.env);
const workspaceStudioCatalogStore = createWorkspaceStudioCatalogStoreFromEnv(process.env);
const workspaceTeamCatalogStore = createWorkspaceTeamCatalogStoreFromEnv(process.env);

async function initializeRoomPersistence() {
  if (!roomSnapshotStore) {
    console.log('Room snapshot persistence disabled; no PostgreSQL URL configured.');
    return;
  }

  try {
    await roomSnapshotStore.init();
    const snapshots = await roomSnapshotStore.loadRoomSnapshots();
    const restored = restoreRoomSnapshots(snapshots);
    configureRoomSnapshotStore(roomSnapshotStore);
    console.log(`Room snapshot persistence enabled; restored ${restored} room(s).`);
  } catch (err) {
    configureRoomSnapshotStore(null);
    persistenceFallbacks.push('room snapshot');
    console.warn(
      'Room snapshot persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

async function initializeAccountAuthPersistence() {
  if (!accountAuthStore) {
    configureAccountAuthStore(null);
    console.log('Account auth persistence disabled; using in-memory accounts.');
    return;
  }

  try {
    await accountAuthStore.init();
    configureAccountAuthStore(accountAuthStore);
    console.log('Account auth persistence enabled.');
  } catch (err) {
    configureAccountAuthStore(null);
    persistenceFallbacks.push('account auth');
    console.warn(
      'Account auth persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

async function initializeRecordingCatalogPersistence() {
  if (!recordingCatalogStore) {
    configureRecordingCatalogStore(null);
    console.log('Recording catalog persistence disabled; using in-memory catalog.');
    return;
  }

  try {
    await recordingCatalogStore.init();
    configureRecordingCatalogStore(recordingCatalogStore);
    console.log('Recording catalog persistence enabled.');
  } catch (err) {
    configureRecordingCatalogStore(null);
    persistenceFallbacks.push('recording catalog');
    console.warn(
      'Recording catalog persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

async function initializeBrandKitCatalogPersistence() {
  if (!brandKitCatalogStore) {
    configureBrandKitCatalogStore(null);
    console.log('Brand kit catalog persistence disabled; using in-memory catalog.');
    return;
  }

  try {
    await brandKitCatalogStore.init();
    configureBrandKitCatalogStore(brandKitCatalogStore);
    console.log('Brand kit catalog persistence enabled.');
  } catch (err) {
    configureBrandKitCatalogStore(null);
    persistenceFallbacks.push('brand kit catalog');
    console.warn(
      'Brand kit catalog persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

async function initializeWorkspaceStudioCatalogPersistence() {
  if (!workspaceStudioCatalogStore) {
    configureWorkspaceStudioCatalogStore(null);
    console.log('Workspace studio catalog persistence disabled; using in-memory catalog.');
    return;
  }

  try {
    await workspaceStudioCatalogStore.init();
    configureWorkspaceStudioCatalogStore(workspaceStudioCatalogStore);
    console.log('Workspace studio catalog persistence enabled.');
  } catch (err) {
    configureWorkspaceStudioCatalogStore(null);
    persistenceFallbacks.push('workspace studio catalog');
    console.warn(
      'Workspace studio catalog persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

async function initializeWorkspaceTeamCatalogPersistence() {
  if (!workspaceTeamCatalogStore) {
    configureWorkspaceTeamCatalogStore(null);
    console.log('Workspace team catalog persistence disabled; using in-memory catalog.');
    return;
  }

  try {
    await workspaceTeamCatalogStore.init();
    configureWorkspaceTeamCatalogStore(workspaceTeamCatalogStore);
    console.log('Workspace team catalog persistence enabled.');
  } catch (err) {
    configureWorkspaceTeamCatalogStore(null);
    persistenceFallbacks.push('workspace team catalog');
    console.warn(
      'Workspace team catalog persistence disabled:',
      err instanceof Error ? err.message : err
    );
  }
}

await initializeAccountAuthPersistence();
await initializeRoomPersistence();
await initializeRecordingCatalogPersistence();
await initializeBrandKitCatalogPersistence();
await initializeWorkspaceStudioCatalogPersistence();
await initializeWorkspaceTeamCatalogPersistence();

const serverReadiness = readiness();
const strictFailure = getStrictStartupFailure(serverReadiness);
if (strictFailure) {
  console.error(strictFailure);
  process.exit(1);
}
if (serverReadiness.production) {
  for (const issue of serverReadiness.issues) {
    console.warn(`Production readiness (${issue.severity}): ${issue.message}`);
  }
} else {
  warnIfStudioCreationOpen();
}

server.listen(PORT, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : PORT;
  console.log(`Server running on http://localhost:${port}`);
  console.log(`WebSocket signaling on ws://localhost:${port}/ws`);
});

// Graceful shutdown on SIGTERM and SIGINT
function gracefulShutdown(signal: string) {
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);

  clearInterval(rateLimitSweepTimer);
  clearInterval(clientErrorFlushTimer);
  flushClientErrors();

  // Close all WebSocket connections
  wss.clients.forEach((ws) => {
    ws.close(1001, 'Server shutting down');
  });

  // Close the WebSocket server (stops accepting new connections)
  wss.close(() => {
    console.log('WebSocket server closed.');

    // Close the HTTP server (stops accepting new requests, waits for in-flight)
    server.close(async () => {
      console.log('HTTP server closed.');
      await roomSnapshotStore?.close().catch((err) => {
        console.error('Room snapshot store close failed:', err instanceof Error ? err.message : err);
      });
      await transcriptBudget?.close().catch(() => console.error('Transcript estimate store close failed.'));
      await accountAuthStore?.close().catch((err) => {
        console.error('Account auth store close failed:', err instanceof Error ? err.message : err);
      });
      await recordingCatalogStore?.close().catch((err) => {
        console.error('Recording catalog store close failed:', err instanceof Error ? err.message : err);
      });
      await brandKitCatalogStore?.close().catch((err) => {
        console.error('Brand kit catalog store close failed:', err instanceof Error ? err.message : err);
      });
      await workspaceStudioCatalogStore?.close().catch((err) => {
        console.error('Workspace studio catalog store close failed:', err instanceof Error ? err.message : err);
      });
      await workspaceTeamCatalogStore?.close().catch((err) => {
        console.error('Workspace team catalog store close failed:', err instanceof Error ? err.message : err);
      });
      process.exit(0);
    });
  });

  // Force exit after 10 seconds if graceful shutdown stalls
  setTimeout(() => {
    console.error('Graceful shutdown timed out. Forcing exit.');
    process.exit(1);
  }, 10_000);
}

// A stray rejected promise (a slow database, a dropped fetch) must be logged,
// not take the studio down mid-show.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
