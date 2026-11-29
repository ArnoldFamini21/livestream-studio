import {
  createGoogleTokenAuthorizer,
  getGoogleOAuthApi,
  isGoogleOAuthClientId,
  prepareGoogleIdentity,
} from './googleOAuth.ts';

export * from '@studio/shared/youtubeLive';

export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube';
const clientId = import.meta.env?.VITE_GOOGLE_CLIENT_ID || '';

export function isYouTubeConnectionConfigured(): boolean {
  return isGoogleOAuthClientId(clientId);
}

const authorizer = createGoogleTokenAuthorizer({
  getOAuth: getGoogleOAuthApi,
  clientId,
  scope: YOUTUBE_SCOPE,
  missingScopeMessage: 'Allow the studio to manage your YouTube live broadcasts to connect this channel.',
});

/** Load Google sign-in ahead of the click so the popup opens from the user gesture. */
export async function prepareYouTubeConnection(): Promise<void> {
  if (!isYouTubeConnectionConfigured()) throw new Error('YouTube connection is not configured for this studio.');
  await prepareGoogleIdentity();
}

export function authorizeYouTube(prompt?: 'select_account'): Promise<string> {
  return authorizer.authorize(prompt);
}

export function disconnectYouTube(): void {
  authorizer.clear();
}
