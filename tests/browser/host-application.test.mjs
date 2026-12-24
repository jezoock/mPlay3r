// The player in the page of another Tauri application, which has the plugin and gives its bridge to the player.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { callPlayer, setupHarness, waitForState } from './helpers.mjs';

const harness = setupHarness();

const index = readFileSync(new URL('../../www/index.html', import.meta.url), 'utf8');
/** The page of a host: the build of the player, without what marks the page of mPlay3r and shows its frameless window. */
const hostPage = script =>
  index
    .replace(' data-mplay3r-page', '')
    .replace(/<script>[\s\S]*?<\/script>/g, '')
    .replace(/<mplay3r-app .*<\/mplay3r-app>/, `<script type="module">${script}</script>`);

const SAVED = JSON.stringify({ volume: 0.3, savedTracks: [{ src: 'mplay3r://localhost/old', title: 'Kept', filePath: '/music/a.mp3' }] });

test('the desktop shell is not wired in the page of a host', async t => {
  harness.server.setFile('/host.html', hostPage(`document.querySelector('main').append(document.createElement('mplay3r-app'));`));
  const { page, tauri } = await harness.open(t, { path: '/host.html', tauri: true });

  const saved = page.waitForFunction(() => Object.values(localStorage).some(value => value.includes('"volume":0.4')));
  await callPlayer(page, 'setVolume', [0.4]);
  await saved;
  assert.deepEqual(tauri.calls, []);
  assert.equal(await page.locator('.mp-desktop-frameless, .--frameless').count(), 0);
});

test('a player with the bridge of the plugin uses its commands, and leaves the window to the host', async t => {
  harness.server.setFile(
    '/host.html',
    hostPage(`
      import { createTauriPluginBridge } from './build/index.esm.js';
      const player = document.createElement('mplay3r-app');
      player.platform = createTauriPluginBridge();
      document.querySelector('main').append(player);`),
  );
  const { page, tauri } = await harness.open(t, {
    path: '/host.html',
    tauri: (cmd, args) => {
      switch (cmd) {
        case 'plugin:mplay3r|get_app_info':
          return { isDesktop: true, isPortable: false };
        case 'plugin:mplay3r|load_persisted_state':
          return SAVED;
        case 'plugin:mplay3r|resolve_audio_paths':
          return args.paths.map(path => ({ path, url: `${harness.server.origin}/a.mp3`, name: 'a.mp3' }));
        case 'plugin:mplay3r|pick_audio_files':
          return [{ path: '/music/b.mp3', url: `${harness.server.origin}/b.mp3`, name: 'b.mp3' }];
        case 'plugin:mplay3r|save_persisted_state':
          return true;
        default:
          throw new Error(`Command ${cmd} not found`);
      }
    },
  });

  const restored = await waitForState(page, state => state.tracks.length === 1);
  assert.equal(restored.volume, 0.3);
  assert.equal(restored.tracks[0].filePath, '/music/a.mp3');
  assert.ok(restored.tracks[0].src.startsWith(harness.server.origin));

  await callPlayer(page, 'openFilePicker');
  await waitForState(page, state => state.tracks.length === 2);
  await tauri.waitForCall('plugin:mplay3r|save_persisted_state');
  const { json } = tauri.callsTo('plugin:mplay3r|save_persisted_state').at(-1).args;
  assert.deepEqual(
    JSON.parse(json).savedTracks.map(track => track.filePath),
    ['/music/a.mp3', '/music/b.mp3'],
  );

  const refused = tauri.calls.map(call => call.cmd).filter(cmd => !cmd.startsWith('plugin:mplay3r|') || cmd.includes('window'));
  assert.deepEqual(refused, []);
  assert.equal(await page.evaluate(() => localStorage.getItem('mplay3r:state:v1')), null);
  assert.equal(await page.locator('.mp-desktop-frameless, .--frameless, [data-tauri-drag-region], .mp-header__win-controls').count(), 0);
});
