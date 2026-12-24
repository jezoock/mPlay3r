import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AudioEngine, dbToLinearGain } from '../src/core/audio-engine';
import { EQ_FREQUENCIES } from '../src/core/constants';

function createMockAudioParam(initial = 0) {
  return {
    value: initial,
    setTargetAtTime(val: number) {
      this.value = val;
    },
  };
}

function createMockAudioEnvironment() {
  const listeners = new Map<string, Array<() => void>>();
  const audioEl = {
    src: '',
    preload: '',
    crossOrigin: null as string | null,
    currentTime: 0,
    duration: 200,
    volume: 1,
    muted: false,
    buffered: { length: 1, end: () => 120 },
    error: null as { code: number } | null,
    removeAttribute() {
      this.crossOrigin = null;
    },
    load() {
      // mock load
    },
    async play() {
      listeners.get('playing')?.forEach(fn => fn());
    },
    pause() {
      listeners.get('pause')?.forEach(fn => fn());
    },
    addEventListener(type: string, fn: () => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter(other => other !== fn),
      );
    },
    emit(type: string) {
      listeners.get(type)?.forEach(fn => fn());
    },
  };

  const gains: Array<{ gain: ReturnType<typeof createMockAudioParam>; connect: () => void }> = [];
  const filters: Array<{
    type: string;
    frequency: ReturnType<typeof createMockAudioParam>;
    Q: ReturnType<typeof createMockAudioParam>;
    gain: ReturnType<typeof createMockAudioParam>;
    connect: () => void;
  }> = [];
  const panner = { pan: createMockAudioParam(0), connect: () => undefined };
  const analyser = { fftSize: 0, smoothingTimeConstant: 0, connect: () => undefined };

  const audioContext = {
    state: 'running',
    currentTime: 0,
    destination: {},
    async resume() {
      this.state = 'running';
    },
    async close() {
      this.state = 'closed';
    },
    createMediaElementSource() {
      return { connect: () => undefined };
    },
    createGain() {
      const node = { gain: createMockAudioParam(1), connect: () => undefined };
      gains.push(node);
      return node;
    },
    createBiquadFilter() {
      const node = {
        type: '',
        frequency: createMockAudioParam(0),
        Q: createMockAudioParam(1),
        gain: createMockAudioParam(0),
        connect: () => undefined,
      };
      filters.push(node);
      return node;
    },
    createStereoPanner() {
      return panner;
    },
    createAnalyser() {
      return analyser;
    },
  };

  return { audioEl, audioContext, gains, filters, panner, analyser };
}

describe('AudioEngine Web Audio DSP graph', () => {
  it('builds 10-band Winamp EQ + preamp + panner + master gain + analyser lazily on play', async () => {
    const env = createMockAudioEnvironment();
    const statuses: string[] = [];
    const engine = new AudioEngine(
      { onStatusChange: s => statuses.push(s) },
      {
        createAudioElement: () => env.audioEl as unknown as HTMLAudioElement,
        createAudioContext: () => env.audioContext as unknown as AudioContext,
      },
    );

    assert.equal(engine.getAnalyserNode(), null);
    await engine.play('blob:song');

    assert.equal(engine.getStatus(), 'playing');
    assert.equal(env.filters.length, EQ_FREQUENCIES.length);
    assert.deepEqual(
      env.filters.map(f => f.frequency.value),
      [...EQ_FREQUENCIES],
    );
    assert.ok(engine.getAnalyserNode() !== null);
    assert.ok(statuses.includes('playing'));
  });

  it('applies EQ presets, manual band changes, bypass, volume, mute, and balance', async () => {
    const env = createMockAudioEnvironment();
    const engine = new AudioEngine(
      {},
      {
        createAudioElement: () => env.audioEl as unknown as HTMLAudioElement,
        createAudioContext: () => env.audioContext as unknown as AudioContext,
      },
    );

    await engine.play('blob:song');
    const [preampNode, masterGainNode] = env.gains;

    engine.applyEqPreset('rock');
    assert.equal(engine.getEqualizerState().preset, 'rock');
    assert.equal(env.filters[0].gain.value, 4.8);
    assert.equal(env.filters[3].gain.value, -4.8);

    engine.setPreamp(6);
    assert.ok(Math.abs(preampNode.gain.value - dbToLinearGain(6)) < 1e-6);

    // Bypass EQ cleanly flattens preamp and all 10 bands without losing saved values.
    engine.setEqualizerEnabled(false);
    assert.equal(preampNode.gain.value, 1);
    assert.ok(env.filters.every(f => f.gain.value === 0));
    assert.equal(engine.getEqualizerState().bands[0], 4.8);

    // Re-enable restores saved gains.
    engine.setEqualizerEnabled(true);
    assert.equal(env.filters[0].gain.value, 4.8);

    // Volume, mute, and stereo balance.
    engine.setVolume(0.5);
    assert.equal(masterGainNode.gain.value, 0.5);
    engine.toggleMute();
    assert.equal(masterGainNode.gain.value, 0);
    engine.toggleMute();
    assert.equal(masterGainNode.gain.value, 0.5);

    engine.setBalance(-0.75);
    assert.equal(env.panner.pan.value, -0.75);

    engine.resetEqualizer();
    assert.equal(engine.getEqualizerState().preset, 'flat');
    assert.ok(env.filters.every(f => f.gain.value === 0));

    // Seek clamping within duration [0..200].
    assert.equal(engine.seek(999), 200);
    assert.equal(engine.seek(-10), 0);
    assert.equal(engine.seek(42.5), 42.5);

    // Destroy cleans up AudioContext & analyser reference.
    engine.destroy();
    assert.equal(engine.getStatus(), 'stopped');
    assert.equal(engine.getAnalyserNode(), null);
    assert.equal(engine.getAudioContext(), null);
  });

  it('falls back cleanly to HTMLAudioElement when Web Audio API throws and surfaces media errors', async () => {
    const env = createMockAudioEnvironment();
    const errors: string[] = [];
    const engine = new AudioEngine(
      { onError: msg => errors.push(msg) },
      {
        createAudioElement: () => env.audioEl as unknown as HTMLAudioElement,
        createAudioContext: () => {
          throw new Error('AudioContext unavailable');
        },
      },
    );

    await engine.play('https://example.com/demo.mp3');
    assert.equal(env.audioEl.crossOrigin, 'anonymous');
    assert.equal(engine.getStatus(), 'playing');

    engine.setVolume(0.4);
    assert.equal(env.audioEl.volume, 0.4);
    engine.setMuted(true);
    assert.equal(env.audioEl.muted, true);

    env.audioEl.error = { code: 4 };
    env.audioEl.emit('error');
    assert.equal(engine.getStatus(), 'error');
    assert.equal(errors[0], 'Audio format or source is not supported.');
  });

  it('controls playbackRate in [0.5, 2], preserves pitch, and re-applies speed across source loads', async () => {
    const env = createMockAudioEnvironment();
    const audio = env.audioEl as unknown as {
      playbackRate?: number;
      defaultPlaybackRate?: number;
      preservesPitch?: boolean;
      load: () => void;
    };
    // Simulate real browser behavior where audio.load() resets playbackRate to 1.
    const origLoad = audio.load.bind(audio);
    audio.load = () => {
      origLoad();
      audio.playbackRate = 1;
    };

    const engine = new AudioEngine(
      {},
      {
        createAudioElement: () => env.audioEl as unknown as HTMLAudioElement,
        createAudioContext: () => env.audioContext as unknown as AudioContext,
      },
    );

    assert.equal(engine.getPlaybackRate(), 1);
    assert.equal(audio.preservesPitch, true);

    assert.equal(engine.setPlaybackRate(1.5), 1.5);
    assert.equal(audio.playbackRate, 1.5);
    assert.equal(audio.defaultPlaybackRate, 1.5);
    assert.equal(audio.preservesPitch, true);

    // Clamping bounds [0.5, 2] & non-finite fallback to 1
    assert.equal(engine.setPlaybackRate(0.1), 0.5);
    assert.equal(engine.setPlaybackRate(5), 2);
    assert.equal(engine.setPlaybackRate(Number.NaN), 1);

    // Speed must survive loadSource() and loadedmetadata events.
    engine.setPlaybackRate(1.25);
    engine.loadSource('https://example.com/podcast-ep1.mp3');
    assert.equal(audio.playbackRate, 1.25);

    audio.playbackRate = 1;
    env.audioEl.emit('loadedmetadata');
    assert.equal(audio.playbackRate, 1.25);
  });
});

function createDeferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** Engine whose `audio.play()` calls stay pending until the test settles them through `plays`. */
function createControlledEngine() {
  const env = createMockAudioEnvironment();
  const plays: Array<ReturnType<typeof createDeferred>> = [];
  env.audioEl.play = () => {
    const deferred = createDeferred();
    plays.push(deferred);
    return deferred.promise;
  };
  const statuses: string[] = [];
  const errors: string[] = [];
  let timeUpdates = 0;
  const engine = new AudioEngine(
    {
      onStatusChange: status => statuses.push(status),
      onError: message => errors.push(message),
      onTimeUpdate: () => (timeUpdates += 1),
    },
    {
      createAudioElement: () => env.audioEl as unknown as HTMLAudioElement,
      createAudioContext: () => env.audioContext as unknown as AudioContext,
    },
  );
  return { ...env, engine, plays, statuses, errors, getTimeUpdates: () => timeUpdates };
}

const abortError = () => new DOMException('The play() request was interrupted.', 'AbortError');

describe('AudioEngine states and errors', () => {
  it('ignores a play request replaced by a newer one, however it ends', async () => {
    const { engine, plays, errors, statuses } = createControlledEngine();
    const first = engine.play('blob:1');
    const second = engine.play('blob:2');
    const third = engine.play('blob:3');

    plays[0].reject(abortError());
    plays[1].reject(new Error('late failure of an old source'));
    await Promise.all([first, second]);
    assert.equal(engine.getStatus(), 'loading');

    plays[2].resolve();
    await third;
    assert.equal(engine.getStatus(), 'playing');
    assert.deepEqual(errors, []);
    assert.deepEqual(statuses, ['loading', 'playing']);
  });

  it('stays paused or stopped when a pending play request ends afterwards', async () => {
    for (const [method, expected] of [
      ['pause', 'paused'],
      ['stop', 'stopped'],
    ] as const) {
      for (const outcome of ['resolve', 'reject'] as const) {
        const { engine, plays, errors } = createControlledEngine();
        const playing = engine.play('blob:1');
        engine[method]();
        if (outcome === 'resolve') {
          plays[0].resolve();
        } else {
          plays[0].reject(abortError());
        }
        await playing;
        assert.equal(engine.getStatus(), expected, `${method}, then ${outcome}`);
        assert.deepEqual(errors, []);
      }
    }
  });

  it('is paused when Pause follows Play on a track that was at rest', async () => {
    const { engine, audioEl, plays } = createControlledEngine();
    engine.loadSource('blob:1');
    audioEl.emit('loadedmetadata');
    const playing = engine.play();
    engine.pause();
    plays[0].reject(abortError());
    await playing;
    assert.equal(engine.getStatus(), 'paused');
  });

  it('comes to rest once metadata are loaded, unless playback was requested', () => {
    const { engine, audioEl } = createControlledEngine();
    engine.loadSource('blob:1');
    assert.equal(engine.getStatus(), 'loading');
    audioEl.emit('loadedmetadata');
    assert.equal(engine.getStatus(), 'stopped');

    void engine.play('blob:2');
    audioEl.emit('loadedmetadata');
    assert.equal(engine.getStatus(), 'loading');

    engine.pause();
    audioEl.emit('loadedmetadata');
    assert.equal(engine.getStatus(), 'paused');
  });

  it('is loading while a requested playback waits for data, and only then', () => {
    const { engine, audioEl } = createControlledEngine();
    engine.loadSource('blob:1');
    audioEl.emit('loadedmetadata');
    void engine.play();
    audioEl.emit('waiting');
    assert.equal(engine.getStatus(), 'loading');

    engine.pause();
    audioEl.emit('waiting');
    assert.equal(engine.getStatus(), 'paused');
  });

  it('is playing again after a seek once the position moves, even without a playing event', async () => {
    const { engine, audioEl, plays } = createControlledEngine();
    const audio = audioEl as typeof audioEl & { currentTime: number; paused?: boolean; seeking?: boolean };
    const playing = engine.play('blob:1');
    plays[0].resolve();
    await playing;
    const update = (currentTime: number) => {
      audio.currentTime = currentTime;
      audio.emit('timeupdate');
      return engine.getStatus();
    };

    // The events WebKitGTK sends: `playing` never comes.
    engine.seek(20);
    audio.seeking = true;
    audio.emit('waiting');
    assert.equal(update(20), 'loading');
    audio.seeking = false;
    assert.equal(update(20.9), 'loading');
    assert.equal(update(20.9), 'loading');
    assert.equal(update(21.2), 'playing');

    // Real buffering, then a pause: the position alone must not restart anything.
    audio.emit('waiting');
    assert.equal(update(21.2), 'loading');
    engine.pause();
    audio.paused = true;
    assert.equal(update(21.4), 'paused');
  });

  it('ignores playing and pause events that are already out of date', async () => {
    const { engine, audioEl, plays } = createControlledEngine();
    const audio = audioEl as typeof audioEl & { paused?: boolean };
    const playing = engine.play('blob:1');
    plays[0].resolve();
    await playing;

    engine.stop();
    audio.paused = true;
    audio.emit('playing');
    assert.equal(engine.getStatus(), 'stopped');

    const again = engine.play();
    plays[1].resolve();
    await again;
    audio.paused = false;
    audio.emit('pause');
    assert.equal(engine.getStatus(), 'playing');
  });

  it('reports a refused autoplay even while the AudioContext cannot resume', async () => {
    const { engine, audioContext, plays, errors } = createControlledEngine();
    audioContext.state = 'suspended';
    audioContext.resume = () => new Promise(() => undefined);

    const playing = engine.play('blob:1');
    assert.equal(plays.length, 1);
    plays[0].reject(new DOMException('play() failed because the user did not interact first.', 'NotAllowedError'));
    await playing;

    assert.equal(engine.getStatus(), 'error');
    assert.deepEqual(errors, ['play() failed because the user did not interact first.']);
  });

  it('reports an invalid source once, whichever of the event and the rejection comes first', async () => {
    const message = 'Audio format or source is not supported.';
    for (const eventFirst of [true, false]) {
      const { engine, audioEl, plays, errors } = createControlledEngine();
      const playing = engine.play('blob:bad');
      audioEl.error = { code: 4 };
      if (eventFirst) {
        audioEl.emit('error');
      }
      plays[0].reject(new DOMException('no supported source was found', 'NotSupportedError'));
      await playing;
      if (!eventFirst) {
        audioEl.emit('error');
      }
      assert.deepEqual(errors, [message]);
      assert.equal(engine.getStatus(), 'error');

      // The next bad source is reported too.
      void engine.play('blob:bad-2');
      audioEl.emit('error');
      assert.deepEqual(errors, [message, message]);
    }
  });

  it('emits nothing from destroy() on, and can be destroyed twice', async () => {
    const { engine, audioEl, audioContext, plays, statuses, errors, getTimeUpdates } = createControlledEngine();
    let closed = 0;
    audioContext.close = async () => {
      closed += 1;
    };
    // Like a browser, but synchronously: emptying the source raises an error event.
    let src = '';
    Object.defineProperty(audioEl, 'src', {
      get: () => src,
      set(value: string) {
        src = value;
        if (!value) {
          audioEl.error = { code: 4 };
          audioEl.emit('error');
        }
      },
    });
    const playing = engine.play('blob:1');
    const before = { statuses: [...statuses], times: getTimeUpdates() };

    engine.destroy();
    engine.destroy();
    plays[0].reject(new Error('source removed'));
    await playing;
    for (const type of ['playing', 'pause', 'waiting', 'loadedmetadata', 'timeupdate', 'ended', 'error']) {
      audioEl.emit(type);
    }
    await engine.play('blob:2');
    engine.stop();

    assert.equal(engine.getStatus(), 'stopped');
    assert.equal(engine.getAudioContext(), null);
    assert.equal(src, '');
    assert.equal(plays.length, 1);
    assert.equal(closed, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual({ statuses, times: getTimeUpdates() }, before);
  });

  it('keeps the previous volume, balance, preamp and bands when given a non-finite value', () => {
    const { engine } = createControlledEngine();
    engine.setVolume(0.4);
    engine.setMuted(true);
    engine.setBalance(0.5);
    engine.applyEqPreset('rock');
    const rock = engine.getEqualizerState();

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(engine.setVolume(bad), 0.4);
      assert.equal(engine.isMuted(), true);
      assert.equal(engine.setBalance(bad), 0.5);
      assert.deepEqual(engine.setPreamp(bad), rock);
      assert.deepEqual(engine.setEqBand(0, bad), rock);
      const state = engine.setEqualizerState({ preamp: bad, bands: rock.bands.map((_, i) => (i === 1 ? 3 : bad)) });
      assert.equal(state.preamp, rock.preamp);
      assert.deepEqual(
        state.bands,
        rock.bands.map((value, i) => (i === 1 ? 3 : value)),
      );
      engine.applyEqPreset('rock');
    }
  });
});
