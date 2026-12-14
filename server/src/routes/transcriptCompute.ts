import express, { Router, type RequestHandler } from 'express';
import {
  authorizeAiRequest, createAiRouteAccessMiddleware, type AiUsageGuard, type AuthorizeAiRequestOptions,
} from '../services/aiAccess.js';
import { createOpenAITranscription, normalizeTranscriptionLanguage } from '../services/transcription.js';
import { transcriptionCapabilities, TranscriptionRequests, workspaceAudioDuration } from '../services/transcriptCompute.js';
import type { TranscriptBudget } from '../services/transcriptBudget.js';

interface Options extends AuthorizeAiRequestOptions {
  guard?: AiUsageGuard;
  budget?: TranscriptBudget;
  transcribe?: typeof createOpenAITranscription;
}

/** The signed-in user is checked before parsing any audio. The legacy quick
 * transcription endpoint retains its existing access and upload policy. */
export function createTranscriptComputeRouter(limit: RequestHandler, options: Options = {}) {
  const router = Router();
  const env = options.env ?? process.env;
  const access = { ...options, requireExplicitEntitlement: true };
  const authorize = createAiRouteAccessMiddleware(options.guard, access);
  const requests = new TranscriptionRequests();
  const transcribe = options.transcribe ?? createOpenAITranscription;
  const enabled: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (env.OPENAI_TRANSCRIPT_WORKSPACE !== 'true' || !env.OPENAI_API_KEY?.trim()) {
      res.status(503).json({ error: 'OpenAI is unavailable on this server.' });
      return;
    }
    if (env.OPENAI_TRANSCRIPT_MONTHLY_LIMIT_USD?.trim() && !options.budget) {
      res.status(503).json({ error: 'Cannot verify the Studio estimate limit. Choose this device.' });
      return;
    }
    next();
  };

  router.get('/capabilities', enabled, async (req, res) => {
    const auth = await authorizeAiRequest(req, access);
    if (!auth.ok) {
      res.status(auth.status).json({ code: auth.code, error: 'OpenAI is unavailable for this account.' });
      return;
    }
    try {
      const monthlyEstimate = await options.budget?.summary();
      res.json({ ...transcriptionCapabilities(env), monthlyEstimate });
    } catch {
      res.status(503).json({ error: 'Cannot verify the Studio estimate limit. Choose this device.' });
    }
  });

  for (const mode of ['check', 'timed'] as const) {
    const check = mode === 'check';
    const limitSeconds = check ? 30 : 600;
    const parse = express.raw({ type: 'audio/wav', limit: limitSeconds * 32_000 + 44, inflate: false });
    router.post('/' + mode, limit, enabled, authorize, parse, async (req, res) => {
      const capability = transcriptionCapabilities(env)[mode];
      const apiKey = env.OPENAI_API_KEY;
      if (!capability || !apiKey) {
        res.status(503).json({ error: 'This transcription model is unavailable. Choose this device.' });
        return;
      }
      const seconds = workspaceAudioDuration(req.body, limitSeconds);
      if (!seconds || !req.is('audio/wav') || req.get('X-Studio-Audio-Consent') !== capability.model
        || req.get('X-Studio-Audio-Rate') !== String(capability.pricePerMinute)) {
        res.status(400).json({ error: 'Check the audio, model and approved price before sending.' });
        return;
      }
      const requestId = req.get('X-Studio-Transcription-Request') || '';
      if (!requests.claim(res.locals.aiActorKey, requestId)) {
        res.status(409).json({ error: 'This request is invalid or was already submitted. No second request was sent.' });
        return;
      }
      if (options.budget) {
        try {
          const result = await options.budget.reserve(res.locals.aiActorKey, requestId, seconds, capability.pricePerMinute);
          if (result === 'duplicate') {
            res.status(409).json({ error: 'This request was already submitted. No second request was sent.' });
            return;
          }
          if (result === 'exceeded') {
            res.status(403).json({ error: 'This part would exceed the Studio monthly estimate limit. Choose this device.' });
            return;
          }
        } catch {
          res.status(503).json({ error: 'Cannot verify the Studio estimate limit. No audio was sent to OpenAI.' });
          return;
        }
      }
      const abort = new AbortController();
      const stop = () => abort.abort();
      const timer = setTimeout(stop, 110_000);
      res.once('close', stop);
      try {
        if (res.destroyed) return;
        const result = await transcribe({
          apiKey, buffer: req.body, mimeType: 'audio/wav', fileName: 'speech.wav',
          language: normalizeTranscriptionLanguage(req.get('X-Transcription-Language')),
          model: capability.model, signal: abort.signal, verbatim: true,
        });
        if (!check && result.text && !result.words?.length) {
          res.status(422).json({ error: 'The provider did not return timed words. Check the track or use this device.' });
          return;
        }
        if (!res.destroyed) res.json(result);
      } catch {
        if (!res.destroyed) res.status(abort.signal.aborted ? 504 : 502).json({
          error: 'The OpenAI request did not finish. Check usage before retrying. This audio may already have been billed.',
        });
      } finally {
        clearTimeout(timer);
        res.off('close', stop);
      }
    });
  }
  return router;
}
