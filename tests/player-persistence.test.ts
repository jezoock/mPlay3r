import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { createPersistence } from '../src/components/mplay3r-app/player-persistence';
import { createDefaultPersistedState, resetStorageAdapter, setStorageAdapter } from '../src/core';
import type { PlayerSnapshot } from '../src/core';

describe('persistence of a player', () => {
  let writes: string[];
  let active: boolean;
  let state: PlayerSnapshot;
  let persistence: ReturnType<typeof createPersistence>;
  const volumes = () => writes.map(json => (JSON.parse(json) as { volume: number }).volume);

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    writes = [];
    active = true;
    state = {
      ...createDefaultPersistedState(),
      status: 'playing',
      currentTrack: null,
      currentIndex: 0,
      currentTime: 12,
      duration: 30,
      buffered: 20,
      errorMessage: 'not kept',
      tracks: [
        { id: '1', src: 'https://example.org/1.mp3', title: 'One', duration: 9, fileName: 'not kept' },
        { id: '2', src: 'blob:2', title: 'Two', isObjectUrl: true },
        { id: '3', src: 'mplay3r://localhost/3', title: 'Three', artist: 'A', album: 'B', format: 'MP3', filePath: '/3.mp3' },
      ],
    } as PlayerSnapshot;
    setStorageAdapter({
      load: async () => null,
      save: async json => void writes.push(json),
    });
    persistence = createPersistence(
      () => active,
      () => state,
    );
  });

  afterEach(() => {
    mock.timers.reset();
    resetStorageAdapter();
  });

  it('writes once for several changes, with the latest state', () => {
    persistence.schedule();
    mock.timers.tick(199);
    state.volume = 0.1;
    persistence.schedule();
    mock.timers.tick(199);
    assert.deepEqual(writes, []);
    state.volume = 0.2;
    mock.timers.tick(1);
    assert.deepEqual(volumes(), [0.2]);
    mock.timers.tick(1000);
    assert.equal(writes.length, 1);
  });

  it('writes in the storage of the platform when it has one', () => {
    const own: string[] = [];
    persistence = createPersistence(
      () => active,
      () => state,
      () => ({ load: async () => null, save: async json => void own.push(json) }),
    );
    persistence.schedule();
    void persistence.flush();
    assert.equal(own.length, 1);
    assert.deepEqual(writes, []);
  });

  it('keeps the settings and the tracks which can be found again, in a fixed order', () => {
    persistence.schedule();
    void persistence.flush();
    assert.equal(
      writes[0],
      JSON.stringify({
        volume: 0.85,
        muted: false,
        balance: 0,
        playbackRate: 1,
        shuffle: false,
        repeat: 'off',
        showRemaining: false,
        palette: state.palette,
        showEqualizer: false,
        showPlaylist: true,
        compact: false,
        equalizer: state.equalizer,
        savedTracks: [
          { id: '1', src: 'https://example.org/1.mp3', title: 'One', duration: 9 },
          { id: '3', src: 'mplay3r://localhost/3', title: 'Three', artist: 'A', album: 'B', format: 'MP3', filePath: '/3.mp3' },
        ],
      }),
    );
  });

  it('calls the adapter before `flush` returns, and only if a write is pending', async () => {
    await persistence.flush();
    assert.equal(writes.length, 0);

    persistence.schedule();
    const written = persistence.flush();
    // The page may be gone after this line.
    assert.equal(writes.length, 1);
    await written;

    await persistence.flush();
    mock.timers.tick(1000);
    assert.equal(writes.length, 1);
  });

  it('waits for the adapter', async () => {
    let end: () => void = () => undefined;
    setStorageAdapter({ load: async () => null, save: () => new Promise(done => (end = done)) });
    let written = false;
    persistence.schedule();
    const done = persistence.flush().then(() => (written = true));
    await Promise.resolve();
    assert.equal(written, false);
    end();
    await done;
  });

  it('writes nothing during a restoration, then what was asked meanwhile', () => {
    persistence.hold();
    persistence.schedule();
    mock.timers.tick(1000);
    void persistence.flush();
    assert.deepEqual(writes, []);

    state.volume = 0.3;
    persistence.resume();
    assert.deepEqual(writes, [], 'grouped with the next changes, like any other');
    mock.timers.tick(200);
    assert.deepEqual(volumes(), [0.3]);
  });

  it('writes nothing after a restoration without any change', () => {
    persistence.hold();
    persistence.schedule();
    // A second restoration forgets what was asked during an interrupted one.
    persistence.hold();
    persistence.resume();
    mock.timers.tick(1000);
    assert.deepEqual(writes, []);
  });

  it('writes nothing for a released player, a restoration it interrupts included', () => {
    persistence.hold();
    persistence.schedule();
    active = false;
    persistence.resume();
    persistence.schedule();
    mock.timers.tick(1000);
    void persistence.flush();
    assert.deepEqual(writes, []);

    // Back in the page.
    active = true;
    persistence.schedule();
    mock.timers.tick(200);
    assert.equal(writes.length, 1);
  });

  it('still writes a change made before persistence was turned off', () => {
    persistence.schedule();
    active = false;
    mock.timers.tick(200);
    assert.equal(writes.length, 1);
  });
});
