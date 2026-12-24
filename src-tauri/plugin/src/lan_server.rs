use crate::streaming::{
    is_supported_audio, mime_for_audio, parse_full_byte_range, scan_folder_recursive,
};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_REQUEST_BYTES: usize = 16 * 1024;

/// Audio files are read and sent in blocks of this size, whatever the file or range length.
const STREAM_BLOCK_BYTES: usize = 64 * 1024;

/// Extra short-lived connections that may be told `503` politely once the server is full.
const MAX_REJECTIONS_IN_FLIGHT: usize = 8;

/// Time a client gets to send its request when the server is full and will answer `503` anyway.
const REJECTION_TIMEOUT: Duration = Duration::from_secs(1);

/// With digits only, four characters would leave just 10,000 PINs to try.
const MIN_PIN_LENGTH: usize = 6;

const DEFAULT_BROADCAST_JSON: &str =
    r#"{"roomName":"mPlay3r Listening Party","hostName":"Desktop Host","status":"stopped","positionSec":0,"playbackRate":1,"updatedAtMs":0}"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanShareServerConfig {
    pub server_name: String,
    pub port: u16,
    #[serde(default = "default_bind_address")]
    pub bind_address: String,
    pub shared_folders: Vec<String>,
    pub pin: String,
    pub bearer_token: String,
}

fn default_bind_address() -> String {
    "0.0.0.0".to_string()
}

/// Everything `start` accepts: the base configuration plus optional hardening settings, all of
/// them flattened in the same JSON object (`allowedOrigins` sits next to `serverName`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanShareServerOptions {
    #[serde(flatten)]
    pub config: LanShareServerConfig,
    /// Web origins allowed to read responses, e.g. `http://192.168.1.10:3333`.
    /// Empty (the default) allows every origin; see [`cors_headers`] for the risk.
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

impl From<LanShareServerConfig> for LanShareServerOptions {
    fn from(config: LanShareServerConfig) -> Self {
        Self {
            config,
            allowed_origins: Vec::new(),
        }
    }
}

/// Resource limits of a running server. Internal: only tests use other values than the default.
#[derive(Debug, Clone, Copy)]
struct ServerLimits {
    /// Connections served at once, SSE included. Each one costs a thread and up to two file
    /// descriptors, and desktop systems may allow only 256 descriptors per process.
    max_connections: usize,
    /// Listening Party streams open at once. Kept below `max_connections` because they never end
    /// by themselves and would otherwise leave no room for browsing and audio.
    max_sse_clients: usize,
    /// Time allowed to receive one complete request, headers and body.
    request_timeout: Duration,
    sse_keepalive: Duration,
    pin: PinPolicy,
}

impl Default for ServerLimits {
    fn default() -> Self {
        Self {
            max_connections: 64,
            max_sse_clients: 32,
            request_timeout: Duration::from_secs(10),
            sse_keepalive: Duration::from_secs(10),
            pin: PinPolicy::default(),
        }
    }
}

/// Delay imposed after wrong PINs: none below `failures_before_delay`, then `base_delay` doubled
/// on each further failure up to `max_delay`.
#[derive(Debug, Clone, Copy)]
struct Backoff {
    failures_before_delay: u32,
    base_delay: Duration,
    max_delay: Duration,
}

impl Backoff {
    fn delay_after(&self, failures: u32) -> Duration {
        let Some(doublings) = failures.checked_sub(self.failures_before_delay) else {
            return Duration::ZERO;
        };
        self.base_delay
            .saturating_mul(1u32 << doublings.min(31))
            .min(self.max_delay)
    }
}

#[derive(Debug, Clone, Copy)]
struct PinPolicy {
    per_address: Backoff,
    global: Backoff,
    /// An address without a new failure for this long starts afresh. Must exceed
    /// `per_address.max_delay`, or waiting would be cheaper than respecting the delay.
    forget_address_after: Duration,
    /// The global failure count drops by one each time this elapses.
    global_decay: Duration,
    max_tracked_addresses: usize,
}

impl Default for PinPolicy {
    /// One address gets 5 quick mistakes, then about 12 guesses per hour. Its failures decay
    /// faster globally than it can add them, so a single device never reaches the global limit.
    /// Many addresses together get 30 quick guesses, then about one per minute.
    fn default() -> Self {
        Self {
            per_address: Backoff {
                failures_before_delay: 5,
                base_delay: Duration::from_secs(5),
                max_delay: Duration::from_secs(300),
            },
            global: Backoff {
                failures_before_delay: 30,
                base_delay: Duration::from_secs(1),
                max_delay: Duration::from_secs(60),
            },
            forget_address_after: Duration::from_secs(3600),
            global_decay: Duration::from_secs(60),
            max_tracked_addresses: 256,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PinVerdict {
    Accepted,
    Rejected,
    Throttled { retry_after: Duration },
}

struct AddressFailures {
    count: u32,
    last_failure: Instant,
    blocked_until: Instant,
}

#[derive(Default)]
struct PinFailures {
    by_address: HashMap<IpAddr, AddressFailures>,
    global_count: u32,
    /// Moment up to which `global_count` has been decayed; `None` before the first failure.
    global_decayed_at: Option<Instant>,
    global_blocked_until: Option<Instant>,
}

/// Limits PIN guessing per client address and across all addresses.
struct PinGuard {
    policy: PinPolicy,
    failures: Mutex<PinFailures>,
}

impl PinGuard {
    fn new(policy: PinPolicy) -> Self {
        Self {
            policy,
            failures: Mutex::new(PinFailures::default()),
        }
    }

    /// Runs `pin_matches` only when `address` may try now. The lock is held throughout, so
    /// simultaneous requests cannot all slip in before the first failure is counted.
    ///
    /// A blocked address is refused even with the right PIN: answering differently would let it
    /// keep guessing. Refused attempts are not counted, so an impatient client is not punished.
    fn attempt(
        &self,
        address: IpAddr,
        now: Instant,
        pin_matches: impl FnOnce() -> bool,
    ) -> PinVerdict {
        // An IPv4 client reaching a dual-stack socket must not get a second identity.
        let address = address.to_canonical();
        let policy = &self.policy;
        let mut failures = self.failures.lock().unwrap();
        failures.forget_old(policy, now);

        let blocked_until = failures
            .by_address
            .get(&address)
            .map(|entry| entry.blocked_until)
            .max(failures.global_blocked_until);
        if let Some(until) = blocked_until.filter(|until| *until > now) {
            return PinVerdict::Throttled {
                retry_after: until.duration_since(now),
            };
        }

        if pin_matches() {
            // The global count stays: a legitimate login must not help an ongoing attack.
            failures.by_address.remove(&address);
            return PinVerdict::Accepted;
        }
        failures.record(policy, address, now);
        PinVerdict::Rejected
    }
}

impl PinFailures {
    fn forget_old(&mut self, policy: &PinPolicy, now: Instant) {
        self.by_address
            .retain(|_, entry| now.duration_since(entry.last_failure) < policy.forget_address_after);

        while let Some(since) = self.global_decayed_at {
            if self.global_count == 0 {
                self.global_decayed_at = None;
            } else if now.duration_since(since) >= policy.global_decay {
                self.global_count -= 1;
                self.global_decayed_at = Some(since + policy.global_decay);
            } else {
                break;
            }
        }
    }

    fn record(&mut self, policy: &PinPolicy, address: IpAddr, now: Instant) {
        // Safety net to bound memory: the global limit normally keeps the map far smaller.
        if !self.by_address.contains_key(&address)
            && self.by_address.len() >= policy.max_tracked_addresses
        {
            let oldest = self
                .by_address
                .iter()
                .min_by_key(|(_, entry)| entry.last_failure)
                .map(|(oldest, _)| *oldest);
            if let Some(oldest) = oldest {
                self.by_address.remove(&oldest);
            }
        }

        let entry = self.by_address.entry(address).or_insert(AddressFailures {
            count: 0,
            last_failure: now,
            blocked_until: now,
        });
        entry.count = entry.count.saturating_add(1);
        entry.last_failure = now;
        entry.blocked_until = now + policy.per_address.delay_after(entry.count);

        self.global_count = self.global_count.saturating_add(1);
        self.global_decayed_at.get_or_insert(now);
        self.global_blocked_until = Some(now + policy.global.delay_after(self.global_count));
    }
}

/// Counts how many of a bounded resource are in use; a [`Slot`] gives its place back when dropped.
struct Slots {
    used: Arc<AtomicUsize>,
    max: usize,
}

struct Slot(Arc<AtomicUsize>);

impl Slots {
    fn new(max: usize) -> Self {
        Self {
            used: Arc::new(AtomicUsize::new(0)),
            max,
        }
    }

    fn try_acquire(&self) -> Option<Slot> {
        let slot = Slot(Arc::clone(&self.used));
        // Dropping `slot` undoes the increment when the limit is exceeded.
        (self.used.fetch_add(1, Ordering::SeqCst) < self.max).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanShareServerStatus {
    pub running: bool,
    pub url: Option<String>,
    pub server_name: Option<String>,
    pub port: Option<u16>,
    pub folder_count: usize,
    pub track_count: usize,
}

#[derive(Debug, Clone)]
struct IndexedTrack {
    id: String,
    title: String,
    folder: String,
    format: String,
    size_bytes: u64,
    canonical_path: PathBuf,
}

#[derive(Debug, Clone)]
struct IndexedPlaylist {
    id: String,
    name: String,
    folder: String,
    track_ids: Vec<String>,
}

struct LibraryIndex {
    allowed_roots: Vec<PathBuf>,
    folders: Vec<String>,
    tracks: Vec<IndexedTrack>,
    tracks_by_id: HashMap<String, usize>,
    playlists: Vec<IndexedPlaylist>,
}

impl LibraryIndex {
    fn build(raw_folders: &[String]) -> Result<Self, String> {
        if raw_folders.is_empty() {
            return Err("At least one shared folder must be specified.".to_string());
        }

        let mut allowed_roots = Vec::new();
        for raw in raw_folders {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.contains('\0') {
                return Err("Invalid shared folder path.".to_string());
            }
            let p = Path::new(trimmed);
            if p.components().any(|c| matches!(c, Component::ParentDir)) {
                return Err("Relative parent traversal (..) is forbidden in shared folders.".to_string());
            }
            let canonical = fs::canonicalize(p)
                .map_err(|_| format!("Shared folder does not exist: {trimmed}"))?;
            if !canonical.is_dir() {
                return Err(format!("Shared path is not a directory: {trimmed}"));
            }
            if !allowed_roots.contains(&canonical) {
                allowed_roots.push(canonical);
            }
        }

        let mut tracks = Vec::new();
        let mut tracks_by_id = HashMap::new();
        let mut folder_groups: BTreeMap<String, Vec<String>> = BTreeMap::new();

        for (root_idx, root) in allowed_roots.iter().enumerate() {
            let root_label = root
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("folder-{}", root_idx + 1));

            let mut discovered = Vec::new();
            scan_folder_recursive(root, &mut discovered);
            for file in discovered {
                let Ok(canonical) = fs::canonicalize(&file) else {
                    continue;
                };
                if !canonical.starts_with(root) || !canonical.is_file() || !is_supported_audio(&canonical) {
                    continue;
                }
                let Ok(meta) = fs::metadata(&canonical) else {
                    continue;
                };
                let rel_parent = canonical
                    .parent()
                    .and_then(|p| p.strip_prefix(root).ok())
                    .map(|rel| {
                        let s = rel.to_string_lossy().replace('\\', "/");
                        if s.is_empty() {
                            root_label.clone()
                        } else {
                            format!("{root_label}/{s}")
                        }
                    })
                    .unwrap_or_else(|| root_label.clone());

                let title = canonical
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "Untitled".to_string());
                let format = canonical
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_uppercase())
                    .unwrap_or_else(|| "AUDIO".to_string());

                let id = format!("trk-{}", tracks.len() + 1);
                let idx = tracks.len();
                tracks.push(IndexedTrack {
                    id: id.clone(),
                    title,
                    folder: rel_parent.clone(),
                    format,
                    size_bytes: meta.len(),
                    canonical_path: canonical,
                });
                tracks_by_id.insert(id.clone(), idx);
                folder_groups.entry(rel_parent).or_default().push(id);
            }
        }

        let folders: Vec<String> = folder_groups.keys().cloned().collect();
        let playlists: Vec<IndexedPlaylist> = folder_groups
            .into_iter()
            .enumerate()
            .map(|(idx, (folder, track_ids))| {
                let name = folder.rsplit('/').next().unwrap_or(&folder).to_string();
                IndexedPlaylist {
                    id: format!("pl-{}", idx + 1),
                    name,
                    folder,
                    track_ids,
                }
            })
            .collect();

        Ok(Self {
            allowed_roots,
            folders,
            tracks,
            tracks_by_id,
            playlists,
        })
    }

    fn is_path_inside_allowlist(&self, candidate: &Path) -> bool {
        let Ok(canonical) = fs::canonicalize(candidate) else {
            return false;
        };
        canonical.is_file()
            && is_supported_audio(&canonical)
            && self.allowed_roots.iter().any(|root| canonical.starts_with(root))
    }
}

#[derive(Clone)]
struct BroadcastState {
    revision: u64,
    state_json: String,
    listeners: usize,
    closed: bool,
}

#[derive(Clone)]
struct BroadcastHub {
    inner: Arc<(Mutex<BroadcastState>, Condvar)>,
}

impl BroadcastHub {
    fn new() -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(BroadcastState {
                    revision: 1,
                    state_json: DEFAULT_BROADCAST_JSON.to_string(),
                    listeners: 0,
                    closed: false,
                }),
                Condvar::new(),
            )),
        }
    }

    fn current(&self) -> (u64, String, usize) {
        let guard = self.inner.0.lock().unwrap();
        (guard.revision, guard.state_json.clone(), guard.listeners)
    }

    fn update(&self, json: &str) -> (u64, String, usize) {
        let (lock, cvar) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.revision += 1;
        guard.state_json = json.to_string();
        let res = (guard.revision, guard.state_json.clone(), guard.listeners);
        cvar.notify_all();
        res
    }

    fn register_listener(&self) -> usize {
        let (lock, cvar) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.listeners += 1;
        let count = guard.listeners;
        cvar.notify_all();
        count
    }

    fn unregister_listener(&self) {
        let (lock, cvar) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.listeners = guard.listeners.saturating_sub(1);
        cvar.notify_all();
    }

    fn wait_next(&self, last_rev: u64, timeout: Duration) -> Option<(u64, String, usize, bool)> {
        let (lock, cvar) = &*self.inner;
        let guard = lock.lock().unwrap();
        if guard.closed {
            return Some((guard.revision, guard.state_json.clone(), guard.listeners, true));
        }
        if guard.revision != last_rev {
            return Some((guard.revision, guard.state_json.clone(), guard.listeners, false));
        }
        let (guard, _) = cvar.wait_timeout(guard, timeout).unwrap();
        if guard.closed {
            return Some((guard.revision, guard.state_json.clone(), guard.listeners, true));
        }
        if guard.revision != last_rev {
            Some((guard.revision, guard.state_json.clone(), guard.listeners, false))
        } else {
            None
        }
    }

    fn close(&self) {
        let (lock, cvar) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.closed = true;
        cvar.notify_all();
    }
}

struct SharedServerState {
    server_name: String,
    pin: String,
    bearer_token: String,
    allowed_origins: Vec<String>,
    index: LibraryIndex,
    broadcast: BroadcastHub,
    limits: ServerLimits,
    pin_guard: PinGuard,
    sse_slots: Slots,
    shutdown: Arc<AtomicBool>,
}

struct ActiveLanServer {
    local_addr: SocketAddr,
    url: String,
    server_name: String,
    folder_count: usize,
    track_count: usize,
    shutdown: Arc<AtomicBool>,
    broadcast: BroadcastHub,
    worker: Option<JoinHandle<()>>,
}

impl ActiveLanServer {
    fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.broadcast.close();
        let wake_addr = if self.local_addr.ip().is_unspecified() {
            SocketAddr::from(([127, 0, 0, 1], self.local_addr.port()))
        } else {
            self.local_addr
        };
        let _ = TcpStream::connect_timeout(&wake_addr, Duration::from_millis(200));
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }

    fn status(&self) -> LanShareServerStatus {
        LanShareServerStatus {
            running: true,
            url: Some(self.url.clone()),
            server_name: Some(self.server_name.clone()),
            port: Some(self.local_addr.port()),
            folder_count: self.folder_count,
            track_count: self.track_count,
        }
    }
}

impl Drop for ActiveLanServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Managed Tauri state holding at most one active embedded LAN HTTP/SSE server.
#[derive(Default)]
pub struct LanServerManager(Mutex<Option<ActiveLanServer>>);

impl LanServerManager {
    /// Accepts a plain [`LanShareServerConfig`] or the extended [`LanShareServerOptions`].
    pub fn start(
        &self,
        options: impl Into<LanShareServerOptions>,
    ) -> Result<LanShareServerStatus, String> {
        self.start_with_limits(options.into(), ServerLimits::default())
    }

    fn start_with_limits(
        &self,
        options: LanShareServerOptions,
        limits: ServerLimits,
    ) -> Result<LanShareServerStatus, String> {
        let LanShareServerOptions {
            config,
            allowed_origins,
        } = options;
        let allowed_origins = normalize_origins(&allowed_origins)?;
        if config.pin.trim().chars().count() < MIN_PIN_LENGTH {
            return Err(format!("LAN PIN must be at least {MIN_PIN_LENGTH} characters."));
        }
        if config.bearer_token.trim().len() < 16 {
            return Err("LAN Bearer token must be at least 16 characters.".to_string());
        }
        let server_name = if config.server_name.trim().is_empty() {
            "mPlay3r LAN Library".to_string()
        } else {
            config.server_name.trim().to_string()
        };

        let index = LibraryIndex::build(&config.shared_folders)?;
        let folder_count = index.allowed_roots.len();
        let track_count = index.tracks.len();

        // Stop any existing instance cleanly before binding the requested port.
        {
            let mut guard = self.0.lock().map_err(|_| "LAN server lock poisoned".to_string())?;
            if let Some(mut existing) = guard.take() {
                existing.shutdown();
            }
        }

        let bind_host = if config.bind_address.trim().is_empty() {
            "0.0.0.0"
        } else {
            config.bind_address.trim()
        };
        let listener = TcpListener::bind((bind_host, config.port))
            .map_err(|e| format!("Unable to bind LAN server on {bind_host}:{}: {e}", config.port))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Unable to inspect local socket address: {e}"))?;

        let advertised_host = if local_addr.ip().is_unspecified() {
            detect_lan_ipv4().unwrap_or_else(|| "127.0.0.1".to_string())
        } else {
            local_addr.ip().to_string()
        };
        let url = format!("http://{advertised_host}:{}", local_addr.port());

        let broadcast = BroadcastHub::new();
        let shutdown = Arc::new(AtomicBool::new(false));
        let state = Arc::new(SharedServerState {
            server_name: server_name.clone(),
            pin: config.pin.trim().to_string(),
            bearer_token: config.bearer_token.trim().to_string(),
            allowed_origins,
            index,
            broadcast: broadcast.clone(),
            limits,
            pin_guard: PinGuard::new(limits.pin),
            sse_slots: Slots::new(limits.max_sse_clients),
            shutdown: Arc::clone(&shutdown),
        });
        let loop_shutdown = Arc::clone(&shutdown);

        let worker = thread::spawn(move || {
            let connections = Slots::new(limits.max_connections);
            let rejections = Slots::new(MAX_REJECTIONS_IN_FLIGHT);
            for incoming in listener.incoming() {
                if loop_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = incoming else {
                    continue;
                };
                dispatch_connection(stream, &state, &connections, &rejections);
            }
        });

        let active = ActiveLanServer {
            local_addr,
            url,
            server_name,
            folder_count,
            track_count,
            shutdown,
            broadcast,
            worker: Some(worker),
        };
        let status = active.status();

        let mut guard = self.0.lock().map_err(|_| "LAN server lock poisoned".to_string())?;
        *guard = Some(active);
        Ok(status)
    }

    pub fn stop(&self) -> bool {
        let Ok(mut guard) = self.0.lock() else {
            return false;
        };
        if let Some(mut active) = guard.take() {
            active.shutdown();
            true
        } else {
            false
        }
    }

    pub fn status(&self) -> LanShareServerStatus {
        let Ok(guard) = self.0.lock() else {
            return LanShareServerStatus::default();
        };
        guard
            .as_ref()
            .map(ActiveLanServer::status)
            .unwrap_or_default()
    }
}

fn detect_lan_ipv4() -> Option<String> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("1.1.1.1:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_ipv4() && !ip.is_loopback() {
        Some(ip.to_string())
    } else {
        None
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn has_traversal_segments(raw: &str) -> bool {
    let decoded = percent_decode_str(raw).decode_utf8_lossy();
    let check = |s: &str| {
        s.contains('\0')
            || s.contains('\\')
            || s.split('/').any(|seg| seg == "..")
    };
    check(raw) || check(&decoded)
}

struct ParsedRequest {
    method: String,
    raw_target: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: String,
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Reads whatever has arrived, waiting no later than `deadline`.
fn read_before(stream: &mut TcpStream, buf: &mut [u8], deadline: Instant) -> std::io::Result<usize> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(std::io::ErrorKind::TimedOut.into());
    }
    stream.set_read_timeout(Some(remaining))?;
    stream.read(buf)
}

/// Reads one request. `timeout` covers all of it, so sending it byte by byte gains no time.
fn read_http_request(stream: &mut TcpStream, timeout: Duration) -> Option<ParsedRequest> {
    let deadline = Instant::now() + timeout;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut buf = Vec::with_capacity(2048);
    let mut temp = [0u8; 1024];
    let header_end;
    loop {
        let n = read_before(stream, &mut temp, deadline).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&temp[..n]);
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() >= MAX_REQUEST_BYTES {
            return None;
        }
    }

    let head = std::str::from_utf8(&buf[..header_end - 4]).ok()?;
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let raw_target = parts.next()?.to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
        .min(MAX_REQUEST_BYTES);

    while buf.len() < header_end + content_len {
        let n = read_before(stream, &mut temp, deadline).ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&temp[..n]);
        if buf.len() > header_end + MAX_REQUEST_BYTES {
            break;
        }
    }

    let body_end = (header_end + content_len).min(buf.len());
    let body = String::from_utf8_lossy(&buf[header_end..body_end]).to_string();

    let (path, query_str) = raw_target
        .split_once('?')
        .map(|(p, q)| (p.to_string(), Some(q)))
        .unwrap_or_else(|| (raw_target.clone(), None));

    let mut query = HashMap::new();
    if let Some(qs) = query_str {
        for pair in qs.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let k_dec = percent_decode_str(&k.replace('+', " "))
                .decode_utf8_lossy()
                .to_string();
            let v_dec = percent_decode_str(&v.replace('+', " "))
                .decode_utf8_lossy()
                .to_string();
            if !k_dec.is_empty() {
                query.insert(k_dec, v_dec);
            }
        }
    }

    Some(ParsedRequest {
        method,
        raw_target,
        path,
        query,
        headers,
        body,
    })
}

fn is_authenticated(req: &ParsedRequest, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    if let Some(auth) = req.headers.get("authorization") {
        if let Some(token) = auth
            .strip_prefix("Bearer ")
            .or_else(|| auth.strip_prefix("bearer "))
        {
            return constant_time_eq(token.trim().as_bytes(), expected_token.as_bytes());
        }
    }
    if let Some(token) = req.query.get("token") {
        return constant_time_eq(token.trim().as_bytes(), expected_token.as_bytes());
    }
    false
}

/// Checks the configured origins and puts them in the form browsers send (`scheme://host[:port]`).
fn normalize_origins(raw: &[String]) -> Result<Vec<String>, String> {
    raw.iter()
        .map(|entry| {
            let origin = entry.trim().trim_end_matches('/').to_ascii_lowercase();
            let valid = origin.split_once("://").is_some_and(|(scheme, host)| {
                !scheme.is_empty()
                    && !host.is_empty()
                    && !host.contains(['/', '*', ','])
                    && origin.chars().all(|c| c.is_ascii_graphic())
            });
            if valid {
                Ok(origin)
            } else {
                Err(format!("Invalid allowed origin: {entry:?}"))
            }
        })
        .collect()
}

/// CORS headers for a request coming from `origin`.
///
/// Without a configured list, every origin is allowed, because the web clients of the external
/// addons are served from addresses this server cannot know. The risk: any web page opened on a
/// device of the network can call this server from that device and read the answers, including
/// the token returned by `/api/auth`. The PIN is then the only barrier, and [`PinGuard`] what
/// keeps a page from guessing it. With a list, browsers hide the responses from other origins.
/// CORS only binds browsers: it never replaces the PIN or the token.
fn cors_headers(allowed: &[String], origin: Option<&str>) -> String {
    if allowed.is_empty() {
        return "Access-Control-Allow-Origin: *\r\n".to_string();
    }
    match origin.and_then(|origin| allowed.iter().find(|a| a.eq_ignore_ascii_case(origin))) {
        Some(origin) => format!("Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"),
        None => "Vary: Origin\r\n".to_string(),
    }
}

/// A connection being answered, with the CORS headers that apply to its request.
struct Client {
    stream: TcpStream,
    cors: String,
}

impl Client {
    fn new(stream: TcpStream, state: &SharedServerState, req: Option<&ParsedRequest>) -> Self {
        let origin = req.and_then(|r| r.headers.get("origin")).map(String::as_str);
        Self {
            stream,
            cors: cors_headers(&state.allowed_origins, origin),
        }
    }
}

fn write_head(
    client: &mut Client,
    status: &str,
    content_type: &str,
    content_length: u64,
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {content_length}\r\n{}Access-Control-Allow-Headers: Authorization, Content-Type, Range\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n",
        client.cors
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    client.stream.write_all(head.as_bytes())
}

fn write_response(
    client: &mut Client,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    write_head(client, status, content_type, body.len() as u64, extra_headers)?;
    client.stream.write_all(body)?;
    client.stream.flush()
}

fn write_json(client: &mut Client, status: &str, value: &serde_json::Value) -> std::io::Result<()> {
    let payload = value.to_string();
    write_response(
        client,
        status,
        "application/json; charset=utf-8",
        payload.as_bytes(),
        &[],
    )
}

/// Answers with an error the client may retry after `retry_after`, rounded up to whole seconds.
fn write_retry_later(
    client: &mut Client,
    status: &str,
    message: &str,
    retry_after: Duration,
) -> std::io::Result<()> {
    let seconds = retry_after.as_millis().div_ceil(1000).max(1).to_string();
    let payload = serde_json::json!({ "error": message }).to_string();
    write_response(
        client,
        status,
        "application/json; charset=utf-8",
        payload.as_bytes(),
        &[
            ("Retry-After", &seconds),
            // Without this, a web client on another origin cannot read the header.
            ("Access-Control-Expose-Headers", "Retry-After"),
        ],
    )
}

fn write_busy(client: &mut Client) -> std::io::Result<()> {
    write_retry_later(
        client,
        "503 Service Unavailable",
        "Too many connections, try again later",
        Duration::from_secs(5),
    )
}

/// Answers `503` once the request is read: closing earlier could reset the connection before the
/// client sees the response.
fn reject_connection(mut stream: TcpStream, state: &SharedServerState) -> std::io::Result<()> {
    let timeout = state.limits.request_timeout.min(REJECTION_TIMEOUT);
    let req = read_http_request(&mut stream, timeout);
    write_busy(&mut Client::new(stream, state, req.as_ref()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Hands an accepted connection to its own thread, or refuses it when the server is full.
fn dispatch_connection(
    stream: TcpStream,
    state: &Arc<SharedServerState>,
    connections: &Slots,
    rejections: &Slots,
) {
    if let Some(slot) = connections.try_acquire() {
        spawn_handler(stream, state, slot, handle_connection);
    } else if let Some(slot) = rejections.try_acquire() {
        spawn_handler(stream, state, slot, reject_connection);
    } else {
        // Flooded: the answer fits in the empty send buffer, so this does not block.
        let _ = write_busy(&mut Client::new(stream, state, None));
    }
}

fn spawn_handler(
    stream: TcpStream,
    state: &Arc<SharedServerState>,
    slot: Slot,
    handler: fn(TcpStream, &SharedServerState) -> std::io::Result<()>,
) {
    let state = Arc::clone(state);
    // Unlike `thread::spawn`, this drops the connection instead of panicking when the system
    // refuses a new thread.
    let _ = thread::Builder::new().spawn(move || {
        let _slot = slot;
        let _ = handler(stream, &state);
    });
}

fn handle_connection(mut stream: TcpStream, state: &SharedServerState) -> std::io::Result<()> {
    let address = stream.peer_addr()?.ip();
    let Some(req) = read_http_request(&mut stream, state.limits.request_timeout) else {
        return Ok(());
    };
    let mut client = Client::new(stream, state, Some(&req));

    if req.method == "OPTIONS" {
        return write_response(&mut client, "204 No Content", "text/plain", &[], &[]);
    }

    if has_traversal_segments(&req.raw_target) || has_traversal_segments(&req.path) {
        return write_json(
            &mut client,
            "403 Forbidden",
            &serde_json::json!({ "error": "Path traversal is forbidden" }),
        );
    }

    if req.method == "GET" && (req.path == "/" || req.path == "/index.html") {
        let html = format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title></head><body style=\"font-family:system-ui,sans-serif;background:#0e1014;color:#f1f5f9;padding:1.5rem\"><h1>{}</h1><p>mPlay3r Desktop LAN Share is active ({} tracks across {} folders). Connect via the mPlay3r Library Share plugin using your PIN.</p></body></html>",
            html_escape(&state.server_name),
            html_escape(&state.server_name),
            state.index.tracks.len(),
            state.index.allowed_roots.len()
        );
        return write_response(
            &mut client,
            "200 OK",
            "text/html; charset=utf-8",
            html.as_bytes(),
            &[],
        );
    }

    if req.method == "GET" && req.path == "/api/info" {
        return write_json(
            &mut client,
            "200 OK",
            &serde_json::json!({
                "name": state.server_name,
                "version": env!("CARGO_PKG_VERSION"),
                "authRequired": true,
                "folderCount": state.index.folders.len(),
                "trackCount": state.index.tracks.len(),
            }),
        );
    }

    if req.method == "POST" && req.path == "/api/auth" {
        let submitted_pin = serde_json::from_str::<serde_json::Value>(&req.body)
            .ok()
            .and_then(|v| v.get("pin").and_then(|p| p.as_str()).map(ToString::to_string))
            .unwrap_or_default();
        // A request without a PIN is not a guess: it is refused without being counted.
        let verdict = if submitted_pin.is_empty() {
            PinVerdict::Rejected
        } else {
            state.pin_guard.attempt(address, Instant::now(), || {
                constant_time_eq(submitted_pin.as_bytes(), state.pin.as_bytes())
            })
        };
        return match verdict {
            PinVerdict::Accepted => write_json(
                &mut client,
                "200 OK",
                &serde_json::json!({
                    "token": state.bearer_token,
                    "name": state.server_name,
                }),
            ),
            PinVerdict::Rejected => write_json(
                &mut client,
                "401 Unauthorized",
                &serde_json::json!({ "error": "Invalid PIN" }),
            ),
            PinVerdict::Throttled { retry_after } => write_retry_later(
                &mut client,
                "429 Too Many Requests",
                "Too many PIN attempts, try again later",
                retry_after,
            ),
        };
    }

    if !is_authenticated(&req, &state.bearer_token) {
        return write_response(
            &mut client,
            "401 Unauthorized",
            "application/json; charset=utf-8",
            br#"{"error":"Unauthorized: valid Bearer token required"}"#,
            &[("WWW-Authenticate", "Bearer realm=\"mPlay3r LAN\"")],
        );
    }

    if req.method == "GET" && req.path == "/api/library" {
        return handle_library(&mut client, &req, state);
    }

    if req.method == "GET" && req.path == "/api/playlists" {
        return handle_playlists(&mut client, state);
    }

    if req.method == "GET" && req.path == "/api/broadcast/state" {
        let (_, json, _) = state.broadcast.current();
        return write_response(
            &mut client,
            "200 OK",
            "application/json; charset=utf-8",
            json.as_bytes(),
            &[],
        );
    }

    if req.method == "POST" && req.path == "/api/broadcast/state" {
        let parsed: Result<serde_json::Value, _> = serde_json::from_str(&req.body);
        let Ok(val) = parsed else {
            return write_json(
                &mut client,
                "400 Bad Request",
                &serde_json::json!({ "error": "Broadcast state must be valid JSON" }),
            );
        };
        if !val.is_object() {
            return write_json(
                &mut client,
                "400 Bad Request",
                &serde_json::json!({ "error": "Broadcast state must be a JSON object" }),
            );
        }
        let (_, json, _) = state.broadcast.update(&val.to_string());
        return write_response(
            &mut client,
            "200 OK",
            "application/json; charset=utf-8",
            json.as_bytes(),
            &[],
        );
    }

    if req.method == "GET" && req.path == "/api/broadcast/events" {
        return handle_broadcast_sse(&mut client, state);
    }

    if req.method == "GET" {
        if let Some(track_id) = req.path.strip_prefix("/api/stream/") {
            let Some(&idx) = state.index.tracks_by_id.get(track_id.trim()) else {
                return write_json(
                    &mut client,
                    "404 Not Found",
                    &serde_json::json!({ "error": "Track not found" }),
                );
            };
            let track = &state.index.tracks[idx];
            if !state.index.is_path_inside_allowlist(&track.canonical_path) {
                return write_json(
                    &mut client,
                    "403 Forbidden",
                    &serde_json::json!({ "error": "File outside shared folder allowlist" }),
                );
            }
            return stream_audio_file(&mut client, &req, &track.canonical_path, &state.shutdown);
        }
    }

    write_json(
        &mut client,
        "404 Not Found",
        &serde_json::json!({ "error": "Endpoint not found" }),
    )
}

fn handle_library(
    client: &mut Client,
    req: &ParsedRequest,
    state: &SharedServerState,
) -> std::io::Result<()> {
    let folder_filter = req.query.get("folder").map(String::as_str).unwrap_or("").trim();
    let q_filter = req
        .query
        .get("q")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let page: usize = req
        .query
        .get("page")
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1);
    let limit: usize = req
        .query
        .get("limit")
        .and_then(|v| v.parse().ok())
        .unwrap_or(50)
        .clamp(1, 200);

    let filtered: Vec<&IndexedTrack> = state
        .index
        .tracks
        .iter()
        .filter(|t| {
            if !folder_filter.is_empty()
                && t.folder != folder_filter
                && !t.folder.starts_with(&format!("{folder_filter}/"))
            {
                return false;
            }
            if !q_filter.is_empty()
                && !t.title.to_ascii_lowercase().contains(&q_filter)
                && !t.folder.to_ascii_lowercase().contains(&q_filter)
            {
                return false;
            }
            true
        })
        .collect();

    let total = filtered.len();
    let total_pages = total.div_ceil(limit).max(1);
    let offset = (page - 1).saturating_mul(limit);
    let page_tracks: Vec<serde_json::Value> = filtered
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|t| {
            serde_json::json!({
                "id": t.id,
                "title": t.title,
                "folder": t.folder,
                "format": t.format,
                "sizeBytes": t.size_bytes,
            })
        })
        .collect();

    write_json(
        client,
        "200 OK",
        &serde_json::json!({
            "serverName": state.server_name,
            "folder": folder_filter,
            "query": q_filter,
            "page": page,
            "limit": limit,
            "total": total,
            "totalPages": total_pages,
            "folders": state.index.folders,
            "tracks": page_tracks,
        }),
    )
}

fn handle_playlists(client: &mut Client, state: &SharedServerState) -> std::io::Result<()> {
    let playlists: Vec<serde_json::Value> = state
        .index
        .playlists
        .iter()
        .map(|pl| {
            let tracks: Vec<serde_json::Value> = pl
                .track_ids
                .iter()
                .filter_map(|id| state.index.tracks_by_id.get(id).map(|&i| &state.index.tracks[i]))
                .map(|t| {
                    serde_json::json!({
                        "id": t.id,
                        "title": t.title,
                        "folder": t.folder,
                        "format": t.format,
                        "sizeBytes": t.size_bytes,
                    })
                })
                .collect();
            serde_json::json!({
                "id": pl.id,
                "name": pl.name,
                "folder": pl.folder,
                "trackCount": tracks.len(),
                "tracks": tracks,
            })
        })
        .collect();

    write_json(client, "200 OK", &serde_json::json!({ "playlists": playlists }))
}

fn stream_audio_file(
    client: &mut Client,
    req: &ParsedRequest,
    path: &Path,
    shutdown: &AtomicBool,
) -> std::io::Result<()> {
    let opened = File::open(path).and_then(|file| Ok((file.metadata()?.len(), file)));
    let Ok((total, mut file)) = opened else {
        return write_json(
            client,
            "404 Not Found",
            &serde_json::json!({ "error": "File not found" }),
        );
    };
    let mime = mime_for_audio(path);

    if let Some(range_header) = req.headers.get("range") {
        let Some((start, end)) = parse_full_byte_range(range_header, total) else {
            let cr = format!("bytes */{total}");
            return write_response(
                client,
                "416 Range Not Satisfiable",
                "text/plain",
                b"Invalid Range",
                &[("Content-Range", &cr)],
            );
        };
        file.seek(SeekFrom::Start(start))?;
        let length = end - start + 1;
        let cr = format!("bytes {start}-{end}/{total}");
        write_head(
            client,
            "206 Partial Content",
            mime,
            length,
            &[("Accept-Ranges", "bytes"), ("Content-Range", &cr)],
        )?;
        return copy_in_blocks(&mut file, &mut client.stream, length, shutdown);
    }

    write_head(client, "200 OK", mime, total, &[("Accept-Ranges", "bytes")])?;
    copy_in_blocks(&mut file, &mut client.stream, total, shutdown)
}

/// Sends exactly `length` bytes through one [`STREAM_BLOCK_BYTES`] buffer. An error, a file cut
/// short or a server being stopped ends the connection early, which the client detects from
/// `Content-Length`.
fn copy_in_blocks(
    source: &mut impl Read,
    target: &mut impl Write,
    length: u64,
    shutdown: &AtomicBool,
) -> std::io::Result<()> {
    let mut block = vec![0u8; STREAM_BLOCK_BYTES];
    let mut remaining = length;
    while remaining > 0 {
        if shutdown.load(Ordering::SeqCst) {
            return Err(std::io::ErrorKind::ConnectionAborted.into());
        }
        let size = remaining.min(STREAM_BLOCK_BYTES as u64) as usize;
        source.read_exact(&mut block[..size])?;
        target.write_all(&block[..size])?;
        remaining -= size as u64;
    }
    target.flush()
}

fn format_sse_sync(rev: u64, state_json: &str, listeners: usize) -> String {
    format!(
        "id: {rev}\nevent: sync\ndata: {{\"revision\":{rev},\"serverTimeMs\":{},\"listeners\":{listeners},\"state\":{state_json}}}\n\n",
        now_ms()
    )
}

fn handle_broadcast_sse(client: &mut Client, state: &SharedServerState) -> std::io::Result<()> {
    let Some(_slot) = state.sse_slots.try_acquire() else {
        return write_busy(client);
    };
    let cors = &client.cors;
    let stream = &mut client.stream;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let listeners = state.broadcast.register_listener();
    let (mut last_rev, initial_json, _) = state.broadcast.current();
    let first_frame = format_sse_sync(last_rev, &initial_json, listeners);
    let initial_payload = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n{cors}\r\n{first_frame}"
    );
    if stream.write_all(initial_payload.as_bytes()).is_err() || stream.flush().is_err() {
        state.broadcast.unregister_listener();
        return Ok(());
    }

    loop {
        match state.broadcast.wait_next(last_rev, state.limits.sse_keepalive) {
            Some((_, _, _, true)) => break,
            Some((rev, json, count, false)) => {
                last_rev = rev;
                let frame = format_sse_sync(rev, &json, count);
                if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
                    break;
                }
            }
            None => {
                if stream.write_all(b": keepalive\n\n").is_err() || stream.flush().is_err() {
                    break;
                }
            }
        }
    }

    state.broadcast.unregister_listener();
    Ok(())
}

fn html_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mplay3r_lan_{prefix}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn http_raw(port: u16, req: &str) -> String {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        sock.write_all(req.as_bytes()).unwrap();
        let mut out = Vec::new();
        let _ = sock.read_to_end(&mut out);
        String::from_utf8_lossy(&out).to_string()
    }

    #[test]
    fn enforces_auth_range_streaming_sse_and_traversal_guards_end_to_end() {
        let dir = temp_dir("e2e");
        let album = dir.join("Daft Punk");
        fs::create_dir_all(&album).unwrap();
        fs::write(album.join("01-Around.mp3"), b"0123456789ABCDEF").unwrap();
        fs::write(album.join("notes.txt"), b"should-not-be-indexed").unwrap();

        let mgr = LanServerManager::default();
        assert!(!mgr.status().running);

        let status = mgr
            .start(LanShareServerConfig {
                server_name: "Studio Desktop".to_string(),
                port: 0,
                bind_address: "127.0.0.1".to_string(),
                shared_folders: vec![dir.to_string_lossy().to_string()],
                pin: "654321".to_string(),
                bearer_token: "desktop-lan-secret-token-99".to_string(),
            })
            .expect("LAN server should start cleanly");

        assert!(status.running);
        assert_eq!(status.folder_count, 1);
        assert_eq!(status.track_count, 1);
        let port = status.port.unwrap();

        // 1. Public /api/info works without auth
        let info = http_raw(port, "GET /api/info HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(info.starts_with("HTTP/1.1 200 OK"));
        assert!(info.contains("\"Studio Desktop\""));
        assert!(info.contains("\"trackCount\":1"));

        // 2. Protected /api/library returns 401 without Bearer token
        let unauth = http_raw(port, "GET /api/library HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(unauth.starts_with("HTTP/1.1 401 Unauthorized"));

        // 3. Path traversal is globally rejected with 403
        let trav = http_raw(
            port,
            "GET /api/stream/..%2f..%2fetc%2fpasswd HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert!(trav.starts_with("HTTP/1.1 403 Forbidden"));

        // 4. Wrong PIN -> 401; right PIN -> Bearer token
        let bad_pin_body = r#"{"pin":"000000"}"#;
        let bad_auth = http_raw(
            port,
            &format!(
                "POST /api/auth HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{}",
                bad_pin_body.len(),
                bad_pin_body
            ),
        );
        assert!(bad_auth.starts_with("HTTP/1.1 401 Unauthorized"));

        let ok_pin_body = r#"{"pin":"654321"}"#;
        let ok_auth = http_raw(
            port,
            &format!(
                "POST /api/auth HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{}",
                ok_pin_body.len(),
                ok_pin_body
            ),
        );
        assert!(ok_auth.starts_with("HTTP/1.1 200 OK"));
        assert!(ok_auth.contains("desktop-lan-secret-token-99"));

        // 5. Authorized /api/library & /api/playlists list only audio files
        let lib = http_raw(
            port,
            "GET /api/library?page=1&limit=10 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer desktop-lan-secret-token-99\r\n\r\n",
        );
        assert!(lib.starts_with("HTTP/1.1 200 OK"));
        assert!(lib.contains("\"01-Around\""));
        assert!(!lib.contains("notes.txt"));

        let pls = http_raw(
            port,
            "GET /api/playlists HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer desktop-lan-secret-token-99\r\n\r\n",
        );
        assert!(pls.starts_with("HTTP/1.1 200 OK"));
        assert!(pls.contains("\"Daft Punk\""));

        // 6. HTTP 206 Partial Content Range streaming
        let range = http_raw(
            port,
            "GET /api/stream/trk-1 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer desktop-lan-secret-token-99\r\nRange: bytes=4-11\r\n\r\n",
        );
        assert!(range.starts_with("HTTP/1.1 206 Partial Content"));
        assert!(range.contains("Content-Range: bytes 4-11/16"));
        assert!(range.ends_with("456789AB"));

        // 7. Broadcast Listening Party state + SSE initial frame
        let b_body = r#"{"status":"playing","positionSec":42,"playbackRate":1.25}"#;
        let b_post = http_raw(
            port,
            &format!(
                "POST /api/broadcast/state HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer desktop-lan-secret-token-99\r\nContent-Length: {}\r\n\r\n{}",
                b_body.len(),
                b_body
            ),
        );
        assert!(b_post.starts_with("HTTP/1.1 200 OK"));

        let mut sse_sock = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sse_sock
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        sse_sock
            .write_all(
                b"GET /api/broadcast/events?token=desktop-lan-secret-token-99 HTTP/1.1\r\nHost: localhost\r\n\r\n",
            )
            .unwrap();
        let mut sse_text = String::new();
        let mut sse_buf = [0u8; 1024];
        for _ in 0..8 {
            let n = sse_sock.read(&mut sse_buf).unwrap();
            if n == 0 {
                break;
            }
            sse_text.push_str(&String::from_utf8_lossy(&sse_buf[..n]));
            if sse_text.contains("event: sync") && sse_text.contains("\n\n") {
                break;
            }
        }
        assert!(sse_text.contains("text/event-stream"));
        assert!(sse_text.contains("event: sync"));
        assert!(sse_text.contains("\"positionSec\":42"));
        drop(sse_sock);

        assert!(mgr.stop());
        assert!(!mgr.status().running);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_relative_traversal_in_shared_folders() {
        let mgr = LanServerManager::default();
        let err = mgr.start(LanShareServerConfig {
            server_name: "Bad".to_string(),
            port: 0,
            bind_address: "127.0.0.1".to_string(),
            shared_folders: vec!["/tmp/../etc".to_string()],
            pin: "123456".to_string(),
            bearer_token: "valid-length-token-123456".to_string(),
        });
        assert!(err.is_err());
    }

    const TOKEN: &str = "desktop-lan-secret-token-99";

    fn config(dir: &Path, pin: &str) -> LanShareServerConfig {
        LanShareServerConfig {
            server_name: "Hardening".to_string(),
            port: 0,
            bind_address: "127.0.0.1".to_string(),
            shared_folders: vec![dir.to_string_lossy().to_string()],
            pin: pin.to_string(),
            bearer_token: TOKEN.to_string(),
        }
    }

    fn start_limited(mgr: &LanServerManager, dir: &Path, pin: &str, limits: ServerLimits) -> u16 {
        mgr.start_with_limits(config(dir, pin).into(), limits)
            .unwrap()
            .port
            .unwrap()
    }

    fn try_pin(port: u16, pin: &str) -> String {
        let body = format!(r#"{{"pin":"{pin}"}}"#);
        http_raw(
            port,
            &format!(
                "POST /api/auth HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        )
    }

    fn header<'a>(response: &'a str, name: &str) -> Option<&'a str> {
        let head = response.split("\r\n\r\n").next()?;
        head.lines()
            .filter_map(|line| line.split_once(": "))
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value)
    }

    /// Polls until `check` holds, for effects that follow a closed connection with a short delay.
    fn eventually(mut check: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            thread::sleep(Duration::from_millis(10));
        }
        false
    }

    /// Opens a connection, sends `request`, and reads until the response contains `expected`.
    fn open_until(port: u16, request: &str, expected: &str) -> (TcpStream, String) {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        sock.write_all(request.as_bytes()).unwrap();
        let mut text = String::new();
        let mut buf = [0u8; 1024];
        while !text.contains(expected) {
            match sock.read(&mut buf) {
                Ok(n) if n > 0 => text.push_str(&String::from_utf8_lossy(&buf[..n])),
                _ => break,
            }
        }
        (sock, text)
    }

    fn open_sse(port: u16) -> (TcpStream, String) {
        open_until(
            port,
            &format!("GET /api/broadcast/events?token={TOKEN} HTTP/1.1\r\nHost: localhost\r\n\r\n"),
            "\n\n",
        )
    }

    #[test]
    fn brute_forcing_the_pin_over_http_is_throttled() {
        let dir = temp_dir("bruteforce");
        let mgr = LanServerManager::default();
        let port = mgr.start(config(&dir, "001999")).unwrap().port.unwrap();

        let mut compared = 0;
        for guess in 0..2000 {
            let response = try_pin(port, &format!("{guess:06}"));
            assert!(!response.contains(TOKEN), "PIN found after {} attempts", guess + 1);
            if response.starts_with("HTTP/1.1 429 Too Many Requests\r\n") {
                let retry_after: u64 = header(&response, "Retry-After").unwrap().parse().unwrap();
                assert!((1..=300).contains(&retry_after), "Retry-After: {retry_after}");
            } else {
                assert!(response.starts_with("HTTP/1.1 401 Unauthorized\r\n"));
                compared += 1;
            }
        }
        assert!(compared <= 24, "{compared} guesses were compared");

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pin_needs_six_characters() {
        let dir = temp_dir("pin_length");
        let mgr = LanServerManager::default();
        // Spaces around do not count, and neither do the extra bytes of an accented letter.
        for pin in ["", "1234", "12345", " 12345 ", "12\u{e9}45"] {
            let refused = mgr.start(config(&dir, pin)).err();
            assert_eq!(refused.as_deref(), Some("LAN PIN must be at least 6 characters."), "{pin:?}");
        }
        assert!(!mgr.status().running);
        assert!(mgr.start(config(&dir, "123456")).is_ok());

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn right_pin_works_again_over_http_after_the_delay() {
        let dir = temp_dir("pin_delay");
        let mgr = LanServerManager::default();
        let delay = Duration::from_millis(500);
        let mut limits = ServerLimits::default();
        limits.pin.per_address = Backoff {
            failures_before_delay: 2,
            base_delay: delay,
            max_delay: delay,
        };
        let port = start_limited(&mgr, &dir, "654321", limits);

        assert!(try_pin(port, "000000").starts_with("HTTP/1.1 401"));
        let last_failure = Instant::now();
        assert!(try_pin(port, "000001").starts_with("HTTP/1.1 401"));
        let refused = try_pin(port, "654321");
        // The assertion only makes sense if the machine was not too slow to reach it in time.
        if last_failure.elapsed() < delay {
            assert!(refused.starts_with("HTTP/1.1 429"), "{refused}");
            assert_eq!(header(&refused, "Retry-After"), Some("1"));
        }

        thread::sleep(delay);
        assert!(try_pin(port, "654321").contains(TOKEN));

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    const MINUTE: Duration = Duration::from_secs(60);

    fn address(n: u32) -> IpAddr {
        IpAddr::from((0x0a00_0000 + n).to_be_bytes())
    }

    /// One wrong guess; returns the verdict and whether the PIN was actually compared.
    fn wrong_guess(guard: &PinGuard, from: IpAddr, now: Instant) -> (PinVerdict, bool) {
        let mut compared = false;
        let verdict = guard.attempt(from, now, || {
            compared = true;
            false
        });
        (verdict, compared)
    }

    fn throttled(seconds: u64) -> PinVerdict {
        PinVerdict::Throttled {
            retry_after: Duration::from_secs(seconds),
        }
    }

    #[test]
    fn pin_delay_grows_per_address_and_spares_other_addresses() {
        let guard = PinGuard::new(PinPolicy::default());
        let mut now = Instant::now();
        for _ in 0..4 {
            assert_eq!(wrong_guess(&guard, address(1), now), (PinVerdict::Rejected, true));
        }
        for delay in [5, 10, 20, 40, 80, 160, 300, 300] {
            assert_eq!(wrong_guess(&guard, address(1), now), (PinVerdict::Rejected, true));
            assert_eq!(wrong_guess(&guard, address(1), now), (throttled(delay), false));
            // Even the right PIN is refused, and refusals do not extend the delay.
            let almost = now + Duration::from_secs(delay - 1);
            assert_eq!(guard.attempt(address(1), almost, || true), throttled(1));
            assert_eq!(guard.attempt(address(2), now, || true), PinVerdict::Accepted);
            now += Duration::from_secs(delay);
        }
        assert_eq!(guard.attempt(address(1), now, || true), PinVerdict::Accepted);
    }

    #[test]
    fn pin_success_resets_the_address_but_not_the_global_count() {
        let guard = PinGuard::new(PinPolicy::default());
        let now = Instant::now();
        for round in 1..=6 {
            for _ in 0..4 {
                assert_eq!(wrong_guess(&guard, address(1), now).0, PinVerdict::Rejected);
            }
            assert_eq!(guard.attempt(address(1), now, || true), PinVerdict::Accepted);
            assert_eq!(guard.failures.lock().unwrap().global_count, round * 4);
        }
    }

    #[test]
    fn an_ipv4_address_mapped_to_ipv6_is_the_same_client() {
        let guard = PinGuard::new(PinPolicy::default());
        let now = Instant::now();
        for _ in 0..5 {
            wrong_guess(&guard, "10.0.0.1".parse().unwrap(), now);
        }
        assert_eq!(
            guard.attempt("::ffff:10.0.0.1".parse().unwrap(), now, || true),
            throttled(5)
        );
    }

    #[test]
    fn a_single_address_guessing_for_days_never_blocks_the_others() {
        let guard = PinGuard::new(PinPolicy::default());
        let start = Instant::now();
        let mut compared = 0;
        for second in 0..2 * 24 * 3600 {
            let now = start + Duration::from_secs(second);
            compared += u32::from(wrong_guess(&guard, address(1), now).1);
            assert_eq!(guard.attempt(address(2), now, || true), PinVerdict::Accepted);
        }
        assert!(compared <= 48 * 12 + 12, "{compared} guesses in two days");
    }

    #[test]
    fn many_addresses_together_hit_the_global_limit_which_then_recovers() {
        let guard = PinGuard::new(PinPolicy::default());
        let start = Instant::now();
        // A fresh address for every guess, as an attacker owning a whole subnet could do.
        let burst = (0..2000)
            .filter(|n| wrong_guess(&guard, address(*n), start).1)
            .count();
        assert_eq!(burst, 30);
        assert_eq!(guard.attempt(address(5000), start, || true), throttled(1));

        let mut compared = 0;
        for second in 0..24 * 3600 {
            let now = start + Duration::from_secs(second);
            let from = address(10_000 + second as u32);
            compared += u32::from(wrong_guess(&guard, from, now).1);
        }
        assert!(compared <= 24 * 60 + 40, "{compared} guesses in one day");
        assert!(guard.failures.lock().unwrap().by_address.len() <= 100);

        let after = start + Duration::from_secs(24 * 3600) + MINUTE;
        assert_eq!(guard.attempt(address(1), after, || true), PinVerdict::Accepted);
        // Once the attack stops, the whole allowance comes back.
        let later = after + 40 * MINUTE;
        for _ in 0..4 {
            assert_eq!(wrong_guess(&guard, address(2), later).0, PinVerdict::Rejected);
        }
        assert_eq!(guard.failures.lock().unwrap().global_count, 4);
    }

    #[test]
    fn pin_failure_memory_is_bounded_and_forgotten() {
        let mut policy = PinPolicy::default();
        policy.global.failures_before_delay = u32::MAX;
        let guard = PinGuard::new(policy);
        let start = Instant::now();
        for n in 0..5000 {
            let now = start + Duration::from_millis(u64::from(n));
            assert!(wrong_guess(&guard, address(n), now).1);
        }
        {
            let failures = guard.failures.lock().unwrap();
            assert_eq!(failures.by_address.len(), policy.max_tracked_addresses);
            assert!(failures.by_address.contains_key(&address(4999)));
            assert!(!failures.by_address.contains_key(&address(0)));
        }
        guard.attempt(address(1), start + 61 * MINUTE, || true);
        assert!(guard.failures.lock().unwrap().by_address.is_empty());
    }

    #[test]
    fn simultaneous_guesses_do_not_bypass_the_limit() {
        let guard = PinGuard::new(PinPolicy::default());
        let now = Instant::now();
        let compared = AtomicUsize::new(0);
        thread::scope(|scope| {
            for _ in 0..32 {
                scope.spawn(|| {
                    guard.attempt(address(1), now, || {
                        compared.fetch_add(1, Ordering::SeqCst);
                        false
                    })
                });
            }
        });
        assert_eq!(compared.load(Ordering::SeqCst), 5);
    }

    #[test]
    fn connections_beyond_the_cap_get_503_until_one_is_released() {
        let dir = temp_dir("conn_cap");
        let mgr = LanServerManager::default();
        let limits = ServerLimits {
            max_connections: 3,
            ..ServerLimits::default()
        };
        let port = start_limited(&mgr, &dir, "654321", limits);
        let info = "GET /api/info HTTP/1.1\r\nHost: localhost\r\n\r\n";

        // The accept loop is sequential: these three are counted before any later connection.
        let mut idle: Vec<TcpStream> = (0..3)
            .map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap())
            .collect();
        for _ in 0..5 {
            let refused = http_raw(port, info);
            assert!(refused.starts_with("HTTP/1.1 503 Service Unavailable\r\n"), "{refused}");
            assert!(header(&refused, "Retry-After").is_some());
        }

        // Clients that were already accepted are still served.
        let mut served = idle.pop().unwrap();
        served.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        served.write_all(info.as_bytes()).unwrap();
        let mut response = String::new();
        served.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200 OK"));

        assert!(eventually(|| http_raw(port, info).starts_with("HTTP/1.1 200 OK")));
        drop(idle);
        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sse_clients_beyond_the_cap_get_503_and_stop_stays_fast() {
        let dir = temp_dir("sse_cap");
        let mgr = LanServerManager::default();
        let limits = ServerLimits {
            max_sse_clients: 2,
            sse_keepalive: Duration::from_millis(20),
            ..ServerLimits::default()
        };
        let port = start_limited(&mgr, &dir, "654321", limits);

        let (first, first_text) = open_sse(port);
        let (_second, second_text) = open_sse(port);
        assert!(first_text.contains("event: sync"));
        assert!(second_text.contains("\"listeners\":2"));
        let (_, refused) = open_sse(port);
        assert!(refused.starts_with("HTTP/1.1 503 Service Unavailable\r\n"), "{refused}");
        // Ordinary requests still go through.
        assert!(http_raw(port, "GET /api/info HTTP/1.1\r\n\r\n").starts_with("HTTP/1.1 200 OK"));

        drop(first);
        let mut third = None;
        assert!(eventually(|| {
            let (sock, text) = open_sse(port);
            third = Some(sock);
            text.contains("event: sync")
        }));

        let stopping = Instant::now();
        assert!(mgr.stop());
        assert!(stopping.elapsed() < Duration::from_secs(1));
        // Open streams are told: the server closes them.
        let mut rest = Vec::new();
        assert!(third.unwrap().read_to_end(&mut rest).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_request_sent_byte_by_byte_is_cut_off_at_the_deadline() {
        let dir = temp_dir("slow_request");
        let mgr = LanServerManager::default();
        let limits = ServerLimits {
            request_timeout: Duration::from_millis(300),
            ..ServerLimits::default()
        };
        let port = start_limited(&mgr, &dir, "654321", limits);

        let headers = "POST /api/auth HTTP/1.1\r\n";
        let body = "POST /api/auth HTTP/1.1\r\nContent-Length: 9000\r\n\r\n";
        for prefix in [headers, body] {
            let mut sock = TcpStream::connect(("127.0.0.1", port)).unwrap();
            sock.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
            sock.write_all(prefix.as_bytes()).unwrap();
            let started = Instant::now();
            let mut buf = [0u8; 16];
            // Each byte arrives well before any per-read timeout would expire.
            let closed = loop {
                if started.elapsed() > Duration::from_secs(3) {
                    break false;
                }
                let sent = sock.write_all(b"x");
                match sock.read(&mut buf) {
                    Ok(0) => break true,
                    Ok(_) => panic!("unexpected response"),
                    Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => break true,
                    Err(_) if sent.is_err() => break true,
                    Err(_) => {}
                }
            };
            assert!(closed, "still waiting for the request after {:?}", started.elapsed());
        }

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    const BIG_FILE_BYTES: usize = 50 * 1024 * 1024;

    /// Fills `block` with the content expected at `offset`; no two blocks of the file are alike.
    fn fill_pattern(block: &mut [u8], offset: usize) {
        for (i, chunk) in block.chunks_mut(8).enumerate() {
            let word = ((offset / 8 + i) as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            chunk.copy_from_slice(&word.to_le_bytes()[..chunk.len()]);
        }
    }

    fn write_big_file(path: &Path) {
        let mut file = File::create(path).unwrap();
        let mut block = vec![0u8; 1024 * 1024];
        for offset in (0..BIG_FILE_BYTES).step_by(block.len()) {
            fill_pattern(&mut block, offset);
            file.write_all(&block).unwrap();
        }
    }

    /// Requests the big file and returns the response head with the socket placed on the body.
    fn request_track(port: u16, range: &str) -> (TcpStream, String) {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(
            sock,
            "GET /api/stream/trk-1 HTTP/1.1\r\nAuthorization: Bearer {TOKEN}\r\n{range}\r\n"
        )
        .unwrap();
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            sock.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        (sock, String::from_utf8(head).unwrap())
    }

    /// Checks that the rest of the connection is exactly the file content in `start..end`.
    fn assert_body_matches(sock: &mut TcpStream, start: usize, end: usize) {
        let mut received = vec![0u8; 64 * 1024];
        let mut expected = vec![0u8; 64 * 1024];
        for offset in (start..end).step_by(received.len()) {
            let size = received.len().min(end - offset);
            sock.read_exact(&mut received[..size]).unwrap();
            fill_pattern(&mut expected[..size], offset);
            assert!(received[..size] == expected[..size], "mismatch near byte {offset}");
        }
        assert_eq!(sock.read(&mut received).unwrap(), 0, "unexpected trailing bytes");
    }

    #[test]
    fn a_50_mb_file_is_served_identically_with_and_without_range() {
        let dir = temp_dir("big_file");
        write_big_file(&dir.join("big.flac"));
        let mgr = LanServerManager::default();
        let port = mgr.start(config(&dir, "654321")).unwrap().port.unwrap();

        let (mut sock, head) = request_track(port, "");
        assert!(head.starts_with("HTTP/1.1 200 OK\r\nContent-Type: audio/flac\r\n"));
        assert_eq!(header(&head, "Content-Length"), Some("52428800"));
        assert_eq!(header(&head, "Accept-Ranges"), Some("bytes"));
        assert_body_matches(&mut sock, 0, BIG_FILE_BYTES);

        // A client asks again from where the last answer ended, should the server shorten a range.
        let mut start = 0;
        while start < BIG_FILE_BYTES {
            let last = BIG_FILE_BYTES - 1;
            let (mut sock, head) = request_track(port, &format!("Range: bytes={start}-{last}\r\n"));
            assert!(head.starts_with("HTTP/1.1 206 Partial Content\r\n"));
            let length: usize = header(&head, "Content-Length").unwrap().parse().unwrap();
            let end = start + length;
            let expected = format!("bytes {start}-{}/{BIG_FILE_BYTES}", end - 1);
            assert_eq!(header(&head, "Content-Range"), Some(expected.as_str()));
            assert_body_matches(&mut sock, start, end);
            start = end;
        }

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    /// WebKitGTK plays only what a shortened range contains, instead of asking for the rest.
    #[test]
    fn long_ranges_are_answered_in_full() {
        let dir = temp_dir("full_range");
        write_big_file(&dir.join("big.flac"));
        let mgr = LanServerManager::default();
        let port = mgr.start(config(&dir, "654321")).unwrap().port.unwrap();

        let last = BIG_FILE_BYTES - 1;
        for (range, start) in [("0-", 0), ("4096-", 4096), (&format!("0-{last}"), 0)] {
            let (mut sock, head) = request_track(port, &format!("Range: bytes={range}\r\n"));
            let expected = format!("bytes {start}-{last}/{BIG_FILE_BYTES}");
            assert_eq!(header(&head, "Content-Range"), Some(expected.as_str()));
            assert_body_matches(&mut sock, start, BIG_FILE_BYTES);
        }

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_is_read_while_it_is_sent_and_not_before() {
        let dir = temp_dir("lazy_read");
        let path = dir.join("big.flac");
        write_big_file(&path);
        let mgr = LanServerManager::default();
        let port = mgr.start(config(&dir, "654321")).unwrap().port.unwrap();

        // Once the head is here, the server can only be a few socket buffers ahead of us. A
        // change at the end of the file is seen only if the file was not loaded up front.
        let (mut sock, _) = request_track(port, "");
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::End(-16)).unwrap();
        file.write_all(b"CHANGED-ON-DISK!").unwrap();
        drop(file);

        let mut tail = Vec::new();
        let mut block = vec![0u8; 64 * 1024];
        loop {
            let n = sock.read(&mut block).unwrap();
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&block[..n]);
            let excess = tail.len().saturating_sub(16);
            tail.drain(..excess);
        }
        assert_eq!(String::from_utf8_lossy(&tail), "CHANGED-ON-DISK!");

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stopping_the_server_interrupts_a_download() {
        let dir = temp_dir("stop_download");
        write_big_file(&dir.join("big.flac"));
        let mgr = LanServerManager::default();
        let port = mgr.start(config(&dir, "654321")).unwrap().port.unwrap();

        let (mut sock, _) = request_track(port, "");
        assert!(mgr.stop());
        let mut received = 0;
        let mut block = vec![0u8; 64 * 1024];
        while let Ok(n @ 1..) = sock.read(&mut block) {
            received += n;
        }
        assert!(received < BIG_FILE_BYTES);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copies_through_one_small_block_and_reports_a_truncated_source() {
        /// Reader recording the largest buffer it was handed.
        struct Probe {
            left: usize,
            largest_read: usize,
        }
        impl Read for Probe {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.largest_read = self.largest_read.max(buf.len());
                let n = buf.len().min(self.left);
                self.left -= n;
                Ok(n)
            }
        }

        let running = AtomicBool::new(false);
        let mut source = Probe {
            left: BIG_FILE_BYTES,
            largest_read: 0,
        };
        let length = BIG_FILE_BYTES as u64 - 10;
        copy_in_blocks(&mut source, &mut std::io::sink(), length, &running).unwrap();
        assert_eq!(source.left, 10);
        assert_eq!(source.largest_read, STREAM_BLOCK_BYTES);

        let err = copy_in_blocks(&mut source, &mut std::io::sink(), 11, &running).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn allowed_origins_are_optional_and_restrict_cors_when_set() {
        let dir = temp_dir("cors");
        let mgr = LanServerManager::default();
        let json = serde_json::json!({
            "serverName": "CORS",
            "port": 0,
            "bindAddress": "127.0.0.1",
            "sharedFolders": [dir.to_string_lossy()],
            "pin": "654321",
            "bearerToken": TOKEN,
        });
        let get = |port: u16, origin: &str| {
            http_raw(port, &format!("GET /api/info HTTP/1.1\r\nOrigin: {origin}\r\n\r\n"))
        };

        // Existing configurations keep the historical wildcard.
        let options: LanShareServerOptions = serde_json::from_value(json.clone()).unwrap();
        assert!(options.allowed_origins.is_empty());
        let port = mgr.start(options).unwrap().port.unwrap();
        let open = get(port, "http://evil.example");
        assert_eq!(header(&open, "Access-Control-Allow-Origin"), Some("*"));
        assert_eq!(header(&open, "Vary"), None);

        let mut json = json;
        json["allowedOrigins"] = serde_json::json!([" http://Player.local:3333/ "]);
        let options: LanShareServerOptions = serde_json::from_value(json).unwrap();
        let port = mgr.start(options).unwrap().port.unwrap();
        let allowed = get(port, "http://player.local:3333");
        assert_eq!(
            header(&allowed, "Access-Control-Allow-Origin"),
            Some("http://player.local:3333")
        );
        assert_eq!(header(&allowed, "Vary"), Some("Origin"));
        let other = get(port, "http://evil.example");
        assert!(other.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(header(&other, "Access-Control-Allow-Origin"), None);
        let (_, sse) = open_sse(port);
        assert_eq!(header(&sse, "Access-Control-Allow-Origin"), None);

        assert!(mgr.stop());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_malformed_allowed_origins() {
        for bad in ["", "*", "null", "player.local", "http://a/b", "http://a\r\nX: y", "http://"] {
            assert!(normalize_origins(&[bad.to_string()]).is_err(), "{bad:?}");
        }
        assert_eq!(
            normalize_origins(&["tauri://localhost".to_string()]).unwrap(),
            ["tauri://localhost"]
        );
    }
}
