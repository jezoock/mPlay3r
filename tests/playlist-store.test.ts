import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PlaylistStore } from '../src/core/playlist-store';
import type { TrackInput } from '../src/core/types';

describe('PlaylistStore', () => {
  it('adds tracks, tracks current selection, and filters by query', () => {
    const store = new PlaylistStore();
    const added = store.addTracks([
      { id: 'a', src: 'a.mp3', title: 'Sunrise', artist: 'Alpha' },
      { id: 'b', src: 'b.flac', title: 'Midnight', artist: 'Beta' },
      { id: 'c', src: 'c.ogg', title: 'Dawn', artist: 'Alpha' },
    ]);

    assert.equal(added.length, 3);
    assert.equal(store.getCurrentIndex(), 0);
    assert.equal(store.getCurrentTrack()?.id, 'a');
    assert.equal(store.getFilteredTracks('alpha').length, 2);
    assert.equal(store.getFilteredTracks('flac').length, 1);
  });

  it('handles repeat off, all, and one transitions cleanly', () => {
    const store = new PlaylistStore();
    store.addTracks([
      { id: '1', src: '1.mp3', title: 'One' },
      { id: '2', src: '2.mp3', title: 'Two' },
    ]);

    assert.equal(store.next(true).track?.id, '2');
    assert.equal(store.next(true).action, 'stop');

    store.setRepeat('all');
    assert.equal(store.next(true).track?.id, '1');

    store.setRepeat('one');
    const repeatOne = store.next(true);
    assert.equal(repeatOne.action, 'restart');
    assert.equal(repeatOne.track?.id, '1');

    // Manual next still advances even in repeat-one mode.
    const manualNext = store.next(false);
    assert.equal(manualNext.action, 'play');
    assert.equal(manualNext.track?.id, '2');
  });

  it('implements Winamp previous behavior (>3s restarts current track)', () => {
    const store = new PlaylistStore();
    store.addTracks([
      { id: '1', src: '1.mp3', title: 'One' },
      { id: '2', src: '2.mp3', title: 'Two' },
    ]);
    store.selectTrack(1);

    assert.equal(store.previous(8).action, 'restart');
    assert.equal(store.getCurrentTrack()?.id, '2');

    const prev = store.previous(1.2);
    assert.equal(prev.action, 'play');
    assert.equal(prev.track?.id, '1');
  });

  it('reorders tracks via ds-sortable ids while preserving active track pointer', () => {
    const store = new PlaylistStore();
    store.addTracks([
      { id: 't1', src: '1.mp3', title: 'One' },
      { id: 't2', src: '2.mp3', title: 'Two' },
      { id: 't3', src: '3.mp3', title: 'Three' },
    ]);
    store.selectTrack('t2');

    store.reorderByIds(['t3', 't1', 't2']);
    assert.deepEqual(
      store.getTracks().map(t => t.id),
      ['t3', 't1', 't2'],
    );
    assert.equal(store.getCurrentIndex(), 2);
    assert.equal(store.getCurrentTrack()?.id, 't2');
  });

  it('revokes object URLs on remove and clear', () => {
    const revoked: string[] = [];
    const store = new PlaylistStore({ revokeUrl: url => revoked.push(url) });
    store.addTracks([
      { id: 'b1', src: 'blob:track-1', title: 'Blob 1', isObjectUrl: true },
      { id: 'b2', src: 'blob:track-2', title: 'Blob 2', isObjectUrl: true },
      { id: 'r1', src: 'https://example.com/3.mp3', title: 'Remote' },
    ]);

    store.removeTrack('b1');
    assert.deepEqual(revoked, ['blob:track-1']);
    assert.equal(store.getCurrentTrack()?.id, 'b2');

    store.clear();
    assert.deepEqual(revoked, ['blob:track-1', 'blob:track-2']);
    assert.equal(store.getCurrentTrack(), null);
  });

  it('visits every track once in shuffle mode and leaves filtered-out tracks in place on reorder', () => {
    const store = new PlaylistStore();
    store.addTracks([
      { id: '1', src: '1.mp3', title: 'Alpha' },
      { id: '2', src: '2.mp3', title: 'Beta' },
      { id: '3', src: '3.mp3', title: 'Gamma' },
      { id: '4', src: '4.mp3', title: 'Delta' },
    ]);

    store.setShuffle(true);
    const visited = new Set<string>();
    const first = store.getCurrentTrack();
    assert.ok(first);
    visited.add(first.id);

    for (let i = 0; i < 3; i += 1) {
      const step = store.next(true);
      assert.equal(step.action, 'play');
      assert.ok(step.track);
      visited.add(step.track.id);
    }
    assert.equal(visited.size, 4);
    assert.equal(store.next(true).action, 'stop');

    // Partial reorder (e.g. while filtered) only shuffles the cited tracks among their own positions.
    store.setShuffle(false);
    store.reorderByIds(['4', '2']);
    assert.deepEqual(
      store.getTracks().map(t => t.id),
      ['1', '4', '3', '2'],
    );
  });

  it('reorders filtered tracks in place and keeps the current track', () => {
    const store = new PlaylistStore();
    store.addTracks(['hide1', 'ZZ1', 'hide2', 'ZZ2', 'hide3'].map(id => ({ id, src: `${id}.mp3`, title: id })));
    store.selectTrack('ZZ1');

    assert.equal(store.reorderByIds(['ZZ2', 'ZZ1', 'unknown', 'ZZ2']), true);

    assert.deepEqual(
      store.getTracks().map(t => t.id),
      ['hide1', 'ZZ2', 'hide2', 'ZZ1', 'hide3'],
    );
    assert.equal(store.getCurrentTrack()?.id, 'ZZ1');
    assert.equal(store.getCurrentIndex(), 3);
  });

  it('loses no track on reorder when two of them share an id', () => {
    const store = new PlaylistStore();
    store.addTracks(['a', 'b', 'a'].map((id, index) => ({ id, src: `${index}.mp3` })));

    store.reorderByIds(['b', 'a', 'a']);

    assert.deepEqual(
      store
        .getTracks()
        .map(t => t?.src)
        .sort(),
      ['0.mp3', '1.mp3', '2.mp3'],
    );
  });

  it('keeps usable tracks when others carry wrong types', () => {
    const store = new PlaylistStore();
    const inputs = [
      { src: 'a.wav', title: 1999, artist: 2000, album: 1, format: 3, id: 4 },
      null,
      { title: 'no source' },
      { src: 'b.wav', title: {}, filePath: false, fileName: 5 },
    ] as unknown as TrackInput[];

    const added = store.addTracks(inputs);

    assert.deepEqual(
      added.map(t => [t.title, t.artist, t.album, t.format]),
      [
        ['1999', '2000', '1', '3'],
        ['b', undefined, undefined, 'WAV'],
      ],
    );
    assert.equal(added[0].id, '4');
    assert.equal(added[1].fileName, '5');
    assert.equal(added[1].filePath, undefined);
  });

  describe('with missing files', () => {
    /** One letter per track: `a.b` has a missing track between two others. */
    const create = (pattern: string) => {
      const store = new PlaylistStore();
      store.addTracks(
        [...pattern].map((letter, index) => ({ id: letter === '.' ? `gone${index}` : letter, src: letter, missing: letter === '.' })),
      );
      return store;
    };
    const current = (store: PlaylistStore) => store.getCurrentTrack()?.id;

    it('starts from the first track which is there, whenever it is added', () => {
      assert.equal(current(create('..a.')), 'a');
      const store = create('..');
      assert.equal(current(store), 'gone0');
      store.addTracks([{ id: 'b', src: 'b' }]);
      assert.equal(current(store), 'b');
    });

    it('skips them in both directions', () => {
      const store = create('a..b.');
      assert.deepEqual([store.next().track?.id, store.previous().track?.id], ['b', 'a']);
      assert.deepEqual([store.next(true).track?.id, store.getCurrentIndex()], ['b', 3]);
    });

    it('stays on the current track when there is no other one in this direction', () => {
      const store = create('.a..');
      assert.deepEqual(store.next(true), { action: 'stop', track: null, index: 1 });
      assert.equal(current(store), 'a');
      const back = store.previous();
      assert.deepEqual([back.action, back.track?.id, back.index, current(store)], ['restart', 'a', 1, 'a']);
    });

    it('goes round with repeat', () => {
      const store = create('.a.b.');
      store.setRepeat('all');
      assert.deepEqual(
        [1, 2, 3].map(() => store.next(true).track?.id),
        ['b', 'a', 'b'],
      );
      assert.deepEqual(
        [1, 2, 3].map(() => store.previous().track?.id),
        ['a', 'b', 'a'],
      );
      store.setRepeat('one');
      assert.deepEqual([store.next(true).action, store.next(false).track?.id], ['restart', 'b']);
    });

    it('ends when every file is missing', () => {
      for (const repeat of ['off', 'one', 'all'] as const) {
        for (const shuffle of [false, true]) {
          const store = create('...');
          store.setRepeat(repeat);
          store.setShuffle(shuffle);
          for (const result of [store.next(true), store.next(), store.previous()]) {
            assert.deepEqual(result, { action: 'stop', track: null, index: 0 }, `${repeat} ${shuffle}`);
          }
        }
      }
    });

    it('plays every other track once in shuffle mode, and can go back', () => {
      const store = create('a.b.c.d..');
      store.setShuffle(true);
      const played = [current(store)];
      for (let result = store.next(true); result.action === 'play'; result = store.next(true)) {
        played.push(result.track?.id);
      }
      assert.deepEqual([...played].sort(), ['a', 'b', 'c', 'd']);
      assert.equal(current(store), played[3]);
      assert.equal(store.previous().track?.id, played[2]);
    });

    it('moves to a track which is there when the current one is removed', () => {
      const store = create('.a.b.');
      assert.equal(store.removeTrack('a').nextTrack?.id, 'b');
      assert.equal(store.removeTrack('b').nextTrack?.id, 'gone4');
      store.addTracks([{ id: 'c', src: 'c' }]);
      assert.equal(store.removeTrack('gone0').nextTrack?.id, 'c');
    });
  });

  it('derives title and format from a native path containing "#"', () => {
    const store = new PlaylistStore();
    const [track] = store.addTracks([{ src: 'mplay3r://localhost/x', filePath: '/music/Song #1.mp3' }]);
    assert.equal(track.title, 'Song #1');
    assert.equal(track.format, 'MP3');
  });
});
