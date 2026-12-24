import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  findMissingTracks,
  locatePlaylistTracks,
  relinkSavedTracks,
  resolveNativePaths,
  toNativePath,
} from '../src/components/mplay3r-app/desktop-tracks';
import type { DesktopAudioFile, PlatformBridge, Track, TrackInput } from '../src/core';
import { parsePlaylistContent } from '../src/core';

const url = (file: string) => `mplay3r://localhost${file}`;

/** A disk where `files` maps the paths which exist to their canonical path. Like the application, it leaves missing files out. */
function createDisk(files: Record<string, string>) {
  const calls: string[][] = [];
  const bridge = {
    async resolveAudioPaths(paths: string[]): Promise<DesktopAudioFile[]> {
      calls.push(paths);
      return paths.flatMap(asked => (files[asked] ? [{ path: files[asked], name: asked, url: url(files[asked]) }] : []));
    },
  } as PlatformBridge;
  return { bridge, calls };
}

describe('tracks of the desktop application', () => {
  it('pairs each path with its file, whatever its spelling and the missing ones', async () => {
    const { bridge, calls } = createDisk({ '/a.mp3': '/a.mp3', '/link.mp3': '/b.mp3', '/b.mp3': '/b.mp3' });

    const found = await resolveNativePaths(bridge, ['/a.mp3', undefined, '/link.mp3', '', '/gone.mp3', '/b.mp3']);

    assert.deepEqual(Array.from(found, ([asked, file]) => [asked, file.path]).sort(), [
      ['/a.mp3', '/a.mp3'],
      ['/b.mp3', '/b.mp3'],
      ['/link.mp3', '/b.mp3'],
    ]);
    // All at once, then alone those whose answer cannot be told from the others.
    assert.deepEqual(calls, [['/a.mp3', '/link.mp3', '/gone.mp3', '/b.mp3'], ['/link.mp3'], ['/gone.mp3']]);
  });

  it('asks nothing more when every answer is paired', async () => {
    const { bridge, calls } = createDisk({ '/a.mp3': '/a.mp3' });
    assert.equal((await resolveNativePaths(bridge, ['/a.mp3', '/gone.mp3'])).size, 1);
    assert.equal(calls.length, 1);
  });

  it('asks a few paths at a time, once each', async () => {
    const paths = Array.from({ length: 40 }, (_, index) => `/link${index}.mp3`);
    let running = 0;
    let most = 0;
    const asked: string[] = [];
    const bridge = {
      async resolveAudioPaths(request: string[]) {
        if (request.length === 1) {
          asked.push(request[0]);
          most = Math.max(most, ++running);
          await new Promise(done => setTimeout(done));
          running -= 1;
        }
        return request.map(item => ({ path: `/real${item}`, name: item, url: url(item) }));
      },
    } as PlatformBridge;

    const found = await resolveNativePaths(bridge, [...paths, ...paths]);

    assert.equal(found.size, 40);
    assert.deepEqual(asked, paths);
    assert.equal(most, 16);
  });

  it('finds nothing without an answer, and lets an error through', async () => {
    const silent = { resolveAudioPaths: async () => null } as unknown as PlatformBridge;
    assert.equal((await resolveNativePaths(silent, ['/a.mp3'])).size, 0);
    const failing = { resolveAudioPaths: async () => Promise.reject(new Error('denied')) } as unknown as PlatformBridge;
    await assert.rejects(resolveNativePaths(failing, ['/a.mp3']), /denied/);
  });

  it('joins a location to the folder of its playlist, on POSIX and on Windows', () => {
    const cases = [
      ['a.mp3', '/', '/a.mp3'],
      ['./Sub/a.mp3', '/music', '/music/Sub/a.mp3'],
      ['..\\up.mp3', '/music', '/music/../up.mp3'],
      ['/abs.mp3', '/music', '/abs.mp3'],
      ['D:\\a.mp3', '/music', 'D:\\a.mp3'],
      ['Sub/a.mp3', 'C:\\', 'C:\\Sub\\a.mp3'],
      ['D:/a.mp3', 'C:\\music', 'D:\\a.mp3'],
      ['\\root.mp3', 'C:\\music', 'C:\\root.mp3'],
      ['.\\a.mp3', '\\\\nas\\music\\lists', '\\\\nas\\music\\lists\\a.mp3'],
      ['\\a.mp3', '\\\\nas\\music\\lists', '\\\\nas\\music\\a.mp3'],
    ];
    for (const [entry, dir, expected] of cases) {
      assert.equal(toNativePath(entry, dir), expected, `${dir} + ${entry}`);
    }
  });

  it('asks for the paths which the application authorizes when the playlist is chosen', async () => {
    // Shared with the tests of `src-tauri/plugin/src/audio_grants.rs`.
    const file = path.join(import.meta.dirname, 'fixtures', 'playlist-paths.json');
    const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      cases: Array<{ name: string; file: string; dir?: string; content: string; asked: string[] }>;
    };
    for (const item of cases) {
      const { bridge, calls } = createDisk({});
      await locatePlaylistTracks(bridge, parsePlaylistContent(item.content, item.file), item.dir ?? '');
      assert.deepEqual(calls.flat(), item.asked, item.name);
    }
  });

  it('keeps every entry of an imported playlist, in order, and marks the missing files', async () => {
    const { bridge } = createDisk({ '/lists/a.mp3': '/real/a.mp3' });
    const entries: TrackInput[] = [
      { src: 'a.mp3', title: 'A', duration: 11 },
      { src: 'gone.mp3', title: 'Gone' },
      { src: 'https://example.org/b.mp3', title: 'Remote' },
      { src: 'a.mp3', title: 'A again' },
    ];

    assert.deepEqual(await locatePlaylistTracks(bridge, entries, '/lists'), {
      missing: 1,
      tracks: [
        { src: url('/real/a.mp3'), filePath: '/real/a.mp3', title: 'A', duration: 11 },
        { src: '/lists/gone.mp3', filePath: '/lists/gone.mp3', title: 'Gone', missing: true },
        entries[2],
        { src: url('/real/a.mp3'), filePath: '/real/a.mp3', title: 'A again' },
      ],
    });
  });

  it('resolves only the known paths of a playlist without a folder', async () => {
    const { bridge, calls } = createDisk({ '/abs.mp3': '/abs.mp3' });
    const entries = [{ src: 'a.mp3' }, { src: 'file:///abs.mp3', filePath: '/abs.mp3' }];
    const { tracks, missing } = await locatePlaylistTracks(bridge, entries, '');
    assert.deepEqual(calls, [['/abs.mp3']]);
    assert.deepEqual([tracks[0], tracks[1].src, missing], [entries[0], url('/abs.mp3'), 0]);
  });

  it('marks the saved tracks whose file is gone, and keeps the others as they were', async () => {
    const saved: TrackInput[] = [
      { id: '1', src: 'mplay3r://old/1', title: 'One', filePath: '/a.mp3' },
      { id: '2', src: 'mplay3r://old/2', filePath: '/gone.mp3' },
      { id: '3', src: 'https://example.org/c.mp3' },
    ];
    const { bridge } = createDisk({ '/a.mp3': '/real/a.mp3' });

    assert.deepEqual(await relinkSavedTracks(bridge, saved), {
      tracks: [
        { id: '1', src: url('/real/a.mp3'), title: 'One', filePath: '/real/a.mp3' },
        { id: '2', src: '/gone.mp3', filePath: '/gone.mp3', missing: true },
        saved[2],
      ],
      missing: 1,
    });
    assert.equal(saved[0].src, 'mplay3r://old/1');
  });

  it('finds the files which are back, without touching the other tracks', async () => {
    const { bridge, calls } = createDisk({ '/back.mp3': '/real/back.mp3' });
    const track = (id: string, fields: Partial<Track>): Track => ({ id, src: `${id}.mp3`, title: id, ...fields });
    const tracks = [
      track('there', { filePath: '/there.mp3' }),
      track('back', { filePath: '/back.mp3', missing: true }),
      track('gone', { filePath: '/gone.mp3', missing: true }),
      track('unknown', { missing: true }),
    ];

    await findMissingTracks(bridge, tracks);

    assert.deepEqual(calls[0], ['/back.mp3', '/gone.mp3']);
    assert.deepEqual(
      tracks.map(item => [item.src, item.filePath, item.missing]),
      [
        ['there.mp3', '/there.mp3', undefined],
        [url('/real/back.mp3'), '/real/back.mp3', undefined],
        ['gone.mp3', '/gone.mp3', true],
        ['unknown.mp3', undefined, true],
      ],
    );
  });
});
