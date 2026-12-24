import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { acceptPlugin, callPlayer, setupHarness } from './helpers.mjs';

const harness = setupHarness();

const MB = 1024 * 1024;

const manifest = {
  id: 'mplay3r.zip-test',
  name: 'Zip Test Plugin',
  version: '1.0.0',
  description: 'Built by the browser test',
  category: 'visualizer',
  permissions: [],
  entry: 'index.js',
};

const pluginSource = `export default {
  manifest: ${JSON.stringify(manifest)},
  activate() {
    window.__zipPluginActivations = (window.__zipPluginActivations ?? 0) + 1;
  },
};
`;

/** Builds a ZIP in memory. `payload` and `declaredSize` allow broken streams and lying headers. */
function buildZip(entries, { deflate = true } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data, payload: rawPayload, declaredSize } of entries) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.from(data);
    const payload = rawPayload ?? (deflate ? deflateRawSync(raw) : raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declaredSize ?? raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, payload);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(deflate ? 8 : 0, 10);
    header.writeUInt32LE(payload.length, 20);
    header.writeUInt32LE(declaredSize ?? raw.length, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const pluginEntries = () => [
  { name: 'manifest.json', data: JSON.stringify(manifest) },
  { name: 'index.js', data: pluginSource },
];

async function openStore(t) {
  const { page } = await harness.open(t);
  await callPlayer(page, 'toggleStore');
  await page.locator('mp-store.hydrated').waitFor();
  return page;
}

function importZip(page, buffer) {
  return page.locator('mp-store input[type="file"]').setInputFiles({ name: 'plugin.zip', mimeType: 'application/zip', buffer });
}

async function assertImportedAndActive(page) {
  await acceptPlugin(page);
  await page.getByText(`Imported "${manifest.name}" v${manifest.version}`).first().waitFor();
  await page.locator('mp-store .mp-store__card', { hasText: manifest.name }).waitFor();
  assert.equal(await page.evaluate(() => window.__zipPluginActivations), 1);
}

test('a compressed .zip plugin is imported and activated from the Store', async t => {
  const page = await openStore(t);
  await importZip(page, buildZip(pluginEntries()));
  await assertImportedAndActive(page);
});

test('an uncompressed .zip plugin is imported and activated from the Store', async t => {
  const page = await openStore(t);
  await importZip(page, buildZip(pluginEntries(), { deflate: false }));
  await assertImportedAndActive(page);
});

test('hostile and broken archives are refused with a message, then a valid one still imports', async t => {
  const page = await openStore(t);
  const source = 'export default 1;'.repeat(2000);
  const valid = deflateRawSync(source);
  const withEntry = entry => buildZip([pluginEntries()[0], { name: 'index.js', data: source, ...entry }]);

  const cases = [
    [withEntry({ data: Buffer.alloc(11 * MB) }), '10 MB per-file limit'],
    [withEntry({ data: Buffer.alloc(64 * MB), declaredSize: 100 }), 'does not match its declared size'],
    [withEntry({ payload: Buffer.alloc(64, 0xff) }), 'could not be decompressed'],
    [withEntry({ payload: valid.subarray(0, valid.length >> 1) }), 'could not be decompressed'],
    [withEntry({ declaredSize: source.length + 1 }), 'does not match its declared size'],
  ];
  for (const [buffer, message] of cases) {
    await importZip(page, buffer);
    await page.getByText(message).last().waitFor();
    // The import button is disabled while an import is running.
    await page.locator('mp-store button:has-text("Import .zip"):enabled').waitFor();
  }

  await importZip(page, buildZip(pluginEntries()));
  await assertImportedAndActive(page);
});
