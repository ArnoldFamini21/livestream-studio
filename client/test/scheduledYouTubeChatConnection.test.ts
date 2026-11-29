import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ScheduledYouTubeChatConnection } from '../src/components/ScheduledYouTubeChatConnection.tsx';
import { disconnectYouTube } from '../src/utils/youtubeLiveBroadcast.ts';
import type { GoogleOAuthApi } from '../src/utils/googleOAuth.ts';

test('Social comments connects the saved broadcast chat with read-only provider access and keeps manual connections available for other shows', async t => {
  const requests: string[] = [];
  const connected: string[] = [];
  let manual = 0;
  const oauth: GoogleOAuthApi = { initTokenClient(config) {
    return { requestAccessToken() { config.callback({ access_token: 'chat-owner', scope: config.scope, expires_in: 3600 }); } };
  } };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { google: { accounts: { oauth2: oauth } } } });
  t.after(() => {
    disconnectYouTube();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method || 'GET', 'GET', 'connecting a chat must never send a message or change a broadcast');
    requests.push(String(url));
    if (String(url).endsWith('/api/rooms/room/youtube-schedule')) {
      assert.equal(new Headers(init?.headers).get('x-host-token'), 'private-host');
      return Response.json({ title: 'Morning show', scheduledFor: '2028-01-02T06:00:00Z', broadcastId: 'scheduled-broadcast' });
    }
    const api = new URL(String(url));
    assert.equal(api.pathname, '/youtube/v3/liveBroadcasts');
    assert.equal(api.searchParams.get('id'), 'scheduled-broadcast');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer chat-owner');
    return Response.json({ items: [{ id: 'scheduled-broadcast', snippet: { liveChatId: 'existing-chat' }, status: { privacyStatus: 'unlisted' } }] });
  });
  const base = { onConnect: (chatId: string) => connected.push(chatId), onOpenConnections: () => { manual++; } };
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(createElement(ScheduledYouTubeChatConnection, { ...base, studio: { id: 'room', hostToken: 'private-host', scheduledFor: '2028-01-02T06:00:00Z' } }));
    await new Promise(resolve => setImmediate(resolve));
  });
  t.after(() => act(() => view.unmount()));
  const button = () => view.root.findByType('button');
  assert.equal(button().children.join(''), 'Connect scheduled YouTube chat');
  await act(async () => { button().props.onClick(); await new Promise(resolve => setImmediate(resolve)); });
  assert.deepEqual(connected, ['existing-chat']);
  assert.equal(requests.length, 2);
  await act(async () => view.update(createElement(ScheduledYouTubeChatConnection, base)));
  assert.equal(button().children.join(''), 'Connect platforms');
  await act(async () => button().props.onClick());
  assert.equal(manual, 1);
  assert.equal(requests.length, 2);
});
