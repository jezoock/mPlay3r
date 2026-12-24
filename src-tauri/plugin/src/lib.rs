//! The desktop part of mPlay3r, as a Tauri plugin: `mplay3r_lib` uses it, and so can another application.

mod audio_grants;
mod confirm;
mod lan_server;
#[cfg(target_os = "linux")]
mod local_media;
mod portable;
mod remote_paths;
mod streaming;
mod tags;

use audio_grants::AudioGrants;
use confirm::Confirmations;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use remote_paths::{is_remote, server_of};
use serde::Serialize;
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::http::{header, Response, StatusCode};
use tauri::ipc::Invoke;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, RunEvent, State, Wry};
use tauri_plugin_dialog::{DialogExt, FilePath};

/// Canonical audio paths opened since the start, which can be played and tagged. `AudioGrants` tells which ones can be.
struct AllowedPaths(Mutex<HashSet<PathBuf>>);

/// Plays local files on Linux. Empty when the server could not start.
#[cfg(target_os = "linux")]
static LOCAL_MEDIA: std::sync::OnceLock<local_media::LocalMediaServer> = std::sync::OnceLock::new();

struct AppStorageState {
    is_portable: bool,
    data_dir: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopAppInfo {
    is_desktop: bool,
    is_portable: bool,
    data_dir: String,
    version: String,
}

#[derive(Serialize)]
struct DesktopAudioFile {
    path: String,
    url: String,
    name: String,
}

#[derive(Serialize)]
struct PlaylistFilePayload {
    name: String,
    content: String,
    /// Absolute folder of the picked file, used to resolve relative playlist entries.
    dir: String,
}

type Job = Box<dyn FnOnce() + Send>;

/// Runs jobs one at a time, in submission order, on a dedicated thread.
struct SerialQueue(mpsc::Sender<Job>);

impl SerialQueue {
    fn new() -> Self {
        let (sender, jobs) = mpsc::channel::<Job>();
        std::thread::spawn(move || {
            for job in jobs {
                // One failing job must not take the queue down with it.
                let _ = catch_unwind(AssertUnwindSafe(job));
            }
        });
        Self(sender)
    }

    fn push(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.0.send(Box::new(job));
    }

    /// Waits until every job submitted so far has finished, or until `timeout`.
    fn flush(&self, timeout: Duration) {
        let (done, wait) = mpsc::channel::<()>();
        self.push(move || drop(done));
        let _ = wait.recv_timeout(timeout);
    }
}

/// Queues for the commands that touch the disk, so they neither block the window nor overtake each other.
///
/// Tauri's own async commands run concurrently: an older state save could then finish after a newer one.
struct CommandQueues {
    state: SerialQueue,
    files: SerialQueue,
    /// Apart from the files: it may wait for the answer of the user, like the LAN commands.
    tags: SerialQueue,
    lan: SerialQueue,
}

impl CommandQueues {
    fn new() -> Self {
        Self {
            state: SerialQueue::new(),
            files: SerialQueue::new(),
            tags: SerialQueue::new(),
            lan: SerialQueue::new(),
        }
    }

    fn for_command(&self, command: &str) -> Option<&SerialQueue> {
        match command {
            "load_persisted_state" | "save_persisted_state" => Some(&self.state),
            "resolve_audio_paths" => Some(&self.files),
            "write_audio_tags" => Some(&self.tags),
            "start_lan_share_server" | "stop_lan_share_server" | "get_lan_share_status" => {
                Some(&self.lan)
            }
            _ => None,
        }
    }

    /// Lets pending writes reach the disk before the process exits. Without an answer of the user, tags are not written:
    /// there is nothing to wait for.
    fn flush_writes(&self, confirmations: &confirm::Confirmations) {
        self.state.flush(EXIT_FLUSH_TIMEOUT);
        let deadline = Instant::now() + EXIT_FLUSH_TIMEOUT;
        self.files.flush(EXIT_FLUSH_TIMEOUT);
        if !confirmations.is_waiting() {
            self.tags.flush(deadline.saturating_duration_since(Instant::now()));
        }
    }
}

const EXIT_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

/// Removes the `\\?\` prefix that Windows adds to canonical paths, wherever it occurs in `text`.
///
/// `?` is not allowed in Windows file names, so this sequence can only be that prefix.
fn strip_verbatim_prefixes(text: &str) -> String {
    text.replace(r"\\?\UNC\", r"\\").replace(r"\\?\", "")
}

/// Same as [`strip_verbatim_prefixes`] for JSON text, where every backslash is doubled.
fn strip_verbatim_prefixes_in_json(json: &str) -> String {
    json.replace(r"\\\\?\\UNC\\", r"\\\\").replace(r"\\\\?\\", "")
}

/// Path as handed to JavaScript. The allowlist and stream URLs keep the canonical form.
fn path_for_js(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw.starts_with(r"\\?\") {
        strip_verbatim_prefixes(&raw)
    } else {
        raw.into_owned()
    }
}

fn build_stream_url(canonical: &Path) -> String {
    #[cfg(target_os = "linux")]
    if let Some(server) = LOCAL_MEDIA.get() {
        return server.url_for(canonical);
    }
    let encoded = utf8_percent_encode(&canonical.to_string_lossy(), NON_ALPHANUMERIC).to_string();
    // On Windows WebView2 custom protocols use `http://<scheme>.localhost/`; others use `<scheme>://localhost/`.
    #[cfg(target_os = "windows")]
    {
        format!("http://mplay3r.localhost/{encoded}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("mplay3r://localhost/{encoded}")
    }
}

fn is_path_authorized(path: &Path, allowlist: &AllowedPaths) -> bool {
    allowlist
        .0
        .lock()
        .map(|set| set.contains(path))
        .unwrap_or(false)
}

fn authorize_audio_path(path: &Path, allowlist: &AllowedPaths) -> Option<DesktopAudioFile> {
    if !streaming::is_supported_audio(path) {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if !canonical.is_file() {
        return None;
    }
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let url = build_stream_url(&canonical);
    let path_str = path_for_js(&canonical);

    if let Ok(mut guard) = allowlist.0.lock() {
        guard.insert(canonical);
    }

    Some(DesktopAudioFile {
        path: path_str,
        url,
        name,
    })
}

/// Opens files the user has just chosen, and remembers them for the next starts.
fn open_chosen_files(
    paths: impl IntoIterator<Item = PathBuf>,
    allowlist: &AllowedPaths,
    grants: &AudioGrants,
) -> Vec<DesktopAudioFile> {
    let files: Vec<_> = paths
        .into_iter()
        .filter_map(|path| authorize_audio_path(&path, allowlist))
        .collect();
    grants.add(files.iter().map(|file| file.path.clone()));
    files
}

/// Opens files the page asks for by path: only those the user chose one day, under this name or their real one.
fn open_granted_files(paths: Vec<String>, allowlist: &AllowedPaths, grants: &AudioGrants) -> Vec<DesktopAudioFile> {
    let granted = paths.into_iter().filter(|path| {
        grants.contains(path)
            || (!is_remote(path) && fs::canonicalize(path).is_ok_and(|real| grants.contains(&path_for_js(&real))))
    });
    // The page keeps the real path it receives, and will ask for it next time.
    open_chosen_files(granted.map(PathBuf::from), allowlist, grants)
}

fn file_path_to_pathbuf(fp: FilePath) -> Option<PathBuf> {
    fp.into_path().ok()
}

#[tauri::command]
fn get_app_info(storage: State<'_, AppStorageState>) -> DesktopAppInfo {
    DesktopAppInfo {
        is_desktop: true,
        is_portable: storage.is_portable,
        data_dir: path_for_js(&storage.data_dir),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[tauri::command]
async fn pick_audio_files(
    app: tauri::AppHandle,
    allowlist: State<'_, AllowedPaths>,
    grants: State<'_, AudioGrants>,
) -> Result<Vec<DesktopAudioFile>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("Audio files", streaming::SUPPORTED_AUDIO_EXTS)
        .blocking_pick_files();

    let Some(paths) = picked else {
        return Ok(Vec::new());
    };

    let paths = paths.into_iter().filter_map(file_path_to_pathbuf);
    Ok(open_chosen_files(paths, &allowlist, &grants))
}

#[tauri::command]
async fn pick_audio_folder(
    app: tauri::AppHandle,
    allowlist: State<'_, AllowedPaths>,
    grants: State<'_, AudioGrants>,
) -> Result<Vec<DesktopAudioFile>, String> {
    let Some(folder) = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(file_path_to_pathbuf)
    else {
        return Ok(Vec::new());
    };

    let mut found = Vec::new();
    streaming::scan_folder_recursive(&folder, &mut found);
    Ok(open_chosen_files(found, &allowlist, &grants))
}

#[tauri::command]
fn resolve_audio_paths(
    paths: Vec<String>,
    allowlist: State<'_, AllowedPaths>,
    grants: State<'_, AudioGrants>,
) -> Vec<DesktopAudioFile> {
    open_granted_files(paths, &allowlist, &grants)
}

/// Windows-1252 characters for bytes `0x80..=0x9F`; every other byte equals its Unicode code point.
/// The five unassigned bytes map to the matching control character, as browsers do.
const WINDOWS_1252_HIGH: [char; 32] = [
    '\u{20AC}', '\u{81}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{8D}', '\u{017D}', '\u{8F}',
    '\u{90}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{9D}', '\u{017E}', '\u{0178}',
];

/// Decodes playlist bytes: byte order mark first, then UTF-8, then Windows-1252 (the historical M3U encoding).
fn decode_playlist(bytes: &[u8]) -> String {
    let utf16 = |body: &[u8], to_unit: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = body.as_chunks::<2>().0.iter().map(|pair| to_unit(*pair)).collect();
        String::from_utf16_lossy(&units)
    };
    if let Some(body) = bytes.strip_prefix(b"\xFF\xFE") {
        return utf16(body, u16::from_le_bytes);
    }
    if let Some(body) = bytes.strip_prefix(b"\xFE\xFF") {
        return utf16(body, u16::from_be_bytes);
    }
    let body = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    match std::str::from_utf8(body) {
        Ok(text) => text.to_string(),
        Err(_) => body
            .iter()
            .map(|&byte| match byte {
                0x80..=0x9F => WINDOWS_1252_HIGH[usize::from(byte - 0x80)],
                _ => char::from(byte),
            })
            .collect(),
    }
}

fn read_playlist_file(path: &Path) -> Result<PlaylistFilePayload, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    // Playlists exported by earlier versions on Windows contain `\\?\` paths.
    let content = strip_verbatim_prefixes(&decode_playlist(&bytes));
    let dir = std::path::absolute(path)
        .ok()
        .and_then(|p| p.parent().map(path_for_js))
        .unwrap_or_default();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "playlist.m3u8".to_string());

    Ok(PlaylistFilePayload { name, content, dir })
}

/// Reads a playlist the user has just chosen. The page then asks for the files it cites.
///
/// A playlist may come from anywhere: the user agrees before its files make this computer contact another one, unless they
/// have already chosen a file there. Without an agreement, these files are not found.
fn open_playlist(
    path: &Path,
    grants: &AudioGrants,
    confirmations: &Confirmations,
    ask: &dyn Fn(confirm::Question) -> confirm::Answer,
) -> Result<PlaylistFilePayload, String> {
    let playlist = read_playlist_file(path)?;
    let mut cited = audio_grants::playlist_paths(&playlist.name, &playlist.content, &playlist.dir);
    let known = |server: &str| {
        server_of(&playlist.dir).as_deref() == Some(server) || grants.any(|path| server_of(path).as_deref() == Some(server))
    };
    let servers: BTreeSet<String> = cited.iter().filter(|path| is_remote(path)).filter_map(|path| server_of(path)).collect();
    let (mut allowed, unknown): (Vec<String>, Vec<String>) = servers.into_iter().partition(|server| known(server));
    if !unknown.is_empty() && confirmations.allow_servers(&unknown, ask).is_ok() {
        allowed.extend(unknown);
    }
    cited.retain(|path| !is_remote(path) || server_of(path).is_some_and(|server| allowed.contains(&server)));
    grants.add(cited.into_iter().flat_map(audio_grants::names_of));
    Ok(playlist)
}

#[tauri::command]
async fn pick_playlist_file(
    app: tauri::AppHandle,
    window: tauri::Window,
    grants: State<'_, AudioGrants>,
    confirmations: State<'_, Confirmations>,
) -> Result<Option<PlaylistFilePayload>, String> {
    let Some(path) = app
        .dialog()
        .file()
        .add_filter("Playlists", &["m3u", "m3u8", "pls"])
        .blocking_pick_file()
        .and_then(file_path_to_pathbuf)
    else {
        return Ok(None);
    };

    let ask = |question| confirm::ask_in_window(&window, question);
    open_playlist(&path, &grants, &confirmations, &ask).map(Some)
}

#[tauri::command]
async fn save_playlist_file(
    app: tauri::AppHandle,
    content: String,
    default_name: String,
    grants: State<'_, AudioGrants>,
) -> Result<bool, String> {
    // A name only: the page must not lead the window to a folder.
    let name = default_name.rsplit(['/', '\\']).next().unwrap_or_default();
    let Some(dest) = app
        .dialog()
        .file()
        .add_filter("M3U8 Playlist", &["m3u8", "m3u"])
        .set_file_name(name)
        .blocking_save_file()
        .and_then(file_path_to_pathbuf)
    else {
        return Ok(false);
    };

    if grants.is_own_file(&dest) {
        return Err("This file belongs to mPlay3r: choose another name.".to_string());
    }
    fs::write(dest, content).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
fn load_persisted_state(storage: State<'_, AppStorageState>) -> Option<String> {
    // States saved by earlier versions on Windows contain `\\?\` paths, and the frontend looks tracks
    // up by the exact path that `resolve_audio_paths` returns.
    portable::read_state_file(&storage.data_dir).map(|json| strip_verbatim_prefixes_in_json(&json))
}

#[tauri::command]
fn save_persisted_state(storage: State<'_, AppStorageState>, grants: State<'_, AudioGrants>, json: String) -> bool {
    // Saved tracks carry their address. It is never reused, but the token in it must not reach the disk.
    #[cfg(target_os = "linux")]
    let json = match LOCAL_MEDIA.get() {
        Some(server) => server.redact(&json),
        None => json,
    };
    portable::write_state_file(&storage.data_dir, &grants.state_to_save(json)).is_ok()
}

#[tauri::command]
fn start_lan_share_server(
    window: tauri::Window,
    mut config: lan_server::LanShareServerOptions,
    manager: State<'_, lan_server::LanServerManager>,
    confirmations: State<'_, Confirmations>,
) -> Result<lan_server::LanShareServerStatus, String> {
    let ask = |question| confirm::ask_in_window(&window, question);
    // From here on, the folders are the ones shown to the user, not the paths given by the page.
    config.config.shared_folders = confirmations.allow_shared_folders(&config.config.shared_folders, &ask)?;
    manager.start(config)
}

#[tauri::command]
fn stop_lan_share_server(manager: State<'_, lan_server::LanServerManager>) -> bool {
    manager.stop()
}

#[tauri::command]
fn get_lan_share_status(
    manager: State<'_, lan_server::LanServerManager>,
) -> lan_server::LanShareServerStatus {
    manager.status()
}

/// The real path of a file opened since the start. Only these can be changed.
fn opened_file(raw_path: &Path, allowlist: &AllowedPaths) -> Result<PathBuf, String> {
    let denied = || "Access denied: file is not in the authorized audio allowlist.".to_string();
    // The page writes a path as it received it.
    let is_opened = |name: &str| allowlist.0.lock().is_ok_and(|set| set.iter().any(|path| path_for_js(path) == name));
    let name = raw_path.to_string_lossy();
    if is_remote(&name) && !is_opened(&name) {
        return Err(denied());
    }
    let canonical = fs::canonicalize(raw_path)
        .map_err(|_| "Audio file not found or inaccessible.".to_string())?;
    is_path_authorized(&canonical, allowlist).then_some(canonical).ok_or_else(denied)
}

fn write_audio_tags_authorized(
    raw_path: &Path,
    patch: &tags::AudioTagPatch,
    allowlist: &AllowedPaths,
) -> Result<tags::WriteAudioTagsResult, String> {
    let canonical = opened_file(raw_path, allowlist)?;
    let mut result = tags::write_mp3_id3v2_tags(&canonical, patch)?;
    result.path = path_for_js(&canonical);
    Ok(result)
}

/// Asks the user before the first change of a file. The checks come first: nothing is asked for a refused file.
fn write_audio_tags_confirmed(
    raw_path: &Path,
    patch: &tags::AudioTagPatch,
    allowlist: &AllowedPaths,
    confirmations: &Confirmations,
    ask: &dyn Fn(confirm::Question) -> confirm::Answer,
) -> Result<tags::WriteAudioTagsResult, String> {
    let canonical = opened_file(raw_path, allowlist)?;
    if !tags::is_mp3_path(&canonical) {
        return Err("ID3v2 tag writing currently supports MP3 files only.".to_string());
    }
    confirmations.allow_tags(&canonical, patch, ask)?;
    // The file shown to the user, even if its path leads elsewhere now.
    if !fs::canonicalize(&canonical).is_ok_and(|real| real == canonical) {
        return Err("The file has changed: try again.".to_string());
    }
    write_audio_tags_authorized(&canonical, patch, allowlist)
}

#[tauri::command]
fn write_audio_tags(
    window: tauri::Window,
    path: String,
    tags: crate::tags::AudioTagPatch,
    allowlist: State<'_, AllowedPaths>,
    confirmations: State<'_, Confirmations>,
) -> Result<crate::tags::WriteAudioTagsResult, String> {
    let ask = |question| confirm::ask_in_window(&window, question);
    write_audio_tags_confirmed(Path::new(&path), &tags, &allowlist, &confirmations, &ask)
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).body(Vec::new()).unwrap()
}

/// Reads the requested slice of an authorized audio file.
///
/// Tauri needs the whole body in memory, so no answer exceeds `MAX_EXPLICIT_RANGE_BYTES`. Without a `Range`
/// header, a larger file gets a `206` with its first bytes: `Content-Range` tells the client how to continue.
fn stream_audio_file(path: &Path, range: Option<&str>) -> Response<Vec<u8>> {
    let Ok(meta) = fs::metadata(path) else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    let total_len = meta.len();
    let bounds = match range {
        Some(value) => match streaming::parse_byte_range(value, total_len) {
            Some(bounds) => Some(bounds),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .body(Vec::new())
                    .unwrap();
            }
        },
        None if total_len > streaming::MAX_EXPLICIT_RANGE_BYTES => {
            Some((0, streaming::MAX_EXPLICIT_RANGE_BYTES - 1))
        }
        None => None,
    };

    let body = match bounds {
        Some((start, end)) => streaming::read_file_chunk(path, start, end),
        None if total_len == 0 => Ok(Vec::new()),
        None => streaming::read_file_chunk(path, 0, total_len - 1),
    };
    let Ok(body) = body else {
        return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
    };

    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, streaming::mime_for_audio(path))
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-range");
    if let Some((start, end)) = bounds {
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"));
    }
    response.body(body).unwrap()
}

fn handle_stream_request(
    app: &tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let raw_encoded = request.uri().path().trim_start_matches('/');
    let decoded = match percent_decode_str(raw_encoded).decode_utf8() {
        Ok(path) => PathBuf::from(path.as_ref()),
        Err(_) => return empty_response(StatusCode::BAD_REQUEST),
    };

    // Only stream canonical paths previously authorized via user dialogs or restored playlists.
    if !is_path_authorized(&decoded, &app.state::<AllowedPaths>()) {
        return empty_response(StatusCode::FORBIDDEN);
    }

    let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    stream_audio_file(&decoded, range)
}

/// `list` in the syntax of `no_proxy`, with the address of the local media server added.
#[cfg(target_os = "linux")]
fn with_loopback_excluded(list: &str) -> String {
    let list = list.trim();
    if list.is_empty() {
        "127.0.0.1".to_string()
    } else if list == "*" || list.split(',').any(|entry| entry.trim() == "127.0.0.1") {
        list.to_string()
    } else {
        format!("{list},127.0.0.1")
    }
}

/// With `http_proxy` set, WebKitGTK sends even loopback requests to the proxy: local files would not play, and
/// the proxy would receive the access token. Must run before any thread starts, as it changes the environment.
#[cfg(target_os = "linux")]
fn exclude_loopback_from_proxy() {
    let current = ["no_proxy", "NO_PROXY"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|list| !list.trim().is_empty()));
    std::env::set_var("no_proxy", with_loopback_excluded(&current.unwrap_or_default()));
}

/// Origin of the application page: the development server under `tauri dev`, never in a published build.
#[cfg(target_os = "linux")]
fn page_origin(app: &AppHandle) -> String {
    match &app.config().build.dev_url {
        Some(url) if tauri::is_dev() => url.origin().ascii_serialization(),
        _ => "tauri://localhost".to_string(),
    }
}

/// Without this server the application still opens, but local files do not play.
#[cfg(target_os = "linux")]
fn start_local_media_server(app: &AppHandle) {
    let handle = app.clone();
    let is_allowed = move |path: &Path| is_path_authorized(path, &handle.state::<AllowedPaths>());
    match local_media::LocalMediaServer::start(page_origin(app), is_allowed) {
        Ok(server) => {
            let _ = LOCAL_MEDIA.set(server);
        }
        Err(error) => eprintln!("mPlay3r: local files cannot be played: {error}"),
    }
}

/// Runs a command of the player, in the order JavaScript issued the calls: the queues preserve it.
///
/// The plugin does it for a host. mPlay3r itself also calls the commands without the prefix of the plugin.
pub fn run_command(invoke: Invoke) -> bool {
    let commands: fn(Invoke) -> bool = tauri::generate_handler![
        get_app_info,
        pick_audio_files,
        pick_audio_folder,
        resolve_audio_paths,
        pick_playlist_file,
        save_playlist_file,
        load_persisted_state,
        save_persisted_state,
        start_lan_share_server,
        stop_lan_share_server,
        get_lan_share_status,
        write_audio_tags
    ];
    let app = invoke.message.webview_ref().app_handle().clone();
    match app.state::<CommandQueues>().for_command(invoke.message.command()) {
        Some(queue) => {
            queue.push(move || {
                commands(invoke);
            });
            true
        }
        None => commands(invoke),
    }
}

/// The player in another application, which also needs `tauri_plugin_dialog`. See `docs/EMBED-DESKTOP.md`.
///
/// To be called before the application starts any thread, and given to `tauri::Builder::plugin`.
pub fn init() -> TauriPlugin<Wry> {
    plugin(data_dir_in_host)
}

/// The player as an application of its own: its data are in the configuration folder, or next to a portable executable.
pub fn init_standalone() -> TauriPlugin<Wry> {
    plugin(standalone_data_dir)
}

/// A folder of its own: the configuration folder of a host has its own files, and may have a `state.json` too.
fn data_dir_in_host(config_dir: Option<PathBuf>) -> (bool, PathBuf) {
    portable::resolve_data_dir(None, config_dir.map(|dir| dir.join("mplay3r")).as_deref())
}

fn standalone_data_dir(config_dir: Option<PathBuf>) -> (bool, PathBuf) {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    portable::resolve_data_dir(exe_dir.as_deref(), config_dir.as_deref())
}

/// `data_dir` receives the configuration folder of the application.
fn plugin(data_dir: fn(Option<PathBuf>) -> (bool, PathBuf)) -> TauriPlugin<Wry> {
    #[cfg(target_os = "linux")]
    exclude_loopback_from_proxy();

    tauri::plugin::Builder::new("mplay3r")
        .register_asynchronous_uri_scheme_protocol("mplay3r", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(handle_stream_request(&app, request));
            });
        })
        // Runs before the windows open: nothing of the page can write in the folder before it has been read.
        .setup(move |app, _| {
            let (is_portable, data_dir) = data_dir(app.path().app_config_dir().ok());
            app.manage(CommandQueues::new());
            app.manage(AllowedPaths(Mutex::new(HashSet::new())));
            app.manage(lan_server::LanServerManager::default());
            app.manage(Confirmations::default());
            app.manage(AudioGrants::open(&data_dir));
            app.manage(AppStorageState { is_portable, data_dir });
            #[cfg(target_os = "linux")]
            start_local_media_server(app);
            Ok(())
        })
        .invoke_handler(run_command)
        .on_event(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<CommandQueues>().flush_writes(&app.state::<Confirmations>());
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mplay3r_lib_{prefix}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_files_of_a_host_are_neither_read_nor_replaced() {
        let config = temp_dir("host");
        fs::write(config.join("state.json"), "of the host").unwrap();

        let (is_portable, dir) = data_dir_in_host(Some(config.clone()));
        assert!(!is_portable);
        assert_eq!(portable::read_state_file(&dir), None);
        AudioGrants::open(&dir).add(["/music/a.mp3".to_string()]);
        portable::write_state_file(&dir, "of the player").unwrap();

        assert_eq!(fs::read_to_string(config.join("state.json")).unwrap(), "of the host");
        assert_eq!(portable::read_state_file(&dir).as_deref(), Some("of the player"));
        let mut names: Vec<_> = fs::read_dir(&config).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, ["mplay3r", "state.json"]);
        let _ = fs::remove_dir_all(&config);
    }

    #[test]
    fn authorizes_canonical_audio_paths_and_rejects_non_audio_or_traversal() {
        let dir = temp_dir("allowlist");
        let audio = dir.join("demo.flac");
        let secret = dir.join("notes.txt");
        fs::write(&audio, b"fLaC").unwrap();
        fs::write(&secret, b"private").unwrap();

        let allowlist = AllowedPaths(Mutex::new(HashSet::new()));

        // Non-audio files and directories must never enter the allowlist.
        assert!(authorize_audio_path(&secret, &allowlist).is_none());
        assert!(authorize_audio_path(&dir, &allowlist).is_none());

        // Valid audio file is canonicalized, registered, and encoded into a stream URL.
        let authorized = authorize_audio_path(&audio, &allowlist).expect("expected authorized audio");
        let canonical = fs::canonicalize(&audio).unwrap();
        assert_eq!(authorized.name, "demo.flac");
        assert_eq!(authorized.path, path_for_js(&canonical));
        assert!(authorized.url.contains("mplay3r"));
        assert!(is_path_authorized(&canonical, &allowlist));

        // Unauthorized paths and uncanonicalized path-traversal segments must be rejected.
        let traversal = dir.join("..").join(dir.file_name().unwrap()).join("demo.flac");
        assert!(!is_path_authorized(&traversal, &allowlist));
        assert!(!is_path_authorized(Path::new("/etc/passwd"), &allowlist));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stream_urls_use_the_custom_protocol_without_a_local_media_server() {
        let prefix = if cfg!(windows) { "http://mplay3r.localhost/" } else { "mplay3r://localhost/" };
        assert_eq!(build_stream_url(Path::new("/music/a b.mp3")), format!("{prefix}%2Fmusic%2Fa%20b%2Emp3"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_local_media_server_is_excluded_from_any_proxy() {
        assert_eq!(with_loopback_excluded(""), "127.0.0.1");
        assert_eq!(with_loopback_excluded("example.org"), "example.org,127.0.0.1");
        assert_eq!(with_loopback_excluded("localhost, 127.0.0.1"), "localhost, 127.0.0.1");
        assert_eq!(with_loopback_excluded("*"), "*");
    }

    #[test]
    fn write_audio_tags_enforces_allowlist_strictly() {
        let dir = temp_dir("tag_allowlist");
        let mp3 = dir.join("song.mp3");
        fs::write(&mp3, b"\xff\xfb\x90\x00AUDIO").unwrap();
        let allowlist = AllowedPaths(Mutex::new(HashSet::new()));

        let patch = tags::AudioTagPatch {
            title: Some("Digital Love".to_string()),
            artist: Some("Daft Punk".to_string()),
            album: Some("Discovery".to_string()),
        };

        // Must fail before the file is explicitly authorized via picker/resolve.
        let denied = write_audio_tags_authorized(&mp3, &patch, &allowlist);
        assert!(denied.is_err());

        // Authorize the file and retry: must succeed atomically.
        authorize_audio_path(&mp3, &allowlist).expect("should authorize mp3");
        let ok = write_audio_tags_authorized(&mp3, &patch, &allowlist)
            .expect("authorized mp3 should accept ID3v2.3 write");
        assert_eq!(ok.updated_frames, vec!["TIT2", "TPE1", "TALB"]);

        let decoded = tags::decode_id3v2_tags(&fs::read(&mp3).unwrap());
        assert_eq!(decoded.title.as_deref(), Some("Digital Love"));
        assert_eq!(decoded.artist.as_deref(), Some("Daft Punk"));
        assert_eq!(decoded.album.as_deref(), Some("Discovery"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tags_are_written_only_in_the_file_shown_to_the_user() {
        let dir = temp_dir("tag_confirmation");
        let (mp3, wav) = (dir.join("song.mp3"), dir.join("song.wav"));
        let original = b"\xff\xfb\x90\x00AUDIO";
        fs::write(&mp3, original).unwrap();
        fs::write(&wav, b"RIFF").unwrap();
        let allowlist = AllowedPaths(Mutex::new(HashSet::new()));
        let patch = tags::AudioTagPatch { title: Some("New".to_string()), artist: None, album: None };
        let questions = Mutex::new(0);
        let write = |file: &Path, answer: confirm::Answer| {
            write_audio_tags_confirmed(file, &patch, &allowlist, &Confirmations::default(), &|_| {
                *questions.lock().unwrap() += 1;
                answer
            })
        };

        // Nothing to ask about a file which cannot be changed.
        assert!(write(&mp3, confirm::Answer::Accept).unwrap_err().contains("Access denied"));
        authorize_audio_path(&wav, &allowlist).unwrap();
        assert!(write(&wav, confirm::Answer::Accept).unwrap_err().contains("MP3 files only"));
        assert_eq!(*questions.lock().unwrap(), 0);

        authorize_audio_path(&mp3, &allowlist).unwrap();
        assert!(write(&mp3, confirm::Answer::Refuse).is_err());
        assert_eq!(fs::read(&mp3).unwrap(), original);
        assert_eq!(write(&mp3, confirm::Answer::Accept).unwrap().updated_frames, ["TIT2"]);
        assert_eq!(*questions.lock().unwrap(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unanswered_question_delays_neither_the_other_commands_nor_the_exit() {
        let queues = CommandQueues::new();
        let confirmations = Arc::new(Confirmations::default());
        let (opened, wait_open) = mpsc::channel();
        let (close, wait_close) = mpsc::channel::<()>();
        let asking = Arc::clone(&confirmations);
        queues.for_command("write_audio_tags").unwrap().push(move || {
            let patch = tags::AudioTagPatch { title: Some("New".to_string()), artist: None, album: None };
            let _ = asking.allow_tags(Path::new("/a.mp3"), &patch, &|_| {
                opened.send(()).unwrap();
                let _ = wait_close.recv();
                confirm::Answer::Refuse
            });
        });
        wait_open.recv_timeout(Duration::from_secs(5)).unwrap();

        for command in ["resolve_audio_paths", "save_persisted_state"] {
            let (done, wait) = mpsc::channel();
            queues.for_command(command).unwrap().push(move || done.send(()).unwrap());
            wait.recv_timeout(Duration::from_secs(5)).expect(command);
        }
        let start = Instant::now();
        queues.flush_writes(&confirmations);
        assert!(start.elapsed() < Duration::from_secs(4), "{:?}", start.elapsed());
        drop(close);
    }

    fn read_playlist_bytes(name: &str, bytes: &[u8]) -> Result<String, String> {
        let dir = temp_dir(name);
        let file = dir.join("list.m3u");
        fs::write(&file, bytes).unwrap();
        let payload = read_playlist_file(&file);
        let _ = fs::remove_dir_all(&dir);
        payload.map(|p| p.content)
    }

    #[cfg(windows)]
    mod network {
        use super::*;
        use std::process::Command;

        /// Runs every command which receives a path from the page, on a file of this computer seen as another one. The user
        /// refuses everything.
        fn ask_for_everything() {
            let dir = temp_dir("network");
            let (allowlist, grants) = (AllowedPaths(Mutex::new(HashSet::new())), AudioGrants::open(&dir));
            let confirmations = Confirmations::default();
            let refuse = |_| confirm::Answer::Refuse;
            let patch = tags::AudioTagPatch { title: Some("New".to_string()), artist: None, album: None };
            for start in [r"\\", "//", r"\\?\UNC\", r"\\.\UNC\", r"\??\UNC\", r"\\?\GLOBALROOT\Device\Mup\"] {
                let folder = format!(r"{start}localhost\C$\Windows");
                let file = format!(r"{folder}\a.mp3");
                assert!(open_granted_files(vec![file.clone()], &allowlist, &grants).is_empty(), "{file}");

                // "Not found" would mean that the file has been looked for.
                let denied = write_audio_tags_authorized(Path::new(&file), &patch, &allowlist).err().unwrap();
                assert!(denied.contains("Access denied"), "{file}: {denied}");
                let denied = write_audio_tags_confirmed(Path::new(&file), &patch, &allowlist, &confirmations, &refuse);
                assert!(denied.err().unwrap().contains("Access denied"), "{file}");
                let refused = Confirmations::default().allow_shared_folders(&[folder], &refuse).unwrap_err();
                assert!(refused.contains("did not allow"), "{file}: {refused}");

                let list = dir.join("list.m3u");
                fs::write(&list, format!("{file}\n")).unwrap();
                open_playlist(&list, &grants, &Confirmations::default(), &refuse).unwrap();
                assert!(open_granted_files(vec![file.clone()], &allowlist, &grants).is_empty(), "{file}");
            }
            let _ = fs::remove_dir_all(&dir);
        }

        /// Whether this computer is connected to its own shared files.
        fn is_connected() -> bool {
            let connections = Command::new("netstat").arg("-an").output().unwrap();
            let connections = String::from_utf8_lossy(&connections.stdout);
            ["[::1]:445 ", "127.0.0.1:445 "].iter().any(|address| connections.contains(address))
        }

        #[test]
        fn a_path_of_the_page_contacts_no_other_computer() {
            assert!(!is_connected(), "Already connected, maybe by the last run: the test would prove nothing.");
            ask_for_everything();
            assert!(!is_connected());
            // Only looking for the file is enough.
            let _ = fs::canonicalize(r"\\localhost\C$\Windows\a.mp3");
            assert!(is_connected(), "This computer shares no file: the test proves nothing.");
        }

        #[test]
        fn a_file_opened_from_the_network_keeps_its_name() {
            let real = PathBuf::from(r"\\?\UNC\nas.invalid\music\a.mp3");
            let allowlist = AllowedPaths(Mutex::new(HashSet::from([real])));
            // Looked for, unlike the others.
            let missing = opened_file(Path::new(r"\\nas.invalid\music\a.mp3"), &allowlist).unwrap_err();
            assert!(missing.contains("not found"), "{missing}");
        }

        #[test]
        fn a_network_folder_is_shown_before_it_is_looked_for() {
            let confirmations = Confirmations::default();
            let asked = std::cell::Cell::new(0);
            let accept = |question: confirm::Question| {
                asked.set(asked.get() + 1);
                assert!(question.text.contains(r"\\nas.invalid\music"), "{}", question.text);
                confirm::Answer::Accept
            };
            for folder in [r"\\nas.invalid\music", r"\\nas.invalid\music\rock"] {
                let missing = confirmations.allow_shared_folders(&[folder.to_string()], &accept).unwrap_err();
                assert!(missing.contains("does not exist"), "{missing}");
            }
            assert_eq!(asked.get(), 1);
        }
    }

    #[test]
    fn reads_utf8_playlists_with_and_without_bom() {
        let text = "#EXTM3U\nBeyonc\u{e9} \u{2013} D\u{e9}j\u{e0} Vu.mp3\n";
        assert_eq!(read_playlist_bytes("utf8", text.as_bytes()).as_deref(), Ok(text));

        let with_bom = [b"\xEF\xBB\xBF", text.as_bytes()].concat();
        assert_eq!(read_playlist_bytes("utf8_bom", &with_bom).as_deref(), Ok(text));
    }

    #[test]
    fn reads_windows_1252_playlists_with_accents() {
        // "é", "à", "œ", "€" and the curly apostrophe; 0x81 is unassigned and must not fail.
        let bytes = b"D\xE9j\xE0 Vu.mp3\nC\x9Cur \x80 l\x92\xE9t\xE9.mp3\n\x81\n";
        assert_eq!(
            read_playlist_bytes("cp1252", bytes).as_deref(),
            Ok("D\u{e9}j\u{e0} Vu.mp3\nC\u{153}ur \u{20ac} l\u{2019}\u{e9}t\u{e9}.mp3\n\u{81}\n")
        );
    }

    #[test]
    fn reads_utf16_playlists() {
        let text = "D\u{e9}j\u{e0} Vu.mp3\n";
        let le: Vec<u8> = "\u{feff}".encode_utf16().chain(text.encode_utf16()).flat_map(u16::to_le_bytes).collect();
        let be: Vec<u8> = "\u{feff}".encode_utf16().chain(text.encode_utf16()).flat_map(u16::to_be_bytes).collect();
        assert_eq!(read_playlist_bytes("utf16le", &le).as_deref(), Ok(text));
        assert_eq!(read_playlist_bytes("utf16be", &be).as_deref(), Ok(text));
    }

    #[test]
    fn playlist_payload_exposes_the_absolute_folder_of_the_file() {
        let dir = temp_dir("playlist_dir");
        let file = dir.join("list.m3u8");
        fs::write(&file, "song.mp3\n").unwrap();

        let payload = read_playlist_file(&file).unwrap();
        assert_eq!(payload.name, "list.m3u8");
        assert_eq!(payload.dir, dir.to_string_lossy());
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["dir"], dir.to_string_lossy().as_ref());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(path_for_js(Path::new(r"\\?\C:\Music\a.mp3")), r"C:\Music\a.mp3");
        assert_eq!(path_for_js(Path::new(r"\\?\UNC\nas\music\a.mp3")), r"\\nas\music\a.mp3");
        assert_eq!(path_for_js(Path::new(r"\\nas\music\a.mp3")), r"\\nas\music\a.mp3");
        assert_eq!(path_for_js(Path::new("/music/a.mp3")), "/music/a.mp3");

        // Data written by earlier versions: paths must match what `resolve_audio_paths` now returns.
        assert_eq!(
            strip_verbatim_prefixes("File1=\\\\?\\C:\\a.mp3\n\\\\?\\UNC\\nas\\b.mp3\n"),
            "File1=C:\\a.mp3\n\\\\nas\\b.mp3\n"
        );
        let saved = serde_json::json!({ "a": r"\\?\C:\Music\a.mp3", "b": r"\\?\UNC\nas\b.mp3", "c": r"\\nas\?" });
        let migrated: serde_json::Value =
            serde_json::from_str(&strip_verbatim_prefixes_in_json(&saved.to_string())).unwrap();
        assert_eq!(migrated["a"], r"C:\Music\a.mp3");
        assert_eq!(migrated["b"], r"\\nas\b.mp3");
        assert_eq!(migrated["c"], r"\\nas\?");
    }

    #[test]
    fn stream_response_size_is_bounded_with_and_without_range() {
        let dir = temp_dir("stream");
        let small = dir.join("small.mp3");
        let large = dir.join("large.wav");
        let max = streaming::MAX_EXPLICIT_RANGE_BYTES;
        fs::write(&small, b"0123456789").unwrap();
        fs::File::create(&large).unwrap().set_len(max * 3).unwrap();
        let header = |r: &Response<Vec<u8>>, name| r.headers().get(name).map(|v| v.to_str().unwrap().to_string());

        let whole = stream_audio_file(&small, None);
        assert_eq!(whole.status(), StatusCode::OK);
        assert_eq!(whole.body(), b"0123456789");
        assert_eq!(header(&whole, header::CONTENT_RANGE), None);

        let first = stream_audio_file(&large, None);
        assert_eq!(first.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(first.body().len() as u64, max);
        assert_eq!(header(&first, header::CONTENT_LENGTH), Some(max.to_string()));
        assert_eq!(
            header(&first, header::CONTENT_RANGE),
            Some(format!("bytes 0-{}/{}", max - 1, max * 3))
        );

        let slice = stream_audio_file(&small, Some("bytes=2-4"));
        assert_eq!(slice.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(slice.body(), b"234");
        assert_eq!(header(&slice, header::CONTENT_RANGE).as_deref(), Some("bytes 2-4/10"));

        let beyond = stream_audio_file(&small, Some("bytes=10-"));
        assert_eq!(beyond.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(stream_audio_file(&dir.join("gone.mp3"), None).status(), StatusCode::NOT_FOUND);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn serial_queue_keeps_submission_order_and_survives_a_panic() {
        let queue = SerialQueue::new();
        let written = Arc::new(Mutex::new(Vec::new()));
        for i in 0..5u64 {
            let written = Arc::clone(&written);
            queue.push(move || {
                // The oldest job is the slowest: run concurrently, it would finish last.
                std::thread::sleep(Duration::from_millis(20 - i * 4));
                written.lock().unwrap().push(i);
                assert_ne!(i, 2, "expected panic: the queue must go on");
            });
        }
        queue.flush(Duration::from_secs(10));
        assert_eq!(*written.lock().unwrap(), vec![0, 1, 2, 3, 4]);
    }
}
