import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ConfirmYouTubeChannel } from '../src/components/ConfirmYouTubeChannel.tsx';
import { disconnectYouTube } from '../src/utils/youtubeLiveBroadcast.ts';
import { createGoogleTokenAuthorizer, type GoogleOAuthApi } from '../src/utils/googleOAuth.ts';

test('closing the chooser and switching Brand Accounts never schedules until the selected YouTube handle is confirmed', async t => {
  const identities = ['', 'other-channel', 'show-channel'];
  const oauth: GoogleOAuthApi = { initTokenClient(config) {
    return { requestAccessToken({ prompt }) {
      assert.equal(prompt, 'select_account');
      const token = identities.shift();
      if (!token) config.error_callback({ type: 'popup_closed' });
      else config.callback({ access_token: token, scope: config.scope, expires_in: 3600 });
    } };
  } };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { google: { accounts: { oauth2: oauth } } } });
  t.after(() => {
    disconnectYouTube();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(String(input), /\/channels\?part=snippet&mine=true/);
    assert.equal(init?.method, 'GET');
    const intended = new Headers(init.headers).get('Authorization') === 'Bearer show-channel';
    return Response.json({ items: [{ id: intended ? 'UCshow' : 'UCother', snippet: {
      title: intended ? 'The Show' : 'Other Brand', customUrl: intended ? '@theshow' : '@other',
    } }] });
  });
  const writes: unknown[] = [];
  let view!: ReactTestRenderer;
  await act(async () => { view = create(createElement(ConfirmYouTubeChannel, {
    onConfirm: async (token, channel) => { writes.push({ token, channel }); },
  })); });
  t.after(() => { act(() => view.unmount()); });
  const buttons = () => view.root.findAllByType('button');
  const click = async (label: string) => {
    const button = buttons().find(node => node.children.join('') === label);
    assert.ok(button, label);
    await act(async () => { button.props.onClick(); await new Promise(resolve => setImmediate(resolve)); });
  };
  await click('Choose YouTube channel');
  assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /closed/i);
  await click('Choose YouTube channel');
  assert.ok(buttons().some(node => node.children.join('') === 'Schedule on @other'));
  await click('Change channel');
  assert.equal(view.root.findByType('a').props.href, 'https://www.youtube.com/channel/UCshow');
  assert.deepEqual(writes, []);
  await click('Schedule on @theshow');
  assert.deepEqual(writes, [{ token: 'show-channel', channel: { id: 'UCshow', name: 'The Show', handle: '@theshow' } }]);
});

test('waits for a multi-step channel chooser instead of returning the previous account', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let grant!: (value: { access_token: string; expires_in: number; scope: string }) => void;
  const scope = 'https://www.googleapis.com/auth/youtube';
  const auth = createGoogleTokenAuthorizer({
    clientId: 'client', scope, missingScopeMessage: 'YouTube access is required.',
    getOAuth: () => ({
      initTokenClient(config) {
        grant = config.callback;
        return { requestAccessToken() {} };
      },
    }),
  });
  const connect = auth.authorize();
  grant({ access_token: 'first-test-account', expires_in: 3600, scope });
  await connect;
  const choosing = auth.authorize('select_account');
  const waiting = auth.authorize();
  assert.equal(waiting, choosing);
  t.mock.timers.tick(120_000);
  grant({ access_token: 'selected-test-account', expires_in: 3600, scope });
  assert.equal(await waiting, 'selected-test-account');
});
