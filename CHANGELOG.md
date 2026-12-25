# Changelog

All notable changes to **mPlay3r** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.1] - 2026-12-25

### Added

- **Intel Macs**: the macOS application now runs on Intel Macs too. One installer, `mPlay3r_<version>_universal.dmg`, replaces the one for Apple silicon only.

## [0.3.0] - 2026-12-25

### Added

- **Settings window**: a "Settings" button replaces "Store" and the color swatches in the header. One window gathers the application (time display, playback speed, shortcuts, about), the theme (interface and colors), the plugins with their own settings (new `settings` slot) and the Store. It also opens over themes which replace the whole interface, and the interface you choose is kept for the next start. New `toggleSettings(tab?)` and `show-settings`; `toggleStore()` and `show-store` open it on the Store.
- **Line of controls**: `<mp-mini target="#my-player">` shows previous, play, next and the name of the track on one line, anywhere in a page, for a player elsewhere in this page, hidden or not. `labels` gives its texts in the language of the page.
- **Colors of the page**: with `palette="inherit"`, the player takes the colors, fonts and radii of the dot-stash tokens of its page, its light and dark modes included, and lies on it without a card.
- **Player without plugins**: with `allow-plugins="false"`, a page removes the plugins and the Store from the Settings window, and the plugins installed before do not start.
- **npm package for applications that compile their own build**: importing `mplay3r/components/mplay3r-app.js` adds the components to a Stencil build, and `pkg:mplay3r/scss/themes/minimal/host` has the skin of the player without the tokens and skins of dot-stash. Releases now include the package (`mplay3r-<version>.tgz`).
- **Player inside another Tauri application**: the crate `tauri-plugin-mplay3r` and `createTauriPluginBridge()`, given to the `platform` property, bring native dialogs, files found again and a state on the disk to a host, which keeps its window. See `docs/EMBED-DESKTOP.md`.

### Changed

- **License**: mPlay3r moves from the MIT License to the [PolyForm Noncommercial License 1.0.0](LICENSE). Using, changing and sharing it stay free for noncommercial purposes, and commercial use is no longer permitted. Versions up to 0.2.0 stay under the MIT License. The web build now includes the license text.
- **Settings given by the page**: `palette`, `showEqualizer`, `showPlaylist` and `compact` now win over the saved state when they are set as properties too, not only as attributes.

## [0.2.0] - 2026-12-24

### Added

- **Missing files (desktop)**: tracks whose file is not found, at start or in an imported playlist, stay in the playlist with a "Not found" badge instead of being dropped. Playback skips them. Clicking one looks for all of them again, for example once their disk is plugged in.
- **Window (desktop)**: the player replaces the title bar of the system. Drag it by its header, and use its own buttons to keep it on top, minimize it or close it. The window follows the size of the player.

### Fixed

- **Playback status**: skipping quickly or pausing while loading no longer shows an error, a track added without playing no longer stays in `loading`, an invalid source is reported once, a refused autoplay is reported, and non-finite volume, balance or equalizer values are ignored.
- **Desktop on Linux**: local files can be played. They are served by a loopback-only server that requires a random token renewed at each launch, because WebKitGTK cannot play `mplay3r://` addresses. Long tracks streamed from a LAN library keep their full duration and can be seeked, and the play button stays right after a seek.
- **Moving or removing the player**: moving `<mplay3r-app>` elsewhere in the page no longer empties its playlist or stops its playback. A removed player saves its state, releases everything (media keys included) and works again when put back, with the tracks added in the meantime.
- **Keyboard shortcuts**: a key already used by a control or by the page is ignored, and several players no longer react to the same key.
- **Import errors**: unreadable or missing files and failed native dialogs are reported. A slow desktop start no longer replaces the saved playlist with an empty one, and the player starts even if the application fails to describe itself.
- **Playlists**: a track with a non-text field no longer empties the whole playlist, reordering a filtered list keeps the hidden tracks in place, and web exports contain file names instead of `blob:` addresses.
- **Local tags**: ID3v1 tags and ID3v2 tags longer than 64 KB are read, and multiple values are separated by `; `.
- **MP3 tag editing**: covers, lyrics, comments and custom fields are kept in ID3v2.2, ID3v2.3 and ID3v2.4 files. A file whose tag cannot be rewritten safely is left untouched, with an explicit error.
- **Desktop**: folder scans no longer loop on symbolic links, Windows-1252 and UTF-16 playlists import correctly, playlists with relative paths or `file://` addresses can be played, saved state survives an interrupted write, disk work no longer blocks the window, and Windows paths no longer carry the `\\?\` prefix.
- **Plugins**: installed plugins are kept between sessions. Their code is stored in IndexedDB and checked against its SHA-256 digest before it runs. A failed update brings the previous version back, updates keep a disabled plugin disabled, and a plugin that fails to start is tried again next time. After two starts that froze, the player opens without plugins so that the faulty one can be removed.
- **Plugins and the Store in 0.1.0**: the Store reaches its registries in the browser again, where every request failed with "Illegal invocation", and the desktop application accepts to run plugins and to show remote covers.
- **Plugin Store**: it opens at once. Registries are queried together with an 8-second limit, partial results and failures are shown, and the catalog is kept between two openings. The reason of a plugin failure is displayed, and a plugin file over 20 MB is refused before it is read.
- **Plugin `.zip` import**: compressed archives no longer hang in the browser.
- **Offline web app**: it opens offline after a single visit. An update applies once all its tabs are closed, so two versions are never mixed.
- **Themes**: when two plugins give the same id to their themes, switching from one to the other shows the right one.

### Security

- **LAN share server**: a PIN needs at least 6 characters instead of 4, PIN attempts are throttled (`429` + `Retry-After`), connections and Listening Party streams are capped (`503`), slow requests are cut off, and audio is sent in 64 KB blocks. An optional `allowedOrigins` list restricts CORS.
- **Trust in plugins**: the Store shows the source, the verification and the permissions of a plugin, and runs none of its code before you agree. It asks again when an update wants more permissions or comes from another registry. Permissions do not isolate a plugin, and the documentation now says so. Plugins without `track-metadata` no longer receive the paths of local files.
- **Desktop commands**: only the files you chose can be opened by path. Sharing folders or writing tags asks first in a native window, which the page cannot answer. On Windows, a path in a page or a playlist no longer makes the application connect to another computer, and possibly send it your sign-in details, unless you agree or have already chosen a file there. The saved playlist is kept when updating.
- **Plugin archives**: limited to 200 entries, 10 MB per file and 20 MB unpacked, whatever sizes they declare.

### Changed

- **Playback cost**: a time update no longer renders the whole player and its open playlist again. With 2,000 tracks, main-thread use drops from about 35% to 2.5%. A host page that changes a `Track` object must call `updateTrackMetadata()` for the row to follow.
- **Internal**: the root component is split into smaller modules (keyboard, media keys, persistence, plugin mounts, desktop and local files, window size), with the same behaviour and public API.
- **Tooling**: committed lockfiles and `npm ci`, TypeScript strict mode, pinned Rust toolchain, formatting and clippy checks in CI, and browser tests (`npm run test:browser`).

## [0.1.0] - 2026-11-27

### Added — Phase 1 (Lightweight Core Player)

- **StencilJS + `dot-stash` UI (`<mplay3r-app>`)**: Light-DOM Web Components (`<mp-header>`, `<mp-transport>`, `<mp-equalizer>`, `<mp-playlist>`) with 38 public `@Method()`s driven declaratively via `<ds-trigger>`, `headless` mode, compact/windowshade mode, MediaSession API, Drag & Drop, and Winamp keyboard bindings (`Space`, `Z`, `X`, `C`, `V`, `B`, `S`, `R`, `M`, arrows).
- **Native Web Audio API Engine & 10-band Winamp Equalizer**: Lazy-initialized DSP graph (`Preamp → 10× Peaking BiquadFilterNode 60Hz..16kHz → StereoPanner → MasterGain → AnalyserNode`), click-free parameter smoothing, bypass On/Off preserving settings, and 14 classic Winamp EQ presets.
- **Playlist Store & Offline Tags**: Fisher-Yates shuffle, Repeat (`off` / `all` / `one`), Winamp _Previous_ (>3s restarts track), instant search, `ds-sortable` reordering, M3U/M3U8/PLS import & M3U8 export, and zero-network local ID3v1/ID3v2.3/ID3v2.4 metadata extraction.
- **Minimalist Theme (5 Scoped Palettes)**: `obsidian`, `slate`, `amber`, `emerald`, and `sand` compiled on `pkg:dot-stash/scss/engine` (`minimal.css` ~8.2 KB gzip, zero global host pollution).
- **Web / PWA & Embeddable Web Component**: Offline-capable app-shell Service Worker (`sw.js`, skipping Range/audio/cross-origin requests), SVG PWA icon, `manifest.webmanifest`, multi-instance `embed-demo.html`, and automated CI bundle weight budgets (`scripts/check-size.mjs`).
- **Tauri v2 Desktop (Portable & Installable)**: Size-optimized Rust shell (`opt-level = "s"`, `lto = true`, `strip = true`), `mplay3r://` HTTP `206 Partial Content` streaming with strict canonical `AllowedPaths` security allowlist, automatic portable mode detection (`portable.flag`, `./data/`, `MPLAY3R_PORTABLE=1`), and native OS file/folder/playlist dialogs.

### Added — Phase 2 (Plugin SDK, Store & Official Addons Ecosystem)

- **Plugin SDK & Sandboxed `PluginHost`** (`mplay3r/plugin-sdk`): 6 plugin categories (`source`, `broadcast`, `visualizer`, `scraper`, `dsp`, `theme`), 10 least-privilege declarative permissions, error isolation, automatic disposer cleanup, 4 UI slots (`visualizer`, `track-info`, `panel`, `theme-root`), and extensible `RadioProvider` / `MediaSourceProvider` registries.
- **Lazy-Loaded Addons Store (`<mp-store>`)**: Zero bytes added to `minimal.css`, cryptographic **SHA-256** verification via Web Crypto API before native ESM loading, zero-dependency local `.zip` plugin installer (`DecompressionStream('deflate-raw')`), multi-registry support, connected by default to the official [`jezoock/mPlay3r-addons`](https://github.com/jezoock/mPlay3r-addons) registry (10 official zero-dependency addons: Web/FM Radio, Freebox Multiposte, Podcasts, Local LAN Share + Rust server, Live Broadcast SSE/WebRTC, Visualizers, AudioWorklet DSP, Metadata Scraper, Winamp Classic/Hi-Fi Rack themes, and Winamp `.wsz` skin loader).
- **Release & GitHub Pages Pipelines**: Subpath-safe PWA/Embed builds deployed automatically to GitHub Pages (`.github/workflows/pages.yml`), combined Desktop + Web/Embed release artifacts with `SHA256SUMS.txt` (`.github/workflows/release.yml`), and automated release-readiness checks (`npm run check:release`).
