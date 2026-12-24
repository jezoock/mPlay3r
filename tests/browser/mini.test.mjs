/**
 * The player inside another application: one line (`mini`), the colors of its page (`palette="inherit"`), its texts
 * (`labels`), and the settings the page gives as attributes or as properties.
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
const focusedName = page => page.evaluate(() => document.activeElement.getAttribute('aria-label'));
const hasFocus = (page, name) => waitFor(async () => (await focusedName(page)) === name, { message: `"${name}" has not the focus` });
const line = page => page.locator('mplay3r-app .mp-mini');

test('is exactly one line at any width, and cuts the name of the track', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini></mplay3r-app>' });
  const player = page.locator('mplay3r-app');

  const check = async situation => {
    for (const width of [200, 240, 480, 1200]) {
      await player.evaluate((el, value) => (el.style.width = `${value}px`), width);
      const { height, tops, outside, name } = await player.evaluate(el => {
        const box = el.getBoundingClientRect();
        const parts = [...el.querySelectorAll('.mp-mini > *')].map(part => part.getBoundingClientRect());
        const text = el.querySelector('.mp-mini__name');
        return {
          height: box.height,
          tops: new Set(parts.map(part => part.top + part.height / 2)).size,
          outside: parts.some((part, i) => part.left < (parts[i - 1]?.right ?? box.left) || part.right > box.right),
          name: { width: text.clientWidth, cut: text.scrollWidth > text.clientWidth },
        };
      });
      const where = `${situation}, ${width} px`;
      assert.ok(height >= 36 && height <= 40, `${where}: ${height} px high`);
      assert.equal(tops, 1, `${where}: on one line`);
      assert.ok(!outside, `${where}: nothing overlaps or leaves the line`);
      assert.ok(name.width > 40, `${where}: ${name.width} px for the name`);
      assert.ok(situation === 'empty' || name.cut === width < 1200, `${where}: name cut`);
    }
  };

  await check('empty');
  assert.equal(await line(page).locator('.mp-mini__name').textContent(), 'No track');
  const names = () =>
    line(page)
      .getByRole('button')
      .evaluateAll(all => all.map(el => el.getAttribute('aria-label')));
  assert.deepEqual(await names(), ['Previous track', 'Play', 'Next track', 'Show the whole player']);
  for (const name of ['Previous track', 'Next track']) {
    assert.equal(await page.getByRole('button', { name }).getAttribute('aria-disabled'), 'true');
  }

  await callPlayer(page, 'addTracks', [[{ ...track(LONG_TITLE), artist: 'Someone' }, track('two')]]);
  await line(page).getByRole('button', { name: 'Play', exact: true }).click();
  await waitForState(page, s => s.currentTime > 0.1);
  await check('playing');
  const name = line(page).locator('.mp-mini__name');
  assert.equal(await name.getAttribute('title'), `${LONG_TITLE} — Someone`);
  assert.equal(await name.textContent(), `${LONG_TITLE} — Someone`);

  await line(page).getByRole('button', { name: 'Next track' }).click();
  await waitForState(page, s => s.currentTrack.title === 'two' && s.currentTime > 0.1);
  await line(page).getByRole('button', { name: 'Pause' }).click();
  await waitForState(page, s => s.status === 'paused');
});

test('play without a track opens the file dialog, and files can be dropped on the line', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini></mplay3r-app>' });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    line(page).getByRole('button', { name: 'Play', exact: true }).click(),
  ]);
  await chooser.setFiles({ name: 'chosen.wav', mimeType: 'audio/wav', buffer: createWav({ seconds: 1 }) });
  await waitForState(page, s => s.tracks.length === 1);

  const data = await page.evaluateHandle(
    bytes => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], 'dropped.wav', { type: 'audio/wav' }));
      return transfer;
    },
    [...createWav({ seconds: 1 })],
  );
  await line(page).dispatchEvent('dragenter', { dataTransfer: data });
  await page.locator('mplay3r-app.--dragging').waitFor();
  assert.ok((await page.locator('mplay3r-app').boundingBox()).height <= 40);
  await line(page).dispatchEvent('drop', { dataTransfer: data });
  await waitForState(page, s => s.tracks.length === 2);
});

test('goes to the whole player and back with the keyboard, without a break in the sound', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini></mplay3r-app>' });
  await page.evaluate(() => {
    window.__changes = [];
    document.querySelector('mplay3r-app').addEventListener('mpMiniChange', event => window.__changes.push(event.detail.mini));
  });
  await callPlayer(page, 'addTracks', [[track('one')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.1);
  await page.evaluate(() => {
    window.__breaks = [];
    document.querySelector('mplay3r-app').addEventListener('mpStateChange', event => {
      if (event.detail.status !== 'playing') window.__breaks.push(event.detail.status);
    });
  });

  await line(page).getByRole('button', { name: 'Show the whole player' }).focus();
  for (let turn = 0; turn < 2; turn += 1) {
    const { currentTime } = await callPlayer(page, 'getState');
    await page.keyboard.press('Enter');
    await hasFocus(page, 'Reduce to one line');
    await page.locator('mplay3r-app .mp-playlist').waitFor();
    assert.equal(await line(page).count(), 0);
    await page.keyboard.press('Enter');
    await hasFocus(page, 'Show the whole player');
    assert.equal(await page.locator('.mp-header, .mp-transport, .mp-playlist').count(), 0);
    await waitForState(page, s => s.status === 'playing' && s.currentTime > currentTime);
  }
  assert.deepEqual(await page.evaluate(() => [window.__changes, window.__breaks]), [[false, true, false, true], []]);

  // The page does it: the focus stays where the user has it.
  await page.locator('#outside').focus();
  await callPlayer(page, 'toggleMini');
  await page.locator('mplay3r-app .mp-header .mp-mini__toggle').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'outside');
});

test('what opens a panel leaves the line, and the Settings window opens over it', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini palette="inherit"></mplay3r-app>' });
  const reduce = () => page.getByRole('button', { name: 'Reduce to one line' }).click();
  const isMini = () => page.locator('mplay3r-app').evaluate(el => el.mini);

  for (const [method, panel] of [
    ['togglePlaylist', '.mp-playlist'],
    ['toggleEqualizer', '.mp-equalizer'],
    ['toggleEqualizer', '.mp-equalizer'],
  ]) {
    await callPlayer(page, method);
    await page.locator(`mplay3r-app ${panel}`).waitFor();
    await reduce();
    await line(page).waitFor();
  }

  await page.evaluate(() =>
    document.querySelector('mplay3r-app').registerPlugin({
      manifest: { id: 'panel-x', name: 'X', version: '1.0.0', description: 'Test', category: 'dsp', permissions: ['ui-slot'] },
      activate: ctx => void ctx.registerSlot({ id: 'p', slot: 'panel', mount: root => void (root.textContent = 'Panel of X') }),
    }),
  );
  for (let turn = 0; turn < 2; turn += 1) {
    await callPlayer(page, 'togglePluginPanel');
    await page.getByText('Panel of X').waitFor();
    await reduce();
    await line(page).waitFor();
  }

  await callPlayer(page, 'toggleSettings', ['theme']);
  await page.getByRole('dialog').getByText('Interface').waitFor();
  assert.equal(await page.getByRole('dialog').getByText('Colors').count(), 0, 'the page chooses the colors');
  assert.equal(await isMini(), true);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await hasFocus(page, 'Show the whole player');
});

test('a theme with a layout of its own gives way to the line, which then stays on top of it', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini></mplay3r-app>' });
  await page.evaluate(() =>
    document.querySelector('mplay3r-app').registerPlugin({
      manifest: { id: 'theme', name: 'T', version: '1.0.0', description: 'Test', category: 'theme', permissions: ['theme'] },
      activate(ctx) {
        ctx.registerTheme({ id: 'layout-t', name: 'T', mountLayout: root => void (root.textContent = 'Layout of T') });
      },
    }),
  );
  await page.evaluate(async () => {
    const host = await document.querySelector('mplay3r-app').getPluginHost();
    host.chooseTheme(host.getThemes()[0].key);
  });
  assert.equal(await page.getByText('Layout of T').count(), 0);
  await line(page).getByRole('button', { name: 'Show the whole player' }).click();
  await page.getByText('Layout of T').waitFor();
  await line(page).getByRole('button', { name: 'Reduce to one line' }).click();
  await page.getByText('Layout of T').waitFor({ state: 'detached' });
});

test('takes the colors of the page, and follows them', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini palette="inherit"></mplay3r-app>' });
  const setTokens = tokens =>
    page.evaluate(values => {
      for (const [name, value] of Object.entries(values)) document.documentElement.style.setProperty(`--ds-${name}`, value);
    }, tokens);
  await callPlayer(page, 'addTracks', [[track('one')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.status === 'playing');

  await setTokens({ 'color-gray-darkest': 'rgb(1, 2, 3)', 'color-gray-dark': 'rgb(4, 5, 6)', 'font-style-default-family': 'serif' });
  await line(page).locator('.mp-mini__name').waitFor();
  await hasStyle(page, '.mp-mini__name', 'color', 'rgb(1, 2, 3)');
  await hasStyle(page, '.mp-mini__name', 'fontFamily', 'serif');
  await hasStyle(page, '.mp-mini__toggle', 'color', 'rgb(4, 5, 6)');
  for (const selector of ['mplay3r-app', '.mp-app__shell', '.mp-mini']) {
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

  await callPlayer(page, 'toggleMini');
  await page.locator('.mp-track.--active').waitFor();
  await setTokens({ 'color-gray-darkest': 'rgb(250, 251, 252)', 'color-primary-base': 'rgb(9, 8, 7)' });
  await hasStyle(page, '.mp-transport__title', 'color', 'rgb(250, 251, 252)');
  await hasStyle(page, '.mp-track.--active .mp-track__title', 'color', 'rgb(9, 8, 7)');

  // Back to a palette of the player.
  await callPlayer(page, 'setPalette', ['sand']);
  await page.locator('[data-mp-palette="sand"]').waitFor();
  await hasStyle(page, '.mp-transport__title', 'color', 'rgb(28, 25, 23)');
});

test('every control of the whole player fits in a narrow panel', async t => {
  const { page } = await open(t, { markup: '<mplay3r-app mini palette="inherit"></mplay3r-app>' });
  await callPlayer(page, 'addTracks', [[{ ...track(LONG_TITLE), artist: LONG_TITLE, format: 'FLAC' }]]);
  await callPlayer(page, 'toggleMini');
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

test('neither the line nor the colors of the page are written in the saved state', async t => {
  const { page } = await open(t, {
    saved: { palette: 'amber', volume: 0.5 },
    markup: '<mplay3r-app mini palette="inherit"></mplay3r-app>',
  });
  await callPlayer(page, 'setVolume', [0.3]);
  await waitFor(async () => (await savedState(page)).volume === 0.3);
  const saved = await savedState(page);
  assert.equal(saved.palette, 'amber', 'the choice of the user is kept');
  assert.ok(!('mini' in saved));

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
  assert.equal(await nothing.page.locator('.mp-mini__toggle').count(), 0, 'a player its page has not reduced has no new button');

  const first = await open(t, { markup: '<mplay3r-app></mplay3r-app>' });
  assert.deepEqual(await read(first.page), wanted);
});

test('has the texts of the page, and English ones for those left out', async t => {
  const labels = { play: 'Lire', noTrack: 'Aucun morceau', expand: 'Tout afficher', reduce: 'Réduire' };
  const script = `document.querySelector('main').append(Object.assign(document.createElement('mplay3r-app'), { mini: true, labels: ${JSON.stringify(labels)} }));`;
  const { page } = await open(t, { script });
  await line(page).getByText('Aucun morceau').waitFor();
  await line(page).getByRole('button', { name: 'Lire' }).waitFor();
  await line(page).getByRole('button', { name: 'Previous track' }).waitFor();
  await line(page).getByRole('button', { name: 'Tout afficher' }).click();
  await page.locator('.mp-header').getByRole('button', { name: 'Réduire' }).click();
  await line(page).waitFor();
});
