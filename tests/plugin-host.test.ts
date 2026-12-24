import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EQUALIZER_STATE } from '../src/core/constants';
import type { PlayerSnapshot, Track } from '../src/core/types';
import {
  compareSemver,
  createMemoryPluginStorage,
  isCoreVersionCompatible,
  loadPluginRegistry,
  PluginHost,
  PluginPermissionError,
  PluginValidationError,
  sha256Hex,
  validatePluginManifest,
} from '../src/plugins';
import type {
  MPlay3rPlugin,
  PluginBundle,
  PluginBundleBackend,
  PluginContext,
  PluginEventMap,
  PluginHostAdapter,
  PluginManifest,
  RadioProvider,
} from '../src/plugins';

const root = fileURLToPath(new URL('..', import.meta.url));

function createSnapshot(): PlayerSnapshot {
  return {
    status: 'stopped',
    currentTrack: null,
    currentIndex: -1,
    tracks: [],
    currentTime: 0,
    duration: 0,
    buffered: 0,
    volume: 0.85,
    muted: false,
    balance: 0,
    shuffle: false,
    repeat: 'off',
    showRemaining: false,
    equalizer: { ...DEFAULT_EQUALIZER_STATE, bands: [...DEFAULT_EQUALIZER_STATE.bands] },
    palette: 'obsidian',
    showEqualizer: false,
    showPlaylist: true,
    compact: false,
  };
}

function createMockAdapter(overrides: Partial<PluginHostAdapter> = {}): {
  adapter: PluginHostAdapter;
  calls: string[];
  patchedMeta: Array<{ trackId: string; title?: string }>;
  notifications: string[];
} {
  const calls: string[] = [];
  const patchedMeta: Array<{ trackId: string; title?: string }> = [];
  const notifications: string[] = [];
  const snapshot = createSnapshot();

  const adapter: PluginHostAdapter = {
    coreVersion: '0.1.0',
    getPlayerTarget: () => '#mplay3r',
    getState: () => snapshot,
    playback: {
      play: async () => void calls.push('play'),
      pause: async () => void calls.push('pause'),
      togglePlay: async () => void calls.push('togglePlay'),
      stop: async () => void calls.push('stop'),
      next: async () => void calls.push('next'),
      previous: async () => void calls.push('previous'),
      seek: async seconds => void calls.push(`seek:${seconds}`),
      setVolume: async vol => void calls.push(`volume:${vol}`),
      getStatus: () => snapshot.status,
    },
    playlist: {
      addTracks: async inputs => {
        calls.push(`addTracks:${inputs.length}`);
        return inputs.map((input, idx) => ({ id: `t-${idx}`, src: input.src, title: input.title || 'Track' })) as Track[];
      },
      removeTrack: async id => void calls.push(`removeTrack:${id}`),
      clearPlaylist: async () => void calls.push('clearPlaylist'),
    },
    updateTrackMetadata: async (trackId, patch) => {
      patchedMeta.push({ trackId, title: patch.title });
      return true;
    },
    getAudioAnalyser: async () => ({ fftSize: 2048 }) as unknown as AnalyserNode,
    getAudioContext: async () => ({ sampleRate: 48000 }) as unknown as AudioContext,
    notify: async message => void notifications.push(message),
    fetcher: (async url => ({ ok: true, status: 200, url: String(url) }) as unknown as Response) as typeof fetch,
    ...overrides,
  };

  return { adapter, calls, patchedMeta, notifications };
}

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'mplay3r.demo',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'Unit test plugin',
    category: 'source',
    permissions: [],
    minCoreVersion: '0.1.0',
    ...overrides,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

const settle = () => new Promise(done => setTimeout(done, 5));

/** Bundles kept in memory, with a readable content. */
function createMemoryBundles(): PluginBundleBackend & { saved: Map<string, PluginBundle> } {
  const saved = new Map<string, PluginBundle>();
  return {
    saved,
    get: async (id, sha256) => saved.get(`${id}@${sha256}`),
    put: async bundle => void saved.set(`${bundle.id}@${bundle.sha256}`, bundle),
    remove: async (id, exceptSha256) => {
      for (const [key, bundle] of saved) {
        if (bundle.id === id && bundle.sha256 !== exceptSha256) {
          saved.delete(key);
        }
      }
    },
  };
}

/** A plugin that registers one of everything, waits for `gate`, and counts what happens to it. */
function createSlowPlugin(gate: Promise<void>, overrides: Partial<PluginManifest> = {}) {
  const seen = { activations: 0, deactivations: 0, events: 0, ctx: undefined as PluginContext | undefined };
  const register = (ctx: PluginContext, id: string) => {
    ctx.on('paletteChange', () => (seen.events += 1));
    ctx.registerSlot({ id, slot: 'panel', mount: () => undefined });
    ctx.registerTheme({ id, name: id });
    ctx.registerProvider('radio', { id, name: id, searchStations: async () => [] });
  };
  const plugin: MPlay3rPlugin = {
    manifest: makeManifest({ id: 'mplay3r.slow', permissions: ['ui-slot', 'theme'], ...overrides }),
    async activate(ctx) {
      seen.activations += 1;
      seen.ctx = ctx;
      register(ctx, 'early');
      await gate;
      register(ctx, 'late');
    },
    deactivate() {
      seen.deactivations += 1;
    },
  };
  return { plugin, seen };
}

function assertNothingRegistered(host: PluginHost) {
  assert.deepEqual([host.getSlots(), host.getThemes(), host.getProviders('radio'), host.getActiveTheme()], [[], [], [], null]);
}

describe('PR #7 Plugin SDK & permission-checked PluginHost', () => {
  describe('manifest validation & semver compatibility', () => {
    it('validates well-formed manifests and deduplicates permissions', () => {
      const result = validatePluginManifest({
        id: 'mplay3r.radio-freebox',
        name: 'Freebox Radio Provider',
        version: '1.2.3',
        description: 'Provides Freebox multiposte radio streams',
        category: 'source',
        permissions: ['network', 'network', 'ui-slot'],
        minCoreVersion: '0.1.0',
        sha256: 'a'.repeat(64),
        sizeBytes: 4096,
      });

      assert.equal(result.valid, true);
      assert.ok(result.manifest);
      assert.deepEqual(result.manifest.permissions, ['network', 'ui-slot']);
      assert.equal(result.manifest.sha256, 'a'.repeat(64));
    });

    it('rejects malformed ids, unknown categories/permissions, invalid sha256, and incompatible minCoreVersion', () => {
      const invalid = validatePluginManifest({
        id: 'INVALID ID!',
        name: '',
        version: 'not-semver',
        description: '',
        category: 'unknown',
        permissions: ['root-shell'],
        sha256: 'deadbeef',
        sizeBytes: -10,
      });
      assert.equal(invalid.valid, false);
      assert.ok(invalid.errors.length >= 6);

      assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
      assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
      assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
      assert.equal(isCoreVersionCompatible('0.1.0', '0.1.0'), true);
      assert.equal(isCoreVersionCompatible('0.2.0', '0.1.0'), false);
    });
  });

  describe('lifecycle, automatic cleanup & provider registry', () => {
    it('runs install -> enable -> disable -> uninstall and auto-cleans listeners, slots, themes, and providers', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const events: string[] = [];
      let deactivated = 0;

      const freeboxProvider: RadioProvider = {
        id: 'freebox-multiposte',
        name: 'Freebox Radios',
        async searchStations() {
          return [
            {
              id: 'fip',
              name: 'FIP',
              streamUrl: 'https://stream.radiofrance.fr/fip/fip.m3u8',
              providerId: 'freebox-multiposte',
              isLive: true,
            },
          ];
        },
      };

      const plugin: MPlay3rPlugin = {
        manifest: makeManifest({
          id: 'mplay3r.radio-freebox',
          category: 'source',
          permissions: ['ui-slot', 'theme'],
        }),
        activate(ctx) {
          assert.equal(ctx.playerTarget, '#mplay3r');
          ctx.on('trackChange', ({ index }) => events.push(`track:${index}`));
          ctx.registerSlot({ id: 'radio-panel', slot: 'panel', title: 'Radios', mount: () => undefined });
          ctx.registerTheme({ id: 'retro', name: 'Retro CSS', css: '.mp-app { --mp-border: red; }' });
          ctx.registerProvider('radio', freeboxProvider);
        },
        deactivate() {
          deactivated += 1;
        },
      };

      const installed = await host.install(plugin);
      assert.equal(installed.status, 'active');
      assert.equal(host.getSlots('panel').length, 1);
      assert.equal(host.getActiveTheme()?.id, 'retro');
      assert.equal(host.getProviders('radio').length, 1);

      host.emitPlayerEvent('trackChange', { track: null, index: 2 });
      assert.deepEqual(events, ['track:2']);

      // Rejects duplicate installation of the same plugin id.
      await assert.rejects(() => host.install(plugin), PluginValidationError);

      // Disabling invokes deactivate() and releases EVERY resource even without manual cleanup.
      const disabled = await host.disable('mplay3r.radio-freebox');
      assert.equal(disabled.status, 'disabled');
      assert.equal(deactivated, 1);
      assert.equal(host.getSlots().length, 0);
      assert.equal(host.getActiveTheme(), null);
      assert.equal(host.getProviders('radio').length, 0);

      host.emitPlayerEvent('trackChange', { track: null, index: 3 });
      assert.deepEqual(events, ['track:2'], 'Listener must not fire after plugin disable');

      assert.equal(await host.uninstall('mplay3r.radio-freebox'), true);
      assert.equal(host.getPlugins().length, 0);
    });

    it('rejects plugins requiring a newer mPlay3r core version', async () => {
      const { adapter } = createMockAdapter({ coreVersion: '0.1.0' });
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const futurePlugin: MPlay3rPlugin = {
        manifest: makeManifest({ id: 'mplay3r.future', minCoreVersion: '2.0.0' }),
        activate() {},
      };
      await assert.rejects(() => host.install(futurePlugin), PluginValidationError);
    });
  });

  describe('strict least-privilege permission gating', () => {
    it('throws PluginPermissionError for every undeclared capability', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      let capturedCtx: Parameters<MPlay3rPlugin['activate']>[0] | undefined;

      await host.install({
        manifest: makeManifest({ id: 'mplay3r.restricted', permissions: [] }),
        activate(ctx) {
          capturedCtx = ctx;
        },
      });

      assert.ok(capturedCtx);
      await assert.rejects(
        () => capturedCtx!.playback.play(),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'playback-control',
      );
      await assert.rejects(
        () => capturedCtx!.playlist.addTracks([{ src: '/a.mp3' }]),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'playlist-write',
      );
      await assert.rejects(
        () => capturedCtx!.updateTrackMetadata('t1', { title: 'New' }),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'track-metadata',
      );
      await assert.rejects(
        () => capturedCtx!.getAudioAnalyser(),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'audio-analyser',
      );
      await assert.rejects(
        () => capturedCtx!.getAudioContext(),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'audio-context',
      );
      await assert.rejects(
        () => capturedCtx!.fetch('https://example.com'),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'network',
      );
      assert.throws(
        () => capturedCtx!.registerSlot({ id: 'x', slot: 'panel', mount: () => undefined }),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'ui-slot',
      );
      assert.throws(
        () => capturedCtx!.registerTheme({ id: 'x', name: 'X' }),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'theme',
      );
      await assert.rejects(
        () => capturedCtx!.storage.set('k', 1),
        (err: unknown) => err instanceof PluginPermissionError && err.permission === 'storage',
      );
    });

    it('grants exact declared capabilities and executes them through the host adapter', async () => {
      const { adapter, calls, patchedMeta } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      let analyserFft = 0;
      let sampleRate = 0;
      let fetchOk = false;

      await host.install({
        manifest: makeManifest({
          id: 'mplay3r.full',
          category: 'visualizer',
          permissions: ['playback-control', 'playlist-write', 'track-metadata', 'audio-analyser', 'audio-context', 'network'],
        }),
        async activate(ctx) {
          await ctx.playback.play();
          await ctx.playback.seek(12);
          await ctx.playlist.addTracks([{ src: 'https://radio.example/live.mp3', title: 'Live' }]);
          await ctx.updateTrackMetadata('t-0', { title: 'ICY Live Title' });
          analyserFft = (await ctx.getAudioAnalyser())?.fftSize ?? 0;
          sampleRate = (await ctx.getAudioContext())?.sampleRate ?? 0;
          fetchOk = (await ctx.fetch('https://api.example/stations')).ok;
        },
      });

      assert.deepEqual(calls, ['play', 'seek:12', 'addTracks:1']);
      assert.deepEqual(patchedMeta, [{ trackId: 't-0', title: 'ICY Live Title' }]);
      assert.equal(analyserFft, 2048);
      assert.equal(sampleRate, 48000);
      assert.equal(fetchOk, true);
    });
  });

  describe('error isolation & persisted state', () => {
    it('isolates activate, event listener, and deactivate errors without affecting sibling plugins', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const healthyEvents: string[] = [];

      // 1. Failing activate() rolls back partial UI slot and sets status = 'error'.
      const brokenRecord = await host.install({
        manifest: makeManifest({ id: 'mplay3r.broken-activate', permissions: ['ui-slot'] }),
        activate(ctx) {
          ctx.registerSlot({ id: 'leaked', slot: 'visualizer', mount: () => undefined });
          throw new Error('boom during activate');
        },
      });
      assert.equal(brokenRecord.status, 'error');
      assert.equal(brokenRecord.enabled, false);
      assert.equal(brokenRecord.lastError, 'boom during activate');
      assert.equal(host.getSlots('visualizer').length, 0, 'Partial registrations must be rolled back');

      // 2. Throwing event listener in plugin A must not prevent plugin B from receiving the event.
      await host.install({
        manifest: makeManifest({ id: 'mplay3r.throw-listener' }),
        activate(ctx) {
          ctx.on('paletteChange', () => {
            throw new Error('listener exploded');
          });
        },
        deactivate() {
          throw new Error('deactivate exploded');
        },
      });
      await host.install({
        manifest: makeManifest({ id: 'mplay3r.healthy' }),
        activate(ctx) {
          ctx.on('paletteChange', ({ palette }) => healthyEvents.push(palette));
        },
      });

      assert.doesNotThrow(() => host.emitPlayerEvent('paletteChange', { palette: 'emerald' }));
      assert.deepEqual(healthyEvents, ['emerald']);
      assert.equal(host.getPlugin('mplay3r.throw-listener')?.lastError, 'listener exploded');

      // 3. Throwing deactivate() still transitions cleanly to disabled.
      const disabled = await host.disable('mplay3r.throw-listener');
      assert.equal(disabled.status, 'disabled');
    });

    it('persists enabled/disabled state across host restarts and isolates per-plugin storage namespaces', async () => {
      const backend = createMemoryPluginStorage();
      const { adapter } = createMockAdapter();
      const host1 = new PluginHost(adapter, backend);

      let storageA!: Parameters<MPlay3rPlugin['activate']>[0]['storage'];
      let storageB!: Parameters<MPlay3rPlugin['activate']>[0]['storage'];

      const pluginA: MPlay3rPlugin = {
        manifest: makeManifest({ id: 'mplay3r.plugin-a', permissions: ['storage'] }),
        activate(ctx) {
          storageA = ctx.storage;
        },
      };
      const pluginB: MPlay3rPlugin = {
        manifest: makeManifest({ id: 'mplay3r.plugin-b', permissions: ['storage'] }),
        activate(ctx) {
          storageB = ctx.storage;
        },
      };

      await host1.install(pluginA);
      await host1.install(pluginB);
      await storageA.set('favorites', ['FIP']);
      await storageB.set('favorites', ['Nova']);

      assert.deepEqual(await storageA.get('favorites'), ['FIP']);
      assert.deepEqual(await storageB.get('favorites'), ['Nova']);
      await storageA.clear();
      assert.equal(await storageA.get('favorites'), null);
      assert.deepEqual(await storageB.get('favorites'), ['Nova'], 'Clearing plugin A storage must never touch plugin B');

      // Disable pluginA, then create a fresh PluginHost sharing the same persisted backend.
      await host1.disable('mplay3r.plugin-a');

      let reactivatedA = false;
      let reactivatedB = false;
      const host2 = new PluginHost(adapter, backend);
      const recA = await host2.install({
        manifest: pluginA.manifest,
        activate() {
          reactivatedA = true;
        },
      });
      const recB = await host2.install({
        manifest: pluginB.manifest,
        activate() {
          reactivatedB = true;
        },
      });

      assert.equal(recA.status, 'disabled');
      assert.equal(reactivatedA, false, 'Previously disabled plugin must remain disabled across restart');
      assert.equal(recB.status, 'active');
      assert.equal(reactivatedB, true);
    });
  });

  describe('operations on one plugin, one after the other', () => {
    it('activates a plugin once when it is enabled twice at the same time', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const gate = deferred();
      const { plugin, seen } = createSlowPlugin(gate.promise);
      await host.install(plugin, { enable: false });

      const both = Promise.all([host.enable('mplay3r.slow'), host.enable('mplay3r.slow')]);
      await settle();
      gate.resolve();
      assert.deepEqual(
        (await both).map(record => record.status),
        ['active', 'active'],
      );
      assert.equal(seen.activations, 1);
      host.emitPlayerEvent('paletteChange', { palette: 'sand' });
      assert.equal(seen.events, 2);
    });

    it('installs only one of two plugins given with the same id at the same time', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const { plugin, seen } = createSlowPlugin(Promise.resolve());
      const results = await Promise.allSettled([host.install(plugin), host.install(plugin)]);
      assert.deepEqual(
        results.map(result => result.status),
        ['fulfilled', 'rejected'],
      );
      assert.equal(seen.activations, 1);
    });

    it('cancels an activation that ends after destroy(), and refuses new plugins', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const host = new PluginHost(adapter, backend);
      const gate = deferred();
      const { plugin, seen } = createSlowPlugin(gate.promise);
      await host.install(plugin, { enable: false });
      const enabling = host.enable('mplay3r.slow');
      await settle();
      assert.equal(seen.activations, 1);

      await host.destroy();
      assertNothingRegistered(host);
      gate.resolve();
      await enabling;
      await settle();
      assertNothingRegistered(host);
      host.emitPlayerEvent('paletteChange', { palette: 'sand' });
      assert.deepEqual([seen.events, seen.deactivations], [0, 1]);
      assert.equal(host.getPlugin('mplay3r.slow')?.status, 'disabled');
      await assert.rejects(() => host.install({ ...plugin, manifest: makeManifest({ id: 'mplay3r.other' }) }), /left the page/);
      await assert.rejects(() => host.enable('mplay3r.slow'), /left the page/);
    });

    it('does not activate a plugin whose operation was still waiting at destroy()', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const { plugin, seen } = createSlowPlugin(Promise.resolve());
      const installing = host.install(plugin);
      await host.destroy();
      await installing;
      await settle();
      assert.equal(seen.activations, 0);
    });

    it('disables, enables again and removes a plugin without waiting for a stuck activation', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const host = new PluginHost(adapter, backend);
      const gate = deferred();
      const { plugin, seen } = createSlowPlugin(gate.promise);
      void host.install(plugin);
      await settle();

      assert.equal((await host.disable('mplay3r.slow')).status, 'disabled');
      assertNothingRegistered(host);
      const again = host.enable('mplay3r.slow');
      await settle();
      assert.equal(seen.activations, 1, 'the first activation must end before the second one starts');
      gate.resolve();
      assert.equal((await again).status, 'active');
      // The cancelled activation was undone before the new one, not after it.
      assert.deepEqual([seen.activations, seen.deactivations, host.getSlots().length], [2, 1, 2]);

      const { plugin: stuck } = createSlowPlugin(new Promise(() => undefined), { id: 'mplay3r.stuck' });
      void host.install(stuck);
      await settle();
      assert.equal(await host.uninstall('mplay3r.stuck'), true);
      assert.deepEqual(Object.keys(await loadPluginRegistry(backend)), ['mplay3r.slow']);
    });

    it('ignores what a stopped plugin registers afterwards', async () => {
      const { adapter } = createMockAdapter();
      const host = new PluginHost(adapter, createMemoryPluginStorage());
      const { plugin, seen } = createSlowPlugin(Promise.resolve());
      await host.install(plugin);
      await host.disable('mplay3r.slow');
      seen.ctx!.registerSlot({ id: 'zombie', slot: 'panel', mount: () => undefined })();
      seen.ctx!.registerTheme({ id: 'zombie', name: 'zombie' })();
      seen.ctx!.on('paletteChange', () => (seen.events += 1));
      assertNothingRegistered(host);
      host.emitPlayerEvent('paletteChange', { palette: 'sand' });
      assert.equal(seen.events, 0);
    });
  });

  describe('saved state and code', () => {
    it('tells a failure from a choice of the user in the registry, and tries again at the next start', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      let online = false;
      const plugin: MPlay3rPlugin = {
        manifest: makeManifest(),
        activate() {
          if (!online) throw new Error('offline');
        },
      };
      const host = new PluginHost(adapter, backend);
      const failed = await host.install(plugin);
      assert.deepEqual([failed.status, failed.enabled], ['error', false]);
      const saved = async () => (await loadPluginRegistry(backend))['mplay3r.demo'];
      assert.deepEqual([(await saved()).enabled, (await saved()).error], [true, 'offline']);

      online = true;
      assert.equal((await new PluginHost(adapter, backend).install(plugin)).status, 'active');
      assert.equal((await saved()).error, undefined);

      await host.disable('mplay3r.demo');
      assert.deepEqual([(await saved()).enabled, (await saved()).error], [false, undefined]);
      assert.equal((await new PluginHost(adapter, backend).install(plugin)).status, 'disabled');
    });

    it('reads the registries of previous versions', async () => {
      const backend = createMemoryPluginStorage();
      await backend.setItem('registry', JSON.stringify({ old: { enabled: false, version: '1.0.0' }, bad: null, worse: { version: 1 } }));
      assert.deepEqual(await loadPluginRegistry(backend), { old: { enabled: false, version: '1.0.0' } });

      const { adapter, notifications } = createMockAdapter();
      const host = new PluginHost(adapter, backend, { bundles: createMemoryBundles() });
      await host.restore();
      assert.equal(host.getPlugin('old')?.status, 'disabled');
      const enabled = await host.enable('old');
      assert.equal(enabled.status, 'error');
      assert.match(enabled.lastError ?? '', /install it again/);
      assert.deepEqual(notifications, []);
    });

    it('keeps the interface chosen by the user, whatever a plugin asks while it starts', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const bundles = createMemoryBundles();
      const theme = (id: string, startWith?: (host: PluginHost) => string | null) => (host: PluginHost) => ({
        manifest: makeManifest({ id, permissions: ['theme'] }),
        async activate(ctx: PluginContext) {
          ctx.registerTheme({ id: 'x', name: id });
          await settle();
          if (startWith) {
            host.setActiveTheme(startWith(host));
          }
        },
      });
      const plugins = [theme('one', () => 'one:x'), theme('two'), theme('three', () => null)];
      /** A start of the player, on a page which provides these plugins. */
      const start = async () => {
        const host = new PluginHost(adapter, backend, { bundles });
        for (const plugin of plugins) {
          await host.install(plugin(host));
        }
        return host;
      };
      const active = (host: PluginHost) => host.getActiveTheme()?.key ?? null;

      // Nothing chosen yet: the plugins decide, and it is not kept.
      let host = await start();
      assert.deepEqual([active(host), await backend.getItem('theme')], [null, null]);
      host.chooseTheme('two:x');
      host = await start();
      assert.equal(active(host), 'two:x');
      host.setActiveTheme('missing:x');
      assert.equal(active(host), 'two:x');
      // Once started, a plugin speaks for the user who clicks in it.
      host.setActiveTheme(null);
      host = await start();
      assert.equal(active(host), null);

      host.chooseTheme('two:x');
      await host.disable('two');
      assert.equal(active(host), null);
      host = await start();
      assert.equal(active(host), null, 'no other theme takes the place of the missing one');
      await host.enable('two');
      assert.equal(active(host), 'two:x');

      // Installed by the user, a theme is displayed and kept; updated, it does not come back by itself.
      const source = { origin: 'local' as const, bytes: new TextEncoder().encode('// code') };
      await host.install(theme('four')(host), { source });
      assert.deepEqual([active(host), await backend.getItem('theme')], ['four:x', '"four:x"']);
      host.chooseTheme(null);
      await host.install(theme('four')(host), { source, replace: true });
      assert.equal(active(host), null);
    });

    it('ignores a damaged choice of interface', async () => {
      const { adapter } = createMockAdapter();
      for (const saved of ['{', '{}', '12']) {
        const backend = createMemoryPluginStorage();
        await backend.setItem('theme', saved);
        const host = new PluginHost(adapter, backend);
        await host.install({
          manifest: makeManifest({ permissions: ['theme'] }),
          activate: ctx => void ctx.registerTheme({ id: 'x', name: 'X' }),
        });
        assert.equal(host.getActiveTheme()?.id, 'x', saved);
      }
    });

    it('two hosts sharing the storage do not lose the changes of each other', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const hosts = [new PluginHost(adapter, backend), new PluginHost(adapter, backend)];
      const plugin = (id: string): MPlay3rPlugin => ({ manifest: makeManifest({ id }), activate() {} });
      await Promise.all(hosts.flatMap((host, i) => ['a', 'b', 'c'].map(name => host.install(plugin(`${name}${i}`)))));
      await Promise.all([hosts[0].disable('a0'), hosts[1].uninstall('b1')]);
      const registry = await loadPluginRegistry(backend);
      assert.deepEqual(Object.keys(registry).sort(), ['a0', 'a1', 'b0', 'c0', 'c1']);
      assert.equal(registry.a0.enabled, false);
    });

    it('saves the code of a plugin only when it is given, with its digest, and removes it with the plugin', async () => {
      const { adapter } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const bundles = createMemoryBundles();
      const host = new PluginHost(adapter, backend, { bundles });
      const bytes = new TextEncoder().encode('// code');
      const sha256 = await sha256Hex(bytes);
      const plugin = (id: string): MPlay3rPlugin => ({ manifest: makeManifest({ id }), activate() {} });
      await host.install(plugin('from-page'));
      await host.install(plugin('from-file'), { source: { origin: 'local', bytes } });

      assert.deepEqual(
        Array.from(bundles.saved.values(), ({ id, version, sha256: digest, origin }) => ({ id, version, digest, origin })),
        [{ id: 'from-file', version: '1.0.0', digest: sha256, origin: 'local' }],
      );
      const registry = await loadPluginRegistry(backend);
      assert.deepEqual([registry['from-page'].origin, registry['from-page'].sha256], ['host', undefined]);
      assert.deepEqual([registry['from-file'].origin, registry['from-file'].sha256], ['local', sha256]);

      await host.uninstall('from-file');
      assert.equal(bundles.saved.size, 0);
      assert.deepEqual(Object.keys(await loadPluginRegistry(backend)), ['from-page']);
    });

    it('refuses modified code before loading it, and gives way to a plugin of the page', async () => {
      const { adapter, notifications } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const bundles = createMemoryBundles();
      const plugin: MPlay3rPlugin = { manifest: makeManifest(), activate() {} };
      const source = { origin: 'local' as const, bytes: new TextEncoder().encode('// code') };
      await new PluginHost(adapter, backend, { bundles }).install(plugin, { source });
      for (const bundle of bundles.saved.values()) {
        bundle.bytes = new TextEncoder().encode('// evil');
      }

      const host = new PluginHost(adapter, backend, { bundles });
      await Promise.all([host.restore(), host.restore()]);
      assert.equal(host.getPlugin('mplay3r.demo')?.status, 'error');
      assert.match(host.getPlugin('mplay3r.demo')?.lastError ?? '', /integrity mismatch/);
      assert.equal(notifications.length, 1);

      assert.equal((await host.install(plugin)).status, 'active');
      await assert.rejects(() => host.install(plugin), PluginValidationError);
      assert.equal((await loadPluginRegistry(backend))['mplay3r.demo'].origin, 'local', 'the saved copy stays for the day the page stops');
    });

    it('works for the session when the code cannot be saved, and says so', async () => {
      const { adapter, notifications } = createMockAdapter();
      const backend = createMemoryPluginStorage();
      const bundles = createMemoryBundles();
      bundles.put = async () => {
        throw new Error('disk full');
      };
      const host = new PluginHost(adapter, backend, { bundles });
      const source = { origin: 'local' as const, bytes: new Uint8Array([1]) };
      assert.equal((await host.install({ manifest: makeManifest(), activate() {} }, { source })).status, 'active');
      await settle();
      assert.match(notifications.join(), /will not be kept .*disk full/);
      await host.disable('mplay3r.demo');
      assert.deepEqual(await loadPluginRegistry(backend), {});
    });
  });

  describe('<mplay3r-app> plugin slots & ds-trigger host integration', () => {
    it('gates playback.setPlaybackRate behind playback-control permission and forwards to host adapter', async () => {
      let hostRate = 1;
      const { adapter } = createMockAdapter();
      adapter.playback.setPlaybackRate = async r => {
        hostRate = r;
      };
      adapter.playback.getPlaybackRate = () => hostRate;

      const host = new PluginHost(adapter, createMemoryPluginStorage());

      let allowedCtxRate = 1;
      await host.install({
        manifest: makeManifest({ id: 'mplay3r.podcast-speed', permissions: ['playback-control'] }),
        async activate(ctx) {
          await ctx.playback.setPlaybackRate?.(1.5);
          allowedCtxRate = ctx.playback.getPlaybackRate?.() ?? 1;
        },
      });
      assert.equal(hostRate, 1.5);
      assert.equal(allowedCtxRate, 1.5);

      let deniedErr: unknown = null;
      await host.install({
        manifest: makeManifest({ id: 'mplay3r.no-speed-perm', permissions: [] }),
        async activate(ctx) {
          try {
            await ctx.playback.setPlaybackRate?.(2);
          } catch (err) {
            deniedErr = err;
          }
        },
      });
      assert.ok(deniedErr instanceof PluginPermissionError);
      assert.equal(hostRate, 1.5);
    });

    it('exposes plugin lifecycle methods, setPlaybackRate, and UI slot regions on mplay3r-app', () => {
      const appSource = fs.readFileSync(path.join(root, 'src', 'components', 'mplay3r-app', 'mplay3r-app.tsx'), 'utf8');
      for (const method of [
        'setPlaybackRate',
        'getPluginHost',
        'registerPlugin',
        'enablePlugin',
        'disablePlugin',
        'uninstallPlugin',
        'togglePluginPanel',
        'updateTrackMetadata',
      ]) {
        assert.match(appSource, new RegExp(`@Method\\(\\)\\s+async\\s+${method}\\s*\\(`), `Missing @Method() ${method} on MPlay3rApp`);
      }
      assert.ok(appSource.includes('mp-slot --visualizer'), 'Missing visualizer UI slot in mplay3r-app');
      assert.ok(appSource.includes('mp-slot --track-info'), 'Missing track-info UI slot in mplay3r-app');
      assert.ok(appSource.includes('mp-slot --panel'), 'Missing panel UI slot in mplay3r-app');
      assert.ok(appSource.includes('mp-slot --theme-root'), 'Missing theme-root UI slot in mplay3r-app');
    });
  });
});

describe('Local paths, given only to plugins with track-metadata', () => {
  const HIDDEN = ['/home/ada/Music/a.mp3', 'blob:https://player.example/1', '127.0.0.1', 'mplay3r', 'C:'];
  const localTracks = (): Track[] => [
    {
      id: 'native',
      src: 'http://127.0.0.1:4242/0123456789abcdef'.padEnd(86, '0'),
      title: 'Native',
      filePath: HIDDEN[0],
      fileName: 'a.mp3',
    },
    { id: 'blob', src: HIDDEN[1], title: 'Blob', isObjectUrl: true },
    { id: 'mac', src: 'mplay3r://localhost/token', title: 'Mac' },
    { id: 'windows', src: 'http://mplay3r.localhost/token', title: 'Windows' },
    { id: 'raw', src: 'C:\\Music\\b.mp3', title: 'Raw' },
  ];
  const remoteTracks = (): Track[] => [
    { id: 'radio', src: 'https://radio.example/live', title: 'Radio' },
    { id: 'nas', src: 'http://127.0.0.1:4533/rest/stream?id=1', title: 'NAS' },
    { id: 'page', src: '/audio/demo.mp3', title: 'Page' },
  ];

  /** Two plugins, with and without the permission, which keep all they receive. */
  async function setUp(tracks: Track[]) {
    const state = createSnapshot();
    Object.assign(state, { tracks, currentTrack: tracks[0], currentIndex: 0 });
    const host = new PluginHost(createMockAdapter({ getState: () => state }).adapter, createMemoryPluginStorage());
    const contexts: PluginContext[] = [];
    const received: Array<Array<PluginEventMap[keyof PluginEventMap]>> = [[], []];
    for (const [index, permissions] of [[], ['track-metadata' as const]].entries()) {
      await host.install({
        manifest: makeManifest({ id: `reader-${index}`, permissions }),
        activate(ctx) {
          contexts.push(ctx);
          for (const event of ['stateChange', 'trackChange', 'playlistChange', 'timeUpdate'] as const) {
            ctx.on(event, payload => received[index].push(payload));
          }
        },
      });
    }
    return { state, host, blind: contexts[0], informed: contexts[1], received };
  }

  it('hides them from getState() and from the events, without any change to the player', async () => {
    const tracks = [...localTracks(), ...remoteTracks()];
    const before = structuredClone(tracks);
    const { state, host, blind, informed, received } = await setUp(tracks);
    host.emitPlayerEvent('stateChange', state);
    host.emitPlayerEvent('trackChange', { track: tracks[1], index: 1 });
    host.emitPlayerEvent('playlistChange', { tracks, currentIndex: 0 });
    host.emitPlayerEvent('trackChange', { track: null, index: -1 });

    const given = JSON.stringify([blind.getState(), received[0]]);
    for (const part of HIDDEN.slice(0, 2)) {
      assert.ok(!given.includes(part), part);
    }
    const seen = blind.getState();
    assert.deepEqual(
      seen.tracks.map(({ id, src, filePath, title }) => [id, src, filePath, title]),
      [
        ...localTracks().map(({ id, title }) => [id, '', undefined, title]),
        ...remoteTracks().map(({ id, src, title }) => [id, src, undefined, title]),
      ],
    );
    assert.equal(seen.currentTrack, seen.tracks[0]);
    assert.equal(received[0].length, 4);

    assert.equal(informed.getState(), state);
    assert.equal(received[1][0], state);
    assert.deepEqual(tracks, before);
  });

  it('shows a track changed since', async () => {
    const tracks = localTracks();
    const { state, host, blind, received } = await setUp(tracks);
    assert.equal(blind.getState().tracks[1].title, 'Blob');

    // As the player does: the track is changed in place, and the list is a new one.
    Object.assign(tracks[1], { title: 'New title' });
    state.tracks = [...tracks];
    assert.equal(blind.getState().tracks[1].title, 'New title');
    // The current track is right even without a new list.
    Object.assign(tracks[0], { title: 'Newer title', duration: 12 });
    assert.deepEqual([blind.getState().currentTrack?.title, blind.getState().tracks[0].duration], ['Newer title', 12]);
    host.emitPlayerEvent('trackChange', { track: tracks[2], index: 2 });
    assert.equal((received[0].at(-1) as { track: Track }).track.src, '');
  });

  it('reads each track of a long playlist once, however many updates there are', async () => {
    let reads = 0;
    const tracks = Array.from({ length: 2000 }, (_, i) => {
      const track: Track = { id: String(i), src: `blob:${i}`, title: 'x' };
      return Object.defineProperty(track, 'filePath', { enumerable: true, get: () => ((reads += 1), `/music/${i}.mp3`) });
    });
    const { state, host, blind } = await setUp(tracks);
    host.emitPlayerEvent('stateChange', state);
    const first = reads;
    for (let i = 0; i < 100; i += 1) {
      host.emitPlayerEvent('stateChange', { ...state, currentTime: i });
      host.emitPlayerEvent('timeUpdate', { currentTime: i, duration: 100, remaining: 100 - i });
      blind.getState();
    }
    // Only the current track, twice at each round.
    assert.ok(first >= 2000 && first < 6100, String(first));
    assert.ok(reads - first <= 100 * 2 * 3, String(reads - first));
  });
});
