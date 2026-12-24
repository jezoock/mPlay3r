/**
 * The Plugin Store panel: immediate display, partial results, reuse between openings, errors and limits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptPlugin, callPlayer, setupHarness, waitFor } from './helpers.mjs';

const harness = setupHarness();

const urlOf = name => `https://raw.githubusercontent.com/t/${name}/main/registry.json`;
const pluginOf = (id, name) => ({
  id,
  name,
  version: '1.0.0',
  description: 'Test plugin',
  category: 'dsp',
  permissions: [],
  entry: 'index.js',
  sha256: '0'.repeat(64),
});
const listing = (...plugins) => ({ json: { schemaVersion: 1, name: 'Test', plugins } });
const silent = () => new Promise(() => {});

/**
 * Opens a player whose registries are the keys of `registries`, in this order. Each value is a reply, or a function
 * returning one. `asked` lists the names of the registries requested.
 */
async function openWith(t, registries) {
  const asked = [];
  const github = url => {
    const name = url.pathname.split('/')[2];
    asked.push(name);
    const answer = registries[name];
    return typeof answer === 'function' ? answer() : answer;
  };
  const opened = await harness.open(t, { github });
  await opened.page.evaluate(urls => (document.querySelector('mplay3r-app').storeRegistries = urls), Object.keys(registries).map(urlOf));
  return { ...opened, asked };
}

const toggle = page => callPlayer(page, 'toggleStore');

/** Closes then opens the panel. Without the wait, the player would keep the same element. */
async function reopen(page) {
  await toggle(page);
  await page.locator('mp-store').waitFor({ state: 'detached' });
  await toggle(page);
}
const card = (page, name) => page.locator('mp-store .mp-store__card', { hasText: name });
const notice = page => page.locator('mp-store .mp-store__notice');
const loading = page => page.locator('mp-store', { hasText: 'Loading verified catalog' });

test('the panel and its loading text appear at once with a slow registry', async t => {
  const { page } = await openWith(t, { slow: { ...listing(pluginOf('aa', 'Slow plugin')), delayMs: 2500 } });
  const elapsed = await page.evaluate(async () => {
    const start = performance.now();
    void document.querySelector('mplay3r-app').toggleStore();
    for (;;) {
      const panel = document.querySelector('mp-store');
      if (panel?.getBoundingClientRect().height > 0 && panel.textContent.includes('Loading verified catalog')) {
        return performance.now() - start;
      }
      // Never shown: the assertion below fails instead of waiting for the test timeout.
      if (performance.now() - start > 5000) {
        return 5000;
      }
      await new Promise(requestAnimationFrame);
    }
  });
  // Far below the 2.5 s of the registry, with room for a slow machine.
  assert.ok(elapsed < 1500, `shown after ${Math.round(elapsed)} ms`);
  await card(page, 'Slow plugin').waitFor();
});

test('a registry which never answers does not hide the other one', async t => {
  const { page } = await openWith(t, { mute: silent, good: listing(pluginOf('aa', 'Good plugin')) });
  await toggle(page);
  await card(page, 'Good plugin').waitFor({ timeout: 2000 });
});

test('a failed registry is reported while the others are listed', async t => {
  const { page } = await openWith(t, { broken: { status: 500 }, good: listing(pluginOf('aa', 'Good plugin')) });
  await toggle(page);
  await card(page, 'Good plugin').waitFor();
  await notice(page)
    .filter({ hasText: 'HTTP 500' })
    .filter({ hasText: urlOf('broken') })
    .waitFor({ timeout: 2000 });
});

test('the first registry wins even when it answers last', async t => {
  let release;
  const held = new Promise(done => (release = done));
  const { page } = await openWith(t, {
    first: () => held,
    second: listing(pluginOf('aa', 'From second'), pluginOf('bb', 'Another')),
  });
  await toggle(page);
  await card(page, 'From second').waitFor({ timeout: 2000 });
  release(listing(pluginOf('aa', 'From first')));
  await card(page, 'From first').waitFor();
  assert.equal(await card(page, 'From second').count(), 0);
  assert.equal(await page.locator('mp-store .mp-store__card').count(), 2);
});

test('the first registry wins when it answers first', async t => {
  const { page, asked } = await openWith(t, {
    first: listing(pluginOf('aa', 'From first')),
    second: { ...listing(pluginOf('aa', 'From second'), pluginOf('bb', 'Another')), delayMs: 300 },
  });
  await toggle(page);
  await card(page, 'Another').waitFor();
  assert.equal(await card(page, 'From first').count(), 1);
  assert.equal(await card(page, 'From second').count(), 0);
  assert.deepEqual(asked, ['first', 'second']);
});

test('reopening asks nothing again, refresh keeps the list, adding and removing reload', async t => {
  let release = () => {};
  let hold = false;
  const { page, asked } = await openWith(t, {
    one: () => (hold ? new Promise(done => (release = done)) : listing(pluginOf('aa', 'Kept plugin'))),
  });
  await toggle(page);
  await card(page, 'Kept plugin').waitFor();
  await reopen(page);
  await card(page, 'Kept plugin').waitFor();
  assert.deepEqual(asked, ['one']);

  hold = true;
  await page.locator('mp-store button:has-text("Refresh")').click();
  await waitFor(() => asked.length === 2);
  assert.equal(await card(page, 'Kept plugin').count(), 1);
  release({ status: 503 });
  // The registry answered before: its plugins stay listed, with the reason.
  await notice(page).filter({ hasText: 'HTTP 503' }).waitFor();
  assert.equal(await card(page, 'Kept plugin').count(), 1);

  hold = false;
  await page.locator('mp-store button:has-text("Registries")').click();
  await page.locator('mp-store input[type="url"]').fill(urlOf('two'));
  await page.locator('mp-store button:has-text("Add")').click();
  await waitFor(() => asked.includes('two'), { message: 'The added registry was not asked' });
  await notice(page).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: `Remove registry ${urlOf('one')}` }).click();
  await card(page, 'Kept plugin').waitFor({ state: 'detached' });
});

test('reopening asks again when every registry had failed', async t => {
  let fail = true;
  const { page, asked } = await openWith(t, { one: () => (fail ? { status: 500 } : listing(pluginOf('aa', 'Back'))) });
  await toggle(page);
  await page.locator('mp-store', { hasText: 'Unable to reach registry' }).waitFor();
  fail = false;
  await reopen(page);
  await card(page, 'Back').waitFor();
  assert.equal(asked.length, 2);
});

test('closing during a load then reopening shows the catalog, with one request', async t => {
  let release;
  const held = new Promise(done => (release = done));
  const { page, asked } = await openWith(t, { one: () => held });
  await toggle(page);
  await loading(page).waitFor({ timeout: 2000 });
  await reopen(page);
  await loading(page).waitFor({ timeout: 2000 });
  release(listing(pluginOf('aa', 'Late plugin')));
  await card(page, 'Late plugin').waitFor();
  assert.equal(await loading(page).count(), 0);
  assert.deepEqual(asked, ['one']);
});

test('an answer arriving after the panel was closed is used at the next opening', async t => {
  let release;
  const held = new Promise(done => (release = done));
  const { page, asked } = await openWith(t, { one: () => held });
  await toggle(page);
  await loading(page).waitFor({ timeout: 2000 });
  await toggle(page);
  await page.locator('mp-store').waitFor({ state: 'detached' });
  const answered = page.waitForResponse(urlOf('one'));
  release(listing(pluginOf('aa', 'Late plugin')));
  await answered;
  await toggle(page);
  await card(page, 'Late plugin').waitFor();
  assert.deepEqual(asked, ['one']);
});

const brokenSource = `export default {
  manifest: ${JSON.stringify(pluginOf('broken', 'Broken plugin'))},
  activate() { throw new Error('<b>boom</b> ' + 'x'.repeat(2000) + ' end of reason'); },
};
`;

test('the reason of a failure is shown when importing and in both kinds of cards', async t => {
  const { page } = await openWith(t, { one: listing(pluginOf('listed', 'Listed plugin')) });
  await toggle(page);
  await card(page, 'Listed plugin').waitFor();
  await page
    .locator('mp-store input[type="file"]')
    .setInputFiles({ name: 'broken.js', mimeType: 'text/javascript', buffer: Buffer.from(brokenSource) });
  await acceptPlugin(page);

  const toast = page.locator('mplay3r-app .ds-toaster__message', { hasText: 'Imported "Broken plugin"' }).first();
  await toast.waitFor({ state: 'attached', timeout: 3000 });
  const message = await toast.textContent();
  assert.match(message, /activation error: <b>boom<\/b>/);
  assert.ok(message.length < 300, `a message of ${message.length} characters`);

  const reason = card(page, 'Broken plugin').locator('.mp-store__card-error');
  await reason.waitFor({ timeout: 3000 });
  assert.match(await reason.textContent(), /<b>boom<\/b>.*end of reason/);
  assert.equal(await reason.locator('b').count(), 0);
  assert.ok((await reason.boundingBox()).height < 100);

  await page.evaluate(
    manifest =>
      document.querySelector('mplay3r-app').registerPlugin(
        {
          manifest,
          activate: () => {
            throw new Error('listed failure');
          },
        },
        true,
      ),
    pluginOf('listed', 'Listed plugin'),
  );
  await card(page, 'Listed plugin').locator('.mp-store__card-error', { hasText: 'listed failure' }).waitFor({ timeout: 3000 });
});

test('a file which is too large is refused without being read', async t => {
  const { page } = await openWith(t, { one: listing() });
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      window.__reads = (window.__reads ?? 0) + 1;
      return read.call(this);
    };
  });
  await toggle(page);
  await page
    .locator('mp-store input[type="file"]')
    .setInputFiles({ name: 'huge.zip', mimeType: 'application/zip', buffer: Buffer.alloc(21 * 1024 * 1024) });
  await page.locator('mplay3r-app .ds-toaster__message', { hasText: 'too large' }).first().waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__reads ?? 0), 0);
});

test('two players each keep their own catalog', async t => {
  harness.server.setFile(
    '/two.html',
    '<!doctype html><link rel="stylesheet" href="/css/minimal.css"><script type="module" src="/build/mplay3r.esm.js"></script>' +
      '<mplay3r-app id="left" persist="false"></mplay3r-app><mplay3r-app id="right" persist="false"></mplay3r-app>',
  );
  const asked = [];
  const github = url => {
    const name = url.pathname.split('/')[2];
    asked.push(name);
    return listing(pluginOf(name, `Plugin of ${name}`));
  };
  const { page } = await harness.open(t, { path: '/two.html', github });
  for (const [id, name] of [
    ['left', 'alpha'],
    ['right', 'beta'],
  ]) {
    await page.evaluate(([selector, url]) => (document.querySelector(selector).storeRegistries = [url]), [`#${id}`, urlOf(name)]);
    await callPlayer(page, 'toggleStore', [], `#${id}`);
    await page.locator(`#${id} mp-store .mp-store__card`, { hasText: `Plugin of ${name}` }).waitFor();
  }
  for (const id of ['left', 'right']) {
    await callPlayer(page, 'toggleStore', [], `#${id}`);
    await page.locator(`#${id} mp-store`).waitFor({ state: 'detached' });
    await callPlayer(page, 'toggleStore', [], `#${id}`);
  }
  await page.locator('#left mp-store .mp-store__card', { hasText: 'Plugin of alpha' }).waitFor();
  await page.locator('#right mp-store .mp-store__card', { hasText: 'Plugin of beta' }).waitFor();
  assert.equal(await page.locator('#left mp-store .mp-store__card', { hasText: 'Plugin of beta' }).count(), 0);
  assert.deepEqual(asked, ['alpha', 'beta']);
});
