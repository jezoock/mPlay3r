// Offline behaviour of the built app: one visit is enough, and an update never mixes two versions.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeServiceWorker } from '../../scripts/build-sw.mjs';
import {
  acceptPlugin,
  callPlayer,
  setupHarness,
  startServer,
  waitFor,
  waitForPlayer,
  waitForServiceWorker,
  waitForState,
} from './helpers.mjs';

const harness = setupHarness();
const WWW_DIR = fileURLToPath(new URL('../../www', import.meta.url));
const REGISTRY_URL = 'https://raw.githubusercontent.com/**';

// The worker published before this one, kept to test that its users are moved over.
const LEGACY_SW = `
const CACHE_NAME = 'mplay3r-shell-v1';
const SHELL_ASSETS = ['./', './css/minimal.css', './css/app.css', './manifest.webmanifest', './icons/icon.svg'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const store = response => {
    if (response.ok) {
      const copy = response.clone();
      void caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
    }
    return response;
  };
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(store).catch(() => caches.match(request).then(c => c || caches.match('./'))));
    return;
  }
  event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(store).catch(() => cached)));
});
`;

/** Server of its own (going offline must not affect other tests) on a site published under `/mPlay3r/`. */
async function publishSite(t) {
  const root = await mkdtemp(join(tmpdir(), 'mplay3r-site-'));
  const app = join(root, 'mPlay3r');
  await cp(WWW_DIR, app, { recursive: true });
  // A page of the same origin that the service worker does not control.
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Root</title>');
  await writeFile(join(root, 'neighbour.html'), '<!doctype html><title>Neighbour</title>');
  const server = await startServer({ root });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, app, server };
}

/**
 * Turns the published files into another release: every hashed chunk gets a new name (the old files disappear)
 * and the page gets a new title.
 */
async function deployNewRelease(app, { legacy = false, prefix = 'q-', title = 'mPlay3r next' } = {}) {
  const build = join(app, 'build');
  const chunks = (await readdir(build)).filter(name => /^[a-z]-.*\.js$/.test(name));
  const renamed = new Map(chunks.map(name => [name.replace(/(\.entry)?\.js$/, ''), `${prefix}${name.slice(2)}`]));
  const rewrite = code => {
    let next = code;
    for (const [id, name] of renamed) {
      next = next.replaceAll(id, name.replace(/(\.entry)?\.js$/, ''));
    }
    return next;
  };
  for (const name of await readdir(build)) {
    const file = join(build, name);
    await writeFile(file, rewrite(await readFile(file, 'utf8')));
    if (renamed.has(name.replace(/(\.entry)?\.js$/, ''))) {
      await rename(file, join(build, renamed.get(name.replace(/(\.entry)?\.js$/, ''))));
    }
  }
  const html = await readFile(join(app, 'index.html'), 'utf8');
  await writeFile(join(app, 'index.html'), html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`));
  if (legacy) {
    await writeFile(join(app, 'sw.js'), LEGACY_SW);
  } else {
    await writeServiceWorker(app);
  }
}

/** Opens the store while the registry cannot be reached, and waits for its error message. */
async function openStoreWithoutNetwork(page) {
  await page.context().route(REGISTRY_URL, route => route.abort('internetdisconnected'));
  await callPlayer(page, 'toggleStore');
  await page.getByText('Unable to reach registry').waitFor();
}

const cacheNames = page => page.evaluate(() => caches.keys());

const cachedUrls = page =>
  page.evaluate(async () => {
    const urls = [];
    for (const name of await caches.keys()) {
      urls.push(...(await (await caches.open(name)).keys()).map(request => request.url));
    }
    return urls;
  });

/** Asks the browser to look for a new worker and waits until it is installed. */
async function installUpdate(page) {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration.update();
  });
  // Not page.waitForFunction(): it would not wait for an async predicate.
  await waitFor(() => page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting)), {
    message: 'the new worker is not waiting',
  });
}

/** Closes the only tab, lets the waiting worker take over, and opens the app again. */
async function reopenAfterActivation(t, context, page, server) {
  await page.close();
  const neighbour = await context.newPage();
  await neighbour.goto(server.url('/neighbour.html'));
  const activated = () =>
    neighbour.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration('/mPlay3r/');
      return !registration.waiting && !registration.installing && registration.active?.state === 'activated';
    });
  await waitFor(activated, { message: 'the new worker did not take over' });
  await neighbour.close();
  const next = await context.newPage();
  const failed = [];
  next.on('response', response => response.status() >= 400 && failed.push(`${response.status()} ${response.url()}`));
  next.on('requestfailed', request => request.url().startsWith(server.origin) && failed.push(request.url()));
  t.after(() => assert.deepEqual(failed, []));
  await next.goto(server.url('/mPlay3r/'));
  await waitForPlayer(next);
  return next;
}

test('after a single visit the player and the store work without a network', async t => {
  const server = await startServer();
  t.after(() => server.close());
  const { page } = await harness.open(t, { server, serviceWorker: true });
  await waitForServiceWorker(page);

  server.setOffline(true);
  await page.reload();
  await waitForPlayer(page);

  await page.locator('mplay3r-app .mp-transport__title').waitFor();
  await openStoreWithoutNetwork(page);
});

test('without a network, a plugin can be installed from a file and starts again after a reload', async t => {
  const server = await startServer();
  t.after(() => server.close());
  const { page } = await harness.open(t, { server, serviceWorker: true });
  await waitForServiceWorker(page);

  server.setOffline(true);
  await page.reload();
  await waitForPlayer(page);
  await openStoreWithoutNetwork(page);
  const manifest = { id: 'offline', name: 'Offline', version: '1.0.0', description: 'Test', category: 'dsp', permissions: [] };
  await page.locator('mp-store input[type="file"]').setInputFiles({
    name: 'offline.js',
    mimeType: 'text/javascript',
    buffer: Buffer.from(`export default { manifest: ${JSON.stringify(manifest)}, activate() { window.__started = true; } };`),
  });
  await acceptPlugin(page);
  const started = () => page.evaluate(() => window.__started === true);
  await waitFor(started, { message: 'the plugin did not start' });
  const saved = () => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('mplay3r.plugins.v1.registry') ?? '{}').offline?.sha256));
  await waitFor(saved, { message: 'the plugin was not saved' });

  await page.reload();
  await waitForPlayer(page);
  await waitFor(started, { message: 'the plugin did not start again' });
});

test('published in a subfolder, it works offline and leaves the other caches of the origin alone', async t => {
  const { server } = await publishSite(t);
  const { page } = await harness.open(t, {
    server,
    serviceWorker: true,
    path: '/mPlay3r/',
    initScript: () => window.caches && void caches.open('another-site-v1'),
  });
  await waitForServiceWorker(page);

  server.setOffline(true);
  for (const path of ['/mPlay3r/', '/mPlay3r/index.html', '/mPlay3r/?from=shortcut', '/mPlay3r/embed-demo.html']) {
    await page.goto(server.url(path));
    await waitForPlayer(page);
  }
  await page.goto(server.url('/mPlay3r/'));
  await waitForPlayer(page);
  await openStoreWithoutNetwork(page);

  assert.equal((await cacheNames(page)).length, 2);
  assert.ok((await cacheNames(page)).includes('another-site-v1'));
});

test('an update waits for the tabs to close, never mixes versions and leaves a single cache', async t => {
  const { app, server } = await publishSite(t);
  const { page, context } = await harness.open(t, { server, serviceWorker: true, path: '/mPlay3r/' });
  await waitForServiceWorker(page);
  const [oldCache] = await cacheNames(page);

  await deployNewRelease(app);
  await installUpdate(page);

  // The open tab stays on its version, lazy chunks that no longer exist on the server included.
  await page.reload();
  await waitForPlayer(page);
  assert.equal(await page.title(), 'mPlay3r');
  await openStoreWithoutNetwork(page);
  assert.equal((await cacheNames(page)).length, 2);
  await context.unroute(REGISTRY_URL);

  const next = await reopenAfterActivation(t, context, page, server);

  assert.equal(await next.title(), 'mPlay3r next');
  const names = await cacheNames(next);
  assert.equal(names.length, 1);
  assert.notEqual(names[0], oldCache);
  server.setOffline(true);
  await next.reload();
  await waitForPlayer(next);
  assert.equal(await next.title(), 'mPlay3r next');
  await openStoreWithoutNetwork(next);
});

test('users of the previous mplay3r-shell-v1 worker are moved to the new version', async t => {
  const { app, server } = await publishSite(t);
  await deployNewRelease(app, { legacy: true, prefix: 'o-', title: 'mPlay3r old' });
  const { page, context } = await harness.open(t, {
    server,
    serviceWorker: true,
    path: '/mPlay3r/',
    initScript: () => window.caches && void caches.open('another-site-v1'),
  });
  await waitForServiceWorker(page);
  await page.reload();
  await waitForPlayer(page);
  await waitFor(async () => (await cachedUrls(page)).some(url => url.includes('/build/o-')), { message: 'old worker did not cache' });
  assert.ok((await cacheNames(page)).includes('mplay3r-shell-v1'));

  await cp(WWW_DIR, app, { recursive: true, force: true });
  await rm(join(app, 'build'), { recursive: true });
  await cp(join(WWW_DIR, 'build'), join(app, 'build'), { recursive: true });
  await deployNewRelease(app, { prefix: 'n-', title: 'mPlay3r new' });
  await installUpdate(page);
  const next = await reopenAfterActivation(t, context, page, server);

  assert.equal(await next.title(), 'mPlay3r new');
  const names = await cacheNames(next);
  assert.equal(names.length, 2, names.join(', '));
  assert.ok(!names.includes('mplay3r-shell-v1'));
  assert.ok(names.includes('another-site-v1'));
  assert.ok(!(await cachedUrls(next)).some(url => url.includes('/build/o-')));
});

test('an update whose files do not match its worker is not installed', async t => {
  const { app, server } = await publishSite(t);
  const { page } = await harness.open(t, { server, serviceWorker: true, path: '/mPlay3r/' });
  await waitForServiceWorker(page);

  await deployNewRelease(app);
  // What a CDN that has not caught up would do: new worker, stale stylesheet.
  await writeFile(join(app, 'css', 'app.css'), '/* another release */');
  const state = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const found = new Promise(done => registration.addEventListener('updatefound', () => done(registration.installing)));
    await registration.update();
    const worker = await found;
    await new Promise(done => {
      const check = () => ['installed', 'redundant'].includes(worker.state) && done();
      worker.addEventListener('statechange', check);
      check();
    });
    return worker.state;
  });

  assert.equal(state, 'redundant');
});

test('audio files and Range requests go to the network and are never cached', async t => {
  const server = await startServer();
  t.after(() => server.close());
  const { page } = await harness.open(t, { server, serviceWorker: true });
  await waitForServiceWorker(page);

  await callPlayer(page, 'addTracks', [[{ src: server.wavUrl('a') }]]);
  await callPlayer(page, 'play');
  await waitForState(page, state => state.currentTime > 0.3);
  const part = await page.evaluate(async () => {
    const response = await fetch('./css/app.css', { headers: { range: 'bytes=0-9' } });
    return { status: response.status, length: (await response.arrayBuffer()).byteLength };
  });

  assert.deepEqual(part, { status: 206, length: 10 });
  assert.ok(server.requests.some(r => r.path === '/wav/a.wav'));
  assert.deepEqual(
    (await cachedUrls(page)).filter(url => url.includes('.wav')),
    [],
  );
});

test('offline, what is not cached gets a real error response', async t => {
  const server = await startServer();
  t.after(() => server.close());
  const { page } = await harness.open(t, { server, serviceWorker: true });
  await waitForServiceWorker(page);
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      await (await caches.open(name)).delete(new URL('./css/app.css', location.href));
    }
  });

  server.setOffline(true);
  const stylesheet = await page.evaluate(async () => (await fetch('./css/app.css')).status);
  const navigation = await page.goto(server.url('/unknown-page.html'));

  assert.equal(stylesheet, 503);
  assert.equal(navigation.status(), 503);
  assert.match(await navigation.text(), /offline/);
});
