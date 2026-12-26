# mPlay3r

Lightweight, Winamp-inspired audio player built with **StencilJS**, **[dot-stash](https://github.com/jezoock/dot-stash)**, **Web Audio API**, and **Tauri v2**.

One tiny codebase produces:

- **Standalone Web App / PWA** (`www/`)
- **Embeddable Web Component** (`<mplay3r-app>`, usable in any HTML, React, Vue, or Angular app)
- **Portable Desktop Binary** (single executable + `portable.flag` / `./data/`)
- **Installable Desktop App** (NSIS/MSI on Windows, AppImage/Deb on Linux, one DMG for Apple silicon and Intel Macs)

---

## Phase 1 Features (Base Player — Zero Plugins, Zero Scraping)

- **Winamp-grade playback controls**: Play, Pause, Stop, Previous (>3s restarts track), Next, Seek scrubber with buffer track, clickable Elapsed / Remaining time display, Volume, Mute, Stereo Balance (`L`–`C`–`R`), Shuffle, Repeat (`Off` → `All` → `One`), and Compact / Windowshade mode.
- **10-band Winamp Equalizer**: Native Web Audio API DSP graph (`60Hz`, `170Hz`, `310Hz`, `600Hz`, `1K`, `3K`, `6K`, `12K`, `14K`, `16K`), Preamp (`-12 dB` to `+12 dB`), live frequency response curve, On/Off bypass switch, Reset, and 14 classic Winamp presets (`Flat`, `Rock`, `Pop`, `Classical`, `Jazz`, `Electronic`, `Club`, `Full Bass`, `Full Treble`, `Full Bass & Treble`, `Vocal`, `Acoustic`, `Headphones`, `Soft`).
- **Playlist manager**: Open files, open folders, Drag & Drop anywhere on the player, instant search/filter, accessible keyboard & button reordering (`ds-sortable`), Import `.m3u` / `.m3u8` / `.pls`, Export `.m3u8`, and offline local filename + ID3v1/ID3v2 tag reading (zero network calls).
- **Minimalist theme with 5 live color schemes**: `obsidian`, `slate`, `amber`, `emerald`, and `sand`, powered by `dot-stash` scoped SCSS design tokens.
- **Settings window**: time display, playback speed and shortcuts, interface and colors, plugins and their own settings, and the Plugin Store. It opens from the header, or with `toggleSettings` (`action='toggleSettings:["theme"]'` for one tab: `general`, `theme`, `plugins`, `store`), even when a theme replaces the whole interface.
- **Built for theming with `ds-trigger`**: Every player control uses `<ds-trigger target="#mplay3r" action="...">` invoking public `@Method()`s on `<mplay3r-app>` — including a `headless` mode for Phase 2 radical themes.
- **Keyboard shortcuts**: `Space` Play/Pause, `Z` Prev, `X` Play, `C` Pause / resume (toggle), `V` Stop, `B` Next, `S` Shuffle, `R` Repeat, `M` Mute, `←`/`→` Seek ±5s, `↑`/`↓` Volume ±5%.

---

## Live Demo & Official Addons

- **Standalone Web App / PWA (GitHub Pages)**: `https://jezoock.github.io/mPlay3r/`
- **Multi-Instance Embed & `ds-trigger` Demo**: `https://jezoock.github.io/mPlay3r/embed-demo.html`
- **Official Addons & SHA-256 Registry**: [`jezoock/mPlay3r-addons`](https://github.com/jezoock/mPlay3r-addons) (10 zero-dependency addons: Radios, Freebox Multiposte, Podcasts, LAN Library Share, Live Broadcast SSE/WebRTC, Visualizers, AudioWorklet DSP, Metadata Scraper, Classic/Hi-Fi Themes, Winamp `.wsz` Skins)
- **Changelog**: see [CHANGELOG.md](CHANGELOG.md)

## Project Status

- **Phase 1 (completed)**: Base player without plugins or scraping — transport, playlist, 10-band EQ, minimalist theme with 5 color palettes, Web/PWA + Embeddable Web Component + Tauri v2 Desktop (portable & installable).
- **Phase 2 (completed)**: Plugin SDK (`mplay3r/plugin-sdk`) with declared permissions, lazy-loaded `<mp-store>` with cryptographic SHA-256 verification, and 19 official addons in `jezoock/mPlay3r-addons`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

> **Only install plugins you trust.** A permission describes what a plugin may ask of the API mPlay3r gives it. It does not isolate its code, which runs in the same page as the player and can do all the page can. See [Trust in plugins](docs/ARCHITECTURE.md#trust-in-plugins).

---

## Quick Start

### Requirements

- Node.js `>= 22`
- For Desktop builds: Rust toolchain (`rustup`) and Tauri v2 OS prerequisites

### Web / Dev Server

```bash
npm install
npm start
```

Open `http://localhost:3333/` for the standalone app or `http://localhost:3333/embed-demo.html` for the multi-instance embed & external `ds-trigger` demo.

### Production Build, Release Checks & Tests

```bash
npm run build           # Compiles SCSS theme + Stencil www/, dist/, dist/components/, loader/
npm run check:size      # Enforces gzip/brotli weight ceilings
npm run check:release   # Verifies SemVer parity (TS/Rust/Tauri/CHANGELOG) & GitHub Pages subpath safety
npm test                # Runs zero-dependency core unit tests on Node 22
npm run typecheck       # TypeScript type checking
npm run lint            # ESLint
npm run lint:css        # Stylelint
```

### Desktop (Tauri v2)

```bash
npm run desktop:dev     # Live desktop development
npm run desktop:build   # Builds portable binary + OS installers
```

**Portable mode**: place an empty `portable.flag` file (or a `data/` folder) next to the compiled `mPlay3r` binary (or set `MPLAY3R_PORTABLE=1`). All settings and playlists stay inside `./data/state.json`.

**First opening on macOS**: Apple has not checked the application, so macOS blocks it the first time, with the message _"mPlay3r" Not Opened_.

1. Click **Done**, not _Move to Trash_.
2. Within the hour, open **System Settings → Privacy & Security** and scroll down to **Security**.
3. Next to _"mPlay3r" was blocked to protect your Mac_, click **Open Anyway**, then confirm.

Only do this for a file downloaded from the [releases](https://github.com/jezoock/mPlay3r/releases) of this repository. Apple describes these steps in [Safely open apps on your Mac](https://support.apple.com/102445).

---

## Embedding `<mplay3r-app>` in Any Web App

Load the scoped minimalist stylesheet (`minimal.css` never touches host `body` or heading styles) and the Stencil ESM module:

```html
<link rel="stylesheet" href="/dist/css/minimal.css" />
<script type="module" src="/dist/mplay3r/mplay3r.esm.js"></script>

<mplay3r-app
  id="my-player"
  palette="sand"
  persist="false"
  tracks='[{"src":"/audio/demo.mp3","title":"Demo Track","artist":"Artist"}]'
></mplay3r-app>

<!-- Control the player declaratively from anywhere in your page with dot-stash ds-trigger -->
<ds-trigger type="button" mods="sm,stl-1" target="#my-player" action="togglePlay">Play / Pause</ds-trigger>
<ds-trigger type="button" mods="sm,stl-2" target="#my-player" action="toggleEqualizer">Equalizer</ds-trigger>
<ds-trigger type="button" mods="sm,stl-3" target="#my-player" action='setPalette:["amber"]'>Amber</ds-trigger>
```

For completely custom UIs (and Phase 2 full-layout themes), add `headless`:

```html
<mplay3r-app id="custom-player" headless>
  <ds-trigger type="button" target="#custom-player" action="previous">Prev</ds-trigger>
  <ds-trigger type="button" target="#custom-player" action="togglePlay">Play</ds-trigger>
  <ds-trigger type="button" target="#custom-player" action="next">Next</ds-trigger>
</mplay3r-app>
```

### One Line, with the Colors of Your Application

```html
<header><mp-mini target="#my-player"></mp-mini></header>
<aside><mplay3r-app id="my-player" palette="inherit"></mplay3r-app></aside>
```

- **`<mp-mini>`** controls a player from anywhere in the page, on one line from 200 px wide: previous, play, next and the name of the track. The player may be hidden, come later or be replaced, and goes on without the line. The `labels` property gives its texts, in English by default: `line.labels = { play: 'Lire', noTrack: 'Aucun morceau' }`. The names are `player` (the group of buttons), `previous`, `play`, `pause`, `next` and `noTrack`.
- **`palette="inherit"`** takes the colors, fonts and radii of the dot-stash tokens of the page (`--ds-color-*`…). They may change at any time, for a dark mode for example. The Settings window then offers no color. A line has the palette of its player.

**`allow-plugins="false"`** gives a player without plugins: the Settings window has no Plugins nor Store, and the plugins installed before do not start. `registerPlugin()` still works for those of your page.

`palette`, `showEqualizer`, `showPlaylist` and `compact` win over the saved state when the page sets them, as attributes or as properties, before the player loads.

For the desktop features in another Tauri application, see [docs/EMBED-DESKTOP.md](docs/EMBED-DESKTOP.md).

### In a Stencil Application

Install the package of a release: `npm install https://github.com/jezoock/mPlay3r/releases/download/v<version>/mplay3r-<version>.tgz`. If the application uses dot-stash, keep a single one with `"overrides": { "dot-stash": "$dot-stash" }`. One import, in any module, makes the build compile the player with the components of the application:

```ts
import 'mplay3r/components/mplay3r-app.js';
```

The stylesheet of the application needs the default theme of dot-stash, then the skin of the player. It adds no token, no icon and no rule outside the player, and uses the engine of dot-stash as the application has configured it. The `pkg:` URLs need the current API of Sass, with its `NodePackageImporter`.

```scss
@use 'pkg:dot-stash/scss/themes/default';
@use 'pkg:mplay3r/scss/themes/minimal/host';
```

---

## License

mPlay3r is free for **noncommercial** use, under the [PolyForm Noncommercial License 1.0.0](LICENSE). You can use it, change it and share it for personal projects, study or hobbies, and so can charities, schools and public institutions. Commercial use is not permitted. The source code is public, but this is not an open source license as the [OSI](https://opensource.org/osd) defines it.

Versions up to 0.2.0 were published under the MIT License and stay available under it. The [official addons](https://github.com/jezoock/mPlay3r-addons) have their own license.

Icons via `dot-stash` (Lucide, ISC License).
