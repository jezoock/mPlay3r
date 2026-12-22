import assert from 'node:assert/strict';
import test from 'node:test';
import { callPlayer, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

async function openWithTwoTracks(t) {
  const session = await harness.open(t);
  await callPlayer(session.page, 'addTracks', [
    [
      { src: harness.server.wavUrl('first'), title: 'First' },
      { src: harness.server.wavUrl('second', { frequency: 660 }), title: 'Second' },
    ],
  ]);
  return session;
}

test('the player is displayed', async t => {
  const { page } = await harness.open(t);

  await page.locator('mplay3r-app .mp-transport__title').waitFor();
  assert.equal((await page.locator('mplay3r-app .mp-transport__title').textContent()).trim(), 'Drop audio files or click Open');
  await page.locator('mplay3r-app ds-trigger[action="togglePlay"]').first().waitFor();
});

test('two tracks can be added and played', async t => {
  const { page } = await openWithTwoTracks(t);

  await callPlayer(page, 'play');
  const state = await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);

  assert.equal(state.tracks.length, 2);
  assert.equal(state.currentIndex, 0);
});

test('Next switches to the other track', async t => {
  const { page } = await openWithTwoTracks(t);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await page.locator('mplay3r-app ds-trigger[action="next"]').click();
  const state = await waitForState(page, s => s.currentIndex === 1 && s.status === 'playing');

  assert.equal(state.currentTrack.title, 'Second');
  await page.locator('mplay3r-app .mp-transport__title', { hasText: 'Second' }).waitFor();
});

test('volume and palette are restored after a reload', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'setVolume', [0.3]);
  await callPlayer(page, 'setPalette', ['amber']);
  // Settings are saved after a short debounce.
  await waitFor(
    () =>
      page.evaluate(() => {
        const saved = Object.values(localStorage).join('');
        return saved.includes('"volume":0.3') && saved.includes('"palette":"amber"');
      }),
    { message: 'settings were not saved' },
  );

  await page.reload();
  await waitForPlayer(page);
  const state = await callPlayer(page, 'getState');

  assert.equal(state.volume, 0.3);
  assert.equal(state.palette, 'amber');
  assert.equal(await page.locator('mplay3r-app').getAttribute('palette'), 'amber');
});

test('embed-demo.html loads without page errors', async t => {
  const { page, pageErrors } = await harness.open(t, { path: '/embed-demo.html' });

  assert.equal(await page.locator('mplay3r-app.hydrated').count(), 3);
  // The demo's own module script must work too.
  await page.locator('#load-demo-audio').click();
  await waitForState(page, s => s.tracks.length === 3, { selector: '#host-player' });
  assert.deepEqual(pageErrors, []);
});
