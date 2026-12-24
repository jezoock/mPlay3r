import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  closeDesktopWindow,
  createTauriPlatformBridge,
  createTauriPluginBridge,
  getDefaultPlatformBridge,
  getDesktopAppInfo,
  getLanShareStatus,
  initDesktopRuntime,
  isDesktopRuntime,
  minimizeDesktopWindow,
  pickDesktopAudioFiles,
  pickDesktopAudioFolder,
  pickDesktopPlaylistFile,
  resetDesktopRuntime,
  resizeDesktopWindow,
  resolveDesktopAudioPaths,
  saveDesktopPlaylistFile,
  startDesktopWindowDrag,
  startLanShareServer,
  stopLanShareServer,
  toggleDesktopAlwaysOnTop,
  writeDesktopAudioTags,
} from '../src/core/desktop-bridge';
import { createDefaultPersistedState, loadPersistedState, savePersistedState } from '../src/core/storage';

const root = fileURLToPath(new URL('..', import.meta.url));
const originalWindow = (globalThis as { window?: unknown }).window;

function installMockTauri(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): void {
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: { invoke },
  };
}

function uninstallMockWindow(): void {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
}

afterEach(() => {
  resetDesktopRuntime();
  uninstallMockWindow();
});

describe('PR #6, PR #18 & PR #20 Tauri v2 desktop bridge, frameless window, LAN Share & ID3 tag writer IPC', () => {
  it('returns safe Web fallbacks when __TAURI_INTERNALS__ is absent', async () => {
    uninstallMockWindow();
    assert.equal(isDesktopRuntime(), false);
    assert.equal(initDesktopRuntime(), false);
    assert.equal(getDefaultPlatformBridge(), undefined);

    assert.deepEqual(await getDesktopAppInfo(), { isDesktop: false, isPortable: false });
    assert.equal(await pickDesktopAudioFiles(), null);
    assert.equal(await pickDesktopAudioFolder(), null);
    assert.deepEqual(await resolveDesktopAudioPaths([]), []);
    assert.equal(await resolveDesktopAudioPaths(['/music/a.flac']), null);
    assert.equal(await pickDesktopPlaylistFile(), null);
    assert.equal(await saveDesktopPlaylistFile('#EXTM3U\n'), false);
    assert.equal(
      await startLanShareServer({
        serverName: 'Test',
        port: 8765,
        bindAddress: '0.0.0.0',
        sharedFolders: ['/music'],
        pin: '123456',
        bearerToken: 'token-0123456789abcdef',
      }),
      null,
    );
    assert.equal(await stopLanShareServer(), false);
    assert.equal(await getLanShareStatus(), null);
    assert.equal(await writeDesktopAudioTags('/music/a.mp3', { title: 'Test' }), null);
    await startDesktopWindowDrag();
    await minimizeDesktopWindow();
    await closeDesktopWindow();
    assert.equal(await toggleDesktopAlwaysOnTop(), false);
    await resizeDesktopWindow(544, 420);
  });

  it('invokes every Tauri v2 IPC command with the expected arguments and wires PlatformBridge + StorageAdapter', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let persistedJson = null as string | null;

    installMockTauri(async (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'get_app_info':
          return { isDesktop: true, isPortable: true, dataDir: '/usb/mPlay3r/data', version: '0.1.0' };
        case 'pick_audio_files':
          return [{ path: '/music/01.flac', url: 'mplay3r://localhost/%2Fmusic%2F01.flac', name: '01.flac' }];
        case 'pick_audio_folder':
          return [{ path: '/music/album/02.mp3', url: 'mplay3r://localhost/%2Fmusic%2Falbum%2F02.mp3', name: '02.mp3' }];
        case 'resolve_audio_paths':
          return [{ path: '/music/saved.ogg', url: 'mplay3r://localhost/%2Fmusic%2Fsaved.ogg', name: 'saved.ogg' }];
        case 'pick_playlist_file':
          return { name: 'mix.m3u8', content: '#EXTM3U\n/music/saved.ogg\n', dir: '/music' };
        case 'save_playlist_file':
          return true;
        case 'save_persisted_state':
          persistedJson = String(args?.json ?? '');
          return true;
        case 'load_persisted_state':
          return persistedJson;
        case 'start_lan_share_server':
          return {
            running: true,
            url: 'http://192.168.1.42:8765',
            serverName: 'Studio Desktop',
            port: 8765,
            folderCount: 1,
            trackCount: 42,
          };
        case 'get_lan_share_status':
          return {
            running: true,
            url: 'http://192.168.1.42:8765',
            serverName: 'Studio Desktop',
            port: 8765,
            folderCount: 1,
            trackCount: 42,
          };
        case 'stop_lan_share_server':
          return true;
        case 'write_audio_tags':
          return {
            path: '/music/album/02.mp3',
            updatedFrames: ['TIT2', 'TPE1'],
            bytesWritten: 2048,
          };
        case 'window_start_dragging':
        case 'window_minimize':
        case 'window_close':
        case 'window_resize_to_content':
          return undefined;
        case 'window_toggle_always_on_top':
          return true;
        default:
          throw new Error(`Unexpected IPC command: ${cmd}`);
      }
    });

    assert.equal(isDesktopRuntime(), true);
    assert.equal(initDesktopRuntime(), true);

    const bridge = getDefaultPlatformBridge() ?? createTauriPlatformBridge();
    assert.equal(bridge.isDesktop(), true);

    const info = await bridge.getAppInfo();
    assert.deepEqual(info, { isDesktop: true, isPortable: true, dataDir: '/usb/mPlay3r/data', version: '0.1.0' });

    const files = await bridge.pickAudioFiles();
    assert.equal(files?.length, 1);
    assert.equal(files?.[0].name, '01.flac');

    const folderFiles = await bridge.pickAudioFolder();
    assert.equal(folderFiles?.[0].name, '02.mp3');

    assert.deepEqual(await bridge.resolveAudioPaths([]), []);
    const resolved = await bridge.resolveAudioPaths(['/music/saved.ogg']);
    assert.equal(resolved?.[0].url, 'mplay3r://localhost/%2Fmusic%2Fsaved.ogg');

    const pickedPl = await bridge.pickPlaylistFile();
    assert.equal(pickedPl?.name, 'mix.m3u8');
    assert.equal(pickedPl?.dir, '/music');

    const exported = await bridge.savePlaylistFile('#EXTM3U\n', 'portable.m3u8');
    assert.equal(exported, true);

    // Verify StorageAdapter was automatically switched to Tauri portable JSON persistence.
    const state = { ...createDefaultPersistedState(), volume: 0.42, palette: 'amber' as const };
    await savePersistedState(state);
    assert.ok(persistedJson?.includes('"amber"'));
    const restored = await loadPersistedState();
    assert.equal(restored.volume, 0.42);
    assert.equal(restored.palette, 'amber');

    // PR #18 native LAN Share & ID3 tag writer IPC commands
    const lanConfig = {
      serverName: 'Studio Desktop',
      port: 8765,
      bindAddress: '0.0.0.0',
      sharedFolders: ['/music'],
      pin: '654321',
      bearerToken: 'token-0123456789abcdef',
    };
    const started = await bridge.startLanShareServer?.(lanConfig);
    assert.equal(started?.running, true);
    assert.equal(started?.url, 'http://192.168.1.42:8765');

    const status = await bridge.getLanShareStatus?.();
    assert.equal(status?.trackCount, 42);

    const stopped = await bridge.stopLanShareServer?.();
    assert.equal(stopped, true);

    const tagRes = await bridge.writeAudioTags?.('/music/album/02.mp3', {
      title: 'Voyager',
      artist: 'Daft Punk',
    });
    assert.deepEqual(tagRes?.updatedFrames, ['TIT2', 'TPE1']);

    // Frameless Winamp-style window IPC commands
    await bridge.startWindowDrag?.();
    await bridge.minimizeWindow?.();
    assert.equal(await bridge.toggleAlwaysOnTop?.(), true);
    await bridge.resizeWindowToContent?.(544, 380);
    await bridge.closeWindow?.();

    const invokedNames = calls.map(c => c.cmd);
    assert.deepEqual(invokedNames, [
      'get_app_info',
      'pick_audio_files',
      'pick_audio_folder',
      'resolve_audio_paths',
      'pick_playlist_file',
      'save_playlist_file',
      'save_persisted_state',
      'load_persisted_state',
      'start_lan_share_server',
      'get_lan_share_status',
      'stop_lan_share_server',
      'write_audio_tags',
      'window_start_dragging',
      'window_minimize',
      'window_toggle_always_on_top',
      'window_resize_to_content',
      'window_close',
    ]);
    assert.deepEqual(calls[3].args, { paths: ['/music/saved.ogg'] });
    assert.deepEqual(calls[5].args, { content: '#EXTM3U\n', defaultName: 'portable.m3u8' });
    assert.deepEqual(calls[8].args, { config: lanConfig });
    assert.deepEqual(calls[11].args, {
      path: '/music/album/02.mp3',
      tags: { title: 'Voyager', artist: 'Daft Punk' },
    });
    assert.deepEqual(calls[15].args, { width: 544, height: 380 });
  });

  it('gives another application the commands of the plugin, with the permission each one needs and without the window', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    installMockTauri(async (cmd, args) => {
      calls.push({ cmd, args });
      return null;
    });
    const bridge = createTauriPluginBridge();
    assert.equal(bridge.isDesktop(), true);

    const used = async (task: () => Promise<unknown> | undefined) => {
      const start = calls.length;
      await task();
      return calls.slice(start).map(({ cmd }) => cmd.replace(/^plugin:mplay3r\|/, ''));
    };
    const player = [
      ...(await used(() => bridge.getAppInfo())),
      ...(await used(() => bridge.pickAudioFiles())),
      ...(await used(() => bridge.pickAudioFolder())),
      ...(await used(() => bridge.resolveAudioPaths(['/a.mp3']))),
      ...(await used(() => bridge.pickPlaylistFile())),
      ...(await used(() => bridge.savePlaylistFile('#EXTM3U\n'))),
      ...(await used(() => bridge.storage?.load())),
      ...(await used(() => bridge.storage?.save('{}'))),
    ];
    const lanConfig = { serverName: 'A', port: 0, bindAddress: '', sharedFolders: [], pin: '123456', bearerToken: 'token' };
    const lan = [
      ...(await used(() => bridge.startLanShareServer?.(lanConfig))),
      ...(await used(() => bridge.stopLanShareServer?.())),
      ...(await used(() => bridge.getLanShareStatus?.())),
    ];
    const tags = await used(() => bridge.writeAudioTags?.('/a.mp3', { title: 'New' }));
    assert.deepEqual(await used(() => bridge.resolveAudioPaths([])), []);

    assert.ok(calls.every(({ cmd }) => cmd.startsWith('plugin:mplay3r|')));
    assert.deepEqual(
      calls.filter(({ args }) => args).map(({ args }) => args),
      [
        { paths: ['/a.mp3'] },
        { content: '#EXTM3U\n', defaultName: 'playlist.m3u8' },
        { json: '{}' },
        { config: lanConfig },
        { path: '/a.mp3', tags: { title: 'New' } },
      ],
    );
    for (const name of ['startWindowDrag', 'minimizeWindow', 'closeWindow', 'toggleAlwaysOnTop', 'resizeWindowToContent'] as const) {
      assert.equal(bridge[name], undefined, name);
    }

    const toml = fs.readFileSync(path.join(root, 'src-tauri/plugin/permissions/default.toml'), 'utf8');
    const strings = (list?: string) => [...(list ?? '').matchAll(/"([^"]+)"/g)].map(([, value]) => value);
    const [defaults, ...permissions] = toml.split('[[permission]]');
    const allowed = Object.fromEntries(
      permissions.map(text => [/identifier = "([^"]+)"/.exec(text)?.[1], strings(/commands\.allow = \[([^\]]*)\]/.exec(text)?.[1])]),
    );
    // LAN sharing opens a port and tags change files: the application chooses to give them.
    assert.deepEqual(strings(/permissions = \[([^\]]*)\]/.exec(defaults)?.[1]), ['allow-player']);
    assert.deepEqual(allowed, { 'allow-player': player, 'allow-lan-sharing': lan, 'allow-write-tags': tags });
  });

  it('ships valid frameless transparent Tauri v2 configuration, least-privilege capabilities, icons, and size-optimized Cargo profile', () => {
    const tauriDir = path.join(root, 'src-tauri');
    const conf = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8')) as {
      productName: string;
      build: { frontendDist: string };
      app: {
        macOSPrivateApi?: boolean;
        windows: Array<{ decorations?: boolean; transparent?: boolean; shadow?: boolean }>;
        security: { csp: string };
      };
      bundle: { icon: string[] };
    };

    assert.equal(conf.productName, 'mPlay3r');
    assert.equal(conf.build.frontendDist, '../www');
    assert.equal(conf.app.macOSPrivateApi, true);
    assert.equal(conf.app.windows[0]?.decorations, false, 'Standalone window must be frameless (decorations: false)');
    assert.equal(conf.app.windows[0]?.transparent, true, 'Standalone window must be transparent so the player IS the window');
    assert.equal(conf.app.windows[0]?.shadow, false);
    assert.ok(conf.app.security.csp.includes('mplay3r:'), 'CSP must allow mplay3r:// custom audio protocol');
    assert.ok(conf.app.security.csp.includes("script-src 'self' blob:"), 'CSP must allow SHA-256 verified blob: plugin modules');
    for (const iconRel of conf.bundle.icon) {
      const full = path.join(tauriDir, iconRel);
      assert.ok(fs.existsSync(full) && fs.statSync(full).size > 0, `Missing Tauri icon: src-tauri/${iconRel}`);
    }

    const cap = JSON.parse(fs.readFileSync(path.join(tauriDir, 'capabilities', 'default.json'), 'utf8')) as {
      windows: string[];
      permissions: string[];
    };
    assert.deepEqual(cap.windows, ['main']);
    // Any plugin of the page has these permissions too. Windows and files go through the commands of the application, which
    // need none; Tauri itself starts the drag of `data-tauri-drag-region`.
    assert.deepEqual(cap.permissions, ['core:default', 'core:window:allow-start-dragging']);

    const cargoToml = fs.readFileSync(path.join(tauriDir, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /macos-private-api/, 'Cargo.toml must enable macos-private-api for transparent macOS windows');
    assert.match(cargoToml, /opt-level\s*=\s*"s"/, 'Release profile must optimize for minimal binary size');
    assert.match(cargoToml, /lto\s*=\s*true/, 'Release profile must enable LTO');
    assert.match(cargoToml, /strip\s*=\s*true/, 'Release profile must strip debug symbols');
  });
});
