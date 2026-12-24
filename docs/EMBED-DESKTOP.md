# The player inside another Tauri application

`<mplay3r-app>` works in the page of any application (see "Embedding" in the [README](../README.md)). In a Tauri 2 application, the plugin `tauri-plugin-mplay3r` also gives it what a page cannot do: native dialogs, files found again at the next start, and a state kept on the disk. The window stays the application's: the player shows no window button, and neither moves nor resizes it.

## Rust

```toml
# src-tauri/Cargo.toml
[dependencies]
tauri-plugin-dialog = "2"
tauri-plugin-mplay3r = { git = "https://github.com/jezoock/mPlay3r", rev = "<commit>" }
```

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_mplay3r::init())
```

- `tauri_plugin_dialog` is required, but may be registered later, in `setup`. The player must be registered on the `Builder`: its protocol has to be known before the first window opens.
- On Linux, `init()` adds `127.0.0.1` to the `no_proxy` variable of the process, without which WebKitGTK would send local files to a proxy. Call it before the application starts any thread.
- The player keeps its data in `mplay3r/`, in the configuration folder of the application, and reads nothing else there.
- The last state is written before the application exits. `AppHandle::restart` called on the main thread skips this: use `request_restart`.

## Permissions

```json
{ "permissions": ["mplay3r:default"] }
```

| Permission                  | Gives                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `mplay3r:default`           | Dialogs for files, folders and playlists, files the user chose before, state of the player |
| `mplay3r:allow-lan-sharing` | Sharing of folders on the local network, which opens a port                                |
| `mplay3r:allow-write-tags`  | Writing of the title, artist and album in MP3 files                                        |

A permission is given to the whole page, plugins of the player included. Sharing and writing also ask the user in a native window.

## Page

```ts
import { createTauriPluginBridge } from 'mplay3r';

player.platform = createTauriPluginBridge();
```

Set `platform` before the player is in the page: it reads its state when it starts. In JSX, `<mplay3r-app platform={platform} />`, with an object created once. Outside Tauri, the same code gives the player of a web page.

## Content security policy

The player needs, in addition to what Tauri needs (`connect-src ipc: http://ipc.localhost`):

| System  | `media-src`                | Why                                                                            |
| ------- | -------------------------- | ------------------------------------------------------------------------------ |
| Linux   | `http://127.0.0.1:*`       | Local server with a random port and a secret address, which WebKitGTK can play |
| macOS   | `mplay3r:`                 | Custom protocol                                                                |
| Windows | `http://mplay3r.localhost` | The same protocol, as WebView2 names it                                        |

`"media-src": "'self' mplay3r: http://mplay3r.localhost http://127.0.0.1:*"` is right for the three. Music from the Internet needs its origins there too.

- `connect-src` needs nothing more to play local files.
- With `style-src 'self'`, the styles of Stencil components need the nonce of Tauri: `<meta name="csp-nonce" content="__TAURI_STYLE_NONCE__" />` in the page.
- The plugins of the player are loaded from `blob:` (`script-src`) and downloaded from `https://raw.githubusercontent.com` (`connect-src`). A policy without them blocks the Store and its plugins, and nothing else: set `allow-plugins="false"` on the player to remove both from its Settings window. The style of a theme from a plugin has no nonce, so `style-src 'self'` blocks it.
- On Windows, windows with `useHttpsScheme` are not supported: the addresses of the files are in `http:`.

## Not included

- The portable mode and the window commands, which belong to mPlay3r itself.
- The commands without the prefix `plugin:mplay3r|`: a plugin of the player which calls them by name, such as LAN Library Share, does not work in another application.

## License

The crate and the package are under the [PolyForm Noncommercial License 1.0.0](../LICENSE), like the rest of mPlay3r.
