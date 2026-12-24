/**
 * Life cycle of `<mplay3r-app>`, keyboard shortcuts, MediaSession and failed imports.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import test from 'node:test';
import { callPlayer, createWav, setupHarness, waitFor, waitForPlayer, waitForState } from './helpers.mjs';

const harness = setupHarness();

const STORAGE_KEY = 'mplay3r:state:v1';

/** Records every `Audio` element and MediaSession action handler the page creates. */
const spy = () => {
  window.__audios = [];
  window.__media = {};
  window.Audio = class extends window.Audio {
    constructor(...args) {
      super(...args);
      window.__audios.push(this);
    }
  };
  navigator.mediaSession.setActionHandler = (action, handler) => {
    window.__media[action] = handler;
  };
};

const open = (t, options = {}) => harness.open(t, { initScript: spy, ...options });

const track = (title, options) => ({ src: harness.server.wavUrl(title, options), title });
const titles = state => state.tracks.map(item => item.title);

/** Removes the player from the page, keeping a reference to it in `window.__player`. */
const removePlayer = (page, selector = 'mplay3r-app') =>
  page.evaluate(sel => {
    window.__player = document.querySelector(sel);
    window.__player.remove();
  }, selector);

const reattachPlayer = (page, parent = 'main') => page.evaluate(sel => document.querySelector(sel).append(window.__player), parent);

/** Calls a public method, or reads the state, of a player that may no longer be in the page. */
const callRemoved = (page, method, args = []) => page.evaluate(([name, params]) => window.__player[name](...params), [method, args]);

const recordEvents = page =>
  page.evaluate(() => {
    window.__events = [];
    const player = document.querySelector('mplay3r-app');
    for (const name of ['StateChange', 'TrackChange', 'TimeUpdate', 'PlaylistChange', 'EqChange', 'PaletteChange', 'Error']) {
      player.addEventListener(`mp${name}`, () => window.__events.push(name));
    }
  });

const savedState = page => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), STORAGE_KEY);

const activeHandlers = page => page.evaluate(() => Object.keys(window.__media).filter(action => window.__media[action]));

const audios = page => page.evaluate(() => window.__audios.map(audio => ({ paused: audio.paused, src: audio.getAttribute('src') })));

const pause = ms => new Promise(done => setTimeout(done, ms));

/** The titles of the tracks shown as missing. */
const missingRows = page =>
  page.locator('.mp-track.--missing:has(.ds-badge__text:text-is("Not found")) .mp-track__title').allTextContents();

const toast = (page, text) => page.locator('mplay3r-app .ds-toaster__message', { hasText: text }).waitFor({ state: 'attached' });

const fileInput = page => page.locator('mplay3r-app input[type="file"][accept*="m3u"]').first();

async function addPlayer(page, id, attributes = '') {
  await page.evaluate(
    ([html]) => document.querySelector('main').insertAdjacentHTML('beforeend', html),
    [`<mplay3r-app id="${id}" ${attributes}></mplay3r-app>`],
  );
  await waitForPlayer(page, `#${id}`);
}

//#region Removal and re-attachment

test('a player removed and put back a second later works again', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'setVolume', [0.4]);
  await callPlayer(page, 'addTracks', [[track('one')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await removePlayer(page);
  await pause(1000);
  await reattachPlayer(page);

  // The remote track and the volume were saved: they come back.
  await waitForState(page, s => s.tracks.length === 1 && s.volume === 0.4);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.status === 'playing' && s.currentTime > 0.3);
  await page.locator('mplay3r-app .mp-transport__title', { hasText: 'one' }).waitFor();
  await page.locator('mplay3r-app ds-trigger[action="stop"]').first().click();
  await waitForState(page, s => s.status === 'stopped');
  assert.equal((await audios(page)).filter(audio => audio.src).length, 1, 'only one audio element is in use');
});

test('settings survive removal and re-attachment when persistence is off', async t => {
  const { page } = await open(t);
  await addPlayer(page, 'volatile', 'persist="false"');
  const call = (method, args) => callPlayer(page, method, args, '#volatile');
  await call('setVolume', [0.3]);
  await call('toggleMute');
  await call('setEqBand', [0, 6]);
  await call('toggleShuffle');
  await call('setRepeat', ['all']);

  await removePlayer(page, '#volatile');
  await pause(100);
  await reattachPlayer(page);

  const state = await waitForState(page, s => s.status === 'stopped', { selector: '#volatile' });
  assert.deepEqual([state.volume, state.muted, state.equalizer.bands[0], state.shuffle, state.repeat], [0.3, true, 6, true, 'all']);
  await call('addTracks', [[track('again')]]);
  await call('play');
  await waitForState(page, s => s.currentTime > 0.3, { selector: '#volatile' });
  // The new engine got the settings too: toggling the mute turns the sound back on.
  await call('toggleMute');
  await waitForState(page, s => s.muted === false, { selector: '#volatile' });
});

test('a player removed for good plays nothing, emits nothing and frees MediaSession', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'addTracks', [[track('one', { seconds: 1 }), track('two')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);

  await recordEvents(page);
  await removePlayer(page);
  await page.waitForFunction(() => window.__audios.every(audio => audio.paused && !audio.getAttribute('src')));
  // Longer than the first track: its end would have started the next one.
  await pause(1200);

  assert.deepEqual(await page.evaluate(() => window.__events), []);
  assert.deepEqual(await activeHandlers(page), []);
  assert.deepEqual(await page.evaluate(() => [navigator.mediaSession.metadata, navigator.mediaSession.playbackState]), [null, 'none']);
  const state = await callRemoved(page, 'getState');
  assert.deepEqual([state.status, state.tracks.length, state.currentTime], ['stopped', 0, 0]);
});

test('a setting changed just before removal is saved, with the playlist', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'addTracks', [[track('kept')]]);
  await waitFor(async () => (await savedState(page))?.savedTracks?.length === 1, { message: 'playlist not saved' });

  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    await player.setVolume(0.25);
    player.remove();
  });

  await waitFor(async () => (await savedState(page)).volume === 0.25, { message: 'volume not saved', timeout: 2000 });
  assert.deepEqual(
    (await savedState(page)).savedTracks.map(item => item.title),
    ['kept'],
  );
});

test('a released player does not overwrite what is saved', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'addTracks', [[track('kept')]]);
  await waitFor(async () => (await savedState(page))?.savedTracks?.length === 1, { message: 'playlist not saved' });

  await removePlayer(page);
  await pause(100);
  await callRemoved(page, 'setVolume', [0.1]);
  await pause(400);

  assert.equal((await savedState(page)).savedTracks.length, 1);
});

test('tracks added to a player out of the page are in its playlist once it is back', async t => {
  const { page } = await open(t);
  await removePlayer(page);
  await pause(100);
  await callRemoved(page, 'addTracks', [[track('a')]]);
  await reattachPlayer(page);

  assert.deepEqual(titles(await waitForState(page, s => s.currentTrack)), ['a']);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);
  const savedTitles = async () => (await savedState(page))?.savedTracks.map(item => item.title).join();
  await waitFor(async () => (await savedTitles()) === 'a', { message: 'the track was not saved' });

  // Now that the saved playlist is not empty, they come after it.
  await removePlayer(page);
  await pause(100);
  await callRemoved(page, 'addTracks', [[track('b')]]);
  await reattachPlayer(page);
  assert.deepEqual(titles(await waitForState(page, s => s.tracks.length === 2)), ['a', 'b']);
  await callPlayer(page, 'next');
  await waitForState(page, s => s.currentTrack.title === 'b' && s.currentTime > 0.3);
  await waitFor(async () => (await savedTitles()) === 'a,b', { message: 'the second track was not saved' });
});

test('the pending state is saved when the page is hidden or closed', async t => {
  const { page } = await open(t);

  const saved = await page.evaluate(async key => {
    await document.querySelector('mplay3r-app').setVolume(0.35);
    window.dispatchEvent(new Event('pagehide'));
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  }, STORAGE_KEY);

  assert.equal(saved?.volume, 0.35);
});

test('a player removed while it is still loading stays released, and can be put back', async t => {
  harness.server.setFile('/slow.m3u', `#EXTM3U\n#EXTINF:30,slow\n${harness.server.wavUrl('slow')}\n`);
  harness.server.setDelay('/slow.m3u', 800);
  const { page } = await open(t);
  const requested = () => harness.server.requests.filter(request => request.path === '/slow.m3u').length;
  const before = requested();

  await page.evaluate(() => {
    window.__events = [];
    const player = document.createElement('mplay3r-app');
    player.id = 'late';
    player.setAttribute('tracks', '/slow.m3u');
    player.addEventListener('mpTrackChange', () => window.__events.push('TrackChange'));
    document.querySelector('main').append(player);
  });
  await waitFor(() => requested() > before, { message: 'playlist not requested' });
  // The first player goes too, so that nothing owns MediaSession any more.
  await page.evaluate(() => document.querySelector('#mplay3r').remove());
  await removePlayer(page, '#late');
  await pause(1500);

  assert.deepEqual(await page.evaluate(() => window.__events), []);
  assert.deepEqual(await activeHandlers(page), []);
  assert.equal((await callRemoved(page, 'getState')).tracks.length, 0);
  assert.ok((await audios(page)).every(audio => !audio.src));

  await reattachPlayer(page);
  await waitForState(page, s => s.tracks.length === 1, { selector: '#late' });
  await callPlayer(page, 'play', [], '#late');
  await waitForState(page, s => s.currentTime > 0.3, { selector: '#late' });
});

test('a player removed as soon as it is inserted takes nothing with it', async t => {
  const { page } = await open(t);

  await page.evaluate(() => {
    const player = document.createElement('mplay3r-app');
    player.id = 'flash';
    document.querySelector('main').append(player);
    player.remove();
    window.__player = player;
  });
  await pause(500);
  // Once the other player is gone too, nothing owns MediaSession.
  await page.evaluate(() => document.querySelector('#mplay3r').remove());
  await pause(200);
  assert.deepEqual(await activeHandlers(page), []);

  await reattachPlayer(page);
  await waitForPlayer(page, '#flash');
  await callPlayer(page, 'addTracks', [[track('back')]], '#flash');
  await callPlayer(page, 'play', [], '#flash');
  await waitForState(page, s => s.currentTime > 0.3, { selector: '#flash' });
  assert.ok((await activeHandlers(page)).includes('play'));
});

test('quick removals and re-attachments leave exactly one working engine, or none', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'addTracks', [[track('one')]]);
  await waitFor(async () => (await savedState(page))?.savedTracks?.length === 1, { message: 'playlist not saved' });

  await page.evaluate(async () => {
    const main = document.querySelector('main');
    const player = document.querySelector('mplay3r-app');
    window.__player = player;
    const tick = () => new Promise(done => queueMicrotask(done));
    player.remove();
    await tick();
    await tick();
    main.append(player); // released, and starting again
    player.remove(); // while it loads
    await tick();
    await tick();
    main.append(player);
    player.remove();
    main.append(player); // moved
  });

  await waitForState(page, s => s.tracks.length === 1);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);
  assert.deepEqual(titles(await callPlayer(page, 'getState')), ['one']);
  assert.equal((await audios(page)).filter(audio => audio.src).length, 1);

  await removePlayer(page);
  await pause(200);
  assert.ok((await audios(page)).every(audio => audio.paused && !audio.src));
  assert.deepEqual(await activeHandlers(page), []);
});

test('removing a player deactivates its plugins once, and it accepts them again afterwards', async t => {
  const { page } = await open(t);
  const register = () =>
    page.evaluate(() =>
      document.querySelector('mplay3r-app').registerPlugin({
        manifest: { id: 'probe', name: 'Probe', version: '1.0.0', description: 'Test', author: 'Test', category: 'dsp', permissions: [] },
        activate: () => (window.__activations = (window.__activations ?? 0) + 1),
        deactivate: () => (window.__deactivations = (window.__deactivations ?? 0) + 1),
      }),
    );
  assert.equal((await register()).status, 'active');

  await removePlayer(page);
  await page.waitForFunction(() => window.__deactivations === 1);
  await reattachPlayer(page);
  await waitForState(page, s => s.status === 'stopped');

  assert.equal((await register()).status, 'active');
  assert.deepEqual(await page.evaluate(() => [window.__activations, window.__deactivations]), [2, 1]);
});

test('a theme replaces the one of another plugin which has the same id', async t => {
  const { page } = await open(t);
  await page.evaluate(async () => {
    window.__themes = [];
    for (const id of ['first', 'second']) {
      await document.querySelector('mplay3r-app').registerPlugin({
        manifest: { id, name: id, version: '1.0.0', description: 'Test', author: 'Test', category: 'theme', permissions: ['theme'] },
        activate: ctx => {
          const mountLayout = root => {
            window.__themes.push(`mount ${id}`);
            root.append(`Layout of ${id}`);
            return () => window.__themes.push(`clean ${id}`);
          };
          ctx.registerTheme({ id: 'classic', name: id, mountLayout });
        },
      });
      await new Promise(done => setTimeout(done, 200));
    }
  });
  const activate = key =>
    page.evaluate(async theme => (await document.querySelector('mplay3r-app').getPluginHost()).setActiveTheme(theme), key);
  const layout = page.locator('mplay3r-app .mp-slot.--theme-root');

  // The theme of the last plugin started is used.
  await layout.getByText('Layout of second', { exact: true }).waitFor();
  await activate('first:classic');
  await layout.getByText('Layout of first', { exact: true }).waitFor();
  await activate('second:classic');
  await layout.getByText('Layout of second', { exact: true }).waitFor();

  assert.deepEqual(await page.evaluate(() => window.__themes), [
    'mount first',
    'clean first',
    'mount second',
    'clean second',
    'mount first',
    'clean first',
    'mount second',
  ]);
});

test('the store panel of a player put back shows its new plugin host', async t => {
  const { page } = await open(t);
  // Without persistence, nothing else makes the player render again.
  await addPlayer(page, 'volatile', 'persist="false"');
  const register = id =>
    page.evaluate(
      name =>
        document.querySelector('#volatile').registerPlugin({
          manifest: {
            id: name,
            name: `Plugin ${name}`,
            version: '1.0.0',
            description: 'Test',
            author: 'Test',
            category: 'dsp',
            permissions: [],
          },
          activate: () => {},
        }),
      id,
    );
  await register('before');
  await callPlayer(page, 'toggleStore', [], '#volatile');
  const panel = page.locator('#volatile mp-store');
  await panel.getByText('Plugin before').first().waitFor();

  await removePlayer(page, '#volatile');
  await pause(300);
  await reattachPlayer(page);
  await panel.locator('ds-badge.hydrated').first().waitFor();
  await pause(300);

  // The plugins are not restored (yet): the panel must not list those of the released host.
  assert.equal(await panel.getByText('Plugin before').count(), 0);
  await register('afterwards');
  await panel.getByText('Plugin afterwards').first().waitFor();
});

//#endregion

//#region Keyboard

test('moving a track with the keyboard does not change the volume, the arrows still do elsewhere', async t => {
  const { page } = await open(t);
  await callPlayer(page, 'addTracks', [[track('a'), track('b'), track('c')]]);
  const rows = page.locator('mplay3r-app .mp-track');
  await waitFor(async () => (await rows.count()) === 3, { message: 'rows not rendered' });

  await rows.first().focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Space');

  const moved = await waitForState(page, s => titles(s)[0] !== 'a');
  assert.deepEqual(titles(moved), ['b', 'a', 'c']);
  assert.equal(moved.volume, 0.85);

  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('ArrowDown');
  await waitForState(page, s => Math.abs(s.volume - 0.8) < 0.001);
  await page.keyboard.press('ArrowUp');
  await waitForState(page, s => Math.abs(s.volume - 0.85) < 0.001);

  // A key the host page has already handled is left alone.
  await page.evaluate(() => document.body.addEventListener('keydown', event => event.preventDefault()));
  await page.keyboard.press('ArrowDown');
  await pause(200);
  assert.equal((await callPlayer(page, 'getState')).volume, 0.85);
});

test('with several players, a key acts on one of them only', async t => {
  const { page } = await open(t);
  await addPlayer(page, 'second', 'global-shortcuts="true" persist="false"');
  await addPlayer(page, 'third', 'persist="false"');
  const volumes = () =>
    Promise.all(['#mplay3r', '#second', '#third'].map(async sel => Math.round((await callPlayer(page, 'getState', [], sel)).volume * 100)));
  const pressDown = async () => {
    await page.keyboard.press('ArrowDown');
    await pause(150);
  };

  // Focus in a player: that one only, whatever the global shortcuts of the others.
  await page.locator('#third .mp-app__shell').evaluate(el => ((el.tabIndex = -1), el.focus()));
  await pressDown();
  assert.deepEqual(await volumes(), [85, 85, 80]);
  await page.locator('#second .mp-app__shell').evaluate(el => ((el.tabIndex = -1), el.focus()));
  await pressDown();
  assert.deepEqual(await volumes(), [85, 80, 80]);

  // Focus outside: one of the players with global shortcuts, the one that plays if there is one.
  await page.evaluate(() => document.activeElement.blur());
  await pressDown();
  assert.equal((await volumes()).filter(volume => volume < 85).length + (await volumes()).filter(volume => volume < 80).length, 3);

  await callPlayer(page, 'addTracks', [[track('s')]], '#second');
  await callPlayer(page, 'play', [], '#second');
  await waitForState(page, s => s.status === 'playing', { selector: '#second' });
  await page.keyboard.press('Space');
  await waitForState(page, s => s.status === 'paused', { selector: '#second' });
  assert.equal((await callPlayer(page, 'getState', [], '#mplay3r')).status, 'stopped');

  // The keys still work after that player is gone.
  await removePlayer(page, '#second');
  await pause(100);
  const before = (await callPlayer(page, 'getState', [], '#mplay3r')).volume;
  await page.keyboard.press('ArrowDown');
  await waitForState(page, s => s.volume < before, { selector: '#mplay3r' });
});

//#endregion

//#region MediaSession

test('MediaSession follows the playing player and is handed over when it is removed', async t => {
  const { page } = await open(t);
  await addPlayer(page, 'second', 'persist="false"');
  const metadata = () => page.evaluate(() => navigator.mediaSession.metadata?.title ?? null);
  const playbackState = () => page.evaluate(() => navigator.mediaSession.playbackState);
  const press = action => page.evaluate(name => window.__media[name](), action);

  await callPlayer(page, 'addTracks', [[track('first')]], '#mplay3r');
  await callPlayer(page, 'play', [], '#mplay3r');
  await waitForState(page, s => s.status === 'playing', { selector: '#mplay3r' });
  // The first player plays although the second one was loaded last: the media keys are for it.
  assert.equal(await metadata(), 'first');
  await press('pause');
  await waitForState(page, s => s.status === 'paused', { selector: '#mplay3r' });
  await press('play');
  await waitForState(page, s => s.status === 'playing', { selector: '#mplay3r' });

  // A silent player does not touch the session.
  await callPlayer(page, 'addTracks', [[track('second')]], '#second');
  const added = await waitForState(page, s => s.tracks.length === 1, { selector: '#second' });
  await callPlayer(page, 'updateTrackMetadata', [added.tracks[0].id, { title: 'renamed' }], '#second');
  await pause(200);
  assert.equal(await metadata(), 'first');
  assert.equal(await playbackState(), 'playing');

  await callPlayer(page, 'play', [], '#second');
  await waitForState(page, s => s.status === 'playing', { selector: '#second' });
  assert.equal(await metadata(), 'renamed');

  // Removing the owner hands the session over to the other player.
  await removePlayer(page, '#second');
  await waitFor(async () => (await metadata()) === 'first', { message: 'session not handed over' });
  assert.equal(await playbackState(), 'playing');
  await press('pause');
  await waitForState(page, s => s.status === 'paused', { selector: '#mplay3r' });

  // Removing a player that does not own the session leaves it alone.
  await reattachPlayer(page);
  await waitForPlayer(page, '#second');
  await pause(200);
  await removePlayer(page, '#second');
  await pause(100);
  assert.equal(await metadata(), 'first');
  assert.ok((await activeHandlers(page)).includes('play'));
});

//#endregion

//#region Browser imports

test('added files that cannot be read are reported', async t => {
  const { page } = await open(t, {
    initScript: () => {
      // What reading a file deleted or forbidden since it was chosen does.
      const slice = Blob.prototype.slice;
      Blob.prototype.slice = function (...args) {
        return this.name?.startsWith('gone')
          ? { arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) }
          : slice.apply(this, args);
      };
    },
  });
  const wav = name => ({ name, mimeType: 'audio/wav', buffer: createWav({ seconds: 1 }) });

  await fileInput(page).setInputFiles([wav('good.wav'), wav('gone.wav'), wav('gone.mp3')]);
  await toast(page, 'Added "good". 2 files could not be read.');
  assert.deepEqual(titles(await callPlayer(page, 'getState')), ['good']);

  await fileInput(page).setInputFiles([wav('gone again.wav')]);
  await toast(page, '1 file could not be read.');
});

test('a player removed while it reads files does not add them', async t => {
  const { page } = await open(t, {
    initScript: () => {
      const text = Blob.prototype.text;
      Blob.prototype.text = async function () {
        await new Promise(done => setTimeout(done, 500));
        return text.call(this);
      };
    },
  });
  await recordEvents(page);
  await fileInput(page).setInputFiles({
    name: 'list.m3u',
    mimeType: 'audio/x-mpegurl',
    buffer: Buffer.from(`${harness.server.wavUrl('late')}\n`),
  });
  await removePlayer(page);
  await pause(900);

  assert.deepEqual(await page.evaluate(() => window.__events), []);
  assert.equal((await callRemoved(page, 'getState')).tracks.length, 0);
});

//#endregion

//#region Desktop (simulated Tauri)

/**
 * A fake desktop disk. `files` are the canonical paths that exist, `links` maps other spellings to them.
 * Like `resolve_audio_paths`: results are canonical, in request order, and missing files are left out.
 */
function desktop({ files, links = {}, flavor = posix, playlist, state = null, delayMs = 0 }) {
  return async (cmd, args) => {
    if (cmd === 'pick_playlist_file') {
      return playlist;
    }
    if (cmd === 'load_persisted_state') {
      return state && JSON.stringify(state);
    }
    if (cmd === 'resolve_audio_paths') {
      await pause(delayMs);
      return args.paths.flatMap(requested => {
        const normalized = flavor.normalize(requested);
        const path = links[normalized] ?? normalized;
        const name = flavor.basename(path);
        return files.includes(path) ? [{ path, name, url: harness.server.wavUrl(name) }] : [];
      });
    }
    return undefined;
  };
}

const M3U = [
  '#EXTM3U',
  '#EXTINF:11,Artist - Relative',
  'Album/relative.mp3',
  '#EXTINF:12,Parent',
  '..\\Other\\parent.mp3',
  '#EXTINF:13,Absent',
  'Album/absent.mp3',
  '#EXTINF:14,Linked',
  'link.mp3',
  '#EXTINF:15,Absolute',
  '/music/lists/./absolute.mp3',
  '#EXTINF:16,Remote',
  'https://example.invalid/remote.mp3',
  '#EXTINF:17,Twin',
  '/music/real/target.mp3',
  '',
].join('\n');

test('a desktop playlist with relative paths is imported from its folder', async t => {
  const { page, tauri } = await open(t, {
    tauri: desktop({
      files: ['/music/lists/Album/relative.mp3', '/music/Other/parent.mp3', '/music/real/target.mp3', '/music/lists/absolute.mp3'],
      links: { '/music/lists/link.mp3': '/music/real/target.mp3' },
      playlist: { name: 'mix.m3u', content: M3U, dir: '/music/lists' },
    }),
  });

  await callPlayer(page, 'importPlaylistFile');
  const state = await waitForState(page, s => s.tracks.length === 7);

  assert.deepEqual(titles(state), ['Relative', 'Parent', 'Absent', 'Linked', 'Absolute', 'Remote', 'Twin']);
  assert.deepEqual(
    state.tracks.map(item => item.duration),
    [11, 12, 13, 14, 15, 16, 17],
  );
  assert.deepEqual(
    state.tracks.map(item => item.filePath),
    [
      '/music/lists/Album/relative.mp3',
      '/music/Other/parent.mp3',
      '/music/lists/Album/absent.mp3',
      '/music/real/target.mp3',
      '/music/lists/absolute.mp3',
      undefined,
      '/music/real/target.mp3',
    ],
  );
  const playable = state.tracks.map(item => item.src.startsWith(harness.server.origin));
  assert.deepEqual(playable, [true, true, false, true, true, false, true]);
  assert.equal(state.tracks[5].src, 'https://example.invalid/remote.mp3');
  await toast(page, 'Imported 7 tracks from mix.m3u. 1 file was not found.');
  assert.ok(tauri.callsTo('resolve_audio_paths').length > 0);
});

test('a desktop playlist of file:// addresses is imported and can be played', async t => {
  const content = '#EXTM3U\n#EXTINF:30,Artist - Song\nfile:///music/a%20song.mp3\nfile:///music/gone.mp3\n';
  const { page } = await open(t, {
    tauri: desktop({ files: ['/music/a song.mp3'], playlist: { name: 'mix.m3u', content, dir: '/lists' } }),
  });

  await callPlayer(page, 'importPlaylistFile');
  const { tracks } = await waitForState(page, s => s.tracks.length === 2);

  assert.deepEqual(
    tracks.map(item => [item.title, item.filePath]),
    [
      ['Song', '/music/a song.mp3'],
      ['gone', '/music/gone.mp3'],
    ],
  );
  await toast(page, 'Imported 2 tracks from mix.m3u. 1 file was not found.');
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTime > 0.3);
});

test('a desktop playlist is resolved with Windows paths', async t => {
  const { page } = await open(t, {
    tauri: desktop({
      flavor: win32,
      files: ['C:\\lists\\a b.mp3', 'C:\\music\\up.mp3', 'C:\\root.mp3', 'D:\\other.mp3'],
      playlist: { name: 'mix.pls', content: '', dir: 'C:\\lists' },
    }),
  });
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const pls = ['[playlist]', 'File1=a b.mp3', 'File2=../music/up.mp3', 'File3=\\root.mp3', 'File4=D:/other.mp3', ''];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const reply = await invoke(cmd, args);
      return cmd === 'pick_playlist_file' ? { ...reply, content: pls.join('\r\n') } : reply;
    };
  });

  await callPlayer(page, 'importPlaylistFile');
  const state = await waitForState(page, s => s.tracks.length === 4);

  assert.deepEqual(
    state.tracks.map(item => item.filePath),
    ['C:\\lists\\a b.mp3', 'C:\\music\\up.mp3', 'C:\\root.mp3', 'D:\\other.mp3'],
  );
  assert.ok(state.tracks.every(item => item.src.startsWith(harness.server.origin)));
});

test('the files asked for are those the application authorizes when the playlist is chosen', async t => {
  // Shared with the tests of `src-tauri/plugin/src/audio_grants.rs`.
  const { cases } = JSON.parse(readFileSync(new URL('../fixtures/playlist-paths.json', import.meta.url), 'utf8'));
  let current;
  const { page, tauri } = await open(t, {
    tauri: (cmd, args) => {
      if (cmd === 'resolve_audio_paths') {
        // Every file is there: the player loads the first one, rather than the remote track of the playlist.
        return args.paths.map(path => ({ path, name: path, url: harness.server.wavUrl('any') }));
      }
      return cmd === 'pick_playlist_file' ? { name: current.file, content: current.content, dir: current.dir } : undefined;
    },
  });
  for (current of cases) {
    const before = tauri.calls.length;
    await callPlayer(page, 'importPlaylistFile');
    const asked = tauri.calls
      .slice(before)
      .filter(call => call.cmd === 'resolve_audio_paths')
      .flatMap(call => call.args.paths);
    assert.deepEqual(asked, current.asked, current.name);
  }
});

test('without a playlist folder, only absolute paths are resolved', async t => {
  for (const dir of [undefined, '']) {
    const { page } = await open(t, {
      tauri: desktop({
        files: ['/music/a.mp3'],
        playlist: { name: 'mix.m3u', content: '/music/a.mp3\nAlbum/b.mp3\n', dir },
      }),
    });

    await callPlayer(page, 'importPlaylistFile');
    const state = await waitForState(page, s => s.tracks.length === 2);

    assert.ok(state.tracks[0].src.startsWith(harness.server.origin));
    assert.equal(state.tracks[1].src, 'Album/b.mp3');
    assert.equal(state.tracks[1].filePath, undefined);
  }
});

test('failed native pickers and commands show a message', async t => {
  const failing = new Set(['pick_audio_files', 'pick_audio_folder', 'pick_playlist_file', 'save_playlist_file']);
  const { page } = await open(t, {
    tauri: cmd => {
      if (failing.has(cmd)) {
        throw new Error(`boom ${cmd}`);
      }
      return undefined;
    },
  });

  await callPlayer(page, 'openFilePicker');
  await toast(page, 'Unable to open files: boom pick_audio_files');
  await callPlayer(page, 'openFolderPicker');
  await toast(page, 'Unable to open the folder: boom pick_audio_folder');
  await callPlayer(page, 'importPlaylistFile');
  await toast(page, 'Unable to import the playlist: boom pick_playlist_file');
  await callPlayer(page, 'addTracks', [[track('x')]]);
  await callPlayer(page, 'exportPlaylist');
  await toast(page, 'Unable to export the playlist: boom save_playlist_file');
});

test('the player starts when the application cannot describe itself', async t => {
  const index = readFileSync(new URL('../../www/index.html', import.meta.url), 'utf8');
  const tracks = JSON.stringify([track('From the page')]);
  harness.server.setFile('/desktop.html', index.replace('<mplay3r-app ', `<mplay3r-app tracks='${tracks}' `));
  const { page, tauri } = await open(t, {
    path: '/desktop.html',
    tauri: cmd => {
      if (cmd === 'get_app_info') {
        throw new Error('no answer');
      }
      return undefined;
    },
  });

  // What comes after the question: the tracks of the page, the media keys and the size of the window.
  const state = await waitForState(page, s => s.tracks.length === 1);
  assert.deepEqual(titles(state), ['From the page']);
  assert.ok((await activeHandlers(page)).includes('play'));
  await tauri.waitForCall('window_resize_to_content');
  assert.equal(await page.locator('mplay3r-app.--frameless').count(), 1);
});

test('a playlist whose paths cannot be checked shows a message', async t => {
  const { page } = await open(t, {
    tauri: cmd => {
      if (cmd === 'resolve_audio_paths') {
        throw new Error('no access');
      }
      return cmd === 'pick_playlist_file' ? { name: 'mix.m3u', content: '/music/a.mp3\n', dir: '/music' } : undefined;
    },
  });

  await callPlayer(page, 'importPlaylistFile');

  await toast(page, 'Unable to import the playlist: no access');
});

const savedDesktopState = {
  volume: 0.5,
  palette: 'amber',
  savedTracks: [
    { src: 'mplay3r://old/a', title: 'Canonical', filePath: '/music/a.mp3' },
    { src: 'mplay3r://old/b', title: 'Linked', filePath: '/music/link.mp3' },
    { src: 'mplay3r://old/c', title: 'Gone', filePath: '/music/gone.mp3' },
  ],
};

test('saved desktop tracks are restored by their real path, and missing ones are reported', async t => {
  const { page, tauri } = await open(t, {
    tauri: desktop({
      files: ['/music/a.mp3', '/music/b.mp3'],
      links: { '/music/link.mp3': '/music/b.mp3' },
      state: savedDesktopState,
    }),
  });

  const state = await waitForState(page, s => s.tracks.length === 3);

  assert.deepEqual(titles(state), ['Canonical', 'Linked', 'Gone']);
  assert.equal(state.tracks[1].filePath, '/music/b.mp3');
  assert.deepEqual(
    state.tracks.map(item => Boolean(item.missing)),
    [false, false, true],
  );
  await toast(page, '1 saved track was not found.');
  assert.deepEqual(await missingRows(page), ['Gone']);
  await page.getByRole('button', { name: 'Play Gone (file not found)' }).waitFor();

  // It stays in the saved playlist, and is looked for again at the next start.
  await callPlayer(page, 'setVolume', [0.3]);
  const { savedTracks } = JSON.parse((await tauri.waitForCall('save_persisted_state')).args.json);
  assert.deepEqual([savedTracks[2].filePath, 'missing' in savedTracks[2]], ['/music/gone.mp3', false]);
});

test('playback skips the missing tracks, and a click finds those whose disk is back', async t => {
  const files = ['/music/b.mp3', '/music/d.mp3'];
  const saved = name => ({ src: `mplay3r://old/${name}`, title: name, filePath: `/music/${name}.mp3` });
  const { page, tauri } = await open(t, {
    tauri: desktop({ files, state: { savedTracks: ['a', 'b', 'c', 'd', 'e'].map(saved) } }),
  });
  const playing = title => waitForState(page, s => s.currentTrack?.title === title && s.currentTime > 0.1);
  const click = title => page.locator('.mp-track', { hasText: title }).locator('.--mp-track-main').click();
  await waitForState(page, s => s.tracks.length === 5);
  assert.deepEqual(await missingRows(page), ['a', 'c', 'e']);

  await callPlayer(page, 'play');
  await playing('b');
  await callPlayer(page, 'next');
  await playing('d');
  await callPlayer(page, 'next');
  assert.equal((await waitForState(page, s => s.status === 'stopped')).currentTrack.title, 'd');

  // Still missing: said so, and what is playing goes on.
  await callPlayer(page, 'play');
  await playing('d');
  await click('c');
  await toast(page, '"c" was not found.');
  assert.equal((await callPlayer(page, 'getState')).status, 'playing');
  assert.equal((await callPlayer(page, 'getState')).currentTrack.title, 'd');

  files.push('/music/a.mp3', '/music/c.mp3');
  const before = tauri.callsTo('resolve_audio_paths').length;
  await click('c');
  await playing('c');
  assert.deepEqual(await missingRows(page), ['e']);
  assert.deepEqual(tauri.callsTo('resolve_audio_paths')[before].args.paths, ['/music/a.mp3', '/music/c.mp3', '/music/e.mp3']);
  await callPlayer(page, 'playTrack', [0]);
  await playing('a');
});

test('a playlist with nothing but missing tracks plays none, then the first one added', async t => {
  const { page } = await open(t, { tauri: desktop({ files: [], state: savedDesktopState }) });
  await waitForState(page, s => s.tracks.length === 3);

  await callPlayer(page, 'play');
  await toast(page, '"Canonical" was not found.');
  await callPlayer(page, 'next');
  await callPlayer(page, 'removeTrack', [(await callPlayer(page, 'getState')).tracks[0].id]);
  const { status, currentTrack, errorMessage } = await callPlayer(page, 'getState');
  assert.deepEqual([status, currentTrack.title, errorMessage], ['stopped', 'Linked', undefined]);

  await callPlayer(page, 'addTracks', [[track('new')]]);
  await callPlayer(page, 'play');
  await waitForState(page, s => s.currentTrack?.title === 'new' && s.currentTime > 0.1);
});

test('a missing track found after another one was chosen does not interrupt it', async t => {
  const files = ['/music/a.mp3', '/music/b.mp3'];
  const links = { '/music/link.mp3': '/music/b.mp3' };
  const answer = desktop({ files, links, state: savedDesktopState });
  let slow = 0;
  const { page } = await open(t, {
    tauri: async (cmd, args) => {
      await pause(cmd === 'resolve_audio_paths' ? slow : 0);
      return answer(cmd, args);
    },
  });
  await waitForState(page, s => s.tracks.length === 3);
  files.push('/music/gone.mp3');
  slow = 600;

  const search = callPlayer(page, 'playTrack', [2]);
  await callPlayer(page, 'playTrack', [1]);
  await search;

  await waitForState(page, s => s.currentTrack.title === 'Linked' && s.currentTime > 0.1);
  assert.deepEqual(await missingRows(page), []);
});

test('a player removed while it restores its playlist leaves the saved one alone', async t => {
  const { page, tauri } = await open(t, {
    path: '/embed-demo.html',
    tauri: desktop({ files: ['/music/a.mp3'], state: savedDesktopState, delayMs: 700 }),
  });
  await page.evaluate(() => document.querySelectorAll('mplay3r-app').forEach(player => player.remove()));
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<main><mplay3r-app></mplay3r-app></main>'));
  const resolving = tauri.callsTo('resolve_audio_paths').length;
  await waitFor(() => tauri.callsTo('resolve_audio_paths').length > resolving, { message: 'restore not started' });

  // The saved palette has just been applied: it must not be written back with a still empty playlist.
  await pause(400);
  await removePlayer(page);
  await pause(600);

  const writes = tauri.callsTo('save_persisted_state').map(call => JSON.parse(call.args.json).savedTracks.length);
  assert.ok(!writes.includes(0), `saved playlist overwritten: ${writes}`);
});

test('root and network playlist folders are joined correctly', async t => {
  const cases = [
    { flavor: posix, dir: '/', entry: 'a.mp3', expected: '/a.mp3' },
    { flavor: win32, dir: 'C:\\', entry: 'Sub/a.mp3', expected: 'C:\\Sub\\a.mp3' },
    { flavor: win32, dir: '\\\\nas\\music\\lists', entry: '.\\a.mp3', expected: '\\\\nas\\music\\lists\\a.mp3' },
    { flavor: win32, dir: '\\\\nas\\music\\lists', entry: '\\a.mp3', expected: '\\\\nas\\music\\a.mp3' },
  ];
  for (const { flavor, dir, entry, expected } of cases) {
    const { page } = await open(t, {
      tauri: desktop({ flavor, files: [expected], playlist: { name: 'mix.m3u', content: `${entry}\n`, dir } }),
    });

    await callPlayer(page, 'importPlaylistFile');
    const state = await waitForState(page, s => s.tracks.length === 1);

    assert.equal(state.tracks[0].filePath, expected);
    assert.ok(state.tracks[0].src.startsWith(harness.server.origin), `${dir} + ${entry}`);
  }
});

test('the desktop window follows the size of a player that was put back', async t => {
  const { page, tauri } = await open(t, { tauri: true });
  const resizes = () => tauri.callsTo('window_resize_to_content').length;
  await waitFor(() => resizes() > 0, { message: 'window never sized' });

  await removePlayer(page);
  await pause(300);
  const before = resizes();
  await reattachPlayer(page);

  await waitFor(() => resizes() > before, { message: 'window not sized again' });
});

test('closing the desktop window saves the pending state first', async t => {
  const { page, tauri } = await open(t, { tauri: true });

  await page.evaluate(async () => {
    const player = document.querySelector('mplay3r-app');
    await player.setVolume(0.2);
    await player.closeWindow();
  });

  const commands = tauri.calls.map(call => call.cmd).filter(cmd => cmd === 'save_persisted_state' || cmd === 'window_close');
  assert.deepEqual(commands.slice(-2), ['save_persisted_state', 'window_close']);
  assert.equal(JSON.parse(tauri.callsTo('save_persisted_state').at(-1).args.json).volume, 0.2);
});

//#endregion
