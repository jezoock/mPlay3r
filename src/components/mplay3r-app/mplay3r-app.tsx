import { Component, Element, Event, EventEmitter, h, Host, Listen, Method, Prop, State, Watch } from '@stencil/core';
import {
  AUDIO_FILE_ACCEPT,
  AudioEngine,
  DEFAULT_EQUALIZER_STATE,
  DEFAULT_PALETTE,
  isValidPalette,
  loadPersistedState,
  PALETTES,
  parsePlaylistContent,
  PLAYLIST_FILE_ACCEPT,
  PlaylistStore,
  resolveTracksInput,
  serializeM3u,
} from '../../core';
import type {
  DesktopAppInfo,
  EqualizerState,
  MiniLabels,
  PaletteId,
  PlatformBridge,
  PlaybackStatus,
  PlayerSnapshot,
  StorageAdapter,
  RepeatMode,
  SettingsTab,
  Track,
  TrackInput,
} from '../../core';
import { getDefaultPlatformBridge } from '../../core/desktop-bridge';
import { CORE_VERSION } from '../../core/internal';
import { PluginHost } from '../../plugins/host';
import { createMemoryPluginStorage } from '../../plugins/storage';
import type {
  InstalledPluginRecord,
  MPlay3rPlugin,
  PluginDisposer,
  PluginHostAdapter,
  RegisteredPluginSlot,
  RegisteredPluginTheme,
  TrackMetadataPatch,
} from '../../plugins/types';
import type { MpStoreCustomEvent } from '../../components';
import { runShortcut } from './keyboard';
import { readLocalFile } from './local-files';
import {
  claimMediaSession,
  getMediaSessionOwner,
  joinMediaSession,
  releaseMediaSession,
  updateMediaSessionMetadata,
  updateMediaSessionState,
} from './media-session';
import { createPersistence } from './player-persistence';
import { createPluginMounts } from './plugin-mounts';
import { followContentSize } from './window-autosize';

let instanceCounter = 0;

/** Settings that take precedence over the saved state when the page gives them: property, attribute, default value. */
const PAGE_SETTINGS = [
  ['palette', 'palette', DEFAULT_PALETTE],
  ['showEqualizer', 'show-equalizer', false],
  ['showPlaylist', 'show-playlist', true],
  ['compact', 'compact', false],
] as const;

const MINI_LABELS: MiniLabels = {
  player: 'mPlay3r audio player',
  previous: 'Previous track',
  play: 'Play',
  pause: 'Pause',
  next: 'Next track',
  noTrack: 'No track',
  expand: 'Show the whole player',
  reduce: 'Reduce to one line',
};

/** Only the desktop application needs this code: the player of a web page never loads it. */
const loadDesktopTracks = () => import('./desktop-tracks');

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type NoticeDetail = { message: string; variant?: '' | 'success' | 'warning' | 'error' };

interface ToasterRef extends HTMLElement {
  messages?: string | string[];
  mods?: string | string[];
  displayToast?: () => Promise<void>;
}

/**
 * Root mPlay3r web component (light DOM).
 *
 * Exposes all playback, playlist, equalizer, and palette controls as public `@Method()`s
 * so both the built-in minimalist UI and any external/Phase 2 theme can drive the player
 * declaratively with `<ds-trigger target="#mplay3r" action="play">`.
 *
 * Set `headless` to render no built-in UI and supply completely custom slotted markup.
 *
 * @slot - Custom UI markup (used in `headless` mode or for Phase 2 layout themes).
 */
@Component({
  tag: 'mplay3r-app',
  styleUrl: 'mplay3r-app.scss',
})
export class MPlay3rApp {
  @Element() host!: HTMLElement;

  /** Before the properties: those the page has given are already readable, their default values are not set yet. */
  private pageSettings: string[] = PAGE_SETTINGS.map(([name]) => name).filter(name => this[name] !== undefined);

  /**
   * Active minimalist color palette (`obsidian`, `slate`, `amber`, `emerald`, `sand`), or `inherit` to take the colors, fonts
   * and radii of the dot-stash tokens of the page.
   */
  @Prop({ mutable: true, reflect: true }) palette: PaletteId = DEFAULT_PALETTE;
  /** Initial tracks: an array of TrackInput, a JSON string, or a URL to an `.m3u`/`.m3u8`/`.pls` file. */
  @Prop() tracks?: TrackInput[] | string;
  /** Enables compact Winamp-style windowshade layout. */
  @Prop({ mutable: true, reflect: true }) compact = false;
  /** Reduces the player to one line: the controls and the name of the track. It belongs to the page, and is never saved. */
  @Prop({ mutable: true, reflect: true }) mini = false;
  /** Texts of the line (`mini`), in the language of the page. Those left out are in English. */
  @Prop() labels?: Partial<MiniLabels>;
  /** Whether the 10-band equalizer drawer is open. */
  @Prop({ mutable: true, reflect: true }) showEqualizer = false;
  /** Whether the playlist drawer is open. */
  @Prop({ mutable: true, reflect: true }) showPlaylist = true;
  /** Whether the Settings window is open. */
  @Prop({ mutable: true, reflect: true }) showSettings = false;
  /** Whether the Settings window is open on the Plugin Store. */
  @Prop({ mutable: true, reflect: true }) showStore = false;
  /** Optional custom JSON registry URLs for the Plugin Store (defaults to jezoock/mPlay3r-addons). */
  @Prop() storeRegistries?: string[];
  /** Persist volume, equalizer, palette, shuffle, and repeat in localStorage (or desktop portable storage). */
  @Prop() persist = true;
  /** Renders only slotted content so custom themes or external web apps can supply their own UI via `ds-trigger`. */
  @Prop({ reflect: true }) headless = false;
  /** Enables global Winamp keyboard shortcuts even when focus is outside the player (for standalone mode). */
  @Prop() globalShortcuts = false;
  /** Optional native desktop platform bridge (wired automatically by Tauri in PR #6). */
  @Prop() platform?: PlatformBridge;

  @State() status: PlaybackStatus = 'stopped';
  @State() trackList: Track[] = [];
  @State() currentIndex = -1;
  @State() volume = 0.85;
  @State() muted = false;
  @State() balance = 0;
  @State() playbackRate = 1;
  @State() shuffle = false;
  @State() repeat: RepeatMode = 'off';
  @State() showRemaining = false;
  @State() equalizer: EqualizerState = { ...DEFAULT_EQUALIZER_STATE, bands: [...DEFAULT_EQUALIZER_STATE.bands] };
  @State() filterQuery = '';
  @State() isDraggingFiles = false;
  @State() desktopInfo: DesktopAppInfo = { isDesktop: false, isPortable: false };
  @State() alwaysOnTop = false;
  @State() errorMessage = '';
  @State() pluginSlots: RegisteredPluginSlot[] = [];
  @State() activePluginPanelKey = '';
  @State() activePluginTheme: RegisteredPluginTheme | null = null;
  @State() settingsTab: SettingsTab = 'general';
  /** Changes at every start and release: a task begun under another value must not go on. */
  @State() private session = 0;

  /** Emitted on any meaningful player state change. */
  @Event() mpStateChange!: EventEmitter<PlayerSnapshot>;
  /** Emitted when the active track changes. */
  @Event() mpTrackChange!: EventEmitter<{ track: Track | null; index: number }>;
  /** Emitted periodically during playback and seeks. */
  @Event() mpTimeUpdate!: EventEmitter<{ currentTime: number; duration: number; remaining: number }>;
  /** Emitted whenever tracks are added, removed, reordered, or cleared. */
  @Event() mpPlaylistChange!: EventEmitter<{ tracks: Track[]; currentIndex: number }>;
  /** Emitted whenever equalizer settings change. */
  @Event() mpEqChange!: EventEmitter<EqualizerState>;
  /** Emitted whenever the active color palette changes. */
  @Event() mpPaletteChange!: EventEmitter<{ palette: PaletteId }>;
  /** Emitted when the player is reduced to one line, or shown whole again. */
  @Event() mpMiniChange!: EventEmitter<{ mini: boolean }>;
  /** Emitted on playback or file-loading errors. */
  @Event() mpError!: EventEmitter<{ message: string }>;

  private playerId = '';
  private engine!: AudioEngine;
  /** Not private: read by `media-session.ts`. */
  playlist!: PlaylistStore;
  private pluginHost!: PluginHost;
  private unsubscribePluginHost?: PluginDisposer;
  private slotMounts = createPluginMounts();
  private themeMounts = createPluginMounts();
  private fileInputEl?: HTMLInputElement;
  private folderInputEl?: HTMLInputElement;
  private playlistInputEl?: HTMLInputElement;
  private toasterEl?: ToasterRef;
  // A released player has an empty playlist, which must not replace the saved one.
  private persistence = createPersistence(
    () => this.persist && !this.released,
    // The playlist itself: until the player is back, `trackList` may still hold tracks added while it was out of the page.
    () => ({
      ...this.createSnapshot(),
      tracks: this.playlist.getTracks(),
      palette: this.palette === 'inherit' ? this.savedPalette : this.palette,
    }),
    () => this.getStorage(),
  );
  private stopFollowingSize?: () => void;
  private dragDepth = 0;
  // Not states: a render of the root goes through every row of the playlist, too much for each `timeupdate`.
  // `showTime` hands them to the transport.
  private currentTime = 0;
  private duration = 0;
  private buffered = 0;
  private transportEl?: HTMLMpTransportElement;
  /** Gives a new element to each opening of the Settings window. */
  private settingsClosings = 0;
  private visibleTracks: Track[] = [];
  private visibleSource?: Track[];
  private visibleQuery = '';
  /** Written in the saved state in the place of `inherit`: the last palette of the player itself. */
  private savedPalette = DEFAULT_PALETTE;
  /** Only a player that its page has reduced to one line has a button to go back to it. */
  private miniOffered = false;
  /** The button which had the focus is replaced by its counterpart. */
  private miniFocus = false;
  private released = false;
  private rendered = false;
  private pendingNotice?: [message: string, variant: '' | 'success' | 'warning' | 'error'];

  @Watch('palette')
  paletteWatcher(next: PaletteId, previous: PaletteId) {
    if (next === 'inherit') {
      this.savedPalette = previous;
    } else if (!isValidPalette(next)) {
      this.palette = DEFAULT_PALETTE;
      return;
    }
    this.mpPaletteChange.emit({ palette: next });
    this.pluginHost?.emitPlayerEvent('paletteChange', { palette: next });
    this.persistence.schedule();
  }

  @Watch('mini')
  miniWatcher(next: boolean) {
    this.miniOffered = true;
    this.miniFocus = this.host.contains(document.activeElement);
    this.mpMiniChange.emit({ mini: next });
  }

  @Watch('showSettings')
  showSettingsWatcher(next: boolean) {
    this.showStore = next && this.settingsTab === 'store';
    if (!next) {
      this.settingsClosings += 1;
      this.slotMounts.keep(this.pluginSlots.filter(s => s.slot !== 'settings').map(s => s.key));
      const dialog = this.host.querySelector<HTMLDialogElement>('.mp-settings');
      dialog?.close();
      // What opened the window is gone, or never had the focus: browsers may leave it in the closed window for a while.
      if (document.activeElement === document.body || dialog?.contains(document.activeElement)) {
        this.host.querySelector<HTMLElement>('.mp-header__settings, .mp-mini__toggle')?.focus();
      }
    }
  }

  @Watch('showStore')
  showStoreWatcher(next: boolean) {
    if (next) {
      this.settingsTab = 'store';
      this.showSettings = true;
    } else if (this.settingsTab === 'store') {
      this.showSettings = false;
    }
  }

  @Watch('tracks')
  async tracksWatcher(next: TrackInput[] | string | undefined) {
    if (next !== undefined) {
      await this.loadTracksProp(next);
    }
  }

  async componentWillLoad() {
    // Guarantee a stable DOM id before children connect so every `<ds-trigger target="#...">` resolves immediately.
    if (!this.host.id) {
      instanceCounter += 1;
      this.host.id = `mplay3r-${instanceCounter}`;
    }
    this.playerId = this.host.id;
    // Read before the first render, which reflects these props as attributes.
    for (const [name, attribute, initial] of PAGE_SETTINGS) {
      // The value too: in the custom elements build, the page gives the properties after the default values are set.
      if (this.host.hasAttribute(attribute) || this[name] !== initial) {
        this.pageSettings.push(name);
      }
    }
    this.miniOffered = this.mini;
    if (this.showStore) {
      this.showStoreWatcher(true);
    }
    await this.startPlayer();
  }

  connectedCallback() {
    // Stencil also calls this before the first load: only a released player starts again.
    if (this.released && this.playlist) {
      void this.startPlayer();
    }
  }

  componentDidLoad() {
    this.rendered = true;
    if (this.pendingNotice) {
      void this.notify(...this.pendingNotice);
    }
    this.observeWindowSize();
    void this.pluginHost.restore();
  }

  async disconnectedCallback() {
    // Moving the element in the page disconnects then reconnects it at once: only a real removal releases the player.
    await Promise.resolve();
    if (!this.host.isConnected) {
      this.releasePlayer();
    }
  }

  //#region PUBLIC METHODS (CALLED BY ds-trigger AND JAVASCRIPT API)

  @Method()
  async play(): Promise<void> {
    const active = this.playlist.getCurrentTrack();
    if (!active) {
      await this.openFilePicker();
      return;
    }
    if (active.missing) {
      await this.playTrack(active.id);
      return;
    }
    await this.engine.play(active.src);
    updateMediaSessionMetadata(this, active);
  }

  @Method()
  async pause(): Promise<void> {
    this.engine.pause();
  }

  @Method()
  async togglePlay(): Promise<void> {
    if (this.status === 'playing') {
      await this.pause();
    } else {
      await this.play();
    }
  }

  @Method()
  async stop(): Promise<void> {
    this.engine.stop();
    this.currentTime = 0;
  }

  @Method()
  async next(): Promise<void> {
    const result = this.playlist.next(false);
    await this.applyNavigation(result);
  }

  @Method()
  async previous(): Promise<void> {
    const result = this.playlist.previous(this.currentTime);
    await this.applyNavigation(result);
  }

  @Method()
  async seek(seconds: number): Promise<void> {
    this.currentTime = this.engine.seek(Number(seconds));
  }

  @Method()
  async seekRelative(deltaSeconds: number): Promise<void> {
    await this.seek(this.currentTime + Number(deltaSeconds));
  }

  @Method()
  async setVolume(volume: number): Promise<void> {
    this.volume = this.engine.setVolume(Number(volume));
    this.muted = this.engine.isMuted();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async adjustVolume(delta: number): Promise<void> {
    await this.setVolume(this.volume + Number(delta));
  }

  @Method()
  async toggleMute(): Promise<void> {
    this.muted = this.engine.toggleMute();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async setBalance(balance: number): Promise<void> {
    this.balance = this.engine.setBalance(Number(balance));
    this.persistence.schedule();
    this.emitState();
  }

  /** Sets playback speed (`0.5×`–`2×`) with pitch preservation; invoked directly by Podcast/Broadcast plugins or `<ds-trigger>`. */
  @Method()
  async setPlaybackRate(rate: number): Promise<void> {
    this.playbackRate = this.engine.setPlaybackRate(Number(rate));
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async toggleShuffle(): Promise<void> {
    this.shuffle = this.playlist.toggleShuffle();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async cycleRepeat(): Promise<void> {
    this.repeat = this.playlist.cycleRepeat();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async setRepeat(mode: RepeatMode): Promise<void> {
    this.repeat = this.playlist.setRepeat(mode);
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async toggleTimeDisplay(): Promise<void> {
    this.showRemaining = !this.showRemaining;
    this.persistence.schedule();
  }

  @Method()
  async playTrack(indexOrId: number | string): Promise<void> {
    const tracks = this.playlist.getTracks();
    const asked = typeof indexOrId === 'number' ? tracks[indexOrId] : tracks.find(item => item.id === indexOrId);
    if (!asked || (asked.missing && !(await this.findAgain(asked)))) {
      return;
    }
    // The playlist may have changed during the search.
    const track = this.playlist.selectTrack(this.playlist.getTracks().indexOf(asked));
    if (!track) {
      return;
    }
    this.syncPlaylistView();
    this.emitTrackChange(track, this.currentIndex);
    this.currentTime = 0;
    this.duration = track.duration ?? 0;
    await this.engine.play(track.src);
    updateMediaSessionMetadata(this, track);
  }

  @Method()
  async addTracks(inputs: TrackInput[], autoplayIfEmpty = false): Promise<Track[]> {
    const previous = this.playlist.getCurrentTrack();
    const added = this.playlist.addTracks(inputs);
    if (added.length === 0) {
      return [];
    }
    this.syncPlaylistView();
    this.persistence.schedule();
    // The playlist was empty, or had nothing but missing files.
    const first = this.playlist.getCurrentTrack();
    if (first && first !== previous) {
      this.emitTrackChange(first, this.currentIndex);
      if (first.missing) {
        return added;
      }
      if (autoplayIfEmpty) {
        await this.engine.play(first.src);
        updateMediaSessionMetadata(this, first);
      } else {
        this.engine.loadSource(first.src);
      }
    }
    return added;
  }

  @Method()
  async addFiles(fileList: FileList | File[]): Promise<Track[]> {
    const files = Array.from(fileList);
    if (files.length === 0) {
      return [];
    }
    const session = this.session;

    // Files are read a few at a time, in order; an unreadable one is skipped and reported.
    const batchSize = 6;
    const audioInputs: TrackInput[] = [];
    let unreadable = 0;
    for (let start = 0; start < files.length; start += batchSize) {
      const results = await Promise.allSettled(files.slice(start, start + batchSize).map(readLocalFile));
      for (const result of results) {
        if (result.status === 'fulfilled') {
          audioInputs.push(...result.value);
        } else {
          unreadable += 1;
        }
      }
    }
    if (session !== this.session) {
      audioInputs.filter(input => input.isObjectUrl).forEach(input => URL.revokeObjectURL(input.src));
      return [];
    }

    const failure = unreadable ? `${plural(unreadable, 'file')} could not be read.` : '';
    if (audioInputs.length === 0) {
      await this.notify(failure || 'No supported audio files found.', 'warning');
      return [];
    }

    const added = await this.addTracks(audioInputs);
    const summary = added.length === 1 ? `Added "${added[0].title}"` : `Added ${added.length} tracks`;
    await this.notify(failure ? `${summary}. ${failure}` : summary, failure ? 'warning' : 'success');
    return added;
  }

  @Method()
  async openFilePicker(): Promise<void> {
    const bridge = this.getPlatform();
    if (bridge?.isDesktop()) {
      const files = await this.runNative('Unable to open files', () => bridge.pickAudioFiles());
      if (files && files.length > 0) {
        const added = await this.addTracks(files.map(file => ({ src: file.url, filePath: file.path })));
        await this.notify(added.length === 1 ? `Added "${added[0].title}"` : `Added ${added.length} tracks`, 'success');
      }
      return;
    }
    this.fileInputEl?.click();
  }

  @Method()
  async openFolderPicker(): Promise<void> {
    const bridge = this.getPlatform();
    if (bridge?.isDesktop()) {
      const files = await this.runNative('Unable to open the folder', () => bridge.pickAudioFolder());
      if (files && files.length > 0) {
        const added = await this.addTracks(files.map(file => ({ src: file.url, filePath: file.path })));
        await this.notify(`Added ${added.length} tracks from folder`, 'success');
      }
      return;
    }
    this.folderInputEl?.click();
  }

  @Method()
  async importPlaylistFile(): Promise<void> {
    const bridge = this.getPlatform();
    if (bridge?.isDesktop()) {
      const imported = await this.runNative('Unable to import the playlist', async () => {
        const picked = await bridge.pickPlaylistFile();
        if (!picked) {
          return undefined;
        }
        const { locatePlaylistTracks } = await loadDesktopTracks();
        const entries = parsePlaylistContent(picked.content, picked.name);
        return { name: picked.name, ...(await locatePlaylistTracks(bridge, entries, picked.dir ?? '')) };
      });
      if (!imported) {
        return;
      }
      const { name, tracks, missing } = imported;
      const added = await this.addTracks(tracks);
      const summary = `Imported ${added.length} tracks from ${name}`;
      const lost = `${plural(missing, 'file')} ${missing === 1 ? 'was' : 'were'} not found.`;
      await this.notify(missing ? `${summary}. ${lost}` : summary, missing ? 'warning' : 'success');
      return;
    }
    this.playlistInputEl?.click();
  }

  @Method()
  async exportPlaylist(): Promise<void> {
    const tracks = this.playlist.getTracks();
    if (tracks.length === 0) {
      await this.notify('Playlist is empty.', 'warning');
      return;
    }
    const content = serializeM3u(tracks);
    const bridge = this.getPlatform();
    if (bridge?.isDesktop()) {
      const saved = await this.runNative('Unable to export the playlist', () => bridge.savePlaylistFile(content, 'mplay3r-playlist.m3u8'));
      if (saved) {
        await this.notify('Playlist exported (.m3u8)', 'success');
      }
      return;
    }
    const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mplay3r-playlist.m3u8';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    await this.notify('Playlist exported (.m3u8)', 'success');
  }

  @Method()
  async removeTrack(id: string): Promise<void> {
    const wasPlaying = this.status === 'playing';
    const { removed, wasCurrent, nextTrack } = this.playlist.removeTrack(id);
    if (!removed) {
      return;
    }
    this.syncPlaylistView();
    this.persistence.schedule();

    if (wasCurrent) {
      this.emitTrackChange(nextTrack, this.currentIndex);
      if (!nextTrack || nextTrack.missing) {
        await this.stop();
        this.duration = 0;
        this.showTime();
      } else if (wasPlaying) {
        await this.engine.play(nextTrack.src);
        updateMediaSessionMetadata(this, nextTrack);
      } else {
        this.engine.loadSource(nextTrack.src);
      }
    }
  }

  @Method()
  async reorderTracks(ids: string[]): Promise<void> {
    if (this.playlist.reorderByIds(ids)) {
      this.syncPlaylistView();
      this.persistence.schedule();
    }
  }

  @Method()
  async clearPlaylist(): Promise<void> {
    this.engine.stop();
    this.playlist.clear();
    this.currentTime = 0;
    this.duration = 0;
    this.filterQuery = '';
    this.syncPlaylistView();
    this.emitTrackChange(null, -1);
    this.persistence.schedule();
  }

  @Method()
  async toggleEqualizerEnabled(): Promise<void> {
    await this.setEqualizerEnabled(!this.equalizer.enabled);
  }

  @Method()
  async setEqualizerEnabled(enabled: boolean): Promise<void> {
    this.equalizer = this.engine.setEqualizerEnabled(enabled);
    this.emitEqChange();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async setEqBand(index: number, gain: number): Promise<void> {
    this.equalizer = this.engine.setEqBand(Number(index), Number(gain));
    this.emitEqChange();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async setPreamp(gain: number): Promise<void> {
    this.equalizer = this.engine.setPreamp(Number(gain));
    this.emitEqChange();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async applyEqPreset(presetId: string): Promise<void> {
    this.equalizer = this.engine.applyEqPreset(presetId);
    this.emitEqChange();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async resetEqualizer(): Promise<void> {
    this.equalizer = this.engine.resetEqualizer();
    this.emitEqChange();
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async toggleEqualizer(): Promise<void> {
    this.showEqualizer = this.mini || !this.showEqualizer;
    if (this.showEqualizer) {
      this.showPanels();
    }
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async togglePlaylist(): Promise<void> {
    this.showPlaylist = this.mini || !this.showPlaylist;
    if (this.showPlaylist) {
      this.showPanels();
    }
    this.persistence.schedule();
    this.emitState();
  }

  @Method()
  async toggleCompact(): Promise<void> {
    this.compact = !this.compact;
    this.persistence.schedule();
    this.emitState();
  }

  /** Reduces the player to one line, or shows it whole. */
  @Method()
  async toggleMini(): Promise<void> {
    this.mini = !this.mini;
  }

  @Method()
  async setPalette(palette: PaletteId): Promise<void> {
    if (palette === 'inherit' || isValidPalette(palette)) {
      this.palette = palette;
    }
  }

  @Method()
  async cyclePalette(): Promise<void> {
    const idx = PALETTES.findIndex(item => item.id === this.palette);
    const next = PALETTES[(idx + 1) % PALETTES.length];
    this.palette = next.id;
  }

  /** Returns an immutable snapshot of the current player state (for external apps & Phase 2 plugins/themes). */
  @Method()
  async getState(): Promise<PlayerSnapshot> {
    return this.createSnapshot();
  }

  /** Phase 2 extension hook: returns the live Web Audio AnalyserNode for visualizer plugins. */
  @Method()
  async getAudioAnalyser(): Promise<AnalyserNode | null> {
    return this.engine.getAnalyserNode();
  }

  /** Phase 2 extension hook: returns the Web Audio AudioContext for AudioWorklet / DSP plugins. */
  @Method()
  async getAudioContext(): Promise<AudioContext | null> {
    return this.engine.getAudioContext();
  }

  /** Returns the Phase 2 PluginHost instance bound to this player. */
  @Method()
  async getPluginHost(): Promise<PluginHost> {
    return this.pluginHost;
  }

  /** Installs (and optionally activates) a plugin into this player's PluginHost. */
  @Method()
  async registerPlugin(plugin: MPlay3rPlugin, enable?: boolean): Promise<InstalledPluginRecord> {
    return this.pluginHost.install(plugin, enable !== undefined ? { enable } : {});
  }

  /** Activates an installed plugin by id. */
  @Method()
  async enablePlugin(pluginId: string): Promise<InstalledPluginRecord> {
    return this.pluginHost.enable(pluginId);
  }

  /** Deactivates an active plugin by id and cleans up all its listeners, slots, themes, and providers. */
  @Method()
  async disablePlugin(pluginId: string): Promise<InstalledPluginRecord> {
    return this.pluginHost.disable(pluginId);
  }

  /** Uninstalls a plugin by id. */
  @Method()
  async uninstallPlugin(pluginId: string): Promise<boolean> {
    return this.pluginHost.uninstall(pluginId);
  }

  /** Opens the Settings window on the Plugin Store, or closes it (controllable via `<ds-trigger action="toggleStore">`). */
  @Method()
  async toggleStore(): Promise<void> {
    await this.toggleSettings('store');
  }

  /**
   * Opens the Settings window, or closes it. With a tab (`general`, `theme`, `plugins`, `store`), an open window goes to this
   * tab, and closes if it shows it already.
   */
  @Method()
  async toggleSettings(tab: SettingsTab = this.settingsTab): Promise<void> {
    const show = !this.showSettings || tab !== this.settingsTab;
    this.settingsTab = tab;
    this.showSettings = show;
    this.showStore = show && tab === 'store';
  }

  /** Toggles or switches the active plugin panel drawer (controllable via `<ds-trigger action="togglePluginPanel">`). */
  @Method()
  async togglePluginPanel(panelKeyOrPluginId?: string): Promise<void> {
    const panelSlots = this.pluginSlots.filter(s => s.slot === 'panel');
    if (panelSlots.length === 0) {
      this.activePluginPanelKey = '';
      return;
    }

    if (panelKeyOrPluginId) {
      const target = panelSlots.find(s => s.key === panelKeyOrPluginId || s.pluginId === panelKeyOrPluginId);
      if (!target) {
        return;
      }
      this.activePluginPanelKey = this.activePluginPanelKey === target.key && !this.mini ? '' : target.key;
    } else {
      this.activePluginPanelKey = this.activePluginPanelKey && !this.mini ? '' : this.activePluginPanelKey || panelSlots[0].key;
    }

    if (this.activePluginPanelKey) {
      this.showPanels();
    }
  }

  /** Updates metadata of a track in the playlist (used by Radio ICY & Scraper plugins). */
  @Method()
  async updateTrackMetadata(trackId: string, patch: TrackMetadataPatch): Promise<boolean> {
    const existing = this.playlist.getTracks().find(t => t.id === trackId);
    if (!existing) {
      return false;
    }
    this.playlist.updateTrackMeta(trackId, patch);
    this.syncPlaylistView();
    const current = this.playlist.getCurrentTrack();
    if (current && current.id === trackId) {
      updateMediaSessionMetadata(this, current);
      this.emitTrackChange(current, this.currentIndex);
    }
    return true;
  }

  /** Initiates native OS window dragging when running in frameless Desktop mode. */
  @Method()
  async startWindowDrag(): Promise<void> {
    await this.getPlatform()?.startWindowDrag?.();
  }

  /** Minimizes the frameless Desktop player window. */
  @Method()
  async minimizeWindow(): Promise<void> {
    await this.getPlatform()?.minimizeWindow?.();
  }

  /** Closes the frameless Desktop player window. */
  @Method()
  async closeWindow(): Promise<void> {
    // The webview may be gone before the delayed write.
    await this.persistence.flush();
    await this.getPlatform()?.closeWindow?.();
  }

  /** Toggles classic Winamp-style always-on-top pinning for the Desktop window. */
  @Method()
  async toggleAlwaysOnTop(): Promise<void> {
    const pinned = await this.getPlatform()?.toggleAlwaysOnTop?.();
    if (typeof pinned === 'boolean') {
      this.alwaysOnTop = pinned;
    }
  }

  //#endregion

  //#region KEYBOARD & DRAG-DROP HANDLERS

  @Listen('keydown', { target: 'window' })
  handleKeyDown(event: KeyboardEvent) {
    runShortcut(event, this, getMediaSessionOwner());
  }

  @Listen('pagehide', { target: 'window' })
  handlePageHide() {
    void this.persistence.flush();
  }

  private handleHostMouseDown = (event: MouseEvent) => {
    if (!this.ownsWindow() || event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (!target || !target.closest('[data-tauri-drag-region]')) {
      return;
    }
    if (target.closest('button, input, select, textarea, a, ds-trigger, ds-range, ds-select, ds-toggle')) {
      return;
    }
    void this.startWindowDrag();
  };

  private handleDragEnter = (event: DragEvent) => {
    if (!event.dataTransfer?.types?.includes('Files')) {
      return;
    }
    event.preventDefault();
    this.dragDepth += 1;
    this.isDraggingFiles = true;
  };

  private handleDragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types?.includes('Files')) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  private handleDragLeave = () => {
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) {
      this.isDraggingFiles = false;
    }
  };

  private handleDrop = async (event: DragEvent) => {
    event.preventDefault();
    this.dragDepth = 0;
    this.isDraggingFiles = false;
    if (event.dataTransfer?.files?.length) {
      await this.addFiles(event.dataTransfer.files);
    }
  };

  private handleFileInputChange = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (input.files?.length) {
      await this.addFiles(input.files);
      input.value = '';
    }
  };

  //#endregion

  //#region INTERNAL HELPERS

  /** The panels are hidden in the reduced layouts. */
  private showPanels(): void {
    this.compact = false;
    this.mini = false;
  }

  /** Creates the engine, playlist and plugin host, then loads what is saved. Runs again after a removal. */
  private async startPlayer(): Promise<void> {
    this.released = false;
    const session = ++this.session;
    // The release emptied the playlist: these tracks were added while the player was out of the page.
    const added = this.playlist?.getTracks() ?? [];
    this.createCore();
    // The element may have left the page before its first load.
    if (!this.host.isConnected) {
      this.releasePlayer();
      return;
    }

    if (this.persist) {
      // Nothing is written until the saved playlist is back, so that it is not overwritten.
      this.persistence.hold();
      await this.restorePersistedState(session);
      if (session !== this.session) {
        return;
      }
      this.persistence.resume();
    }

    const bridge = this.getPlatform();
    if (bridge?.isDesktop()) {
      // Only the "portable" mark is lost when it fails: the player must start all the same.
      this.desktopInfo = await bridge.getAppInfo().catch(() => ({ isDesktop: true, isPortable: false }));
    }
    if (session === this.session && this.tracks !== undefined) {
      await this.loadTracksProp(this.tracks);
    }
    if (session === this.session) {
      void this.addTracks(added);
      joinMediaSession(this);
      this.observeWindowSize();
      if (this.rendered) {
        void this.pluginHost.restore();
      }
    }
  }

  private createCore(): void {
    this.playlist = new PlaylistStore();
    this.engine = new AudioEngine({
      onStatusChange: status => {
        this.status = status;
        if (status !== 'error') {
          this.errorMessage = '';
        }
        if (status === 'playing') {
          claimMediaSession(this);
        } else {
          updateMediaSessionState(this);
        }
        this.emitState();
      },
      onTimeUpdate: ({ currentTime, duration: mediaDuration, buffered }) => {
        // The audio element keeps the last media when the playlist is emptied, and may still send an update.
        const duration = this.playlist.getCurrentTrack() ? mediaDuration : 0;
        this.currentTime = currentTime;
        this.duration = duration;
        this.buffered = buffered;
        this.showTime();
        const payload = {
          currentTime,
          duration,
          remaining: Math.max(0, duration - currentTime),
        };
        this.mpTimeUpdate.emit(payload);
        this.pluginHost?.emitPlayerEvent('timeUpdate', payload);
      },
      onDurationChange: duration => {
        this.duration = duration;
        this.showTime();
        const active = this.playlist.getCurrentTrack();
        if (active && (!active.duration || Math.abs(active.duration - duration) > 1)) {
          this.playlist.updateTrackMeta(active.id, { duration });
          this.syncPlaylistView();
        }
      },
      onEnded: () => {
        void this.handleTrackEnded();
      },
      onError: message => {
        this.errorMessage = message;
        this.mpError.emit({ message });
        this.pluginHost?.emitPlayerEvent('error', { message });
        void this.notify(message, 'error');
      },
    });
    // The settings of a player that comes back; saved ones, if any, are applied over them.
    this.engine.setVolume(this.volume);
    this.engine.setMuted(this.muted);
    this.engine.setBalance(this.balance);
    this.engine.setPlaybackRate(this.playbackRate);
    this.engine.setEqualizerState(this.equalizer);
    this.playlist.setShuffle(this.shuffle);
    this.playlist.setRepeat(this.repeat);

    const adapter: PluginHostAdapter = {
      coreVersion: CORE_VERSION,
      getPlayerTarget: () => `#${this.playerId}`,
      getState: () => this.createSnapshot(),
      playback: {
        play: () => this.play(),
        pause: () => this.pause(),
        togglePlay: () => this.togglePlay(),
        stop: () => this.stop(),
        next: () => this.next(),
        previous: () => this.previous(),
        seek: seconds => this.seek(seconds),
        setVolume: volume => this.setVolume(volume),
        setPlaybackRate: rate => this.setPlaybackRate(rate),
        getPlaybackRate: () => this.playbackRate,
        getStatus: () => this.status,
      },
      playlist: {
        addTracks: (inputs, autoplayIfEmpty = false) => this.addTracks(inputs, autoplayIfEmpty),
        removeTrack: id => this.removeTrack(id),
        clearPlaylist: () => this.clearPlaylist(),
      },
      updateTrackMetadata: (trackId, patch) => this.updateTrackMetadata(trackId, patch),
      getAudioAnalyser: () => this.getAudioAnalyser(),
      getAudioContext: () => this.getAudioContext(),
      notify: (message, variant) => this.notify(message, variant),
    };
    this.pluginHost = new PluginHost(adapter, this.persist ? undefined : createMemoryPluginStorage(), { bundles: this.persist });
    this.unsubscribePluginHost = this.pluginHost.subscribe(() => this.syncPluginViews());
  }

  /** Saves what is pending, then frees everything: the element has left the page. */
  private releasePlayer(): void {
    if (this.released) {
      return;
    }
    void this.persistence.flush();
    this.released = true;
    this.session += 1;
    // Ends a restoration under way. Nothing is written: the player is released.
    this.persistence.resume();
    this.pendingNotice = undefined;
    releaseMediaSession(this);
    this.stopFollowingSize?.();
    this.stopFollowingSize = undefined;
    this.slotMounts.clear();
    this.themeMounts.clear();
    this.unsubscribePluginHost?.();
    void this.pluginHost?.destroy();
    this.engine?.destroy();
    this.playlist?.clear();

    this.status = 'stopped';
    this.trackList = [];
    this.currentIndex = -1;
    this.currentTime = 0;
    this.duration = 0;
    this.buffered = 0;
    this.errorMessage = '';
    this.filterQuery = '';
    this.isDraggingFiles = false;
    this.dragDepth = 0;
    this.pluginSlots = [];
    this.activePluginPanelKey = '';
    this.activePluginTheme = null;
  }

  private observeWindowSize(): void {
    const bridge = this.getPlatform();
    if (this.rendered && !this.released && !this.stopFollowingSize && this.desktopInfo.isDesktop && bridge?.resizeWindowToContent) {
      this.stopFollowingSize = followContentSize(this.host, bridge);
    }
  }

  /** Runs a native dialog. A failure is shown to the user; it, or a removal meanwhile, gives `undefined`. */
  private async runNative<T>(failure: string, task: () => Promise<T>): Promise<T | undefined> {
    const session = this.session;
    try {
      const result = await task();
      return session === this.session ? result : undefined;
    } catch (error) {
      if (session === this.session) {
        await this.notify(`${failure}: ${errorText(error)}`, 'error');
      }
      return undefined;
    }
  }

  private async handleTrackEnded(): Promise<void> {
    const result = this.playlist.next(true);
    await this.applyNavigation(result);
  }

  private async applyNavigation(result: { action: string; track: Track | null; index: number }): Promise<void> {
    this.syncPlaylistView();
    if (result.action === 'restart' && result.track) {
      this.engine.seek(0);
      await this.engine.play(result.track.src);
      return;
    }
    if (result.action === 'play' && result.track) {
      this.emitTrackChange(result.track, result.index);
      this.currentTime = 0;
      this.duration = result.track.duration ?? 0;
      await this.engine.play(result.track.src);
      updateMediaSessionMetadata(this, result.track);
      return;
    }
    if (result.action === 'stop') {
      await this.stop();
    }
  }

  private async loadTracksProp(input: TrackInput[] | string): Promise<void> {
    const session = this.session;
    const result = await resolveTracksInput(input);
    if (session !== this.session) {
      return;
    }
    if (result.error === 'invalid-json') {
      console.error('[mplay3r] invalid JSON in tracks attribute');
      return;
    }
    if (result.error === 'fetch-failed') {
      await this.notify('Unable to load playlist URL.', 'error');
      return;
    }

    if (result.tracks.length > 0) {
      this.playlist.replaceTracks(result.tracks);
      this.syncPlaylistView();
      const first = this.playlist.getCurrentTrack();
      if (first) {
        this.engine.loadSource(first.src);
        this.emitTrackChange(first, 0);
      }
    }
  }

  private async restorePersistedState(session: number): Promise<void> {
    const saved = await loadPersistedState(this.getStorage());
    if (session !== this.session) {
      return;
    }
    this.volume = this.engine.setVolume(saved.volume);
    this.muted = this.engine.setMuted(saved.muted);
    this.balance = this.engine.setBalance(saved.balance);
    this.playbackRate = this.engine.setPlaybackRate(saved.playbackRate ?? 1);
    this.shuffle = this.playlist.setShuffle(saved.shuffle);
    this.repeat = this.playlist.setRepeat(saved.repeat);
    this.showRemaining = saved.showRemaining;
    this.equalizer = this.engine.setEqualizerState(saved.equalizer);

    this.savedPalette = saved.palette;
    if (!this.pageSettings.includes('palette')) {
      this.palette = saved.palette;
    }
    if (!this.pageSettings.includes('showEqualizer')) {
      this.showEqualizer = saved.showEqualizer;
    }
    if (!this.pageSettings.includes('showPlaylist')) {
      this.showPlaylist = saved.showPlaylist;
    }
    if (!this.pageSettings.includes('compact')) {
      this.compact = saved.compact;
    }

    if (this.tracks === undefined && saved.savedTracks?.length) {
      const bridge = this.getPlatform();
      if (bridge?.isDesktop()) {
        await this.restoreDesktopTracks(session, bridge, saved.savedTracks);
      } else {
        const remoteTracks = saved.savedTracks.filter(t => /^https?:/i.test(t.src));
        if (remoteTracks.length > 0) {
          this.playlist.addTracks(remoteTracks);
          this.syncPlaylistView();
        }
      }
    }
  }

  private async restoreDesktopTracks(session: number, bridge: PlatformBridge, savedTracks: TrackInput[]): Promise<void> {
    let restored = savedTracks;
    let notice = '';
    try {
      const { relinkSavedTracks } = await loadDesktopTracks();
      const { tracks, missing } = await relinkSavedTracks(bridge, savedTracks);
      restored = tracks;
      if (missing) {
        notice = `${plural(missing, 'saved track')} ${missing === 1 ? 'was' : 'were'} not found.`;
      }
    } catch (error) {
      // The tracks are kept as they are.
      notice = `Unable to check the saved tracks: ${errorText(error)}`;
    }
    if (session !== this.session) {
      return;
    }
    if (restored.length > 0) {
      this.playlist.addTracks(restored);
      this.syncPlaylistView();
    }
    if (notice) {
      void this.notify(notice, 'warning');
    }
  }

  /** Looks again for the missing files: their disk may be back. Tells whether `asked` is there, and still the one to play. */
  private async findAgain(asked: Track): Promise<boolean> {
    const session = this.session;
    const current = this.playlist.getCurrentTrack();
    const bridge = this.getPlatform();
    if (bridge) {
      const tracks = this.playlist.getTracks();
      await loadDesktopTracks()
        .then(({ findMissingTracks }) => findMissingTracks(bridge, tracks))
        .catch(() => undefined);
    }
    if (session !== this.session) {
      return false;
    }
    this.syncPlaylistView();
    if (asked.missing) {
      void this.notify(`"${asked.title}" was not found.`, 'warning');
      return false;
    }
    return this.playlist.getCurrentTrack() === current;
  }

  private getPlatform(): PlatformBridge | undefined {
    return this.platform ?? getDefaultPlatformBridge();
  }

  private getStorage(): StorageAdapter | undefined {
    const bridge = this.getPlatform();
    return bridge?.isDesktop() ? bridge.storage : undefined;
  }

  /** Whether the native window is the player, and not that of an application which has a player. */
  private ownsWindow(): boolean {
    return this.desktopInfo.isDesktop && Boolean(this.getPlatform()?.startWindowDrag);
  }

  private syncPlaylistView(): void {
    this.trackList = this.playlist.getTracks();
    this.currentIndex = this.playlist.getCurrentIndex();
    const payload = { tracks: this.trackList, currentIndex: this.currentIndex };
    this.mpPlaylistChange.emit(payload);
    this.pluginHost?.emitPlayerEvent('playlistChange', payload);
    this.emitState();
  }

  private createSnapshot(): PlayerSnapshot {
    return {
      status: this.status,
      currentTrack: this.playlist.getCurrentTrack(),
      currentIndex: this.currentIndex,
      tracks: this.trackList,
      currentTime: this.currentTime,
      duration: this.duration,
      buffered: this.buffered,
      volume: this.volume,
      muted: this.muted,
      balance: this.balance,
      playbackRate: this.playbackRate,
      shuffle: this.shuffle,
      repeat: this.repeat,
      showRemaining: this.showRemaining,
      equalizer: this.equalizer,
      palette: this.palette,
      showEqualizer: this.showEqualizer,
      showPlaylist: this.showPlaylist,
      compact: this.compact,
      errorMessage: this.errorMessage || undefined,
    };
  }

  private emitState(): void {
    const snapshot = this.createSnapshot();
    this.mpStateChange.emit(snapshot);
    this.pluginHost?.emitPlayerEvent('stateChange', snapshot);
  }

  private emitTrackChange(track: Track | null, index: number): void {
    const payload = { track, index };
    this.mpTrackChange.emit(payload);
    this.pluginHost?.emitPlayerEvent('trackChange', payload);
  }

  private emitEqChange(): void {
    this.mpEqChange.emit(this.equalizer);
    this.pluginHost?.emitPlayerEvent('eqChange', this.equalizer);
  }

  private syncPluginViews(): void {
    const slots = this.pluginHost.getSlots();
    this.slotMounts.keep(slots.map(s => s.key));
    this.pluginSlots = slots;
    const panelSlots = slots.filter(s => s.slot === 'panel');
    if (this.activePluginPanelKey && !panelSlots.some(s => s.key === this.activePluginPanelKey)) {
      this.activePluginPanelKey = panelSlots[0]?.key ?? '';
    }

    const theme = this.pluginHost.getActiveTheme();
    this.themeMounts.keep(theme ? [theme.key] : []);
    this.activePluginTheme = theme;
  }

  private async notify(message: string, variant: '' | 'success' | 'warning' | 'error' = ''): Promise<void> {
    if (!this.toasterEl) {
      // Before the first render: shown once the player is displayed.
      this.pendingNotice = [message, variant];
      return;
    }
    // The Settings window hides what is behind it, and has its own.
    const toaster = this.host.querySelector<ToasterRef>('.mp-settings > ds-toaster') ?? this.toasterEl;
    toaster.mods = variant ? [variant] : [];
    toaster.messages = [message];
    await toaster.displayToast?.();
  }

  /** Updates the time shown by the transport, after a change that does not render the root; `el` comes from each render. */
  private showTime(el = this.transportEl): void {
    this.transportEl = el;
    if (el) {
      el.duration = this.duration;
      el.buffered = this.buffered;
      el.currentTime = this.currentTime;
    }
  }

  /**
   * The rows of the playlist panel: the same array until the tracks or the filter change, so that `timeupdate` does not
   * render them again. `syncPlaylistView` gives a new `trackList` after every change, those made inside a track included.
   */
  private getVisibleTracks(): Track[] {
    if (this.visibleSource !== this.trackList || this.visibleQuery !== this.filterQuery) {
      this.visibleSource = this.trackList;
      this.visibleQuery = this.filterQuery;
      this.visibleTracks = this.playlist.getFilteredTracks(this.filterQuery);
    }
    return this.visibleTracks;
  }

  //#endregion

  private renderSlot(slot: RegisteredPluginSlot, classes: string) {
    return (
      <div
        class={classes}
        key={slot.key}
        data-mp-slot={slot.key}
        ref={el => this.slotMounts.bind(slot.key, el, root => slot.mount(root, `#${this.playerId}`))}
      />
    );
  }

  render() {
    const targetSelector = `#${this.playerId}`;
    const currentTrack = this.currentIndex >= 0 ? (this.trackList[this.currentIndex] ?? null) : null;
    const filteredTracks = this.getVisibleTracks();
    const visualizerSlots = this.pluginSlots.filter(s => s.slot === 'visualizer');
    const trackInfoSlots = this.pluginSlots.filter(s => s.slot === 'track-info');
    const panelSlots = this.pluginSlots.filter(s => s.slot === 'panel');
    const activePanel = panelSlots.find(s => s.key === this.activePluginPanelKey) ?? null;
    const activeTheme = this.activePluginTheme;
    const customThemeLayout = Boolean(activeTheme?.mountLayout) && !this.mini;
    const labels = { ...MINI_LABELS, ...this.labels };
    // A theme with a layout of its own has no button to go back to the line, which then stays on top of it.
    const line = (this.mini || (customThemeLayout && this.miniOffered)) && (
      <div class="mp-app__shell" key="line" role="region" aria-label={labels.player}>
        <mp-mini
          playerTarget={targetSelector}
          labels={labels}
          playing={this.status === 'playing'}
          track={currentTrack}
          expanded={!this.mini}
          takeFocus={this.miniFocus}
        />
      </div>
    );

    return (
      <Host
        class={{
          'mp-app': true,
          '--compact': this.compact,
          '--dragging': this.isDraggingFiles,
          '--frameless': this.ownsWindow(),
          '--headless': this.headless || customThemeLayout,
          '--inherit': this.palette === 'inherit',
          '--mini': this.mini && !this.headless,
          '--settings': this.showSettings && !this.headless,
          [`--status-${this.status}`]: true,
        }}
        data-mp-palette={this.palette === 'inherit' ? undefined : this.palette}
        data-mp-status={this.status}
        onMouseDown={this.handleHostMouseDown}
        onDragEnter={this.handleDragEnter}
        onDragOver={this.handleDragOver}
        onDragLeave={this.handleDragLeave}
        onDrop={this.handleDrop}
      >
        {activeTheme?.css && <style data-mp-plugin-theme={activeTheme.id}>{activeTheme.css}</style>}

        {/* Hidden native file inputs for Web / Embed mode (Desktop uses PlatformBridge dialogs). */}
        <input
          class="ds-visually-hidden"
          type="file"
          multiple
          accept={AUDIO_FILE_ACCEPT}
          tabindex="-1"
          aria-hidden="true"
          ref={el => (this.fileInputEl = el as HTMLInputElement)}
          onChange={this.handleFileInputChange}
        />
        <input
          class="ds-visually-hidden"
          type="file"
          multiple
          tabindex="-1"
          aria-hidden="true"
          ref={el => {
            this.folderInputEl = el as HTMLInputElement;
            if (this.folderInputEl) {
              this.folderInputEl.setAttribute('webkitdirectory', '');
            }
          }}
          onChange={this.handleFileInputChange}
        />
        <input
          class="ds-visually-hidden"
          type="file"
          accept={PLAYLIST_FILE_ACCEPT}
          tabindex="-1"
          aria-hidden="true"
          ref={el => (this.playlistInputEl = el as HTMLInputElement)}
          onChange={this.handleFileInputChange}
        />

        {!this.headless && line}

        {this.headless ? (
          <slot />
        ) : this.mini ? null : customThemeLayout && activeTheme ? (
          <div
            class="mp-slot --theme-root"
            key={activeTheme.key}
            ref={el => this.themeMounts.bind(activeTheme.key, el, root => activeTheme.mountLayout?.(root, targetSelector))}
          />
        ) : (
          <div class="mp-app__shell" role="region" aria-label="mPlay3r audio player">
            <mp-header
              playerTarget={targetSelector}
              showEqualizer={this.showEqualizer}
              showPlaylist={this.showPlaylist}
              showSettings={this.showSettings}
              hasPluginPanels={panelSlots.length > 0}
              showPluginPanel={Boolean(activePanel)}
              compact={this.compact}
              miniLabel={this.miniOffered ? labels.reduce : ''}
              takeFocus={this.miniFocus}
              isPortable={this.desktopInfo.isPortable}
              isDesktop={this.ownsWindow()}
              alwaysOnTop={this.alwaysOnTop}
            />

            {!this.compact && visualizerSlots.map(slot => this.renderSlot(slot, 'mp-slot --visualizer'))}

            <mp-transport
              playerTarget={targetSelector}
              status={this.status}
              track={currentTrack}
              trackIndex={this.currentIndex}
              trackCount={this.trackList.length}
              volume={this.volume}
              muted={this.muted}
              balance={this.balance}
              shuffle={this.shuffle}
              repeat={this.repeat}
              showRemaining={this.showRemaining}
              compact={this.compact}
              ref={el => this.showTime(el)}
              onMpSeek={event => void this.seek(event.detail)}
              onMpVolumeChange={event => void this.setVolume(event.detail)}
              onMpBalanceChange={event => void this.setBalance(event.detail)}
            />

            {!this.compact && trackInfoSlots.map(slot => this.renderSlot(slot, 'mp-slot --track-info'))}

            {!this.compact && activePanel && (
              <div class="mp-plugin-drawer" role="region" aria-label={activePanel.title || 'Plugin panel'}>
                {panelSlots.length > 1 && (
                  <div class="mp-plugin-drawer__tabs" role="tablist">
                    {panelSlots.map(slot => {
                      const selected = slot.key === activePanel.key;
                      return (
                        <ds-trigger
                          key={slot.key}
                          mods={selected ? 'mp-pill,active' : 'mp-pill'}
                          target={targetSelector}
                          action={`togglePluginPanel:${JSON.stringify([slot.key])}`}
                          label={slot.title || slot.id}
                          aria-pressed={selected ? 'true' : 'false'}
                        >
                          <span>{slot.title || slot.id}</span>
                        </ds-trigger>
                      );
                    })}
                  </div>
                )}
                {this.renderSlot(activePanel, 'mp-slot --panel')}
              </div>
            )}

            {!this.compact && this.showEqualizer && (
              <mp-equalizer
                playerTarget={targetSelector}
                equalizer={this.equalizer}
                onMpEqToggle={event => void this.setEqualizerEnabled(event.detail)}
                onMpPreampChange={event => void this.setPreamp(event.detail)}
                onMpBandChange={event => void this.setEqBand(event.detail.index, event.detail.gain)}
                onMpPresetChange={event => void this.applyEqPreset(event.detail)}
              />
            )}

            {!this.compact && this.showPlaylist && (
              <mp-playlist
                playerTarget={targetSelector}
                tracks={filteredTracks}
                totalCount={this.trackList.length}
                currentTrackId={currentTrack?.id}
                status={this.status}
                filterQuery={this.filterQuery}
                onMpFilterChange={event => (this.filterQuery = event.detail)}
                onMpReorder={event => void this.reorderTracks(event.detail)}
              />
            )}

            {this.isDraggingFiles && (
              <div class="mp-app__drop-overlay" aria-hidden="true">
                <ds-icon type="upload" />
                <span>Drop audio files or M3U / PLS playlists</span>
              </div>
            )}
          </div>
        )}

        {!this.headless && this.showSettings && (
          <mp-settings
            // A new plugin host after a removal needs a new window.
            key={`settings-${this.session}-${this.settingsClosings}`}
            playerTarget={targetSelector}
            pluginHost={this.pluginHost}
            mounts={this.slotMounts}
            tab={this.settingsTab}
            palette={this.palette}
            showRemaining={this.showRemaining}
            playbackRate={this.playbackRate}
            registries={this.storeRegistries}
            desktopInfo={this.desktopInfo}
            // From the Store inside.
            {...{
              onMpStoreNotify: (event: MpStoreCustomEvent<NoticeDetail>) => void this.notify(event.detail.message, event.detail.variant),
            }}
          />
        )}

        <ds-toaster
          position="bottom,right"
          closingDelay={2600}
          maxDisplayedToast={2}
          ref={el => (this.toasterEl = el as unknown as ToasterRef)}
        />
      </Host>
    );
  }
}
