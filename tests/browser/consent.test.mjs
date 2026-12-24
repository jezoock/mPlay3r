/**
 * The agreement of the user before a plugin runs: nothing of its code is executed without it, not even its module.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { callPlayer, setupHarness, waitFor, waitForState } from './helpers.mjs';

const harness = setupHarness();

const urlOf = name => `https://raw.githubusercontent.com/t/${name}/main/registry.json`;
const sourceOf = manifest => `(window.__ran ??= []).push('module');
export default { manifest: ${JSON.stringify(manifest)}, activate: () => void window.__ran.push('activate') };`;
const manifestOf = (overrides = {}) => ({
  id: 'demo',
  name: 'Demo',
  version: '1.0.0',
  description: 'Test plugin',
  category: 'dsp',
  permissions: ['network', 'track-metadata'],
  ...overrides,
});

/** Opens the Store on these registries: `{ name: manifest }`, which can be changed before "Refresh". */
async function openStore(t, published, options = {}) {
  const github = url => {
    const [, , name, , file] = url.pathname.split('/');
    const manifest = published[name];
    if (!manifest) {
      return undefined;
    }
    const code = sourceOf(manifest);
    return file === 'registry.json'
      ? {
          json: {
            schemaVersion: 1,
            name: 'Official',
            plugins: [{ ...manifest, entry: 'demo.js', sha256: createHash('sha256').update(code).digest('hex') }],
          },
        }
      : { body: code, contentType: 'text/javascript' };
  };
  const opened = await harness.open(t, { github, ...options });
  const { page } = opened;
  await page.evaluate(urls => (document.querySelector('mplay3r-app').storeRegistries = urls), Object.keys(published).map(urlOf));
  await callPlayer(page, 'toggleStore');
  await card(page).waitFor();
  return opened;
}

const card = page => page.locator('mp-store .mp-store__card', { hasText: 'Demo' });
const dialog = page => page.locator('dialog.mp-store__consent');
/** Clicks as a user does: the button which accepts is only ready after a short delay. */
const answerConsent = (page, accept = true) =>
  dialog(page)
    .getByRole('button', { name: accept ? /^(Install|Replace|Run)$/ : 'Cancel' })
    .click();
const ran = page => page.evaluate(() => window.__ran ?? []);
const installed = page =>
  page.evaluate(async () =>
    (await document.querySelector('mplay3r-app').getPluginHost()).getPlugins().map(({ manifest }) => `${manifest.id}@${manifest.version}`),
  );
const clickInstall = page =>
  card(page)
    .getByRole('button', { name: /^(Install|Update)/ })
    .click();
const importFile = (page, name, buffer) =>
  page.locator('mp-store input[type="file"]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(buffer) });
const focused = page => page.evaluate(() => document.activeElement?.textContent.trim());

/** The question is over, and nothing of the plugin has run. */
async function assertRefused(page) {
  await dialog(page).waitFor({ state: 'detached' });
  await page.locator('mp-store button:has-text("Import .zip"):enabled').waitFor();
  assert.deepEqual([await ran(page), await installed(page)], [[], []]);
}

test('refusing runs nothing of the plugin, neither its module nor its activation', async t => {
  const { page } = await openStore(t, { one: manifestOf() });
  await clickInstall(page);
  await answerConsent(page, false);
  await assertRefused(page);
  await page.locator('mplay3r-app .ds-toaster__message', { hasText: '"Demo" was not installed' }).first().waitFor({ state: 'attached' });

  await clickInstall(page);
  await dialog(page).waitFor();
  await page.keyboard.press('Escape');
  await assertRefused(page);

  await importFile(page, 'demo.js', sourceOf(manifestOf()));
  await dialog(page).getByText('Run demo.js?').waitFor();
  assert.deepEqual(await ran(page), []);
  await answerConsent(page, false);
  await assertRefused(page);

  await clickInstall(page);
  await dialog(page).waitFor();
  assert.deepEqual(await ran(page), []);
  await answerConsent(page);
  await waitFor(async () => (await ran(page)).length === 2);
  assert.deepEqual([await ran(page), await installed(page)], [['module', 'activate'], ['demo@1.0.0']]);
});

test('says who publishes the plugin and what it asks for, as plain text', async t => {
  const { page } = await openStore(t, { one: manifestOf({ name: 'Demo <img src=x onerror=alert(1)>' }) });
  await clickInstall(page);
  const text = await dialog(page).innerText();
  for (const part of [
    'Install Demo <img src=x onerror=alert(1)> v1.0.0?',
    'Only continue if you trust its source.',
    'Plugins are not isolated.',
    `From: ${urlOf('one')}`,
    'This does not mean that it is safe.',
    'Use the Internet and your local network',
    'See where your music files are, and change the titles shown',
  ]) {
    assert.ok(text.includes(part), `${part}\n---\n${text}`);
  }
  assert.ok(!text.includes('Official'), 'the name a registry gives itself proves nothing');
  assert.equal(await dialog(page).locator('img').count(), 0);
});

test('asks again for an update with a new permission or from another registry only', async t => {
  const published = { one: manifestOf(), two: undefined };
  const { page } = await openStore(t, published);
  await clickInstall(page);
  await answerConsent(page);
  await waitFor(async () => (await installed(page)).length === 1);

  const publish = async (name, manifest) => {
    published[name] = manifest;
    await page.locator('mp-store button:has-text("Refresh")').click();
    await card(page)
      .getByRole('button', { name: `Update v${manifest.version}` })
      .waitFor();
    await clickInstall(page);
  };
  const waitForVersion = version =>
    waitFor(async () => (await installed(page))[0] === `demo@${version}`, { message: `${version} not installed` });

  await publish('one', manifestOf({ version: '1.1.0' }));
  await waitForVersion('1.1.0');
  assert.equal(await dialog(page).count(), 0);

  await publish('one', manifestOf({ version: '1.2.0', permissions: ['network', 'track-metadata', 'storage'] }));
  await dialog(page).getByText('Save its own settings on this device (new)').waitFor();
  assert.equal(await dialog(page).getByText('(new)', { exact: true }).count(), 1);
  await dialog(page).getByText('Replace Demo v1.1.0 with v1.2.0?').waitFor();
  await answerConsent(page);
  await waitForVersion('1.2.0');

  published.one = undefined;
  await page.locator('mp-store button:has-text("Registries")').click();
  await page.getByRole('button', { name: `Remove registry ${urlOf('one')}` }).click();
  await page.locator('mp-store .mp-store__source', { hasText: `From ${urlOf('one')}` }).waitFor();
  await publish('two', manifestOf({ version: '1.3.0' }));
  await dialog(page)
    .getByText(`The source has changed. The installed version came from: ${urlOf('one')}`)
    .waitFor();
  await answerConsent(page, false);
  await dialog(page).waitFor({ state: 'detached' });
  assert.deepEqual(await installed(page), ['demo@1.2.0']);
  await card(page)
    .getByText(`Installed from ${urlOf('one')} · v1.3.0 comes from ${urlOf('two')}`)
    .waitFor();
});

test('works with the keyboard alone, away from the shortcuts of the player', async t => {
  const { page } = await openStore(t, { one: manifestOf() });
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a'), title: 'A' }]]);
  await callPlayer(page, 'play');
  await waitForState(page, state => state.status === 'playing');

  const install = card(page).getByRole('button', { name: 'Install' });
  await install.focus();
  await page.keyboard.press('Enter');
  await dialog(page).waitFor();
  assert.equal(await focused(page), 'Cancel');
  // Pause, stop, mute, next: nothing happens.
  for (const key of ['c', 'v', 'm', 'b', 'ArrowDown']) {
    await page.keyboard.press(key);
  }
  const state = await callPlayer(page, 'getState');
  assert.deepEqual([state.status, state.muted], ['playing', false]);

  // The focus never reaches the player behind.
  await page.locator('dialog.mp-store__consent button:enabled').nth(1).waitFor();
  const visited = [];
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    visited.push(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement.closest('dialog'))));
  }
  assert.ok(visited.every(Boolean), String(visited));

  await page.keyboard.press('Escape');
  await assertRefused(page);
  await waitFor(async () => (await focused(page)) === 'Install', { message: 'the focus did not come back' });

  await page.keyboard.press('Enter');
  await dialog(page).waitFor();
  await page.locator('dialog.mp-store__consent button:enabled').nth(1).waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'Install');
  await page.keyboard.press('Enter');
  await waitFor(async () => (await installed(page)).length === 1);
  // "Install" is gone: the focus is on what took its place.
  await waitFor(() => page.evaluate(() => Boolean(document.activeElement.closest('.mp-store__card-controls'))), {
    message: 'the focus was lost',
  });
  // The Settings window, still open, keeps the shortcuts away as well. They are back once it is closed.
  await page.evaluate(() => document.activeElement.blur());
  await page.locator('mp-store .mp-store__heading').click();
  await page.keyboard.press('m');
  assert.equal((await callPlayer(page, 'getState')).muted, false);
  await page.keyboard.press('Escape');
  await page.locator('mp-settings').waitFor({ state: 'detached' });
  await page.locator('mplay3r-app').getByRole('listitem', { name: 'A' }).focus();
  await page.keyboard.press('m');
  await waitForState(page, s => s.muted);
});

test('closing the panel, moving or removing the player is a refusal', async t => {
  const { page } = await openStore(t, { one: manifestOf() });
  const change = {
    'closing the panel': () => document.querySelector('mplay3r-app').toggleStore(),
    'moving the player': () => {
      const box = document.createElement('div');
      document.body.append(box);
      box.append(document.querySelector('mplay3r-app'));
    },
    'removing the player': () => {
      window.__player = document.querySelector('mplay3r-app');
      window.__player.remove();
    },
  };
  for (const [name, action] of Object.entries(change)) {
    if (!(await page.locator('mp-store').count())) {
      await callPlayer(page, 'toggleStore');
    }
    await clickInstall(page);
    await dialog(page).waitFor();
    await page.evaluate(action);
    await dialog(page).waitFor({ state: 'detached' });
    await page.waitForTimeout(200);
    assert.deepEqual(await ran(page), [], name);
    // The page answers again, keyboard included, once the Settings window is closed as well.
    if (await page.locator('mp-store').count()) {
      await callPlayer(page, 'toggleStore');
      await page.locator('mp-store').waitFor({ state: 'detached' });
    }
    assert.equal(
      await page.evaluate(() => {
        let seen = false;
        document.body.addEventListener('keydown', () => (seen = true), { once: true });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
        return seen;
      }),
      true,
      name,
    );
  }
});

test('is readable on every palette and on a small screen', async t => {
  const longList = ['playback-control', 'playlist-write', 'track-metadata', 'audio-analyser', 'audio-context', 'network'];
  const { page } = await openStore(
    t,
    { one: manifestOf({ permissions: [...longList, 'local-server', 'ui-slot', 'theme', 'storage'] }) },
    { contextOptions: { viewport: { width: 320, height: 420 } } },
  );
  await clickInstall(page);
  await dialog(page).waitFor();
  await page.locator('dialog.mp-store__consent button:enabled').nth(1).waitFor();
  for (const palette of ['obsidian', 'slate', 'amber', 'emerald', 'sand']) {
    await callPlayer(page, 'setPalette', [palette]);
    await page.locator(`[data-mp-palette="${palette}"] dialog.mp-store__consent`).waitFor();
    const ratios = await page.evaluate(() => {
      const luminance = color => {
        const [r, g, b] = color.match(/[\d.]+/g).map(value => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const background = element => {
        const color = getComputedStyle(element).backgroundColor;
        return color === 'rgba(0, 0, 0, 0)' ? background(element.parentElement) : color;
      };
      return [...document.querySelectorAll('dialog.mp-store__consent :is(h2, p, strong, li, button)')].map(element => {
        const [a, b] = [luminance(getComputedStyle(element).color), luminance(background(element))].sort((x, y) => y - x);
        return (a + 0.05) / (b + 0.05);
      });
    });
    assert.ok(ratios.length > 12 && Math.min(...ratios) >= 4.5, `${palette}: ${Math.min(...ratios)}`);
  }
  // The text scrolls, and the buttons stay in view.
  const box = await dialog(page).boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 320 && box.y + box.height <= 420, JSON.stringify(box));
  assert.ok(
    await page.evaluate(
      () => document.querySelector('.mp-store__consent-text').scrollHeight > document.querySelector('.mp-store__consent-text').clientHeight,
    ),
  );
  for (const button of await dialog(page).locator('button').all()) {
    const { y, height } = await button.boundingBox();
    assert.ok(y + height <= 420);
  }
});

// The files of https://github.com/jezoock/mPlay3r-addons, when a copy is there: MPLAY3R_ADDONS_PATH=/path/to/mPlay3r-addons
const ADDONS = process.env.MPLAY3R_ADDONS_PATH;
test('the official plugins install and start once accepted', { skip: !ADDONS && 'MPLAY3R_ADDONS_PATH is not set' }, async t => {
  assert.ok(existsSync(`${ADDONS}/registry.json`));
  const registry = JSON.parse(readFileSync(`${ADDONS}/registry.json`, 'utf8'));
  assert.equal(registry.plugins.length, readdirSync(`${ADDONS}/dist`).filter(name => name.endsWith('.js')).length);
  const { page } = await harness.open(t, {
    github: url => {
      const file = url.pathname.split('/main/')[1];
      return file === 'registry.json' ? { json: registry } : { body: readFileSync(`${ADDONS}/${file}`), contentType: 'text/javascript' };
    },
  });
  await callPlayer(page, 'toggleStore');
  for (const { id, name, version, permissions } of registry.plugins) {
    const plugin = page.locator('mp-store .mp-store__card', { has: page.locator('.mp-store__card-title', { hasText: name }) }).first();
    await plugin.getByRole('button', { name: 'Install' }).click();
    await dialog(page).getByText(`Install ${name} v${version}?`).waitFor();
    assert.equal(await dialog(page).locator('li').count(), permissions.length);
    await answerConsent(page);
    const record = await waitFor(() =>
      page.evaluate(async key => (await document.querySelector('mplay3r-app').getPluginHost()).getPlugin(key), id),
    );
    assert.deepEqual([id, record.status, record.lastError], [id, 'active', undefined]);
    // Some themes replace the whole player, the Store included.
    await page.evaluate(async key => (await document.querySelector('mplay3r-app').getPluginHost()).disable(key), id);
  }
});
