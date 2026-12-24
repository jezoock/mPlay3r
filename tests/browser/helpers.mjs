/**
 * Shared bench for the browser tests (`npm run test:browser`, after `npm run build`).
 *
 *   const harness = setupHarness(); // once per test file: its own server (free port) and Chromium
 *
 *   test('plays', async t => {
 *     const { page } = await harness.open(t); // fresh browser context, checked and closed when `t` ends
 *     await callPlayer(page, 'addTracks', [[{ src: harness.server.wavUrl('a') }]]);
 *     await callPlayer(page, 'play');
 *     await waitForState(page, state => state.currentTime > 0.5);
 *   });
 *
 * A test fails if the page raises an uncaught error or tries to reach the Internet.
 * Set MPLAY3R_CHROMIUM_PATH to use a Chromium already installed on the machine.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const WWW_DIR = fileURLToPath(new URL('../../www', import.meta.url));
const GITHUB_HOST = 'raw.githubusercontent.com';
const DEFAULT_TIMEOUT = 10_000;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.m3u': 'audio/x-mpegurl',
  '.m3u8': 'audio/x-mpegurl',
  '.zip': 'application/zip',
};

const sleep = ms => new Promise(done => setTimeout(done, ms));

/**
 * Builds a 16-bit mono PCM WAV file holding a sine wave.
 * Usage: `createWav({ seconds: 2, frequency: 880 })`, e.g. for `locator.setInputFiles({ name, mimeType, buffer })`.
 */
export function createWav({ seconds = 30, frequency = 440, sampleRate = 8000 } = {}) {
  const samples = Math.round(seconds * sampleRate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 8000), 44 + i * 2);
  }
  return buffer;
}

/** Returns `{ start, end }` for a single `bytes=` range, `null` if it cannot be satisfied. */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) {
    return null;
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

/**
 * Starts an HTTP server on a free 127.0.0.1 port that serves `www/`, generated WAV files and in-memory files.
 *
 *   server.url('/embed-demo.html')                      absolute URL
 *   server.wavUrl('a')                                  30 s, 440 Hz, served at /wav/a.wav
 *   server.wavUrl('b', { seconds: 2, frequency: 880, delayMs: 500 })
 *   server.setDelay('/wav/a.wav', 1000)                 delays later responses for that path (0 removes it)
 *   server.setFile('/list.m3u', text)                   serves a string or Buffer (optional content type)
 *   server.setOffline(true)                             drops every connection, service worker fetches included
 *   server.requests                                     [{ method, path, range }]
 *   await server.close()
 */
export async function startServer({ root = WWW_DIR } = {}) {
  if (!existsSync(join(root, 'index.html'))) {
    throw new Error(`${join(root, 'index.html')} is missing: run "npm run build" first.`);
  }
  const rootDir = resolve(root);
  const files = new Map();
  const delays = new Map();
  const wavCache = new Map();
  const requests = [];
  let offline = false;

  async function lookup(url) {
    const path = decodeURIComponent(url.pathname);
    if (files.has(path)) {
      return files.get(path);
    }
    if (/^\/wav\/[^/]+\.wav$/.test(path)) {
      const options = {
        seconds: Number(url.searchParams.get('seconds') ?? 30),
        frequency: Number(url.searchParams.get('frequency') ?? 440),
      };
      const key = `${options.seconds}:${options.frequency}`;
      if (!wavCache.has(key)) {
        wavCache.set(key, createWav(options));
      }
      return { body: wavCache.get(key), contentType: CONTENT_TYPES['.wav'] };
    }
    const file = resolve(rootDir, `.${path.endsWith('/') ? `${path}index.html` : path}`);
    if (!file.startsWith(rootDir + sep)) {
      return null;
    }
    try {
      return { body: await readFile(file), contentType: CONTENT_TYPES[extname(file)] ?? 'application/octet-stream' };
    } catch {
      return null;
    }
  }

  const server = createServer(async (req, res) => {
    if (offline) {
      req.socket.destroy();
      return;
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push({ method: req.method, path: url.pathname, range: req.headers.range });
      const delay = Number(url.searchParams.get('delayMs') ?? 0) || (delays.get(url.pathname) ?? 0);
      if (delay > 0) {
        await sleep(delay);
      }
      const found = await lookup(url);
      if (res.destroyed) {
        return;
      }
      if (!found) {
        res.writeHead(404).end('Not found');
        return;
      }
      const { body, contentType } = found;
      const headers = { 'content-type': contentType, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
      let status = 200;
      let chunk = body;
      if (req.headers.range) {
        const range = parseRange(req.headers.range, body.length);
        if (!range) {
          res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
          return;
        }
        status = 206;
        chunk = body.subarray(range.start, range.end + 1);
        headers['content-range'] = `bytes ${range.start}-${range.end}/${body.length}`;
      }
      headers['content-length'] = chunk.length;
      res.writeHead(status, headers).end(req.method === 'HEAD' ? undefined : chunk);
    } catch (error) {
      console.error('[test server]', error);
      res.destroy();
    }
  });

  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    requests,
    url: (path = '/') => new URL(path, origin).href,
    wavUrl(name, options = {}) {
      const url = new URL(`/wav/${encodeURIComponent(name)}.wav`, origin);
      for (const [key, value] of Object.entries(options)) {
        url.searchParams.set(key, String(value));
      }
      return url.href;
    },
    setDelay(path, ms) {
      delays.set(path, ms);
    },
    setFile(path, body, contentType = CONTENT_TYPES[extname(path)] ?? 'application/octet-stream') {
      files.set(path, { body: Buffer.from(body), contentType });
    },
    setOffline(value) {
      offline = value;
      if (offline) {
        server.closeAllConnections();
      }
    },
    close() {
      server.closeAllConnections();
      return new Promise(done => server.close(done));
    },
  };
}

/**
 * Launches Chromium with autoplay allowed and no route to the Internet.
 * Usage: `const browser = await launchBrowser(); ... await browser.close();`
 */
export function launchBrowser() {
  return chromium.launch({
    executablePath: process.env.MPLAY3R_CHROMIUM_PATH || undefined,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      // Safety net under request routing: nothing but the local server can be resolved, proxies included.
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
}

const DEFAULT_TAURI_RESPONSES = {
  get_app_info: { isDesktop: true, isPortable: false },
  load_persisted_state: null,
  save_persisted_state: true,
  resolve_audio_paths: [],
};

async function simulateTauri(context, invoke) {
  const calls = [];
  await context.exposeBinding('__mpTestInvoke', async (_source, cmd, args) => {
    calls.push({ cmd, args });
    try {
      let value = await invoke(cmd, args);
      if (value === undefined) {
        value = DEFAULT_TAURI_RESPONSES[cmd] ?? null;
      }
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  await context.addInitScript(() => {
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        const reply = await window.__mpTestInvoke(cmd, args);
        if (!reply.ok) {
          // Like the real IPC, a failing command rejects with a plain string.
          throw reply.error;
        }
        return reply.value;
      },
    };
  });
  return {
    calls,
    callsTo: cmd => calls.filter(call => call.cmd === cmd),
    waitForCall: (cmd, options) =>
      waitFor(() => calls.find(call => call.cmd === cmd), { message: `Tauri command "${cmd}" was not invoked`, ...options }),
  };
}

async function answerGithub(route, github) {
  const url = new URL(route.request().url());
  let reply = typeof github === 'function' ? await github(url, route.request()) : github[url.pathname];
  reply ??= url.pathname.endsWith('/registry.json')
    ? { json: { schemaVersion: 1, name: 'Test registry', plugins: [] } }
    : { status: 404, body: 'Not found' };
  const { status = 200, json, body, contentType, delayMs = 0 } = reply;
  if (delayMs > 0) {
    await sleep(delayMs);
  }
  // The context may be closed by the time a delayed reply is due.
  await route
    .fulfill({
      status,
      contentType: contentType ?? (json === undefined ? 'text/plain' : 'application/json'),
      headers: { 'access-control-allow-origin': '*' },
      body: json === undefined ? body : JSON.stringify(json),
    })
    .catch(() => {});
}

/**
 * Opens a page of the built app in its own browser context and waits until every `<mplay3r-app>` is hydrated.
 * Registers a `t.after` hook that closes the context and then runs `verify()`.
 * Test files normally call `harness.open(t, options)`, which fills in `browser` and `server`;
 * pass `server` to use one started by the test.
 *
 * Options:
 *   path: '/'                 page to open (any page served by the server, see `server.setFile`)
 *   serviceWorker: false      `true` lets the page register `sw.js` (then see `waitForServiceWorker`)
 *   tauri: false              `true`, or `(cmd, args) => result` to simulate the desktop shell. Return `undefined`
 *                             for the default reply, throw to reject the call. May be async.
 *   github: {}                replies for raw.githubusercontent.com: `{ '/owner/repo/main/x.json': reply }` or
 *                             `(url, request) => reply`, with reply = `{ status, json | body, contentType, delayMs }`.
 *                             By default `registry.json` is an empty registry and anything else is a 404.
 *   initScript, initArg       passed to `context.addInitScript`; runs again on every navigation and reload
 *   contextOptions: {}        passed to `browser.newContext` (e.g. `viewport`)
 *   allowedPageErrors: []     RegExps of uncaught errors the test expects
 *
 * Returns `{ page, context, tauri, githubRequests, pageErrors, outbound, consoleMessages, verify }`.
 * `tauri` (only when simulated) is `{ calls, callsTo(cmd), waitForCall(cmd, options) }`.
 */
export async function openPlayer(t, options) {
  const {
    browser,
    server,
    path = '/',
    serviceWorker = false,
    tauri = false,
    github = {},
    initScript,
    initArg,
    contextOptions = {},
    allowedPageErrors = [],
  } = options;

  const context = await browser.newContext({ ...contextOptions, serviceWorkers: serviceWorker ? 'allow' : 'block' });
  context.setDefaultTimeout(DEFAULT_TIMEOUT);
  const pageErrors = [];
  const outbound = [];
  const githubRequests = [];
  const consoleMessages = [];

  const verify = () => {
    const unexpected = pageErrors.filter(error => !allowedPageErrors.some(pattern => pattern.test(String(error))));
    const problems = [
      ...unexpected.map(error => `Uncaught page error: ${error?.stack || error}`),
      ...outbound.map(url => `Request to the Internet: ${url}`),
    ];
    if (problems.length > 0) {
      throw new Error(problems.join('\n'));
    }
  };

  t.after(async () => {
    await context.close();
    verify();
  });

  context.on('weberror', webError => pageErrors.push(webError.error()));
  context.on('console', message => consoleMessages.push({ type: message.type(), text: message.text() }));

  const isExternal = url => url.origin !== server.origin;
  await context.route(
    url => isExternal(url) && /^https?:$/.test(url.protocol),
    async route => {
      const url = new URL(route.request().url());
      if (url.hostname === GITHUB_HOST) {
        githubRequests.push(url.href);
        await answerGithub(route, github);
        return;
      }
      outbound.push(url.href);
      await route.abort();
    },
  );
  await context.routeWebSocket(
    url => url.host !== new URL(server.origin).host,
    socket => {
      outbound.push(socket.url());
      void socket.close();
    },
  );

  const desktop = tauri ? await simulateTauri(context, typeof tauri === 'function' ? tauri : () => undefined) : undefined;
  if (initScript) {
    await context.addInitScript(initScript, initArg);
  }

  const page = await context.newPage();
  await page.goto(server.url(path));
  try {
    await waitForPlayer(page);
  } catch (error) {
    throw new Error(`The player never hydrated at ${path}. Page errors: ${pageErrors.join(' | ') || 'none'}`, { cause: error });
  }

  return { page, context, tauri: desktop, githubRequests, pageErrors, outbound, consoleMessages, verify };
}

/**
 * Per-file setup: one server and one browser, started before the tests and closed after them.
 * Usage (top level of a test file): `const harness = setupHarness();` then `await harness.open(t, options)`.
 * `harness.server` and `harness.browser` are available inside tests.
 */
export function setupHarness() {
  const harness = {
    server: undefined,
    browser: undefined,
    open: (t, options = {}) => openPlayer(t, { browser: harness.browser, server: harness.server, ...options }),
  };
  before(async () => {
    harness.server = await startServer();
    harness.browser = await launchBrowser();
  });
  after(async () => {
    await harness.browser?.close();
    await harness.server?.close();
  });
  return harness;
}

/** Waits until all `selector` elements are hydrated. Usage, after `page.reload()`: `await waitForPlayer(page);` */
export async function waitForPlayer(page, selector = 'mplay3r-app') {
  await page.waitForFunction(sel => {
    const players = [...document.querySelectorAll(sel)];
    return players.length > 0 && players.every(player => player.classList.contains('hydrated'));
  }, selector);
}

/**
 * Calls a public `@Method()` of the player and returns its (serializable) result.
 * Usage: `await callPlayer(page, 'setVolume', [0.5]);` or `callPlayer(page, 'next', [], '#compact-player')`.
 */
export function callPlayer(page, method, args = [], selector = 'mplay3r-app') {
  return page.evaluate(([sel, name, params]) => document.querySelector(sel)[name](...params), [selector, method, args]);
}

/**
 * Accepts the plugin the Store asks about, once its window is open, without the short delay which protects the user from
 * a double click. The window itself is tested in `consent.test.mjs`.
 * Usage, after choosing a file or clicking "Install": `await acceptPlugin(page);`
 */
export async function acceptPlugin(page) {
  const button = page.locator('dialog.mp-store__consent .mp-store__actions button').last();
  await button.evaluate(element => {
    element.disabled = false;
    element.click();
  });
}

/**
 * Polls `check` (sync or async, in Node) until it returns a truthy value, which is returned.
 * Usage: `await waitFor(() => server.requests.some(r => r.path === '/wav/a.wav'), { message: 'not fetched' });`
 */
export async function waitFor(check, { timeout = DEFAULT_TIMEOUT, interval = 25, message = 'Condition not met' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`${message} (after ${timeout} ms)`);
    }
    await sleep(interval);
  }
}

/**
 * Waits until `predicate(state)` is true for the player's `getState()`, and returns that state.
 * The predicate runs in Node, so it can use variables of the test.
 * Usage: `await waitForState(page, state => state.status === 'playing', { selector: '#host-player' });`
 */
export async function waitForState(page, predicate, { selector = 'mplay3r-app', ...options } = {}) {
  let state;
  try {
    await waitFor(async () => {
      state = await callPlayer(page, 'getState', [], selector);
      return predicate(state);
    }, options);
  } catch (error) {
    const { tracks, ...summary } = state ?? {};
    throw new Error(`${error.message}. Last state (${tracks?.length} tracks): ${JSON.stringify(summary)}`, { cause: error });
  }
  return state;
}

/**
 * Waits until the service worker is active and controls the page. Needs `open(t, { serviceWorker: true })`.
 * Usage: `await waitForServiceWorker(page); harness.server.setOffline(true); await page.reload();`
 * Prefer a server of its own (`startServer`) when going offline, so that other tests of the file are not affected.
 */
export async function waitForServiceWorker(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller);
}
