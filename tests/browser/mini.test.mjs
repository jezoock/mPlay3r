/**
 * A player inside another application: the line which controls it from elsewhere in the page (`<mp-mini>`), the colors of
 * the page (`palette="inherit"`), and the settings the page gives as attributes or as properties.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { callPlayer, createWav, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

const STORAGE_KEY = 'mplay3r:state:v1';
const LONG_TITLE = 'A very long title of a song that never ends, remastered in the year of the longest night (live)';

/** A page with the embeddable stylesheet only. `script` runs before the player is loaded. */
const open = (t, { markup = '', script = '', saved, ...options } = {}) => {
  harness.server.setFile(
    '/host.html',
    `<!doctype html><html lang="en"><head><title>Host</title><link rel="stylesheet" href="/css/minimal.css" />
    <script type="module" src="/build/mplay3r.esm.js"></script></head>
    <body><button id="outside">Outside</button><script>${saved ? `localStorage.setItem('${STORAGE_KEY}', '${JSON.stringify(saved)}');` : ''}</script><main>${markup}</main><script>${script}</script></body></html>`,
  );
  return harness.open(t, {
    path: '/host.html',
    ...options,
  });
};

const track = (title, options) => ({ src: harness.server.wavUrl(title, options), title });
const savedState = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), STORAGE_KEY);
const style = (page, selector, property) => page.locator(selector).evaluate((el, name) => getComputedStyle(el)[name], property);
const hasStyle = (page, selector, property, value) =>
  waitFor(async () => (await style(page, selector, property)) === value, { message: `${selector}: ${property} is not ${value}` });
const line = page => page.locator('#line');
const lineShows = (page, name) => line(page).locator('.mp-mini__name', { hasText: name }).waitFor();
const PLAYER = '<mplay3r-app id="player"></mplay3r-app>';
const LINE = '<mp-mini id="line" target="#player"></mp-mini>';

test('is exactly one line at any width, and cuts the name of the track', async t => {
  const { page } = await open(t, { markup: LINE + PLAYER });
  await line(page).getByRole('button', { name: 'Play' }).waitFor();

  const check = async situation => {
    for (const width of [200, 240, 480, 1200]) {
      const { height, middles, outside, name } = await line(page).evaluate((el, value) => {
        el.style.width = `${value}px`;
        const box = el.getBoundingClientRect();
        const parts = [...el.children].map(part => part.getBoundingClientRect());
        const text = el.querySelector('.mp-mini__name');
        return {
          height: box.height,
          middles: new Set(parts.map(part => part.top + part.height / 2)).size,
          outside: parts.some((part, i) => part.left < (parts[i - 1]?.right ?? box.left) || part.right > box.right),
          name: { width: text.clientWidth, cut: text.scrollWidth > text.clientWidth },
        };
      }, width);
      const where = `${situation}, ${width} px`;
      assert.equal(height, 36, where);
      assert.equal(middles, 1, `${where}: on one line`);
      assert.ok(!outside, `${where}: nothing overlaps or leaves the line`);
      assert.ok(name.width > 80, `${where}: ${name.width} px for the name`);
      assert.equal(name.cut, situation !== 'empty' && width < 1200, `${where}: name cut`);
    }
  };

  await check('empty');
  await lineShows(page, 'No track');
  const buttons = () =>
    line(page)
      .getByRole('button')
      .evaluateAll(all => all.map(el => [el.getAttribute('aria-label'), el.disabled]));
  assert.deepEqual(await buttons(), [
    ['Previous track', true],
    ['Play', false],
    ['Next track', true],
  ]);

  await callPlayer(page, 'addTracks', [[{ ...track(LONG_TITLE), artist: 'Someone' }, track('two')]]);
  await lineShows(page, LONG_TITLE);
  await line(page).getByRole('button', { name: 'Play' }).click();
  await waitForState(page, s => s.currentTime > 0.1);
  await line(page).getByRole('button', { name: 'Pause' }).waitFor();
  await check('playing');
  const name = line(page).locator('.mp-mini__name');
  assert.equal(await name.getAttribute('title'), `${LONG_TITLE} — Someone`);
  assert.equal(await name.textContent(), `${LONG_TITLE} — Someone`);

  await line(page).getByRole('button', { name: 'Next track' }).click();
  await waitForState(page, s => s.currentTrack.title === 'two' && s.currentTime > 0.1);
  await lineShows(page, 'two');
  await line(page).getByRole('button', { name: 'Previous track' }).click();
  await lineShows(page, LONG_TITLE);
  await line(page).getByRole('button', { name: 'Pause' }).click();
  await waitForState(page, s => s.status === 'paused');
});

test('play without a track opens the file dialog of a hidden player', async t => {
  const { page } = await open(t, { markup: `${LINE}<div hidden>${PLAYER}</div>` });
  const play = line(page).getByRole('button', { name: 'Play' });
  await page.locator('#line button:enabled').waitFor();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), play.click()]);
  await chooser.setFiles({ name: 'chosen.wav', mimeType: 'audio/wav', buffer: createWav({ seconds: 5 }) });
  await lineShows(page, 'chosen');
  await play.click();
  await waitForState(page, s => s.currentTime > 0.1);
});

test('two lines follow one player, and the sound does not depend on them', async t => {
  const { page } = await open(t, { markup: `${LINE}<mp-mini id="second" target="#player"></mp-mini>${PLAYER}` });
  await callPlayer(page, 'addTracks', [[track('one'), track('two')]]);
  await line(page).getByRole('button', { name: 'Play' }).click();
  await page.locator('#second').getByRole('button', { name: 'Pause' }).waitFor();
  await waitForState(page, s => s.currentTime > 0.1);
  await page.evaluate(() => {
    window.__stops = [];
    document.querySelector('#player').addEventListener('mpStateChange', ({ detail }) => {
      if (detail.status !== 'playing') window.__stops.push(detail.status);
    });
    window.__line = document.querySelector('#line');
    window.__line.remove();
  });
  const { currentTime } = await callPlayer(page, 'getState');
  await waitForState(page, s => s.currentTime > currentTime + 0.2);
  assert.deepEqual(await page.evaluate(() => window.__stops), []);

  // What happens meanwhile is known once it is back.
  await callPlayer(page, 'next');
  await waitForState(page, s => s.status === 'playing' && s.currentTrack.title === 'two');
  await page.evaluate(() => document.body.prepend(window.__line));
  await lineShows(page, 'two');
  await line(page).getByRole('button', { name: 'Pause' }).click();
  await waitForState(page, s => s.status === 'paused');
  await page.locator('#second').getByRole('button', { name: 'Play' }).waitFor();
});

test('finds a player which comes later, and the one which replaces it', async t => {
  // The other player tells the test that the page is ready.
  const { page } = await open(t, { markup: `${LINE}<mplay3r-app id="other" persist="false"></mplay3r-app>` });
  await lineShows(page, 'No track');
  assert.equal(await line(page).locator('button:enabled').count(), 0, 'nothing to control');

  const put = (title, palette) =>
    page.evaluate(
      ([name, src, colors]) => {
        const player = document.createElement('mplay3r-app');
        Object.assign(player, { id: 'player', persist: false, palette: colors, tracks: name ? [{ src, title: name }] : undefined });
        document.querySelector('#player')?.remove();
        document.querySelector('main').append(player);
      },
      [title, harness.server.wavUrl('x'), palette],
    );
  await put('first', 'sand');
  await lineShows(page, 'first');
  await page.locator('#line[data-mp-palette="sand"]').waitFor();
  await put('second', 'inherit');
  await lineShows(page, 'second');
  await page.locator('#line.--inherit:not([data-mp-palette])').waitFor();
  await put('', 'slate');
  await lineShows(page, 'No track');
  await page.locator('#line[data-mp-palette="slate"]').waitFor();

  await page.evaluate(() => (document.querySelector('#line').target = '#other'));
  await callPlayer(page, 'addTracks', [[track('elsewhere')]], '#other');
  await lineShows(page, 'elsewhere');
  await page.evaluate(() => document.querySelector('#other').remove());
  await lineShows(page, 'No track');
});

test('takes the colors of the page, and follows them', async t => {
  const { page } = await open(t, { markup: `${LINE}<mplay3r-app id="player" palette="inherit"></mplay3r-app>` });
  const setTokens = tokens =>
    page.evaluate(values => {
      for (const [name, value] of Object.entries(values)) document.documentElement.style.setProperty(`--ds-${name}`, value);
    }, tokens);
  await callPlayer(page, 'addTracks', [[track('one')]]);
  await callPlayer(page, 'play');
  await lineShows(page, 'one');

  await setTokens({ 'color-gray-darkest': 'rgb(1, 2, 3)', 'color-gray-dark': 'rgb(4, 5, 6)', 'font-style-default-family': 'serif' });
  await hasStyle(page, '.mp-mini__name', 'color', 'rgb(1, 2, 3)');
  await hasStyle(page, '.mp-mini__name', 'fontFamily', 'serif');
  await hasStyle(page, '.mp-mini__button >> nth=0', 'color', 'rgb(4, 5, 6)');
  for (const selector of ['mplay3r-app', '.mp-app__shell', '.mp-transport', '.mp-mini']) {
    assert.deepEqual(
      [
        await style(page, selector, 'backgroundColor'),
        await style(page, selector, 'boxShadow'),
        await style(page, selector, 'borderTopWidth'),
      ],
      ['rgba(0, 0, 0, 0)', 'none', '0px'],
      `${selector} lies on the page`,
    );
  }

  await page.locator('.mp-track.--active').waitFor();
  await setTokens({ 'color-gray-darkest': 'rgb(250, 251, 252)', 'color-primary-base': 'rgb(9, 8, 7)' });
  await hasStyle(page, '.mp-transport__title', 'color', 'rgb(250, 251, 252)');
  await hasStyle(page, '.mp-track.--active .mp-track__title', 'color', 'rgb(9, 8, 7)');

  // Back to a palette of the player.
  await callPlayer(page, 'setPalette', ['sand']);
  await page.locator('#player[data-mp-palette="sand"]').waitFor();
  await hasStyle(page, '.mp-transport__title', 'color', 'rgb(28, 25, 23)');
  await hasStyle(page, '.mp-mini__name', 'color', 'rgb(28, 25, 23)');
});

test('every control of the whole player fits in a narrow panel', async t => {
  const { page } = await open(t, { markup: `${LINE}<mplay3r-app id="player" palette="inherit"></mplay3r-app>` });
  await callPlayer(page, 'addTracks', [[{ ...track(LONG_TITLE), artist: LONG_TITLE, format: 'FLAC' }]]);
  await page.locator('.mp-track').waitFor();
  for (const width of [208, 288, 448]) {
    const outside = await page.locator('mplay3r-app').evaluate((el, value) => {
      el.style.width = `${value}px`;
      const right = el.getBoundingClientRect().right + 0.5;
      return [...el.querySelectorAll('ds-trigger, ds-range, .ds-sortable__move, .mp-track__title')]
        .filter(part => part.getBoundingClientRect().right > right || part.getBoundingClientRect().width < 20)
        .map(part => part.getAttribute('action') ?? part.className);
    }, width);
    assert.deepEqual(outside, [], `${width} px`);
  }
});

test('the colors of the page are not written in the saved state, nor offered with others', async t => {
  const { page } = await open(t, {
    saved: { palette: 'amber', volume: 0.5 },
    markup: `${LINE}<mplay3r-app id="player" palette="inherit"></mplay3r-app>`,
  });
  await callPlayer(page, 'setVolume', [0.3]);
  await waitFor(async () => (await savedState(page)).volume === 0.3);
  const saved = await savedState(page);
  assert.equal(saved.palette, 'amber', 'the choice of the user is kept');
  await callPlayer(page, 'toggleSettings', ['theme']);
  await page.getByRole('dialog').getByText('Interface').waitFor();
  assert.equal(await page.getByRole('dialog').getByText('Colors').count(), 0, 'the page chooses the colors');

  await callPlayer(page, 'setPalette', ['slate']);
  await callPlayer(page, 'setPalette', ['inherit']);
  await callPlayer(page, 'setVolume', [0.2]);
  await waitFor(async () => (await savedState(page)).volume === 0.2);
  assert.equal((await savedState(page)).palette, 'slate');
});

test('what the page gives wins over the saved state, as attributes and as properties', async t => {
  const saved = { palette: 'amber', showEqualizer: true, showPlaylist: false, compact: true };
  const wanted = { palette: 'obsidian', showEqualizer: false, showPlaylist: true, compact: false };
  const read = page =>
    page.locator('mplay3r-app').evaluate(({ palette, showEqualizer, showPlaylist, compact }) => ({
      palette,
      showEqualizer,
      showPlaylist,
      compact,
    }));

  const attributes = 'palette="obsidian" show-equalizer="false" show-playlist="true" compact="false"';
  const asAttributes = await open(t, { saved, markup: `<mplay3r-app ${attributes}></mplay3r-app>` });
  assert.deepEqual(await read(asAttributes.page), wanted);

  // Also the values which are those by default.
  const script = `document.querySelector('main').append(Object.assign(document.createElement('mplay3r-app'), ${JSON.stringify(wanted)}));`;
  const asProperties = await open(t, { saved, script });
  assert.deepEqual(await read(asProperties.page), wanted);
  // An element created once the player is loaded, as the components of a page do.
  await asProperties.page.locator('mplay3r-app').evaluate(el => el.remove());
  await asProperties.page.evaluate(script => new Function(script)(), script);
  await waitForPlayer(asProperties.page);
  assert.deepEqual(await read(asProperties.page), wanted);

  const nothing = await open(t, { saved, markup: '<mplay3r-app></mplay3r-app>' });
  assert.deepEqual(await read(nothing.page), saved);
  assert.equal(await nothing.page.getByRole('button', { name: 'Expand player' }).count(), 1);

  const first = await open(t, { markup: '<mplay3r-app></mplay3r-app>' });
  assert.deepEqual(await read(first.page), wanted);
});

test('has the texts of the page, and English ones for those left out', async t => {
  const labels = { play: 'Lire', noTrack: 'Aucun morceau' };
  const script = `document.querySelector('#line').labels = ${JSON.stringify(labels)};`;
  const { page } = await open(t, { markup: LINE + PLAYER, script });
  await lineShows(page, 'Aucun morceau');
  await line(page).getByRole('button', { name: 'Lire' }).waitFor();
  await line(page).getByRole('button', { name: 'Previous track' }).waitFor();
});
