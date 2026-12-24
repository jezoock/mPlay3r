/**
 * The Settings window: its tabs, the interfaces and what is kept of them, the settings of the plugins, the keyboard, and
 * the size of the native window.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { acceptPlugin, callPlayer, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

const dialog = (page, player = 'mplay3r-app') => page.locator(`${player} dialog.mp-settings`);
const tab = (page, name) => dialog(page).getByRole('tab', { name, exact: true });
const choice = (page, name) => dialog(page).getByRole('radio', { name, exact: true });
const layout = (page, text) => page.locator('mplay3r-app .mp-slot.--theme-root').getByText(text, { exact: true });
const settingsButton = page => page.locator('mplay3r-app .mp-header__settings');
const closed = page => page.locator('mp-settings').waitFor({ state: 'detached' });
const open = async (page, name) => {
  await callPlayer(page, 'toggleSettings', [name]);
  await dialog(page).waitFor();
};
const savedTheme = page => page.evaluate(() => localStorage.getItem('mplay3r.plugins.v1.theme'));
const events = page => page.evaluate(() => window.__events ?? []);

/** Source of a plugin with a layout per theme. `start` runs in its activation. */
const themeSource = (id, themes, start = '') => `export default {
  manifest: ${JSON.stringify({ id, name: `Plugin ${id}`, version: '1.0.0', description: 'Test', category: 'theme', permissions: ['theme', 'storage'] })},
  async activate(ctx) {
    for (const id of ${JSON.stringify(themes)}) {
      ctx.registerTheme({ id, name: 'Theme ' + id, mountLayout: root => { root.textContent = 'Layout ' + id; return () => { root.textContent = ''; }; } });
    }
    ${start}
  },
};`;

/** As \`theme-classic\` does: its own choice, applied while it starts. */
const ownChoice = key => `const host = await document.querySelector(ctx.playerTarget).getPluginHost();
    host.setActiveTheme(${JSON.stringify(key)});`;

async function importFile(page, name, source) {
  if (!(await page.locator('mp-store').count())) {
    await callPlayer(page, 'toggleStore');
  }
  await page.locator('mp-store button:has-text("Import .zip"):enabled').waitFor();
  await page.locator('mp-store input[type="file"]').setInputFiles({ name, mimeType: 'text/javascript', buffer: Buffer.from(source) });
  await acceptPlugin(page);
  await page.locator('mp-store .mp-store__card', { hasText: `Plugin ${name.replace('.js', '')}` }).waitFor();
}

/** Registers, from the page, a plugin with settings which writes in `window.__events` when they come and go. */
const registerWithSettings = (page, id, { fail = '', selector = 'mplay3r-app' } = {}) =>
  page.evaluate(
    ([name, failure, player]) =>
      document.querySelector(player).registerPlugin({
        manifest: { id: name, name: `Plugin ${name}`, version: '1.0.0', description: 'Test', category: 'dsp', permissions: ['ui-slot'] },
        activate(ctx) {
          ctx.registerSlot({
            id: 'options',
            slot: 'settings',
            mount(root, target) {
              if (failure) {
                throw new Error(failure);
              }
              (window.__events ??= []).push(`mount ${name} ${target}`);
              const field = document.createElement('input');
              field.setAttribute('aria-label', `Address of ${name}`);
              root.append(field);
              return () => {
                window.__events.push(`clean ${name}`);
                field.remove();
              };
            },
          });
        },
      }),
    [id, fail, selector],
  );

test('the header has a Settings button, no Store and no colors, and fits in 360 px', async t => {
  for (const tauri of [false, true]) {
    const { page } = await harness.open(t, { tauri, contextOptions: { viewport: { width: 360, height: 700 } } });
    // With the button of the panels as well.
    await page.evaluate(() =>
      document.querySelector('mplay3r-app').registerPlugin({
        manifest: { id: 'panel', name: 'Panel', version: '1.0.0', description: 'Test', category: 'dsp', permissions: ['ui-slot'] },
        activate: ctx => void ctx.registerSlot({ id: 'p', slot: 'panel', mount() {} }),
      }),
    );
    const header = page.locator('mplay3r-app .mp-header');
    await header.getByText('EXT').waitFor();
    assert.deepEqual(await header.getByText('Store').count(), 0);
    assert.equal(await header.locator('.--mp-swatch, .mp-header__palettes').count(), 0);
    const overflow = await header.evaluate(element => {
      const right = element.getBoundingClientRect().right;
      return [
        element.scrollWidth - element.clientWidth,
        [...element.querySelectorAll('*')].some(e => e.getBoundingClientRect().right > right),
      ];
    });
    assert.deepEqual(overflow, [0, false], `desktop: ${tauri}`);
    for (const compact of [false, true]) {
      await settingsButton(page).click();
      const box = await dialog(page).boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 700, `${compact} ${JSON.stringify(box)}`);
      await dialog(page).getByRole('button', { name: 'Close settings' }).click();
      await closed(page);
      await callPlayer(page, 'toggleCompact');
    }
  }
});

test('opens over a theme which replaces the interface, and Default brings the interface back', async t => {
  const { page } = await harness.open(t);
  await importFile(page, 'one.js', themeSource('one', ['a']));
  await layout(page, 'Layout a').waitFor();
  await callPlayer(page, 'toggleStore');
  await closed(page);
  assert.equal(await page.locator('mp-header').count(), 0);

  await callPlayer(page, 'toggleStore');
  await dialog(page).locator('mp-store').waitFor();
  await callPlayer(page, 'toggleStore');
  await closed(page);
  await callPlayer(page, 'toggleSettings', ['theme']);
  assert.equal(await choice(page, 'Theme a').isChecked(), true);

  await dialog(page).evaluate(element => (element.__same = true));
  await choice(page, 'Default').check();
  await settingsButton(page).waitFor();
  assert.equal(await layout(page, 'Layout a').count(), 0);
  // The window stayed there meanwhile, the focus as well.
  assert.equal(
    await dialog(page).evaluate(element => element.__same && element.matches(':modal') && element.contains(document.activeElement)),
    true,
  );
  // The button which opened the window did not exist: the focus goes to the one of the interface, even where the browser
  // leaves it in the closed window until the next frame, as the HTML standard allows (Chromium 153, but not 159).
  await dialog(page).evaluate(element => {
    const inside = document.activeElement;
    element.addEventListener('close', () => delete document.activeElement);
    element.close = () => {
      HTMLDialogElement.prototype.close.call(element);
      const { get } = Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement');
      Object.defineProperty(document, 'activeElement', {
        configurable: true,
        get: () => (get.call(document) === document.body ? inside : get.call(document)),
      });
    };
  });
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await settingsButton(page).evaluate(element => element === document.activeElement), true);
});

test('the interface and the color chosen are back after a reload, whatever a theme keeps on its side', async t => {
  const { page } = await harness.open(t);
  await importFile(page, 'one.js', themeSource('one', ['a', 'b'], ownChoice('one:a')));
  await importFile(page, 'two.js', themeSource('two', ['c']));
  // The one just installed is displayed, as before.
  await layout(page, 'Layout c').waitFor();
  await tab(page, 'Theme').click();
  await choice(page, 'Emerald').check();

  const waitForPlugins = () =>
    waitFor(
      () =>
        page.evaluate(async () => {
          const plugins = (await document.querySelector('mplay3r-app').getPluginHost()).getPlugins();
          return plugins.length === 2 && plugins.every(({ status }) => status !== 'installed');
        }),
      { message: 'the plugins are not back' },
    );
  const reload = async () => {
    await waitForState(page, state => state.palette === 'emerald');
    await waitFor(() => page.evaluate(() => /"palette":"emerald"/.test(JSON.stringify({ ...localStorage }).replaceAll('\\', ''))));
    await page.reload();
    await waitForPlayer(page);
    await waitForPlugins();
    await page.waitForTimeout(100);
    assert.equal((await callPlayer(page, 'getState')).palette, 'emerald');
  };

  await choice(page, 'Theme b').check();
  await reload();
  await layout(page, 'Layout b').waitFor();
  await open(page, 'theme');
  assert.deepEqual([await choice(page, 'Theme b').isChecked(), await choice(page, 'Emerald').isChecked()], [true, true]);

  await choice(page, 'Default').check();
  await reload();
  await settingsButton(page).waitFor();

  // A choice made in a theme itself counts too.
  await page.evaluate(async () => (await document.querySelector('mplay3r-app').getPluginHost()).setActiveTheme('two:c'));
  await reload();
  await layout(page, 'Layout c').waitFor();

  // Without its plugin: the default interface, and no message.
  await callPlayer(page, 'disablePlugin', ['two']);
  await reload();
  await settingsButton(page).waitFor();
  assert.equal(await page.locator('.ds-toaster__message').count(), 0);
});

test('a theme of the page does not replace the choice of the user either', async t => {
  harness.server.setFile(
    '/theme.html',
    `<!doctype html><link rel="stylesheet" href="/css/minimal.css"><script type="module" src="/build/mplay3r.esm.js"></script>
<mplay3r-app></mplay3r-app><script type="module">
import plugin from '/one.js';
await customElements.whenDefined('mplay3r-app');
await document.querySelector('mplay3r-app').registerPlugin(plugin);
window.__registered = true;</script>`,
  );
  harness.server.setFile('/one.js', themeSource('one', ['a']));
  const { page } = await harness.open(t, { path: '/theme.html' });
  await layout(page, 'Layout a').waitFor();
  assert.equal(await savedTheme(page), null);
  await open(page, 'theme');
  await choice(page, 'Default').check();
  await settingsButton(page).waitFor();
  await page.reload();
  await page.waitForFunction(() => window.__registered);
  await page.waitForTimeout(100);
  assert.equal(await layout(page, 'Layout a').count(), 0);
  await settingsButton(page).waitFor();
});

test('the settings of a plugin are mounted once per opening, and leave with it', async t => {
  const { page } = await harness.open(t);
  await registerWithSettings(page, 'one');
  await registerWithSettings(page, 'two', { fail: 'no luck' });
  const field = page.getByLabel('Address of one');
  const mounted = ['mount one #mplay3r', 'clean one'];

  await open(page, 'plugins');
  await field.waitFor();
  // The failure is in its card, and nowhere else.
  await dialog(page).locator('article', { hasText: 'Plugin two' }).getByText('Unable to show these settings: no luck').waitFor();
  // Its shortcuts are those of a text field.
  await field.pressSequentially('zxcvbsrm');
  assert.equal(await field.inputValue(), 'zxcvbsrm');
  const { muted, shuffle, repeat } = await callPlayer(page, 'getState');
  assert.deepEqual([muted, shuffle, repeat], [false, false, 'off']);

  // Closed and opened at once: the same as with a wait.
  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    await player.toggleSettings();
    await player.toggleSettings('plugins');
  });
  await waitFor(async () => (await events(page)).length === 3);
  await tab(page, 'General').click();
  await tab(page, 'Plugins').click();
  await field.waitFor();
  assert.deepEqual(await events(page), [...mounted, ...mounted, mounted[0]]);
  assert.equal(await field.count(), 1);

  const card = dialog(page).locator('article', { hasText: 'Plugin one' });
  await card.getByRole('switch').click();
  await field.waitFor({ state: 'detached' });
  assert.deepEqual(await events(page), [...mounted, ...mounted, ...mounted]);
  assert.equal(await card.count(), 1);
  await card.getByRole('switch').click();
  await field.waitFor();

  // Moving the player keeps them, removing it does not.
  await page.evaluate(() => {
    const box = document.createElement('div');
    document.body.append(box);
    box.append(document.querySelector('mplay3r-app'));
  });
  await page.waitForTimeout(100);
  assert.equal((await events(page)).length, 7);
  assert.equal(await dialog(page).evaluate(element => element.matches(':modal')), true);
  await page.evaluate(() => document.querySelector('mplay3r-app').remove());
  await waitFor(async () => (await events(page)).length === 8);
});

test('a plugin which does not start says why, and its switch goes back', async t => {
  const { page } = await harness.open(t);
  await page.evaluate(() =>
    document.querySelector('mplay3r-app').registerPlugin(
      {
        manifest: { id: 'bad', name: 'Bad', version: '1.0.0', description: 'Test', category: 'dsp', permissions: [] },
        activate() {
          throw new Error('no such box');
        },
      },
      false,
    ),
  );
  await open(page, 'plugins');
  const toggle = dialog(page).getByRole('switch');
  await toggle.click();
  await dialog(page).getByText('no such box').waitFor();
  await waitFor(async () => (await toggle.getAttribute('aria-checked')) === 'false', { message: 'the switch says it is on' });
});

test('without a plugin, a button leads to the Store', async t => {
  const { page } = await harness.open(t);
  await open(page, 'plugins');
  await dialog(page).getByRole('button', { name: 'Browse the Store' }).click();
  await dialog(page).locator('mp-store').waitFor();
  assert.equal(await tab(page, 'Store').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('mplay3r-app').getAttribute('show-store'), '');
  await tab(page, 'General').click();
  await page.locator('mplay3r-app[show-settings]:not([show-store])').waitFor();
});

test('a page without plugins has no Store, and leaves out the plugins installed before', async t => {
  const { page } = await harness.open(t);
  await importFile(page, 'saved.js', themeSource('saved', ['a']));

  const visit = async attributes => {
    harness.server.setFile(
      '/host.html',
      `<!doctype html><script type="module" src="/build/mplay3r.esm.js"></script><mplay3r-app ${attributes}></mplay3r-app>`,
    );
    await page.goto(harness.server.url('/host.html'));
    await waitForPlayer(page);
  };
  const tabs = () => dialog(page).getByRole('tab').allTextContents();
  const plugins = () =>
    page.evaluate(async () => {
      const host = await document.querySelector('mplay3r-app').getPluginHost();
      await host.restore();
      return host.getPlugins().map(plugin => plugin.manifest.id);
    });

  await visit('allow-plugins="false" show-store');
  assert.equal(await page.evaluate(() => document.querySelector('mplay3r-app').showStore), false);
  assert.equal(await page.locator('mp-settings').count(), 0);
  assert.deepEqual(await plugins(), []);
  await callPlayer(page, 'toggleStore');
  await dialog(page).waitFor();
  assert.deepEqual(await tabs(), ['General', 'Theme']);
  assert.equal(await tab(page, 'General').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('End');
  await choice(page, 'Amber').waitFor();
  await page.keyboard.press('ArrowRight');
  await dialog(page).getByText('Playback speed').waitFor();
  await callPlayer(page, 'toggleStore');
  await closed(page);

  await visit('allow-plugins="false" palette="inherit"');
  await open(page, 'theme');
  assert.deepEqual(await tabs(), ['General']);
  await dialog(page).getByText('Playback speed').waitFor();
  await registerWithSettings(page, 'mine');
  assert.deepEqual(await plugins(), ['mine']);

  await visit('');
  assert.deepEqual(await plugins(), ['saved']);
});

test('works with the keyboard alone, away from the shortcuts of the player', async t => {
  const { page } = await harness.open(t);
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a'), title: 'A' }]]);
  await callPlayer(page, 'play');
  await waitForState(page, state => state.status === 'playing');
  const before = await callPlayer(page, 'getState');

  await settingsButton(page).focus();
  await page.keyboard.press('Enter');
  await dialog(page).waitFor();
  const focused = () => page.evaluate(() => document.activeElement.textContent.trim());
  await waitFor(async () => (await focused()) === 'General');
  for (const [key, name] of [
    ['ArrowLeft', 'Store'],
    ['ArrowRight', 'General'],
    ['End', 'Store'],
    ['Home', 'General'],
    ['ArrowRight', 'Theme'],
  ]) {
    await page.keyboard.press(key);
    await waitFor(async () => (await tab(page, name).getAttribute('aria-selected')) === 'true', { message: `${key}: ${name}` });
    assert.equal(await focused(), name);
  }
  // The interface, then the colors.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowDown');
  await waitForState(page, state => state.palette === 'slate');
  for (const key of ['c', 'v', 'm', 'b', 's', 'r']) {
    await page.keyboard.press(key);
  }
  // Nothing has the focus.
  await page.evaluate(() => document.activeElement.blur());
  for (const key of [' ', 'm', 's', 'ArrowDown']) {
    await page.keyboard.press(key);
  }
  await page.keyboard.press('Escape');
  await closed(page);
  await waitFor(() => settingsButton(page).evaluate(element => element === document.activeElement), {
    message: 'the focus did not come back',
  });
  const after = await callPlayer(page, 'getState');
  for (const name of ['status', 'muted', 'shuffle', 'repeat', 'volume']) {
    assert.equal(after[name], before[name], name);
  }
  await page.keyboard.press('m');
  await waitForState(page, state => state.muted);
});

test('a click outside closes the window, a selection which ends there does not', async t => {
  const { page } = await harness.open(t);
  await settingsButton(page).click();
  const box = await dialog(page).boundingBox();
  await page.mouse.move(box.x + 60, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x - 10, box.y + 120);
  await page.mouse.up();
  await page.waitForTimeout(50);
  assert.equal(await dialog(page).isVisible(), true);
  await page.mouse.click(box.x - 10, box.y + 120);
  await closed(page);
  assert.equal(await settingsButton(page).evaluate(element => element === document.activeElement), true);
});

test('time display and speed follow the player, and change it', async t => {
  const { page } = await harness.open(t);
  await open(page, 'general');
  await choice(page, 'Remaining').check();
  await waitForState(page, state => state.showRemaining);
  await dialog(page).getByRole('slider', { name: 'Playback speed' }).fill('1.5');
  await waitForState(page, state => state.playbackRate === 1.5);
  await callPlayer(page, 'setPlaybackRate', [0.75]);
  await dialog(page).getByText('0.75×').waitFor();
  assert.equal(await dialog(page).getByRole('slider').inputValue(), '0.75');
});

test('the question of the Store is above the window, and Escape closes one at a time', async t => {
  const source = themeSource('listed', ['x']);
  const { page } = await harness.open(t, {
    github: url =>
      url.pathname.endsWith('.json')
        ? {
            json: {
              schemaVersion: 1,
              name: 'Test',
              plugins: [
                {
                  id: 'listed',
                  name: 'Plugin listed',
                  version: '1.0.0',
                  description: 'Test',
                  category: 'theme',
                  permissions: ['theme', 'storage'],
                  entry: 'listed.js',
                  sha256: createHash('sha256').update(source).digest('hex'),
                },
              ],
            },
          }
        : { body: source, contentType: 'text/javascript' },
  });
  // Without any click before, the browser would close both windows together.
  await callPlayer(page, 'toggleStore');
  const install = page.locator('mp-store').getByRole('button', { name: 'Install' });
  await install.waitFor();
  await install.evaluate(button => button.click());
  const consent = page.locator('dialog.mp-store__consent');
  await consent.waitFor();
  const { x, y, width, height } = await consent.boundingBox();
  assert.equal(
    await page.evaluate(
      ([left, top]) => Boolean(document.elementFromPoint(left, top).closest('.mp-store__consent')),
      [x + width / 2, y + height / 2],
    ),
    true,
  );
  await page.keyboard.press('Escape');
  await consent.waitFor({ state: 'detached' });
  assert.equal(await dialog(page).evaluate(element => element.open), true);
  // The message is above the window too.
  const message = dialog(page).locator('.ds-toaster__message', { hasText: 'was not installed' });
  await message.waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
});

test('two players have their own window and theme', async t => {
  harness.server.setFile(
    '/two-settings.html',
    '<!doctype html><link rel="stylesheet" href="/css/minimal.css"><script type="module" src="/build/mplay3r.esm.js"></script>' +
      '<mplay3r-app id="left" persist="false" global-shortcuts="true"></mplay3r-app>' +
      '<mplay3r-app id="right" persist="false" global-shortcuts="true" show-store></mplay3r-app>',
  );
  const { page } = await harness.open(t, { path: '/two-settings.html' });
  // `show-store` in the markup opens the window, on the Store.
  await dialog(page, '#right').locator('mp-store').waitFor();
  assert.equal(await dialog(page, '#left').count(), 0);

  for (const id of ['left', 'right']) {
    await page.evaluate(
      async ([player, source]) => {
        const { default: plugin } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
        await document.getElementById(player).registerPlugin(plugin);
      },
      [id, themeSource('one', ['a'])],
    );
  }
  await callPlayer(page, 'toggleSettings', ['theme'], '#right');
  await dialog(page, '#right').getByRole('radio', { name: 'Default' }).check();
  await page.locator('#right .mp-header').waitFor();
  await callPlayer(page, 'toggleSettings', ['theme'], '#left');
  await dialog(page, '#left').waitFor();
  assert.equal(await page.locator('#left .--theme-root').count(), 1);
  assert.equal(await dialog(page, '#left').getByRole('radio', { name: 'Theme a' }).isChecked(), true);

  // The last one opened first.
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page, '#left').count()) === 0 || (await dialog(page, '#right').count()) === 0);
  assert.deepEqual([await dialog(page, '#left').count(), await dialog(page, '#right').count()].sort(), [0, 1]);
  await page.keyboard.press('Escape');
  await closed(page);
});

test('headless, nothing is rendered', async t => {
  harness.server.setFile(
    '/headless.html',
    '<!doctype html><script type="module" src="/build/mplay3r.esm.js"></script><mplay3r-app headless persist="false"><p>Mine</p></mplay3r-app>',
  );
  const { page } = await harness.open(t, { path: '/headless.html' });
  await callPlayer(page, 'toggleSettings');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('mp-settings').count(), 0);
  await page.getByText('Mine').waitFor();
});

test('on desktop, the native window grows for the window and comes back, compact or not', async t => {
  const { page, tauri } = await harness.open(t, {
    tauri: cmd => (cmd === 'get_app_info' ? { isDesktop: true, isPortable: true, dataDir: '/home/ada/mPlay3r/data' } : undefined),
    contextOptions: { viewport: { width: 544, height: 420 } },
  });
  const sizes = () => tauri.calls.filter(({ args }) => args?.height).map(({ args }) => args.height);
  const waitForSize = check =>
    waitFor(() => check(sizes().at(-1)), { message: 'the window has not the expected size' }).catch(error =>
      assert.fail(`${error.message}: ${sizes()}`),
    );
  await callPlayer(page, 'togglePlaylist');
  for (const compact of [false, true]) {
    if (compact) {
      await callPlayer(page, 'toggleCompact');
    }
    await waitForSize(height => height < (compact ? 240 : 300));
    const [before] = sizes().slice(-1);
    await settingsButton(page).click();
    await waitForSize(height => height >= 540 && height <= 960);
    await dialog(page).getByText('/home/ada/mPlay3r/data').waitFor();
    await page.keyboard.press('Escape');
    await waitForSize(height => height === before);
  }
});
