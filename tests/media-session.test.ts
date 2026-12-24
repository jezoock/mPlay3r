import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  claimMediaSession,
  getMediaSessionOwner,
  joinMediaSession,
  releaseMediaSession,
  updateMediaSessionMetadata,
  updateMediaSessionState,
} from '../src/components/mplay3r-app/media-session';
import type { MediaSessionPlayer } from '../src/components/mplay3r-app/media-session';
import type { PlaybackStatus, Track } from '../src/core';

const globals = globalThis as Record<string, unknown>;
const METHODS = ['play', 'pause', 'stop', 'previous', 'next', 'seekRelative'];

describe('MediaSession shared by the players of a page', () => {
  let log: string[];
  let handlers: Record<string, (() => void) | null>;
  let players: MediaSessionPlayer[];

  const createPlayer = (name: string, status: PlaybackStatus = 'stopped') => {
    const methods = METHODS.map(method => [method, async (...args: unknown[]) => void log.push([name, method, ...args].join(' '))]);
    const track = { id: name, src: name, title: name } as Track;
    const player = { status, playlist: { getCurrentTrack: () => track }, ...Object.fromEntries(methods) } as MediaSessionPlayer;
    players.push(player);
    return player;
  };
  /** What was written since the last call. */
  const written = () => log.splice(0);

  beforeEach(() => {
    log = [];
    handlers = {};
    players = [];
    const mediaSession = {
      setActionHandler(action: string, handler: (() => void) | null) {
        const changed = Boolean(handlers[action]) !== Boolean(handler);
        handlers[action] = handler;
        if (action === 'play' && changed) {
          log.push(handler ? 'handlers on' : 'handlers off');
        }
      },
      set metadata(value: { title: string } | null) {
        log.push(`metadata ${value?.title}`);
      },
      set playbackState(value: string) {
        log.push(`state ${value}`);
      },
    };
    Object.defineProperty(navigator, 'mediaSession', { value: mediaSession, configurable: true });
    globals.MediaMetadata = class {
      constructor(init: object) {
        Object.assign(this, init);
      }
    };
  });

  afterEach(() => {
    players.forEach(releaseMediaSession);
    assert.equal(getMediaSessionOwner(), undefined);
    delete (navigator as unknown as Record<string, unknown>).mediaSession;
    delete globals.MediaMetadata;
  });

  it('gives the session to the last player loaded, as long as none is used', () => {
    const [a, b] = [createPlayer('a'), createPlayer('b')];
    joinMediaSession(a);
    assert.equal(getMediaSessionOwner(), a);
    assert.deepEqual(written(), ['handlers on', 'state none']);
    joinMediaSession(b);
    assert.equal(getMediaSessionOwner(), b);
    assert.deepEqual(written(), ['metadata undefined', 'state none']);
  });

  it('does not take the session from a player which plays or is paused', () => {
    for (const status of ['playing', 'paused'] as const) {
      const [a, b] = [createPlayer('a', status), createPlayer('b')];
      joinMediaSession(a);
      written();
      joinMediaSession(b);
      joinMediaSession(b);
      assert.equal(getMediaSessionOwner(), a);
      assert.deepEqual(written(), []);
      releaseMediaSession(b);
      releaseMediaSession(a);
    }
  });

  it('follows the player which starts, with its track and its status', () => {
    const [a, b] = [createPlayer('a'), createPlayer('b')];
    joinMediaSession(a);
    joinMediaSession(b);
    written();
    a.status = 'playing';
    claimMediaSession(a);
    assert.equal(getMediaSessionOwner(), a);
    assert.deepEqual(written(), ['metadata a', 'state playing']);
  });

  it('ignores the players which do not own the session', () => {
    const [a, b] = [createPlayer('a', 'playing'), createPlayer('b')];
    joinMediaSession(a);
    joinMediaSession(b);
    written();
    updateMediaSessionMetadata(b, b.playlist.getCurrentTrack());
    updateMediaSessionState(b);
    assert.deepEqual(written(), []);
    updateMediaSessionMetadata(a, null);
    a.status = 'loading';
    updateMediaSessionState(a);
    assert.deepEqual(written(), ['metadata undefined', 'state none']);
  });

  it('clears the session before handing it over to the previous player', () => {
    const [a, b, c] = [createPlayer('a', 'paused'), createPlayer('b'), createPlayer('c', 'playing')];
    [a, b, c].forEach(claimMediaSession);
    releaseMediaSession(b);
    written();
    releaseMediaSession(c);
    assert.equal(c.status, 'stopped');
    assert.equal(getMediaSessionOwner(), a);
    assert.deepEqual(written(), ['handlers off', 'metadata undefined', 'state none', 'handlers on', 'metadata a', 'state paused']);

    releaseMediaSession(a);
    assert.deepEqual(written(), ['handlers off', 'metadata undefined', 'state none']);
    assert.ok(Object.values(handlers).every(handler => handler === null));
  });

  it('lets a player which does not own the session leave without a trace', () => {
    const [a, b] = [createPlayer('a', 'playing'), createPlayer('b', 'paused')];
    joinMediaSession(a);
    joinMediaSession(b);
    written();
    releaseMediaSession(b);
    releaseMediaSession(b);
    assert.deepEqual([written(), b.status, getMediaSessionOwner()], [[], 'paused', a]);
  });

  it('sends the media keys to the owner', () => {
    const [a, b] = [createPlayer('a'), createPlayer('b')];
    joinMediaSession(a);
    joinMediaSession(b);
    written();
    for (const action of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward']) {
      handlers[action]?.();
    }
    assert.deepEqual(written(), ['b play', 'b pause', 'b stop', 'b previous', 'b next', 'b seekRelative -10', 'b seekRelative 10']);
  });

  it('goes on with a browser which refuses a part of it, and still tells who is in use', () => {
    const refuse = () => {
      throw new TypeError('unsupported');
    };
    const mediaSession = Object.defineProperties(
      { setActionHandler: refuse },
      { metadata: { set: refuse }, playbackState: { set: refuse } },
    );
    Object.defineProperty(navigator, 'mediaSession', { value: mediaSession, configurable: true });
    const a = createPlayer('a', 'playing');
    joinMediaSession(a);
    assert.equal(getMediaSessionOwner(), a);
    releaseMediaSession(a);

    delete (navigator as unknown as Record<string, unknown>).mediaSession;
    joinMediaSession(a);
    assert.equal(getMediaSessionOwner(), a);
  });
});
