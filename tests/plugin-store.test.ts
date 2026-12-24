import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { DEFAULT_EQUALIZER_STATE } from '../src/core/constants';
import type { PlayerSnapshot } from '../src/core/types';
import {
  createMemoryPluginStorage,
  DEFAULT_PLUGIN_REGISTRY_URL,
  extractZipEntries,
  filterStoreCatalog,
  formatByteSize,
  isAllowedRemoteUrl,
  parseLocalPluginZip,
  parseRegistryDocument,
  PluginConsentError,
  PluginHost,
  PluginIntegrityError,
  PluginStore,
  PluginValidationError,
  resolveRegistryEntryUrl,
  sha256Hex,
  verifySha256,
} from '../src/plugins';
import type {
  MPlay3rPlugin,
  PluginConsentRequest,
  PluginHostAdapter,
  PluginManifest,
  PluginStorageBackend,
  StoreCatalogItem,
} from '../src/plugins';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Minimal ZIP builder (Stored method 0 or Deflate method 8) for testing local .zip plugin imports. */
function buildZip(
  entries: Array<{ name: string; data: Uint8Array | string; deflate?: boolean; payload?: Uint8Array; declaredSize?: number }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = encoder.encode(item.name);
    const rawBytes = typeof item.data === 'string' ? encoder.encode(item.data) : item.data;
    // `payload` and `declaredSize` let tests craft corrupted streams and lying headers.
    const payload = item.payload ?? (item.deflate ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes);
    const declaredSize = item.declaredSize ?? rawBytes.length;
    const method = item.deflate ? 8 : 0;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, declaredSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    localChunks.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, declaredSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdChunks.push(cdh);

    offset += lfh.length + payload.length;
  }

  const cdOffset = offset;
  const cdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const all = [...localChunks, ...cdChunks, eocd];
  const out = new Uint8Array(all.reduce((sum, c) => sum + c.length, 0));
  let pos = 0;
  for (const chunk of all) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function createHostAdapter(coreVersion = '0.1.0'): PluginHostAdapter {
  const snapshot: PlayerSnapshot = {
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

  return {
    coreVersion,
    getPlayerTarget: () => '#mplay3r',
    getState: () => snapshot,
    playback: {
      play: async () => undefined,
      pause: async () => undefined,
      togglePlay: async () => undefined,
      stop: async () => undefined,
      next: async () => undefined,
      previous: async () => undefined,
      seek: async () => undefined,
      setVolume: async () => undefined,
      getStatus: () => 'stopped',
    },
    playlist: {
      addTracks: async () => [],
      removeTrack: async () => undefined,
      clearPlaylist: async () => undefined,
    },
    updateTrackMetadata: async () => true,
    getAudioAnalyser: async () => null,
    getAudioContext: async () => null,
    notify: async () => undefined,
  };
}

describe('PR #8 Integrated Plugin Store & SHA-256 Registry', () => {
  describe('SHA-256 cryptographic integrity verification', () => {
    it('matches standard SHA-256 test vectors and strictly rejects altered bytes', async () => {
      assert.equal(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
      assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

      const bundle = new TextEncoder().encode('export default { manifest: {}, activate() {} };');
      const digest = await sha256Hex(bundle);

      const valid = await verifySha256(bundle, digest.toUpperCase());
      assert.equal(valid.ok, true);
      assert.equal(valid.actual, digest);

      const tampered = new Uint8Array(bundle);
      tampered[0] ^= 0x01;
      const bad = await verifySha256(tampered, digest);
      assert.equal(bad.ok, false);
      assert.notEqual(bad.actual, digest);

      const malformed = await verifySha256(bundle, 'not-a-sha256');
      assert.equal(malformed.ok, false);
    });
  });

  describe('JSON registry validation, URL safety & filtering', () => {
    it('parses valid v1 registries, resolves relative entries, and skips unsigned or unsafe entries', () => {
      const validHash = 'a'.repeat(64);
      const parsed = parseRegistryDocument(
        {
          schemaVersion: 1,
          name: 'mPlay3r Official Addons',
          plugins: [
            {
              id: 'mplay3r.radio',
              name: 'Web Radio',
              version: '1.0.0',
              description: 'Stream web and FM IP radios',
              category: 'source',
              permissions: ['network', 'playlist-write', 'ui-slot'],
              entry: './plugins/radio/index.js',
              sha256: validHash,
              sizeBytes: 6144,
            },
            {
              id: 'mplay3r.unsigned',
              name: 'Unsigned Plugin',
              version: '1.0.0',
              description: 'Missing sha256 must be rejected',
              category: 'dsp',
              permissions: [],
              entry: './plugins/unsigned.js',
            },
            {
              id: 'mplay3r.unsafe',
              name: 'Unsafe Scheme',
              version: '1.0.0',
              description: 'Javascript scheme must be rejected',
              category: 'theme',
              permissions: ['theme'],
              entry: 'javascript:alert(1)',
              sha256: validHash,
            },
          ],
        },
        DEFAULT_PLUGIN_REGISTRY_URL,
      );

      assert.equal(parsed.valid, true);
      assert.equal(parsed.registry?.plugins.length, 1);
      assert.equal(parsed.registry?.plugins[0].id, 'mplay3r.radio');
      assert.equal(parsed.errors.length, 2);

      assert.equal(
        resolveRegistryEntryUrl('./plugins/radio/index.js', DEFAULT_PLUGIN_REGISTRY_URL),
        'https://raw.githubusercontent.com/jezoock/mPlay3r-addons/main/plugins/radio/index.js',
      );
      assert.equal(isAllowedRemoteUrl('https://example.com/registry.json'), true);
      assert.equal(isAllowedRemoteUrl('http://localhost:8080/registry.json'), true);
      assert.equal(isAllowedRemoteUrl('http://insecure.example/registry.json'), false);
      assert.equal(isAllowedRemoteUrl('file:///etc/passwd'), false);

      assert.equal(formatByteSize(512), '512 B');
      assert.equal(formatByteSize(6144), '6.0 KB');
      assert.equal(formatByteSize(2 * 1024 * 1024), '2.00 MB');
    });

    it('filters store catalog by category, query, and compatibility', () => {
      const makeItem = (id: string, category: PluginManifest['category'], compatible: boolean) => ({
        manifest: {
          id,
          name: `Plugin ${id}`,
          version: '1.0.0',
          description: `Description for ${category}`,
          category,
          permissions: ['network' as const],
          entry: './index.js',
          sha256: 'b'.repeat(64),
        },
        registryUrl: DEFAULT_PLUGIN_REGISTRY_URL,
        registryName: 'Official',
        resolvedEntryUrl: 'https://example.com/index.js',
        compatible,
        updateAvailable: false,
        status: 'available' as const,
      });

      const items = [makeItem('radio', 'source', true), makeItem('spectrum', 'visualizer', true), makeItem('future-dsp', 'dsp', false)];

      assert.equal(filterStoreCatalog(items, { category: 'visualizer' }).length, 1);
      assert.equal(filterStoreCatalog(items, { query: 'spectrum' }).length, 1);
      assert.equal(filterStoreCatalog(items, { onlyCompatible: true }).length, 2);
    });
  });

  describe('PluginStore SHA-256 install, tamper protection, compatibility & updates', () => {
    it('installs on valid SHA-256, strictly blocks tampered bytes, enforces minCoreVersion, and performs updates', async () => {
      const storage = createMemoryPluginStorage();
      const host = new PluginHost(createHostAdapter('0.1.0'), storage);

      const bundleV1 = new TextEncoder().encode('// mplay3r.radio v1.0.0');
      const bundleV2 = new TextEncoder().encode('// mplay3r.radio v1.1.0');
      const tamperedBytes = new TextEncoder().encode('// MALICIOUS TAMPERED PAYLOAD');
      const hashV1 = await sha256Hex(bundleV1);
      const hashV2 = await sha256Hex(bundleV2);

      let servedVersion: '1.0.0' | '1.1.0' = '1.0.0';
      let serveTampered = false;
      let loaderInvocations = 0;

      const mockFetch = (async (url: string | URL) => {
        const href = String(url);
        if (href.endsWith('registry.json')) {
          const isV2 = servedVersion === '1.1.0';
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schemaVersion: 1,
              name: 'Official Addons',
              plugins: [
                {
                  id: 'mplay3r.radio',
                  name: 'Web Radio',
                  version: servedVersion,
                  description: 'Web & FM IP radios',
                  category: 'source',
                  permissions: ['network'],
                  minCoreVersion: '0.1.0',
                  entry: isV2 ? './radio-v2.js' : './radio-v1.js',
                  sha256: isV2 ? hashV2 : hashV1,
                  sizeBytes: (isV2 ? bundleV2 : bundleV1).byteLength,
                },
                {
                  id: 'mplay3r.future',
                  name: 'Future Only',
                  version: '2.0.0',
                  description: 'Needs core 9.0.0',
                  category: 'dsp',
                  permissions: [],
                  minCoreVersion: '9.0.0',
                  entry: './future.js',
                  sha256: hashV1,
                },
              ],
            }),
          } as unknown as Response;
        }
        if (href.endsWith('radio-v1.js')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => (serveTampered ? tamperedBytes : bundleV1).buffer,
          } as unknown as Response;
        }
        if (href.endsWith('radio-v2.js')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => bundleV2.buffer,
          } as unknown as Response;
        }
        return { ok: false, status: 404 } as unknown as Response;
      }) as typeof fetch;

      let activatedVersion = '';
      const mockLoader = async (_bytes: Uint8Array, hint?: PluginManifest): Promise<MPlay3rPlugin> => {
        loaderInvocations += 1;
        return {
          manifest: hint!,
          activate() {
            activatedVersion = hint!.version;
          },
        };
      };

      const store = new PluginStore({
        coreVersion: '0.1.0',
        storageBackend: storage,
        fetcher: mockFetch,
        moduleLoader: mockLoader,
      });

      const { items } = await store.refreshCatalog(host.getPlugins());
      assert.equal(items.length, 2);
      const radioItem = items.find(i => i.manifest.id === 'mplay3r.radio')!;
      const futureItem = items.find(i => i.manifest.id === 'mplay3r.future')!;
      assert.equal(radioItem.compatible, true);
      assert.equal(futureItem.compatible, false);

      // 1. Incompatible minCoreVersion is rejected BEFORE download or load.
      await assert.rejects(() => store.installFromCatalog(futureItem, host), PluginValidationError);
      assert.equal(loaderInvocations, 0);

      // 2. Tampered remote bundle is rejected by SHA-256 BEFORE moduleLoader ever runs!
      serveTampered = true;
      await assert.rejects(() => store.installFromCatalog(radioItem, host), PluginIntegrityError);
      assert.equal(loaderInvocations, 0, 'Tampered bundle must NEVER reach moduleLoader');
      assert.equal(host.getPlugins().length, 0);

      // 3. Authentic bundle passes SHA-256 verification and activates in PluginHost.
      serveTampered = false;
      const installed = await store.installFromCatalog(radioItem, host);
      assert.equal(installed.status, 'active');
      assert.equal(activatedVersion, '1.0.0');
      assert.equal(loaderInvocations, 1);

      // 4. Newer version in registry surfaces updateAvailable and upgrades cleanly.
      servedVersion = '1.1.0';
      const refreshed = await store.refreshCatalog(host.getPlugins());
      const radioV2 = refreshed.items.find(i => i.manifest.id === 'mplay3r.radio')!;
      assert.equal(radioV2.updateAvailable, true);
      assert.equal(radioV2.installedVersion, '1.0.0');

      const updated = await store.installFromCatalog(radioV2, host);
      assert.equal(updated.manifest.version, '1.1.0');
      assert.equal(activatedVersion, '1.1.0');
    });

    it('keeps the old version and its state when an update fails or when the plugin is disabled', async () => {
      const host = new PluginHost(createHostAdapter('0.1.0'), createMemoryPluginStorage());
      const events: string[] = [];
      const manifestOf = (version: string): PluginManifest => ({
        id: 'mplay3r.updated',
        name: 'Updated',
        version,
        description: 'Local update',
        category: 'dsp',
        permissions: ['ui-slot'],
      });
      const store = new PluginStore({
        coreVersion: '0.1.0',
        storageBackend: createMemoryPluginStorage(),
        moduleLoader: async bytes => {
          const [version, flaw] = new TextDecoder().decode(bytes).split(' ');
          return {
            manifest: { ...manifestOf(version), ...(flaw === 'too-new' ? { minCoreVersion: '9.0.0' } : {}) },
            activate(ctx) {
              ctx.registerSlot({ id: 'panel', slot: 'panel', title: version, mount: () => undefined });
              if (flaw === 'broken') throw new Error('bad release');
              events.push(`start ${version}`);
            },
            deactivate: () => void events.push(`stop ${version}`),
          };
        },
      });
      const importFile = (content: string) =>
        store.installFromLocalFile(
          { name: 'updated.js', arrayBuffer: async () => new TextEncoder().encode(content).buffer as ArrayBuffer },
          host,
        );
      const current = () => {
        const record = host.getPlugin('mplay3r.updated');
        return [record?.manifest.version, record?.status, host.getSlots().map(slot => slot.title)];
      };

      await importFile('1.0.0');
      // Refused before the old version is touched.
      await assert.rejects(() => importFile('1.1.0 too-new'), PluginValidationError);
      assert.deepEqual(events, ['start 1.0.0']);
      await assert.rejects(() => importFile('1.1.0 broken'), /bad release.*v1\.0\.0 was kept/);
      assert.deepEqual(current(), ['1.0.0', 'active', ['1.0.0']]);
      assert.deepEqual(events, ['start 1.0.0', 'stop 1.0.0', 'start 1.0.0']);

      await host.disable('mplay3r.updated');
      assert.equal((await importFile('1.2.0')).status, 'disabled');
      assert.deepEqual(current(), ['1.2.0', 'disabled', []]);
      assert.equal((await host.enable('mplay3r.updated')).status, 'active');

      // Removed then imported again: a new choice of the user.
      await host.disable('mplay3r.updated');
      await host.uninstall('mplay3r.updated');
      assert.equal((await importFile('1.2.0')).status, 'active');
    });

    it('rejects manifest substitution and persists custom third-party registries', async () => {
      const storage = createMemoryPluginStorage();
      const host = new PluginHost(createHostAdapter('0.1.0'), storage);
      const bytes = new TextEncoder().encode('// spoofed');
      const digest = await sha256Hex(bytes);

      const store = new PluginStore({
        coreVersion: '0.1.0',
        storageBackend: storage,
        fetcher: (async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes.buffer }) as unknown as Response) as typeof fetch,
        moduleLoader: async () => ({
          manifest: {
            id: 'mplay3r.impostor',
            name: 'Impostor',
            version: '1.0.0',
            description: 'Wrong id',
            category: 'source',
            permissions: [],
          },
          activate() {},
        }),
      });

      await assert.rejects(
        () =>
          store.installFromCatalog(
            {
              manifest: {
                id: 'mplay3r.expected',
                name: 'Expected',
                version: '1.0.0',
                description: 'Signed entry',
                category: 'source',
                permissions: [],
                entry: './ok.js',
                sha256: digest,
              },
              registryUrl: DEFAULT_PLUGIN_REGISTRY_URL,
              registryName: 'Official',
              resolvedEntryUrl: 'https://example.com/ok.js',
              compatible: true,
              updateAvailable: false,
              status: 'available',
            },
            host,
          ),
        PluginValidationError,
      );

      // Third-party registry persistence & scheme guard.
      await assert.rejects(() => store.addRegistryUrl('http://evil.example/registry.json'));
      await store.addRegistryUrl('https://community.example/registry.json');
      await store.addRegistryUrl('http://localhost:4000/registry.json');

      const storeReloaded = new PluginStore({ coreVersion: '0.1.0', storageBackend: storage });
      const urls = await storeReloaded.getRegistryUrls();
      assert.ok(urls.includes('https://community.example/registry.json'));
      assert.ok(urls.includes('http://localhost:4000/registry.json'));
    });
  });

  describe('local .zip archive extraction & import', () => {
    it('extracts stored and deflate ZIP archives, verifies SHA-256, and rejects tampered or incomplete archives', async () => {
      const code = new TextEncoder().encode('export default { id: "local-vis" };');
      const codeHash = await sha256Hex(code);
      const manifest: PluginManifest = {
        id: 'mplay3r.local-vis',
        name: 'Local Visualizer',
        version: '0.5.0',
        description: 'Imported from local zip',
        category: 'visualizer',
        permissions: ['audio-analyser', 'ui-slot'],
        entry: 'index.js',
        sha256: codeHash,
      };

      // Deflate-compressed ZIP (method 8).
      const zipDeflate = buildZip([
        { name: 'manifest.json', data: JSON.stringify(manifest), deflate: true },
        { name: 'index.js', data: code, deflate: true },
      ]);
      const extracted = await parseLocalPluginZip(zipDeflate);
      assert.equal(extracted.manifest.id, 'mplay3r.local-vis');
      assert.deepEqual(extracted.entrySource, code);

      // End-to-end import into PluginStore + PluginHost.
      const host = new PluginHost(createHostAdapter('0.1.0'), createMemoryPluginStorage());
      const store = new PluginStore({
        coreVersion: '0.1.0',
        storageBackend: createMemoryPluginStorage(),
        moduleLoader: async (_bytes, hint) => ({ manifest: hint!, activate() {} }),
      });
      const rec = await store.installFromLocalFile(
        {
          name: 'local-vis.zip',
          arrayBuffer: async () =>
            zipDeflate.buffer.slice(zipDeflate.byteOffset, zipDeflate.byteOffset + zipDeflate.byteLength) as ArrayBuffer,
        },
        host,
      );
      assert.equal(rec.status, 'active');

      // Tampered entry inside ZIP fails SHA-256 check.
      const tamperedZip = buildZip([
        { name: 'manifest.json', data: JSON.stringify(manifest) },
        { name: 'index.js', data: 'tampered code' },
      ]);
      await assert.rejects(() => parseLocalPluginZip(tamperedZip), PluginIntegrityError);

      // Missing manifest.json rejected cleanly, and path-traversal entries ignored.
      const badZip = buildZip([{ name: '../escape.js', data: 'nope' }]);
      const entries = await extractZipEntries(badZip);
      assert.equal(entries.size, 0);
      await assert.rejects(() => parseLocalPluginZip(badZip), PluginValidationError);
    });
  });

  describe('local .zip limits against hostile archives', () => {
    const MB = 1024 * 1024;

    /** Runs `run` while counting the bytes that come out of every `DecompressionStream`. */
    async function countInflatedBytes(run: () => Promise<void>): Promise<number> {
      const Original = globalThis.DecompressionStream;
      let produced = 0;
      class CountingDecompressionStream {
        readonly writable;
        readonly readable;
        constructor(format: ConstructorParameters<typeof Original>[0]) {
          const inner = new Original(format);
          this.writable = inner.writable;
          this.readable = inner.readable.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                produced += chunk.byteLength;
                controller.enqueue(chunk);
              },
            }),
          );
        }
      }
      globalThis.DecompressionStream = CountingDecompressionStream as unknown as typeof Original;
      try {
        await run();
      } finally {
        globalThis.DecompressionStream = Original;
      }
      return produced;
    }

    it('stops inflating past the announced size when the header lies', async () => {
      for (const declaredSize of [100, 10 * MB]) {
        const zip = buildZip([{ name: 'bomb.js', data: new Uint8Array(64 * MB), deflate: true, declaredSize }]);
        const produced = await countInflatedBytes(() => assert.rejects(() => extractZipEntries(zip), /does not match its declared size/));
        assert.ok(produced < declaredSize + 6 * MB, `inflated ${produced} bytes`);
      }
    });

    it('refuses an entry that announces more than the per-file limit', async () => {
      const zip = buildZip([{ name: 'big.js', data: new Uint8Array(10 * MB + 1), deflate: true }]);
      const produced = await countInflatedBytes(() => assert.rejects(() => extractZipEntries(zip), /10 MB per-file limit/));
      assert.equal(produced, 0);
    });

    it('limits the total size of the archive, stored entries included', async () => {
      const data = new Uint8Array(8 * MB);
      for (const deflate of [true, false]) {
        const zip = buildZip(['a.bin', 'b.bin', 'c.bin'].map(name => ({ name, data, deflate })));
        await assert.rejects(() => extractZipEntries(zip), /20 MB limit/);
      }
    });

    it('accepts entries right at the limits', async () => {
      const data = new Uint8Array(10 * MB);
      const zip = buildZip([
        { name: 'a.bin', data, deflate: true },
        { name: 'b.bin', data },
      ]);
      const entries = await extractZipEntries(zip);
      assert.equal(entries.get('a.bin')?.byteLength, 10 * MB);
      assert.equal(entries.get('b.bin')?.byteLength, 10 * MB);
    });

    it('limits the number of entries', async () => {
      const files = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }));
      assert.equal((await extractZipEntries(buildZip(files(200)))).size, 200);
      await assert.rejects(() => extractZipEntries(buildZip(files(201))), /200 entries/);
    });

    it('refuses entries whose real size differs from the announced one', async () => {
      const data = 'export default 1;';
      for (const deflate of [true, false]) {
        for (const declaredSize of [data.length - 1, data.length + 1]) {
          const zip = buildZip([{ name: 'index.js', data, deflate, declaredSize }]);
          await assert.rejects(() => extractZipEntries(zip), /"index\.js" does not match its declared size/);
        }
      }
    });

    it('rejects corrupted or truncated compressed data with a clear error', async () => {
      const data = 'export default { activate() {} };'.repeat(2000);
      const valid = new Uint8Array(deflateRawSync(data));
      const broken = {
        corrupted: new Uint8Array(64).fill(0xff),
        truncated: valid.subarray(0, valid.length >> 1),
        empty: new Uint8Array(0),
      };
      for (const [label, payload] of Object.entries(broken)) {
        const zip = buildZip([{ name: 'index.js', data, deflate: true, payload }]);
        await assert.rejects(() => extractZipEntries(zip), /"index\.js" could not be decompressed/, label);
      }
      // A truncated archive file loses its End of Central Directory record.
      const zip = buildZip([{ name: 'index.js', data, deflate: true }]);
      await assert.rejects(() => extractZipEntries(zip.subarray(0, zip.length - 10)), /Invalid ZIP archive/);
    });
  });

  describe('<mp-store> component & ds-trigger wiring', () => {
    it('wires Settings button via ds-trigger to toggleSettings(), keeps toggleStore() public and uses dot-stash components in <mp-store>', () => {
      const storeTsx = fs.readFileSync(path.join(root, 'src', 'components', 'mp-store', 'mp-store.tsx'), 'utf8');
      const headerTsx = fs.readFileSync(path.join(root, 'src', 'components', 'mp-header', 'mp-header.tsx'), 'utf8');
      const settingsTsx = fs.readFileSync(path.join(root, 'src', 'components', 'mp-settings', 'mp-settings.tsx'), 'utf8');
      const appTsx = fs.readFileSync(path.join(root, 'src', 'components', 'mplay3r-app', 'mplay3r-app.tsx'), 'utf8');

      assert.ok(headerTsx.includes('action="toggleSettings"'), 'mp-header must toggle Settings via ds-trigger');
      assert.doesNotMatch(headerTsx, /toggleStore|setPalette/, 'mp-header has no Store button and no color swatches any more');
      assert.match(appTsx, /@Method\(\)\s+async\s+toggleSettings\s*\(/, 'mplay3r-app must expose toggleSettings @Method()');
      assert.match(appTsx, /@Method\(\)\s+async\s+toggleStore\s*\(/, 'mplay3r-app must expose toggleStore @Method()');
      assert.ok(appTsx.includes('<mp-settings'), 'mplay3r-app must render <mp-settings> on demand');
      assert.ok(settingsTsx.includes('<mp-store'), '<mp-settings> must render <mp-store> on demand');
      assert.ok(storeTsx.includes('<ds-badge'), '<mp-store> should use dot-stash ds-badge');
      assert.ok(storeTsx.includes('<ds-toggle'), '<mp-store> should use dot-stash ds-toggle');
      assert.ok(settingsTsx.includes('<ds-trigger'), '<mp-settings> should use dot-stash ds-trigger');
      assert.ok(storeTsx.includes('accept=".zip,.js,.mjs"'), '<mp-store> must support local .zip/.js import');
    });
  });
});

describe('PluginStore catalog loading and local import limits', () => {
  const urlOf = (name: string) => `https://${name}.example/registry.json`;
  const manifestOf = (id: string, name: string): PluginManifest => ({
    id,
    name,
    version: '1.0.0',
    description: 'Test',
    category: 'dsp',
    permissions: [],
    entry: 'index.js',
    sha256: '0'.repeat(64),
  });
  const reply = (...plugins: PluginManifest[]) =>
    ({ ok: true, status: 200, json: async () => ({ schemaVersion: 1, name: 'Test', plugins }) }) as unknown as Response;
  const gate = () => {
    let open!: (response: Response) => void;
    const response = new Promise<Response>(resolve => (open = resolve));
    return { open, response };
  };
  const storeOf = (names: string[], fetcher: (url: string, init?: RequestInit) => Promise<Response>, timeoutMs?: number) =>
    new PluginStore({
      coreVersion: '0.1.0',
      storageBackend: createMemoryPluginStorage(),
      initialRegistries: names.map(urlOf),
      fetcher: fetcher as typeof fetch,
      timeoutMs,
    });
  const titles = (items: Array<{ manifest: PluginManifest }>) => items.map(item => item.manifest.name);

  it('asks every registry at once, shows partial results and lets the first registry win', { timeout: 2000 }, async () => {
    const first = gate();
    const second = gate();
    const asked: string[] = [];
    const store = storeOf(['one', 'two'], url => {
      asked.push(url);
      return url === urlOf('one') ? first.response : second.response;
    });
    const seen: string[][] = [];
    const done = store.refreshCatalog([], partial => seen.push(titles(partial.items)));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(asked, [urlOf('one'), urlOf('two')]);

    second.open(reply(manifestOf('shared', 'From two'), manifestOf('other', 'Other')));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(seen.at(-1), ['From two', 'Other']);

    first.open(reply(manifestOf('shared', 'From one')));
    assert.deepEqual(titles((await done).items), ['From one', 'Other']);
  });

  it('gives up on a silent registry and on a silent body, and aborts the request', { timeout: 2000 }, async () => {
    const signals: AbortSignal[] = [];
    const store = storeOf(
      ['mute', 'headers', 'good'],
      async (url, init) => {
        if (url === urlOf('good')) {
          return reply(manifestOf('good', 'Good'));
        }
        signals.push(init!.signal!);
        return url === urlOf('mute')
          ? new Promise<Response>(() => {})
          : ({ ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response);
      },
      30,
    );
    const { items, errors } = await store.refreshCatalog();
    assert.deepEqual(titles(items), ['Good']);
    assert.deepEqual(
      errors.map(error => error.url),
      [urlOf('mute'), urlOf('headers')],
    );
    assert.match(errors[0].message, /No answer/);
    assert.ok(signals.length === 2 && signals.every(signal => signal.aborted));
  });

  it('keeps the last entries of a registry which fails, and never lets an older answer win', { timeout: 2000 }, async () => {
    const slow = gate();
    const answers = [
      Promise.resolve(reply(manifestOf('aa', 'Old'))),
      slow.response,
      Promise.resolve(reply(manifestOf('aa', 'New'))),
      Promise.reject(new Error('offline')),
    ];
    answers[3].catch(() => {});
    const store = storeOf(['one'], () => answers.shift()!);
    await store.refreshCatalog();
    const stale = store.refreshCatalog();
    await new Promise(resolve => setTimeout(resolve, 10));
    await store.refreshCatalog();
    slow.open(reply(manifestOf('aa', 'Stale')));
    await stale;
    assert.deepEqual(titles(store.buildCatalogItems()), ['New']);

    const failed = await store.refreshCatalog();
    assert.deepEqual(titles(failed.items), ['New']);
    assert.equal(failed.errors[0].message, 'offline');
    assert.equal(failed.answered, 0);
  });

  it('keeps a registry which could not be saved, and still follows the changes of another player', async () => {
    let saved = JSON.stringify(['https://a.test/registry.json']);
    let full = true;
    const storageBackend = {
      ...createMemoryPluginStorage(),
      getItem: async () => saved,
      setItem: async (_key: string, value: string) => {
        if (!full) {
          saved = value;
        }
      },
    };
    const store = new PluginStore({ coreVersion: '0.1.0', storageBackend });
    const added = ['https://a.test/registry.json', 'https://b.test/registry.json'];
    assert.deepEqual(await store.addRegistryUrl(added[1]), added);
    assert.deepEqual(await store.getRegistryUrls(), added);

    full = false;
    const other = new PluginStore({ coreVersion: '0.1.0', storageBackend });
    const both = await other.addRegistryUrl('https://c.test/registry.json');
    assert.deepEqual(await store.getRegistryUrls(), both);
  });

  it('refuses a file which is too large before reading it', async () => {
    const store = storeOf(['one'], async () => reply());
    const host = {} as PluginHost;
    for (const name of ['big.zip', 'big.js', 'big.mjs']) {
      let read = false;
      const file = {
        name,
        size: 20 * 1024 * 1024 + 1,
        arrayBuffer: async () => {
          read = true;
          return new ArrayBuffer(0);
        },
      };
      await assert.rejects(() => store.installFromLocalFile(file, host), /too large.*20 MB/);
      assert.equal(read, false, name);
    }
  });
});

describe('PluginStore consent, declared permissions, origin of the plugins and download time limit', () => {
  const ONE = 'https://one.example/registry.json';
  const TWO = 'https://two.example/registry.json';
  const code = new TextEncoder().encode('// the code of the plugin');
  const manifestOf = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    description: 'Test',
    category: 'dsp',
    permissions: ['network'],
    minCoreVersion: '0.1.0',
    ...overrides,
  });

  /** A store with one player. `code.manifest` is what the module declares once loaded, `published` what each registry says. */
  function setUp(storageBackend: PluginStorageBackend = createMemoryPluginStorage()) {
    const module = { manifest: manifestOf() };
    const published: Record<string, PluginManifest[]> = { [ONE]: [], [TWO]: [] };
    const seen = { loads: 0, activations: 0 };
    const host = new PluginHost(createHostAdapter(), storageBackend, {
      bundles: { get: async () => undefined, put: async () => undefined, remove: async () => undefined },
    });
    const store = new PluginStore({
      coreVersion: '0.1.0',
      storageBackend: createMemoryPluginStorage(),
      initialRegistries: [ONE, TWO],
      fetcher: (async (url: string) =>
        url in published
          ? { ok: true, status: 200, json: async () => ({ schemaVersion: 1, name: 'Free text', plugins: published[url] }) }
          : { ok: true, status: 200, arrayBuffer: async () => code.slice().buffer }) as unknown as typeof fetch,
      moduleLoader: async () => {
        seen.loads += 1;
        const { manifest } = module;
        return { manifest, activate: () => void (seen.activations += 1) };
      },
    });
    /** Publishes a version, and gives the catalog entry of the store for it. */
    const publish = async (overrides: Partial<PluginManifest> = {}, url = ONE): Promise<StoreCatalogItem> => {
      module.manifest = manifestOf(overrides);
      published[url] = [{ ...module.manifest, entry: 'demo.js', sha256: await sha256Hex(code) }];
      const { items } = await store.refreshCatalog(host.getPlugins());
      return items.find(item => item.manifest.id === module.manifest.id)!;
    };
    const asked: PluginConsentRequest[] = [];
    const answer = (value: boolean) => ({ confirm: async (request: PluginConsentRequest) => (asked.push(request), value) });
    return { module, seen, host, store, publish, asked, accept: answer(true), refuse: answer(false) };
  }
  const zipOf = (manifest: PluginManifest) => {
    const zip = buildZip([
      { name: 'manifest.json', data: JSON.stringify(manifest) },
      { name: 'index.js', data: code },
    ]);
    return { name: 'demo.zip', arrayBuffer: async () => zip.slice().buffer };
  };
  const script = { name: 'demo.js', arrayBuffer: async () => code.slice().buffer };

  it('loads nothing when the user refuses, and installs nothing', async () => {
    const { seen, host, store, publish, asked, refuse } = setUp();
    const item = await publish();
    await assert.rejects(() => store.installFromCatalog(item, host, refuse), PluginConsentError);
    await assert.rejects(() => store.installFromLocalFile(zipOf(manifestOf()), host, refuse), PluginConsentError);
    await assert.rejects(() => store.installFromLocalFile(script, host, refuse), PluginConsentError);
    assert.deepEqual(seen, { loads: 0, activations: 0 });
    assert.deepEqual(host.getPlugins(), []);

    const [catalog, zip, js] = asked;
    assert.deepEqual([catalog.registryUrl, catalog.fileName, catalog.verified, catalog.manifest?.name], [ONE, undefined, true, 'Demo']);
    assert.deepEqual([zip.registryUrl, zip.fileName, zip.verified, zip.manifest?.name], [undefined, 'demo.zip', false, 'Demo']);
    // Nothing is known of a lone module before it runs.
    assert.deepEqual([js.fileName, js.verified, js.manifest], ['demo.js', false, undefined]);
    assert.deepEqual(
      asked.map(request => [request.installed, request.newPermissions]),
      [
        [undefined, ['network']],
        [undefined, ['network']],
        [undefined, []],
      ],
    );
  });

  it('asks only once the code is the one the registry announces and can run here', async () => {
    const { seen, host, store, publish, asked, accept } = setUp();
    const item = await publish();
    const altered = { ...item, manifest: { ...item.manifest, sha256: '0'.repeat(64) } };
    await assert.rejects(() => store.installFromCatalog(altered, host, accept), PluginIntegrityError);
    await assert.rejects(
      () => store.installFromLocalFile(zipOf(manifestOf({ minCoreVersion: '9.0.0' })), host, accept),
      PluginValidationError,
    );
    assert.deepEqual([asked.length, seen.loads], [0, 0]);
  });

  it('asks again for an update with a new permission or from another source, and only then', async () => {
    const { host, store, publish, asked, accept, refuse } = setUp();
    await store.installFromCatalog(await publish(), host, accept);
    assert.equal(asked.length, 1);

    await store.installFromCatalog(await publish({ version: '1.1.0' }), host, refuse);
    await store.installFromCatalog(await publish({ version: '1.2.0', permissions: [] }), host, refuse);
    assert.deepEqual([asked.length, host.getPlugin('demo')?.manifest.version], [1, '1.2.0']);

    const wider = await publish({ version: '1.3.0', permissions: ['network', 'storage'] });
    await assert.rejects(() => store.installFromCatalog(wider, host, refuse), PluginConsentError);
    assert.deepEqual(asked.at(-1)?.newPermissions, ['network', 'storage']);
    assert.equal(asked.at(-1)?.sourceChanged, false);
    assert.equal(asked.at(-1)?.installed?.manifest.version, '1.2.0');
    assert.equal(host.getPlugin('demo')?.manifest.version, '1.2.0');

    // The same permissions, announced by another registry.
    await store.removeRegistryUrl(ONE);
    const elsewhere = await publish({ version: '1.4.0', permissions: [] }, TWO);
    await assert.rejects(() => store.installFromCatalog(elsewhere, host, refuse), PluginConsentError);
    assert.deepEqual([asked.at(-1)?.sourceChanged, asked.at(-1)?.newPermissions], [true, []]);
    await store.installFromCatalog(elsewhere, host, accept);
    assert.equal(host.getPlugin('demo')?.registryUrl, TWO);

    // A file does not say where it comes from: it always asks.
    const count = asked.length;
    await store.installFromLocalFile(zipOf(manifestOf({ permissions: [] })), host, accept);
    assert.equal(asked.length, count + 1);
    assert.deepEqual([host.getPlugin('demo')?.origin, host.getPlugin('demo')?.registryUrl], ['local', undefined]);
  });

  it('refuses code which declares more permissions than announced, with or without a consent function', async () => {
    const { module, seen, host, store, publish, accept } = setUp();
    const item = await publish();
    module.manifest = manifestOf({ permissions: ['network', 'storage'] });
    for (const options of [accept, undefined]) {
      await assert.rejects(() => store.installFromCatalog(item, host, options), /did not announce.*storage/);
      await assert.rejects(() => store.installFromLocalFile(zipOf(manifestOf()), host, options), /did not announce.*storage/);
    }
    assert.equal(seen.activations, 0);
    // Fewer is fine.
    module.manifest = manifestOf({ permissions: [] });
    assert.equal((await store.installFromCatalog(item, host)).status, 'active');
  });

  it('remembers the registry of a plugin at the next start, and says when a version comes from another one', async () => {
    const storageBackend = createMemoryPluginStorage();
    const first = setUp(storageBackend);
    await first.publish({ version: '2.0.0' }, TWO);
    await first.store.removeRegistryUrl(ONE);
    await first.store.installFromCatalog(first.store.buildCatalogItems()[0], first.host);

    const { host, publish } = setUp(storageBackend);
    await host.restore();
    assert.equal(host.getPlugin('demo')?.registryUrl, TWO);

    // The first registry of the list has a newer version, but the plugin is not one of its own.
    const other = await publish({ version: '3.0.0' }, ONE);
    assert.deepEqual([other.registryUrl, other.updateAvailable, other.sourceChanged], [ONE, true, true]);
    const own = await publish({ version: '2.1.0' }, TWO);
    assert.deepEqual([own.registryUrl, own.manifest.version, own.sourceChanged], [TWO, '2.1.0', undefined]);
  });

  it('gives up on a download which does not end', { timeout: 2000 }, async () => {
    const { host, publish } = setUp();
    const item = await publish();
    const signals: AbortSignal[] = [];
    for (const answer of [
      () => new Promise<Response>(() => {}),
      async () => ({ ok: true, status: 200, arrayBuffer: () => new Promise(() => {}) }) as unknown as Response,
    ]) {
      const store = new PluginStore({
        coreVersion: '0.1.0',
        storageBackend: createMemoryPluginStorage(),
        downloadTimeoutMs: 30,
        fetcher: ((_url, init) => (signals.push(init!.signal!), answer())) as typeof fetch,
      });
      await assert.rejects(() => store.installFromCatalog(item, host), /download.*No answer after 0.03 s/);
    }
    assert.ok(signals.length === 2 && signals.every(signal => signal.aborted));
  });
});
