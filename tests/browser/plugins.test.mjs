/**
 * Plugins kept between two starts of the player: restoration, integrity, storage failures and updates.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { acceptPlugin, callPlayer, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

const REGISTRY_KEY = 'mplay3r.plugins.v1.registry';
const DB_NAME = 'mplay3r-plugins';

/** Source of a plugin that writes what happens to it in `window.__log`. */
function pluginSource(id, { version = '1.0.0', activate = '', permissions = [] } = {}) {
  const manifest = { id, name: `Plugin ${id}`, version, description: 'Test plugin', category: 'dsp', permissions };
  return `const log = event => (window.__log ??= []).push(event + ' ${id}@${version}');
log('load');
export default {
  manifest: ${JSON.stringify(manifest)},
  async activate(ctx) {
    ${activate}
    log('start');
  },
  deactivate() {
    log('stop');
  },
};
`;
}

const log = page => page.evaluate(() => window.__log ?? []);
const plugins = async (page, selector) =>
  Object.fromEntries(
    (
      await page.evaluate(async sel => {
        const host = await document.querySelector(sel).getPluginHost();
        return host.getPlugins().map(({ manifest, status, lastError }) => [manifest.id, { status, version: manifest.version, lastError }]);
      }, selector ?? 'mplay3r-app')
    ).values(),
  );

const waitForPlugin = (page, id, status, selector) =>
  waitFor(
    async () => {
      const found = (await plugins(page, selector))[id];
      return found?.status === status && found;
    },
    { message: `Plugin ${id} never became ${status}` },
  );

const savedRegistry = page => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}'), REGISTRY_KEY);

/** Runs `change(store, records)` in the page over the saved codes, and returns what they are afterwards. */
const editBundles = (page, change = '') =>
  page.evaluate(
    async ([name, body]) => {
      const done = request =>
        new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      // Opening it would create it, without its content.
      if (!(await indexedDB.databases()).some(db => db.name === name)) {
        return [];
      }
      const db = await done(indexedDB.open(name));
      const store = db.transaction('bundles', 'readwrite').objectStore('bundles');
      const records = await done(store.getAll());
      new Function('store', 'records', body)(store, records);
      const after = await done(store.getAll());
      db.close();
      return after.map(({ id, version, sha256, origin, bytes }) => ({
        id,
        version,
        sha256,
        origin,
        code: new TextDecoder().decode(bytes),
      }));
    },
    [DB_NAME, change],
  );

async function openStore(page) {
  if (!(await page.locator('mp-store').count())) {
    await callPlayer(page, 'toggleStore');
  }
  await page.locator('mp-store.hydrated').first().waitFor();
}

const card = (page, id) => page.locator('mp-store .mp-store__card', { hasText: `Plugin ${id}` });

async function importPlugin(page, id, options = {}) {
  await openStore(page);
  await page.locator('mp-store button:has-text("Import .zip"):enabled').first().waitFor();
  await page
    .locator('mp-store input[type="file"]')
    .first()
    .setInputFiles({ name: `${id}.js`, mimeType: 'text/javascript', buffer: Buffer.from(pluginSource(id, options)) });
  await acceptPlugin(page);
}

const toast = (page, text) => page.locator('mplay3r-app .ds-toaster__message', { hasText: text }).first().waitFor({ state: 'attached' });

async function importAndWait(page, id, options) {
  await importPlugin(page, id, options);
  await toast(page, `Imported "Plugin ${id}"`);
  await waitForPlugin(page, id, 'active');
}

async function reload(page) {
  await page.reload();
  await waitForPlayer(page);
}

const registerFromPage = (page, id, { version = '9.0.0', enable } = {}) =>
  page.evaluate(
    ([name, v, on]) =>
      document.querySelector('mplay3r-app').registerPlugin(
        {
          manifest: { id: name, name: `Page ${name}`, version: v, description: 'Test', category: 'dsp', permissions: [] },
          activate: () => void (window.__log ??= []).push(`start page:${name}`),
          deactivate: () => void (window.__log ??= []).push(`stop page:${name}`),
        },
        on ?? undefined,
      ),
    [id, version, enable ?? null],
  );

/** Serves a page with these players, and returns its path. */
function servePlayers(name, players) {
  const head = '<link rel="stylesheet" href="/css/minimal.css"><script type="module" src="/build/mplay3r.esm.js"></script>';
  harness.server.setFile(`/${name}.html`, `<!doctype html>${head}<main>${players}</main>`);
  return `/${name}.html`;
}

const pause = ms => new Promise(done => setTimeout(done, ms));

//#region Restoration

test('an imported plugin is still there, active, after a reload', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'kept');
  const [saved] = await editBundles(page);
  assert.equal(saved.code, pluginSource('kept'));
  assert.equal(saved.sha256, createHash('sha256').update(saved.code).digest('hex'));
  assert.deepEqual([saved.id, saved.version, saved.origin], ['kept', '1.0.0', 'local']);

  await reload(page);
  await waitForPlugin(page, 'kept', 'active');
  assert.deepEqual(await log(page), ['load kept@1.0.0', 'start kept@1.0.0']);
  await openStore(page);
  await card(page, 'kept').locator('.ds-toggle input:checked, [aria-checked="true"]').first().waitFor({ state: 'attached' });
});

test('a disabled plugin comes back disabled, without running its code, and can be enabled', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'asleep');
  await callPlayer(page, 'disablePlugin', ['asleep']);

  await reload(page);
  await waitForPlugin(page, 'asleep', 'disabled');
  await pause(300);
  assert.deepEqual(await log(page), []);
  await openStore(page);
  await card(page, 'asleep').waitFor();

  assert.equal((await callPlayer(page, 'enablePlugin', ['asleep'])).status, 'active');
  await reload(page);
  await waitForPlugin(page, 'asleep', 'active');
});

test('a plugin comes back with a player removed and put back', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'returning');
  await page.evaluate(() => {
    window.__player = document.querySelector('mplay3r-app');
    window.__player.remove();
  });
  await page.waitForFunction(() => window.__log.includes('stop returning@1.0.0'));
  await page.evaluate(() => document.querySelector('main').append(window.__player));
  await waitForPlugin(page, 'returning', 'active');
  assert.deepEqual(
    await log(page),
    ['load', 'start', 'stop', 'load', 'start'].map(event => `${event} returning@1.0.0`),
  );
});

test('the player is displayed and usable while plugins start, and one of them never does', async t => {
  const { page } = await harness.open(t);
  await importPlugin(page, 'stuck', { activate: 'if (window.__stuck) await new Promise(() => {});' });
  await waitForPlugin(page, 'stuck', 'active');
  await importAndWait(page, 'broken', { activate: 'if (window.__stuck) throw new Error("no network");' });
  await importAndWait(page, 'busy', {
    activate:
      'window.__startedAt = performance.now(); const end = performance.now() + 700; while (window.__stuck && performance.now() < end);',
  });
  await page.addInitScript(() => (window.__stuck = true));

  await reload(page);
  await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a') }]]);
  await waitForState(page, state => state.tracks.length === 1);
  await waitForPlugin(page, 'busy', 'active');
  await waitForPlugin(page, 'broken', 'error');
  assert.equal((await plugins(page)).stuck.status, 'installed');
  await toast(page, 'no network');
  const [painted, started] = await page.evaluate(() => [
    performance.getEntriesByName('first-contentful-paint')[0].startTime,
    window.__startedAt,
  ]);
  assert.ok(painted <= started, `painted at ${painted} ms, plugin started at ${started} ms`);

  // A failure is not a choice of the user: the plugin is tried again at the next start.
  assert.equal((await savedRegistry(page)).broken.enabled, true);
  assert.match((await savedRegistry(page)).broken.error, /no network/);
  // A plugin that never finishes starting can still be removed.
  assert.equal(await callPlayer(page, 'uninstallPlugin', ['stuck']), true);
  await page.addInitScript(() => (window.__stuck = false));
  await reload(page);
  await waitForPlugin(page, 'broken', 'active');
  assert.deepEqual(Object.keys(await plugins(page)).sort(), ['broken', 'busy']);
  assert.equal((await savedRegistry(page)).broken.error, undefined);
});

test('a plugin that freezes the page at every start can still be removed', async t => {
  const { page: first } = await harness.open(t);
  await importAndWait(first, 'good');
  await importAndWait(first, 'frozen', { activate: `if (localStorage.getItem('armed')) for (;;);` });
  await first.evaluate(() => localStorage.setItem('armed', '1'));
  const context = first.context();
  const url = first.url();
  await first.close();
  const start = async () => {
    const page = await context.newPage();
    await page.goto(url);
    return page;
  };

  for (let i = 0; i < 2; i += 1) {
    const page = await start();
    const answer = await Promise.race([page.waitForTimeout(1500).then(() => page.evaluate(() => 'alive')), pause(3500)]);
    assert.equal(answer, undefined, 'the page was expected to freeze');
    await page.close();
  }

  const page = await start();
  await toast(page, 'The player froze');
  assert.equal((await waitForPlugin(page, 'good', 'disabled')).lastError, undefined);
  await openStore(page);
  await page.evaluate(async () => (await document.querySelector('mplay3r-app').getPluginHost()).uninstall('frozen'));

  // The choice of the user was kept: the others start again.
  await reload(page);
  await waitForPlugin(page, 'good', 'active');
  assert.deepEqual(Object.keys(await savedRegistry(page)), ['good']);
});

test('closing the page early several times does not pause the plugins', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'good');
  for (let i = 0; i < 4; i += 1) {
    await reload(page);
    await waitForPlugin(page, 'good', 'active');
  }
});

test('uninstalling a plugin removes its saved code', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'gone');
  await importAndWait(page, 'staying');
  assert.equal(await callPlayer(page, 'uninstallPlugin', ['gone']), true);
  assert.deepEqual(
    (await editBundles(page)).map(bundle => bundle.id),
    ['staying'],
  );
  await reload(page);
  await waitForPlugin(page, 'staying', 'active');
  assert.deepEqual(Object.keys(await plugins(page)), ['staying']);
});

test('with persist="false", nothing is saved nor restored', async t => {
  const volatile = servePlayers('volatile', '<mplay3r-app persist="false"></mplay3r-app>');
  const kept = servePlayers('kept', '<mplay3r-app></mplay3r-app>');
  const { page } = await harness.open(t, { path: volatile });
  await importAndWait(page, 'volatile');
  assert.deepEqual(await savedRegistry(page), {});
  assert.deepEqual(await editBundles(page), []);

  // A plugin saved by another player of the site is not started either.
  await page.goto(harness.server.url(kept));
  await waitForPlayer(page);
  assert.deepEqual(await plugins(page), {});
  await importAndWait(page, 'other');
  await page.goto(harness.server.url(volatile));
  await waitForPlayer(page);
  await pause(500);
  assert.deepEqual(await plugins(page), {});
  assert.deepEqual(await log(page), []);
});

test('a player without saved plugins does not load the code that restores them', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'one');
  const scripts = () => page.evaluate(() => performance.getEntriesByType('resource').map(({ name }) => name));
  const before = (await scripts()).filter(name => name.includes('/build/'));
  await callPlayer(page, 'uninstallPlugin', ['one']);
  await reload(page);
  await pause(500);
  const after = (await scripts()).filter(name => name.includes('/build/'));
  const texts = await Promise.all(
    before.filter(name => !after.includes(name)).map(name => page.evaluate(url => fetch(url).then(r => r.text()), name)),
  );
  assert.ok(
    texts.some(text => text.includes(DB_NAME)),
    'the storage code is a separate file, loaded on demand',
  );
});

//#endregion

//#region Integrity

test('a plugin whose saved code was modified is refused, the others start', async t => {
  const { page } = await harness.open(t);
  for (const id of ['altered', 'resigned', 'erased', 'intact']) {
    await importAndWait(page, id);
  }
  const forged = pluginSource('resigned', { version: '1.0.0' }) + 'window.__log.push("forged");';
  await editBundles(
    page,
    `for (const record of records) {
      if (record.id === 'altered') store.put({ ...record, bytes: new TextEncoder().encode('window.__log = ["forged"];' + new TextDecoder().decode(record.bytes)) });
      if (record.id === 'erased') store.delete([record.id, record.sha256]);
      if (record.id === 'resigned') {
        store.delete([record.id, record.sha256]);
        store.put({ ...record, bytes: new TextEncoder().encode(${JSON.stringify(forged)}), sha256: '${createHash('sha256').update(forged).digest('hex')}' });
      }
    }`,
  );

  await reload(page);
  await waitForPlugin(page, 'intact', 'active');
  assert.match((await waitForPlugin(page, 'altered', 'error')).lastError, /integrity/i);
  assert.ok((await waitForPlugin(page, 'resigned', 'error')).lastError);
  assert.ok((await waitForPlugin(page, 'erased', 'error')).lastError);
  assert.deepEqual(await log(page), ['load intact@1.0.0', 'start intact@1.0.0']);
  assert.equal((await callPlayer(page, 'enablePlugin', ['altered'])).status, 'error');
  assert.deepEqual(await log(page), ['load intact@1.0.0', 'start intact@1.0.0']);

  // Importing the file again repairs it.
  await importAndWait(page, 'altered');
  await reload(page);
  await waitForPlugin(page, 'altered', 'active');
});

test('entries of the previous format are read, and never shown as active', async t => {
  const { page } = await harness.open(t, {
    initScript: key => {
      if (location.protocol === 'http:' && !localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ lost: { enabled: true, version: '1.2.3' }, off: { enabled: false, version: '1.0.0' } }));
      }
    },
    initArg: REGISTRY_KEY,
  });
  assert.match((await waitForPlugin(page, 'lost', 'error')).lastError, /install it again/);
  assert.equal((await plugins(page)).lost.version, '1.2.3');
  assert.equal((await plugins(page)).off.status, 'disabled');
  // The page may provide it later: its own copy takes the place, with the state chosen by the user.
  assert.equal((await registerFromPage(page, 'lost')).status, 'active');
  assert.equal((await registerFromPage(page, 'off')).status, 'disabled');
  assert.deepEqual(await editBundles(page), []);
});

//#endregion

//#region Plugins of the page

test('a plugin of the page wins over the saved copy, whenever it is registered, and is never saved', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'twin', { activate: 'if (window.__slow) await new Promise(done => (window.__release = done));' });
  const saved = await editBundles(page);

  const onlyPageCopy = async () => {
    const found = await waitForPlugin(page, 'twin', 'active');
    assert.equal(found.version, '9.0.0');
    assert.deepEqual(await editBundles(page), saved);
  };

  // During the start of the page.
  await reload(page);
  await registerFromPage(page, 'twin');
  await onlyPageCopy();
  await pause(500);
  await onlyPageCopy();

  // While the saved copy is starting.
  await page.addInitScript(() => (window.__slow = true));
  await reload(page);
  await page.waitForFunction(() => window.__release);
  await registerFromPage(page, 'twin');
  await onlyPageCopy();
  await page.evaluate(() => window.__release());
  await page.waitForFunction(() => window.__log.includes('stop twin@1.0.0'));
  await onlyPageCopy();

  // Once the saved copy is active.
  await page.addInitScript(() => (window.__slow = false));
  await reload(page);
  await page.waitForFunction(() => window.__log?.includes('start twin@1.0.0'));
  await registerFromPage(page, 'twin');
  await onlyPageCopy();
  assert.deepEqual(await log(page), ['load twin@1.0.0', 'start twin@1.0.0', 'stop twin@1.0.0', 'start page:twin']);
});

test('a plugin of the page is not restored, but the choice of the user is kept', async t => {
  const { page } = await harness.open(t);
  await registerFromPage(page, 'embedded');
  await callPlayer(page, 'disablePlugin', ['embedded']);
  await reload(page);
  await pause(500);
  assert.deepEqual(await plugins(page), {});
  assert.deepEqual(await editBundles(page), []);
  assert.equal((await registerFromPage(page, 'embedded')).status, 'disabled');
});

//#endregion

//#region Storage failures

const failures = {
  'is missing': () => Object.defineProperty(window, 'indexedDB', { value: undefined }),
  'is blocked': () => {
    IDBFactory.prototype.open = () => {
      throw new DOMException('denied', 'SecurityError');
    };
  },
  'never answers': () => {
    IDBFactory.prototype.open = () => new EventTarget();
  },
  'is full': () => {
    IDBObjectStore.prototype.put = function () {
      this.transaction.abort();
      throw new DOMException('no space left', 'QuotaExceededError');
    };
  },
};

for (const [name, initScript] of Object.entries(failures)) {
  test(`when IndexedDB ${name}, a plugin still works for the session, with a warning`, async t => {
    const { page } = await harness.open(t, { initScript });
    await importPlugin(page, 'fleeting');
    await waitForPlugin(page, 'fleeting', 'active');
    await toast(page, 'will not be kept');
    assert.equal(await card(page, 'fleeting').count(), 1);
    await callPlayer(page, 'disablePlugin', ['fleeting']);
    assert.equal((await callPlayer(page, 'enablePlugin', ['fleeting'])).status, 'active');

    await reload(page);
    await pause(300);
    assert.deepEqual(await plugins(page), {});
  });
}

test('when IndexedDB was opened by a newer version of the player, saved plugins are in error and stay saved', async t => {
  const { page } = await harness.open(t);
  await importAndWait(page, 'waiting');
  await page.evaluate(
    name =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 99);
        request.onsuccess = () => resolve(request.result.close());
        request.onerror = request.onblocked = () => reject(new Error('cannot upgrade'));
      }),
    DB_NAME,
  );
  await reload(page);
  assert.ok((await waitForPlugin(page, 'waiting', 'error')).lastError);
  assert.equal((await savedRegistry(page)).waiting.enabled, true);
  assert.equal((await editBundles(page)).length, 1);
});

//#endregion

//#region Several players and tabs

test('two tabs and two players do not erase the plugins of each other', async t => {
  const { page, context } = await harness.open(t);
  await importAndWait(page, 'shared');
  const other = await context.newPage();
  await other.goto(harness.server.url(servePlayers('two', '<mplay3r-app id="a"></mplay3r-app><mplay3r-app id="b"></mplay3r-app>')));
  await waitForPlayer(other);
  const [first, second] = ['#a', '#b'];
  await waitForPlugin(other, 'shared', 'active', first);
  await waitForPlugin(other, 'shared', 'active', second);

  // The first tab started before these changes and must not undo them.
  await importAndWait(page, 'from-one');
  await Promise.all([
    callPlayer(other, 'disablePlugin', ['shared'], first),
    registerFromPage(other, 'from-page'),
    importAndWait(page, 'from-two'),
  ]);
  const registry = await savedRegistry(page);
  assert.deepEqual(Object.keys(registry).sort(), ['from-one', 'from-page', 'from-two', 'shared']);
  assert.equal(registry.shared.enabled, false);

  // Removed in one tab: the other goes on until its next start, without bringing it back.
  await callPlayer(page, 'uninstallPlugin', ['shared']);
  await callPlayer(other, 'enablePlugin', ['shared'], first);
  assert.equal((await savedRegistry(page)).shared, undefined);
  await reload(page);
  await waitForPlugin(page, 'from-two', 'active');
  assert.deepEqual(Object.keys(await plugins(page)).sort(), ['from-one', 'from-two']);
});

//#endregion

//#region Updates from a registry

/** A registry with one plugin, whose served version is `served.current`. */
function registryOf(id, versions) {
  const served = { current: Object.keys(versions)[0] };
  const github = url => {
    if (url.pathname.endsWith('/registry.json')) {
      const version = served.current;
      const manifest = { id, name: `Plugin ${id}`, version, description: 'Test plugin', category: 'dsp', permissions: [] };
      const sha256 = createHash('sha256').update(versions[version]).digest('hex');
      return { json: { schemaVersion: 1, name: 'Test', plugins: [{ ...manifest, entry: `./${version}.js`, sha256 }] } };
    }
    const code = versions[/([\d.]+)\.js$/.exec(url.pathname)?.[1]];
    return code && { body: served.tamper ? `${code}//` : code, contentType: 'text/javascript' };
  };
  return { served, github };
}

test('an update keeps a plugin disabled, and a failed one brings the old version back', async t => {
  const { served, github } = registryOf('updated', {
    '1.0.0': pluginSource('updated'),
    '1.1.0': pluginSource('updated', { version: '1.1.0' }),
    '1.2.0': pluginSource('updated', { version: '1.2.0', activate: 'throw new Error("bad release");' }),
  });
  const { page } = await harness.open(t, { github });
  await openStore(page);
  await card(page, 'updated').getByRole('button', { name: 'Install', exact: true }).click();
  await acceptPlugin(page);
  await toast(page, 'SHA-256 verified');
  await callPlayer(page, 'disablePlugin', ['updated']);

  // After a reload, so that the installed version comes from what was saved.
  served.current = '1.1.0';
  await reload(page);
  await openStore(page);
  await page.getByRole('button', { name: 'Update v1.1.0' }).click();
  await toast(page, 'Updated "Plugin updated" to v1.1.0');
  assert.equal((await waitForPlugin(page, 'updated', 'disabled')).version, '1.1.0');
  assert.deepEqual(
    (await editBundles(page)).map(({ version, origin }) => [version, origin]),
    [['1.1.0', 'registry']],
  );

  await callPlayer(page, 'enablePlugin', ['updated']);
  served.current = '1.2.0';
  served.tamper = true;
  await reload(page);
  await waitForPlugin(page, 'updated', 'active');
  await openStore(page);
  await page.getByRole('button', { name: 'Update v1.2.0' }).click();
  await toast(page, 'integrity mismatch');
  served.tamper = false;
  assert.equal((await waitForPlugin(page, 'updated', 'active')).version, '1.1.0');

  await page.getByRole('button', { name: 'Update v1.2.0' }).click();
  await toast(page, 'bad release');
  assert.equal((await waitForPlugin(page, 'updated', 'active')).version, '1.1.0');
  await reload(page);
  assert.equal((await waitForPlugin(page, 'updated', 'active')).version, '1.1.0');
});

//#endregion

test('the store panel stays up to date after the player was moved in the page', async t => {
  const { page } = await harness.open(t);
  await openStore(page);
  await page.evaluate(() => {
    const target = document.body.appendChild(document.createElement('section'));
    target.append(document.querySelector('mplay3r-app'));
  });
  await registerFromPage(page, 'late');
  await page.locator('mp-store .mp-store__card', { hasText: 'Page late' }).waitFor({ timeout: 3000 });
  // One subscription only: a second move must not leave the first one behind.
  await page.evaluate(() => document.querySelector('main').append(document.querySelector('mplay3r-app')));
  await callPlayer(page, 'uninstallPlugin', ['late']);
  await page.locator('mp-store .mp-store__card', { hasText: 'Page late' }).waitFor({ state: 'detached', timeout: 3000 });
});
