import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { callPlayer, createWav, setupHarness, waitFor, waitForState } from './helpers.mjs';

const harness = setupHarness();

const titles = state => state.tracks.map(track => track.title);
const wavFile = (name, seconds = 2) => ({ name, mimeType: 'audio/wav', buffer: createWav({ seconds }) });
const fileInput = (page, accept) => page.locator(`mplay3r-app input[type="file"][accept*="${accept}"]`).first();

test('a track with a numeric title does not prevent the playlist from loading', async t => {
  harness.server.setFile(
    '/numeric.html',
    (await readFile(new URL('../../www/index.html', import.meta.url), 'utf8')).replace(
      /<mplay3r-app\b/,
      `<mplay3r-app tracks='[{"src":"/wav/a.wav","title":1999},{"src":"/wav/b.wav"}]' persist="false"`,
    ),
  );
  const { page } = await harness.open(t, { path: '/numeric.html' });

  const state = await waitForState(page, s => s.tracks.length === 2);

  assert.deepEqual(titles(state), ['1999', 'b']);
});

test('reordering a filtered playlist leaves the hidden tracks in place', async t => {
  const { page } = await harness.open(t);
  const names = ['hide1', 'ZZ1', 'hide2', 'ZZ2', 'hide3'];
  await callPlayer(page, 'addTracks', [names.map(title => ({ src: harness.server.wavUrl(title), title }))]);
  await page.locator('mplay3r-app .mp-playlist__search-input').fill('ZZ');
  const rows = page.locator('mplay3r-app .mp-track');
  await waitFor(async () => (await rows.count()) === 2, { message: 'filter not applied' });

  // Pick up the first visible row with the keyboard, move it down and drop it.
  await rows.first().focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');

  const state = await waitForState(page, s => titles(s)[1] !== 'ZZ1');
  assert.deepEqual(titles(state), ['hide1', 'ZZ2', 'hide2', 'ZZ1', 'hide3']);
  assert.equal(state.currentTrack.title, 'hide1');

  await page.locator('mplay3r-app .mp-playlist__search-input').fill('');
  await waitFor(async () => (await rows.count()) === 5, { message: 'filter not cleared' });
  assert.deepEqual(await page.locator('mplay3r-app .mp-track__title').allTextContents(), ['hide1', 'ZZ2', 'hide2', 'ZZ1', 'hide3']);
});

test('added files keep their order, and an unreadable one does not block the others', async t => {
  const { page } = await harness.open(t, {
    initScript: () => {
      const text = Blob.prototype.text;
      Blob.prototype.text = function () {
        return this.name === 'broken.m3u8' ? Promise.reject(new Error('unreadable')) : text.call(this);
      };
    },
  });
  const names = Array.from({ length: 15 }, (_, i) => `track ${String.fromCharCode(65 + i)}.wav`);
  const files = names.map(name => wavFile(name));
  files.splice(3, 0, { name: 'broken.m3u8', mimeType: 'audio/x-mpegurl', buffer: Buffer.from('#EXTM3U\n') });

  await fileInput(page, 'm3u').setInputFiles(files);

  const state = await waitForState(page, s => s.tracks.length === names.length);
  assert.deepEqual(
    titles(state),
    names.map(name => name.slice(0, -4)),
  );
});

test('an exported playlist names the local files and can be imported again', async t => {
  const { page } = await harness.open(t);
  const names = ['été à Paris.wav', '#1 hit.wav', 'Song #2.wav'];
  await fileInput(page, 'm3u').setInputFiles(names.map((name, i) => wavFile(name, 2 + i)));
  const added = await waitForState(page, s => s.tracks.length === 3);
  // Durations are only known once a track is loaded: play each of them.
  for (const [index, track] of added.tracks.entries()) {
    await callPlayer(page, 'playTrack', [track.id]);
    await waitForState(page, s => Math.round(s.tracks[index].duration ?? 0) === 2 + index);
  }
  await callPlayer(page, 'stop');

  const downloading = page.waitForEvent('download');
  await callPlayer(page, 'exportPlaylist');
  const content = await readFile(await (await downloading).path(), 'utf8');

  assert.ok(!content.includes('blob:'), content);
  assert.deepEqual(
    content.split('\n').filter(line => line && !line.startsWith('#')),
    ['été à Paris.wav', './#1 hit.wav', 'Song #2.wav'],
  );

  await callPlayer(page, 'clearPlaylist');
  // The relative names lead nowhere on the test server: the entries only have to be listed.
  await fileInput(page, 'm3u').setInputFiles({ name: 'back.m3u8', mimeType: 'audio/x-mpegurl', buffer: Buffer.from(content) });
  const state = await waitForState(page, s => s.tracks.length === 3);

  assert.deepEqual(titles(state), ['été à Paris', '#1 hit', 'Song #2']);
  assert.deepEqual(
    state.tracks.map(track => track.duration),
    [2, 3, 4],
  );
});
