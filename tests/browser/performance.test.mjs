/**
 * Cost of the playback with an open playlist. These tests count renders, refreshes and frames, never milliseconds:
 * a duration would depend on the machine. The rest checks that nothing on screen is out of date for all that.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { callPlayer, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

const track = (title, options, rest = {}) => ({ src: harness.server.wavUrl(title, options), title, ...rest });
const manyTracks = (count = 40) => Array.from({ length: count }, (_, i) => track(`Song ${i}`, {}, { artist: 'Band', duration: 30 }));

const rowTexts = (page, part) => page.locator(`mplay3r-app .mp-track__${part}`).allTextContents();
const waitForRows = (page, part, expected) =>
  waitFor(async () => (await rowTexts(page, part)).join('|') === expected.join('|'), {
    message: `rows are not ${expected.join(', ')}`,
  }).catch(async error => assert.deepEqual(await rowTexts(page, part), expected, error.message));

const RANGES = ['Playback position', 'Volume', 'Stereo balance'];

/** The value of a range, what its `ds-range` draws of it, and what screen readers say. */
const readRange = (page, name) =>
  page.locator(`mplay3r-app input[aria-label="${name}"]`).evaluate(input => {
    const share = ((Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min))) * 100;
    const drawn = parseFloat(input.parentElement.style.getPropertyValue('--ds-range-fill'));
    return { value: Number(input.value), max: Number(input.max), text: input.getAttribute('aria-valuetext'), gap: Math.abs(share - drawn) };
  });

/** Waits until a range has this value and draws it. */
async function waitForRange(page, name, expected) {
  let range;
  await waitFor(
    async () => {
      range = await readRange(page, name);
      return range.gap < 0.1 && Object.entries(expected).every(([key, value]) => range[key] === value);
    },
    { timeout: 3000 },
  ).catch(() => assert.fail(`${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(range)}`));
}

/** Counts what the player does from now on. Read with `page.evaluate(() => window.__counts)`. */
const startCounting = page =>
  page.evaluate(async names => {
    const player = document.querySelector('mplay3r-app');
    const counts = (window.__counts = { timeUpdates: 0, rowsRendered: 0, rowsVisited: 0, frames: 0, refreshes: {} });
    player.addEventListener('mpTimeUpdate', () => (counts.timeUpdates += 1));

    // The rows show the duration of each track, and the runtime goes through the child nodes of what it renders.
    const { tracks, currentTrack } = await player.getState();
    for (const item of tracks.filter(each => each !== currentTrack)) {
      let { duration } = item;
      Object.defineProperty(item, 'duration', {
        get: () => ((counts.rowsRendered += 1), duration),
        set(value) {
          duration = value;
        },
      });
    }
    const childNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get;
    for (const row of player.querySelectorAll('.mp-track')) {
      Object.defineProperty(row, 'childNodes', { get: () => ((counts.rowsVisited += 1), childNodes.call(row)) });
    }

    for (const name of names) {
      counts.refreshes[name] = 0;
      const range = player.querySelector(`input[aria-label="${name}"]`).parentElement;
      const { refresh } = range;
      Object.defineProperty(range, 'refresh', { value: () => ((counts.refreshes[name] += 1), refresh.call(range)) });
    }

    // The runtime asks for a frame each time it has something to draw.
    const { requestAnimationFrame } = window;
    window.requestAnimationFrame = callback => ((counts.frames += 1), requestAnimationFrame(callback));
  }, RANGES);

const readCounts = page => page.evaluate(() => window.__counts);

//#region Cost of the playback

for (const filter of ['', 'song 1']) {
  test(`playing renders no row of ${filter ? 'a filtered' : 'an open'} playlist`, async t => {
    const { page } = await harness.open(t);
    const added = await callPlayer(page, 'addTracks', [manyTracks()]);
    await callPlayer(page, 'play');
    if (filter) {
      await page.locator('mplay3r-app .mp-playlist__search-input').fill(filter);
      await waitFor(async () => (await rowTexts(page, 'title')).length === 11, { message: 'filter not applied' });
    }
    await waitForState(page, s => s.currentTime > 0.5);

    await startCounting(page);
    const shown = await page.locator('mplay3r-app .mp-transport__time').textContent();
    await waitFor(async () => (await readCounts(page)).timeUpdates >= 8, { message: 'too few mpTimeUpdate events' });
    const counts = await readCounts(page);

    assert.deepEqual([counts.rowsRendered, counts.rowsVisited], [0, 0], 'rows rendered, rows visited');
    // The transport is still kept up to date.
    assert.notEqual(await page.locator('mplay3r-app .mp-transport__time').textContent(), shown);

    // The counters do see a render of the rows.
    await callPlayer(page, 'updateTrackMetadata', [added[1].id, { artist: 'Another' }]);
    const counted = async () => {
      const { rowsRendered, rowsVisited } = await readCounts(page);
      return rowsRendered > 0 && rowsVisited > 0;
    };
    await waitFor(counted, { message: 'the rows are not counted' });
  });
}

test('playing refreshes only the position, in one frame for each update', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [manyTracks(3)]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.5);

  await startCounting(page);
  await waitFor(async () => (await readCounts(page)).timeUpdates >= 8, { message: 'too few mpTimeUpdate events' });
  let counts = await readCounts(page);
  assert.ok(counts.refreshes['Playback position'] > 0);
  assert.deepEqual([counts.refreshes.Volume, counts.refreshes['Stereo balance']], [0, 0]);
  // One to spare: the count may start between an update and its frame.
  assert.ok(counts.frames <= counts.timeUpdates + 1, `${counts.frames} frames asked for ${counts.timeUpdates} updates`);

  await callPlayer(page, 'setVolume', [0.3]);
  await waitForRange(page, 'Volume', { value: 30, text: '30%' });
  counts = await readCounts(page);
  assert.ok(counts.refreshes.Volume > 0);
  assert.equal(counts.refreshes['Stereo balance'], 0);
});

test('the list is isolated from the rest of the player, and all of its rows are read by screen readers', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [manyTracks()]);
  await page.locator('mplay3r-app .mp-track').nth(39).waitFor({ state: 'attached' });
  assert.equal(await page.locator('mplay3r-app .mp-playlist__body').evaluate(body => getComputedStyle(body).contain), 'layout paint');

  // The tree the browser gives them: Playwright's own roles would not tell what the browser leaves out.
  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send('Accessibility.getFullAXTree');
  const played = nodes.filter(node => !node.ignored && node.role.value === 'button' && node.name.value.startsWith('Play Band — Song'));
  assert.equal(played.length, 40);
  // The search of the browser.
  assert.equal(await page.evaluate(() => window.find('Song 37')), true);
});

//#endregion

//#region The rows follow the tracks

test('a track changed without a change of list is shown at once, filtered or not', async t => {
  const { page } = await harness.open(t);
  const [first, second] = await callPlayer(page, 'addTracks', [[track('Alpha'), track('Beta'), track('Gamma')]]);
  await waitForRows(page, 'title', ['Alpha', 'Beta', 'Gamma']);

  await callPlayer(page, 'updateTrackMetadata', [second.id, { title: 'Alphabet', duration: 65 }]);
  await waitForRows(page, 'title', ['Alpha', 'Alphabet', 'Gamma']);
  await waitForRows(page, 'duration', ['00:30', '01:05', '--:--']);

  const search = page.locator('mplay3r-app .mp-playlist__search-input');
  await search.fill('alpha');
  await waitForRows(page, 'title', ['Alpha', 'Alphabet']);
  // The change alone decides whether the track passes the filter.
  await callPlayer(page, 'updateTrackMetadata', [second.id, { title: 'Delta' }]);
  await waitForRows(page, 'title', ['Alpha']);
  await callPlayer(page, 'updateTrackMetadata', [second.id, { artist: 'Alphaville' }]);
  await waitForRows(page, 'title', ['Alpha', 'Delta']);

  await callPlayer(page, 'removeTrack', [first.id]);
  await waitForRows(page, 'title', ['Delta']);
  await search.fill('');
  await waitForRows(page, 'title', ['Delta', 'Gamma']);
});

test('the duration found while playing, the order and the active row are shown', async t => {
  const { page } = await harness.open(t);
  const added = await callPlayer(page, 'addTracks', [[track('One'), track('Two', { seconds: 20 }), track('Three')]]);
  const activeRow = page.locator('mplay3r-app .mp-track.--active.--playing');
  const playIcons = page.locator('mplay3r-app .mp-track__index .ds-icon');

  await callPlayer(page, 'playTrack', [added[1].id]);
  await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);
  await waitForRows(page, 'duration', ['--:--', '00:20', '--:--']);
  assert.equal(await activeRow.locator('.mp-track__title').textContent(), 'Two');
  assert.equal(await playIcons.count(), 1);

  // With the keyboard, as `ds-sortable` moves the rows itself.
  await page.getByRole('listitem', { name: 'Two' }).focus();
  for (const key of ['Space', 'ArrowDown', 'Space']) {
    await page.keyboard.press(key);
  }
  await waitForState(page, s => s.tracks.map(item => item.title).join() === 'One,Three,Two' && s.currentIndex === 2);
  await waitForRows(page, 'title', ['One', 'Three', 'Two']);
  await waitForRows(page, 'duration', ['--:--', '--:--', '00:20']);
  assert.equal(await activeRow.locator('.mp-track__title').textContent(), 'Two');

  await callPlayer(page, 'pause');
  await waitFor(async () => (await playIcons.count()) === 0, { message: 'the active row still shows the play icon' });
});

test('a player removed and put back shows its new tracks only', async t => {
  const { page } = await harness.open(t);
  await page.evaluate(() => document.querySelector('mplay3r-app').setAttribute('persist', 'false'));
  await callPlayer(page, 'addTracks', [[track('Old song'), track('Old tune')]]);
  await page.locator('mplay3r-app .mp-playlist__search-input').fill('song');
  await waitForRows(page, 'title', ['Old song']);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    player.remove();
    await new Promise(done => setTimeout(done, 300));
    document.querySelector('main').append(player);
  });
  await waitForPlayer(page);
  await waitForRows(page, 'title', []);
  await waitForRange(page, 'Playback position', { value: 0 });
  assert.equal(await page.locator('mplay3r-app .mp-transport__time').textContent(), '00:00');

  await callPlayer(page, 'addTracks', [[track('New tune'), track('New song')]]);
  await waitForRows(page, 'title', ['New tune', 'New song']);
  await callPlayer(page, 'play');
  await waitFor(async () => (await readRange(page, 'Playback position')).value > 0.5, { message: 'the position is not shown' });
});

//#endregion

//#region The ranges follow the player

test('the ranges draw their value after any change of value, bounds or display', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [[track('long'), track('short', { seconds: 8 })]]);
  await waitForState(page, s => s.duration === 30);
  await waitForRange(page, 'Playback position', { value: 0, max: 30, text: '00:00 / 00:30' });

  await callPlayer(page, 'seek', [12]);
  await callPlayer(page, 'setVolume', [0.4]);
  await callPlayer(page, 'setBalance', [-0.5]);
  await waitForRange(page, 'Playback position', { value: 12, text: '00:12 / 00:30' });
  await waitForRange(page, 'Volume', { value: 40, text: '40%' });
  await waitForRange(page, 'Stereo balance', { value: -50 });
  await callPlayer(page, 'toggleMute');
  await waitForRange(page, 'Volume', { value: 0, text: '0%' });
  await callPlayer(page, 'toggleMute');
  await waitForRange(page, 'Volume', { value: 40 });

  // Same value, other bounds.
  await callPlayer(page, 'playTrack', [1]);
  await callPlayer(page, 'pause');
  await callPlayer(page, 'seek', [6]);
  await waitForRange(page, 'Playback position', { value: 6, max: 8, text: '00:06 / 00:08' });
  await callPlayer(page, 'playTrack', [0]);
  await callPlayer(page, 'pause');
  await callPlayer(page, 'seek', [6]);
  await waitForRange(page, 'Playback position', { value: 6, max: 30, text: '00:06 / 00:30' });

  // The compact mode removes the balance, then creates another one.
  await callPlayer(page, 'toggleCompact');
  await page.locator('mplay3r-app input[aria-label="Stereo balance"]').waitFor({ state: 'detached' });
  await callPlayer(page, 'setVolume', [0.7]);
  await waitForRange(page, 'Volume', { value: 70 });
  await callPlayer(page, 'toggleCompact');
  await waitForRange(page, 'Stereo balance', { value: -50 });
  await callPlayer(page, 'toggleEqualizer');
  await waitForRange(page, 'Playback position', { value: 6 });
  await waitForRange(page, 'Volume', { value: 70 });

  await callPlayer(page, 'clearPlaylist');
  await waitForRange(page, 'Playback position', { value: 0 });
});

test('emptying the playlist while playing also empties the position bar', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('only'), title: 'only' }]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.duration > 0 && s.currentTime > 0.3);
  await callPlayer(page, 'clearPlaylist');
  // Longer than the interval between two updates of the audio element.
  await page.waitForTimeout(600);
  assert.equal((await callPlayer(page, 'getState')).duration, 0);
  assert.equal(await page.locator('.mp-transport__seek input').isDisabled(), true);
  assert.equal(await page.locator('.mp-transport__seek input').getAttribute('max'), '100');
});

test('dragging the position is not disturbed by the playback, and the balance snaps to the center', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [[track('long')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  const position = page.locator('mplay3r-app input[aria-label="Playback position"]');
  const drag = (locator, value, type) =>
    locator.evaluate(
      (input, [next, name]) => {
        input.value = next;
        input.dispatchEvent(new Event(name, { bubbles: true }));
      },
      [String(value), type],
    );
  await drag(position, 20, 'input');
  const { currentTime } = await callPlayer(page, 'getState');
  await waitForState(page, s => s.currentTime > currentTime + 0.8);
  await waitForRange(page, 'Playback position', { value: 20, text: '00:20 / 00:30' });
  assert.equal(await page.locator('mplay3r-app .mp-transport__time').textContent(), '00:20');
  await drag(position, 20, 'change');
  await waitForState(page, s => s.currentTime > 20.3);
  await waitFor(async () => (await readRange(page, 'Playback position')).value > 20.3, { message: 'the position does not move again' });

  await drag(page.locator('mplay3r-app input[aria-label="Stereo balance"]'), 3, 'input');
  await waitForRange(page, 'Stereo balance', { value: 0 });

  await callPlayer(page, 'toggleTimeDisplay');
  await waitFor(async () => /^-00:0\d$/.test(await page.locator('mplay3r-app .mp-transport__time').textContent()));
  // Stop puts everything back to the start, even without a new state of the root.
  await callPlayer(page, 'stop');
  await waitForRange(page, 'Playback position', { value: 0 });
});

//#endregion
