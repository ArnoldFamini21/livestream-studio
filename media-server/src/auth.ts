import { createHmac, timingSafeEqual } from 'node:crypto';
import { RECORDING_RECOVERY_IDENTIFIER, RECORDING_RECOVERY_SHA256, WATCH_TOKEN_PATTERN, validateWatchGrantClaims } from '@studio/shared';
import type {
  LiveStreamTokenClaims,
  ParticipantRole,
  PresentationRenderTokenClaims,
  PremiereUploadClaims,
  RecordingUploadTokenClaims,
  RecordingRecoveryCreateClaims,
  RecordingRecoveryUploadClaims,
  SfuMembershipControlAction,
  SfuMembershipControlClaims,
  SfuTokenClaims,
  WatchGrantClaims,
} from '@studio/shared';

export function getLiveStreamTokenSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.LIVE_STREAM_TOKEN_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (env.NODE_ENV !== 'production') return 'development-live-stream-token-secret';
  return null;
}

function signBody(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

function safeSignatureEquals(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

export function signLiveStreamToken(
  claims: LiveStreamTokenClaims | RecordingUploadTokenClaims | SfuTokenClaims | SfuMembershipControlClaims | PresentationRenderTokenClaims | WatchGrantClaims | PremiereUploadClaims | RecordingRecoveryCreateClaims | RecordingRecoveryUploadClaims,
  secret: string
): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${signBody(body, secret)}`;
}

function verifyTokenPayload(token: string, secret: string): unknown {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) {
    throw new Error('Malformed live stream token');
  }

  const expected = signBody(body, secret);
  if (!safeSignatureEquals(signature, expected)) {
    throw new Error('Invalid live stream token signature');
  }

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid live stream token payload');
  }

  return claims;
}

function isParticipantRole(value: unknown): value is ParticipantRole {
  return value === 'host' || value === 'co-host' || value === 'guest';
}

export function verifyLiveStreamToken(token: string, secret: string, now = Date.now()): LiveStreamTokenClaims {
  const claims = verifyTokenPayload(token, secret) as Partial<LiveStreamTokenClaims> | null;

  if (
    !claims ||
    'purpose' in claims ||
    claims.v !== 1 ||
    typeof claims.roomId !== 'string' ||
    typeof claims.participantId !== 'string' ||
    typeof claims.nonce !== 'string' ||
    typeof claims.exp !== 'number' ||
    (claims.role !== 'host' && claims.role !== 'co-host') ||
    (claims.watchId !== undefined && typeof claims.watchId !== 'string') ||
    (claims.protectedWatchId !== undefined && (typeof claims.protectedWatchId !== 'string' || claims.watchId !== undefined)) ||
    (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)))
  ) {
    throw new Error('Invalid live stream token claims');
  }

  if (claims.exp <= now) {
    throw new Error('Live stream token expired');
  }

  return claims as LiveStreamTokenClaims;
}

export function verifyWatchPlaybackToken(
  token: unknown,
  watchId: string,
  secret: string,
  now = Date.now(),
): WatchGrantClaims | null {
  if (typeof token !== 'string' || !WATCH_TOKEN_PATTERN.test(token)) return null;
  try {
    return validateWatchGrantClaims(verifyTokenPayload(token, secret), 'watch-playback', watchId, now);
  } catch {
    return null;
  }
}

export function verifyPremiereUploadToken(token: string, watchId: string, secret: string, now: number): PremiereUploadClaims | null {
  if (!WATCH_TOKEN_PATTERN.test(token)) return null;
  try {
    const claims = verifyTokenPayload(token, secret) as Partial<PremiereUploadClaims> | null;
    return claims?.v === 1 && claims.purpose === 'premiere-upload' && claims.watchId === watchId &&
      typeof claims.exp === 'number' && Number.isSafeInteger(claims.exp) && claims.exp > now &&
      typeof claims.startsAt === 'number' && Number.isSafeInteger(claims.startsAt)
      ? claims as PremiereUploadClaims : null;
  } catch { return null; }
}

export function verifyRecordingRecoveryToken(token: string, secret: string, now: number): RecordingRecoveryCreateClaims | RecordingRecoveryUploadClaims | null {
  if (!WATCH_TOKEN_PATTERN.test(token)) return null;
  try {
    const claims = verifyTokenPayload(token, secret) as Partial<RecordingRecoveryUploadClaims | RecordingRecoveryCreateClaims> | null;
    if (claims?.v !== 1 ||
        typeof claims.roomId !== 'string' || !RECORDING_RECOVERY_IDENTIFIER.test(claims.roomId) ||
        typeof claims.takeId !== 'string' || !RECORDING_RECOVERY_IDENTIFIER.test(claims.takeId) ||
        typeof claims.storageId !== 'string' || !RECORDING_RECOVERY_SHA256.test(claims.storageId) ||
        typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp <= now) return null;
    if (claims.purpose === 'recording-recovery-create') return claims as RecordingRecoveryCreateClaims;
    if (claims.purpose === 'recording-recovery-upload' &&
        typeof claims.participantId === 'string' && RECORDING_RECOVERY_IDENTIFIER.test(claims.participantId)) {
      return claims as RecordingRecoveryUploadClaims;
    }
  } catch { /* Invalid signatures and invalid payloads are both unauthorized. */ }
  return null;
}

export function verifyRecordingUploadToken(
  token: string,
  secret: string,
  now = Date.now()
): RecordingUploadTokenClaims {
  const claims = verifyTokenPayload(token, secret) as Partial<RecordingUploadTokenClaims> | null;
  if (
    !claims ||
    claims.v !== 1 ||
    claims.purpose !== 'recording-upload' ||
    typeof claims.roomId !== 'string' ||
    typeof claims.participantId !== 'string' ||
    typeof claims.participantName !== 'string' ||
    !isParticipantRole(claims.role) ||
    typeof claims.sessionId !== 'string' ||
    typeof claims.nonce !== 'string' ||
    typeof claims.exp !== 'number'
  ) {
    throw new Error('Invalid recording upload token claims');
  }
  if (claims.exp <= now) {
    throw new Error('Recording upload token expired');
  }
  return claims as RecordingUploadTokenClaims;
}

export function verifySfuToken(token: string, secret: string, now = Date.now()): SfuTokenClaims {
  const claims = verifyTokenPayload(token, secret) as Partial<SfuTokenClaims> | null;
  if (
    !claims ||
    claims.v !== 1 ||
    claims.purpose !== 'sfu' ||
    typeof claims.roomId !== 'string' ||
    typeof claims.participantId !== 'string' ||
    !isParticipantRole(claims.role) ||
    typeof claims.nonce !== 'string' ||
    typeof claims.exp !== 'number' ||
    (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)))
  ) {
    throw new Error('Invalid SFU token claims');
  }
  if (claims.exp <= now) throw new Error('SFU token expired');
  return claims as SfuTokenClaims;
}

function isSfuControlAction(value: unknown): value is SfuMembershipControlAction {
  return value === 'revoke-participant' || value === 'allow-participant' || value === 'revoke-room' || value === 'revoke-recording-upload';
}

export function verifySfuMembershipControlToken(
  token: string,
  secret: string,
  now = Date.now()
): SfuMembershipControlClaims {
  const claims = verifyTokenPayload(token, secret) as Partial<SfuMembershipControlClaims> | null;
  if (
    !claims ||
    claims.v !== 1 ||
    claims.purpose !== 'sfu-control' ||
    !isSfuControlAction(claims.action) ||
    typeof claims.roomId !== 'string' ||
    !claims.roomId ||
    typeof claims.nonce !== 'string' ||
    typeof claims.iat !== 'number' ||
    !Number.isFinite(claims.iat) ||
    typeof claims.exp !== 'number' ||
    !Number.isFinite(claims.exp) ||
    ((claims.action === 'revoke-participant' || claims.action === 'allow-participant' || claims.action === 'revoke-recording-upload') &&
      (typeof claims.participantId !== 'string' || !claims.participantId))
  ) {
    throw new Error('Invalid SFU membership control token claims');
  }
  if (claims.exp <= now) {
    throw new Error('SFU membership control token expired');
  }
  return claims as SfuMembershipControlClaims;
}

export function verifyPresentationRenderToken(
  token: string,
  secret: string,
  now = Date.now()
): PresentationRenderTokenClaims {
  const claims = verifyTokenPayload(token, secret) as Partial<PresentationRenderTokenClaims> | null;
  if (
    !claims ||
    claims.v !== 1 ||
    claims.purpose !== 'presentation-render' ||
    typeof claims.roomId !== 'string' ||
    !claims.roomId ||
    typeof claims.participantId !== 'string' ||
    !claims.participantId ||
    (claims.role !== 'host' && claims.role !== 'co-host') ||
    typeof claims.nonce !== 'string' ||
    typeof claims.iat !== 'number' ||
    !Number.isFinite(claims.iat) ||
    typeof claims.exp !== 'number' ||
    !Number.isFinite(claims.exp)
  ) {
    throw new Error('Invalid presentation render token claims');
  }
  if (claims.exp <= now) throw new Error('Presentation render token expired');
  return claims as PresentationRenderTokenClaims;
}
