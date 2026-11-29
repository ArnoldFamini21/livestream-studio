import { Router, type Response } from 'express';
import { createYouTubeLiveBroadcast, getPublishingChannel, rescheduleYouTubeBroadcast, YouTubeApiError, type StudioYouTubeSchedule } from '@studio/shared/youtubeLive';
import type { Room } from '@studio/shared';
import { getAccountMailer } from './auth.js';
import { buildInviteEmail, InviteEmailError, validateInviteEmailRequest } from '../services/inviteEmail.js';
import {
  assertRegistrationHostAccess,
  createRoom,
  getRoomRegistrantList,
  getRoomHostAccess,
  saveYouTubeSchedule,
  getRooms,
  issuePremiereSetup,
  recoverHostAccess,
  registerRoomGuest,
  RoomQuotaError,
  RoomRegistrationError,
} from '../services/signaling.js';
import { requireStudioCreator, type StudioCreatorAuthorization } from '../services/studioAccess.js';

export const roomRouter = Router();

// Input validation helpers
const MAX_NAME_LENGTH = 100;
const MAX_HOST_NAME_LENGTH = 50;
const MAX_PASSWORD_LENGTH = 100;

function sanitizeString(str: unknown): string | null {
  if (typeof str !== 'string') return null;
  const trimmed = str.trim();
  if (trimmed.length === 0) return null;
  // Strip control characters
  return trimmed.replace(/[\x00-\x1F\x7F]/g, '');
}

function sanitizeOptionalPassword(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sanitized = value.trim().replace(/[\x00-\x1F\x7F]/g, '');
  return sanitized || undefined;
}

function sanitizeBoolean(value: unknown): boolean {
  return value === true || value === 'true';
}

function getClientIp(req: { ip?: string; socket: { remoteAddress?: string } }): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function sendCreatorRoom(res: Response, room: Room, hostToken: string, statusCode = 200): void {
  res.status(statusCode).json({
    id: room.id,
    name: room.name,
    status: room.status,
    createdAt: room.createdAt,
    hostName: room.hostName,
    scheduledFor: room.scheduledFor,
    settings: room.settings,
    registration: room.registration,
    // hostToken is shown to the creator and stored client-side only.
    // Anyone who later joins as 'host' must present this token to the WS signaling server.
    hostToken,
  });
}

function createdByOwner(res: Response): boolean {
  const creator = res.locals.studioCreator as StudioCreatorAuthorization | undefined;
  return Boolean(creator?.ok && creator.createdByOwner);
}

// Create a new room (owner-only once STUDIO_OWNER_EMAILS or STUDIO_CREATE_SECRET is set)
roomRouter.post('/', requireStudioCreator, (req, res) => {
  try {
    const name = sanitizeString(req.body.name);
    const hostName = sanitizeString(req.body.hostName);
    const password = sanitizeOptionalPassword(req.body.password);
    const registrationEnabled = sanitizeBoolean(req.body.registrationEnabled);
    const privateWatch = sanitizeBoolean(req.body.privateWatch);

    if (!name || !hostName) {
      res.status(400).json({ error: 'name and hostName are required' });
      return;
    }

    if (name.length > MAX_NAME_LENGTH) {
      res.status(400).json({ error: `name must be ${MAX_NAME_LENGTH} characters or less` });
      return;
    }
    if (hostName.length > MAX_HOST_NAME_LENGTH) {
      res.status(400).json({ error: `hostName must be ${MAX_HOST_NAME_LENGTH} characters or less` });
      return;
    }
    if (password && password.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({ error: `password must be ${MAX_PASSWORD_LENGTH} characters or less` });
      return;
    }

    const { room, hostToken } = createRoom(name, hostName, {
      creatorIp: getClientIp(req),
      password,
      registrationEnabled,
      privateWatch,
      createdByOwner: createdByOwner(res),
    });
    sendCreatorRoom(res, room, hostToken, 201);
  } catch (err) {
    if (err instanceof RoomQuotaError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to create room' });
  }
});

// Schedule a room in advance (creates with 'scheduled' status)
roomRouter.post('/schedule', requireStudioCreator, (req, res) => {
  try {
    const name = sanitizeString(req.body.name);
    const hostName = sanitizeString(req.body.hostName);
    const scheduledFor = sanitizeString(req.body.scheduledFor);
    const password = sanitizeOptionalPassword(req.body.password);
    const registrationEnabled = sanitizeBoolean(req.body.registrationEnabled);
    const privateWatch = sanitizeBoolean(req.body.privateWatch);

    if (!name || !hostName) {
      res.status(400).json({ error: 'name and hostName are required' });
      return;
    }

    if (name.length > MAX_NAME_LENGTH) {
      res.status(400).json({ error: `name must be ${MAX_NAME_LENGTH} characters or less` });
      return;
    }
    if (hostName.length > MAX_HOST_NAME_LENGTH) {
      res.status(400).json({ error: `hostName must be ${MAX_HOST_NAME_LENGTH} characters or less` });
      return;
    }
    if (password && password.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({ error: `password must be ${MAX_PASSWORD_LENGTH} characters or less` });
      return;
    }

    if (scheduledFor) {
      const date = new Date(scheduledFor);
      if (isNaN(date.getTime())) {
        res.status(400).json({ error: 'Invalid date format for scheduledFor' });
        return;
      }
      if (date.getTime() < Date.now()) {
        res.status(400).json({ error: 'scheduledFor must be in the future' });
        return;
      }
    }

    const { room, hostToken } = createRoom(name, hostName, {
      status: 'scheduled',
      scheduledFor: scheduledFor || undefined,
      creatorIp: getClientIp(req),
      password,
      registrationEnabled,
      privateWatch,
      createdByOwner: createdByOwner(res),
    });
    sendCreatorRoom(res, room, hostToken, 201);
  } catch (err) {
    if (err instanceof RoomQuotaError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to schedule room' });
  }
});

// Compatibility lookup for callers that already hold the private host credential.
roomRouter.post('/:id/host-access', (req, res) => {
  const hostToken = req.headers['x-host-token'];
  const result = recoverHostAccess(req.params.id, Array.isArray(hostToken) ? hostToken[0] : hostToken);

  if (result.status === 'ok') {
    sendCreatorRoom(res, result.room, result.hostToken);
    return;
  }

  if (result.status === 'not_found') {
    res.status(404).json({ error: 'Room not found' });
    return;
  }

  res.status(403).json({ error: 'A valid private host credential is required.', code: 'HOST_TOKEN_INVALID' });
});

// The linked YouTube id is host-only, including for unlisted shows.
roomRouter.use('/:id/youtube-schedule', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const access = getRoomHostAccess(req.params.id, req.get('x-host-token'));
  if (access.status === 'not_found') { res.status(404).json({ error: 'Studio not found.' }); return; }
  if (access.status !== 'ok') { res.status(403).json({ error: 'Host access is required.' }); return; }
  next();
});

function youtubeSchedule(roomId: string): StudioYouTubeSchedule {
  const state = getRooms().get(roomId)!;
  return { title: state.room.name, scheduledFor: state.room.scheduledFor, broadcastId: state.youtubeBroadcastId };
}

roomRouter.get('/:id/youtube-schedule', (req, res) => { res.json(youtubeSchedule(req.params.id)); });
const schedulingYouTube = new Set<string>();
roomRouter.post('/:id/youtube-schedule', async (req, res) => {
  const id = req.params.id;
  const state = getRooms().get(id)!;
  const start = typeof req.body?.scheduledFor === 'string' ? Date.parse(req.body.scheduledFor) : NaN;
  if (!Number.isFinite(start) || start <= Date.now()) { res.status(400).json({ error: 'Choose a start time in the future.' }); return; }
  if (!state.room.scheduledFor || state.room.premiere || state.room.status === 'ended' || state.liveStreamStartedAt || state.recordingSessionId) {
    res.status(409).json({ error: 'Choose an upcoming studio that has not started or been set up as a premiere.' }); return;
  }
  if (schedulingYouTube.has(id)) { res.status(409).json({ error: 'A YouTube schedule change is in progress. Retry in a moment.' }); return; }
  const scheduledFor = new Date(start).toISOString();
  if (state.room.scheduledFor !== req.body.expectedScheduledFor && state.room.scheduledFor !== scheduledFor) {
    res.status(409).json({ error: 'The show time changed. Reopen the event to see its current schedule.' }); return;
  }
  const token = req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
  if (!token) { res.status(401).json({ error: 'Sign in to YouTube to schedule this show.' }); return; }
  const privacy = req.body?.privacyStatus;
  if (!state.youtubeBroadcastId && privacy !== 'public' && privacy !== 'unlisted' && privacy !== 'private') {
    res.status(400).json({ error: 'Choose a YouTube visibility.' }); return;
  }
  const expectedChannelId = req.body?.expectedChannelId;
  if (!state.youtubeBroadcastId && (typeof expectedChannelId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(expectedChannelId))) {
    res.status(400).json({ error: 'Choose and confirm a YouTube channel for this broadcast.' }); return;
  }
  schedulingYouTube.add(id);
  try {
    let broadcastId = state.youtubeBroadcastId;
    if (!broadcastId) {
      const channel = await getPublishingChannel({ token });
      if (channel.id !== expectedChannelId) {
        res.status(409).json({ error: 'The signed-in YouTube channel changed. Choose your channel again.' });
        return;
      }
      const result = await createYouTubeLiveBroadcast({ title: state.room.name, scheduledStartTime: scheduledFor, privacyStatus: privacy }, { token });
      broadcastId = result.broadcastId;
    } else if (state.room.scheduledFor !== scheduledFor) {
      await rescheduleYouTubeBroadcast(broadcastId, state.room.name, scheduledFor, token);
    }
    await saveYouTubeSchedule(id, broadcastId, scheduledFor);
    res.json(youtubeSchedule(id));
  } catch (error) {
    if (error instanceof YouTubeApiError) {
      res.status(error.status >= 500 ? 502 : error.status).json({ error: error.message });
    } else {
      res.status(502).json({ error: 'The YouTube schedule could not be confirmed. Retry for this same studio.' });
    }
  } finally {
    schedulingYouTube.delete(id);
  }
});

roomRouter.post('/:id/premiere', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const setup = await issuePremiereSetup(req.params.id, req.get('x-host-token'));
  switch (setup.status) {
    case 'not_found': res.status(404).json({ error: 'Studio not found.' }); break;
    case 'forbidden': res.status(403).json({ error: 'A private host credential is required.' }); break;
    case 'ineligible': res.status(409).json({ error: 'Choose a scheduled studio with a private viewing link. The premiere must start within the next six days and 22 hours.' }); break;
    case 'unavailable': res.status(503).json({ error: 'Premieres require durable studio storage.' }); break;
    case 'ready': res.json({ watchId: setup.watchId, startsAt: setup.startsAt, uploadToken: setup.uploadToken, invite: setup.invite }); break;
  }
});

// Register for a webinar-style guest invite. Host/co-host entry is unchanged.
roomRouter.post('/:id/registrants', (req, res) => {
  try {
    const result = registerRoomGuest(req.params.id, {
      name: req.body.name,
      email: req.body.email,
    });
    res.status(201).json(result);
  } catch (err) {
    if (err instanceof RoomRegistrationError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: 'Failed to register guest' });
  }
});

// Host-only registrant export for scheduled/on-air style studios.
roomRouter.get('/:id/registrants', (req, res) => {
  try {
    const hostToken = req.headers['x-host-token'];
    const result = getRoomRegistrantList(req.params.id, Array.isArray(hostToken) ? hostToken[0] : hostToken);
    res.json(result);
  } catch (err) {
    if (err instanceof RoomRegistrationError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: 'Failed to get registrants' });
  }
});

// Origins an emailed invite link may point at; set from the CORS allowlist.
let inviteEmailOrigins: Set<string> = new Set();
export function configureInviteEmailOrigins(origins: Iterable<string>) {
  inviteEmailOrigins = new Set(origins);
}

// Host-only: email an invite link through the configured provider (Resend or
// Postmark). Without one, the client falls back to the mail app.
roomRouter.post('/:id/invites/email', async (req, res) => {
  try {
    const roomState = getRooms().get(req.params.id);
    if (!roomState) {
      res.status(404).json({ error: 'Room not found', code: 'ROOM_NOT_FOUND' });
      return;
    }
    const hostToken = req.headers['x-host-token'];
    assertRegistrationHostAccess(roomState, Array.isArray(hostToken) ? hostToken[0] : hostToken);
    const mailer = getAccountMailer();
    if (!mailer) {
      res.status(503).json({ error: 'Email sending is not set up on this server', code: 'EMAIL_NOT_CONFIGURED' });
      return;
    }
    const request = validateInviteEmailRequest({ ...(req.body as object), roomName: roomState.room.name, hostName: roomState.room.hostName }, inviteEmailOrigins);
    await mailer.send(buildInviteEmail(request));
    res.json({ sent: true, to: request.to, provider: mailer.provider });
  } catch (err) {
    if (err instanceof InviteEmailError || err instanceof RoomRegistrationError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    console.error('Invite email failed:', err);
    res.status(502).json({ error: 'The invite email could not be sent', code: 'EMAIL_SEND_FAILED' });
  }
});

// Get room info (requires knowing the room ID). Who is in the studio is not
// public: participants get that over the signaling connection once admitted.
roomRouter.get('/:id', (req, res) => {
  try {
    const rooms = getRooms();
    const roomState = rooms.get(req.params.id);

    if (!roomState) {
      res.status(404).json({ error: 'Room not found' });
      return;
    }

    res.json({
      id: roomState.room.id,
      name: roomState.room.name,
      status: roomState.room.status,
      createdAt: roomState.room.createdAt,
      hostName: roomState.room.hostName,
      scheduledFor: roomState.room.scheduledFor,
      settings: roomState.room.settings,
      registration: roomState.room.registration,
      participantCount: roomState.participants.size,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get room' });
  }
});

// Check if room exists (for guest join page) — reduced info to prevent enumeration
roomRouter.get('/:id/exists', (req, res) => {
  try {
    const rooms = getRooms();
    const roomState = rooms.get(req.params.id);

    if (!roomState) {
      res.status(404).json({ exists: false });
      return;
    }

    // Only return minimal info needed for the join page
    res.json({
      exists: true,
      name: roomState.room.name,
      participantCount: roomState.participants.size,
      status: roomState.room.status,
      hostName: roomState.room.hostName,
      scheduledFor: roomState.room.scheduledFor,
      passwordProtected: roomState.room.settings.passwordProtected,
      registration: roomState.room.registration,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check room' });
  }
});
