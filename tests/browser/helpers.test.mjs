// Checks the bench itself, so that the other browser test files can rely on it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { callPlayer, setupHarness, startServer, waitFor, waitForPlayer, waitForServiceWorker, waitForState } from './helpers.mjs';

const harness = setupHarness();

test('WAV files support Range, custom duration and response delay', async () => {
  const { server } = harness;
  const full = await fetch(server.wavUrl('a', { seconds: 2 }));
  assert.equal((await full.arrayBuffer()).byteLength, 44 + 2 * 8000 * 2);

  const part = await fetch(server.wavUrl('a', { seconds: 2 }), { headers: { range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 10-19/32044');
  assert.equal((await part.arrayBuffer()).byteLength, 10);

  const startedAt = Date.now();
  server.setDelay('/wav/slow.wav', 150);
  await (await fetch(server.wavUrl('slow', { seconds: 1 }))).arrayBuffer();
  await (await fetch(server.wavUrl('slow-too', { seconds: 1, delayMs: 150 }))).arrayBuffer();
  assert.ok(Date.now() - startedAt >= 290);
});

test('the player sees the requested duration', async t => {
  const { page } = await harness.open(t);

  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('short', { seconds: 3 }) }]]);

  await waitForState(page, s => Math.round(s.duration) === 3);
});

test('simulated Tauri records invoke calls and uses the replies of the test', async t => {
  const { page, tauri } = await harness.open(t, {
    tauri: cmd => {
      if (cmd === 'pick_audio_files') {
        return [{ path: '/music/a.wav', url: harness.server.wavUrl('a') }];
      }
      if (cmd === 'pick_playlist_file') {
        throw new Error('not UTF-8');
      }
      return undefined;
    },
  });

  await tauri.waitForCall('get_app_info');
  await callPlayer(page, 'openFilePicker');
  await waitForState(page, s => s.tracks.length === 1);
  assert.equal(tauri.callsTo('pick_audio_files').length, 1);
  assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('pick_playlist_file').catch(error => error)), 'not UTF-8');
});

test('raw.githubusercontent.com is answered by the test', async t => {
  const { page, githubRequests, outbound } = await harness.open(t, {
    github: { '/o/r/main/data.json': { json: { from: 'the test' }, delayMs: 50 } },
  });
  const get = path =>
    page.evaluate(async url => {
      const response = await fetch(url);
      return { status: response.status, body: await response.text() };
    }, `https://raw.githubusercontent.com${path}`);

  assert.deepEqual(await get('/o/r/main/data.json'), { status: 200, body: '{"from":"the test"}' });
  assert.equal((await get('/o/r/main/missing.json')).status, 404);
  await callPlayer(page, 'toggleStore');
  await waitFor(() => githubRequests.some(url => url.endsWith('/registry.json')), { message: 'registry not requested' });
  assert.deepEqual(outbound, []);
});

test('page errors and requests to the Internet make a test fail', async t => {
  const session = await harness.open(t);
  await session.page.evaluate(async () => {
    await fetch('https://example.com/').catch(() => {});
    setTimeout(() => {
      throw new Error('boom');
    });
  });
  await waitFor(() => session.pageErrors.length === 1 && session.outbound.length === 1);

  assert.throws(session.verify, /boom[\s\S]*Request to the Internet: https:\/\/example\.com\//);

  // Expected here: clear them so that the automatic check passes.
  session.pageErrors.length = 0;
  session.outbound.length = 0;
});

test('the service worker is blocked by default', async t => {
  const { page } = await harness.open(t);

  await page.waitForLoadState('load');

  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
});

test('the service worker can be enabled and serves the page while the server is offline', async t => {
  const server = await startServer();
  t.after(() => server.close());
  const { page } = await harness.open(t, { server, serviceWorker: true });
  await waitForServiceWorker(page);
  // Visit once under the worker's control so that the shell and scripts are cached.
  await page.reload();
  await waitForPlayer(page);

  server.setOffline(true);
  await assert.rejects(fetch(server.url('/')));
  await page.reload();

  await page.locator('mplay3r-app').waitFor({ state: 'attached' });
});
