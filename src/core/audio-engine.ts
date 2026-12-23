import { DEFAULT_EQUALIZER_STATE, EQ_FILTER_Q, EQ_FREQUENCIES, EQ_MAX_DB, EQ_MIN_DB, findEqPreset } from './constants';
import { clamp } from './format';
import type { EqualizerState, PlaybackStatus } from './types';

export interface AudioEngineCallbacks {
  onStatusChange?: (status: PlaybackStatus) => void;
  onTimeUpdate?: (time: { currentTime: number; duration: number; buffered: number }) => void;
  onDurationChange?: (duration: number) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

export interface AudioEngineDeps {
  createAudioElement?: () => HTMLAudioElement;
  createAudioContext?: () => AudioContext;
}

/** Minimum supported audio playback rate (0.5×). */
export const MIN_PLAYBACK_RATE = 0.5;

/** Maximum supported audio playback rate (2.0×). */
export const MAX_PLAYBACK_RATE = 2;

const MEDIA_ERROR_MESSAGES: Record<number, string> = {
  1: 'Audio playback aborted.',
  2: 'Network error while loading audio.',
  3: 'Audio decoding failed.',
  4: 'Audio format or source is not supported.',
};

/** Converts gain in decibels to linear Web Audio gain multiplier. */
export function dbToLinearGain(db: number): number {
  return Math.pow(10, clamp(db, EQ_MIN_DB, EQ_MAX_DB) / 20);
}

/**
 * Zero-dependency Web Audio API engine:
 *   HTMLAudioElement -> MediaElementSource -> Preamp (GainNode)
 *   -> 10x Peaking BiquadFilterNode (Winamp 60Hz..16kHz)
 *   -> StereoPannerNode (Balance) -> Master GainNode -> AnalyserNode -> Destination
 *
 * AudioContext is initialized lazily on user playback so idle CPU/RAM stay minimal.
 * Exposes `getAnalyserNode()` and `getAudioContext()` as clean Phase 2 hooks for visualizer & DSP plugins.
 */
export class AudioEngine {
  private audio: HTMLAudioElement;
  private createAudioContext: () => AudioContext;
  private callbacks: AudioEngineCallbacks;

  private audioContext: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private preampNode: GainNode | null = null;
  private eqNodes: BiquadFilterNode[] = [];
  private pannerNode: StereoPannerNode | null = null;
  private masterGainNode: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;

  private status: PlaybackStatus = 'stopped';
  private volume = 0.85;
  private muted = false;
  private balance = 0;
  private playbackRate = 1;
  private equalizer: EqualizerState = {
    ...DEFAULT_EQUALIZER_STATE,
    bands: [...DEFAULT_EQUALIZER_STATE.bands],
  };

  private currentSrc = '';
  private webAudioConnected = false;

  /** Number of the latest playback request: a `play()` call that no longer holds it must not touch the state. */
  private playRequestId = 0;
  /** Whether playback is wanted, i.e. `play()` was called and neither pause, stop, a new source nor an error followed. */
  private playRequested = false;
  /** Position of the last `timeupdate` received while waiting for data. */
  private waitingPosition?: number;
  /** Set when a failed `play()` already reported the media error, whose `error` event is still to come. */
  private mediaErrorReported = false;
  private destroyed = false;
  private audioListeners: Array<[type: string, listener: () => void]> = [];

  constructor(callbacks: AudioEngineCallbacks = {}, deps: AudioEngineDeps = {}) {
    this.callbacks = callbacks;
    this.createAudioContext =
      deps.createAudioContext ??
      (() => {
        const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) {
          throw new Error('Web Audio API is not supported in this environment.');
        }
        return new Ctor();
      });

    this.audio = deps.createAudioElement ? deps.createAudioElement() : new Audio();
    this.audio.preload = 'metadata';
    this.applyPlaybackRate();
    this.bindAudioEvents();
  }

  getStatus(): PlaybackStatus {
    return this.status;
  }

  getVolume(): number {
    return this.volume;
  }

  isMuted(): boolean {
    return this.muted;
  }

  getBalance(): number {
    return this.balance;
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  getEqualizerState(): EqualizerState {
    return {
      enabled: this.equalizer.enabled,
      preamp: this.equalizer.preamp,
      bands: [...this.equalizer.bands],
      preset: this.equalizer.preset,
    };
  }

  getCurrentTime(): number {
    return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
  }

  getDuration(): number {
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }

  getBuffered(): number {
    try {
      if (this.audio.buffered && this.audio.buffered.length > 0) {
        return this.audio.buffered.end(this.audio.buffered.length - 1);
      }
    } catch {
      // Ignore buffered read errors in mock environments.
    }
    return 0;
  }

  /** Phase 2 extension hook: returns the live AnalyserNode for visualizer plugins once audio is initialized. */
  getAnalyserNode(): AnalyserNode | null {
    return this.analyserNode;
  }

  /** Phase 2 extension hook: returns the AudioContext for AudioWorklet / DSP plugins. */
  getAudioContext(): AudioContext | null {
    return this.audioContext;
  }

  loadSource(src: string): void {
    if (this.destroyed) {
      return;
    }
    this.cancelPlayRequest();
    this.mediaErrorReported = false;
    this.currentSrc = src;
    // Request CORS headers for cross-origin streams so Web Audio EQ/Analyser remain active.
    if (/^https?:/i.test(src)) {
      this.audio.crossOrigin = 'anonymous';
    } else {
      this.audio.removeAttribute?.('crossorigin');
    }
    this.audio.src = src;
    this.audio.load();
    this.applyPlaybackRate();
    this.setStatus('loading');
  }

  async play(src?: string): Promise<void> {
    if (src && src !== this.currentSrc) {
      this.loadSource(src);
    }
    if (!this.currentSrc || this.destroyed) {
      return;
    }
    this.playRequestId += 1;
    this.playRequested = true;
    const requestId = this.playRequestId;

    this.ensureWebAudioGraph();
    if (this.audioContext && this.audioContext.state === 'suspended') {
      // Not awaited: when autoplay is refused, resume() stays pending and would hide the NotAllowedError of audio.play().
      // The media element may still play even if resume() rejects.
      this.audioContext.resume().catch(() => undefined);
    }

    this.applyPlaybackRate();
    try {
      await this.audio.play();
      if (requestId === this.playRequestId) {
        this.setStatus('playing');
      }
    } catch (error) {
      // AbortError only means that a pause or another load interrupted the request.
      if (requestId !== this.playRequestId || (error as { name?: string } | null)?.name === 'AbortError') {
        return;
      }
      const mediaMessage = this.getMediaErrorMessage();
      this.mediaErrorReported = mediaMessage !== undefined;
      this.reportError(mediaMessage ?? (error instanceof Error ? error.message : 'Unable to start audio playback.'));
    }
  }

  pause(): void {
    const wasRequested = this.playRequested;
    this.cancelPlayRequest();
    this.audio.pause();
    if (wasRequested || this.status === 'playing' || this.status === 'loading') {
      this.setStatus('paused');
    }
  }

  stop(): void {
    this.cancelPlayRequest();
    this.audio.pause();
    try {
      this.audio.currentTime = 0;
    } catch {
      // Ignore if no media is loaded yet.
    }
    this.setStatus('stopped');
    this.callbacks.onTimeUpdate?.({ currentTime: 0, duration: this.getDuration(), buffered: this.getBuffered() });
  }

  seek(seconds: number): number {
    const duration = this.getDuration();
    const target = duration > 0 ? clamp(seconds, 0, duration) : Math.max(0, seconds);
    this.waitingPosition = undefined;
    try {
      this.audio.currentTime = target;
    } catch {
      // Ignore seek when source has not loaded metadata yet.
    }
    this.callbacks.onTimeUpdate?.({ currentTime: target, duration, buffered: this.getBuffered() });
    return target;
  }

  setVolume(volume: number): number {
    if (!Number.isFinite(volume)) {
      return this.volume;
    }
    this.volume = clamp(volume, 0, 1);
    if (this.volume > 0 && this.muted) {
      this.muted = false;
    }
    this.applyGainAndPan();
    return this.volume;
  }

  setMuted(muted: boolean): boolean {
    this.muted = Boolean(muted);
    this.applyGainAndPan();
    return this.muted;
  }

  toggleMute(): boolean {
    return this.setMuted(!this.muted);
  }

  setBalance(balance: number): number {
    if (!Number.isFinite(balance)) {
      return this.balance;
    }
    this.balance = clamp(balance, -1, 1);
    this.applyGainAndPan();
    return this.balance;
  }

  /** Sets playback speed in the [0.5, 2] range while preserving vocal/musical pitch. */
  setPlaybackRate(rate: number): number {
    const safe = Number.isFinite(rate) ? clamp(rate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE) : 1;
    this.playbackRate = Math.round(safe * 100) / 100;
    this.applyPlaybackRate();
    return this.playbackRate;
  }

  setEqualizerEnabled(enabled: boolean): EqualizerState {
    this.equalizer.enabled = Boolean(enabled);
    this.applyEqualizer();
    return this.getEqualizerState();
  }

  setPreamp(db: number): EqualizerState {
    if (!Number.isFinite(db)) {
      return this.getEqualizerState();
    }
    this.equalizer.preamp = clamp(db, EQ_MIN_DB, EQ_MAX_DB);
    this.equalizer.preset = this.detectMatchingPreset();
    this.applyEqualizer();
    return this.getEqualizerState();
  }

  setEqBand(index: number, db: number): EqualizerState {
    if (index >= 0 && index < EQ_FREQUENCIES.length && Number.isFinite(db)) {
      this.equalizer.bands[index] = clamp(db, EQ_MIN_DB, EQ_MAX_DB);
      this.equalizer.preset = this.detectMatchingPreset();
      this.applyEqualizer();
    }
    return this.getEqualizerState();
  }

  applyEqPreset(presetId: string): EqualizerState {
    const preset = findEqPreset(presetId);
    if (!preset) {
      return this.getEqualizerState();
    }
    this.equalizer.preamp = clamp(preset.preamp, EQ_MIN_DB, EQ_MAX_DB);
    this.equalizer.bands = preset.bands.map(val => clamp(val, EQ_MIN_DB, EQ_MAX_DB));
    this.equalizer.preset = preset.id;
    this.applyEqualizer();
    return this.getEqualizerState();
  }

  setEqualizerState(state: Partial<EqualizerState>): EqualizerState {
    if (typeof state.enabled === 'boolean') {
      this.equalizer.enabled = state.enabled;
    }
    if (typeof state.preamp === 'number' && Number.isFinite(state.preamp)) {
      this.equalizer.preamp = clamp(state.preamp, EQ_MIN_DB, EQ_MAX_DB);
    }
    if (Array.isArray(state.bands) && state.bands.length === EQ_FREQUENCIES.length) {
      this.equalizer.bands = state.bands.map((val, i) =>
        Number.isFinite(val) ? clamp(val, EQ_MIN_DB, EQ_MAX_DB) : this.equalizer.bands[i],
      );
    }
    this.equalizer.preset = state.preset || this.detectMatchingPreset();
    this.applyEqualizer();
    return this.getEqualizerState();
  }

  resetEqualizer(): EqualizerState {
    return this.applyEqPreset('flat');
  }

  /** Releases every resource. Final: nothing is emitted from here on, and the engine cannot play again. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.cancelPlayRequest();
    this.callbacks = {};
    for (const [type, listener] of this.audioListeners) {
      this.audio.removeEventListener?.(type, listener);
    }
    this.audioListeners = [];
    this.status = 'stopped';
    this.audio.pause();
    // An empty source releases the media, but also raises an `error` event: the listeners must be gone by now.
    this.audio.src = '';
    try {
      this.sourceNode?.disconnect();
      this.preampNode?.disconnect();
      this.eqNodes.forEach(node => node.disconnect());
      this.pannerNode?.disconnect();
      this.masterGainNode?.disconnect();
      this.analyserNode?.disconnect();
    } catch {
      // Ignore disconnect errors if nodes were already detached.
    }
    if (this.audioContext && typeof this.audioContext.close === 'function') {
      void this.audioContext.close();
    }
    this.audioContext = null;
    this.sourceNode = null;
    this.preampNode = null;
    this.eqNodes = [];
    this.pannerNode = null;
    this.masterGainNode = null;
    this.analyserNode = null;
    this.webAudioConnected = false;
  }

  private ensureWebAudioGraph(): void {
    if (this.webAudioConnected) {
      return;
    }
    try {
      const ctx = this.createAudioContext();
      const source = ctx.createMediaElementSource(this.audio);
      const preamp = ctx.createGain();
      const filters = EQ_FREQUENCIES.map(frequency => {
        const filter = ctx.createBiquadFilter();
        filter.type = 'peaking';
        filter.frequency.value = frequency;
        filter.Q.value = EQ_FILTER_Q;
        filter.gain.value = 0;
        return filter;
      });
      const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
      const masterGain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.8;

      let tail: AudioNode = source;
      tail.connect(preamp);
      tail = preamp;
      for (const filter of filters) {
        tail.connect(filter);
        tail = filter;
      }
      if (panner) {
        tail.connect(panner);
        tail = panner;
      }
      tail.connect(masterGain);
      masterGain.connect(analyser);
      analyser.connect(ctx.destination);

      this.audioContext = ctx;
      this.sourceNode = source;
      this.preampNode = preamp;
      this.eqNodes = filters;
      this.pannerNode = panner;
      this.masterGainNode = masterGain;
      this.analyserNode = analyser;
      this.webAudioConnected = true;

      // Once routed through Web Audio, HTMLAudioElement volume stays at 1 so masterGainNode controls level smoothly.
      this.audio.volume = 1;
      this.audio.muted = false;
      this.applyEqualizer();
      this.applyGainAndPan();
    } catch {
      // Fallback: continue using HTMLAudioElement volume/mute directly.
      this.applyGainAndPan();
    }
  }

  private applyEqualizer(): void {
    if (!this.audioContext || !this.preampNode || this.eqNodes.length !== EQ_FREQUENCIES.length) {
      return;
    }
    const now = this.audioContext.currentTime;
    const preampLinear = this.equalizer.enabled ? dbToLinearGain(this.equalizer.preamp) : 1;
    setParamSmooth(this.preampNode.gain, preampLinear, now);

    for (let i = 0; i < this.eqNodes.length; i += 1) {
      const targetGain = this.equalizer.enabled ? this.equalizer.bands[i] : 0;
      setParamSmooth(this.eqNodes[i].gain, targetGain, now);
    }
  }

  private applyGainAndPan(): void {
    const effectiveGain = this.muted ? 0 : this.volume;
    if (this.webAudioConnected && this.audioContext && this.masterGainNode) {
      const now = this.audioContext.currentTime;
      setParamSmooth(this.masterGainNode.gain, effectiveGain, now);
      if (this.pannerNode) {
        setParamSmooth(this.pannerNode.pan, this.balance, now);
      }
    } else {
      this.audio.volume = effectiveGain;
      this.audio.muted = this.muted;
    }
  }

  private applyPlaybackRate(): void {
    const media = this.audio as HTMLAudioElement & {
      preservesPitch: boolean;
      mozPreservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    try {
      media.defaultPlaybackRate = this.playbackRate;
      media.playbackRate = this.playbackRate;
      media.preservesPitch = true;
      if ('mozPreservesPitch' in media) {
        media.mozPreservesPitch = true;
      }
      if ('webkitPreservesPitch' in media) {
        media.webkitPreservesPitch = true;
      }
    } catch {
      // Ignore playbackRate assignment errors in restricted environments.
    }
  }

  private detectMatchingPreset(): string {
    const isFlat = Math.abs(this.equalizer.preamp) < 0.05 && this.equalizer.bands.every(v => Math.abs(v) < 0.05);
    return isFlat ? 'flat' : 'custom';
  }

  private setStatus(status: PlaybackStatus): void {
    if (this.status !== status) {
      this.status = status;
      this.callbacks.onStatusChange?.(status);
    }
  }

  /** Makes the current `play()` call, if any, stale. */
  private cancelPlayRequest(): void {
    this.playRequestId += 1;
    this.playRequested = false;
  }

  private getMediaErrorMessage(): string | undefined {
    const error = this.audio.error;
    return error ? (MEDIA_ERROR_MESSAGES[error.code] ?? 'Unable to load audio source.') : undefined;
  }

  private reportError(message: string): void {
    this.cancelPlayRequest();
    this.setStatus('error');
    this.callbacks.onError?.(message);
  }

  /** After a seek, WebKitGTK plays again without a `playing` event: only the position tells that the wait is over. */
  private detectResumedPlayback(): void {
    if (this.status !== 'loading' || !this.playRequested || this.audio.paused || this.audio.seeking) {
      return;
    }
    const position = this.getCurrentTime();
    if (this.waitingPosition !== undefined && position > this.waitingPosition) {
      this.setStatus('playing');
    }
    this.waitingPosition = position;
  }

  private listen(type: string, listener: () => void): void {
    this.audio.addEventListener(type, listener);
    this.audioListeners.push([type, listener]);
  }

  private bindAudioEvents(): void {
    // Media events are queued: `audio.paused` tells whether a `playing` or `pause` event is already out of date.
    this.listen('playing', () => {
      if (this.audio.paused !== true) {
        this.setStatus('playing');
      }
    });
    this.listen('pause', () => {
      if (this.audio.paused !== false && this.status !== 'stopped' && this.status !== 'error') {
        this.setStatus('paused');
      }
    });
    this.listen('waiting', () => {
      this.waitingPosition = undefined;
      if (this.status === 'playing' || this.playRequested) {
        this.setStatus('loading');
      }
    });
    this.listen('loadedmetadata', () => {
      this.applyPlaybackRate();
      const duration = this.getDuration();
      if (duration > 0) {
        this.callbacks.onDurationChange?.(duration);
      }
      this.callbacks.onTimeUpdate?.({ currentTime: this.getCurrentTime(), duration, buffered: this.getBuffered() });
      if (this.status === 'loading' && !this.playRequested) {
        this.setStatus('stopped');
      }
    });
    this.listen('timeupdate', () => {
      this.detectResumedPlayback();
      this.callbacks.onTimeUpdate?.({
        currentTime: this.getCurrentTime(),
        duration: this.getDuration(),
        buffered: this.getBuffered(),
      });
    });
    this.listen('ended', () => {
      this.callbacks.onEnded?.();
    });
    this.listen('error', () => {
      if (this.mediaErrorReported) {
        this.mediaErrorReported = false;
        return;
      }
      this.reportError(this.getMediaErrorMessage() ?? 'Unable to load audio source.');
    });
  }
}

function setParamSmooth(param: AudioParam, value: number, now: number): void {
  if (typeof param.setTargetAtTime === 'function') {
    param.setTargetAtTime(value, now, 0.015);
  } else {
    param.value = value;
  }
}
