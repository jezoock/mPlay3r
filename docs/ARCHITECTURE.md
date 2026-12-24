# mPlay3r Architecture & Two-Phase Roadmap

## Design Goals

1. **Minimal weight across all targets**:
   - **Web / Embeddable Custom Element**: StencilJS light-DOM components + tree-shaken `dot-stash` components (`ds-trigger`, `ds-range`, `ds-icon`, `ds-toggle`, `ds-select`, `ds-sortable`, `ds-badge`, `ds-tooltip`, `ds-toaster`) + zero-dependency TypeScript audio/playlist core + Web Audio API native DSP (no external DSP/state/UI runtime libraries).
   - **Desktop (Portable & Installable)**: Tauri v2 (Rust) wrapping the exact same `www/` Stencil build using the OS native WebView (~5–10 MB standalone binaries vs ~150 MB for Electron).
2. **Declarative control via `dot-stash` (`ds-trigger`)**:
   - `<mplay3r-app>` acts as the light-DOM state & audio controller exposing public `@Method()` actions (`play`, `pause`, `togglePlay`, `stop`, `previous`, `next`, `playTrack`, `setPalette`, `toggleEqualizer`, `applyEqPreset`, etc.).
   - Every control in the UI — and any external control in a host page or Phase 2 theme — triggers the player through `<ds-trigger target="#mplay3r" action="...">`.
3. **Scoped CSS Token Theming**:
   - Built on `pkg:dot-stash/scss/engine`.
   - Each color scheme (`obsidian`, `slate`, `amber`, `emerald`, `sand`) overrides `--ds-color-*` and `--mp-*` tokens inside `[data-mp-palette='...']` and re-emits `@include ds-tokens(colorset, focus)`.
   - `inherit` has no such scope: the class `--inherit` only gives `--mp-*` a role among the `--ds-color-*` of the page, and flattens the player (`_inherit.scss`). It is not in `PALETTES`, and the saved state keeps the last palette of the player itself.
   - `scss/themes/minimal/host.scss` is for a page that compiles its own stylesheet: the partials read the engine without configuring it (only `_tokens.scss` does), and the images of the icons are written inside `.mp-app`.
   - `dist/css/minimal.css` never touches global `body` / heading tags, so `<mplay3r-app>` embeds cleanly into third-party web apps.

---

## Signal & Data Flow (Phase 1)

```text
  <ds-trigger target="#mplay3r" action="...">     Keyboard / Drag & Drop / MediaSession
                       │                                           │
                       └──────────────────┬────────────────────────┘
                                          ▼
                                   <mplay3r-app>
                       ┌──────────────────┴──────────────────┐
                       ▼                                     ▼
                 PlaylistStore                          AudioEngine
         (shuffle, repeat, filter,              HTMLAudioElement
          M3U/PLS I/O, reorder)                   └─► MediaElementSource
                                                        └─► Preamp (GainNode)
                                                              └─► 10× BiquadFilterNode (60Hz..16kHz)
                                                                    └─► StereoPannerNode (Balance)
                                                                          └─► Master GainNode
                                                                                └─► AnalyserNode ──► Destination
                                                                                       ▲
                                                                          (Phase 2 Visualizer Hook)
```

### Desktop Streaming (`src-tauri/`)

- Custom URI scheme protocol `mplay3r://` (`http://mplay3r.localhost/` on Windows WebView2) with HTTP `206 Partial Content` byte-range chunking (512 KB chunks) so large lossless FLAC files stream smoothly with flat RAM usage.
- On Linux, WebKitGTK hands audio to GStreamer, which does not know `mplay3r://`. Local files go through an HTTP server bound to `127.0.0.1` (`local_media.rs`): random port, random token renewed at each launch, exact `Host`, same `AllowedPaths` allowlist.
- Only the files in `AllowedPaths` are served: those opened since the start through an OS dialog, or by path if the user chose them one day.
- `authorized-paths.json` (`audio_grants.rs`), next to `state.json`, lists the files the user chose: in a dialog, in a folder, or cited by a playlist they opened. The page cannot write it. At start, before the page loads, it takes the paths of the saved playlist, unless the page put in it a file the user never chose. This covers the first start after an update, and a list which was lost. A missing file (unplugged disk) keeps its place.
- Sharing folders on the network and writing tags in a file ask in a native window first (`confirm.rs`), which shows the real paths. An agreement lasts until the application closes; one given in less than 0.7 second, a key meant for the window underneath, is asked again. After a refusal, no window opens for 10 seconds, then twice as long each time, up to 10 minutes.
- Portable mode auto-detection (`portable.flag`, adjacent `data/` folder, or `MPLAY3R_PORTABLE=1`): writes all state into `./data/state.json` next to the binary.

---

## Player on one line

With `mini`, `<mplay3r-app>` renders `<mp-mini>` in the place of its interface. The engine and the playlist stay in `<mplay3r-app>`, so the sound goes on. `mini` belongs to the page: it is not in the saved state, and the button of the header which brings the line back only exists once the page has set it.

- **Panels**: the methods which open one leave the line. A panel left open under the line counts as closed: the first call shows it.
- **Settings window**: it opens over the line, which stays.
- **Theme with a layout of its own**: the line replaces it. With the whole player, the line stays on top of the layout, which has no button to go back.
- **Plugin slots**: not mounted, as in `compact`.

What the page asks (`palette`, `showEqualizer`, `showPlaylist`, `compact`) wins over the saved state. These properties have no default value in their declaration: `componentWillLoad` sets it, which is how it knows what the page has given.

---

## Settings window

`<mp-settings>` is a modal `<dialog>` rendered by `<mplay3r-app>` next to the interface, not inside it: it opens over any theme, but not in `headless` mode. It holds the Store (`toggleStore`, `showStore` and `show-store` open it on this tab). On desktop, the player is at least as tall as this window while it is open, since the native window has the size of the player.

- **Settings of a plugin**: `ctx.registerSlot({ id, slot: 'settings', mount })`, with the `ui-slot` permission, mounts in the card of the plugin. `mount` runs each time the "Plugins" tab is displayed, and its cleanup function when it is left. Versions up to 0.2.0 accept this slot and never mount it.
- **Interface**: the choice of the user is kept next to the list of plugins (`mplay3r.plugins.v1.theme`), like all that concerns them, and shared by the players of an origin. A theme installed or enabled by the user is displayed and becomes the choice. A plugin which starts with the player, is provided by the page or is updated never replaces it: what it asks through `setActiveTheme()` meanwhile is ignored. If the theme chosen is missing, the default interface is used.

---

## Trust in plugins

A plugin is JavaScript loaded in the page of the player. **Permissions do not isolate it.** They describe what it means to do, and limit the API it receives (`ctx`): without `playback-control`, `ctx.playback.play()` fails; without `track-metadata`, tracks come without the path of local files. Nothing stops the code from going around this API: it can read the page and its storage, use `fetch`, and call the commands of the desktop application.

What protects the user is therefore their choice, and what they are told:

- `<mp-store>` shows the source of a plugin, its verification and its permissions **before** loading it, since loading a module runs it. It asks again when an update wants more permissions, or comes from another registry than the installed version. The permissions of a lone `.js` file are only known by running it, which the window says.
- SHA-256 proves that the code is the one the registry announces. It says nothing about what this code does.
- Code which declares more permissions than its registry announced is refused. It has run once by then.
- On desktop, the most sensitive commands ask in a native window, which the page cannot answer.

A host page which uses `PluginStore` itself is not asked anything, unless it gives a `confirm` function to `installFromCatalog` and `installFromLocalFile`.

Two fields of the manifest are only informative. `runtime` says where a plugin is useful, and is not checked. `local-server` announces that it uses the LAN sharing of the desktop application, and gives access to no function of `ctx`.

---

## Phase 2 Readiness (Plugins, Store, Scrapers & Radical Themes)

Phase 1 deliberately ships **zero plugins and zero network scraping**, while exposing clean extension contracts on `<mplay3r-app>` so Phase 2 requires no breaking rewrite:

| Phase 2 Capability                                        | Phase 1 Hook Already in Place                                                                                                                                                                              |
| :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Full-layout custom themes**                             | `<mplay3r-app id="mplay3r" headless>` renders only slotted markup; custom themes place `<ds-trigger target="#mplay3r" action="...">` anywhere and subscribe to `mpStateChange` / `mpTimeUpdate`.           |
| **Winamp `.wsz` skin plugin**                             | Mounts a sprite-based renderer inside headless mode or a theme slot, delegating all clicks to `<mplay3r-app>` methods via `ds-trigger`.                                                                    |
| **Visualizer plugins (Canvas / WebGL / GLSL / MilkDrop)** | `await player.getAudioAnalyser()` returns the live `AnalyserNode` (`fftSize = 2048`) connected post-EQ & post-volume.                                                                                      |
| **DSP / Audio effect plugins (`AudioWorklet`)**           | `await player.getAudioContext()` exposes the `AudioContext` for inserting worklet nodes into the signal chain.                                                                                             |
| **Metadata scraping plugins**                             | `mpTrackChange` / `mpPlaylistChange` events + track metadata patching keep scraping 100% opt-in and external to the base build (CORS-free via Tauri Rust on desktop, CORS-friendly APIs on web).           |
| **Integrated plugin store**                               | Decentralized JSON manifest registry (SHA-256 verified) keeping the installed code in IndexedDB on every platform (on desktop, in the WebView profile: plugins do not follow a portable `./data/` folder). |
