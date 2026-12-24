import type { StorageAdapter } from './storage';

export type PlaybackStatus = 'stopped' | 'playing' | 'paused' | 'loading' | 'error';

export type RepeatMode = 'off' | 'all' | 'one';

/** `inherit`: the colors of the page, for a player inside another application. It is neither in `PALETTES` nor saved. */
export type PaletteId = 'obsidian' | 'slate' | 'amber' | 'emerald' | 'sand' | 'inherit';

/** The tabs of the Settings window. */
export type SettingsTab = 'general' | 'theme' | 'plugins' | 'store';

export interface Track {
  id: string;
  src: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  format?: string;
  /** Native filesystem path when running in the Tauri desktop shell. */
  filePath?: string;
  /** Original name of a local file, written to exported playlists instead of its `blob:` address. */
  fileName?: string;
  /** True when `src` was created with URL.createObjectURL and should be revoked on cleanup. */
  isObjectUrl?: boolean;
  /** Desktop: the file was not found when it was last looked for. The track stays in the playlist, and playback skips it. */
  missing?: boolean;
}

export interface TrackInput {
  id?: string;
  src: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  format?: string;
  filePath?: string;
  fileName?: string;
  isObjectUrl?: boolean;
  missing?: boolean;
}

export interface EqualizerState {
  enabled: boolean;
  /** Preamp gain in dB (-12 to +12). */
  preamp: number;
  /** 10-band Winamp gains in dB (-12 to +12). */
  bands: number[];
  /** Active preset id, or 'custom' when manually adjusted. */
  preset: string;
}

export interface EqualizerPreset {
  id: string;
  name: string;
  preamp: number;
  bands: readonly number[];
}

export interface PaletteDefinition {
  id: PaletteId;
  name: string;
  swatch: string;
  accent: string;
  dark: boolean;
}

export interface PlayerSnapshot {
  status: PlaybackStatus;
  currentTrack: Track | null;
  currentIndex: number;
  tracks: Track[];
  currentTime: number;
  duration: number;
  buffered: number;
  volume: number;
  muted: boolean;
  balance: number;
  playbackRate?: number;
  shuffle: boolean;
  repeat: RepeatMode;
  showRemaining: boolean;
  equalizer: EqualizerState;
  palette: PaletteId;
  showEqualizer: boolean;
  showPlaylist: boolean;
  compact: boolean;
  errorMessage?: string;
}

export interface PersistedState {
  volume: number;
  muted: boolean;
  balance: number;
  playbackRate?: number;
  shuffle: boolean;
  repeat: RepeatMode;
  showRemaining: boolean;
  palette: PaletteId;
  showEqualizer: boolean;
  showPlaylist: boolean;
  compact: boolean;
  equalizer: EqualizerState;
  /** Saved non-blob track references (e.g. desktop file paths or remote URLs). */
  savedTracks?: TrackInput[];
}

export interface DesktopAppInfo {
  isDesktop: boolean;
  isPortable: boolean;
  dataDir?: string;
  version?: string;
}

export interface DesktopAudioFile {
  path: string;
  url: string;
  name: string;
}

export interface LanShareServerConfig {
  serverName: string;
  port: number;
  bindAddress: string;
  sharedFolders: string[];
  /** At least 6 characters. */
  pin: string;
  bearerToken: string;
  /** Web origins allowed to read responses, e.g. `http://192.168.1.10:3333`. Omitted or empty: every origin. */
  allowedOrigins?: string[];
}

export interface LanShareServerStatus {
  running: boolean;
  url?: string;
  serverName?: string;
  port?: number;
  folderCount?: number;
  trackCount?: number;
}

export interface AudioTagPatch {
  title?: string;
  artist?: string;
  album?: string;
}

export interface WriteAudioTagsResult {
  path: string;
  updatedFrames: string[];
  bytesWritten: number;
}

/** A playlist file chosen with the native picker. */
export interface PickedPlaylistFile {
  name: string;
  content: string;
  /** Absolute folder of the file, in native form; relative entries start from it. Missing or empty when unknown. */
  dir?: string;
}

/** Optional native desktop platform bridge (implemented by Tauri v2 in PR #6 / PR #18; omitted on Web/Embed). */
export interface PlatformBridge {
  isDesktop(): boolean;
  /** Where the state of the player is kept, instead of the storage of the page. */
  storage?: StorageAdapter;
  getAppInfo(): Promise<DesktopAppInfo>;
  pickAudioFiles(): Promise<DesktopAudioFile[] | null>;
  pickAudioFolder(): Promise<DesktopAudioFile[] | null>;
  resolveAudioPaths(paths: string[]): Promise<DesktopAudioFile[] | null>;
  pickPlaylistFile(): Promise<PickedPlaylistFile | null>;
  savePlaylistFile(content: string, defaultName?: string): Promise<boolean>;
  startLanShareServer?(config: LanShareServerConfig): Promise<LanShareServerStatus | null>;
  stopLanShareServer?(): Promise<boolean>;
  getLanShareStatus?(): Promise<LanShareServerStatus | null>;
  writeAudioTags?(filePath: string, tags: AudioTagPatch): Promise<WriteAudioTagsResult | null>;
  /** Without this function, the window is not the player's: no button, no drag, no resizing. */
  startWindowDrag?(): Promise<void>;
  minimizeWindow?(): Promise<void>;
  closeWindow?(): Promise<void>;
  toggleAlwaysOnTop?(): Promise<boolean>;
  resizeWindowToContent?(width: number, height: number): Promise<void>;
}

/** The texts of the player reduced to one line (`mini`), and of the button which brings the line back. */
export interface MiniLabels {
  player: string;
  previous: string;
  play: string;
  pause: string;
  next: string;
  noTrack: string;
  expand: string;
  reduce: string;
}
