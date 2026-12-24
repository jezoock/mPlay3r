import assert from 'node:assert/strict';
import test from 'node:test';
import { callPlayer, setupHarness, waitForState } from './helpers.mjs';

const harness = setupHarness();

const addTrack = page => callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a'), title: 'A' }]]);

/** Moves the player into a new container, as page builders and frameworks do. */
const movePlayer = page =>
  page.evaluate(() => {
    const container = document.createElement('div');
    document.body.append(container);
    container.append(document.querySelector('mplay3r-app'));
  });

test('a player moved before any track is added can still play', async t => {
  const { page } = await harness.open(t);
  await movePlayer(page);

  await addTrack(page);
  await callPlayer(page, 'play');

  await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);
});

test('a player moved before playback keeps its playlist', async t => {
  const { page } = await harness.open(t);
  await addTrack(page);
  await movePlayer(page);

  await callPlayer(page, 'play');
  const state = await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);

  assert.equal(state.currentTrack.title, 'A');
});

test('a player moved during playback can go on playing', async t => {
  const { page } = await harness.open(t);
  await addTrack(page);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await movePlayer(page);
  // The media element is not in the page, so the browser does not pause it.
  const { currentTime, status } = await callPlayer(page, 'getState');

  assert.equal(status, 'playing');
  await waitForState(page, s => s.currentTime > currentTime + 0.3);
});
