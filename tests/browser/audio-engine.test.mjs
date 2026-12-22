import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { callPlayer, setupHarness, waitFor, waitForState } from './helpers.mjs';

const harness = setupHarness();

/** Opens the player and records every status change and error it emits in `window.__log`. */
async function openLogged(t) {
  const session = await harness.open(t);
  await session.page.evaluate(() => {
    const player = document.querySelector('mplay3r-app');
    window.__log = { statuses: [], errors: [], times: 0 };
    player.addEventListener('mpStateChange', event => {
      if (window.__log.statuses.at(-1) !== event.detail.status) {
        window.__log.statuses.push(event.detail.status);
      }
    });
    player.addEventListener('mpError', event => window.__log.errors.push(event.detail.message));
    player.addEventListener('mpTimeUpdate', () => (window.__log.times += 1));
  });
  return { ...session, readLog: () => session.page.evaluate(() => window.__log) };
}

const slowTracks = (count, delayMs) =>
  Array.from({ length: count }, (_, i) => ({ src: harness.server.wavUrl(`slow-${i}`, { delayMs }), title: `Slow ${i}` }));

test('pressing Next three times quickly plays the last track without any error', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [slowTracks(4, 500)]);
  await callPlayer(page, 'play');

  await page.evaluate(() => {
    const player = document.querySelector('mplay3r-app');
    return Promise.all([player.next(), player.next(), player.next()]);
  });
  const state = await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);

  assert.equal(state.currentIndex, 3);
  const log = await readLog();
  assert.deepEqual(log.errors, []);
  assert.ok(!log.statuses.includes('error'), log.statuses.join(' > '));
});

test('Pause before the end of loading leaves the player paused', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [slowTracks(1, 500)]);

  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    const playing = player.play();
    await player.pause();
    await playing;
  });
  assert.equal((await callPlayer(page, 'getState')).status, 'paused');

  // The metadata arrive afterwards and must not change the status.
  const state = await waitForState(page, s => s.tracks[0].duration > 0);
  assert.equal(state.status, 'paused');
  assert.deepEqual((await readLog()).errors, []);

  await callPlayer(page, 'play');
  await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);
});

test('Stop before the end of loading leaves the player stopped', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [slowTracks(1, 500)]);

  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    const playing = player.play();
    await player.stop();
    await playing;
  });
  const state = await waitForState(page, s => s.tracks[0].duration > 0);

  assert.equal(state.status, 'stopped');
  assert.deepEqual((await readLog()).errors, []);
});

test('a track added without playing goes from loading to stopped', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [slowTracks(1, 500)]);
  assert.equal((await callPlayer(page, 'getState')).status, 'loading');

  const state = await waitForState(page, s => s.status !== 'loading');

  assert.equal(state.status, 'stopped');
  assert.equal(state.tracks[0].duration, 30);
  assert.deepEqual((await readLog()).errors, []);
});

test('Play pressed while a track is loading never goes through stopped', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [slowTracks(1, 500)]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.status === 'playing');

  // The first 'stopped' is the empty player, before the track is loaded.
  assert.deepEqual((await readLog()).statuses, ['stopped', 'loading', 'playing']);
});

test('removing the player emits nothing more', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a') }]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await page.evaluate(() => {
    const player = document.querySelector('mplay3r-app');
    window.__log = { statuses: [], errors: [], times: 0 };
    player.remove();
  });
  // Nothing to wait for: leave a late media event the time to show up.
  await page.waitForTimeout(500);

  assert.deepEqual(await readLog(), { statuses: [], errors: [], times: 0 });
});

for (const [name, src] of [
  ['a missing file', () => harness.server.url('/missing.mp3')],
  [
    'a file that is not audio',
    () => {
      harness.server.setFile('/broken.mp3', 'not audio at all', 'audio/mpeg');
      return harness.server.url('/broken.mp3');
    },
  ],
]) {
  test(`${name} gives exactly one error, then another track can be played`, async t => {
    const { page, readLog } = await openLogged(t);
    await callPlayer(page, 'addTracks', [[{ src: src() }, { src: harness.server.wavUrl('good') }], true]);
    await waitForState(page, s => s.status === 'error');
    await page.waitForTimeout(300); // a second message would come right behind the first one

    assert.deepEqual((await readLog()).errors, ['Audio format or source is not supported.']);
    assert.equal((await callPlayer(page, 'getState')).status, 'error');

    await callPlayer(page, 'next');
    await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);
    assert.equal((await readLog()).errors.length, 1);
  });
}

test('playback moves on to the next track by itself, then stops at the end', async t => {
  const { page, readLog } = await openLogged(t);
  const tracks = ['one', 'two'].map(name => ({ src: harness.server.wavUrl(name, { seconds: 0.6 }) }));
  await callPlayer(page, 'addTracks', [tracks]);
  await callPlayer(page, 'play');

  await waitForState(page, s => s.currentIndex === 1 && s.status === 'playing');
  const state = await waitForState(page, s => s.status === 'stopped');

  assert.equal(state.currentIndex, 1);
  assert.deepEqual((await readLog()).errors, []);
});

test('repeat one plays the same track again', async t => {
  const { page, readLog } = await openLogged(t);
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('loop', { seconds: 0.6 }) }]]);
  await callPlayer(page, 'setRepeat', ['one']);
  await callPlayer(page, 'play');

  await waitFor(async () => (await readLog()).statuses.filter(status => status === 'playing').length >= 3, {
    message: 'the track did not play three times',
  });
  assert.deepEqual((await readLog()).errors, []);
});

test('non-finite volume and balance are ignored', async t => {
  const { page } = await openLogged(t);
  await callPlayer(page, 'setVolume', [0.4]);
  await callPlayer(page, 'setBalance', [0.5]);

  await callPlayer(page, 'setVolume', [Number.NaN]);
  await callPlayer(page, 'setBalance', ['left']);

  const state = await callPlayer(page, 'getState');
  assert.equal(state.volume, 0.4);
  assert.equal(state.balance, 0.5);
});

test('an autoplay refused by the browser is reported as an error', async t => {
  // Not `harness.open`: page.evaluate() counts as a user gesture, which would allow the playback.
  const browser = await chromium.launch({
    executablePath: process.env.MPLAY3R_CHROMIUM_PATH || undefined,
    args: [
      '--autoplay-policy=document-user-activation-required',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const log = { statuses: [], errors: [] };
  await context.exposeBinding('__report', (_source, kind, value) => log[kind].push(value));
  await context.addInitScript(src => {
    const timer = setInterval(() => {
      const player = document.querySelector('mplay3r-app.hydrated');
      if (player) {
        clearInterval(timer);
        player.addEventListener('mpStateChange', event => window.__report('statuses', event.detail.status));
        player.addEventListener('mpError', event => window.__report('errors', event.detail.message));
        void player.addTracks([{ src }], true);
      }
    }, 25);
  }, harness.server.wavUrl('autoplay'));
  const page = await context.newPage();
  await page.goto(harness.server.url('/'));

  await waitFor(() => log.errors.length > 0, { message: 'the refusal was not reported' });
  assert.equal(log.statuses.at(-1), 'error');

  // A click on Play is a real gesture.
  await page.locator('mplay3r-app ds-trigger[action="togglePlay"]').first().click();
  await waitFor(() => log.statuses.at(-1) === 'playing', { message: 'Play did not start the playback' });
  assert.equal(log.errors.length, 1);
});
