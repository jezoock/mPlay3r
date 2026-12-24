//! Loopback HTTP server that plays local files on Linux.
//!
//! WebKitGTK hands media over to GStreamer, which cannot open the `mplay3r://` protocol. Every program and web
//! page on this machine can reach a loopback port, so a request must name this exact host, carry the random token
//! of the current launch and point to a path the user has authorized.

use crate::lan_server::constant_time_eq;
use crate::streaming::{mime_for_audio, parse_full_byte_range};
use percent_encoding::{percent_decode_str, percent_encode, NON_ALPHANUMERIC};
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const TOKEN_BYTES: usize = 32;

/// Room for the longest Linux path (4096 bytes) with every byte percent-encoded, plus the headers.
const MAX_HEAD_BYTES: usize = 16 * 1024;

/// Time allowed to receive one complete request, however slowly it arrives.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// Time a client may go without reading any of the response.
const STALL_TIMEOUT: Duration = Duration::from_secs(10);

const MAX_CONNECTIONS: usize = 32;

/// The server runs until the process exits. Its addresses contain the access token: never log or store them.
pub struct LocalMediaServer {
    base_url: String,
}

struct Access {
    host: String,
    token: String,
    /// Web origin of the application page, the only one allowed to read the responses.
    origin: String,
    is_allowed: Box<dyn Fn(&Path) -> bool + Send + Sync>,
}

impl LocalMediaServer {
    /// `is_allowed` receives the decoded path exactly as requested, `..` segments included.
    pub fn start(
        origin: String,
        is_allowed: impl Fn(&Path) -> bool + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let token = random_token()?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let host = listener.local_addr()?.to_string();
        let base_url = format!("http://{host}/{token}/");
        let access = Arc::new(Access {
            host,
            token,
            origin,
            is_allowed: Box::new(is_allowed),
        });
        thread::Builder::new().spawn(move || accept_connections(&listener, &access))?;
        Ok(Self { base_url })
    }

    pub fn url_for(&self, path: &Path) -> String {
        let encoded = percent_encode(path.as_os_str().as_bytes(), NON_ALPHANUMERIC);
        format!("{}{encoded}", self.base_url)
    }

    /// Replaces the addresses of this server in `text`, so that the token can be neither stored nor logged.
    pub fn redact(&self, text: &str) -> String {
        text.replace(&self.base_url, "mplay3r://localhost/")
    }
}

fn random_token() -> io::Result<String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn accept_connections(listener: &TcpListener, access: &Arc<Access>) {
    // Each connection holds a clone, and only this thread makes clones.
    let connections = Arc::new(());
    for incoming in listener.incoming() {
        let Ok(stream) = incoming else {
            // Typically out of file descriptors: retrying at once would keep a core busy.
            thread::sleep(Duration::from_millis(50));
            continue;
        };
        let slot = Arc::clone(&connections);
        if Arc::strong_count(&connections) > MAX_CONNECTIONS + 1 {
            continue;
        }
        let access = Arc::clone(access);
        // When the system refuses a new thread, this drops the connection instead of panicking.
        let _ = thread::Builder::new().spawn(move || {
            let _slot = slot;
            let _ = handle_connection(stream, &access);
        });
    }
}

fn handle_connection(mut stream: TcpStream, access: &Access) -> io::Result<()> {
    let head = read_head(&mut stream)?;
    stream.set_write_timeout(Some(STALL_TIMEOUT))?;

    let mut lines = head.split("\r\n");
    let mut request_line = lines.next().unwrap_or_default().split(' ');
    let method = request_line.next().unwrap_or_default();
    let target = request_line.next().unwrap_or_default();
    let headers: Vec<(&str, &str)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name, value.trim()))
        .collect();

    let Some(path) = access.authorized_path(target, &headers) else {
        return write_head(&mut stream, "403 Forbidden", 0, "");
    };
    if method != "GET" {
        return write_head(&mut stream, "405 Method Not Allowed", 0, "Allow: GET\r\n");
    }
    let range = header_values(&headers, "range").next();
    send_file(&mut stream, &path, range, &access.origin)
}

/// Reads a request without a body, which is all that `GET` needs.
fn read_head(stream: &mut TcpStream) -> io::Result<String> {
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut head = Vec::new();
    let mut block = [0u8; 2048];
    while !head.ends_with(b"\r\n\r\n") {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || head.len() > MAX_HEAD_BYTES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        stream.set_read_timeout(Some(remaining))?;
        match stream.read(&mut block)? {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            size => head.extend_from_slice(&block[..size]),
        }
    }
    String::from_utf8(head).map_err(|_| io::ErrorKind::InvalidData.into())
}

fn header_values<'a>(headers: &'a [(&str, &str)], name: &'a str) -> impl Iterator<Item = &'a str> {
    headers
        .iter()
        .filter(move |(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| *value)
}

impl Access {
    /// The requested path, provided the request is entitled to it.
    fn authorized_path(&self, target: &str, headers: &[(&str, &str)]) -> Option<PathBuf> {
        // Any other name resolving to this machine means a web page is trying DNS rebinding.
        if !header_values(headers, "host").eq([self.host.as_str()]) {
            return None;
        }
        let (token, encoded) = target.strip_prefix('/')?.split_once('/')?;
        if !constant_time_eq(token.as_bytes(), self.token.as_bytes()) {
            return None;
        }
        let path = PathBuf::from(OsString::from_vec(percent_decode_str(encoded).collect()));
        (self.is_allowed)(&path).then_some(path)
    }
}

fn write_head(stream: &mut TcpStream, status: &str, length: u64, extra: &str) -> io::Result<()> {
    // `no-store`: neither the audio nor its address, which contains the token, belongs in the disk cache.
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nCache-Control: no-store\r\nConnection: close\r\n{extra}\r\n"
    );
    stream.write_all(head.as_bytes())
}

/// Answers a range in full: GStreamer does not ask for the rest of a shortened one.
fn send_file(stream: &mut TcpStream, path: &Path, range: Option<&str>, origin: &str) -> io::Result<()> {
    // Without these, Web Audio would only get silence for the equalizer and the analyser.
    let cors = format!(
        "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Expose-Headers: Content-Range\r\n"
    );
    let opened = File::open(path).and_then(|file| Ok((file.metadata()?.len(), file)));
    let Ok((total, mut file)) = opened else {
        return write_head(stream, "404 Not Found", 0, &cors);
    };
    let mut extra = format!(
        "{cors}Content-Type: {}\r\nAccept-Ranges: bytes\r\n",
        mime_for_audio(path)
    );
    let Some(range) = range else {
        write_head(stream, "200 OK", total, &extra)?;
        return io::copy(&mut file.take(total), stream).map(drop);
    };
    let Some((start, end)) = parse_full_byte_range(range, total) else {
        extra.push_str(&format!("Content-Range: bytes */{total}\r\n"));
        return write_head(stream, "416 Range Not Satisfiable", 0, &extra);
    };
    extra.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    let length = end - start + 1;
    file.seek(SeekFrom::Start(start))?;
    write_head(stream, "206 Partial Content", length, &extra)?;
    io::copy(&mut file.take(length), stream).map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const ORIGIN: &str = "tauri://localhost";

    /// A folder with files of 0 to 255 repeated, and a server allowed to send some of them.
    struct Fixture {
        dir: PathBuf,
        allowed: PathBuf,
        server: LocalMediaServer,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn content(length: usize) -> Vec<u8> {
        (0..length).map(|i| (i % 251) as u8).collect()
    }

    fn fixture(name: &str, length: usize) -> Fixture {
        let dir = std::env::temp_dir().join(format!("mplay3r_media_{name}_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let dir = fs::canonicalize(dir).unwrap();
        let allowed = dir.join("D\u{e9}j\u{e0} vu #1 100%?.wav");
        fs::write(&allowed, content(length)).unwrap();
        fs::write(dir.join("private.wav"), b"private").unwrap();
        let expected = allowed.clone();
        let server = LocalMediaServer::start(ORIGIN.to_string(), move |path| path == expected).unwrap();
        Fixture { dir, allowed, server }
    }

    impl Fixture {
        fn host(&self) -> &str {
            self.server.base_url.split('/').nth(2).unwrap()
        }

        fn token(&self) -> &str {
            self.server.base_url.split('/').nth(3).unwrap()
        }

        fn target(&self, path: &Path) -> String {
            let url = self.server.url_for(path);
            url.strip_prefix(&format!("http://{}", self.host())).unwrap().to_string()
        }

        fn send(&self, request: &str) -> (String, Vec<u8>) {
            let mut socket = TcpStream::connect(self.host()).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
            socket.write_all(request.as_bytes()).unwrap();
            let mut answer = Vec::new();
            socket.read_to_end(&mut answer).unwrap();
            let end = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
            let body = answer.split_off(end);
            (String::from_utf8(answer).unwrap(), body)
        }

        fn get(&self, target: &str, headers: &str) -> (String, Vec<u8>) {
            self.send(&format!("GET {target} HTTP/1.1\r\nHost: {}\r\n{headers}\r\n", self.host()))
        }

        fn assert_forbidden(&self, request: &str) {
            let (head, body) = self.send(request);
            assert!(head.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{request:?} got {head:?}");
            assert!(body.is_empty());
            assert!(!head.contains("Access-Control"));
        }
    }

    #[test]
    fn serves_an_authorized_file_whole_or_by_full_range() {
        // Larger than every limit of the in-memory `mplay3r://` answers.
        let length = 6 * 1024 * 1024;
        let f = fixture("ranges", length);
        let target = f.target(&f.allowed);
        let expected = content(length);

        let (head, body) = f.get(&target, "");
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(head.contains("Content-Type: audio/wav\r\n"));
        assert!(head.contains("Accept-Ranges: bytes\r\n"));
        assert!(head.contains(&format!("Content-Length: {length}\r\n")));
        assert!(body == expected);

        let last = length - 1;
        for (range, start, end) in [
            ("0-".to_string(), 0, last),
            ("1000-".to_string(), 1000, last),
            (format!("5-{last}"), 5, last),
            ("10-19".to_string(), 10, 19),
            ("-7".to_string(), length - 7, last),
        ] {
            let (head, body) = f.get(&target, &format!("Range: bytes={range}\r\n"));
            assert!(head.starts_with("HTTP/1.1 206 Partial Content\r\n"), "{range}");
            assert!(head.contains(&format!("Content-Range: bytes {start}-{end}/{length}\r\n")), "{range}");
            assert!(body == expected[start..=end], "{range}");
        }

        let (head, _) = f.get(&target, &format!("Range: bytes={length}-\r\n"));
        assert!(head.starts_with("HTTP/1.1 416 "));
        assert!(head.contains(&format!("Content-Range: bytes */{length}\r\n")));
    }

    #[test]
    fn only_the_application_page_may_read_the_responses() {
        let f = fixture("cors", 10);
        for origin in ["", "Origin: tauri://localhost\r\n", "Origin: https://evil.example\r\n"] {
            let (head, _) = f.get(&f.target(&f.allowed), origin);
            let allowed: Vec<&str> = head.lines().filter(|l| l.contains("Allow-Origin")).collect();
            assert_eq!(allowed, ["Access-Control-Allow-Origin: tauri://localhost"]);
            assert!(head.contains("Cache-Control: no-store\r\n"));
        }
    }

    #[test]
    fn refuses_a_missing_or_wrong_token() {
        let f = fixture("token", 10);
        let good = f.target(&f.allowed);
        let path = good.rsplit('/').next().unwrap();
        let token = f.token();
        assert_eq!(token.len(), TOKEN_BYTES * 2);
        let last = if token.ends_with('0') { "1" } else { "0" };
        let wrong = format!("{}{last}", &token[..token.len() - 1]);

        for target in [
            format!("/{path}"),
            format!("//{path}"),
            format!("/{wrong}/{path}"),
            format!("/{}/{path}", &token[1..]),
            format!("/{}/{path}", token.to_uppercase().replace(char::is_numeric, "X")),
            format!("/{path}?token={token}"),
            "/".to_string(),
            String::new(),
        ] {
            f.assert_forbidden(&format!("GET {target} HTTP/1.1\r\nHost: {}\r\n\r\n", f.host()));
        }
    }

    #[test]
    fn every_launch_has_its_own_token() {
        let (first, second) = (fixture("launch_a", 1), fixture("launch_b", 1));
        assert_ne!(first.token(), second.token());
    }

    #[test]
    fn refuses_paths_that_are_not_authorized_and_parent_segments() {
        let f = fixture("paths", 10);
        let folder = f.dir.file_name().unwrap();
        let file = f.allowed.file_name().unwrap();
        let encoded = f.target(&f.allowed);
        let encoded_file = encoded.rsplit("%2F").next().unwrap();

        for target in [
            f.target(&f.dir.join("private.wav")),
            f.target(Path::new("/etc/passwd")),
            f.target(&f.dir),
            // Leads to the authorized file, but not by its canonical path.
            f.target(&f.dir.join("..").join(folder).join(file)),
            format!("/{}/../{}/{encoded_file}", f.token(), f.token()),
            format!("/{}/", f.token()),
        ] {
            f.assert_forbidden(&format!("GET {target} HTTP/1.1\r\nHost: {}\r\n\r\n", f.host()));
        }
    }

    #[test]
    fn refuses_foreign_missing_or_repeated_hosts() {
        let f = fixture("host", 10);
        let target = f.target(&f.allowed);
        let host = f.host().to_string();
        let port = host.rsplit(':').next().unwrap();

        for headers in [
            String::new(),
            "Host: evil.example\r\n".to_string(),
            format!("Host: evil.example:{port}\r\n"),
            format!("Host: localhost:{port}\r\n"),
            "Host: 127.0.0.1\r\n".to_string(),
            format!("Host: {host}\r\nHost: evil.example\r\n"),
        ] {
            f.assert_forbidden(&format!("GET {target} HTTP/1.1\r\n{headers}\r\n"));
        }
        let (head, _) = f.send(&format!("GET {target} HTTP/1.1\r\nhost:{host}\r\n\r\n"));
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"));
    }

    #[test]
    fn only_get_is_supported() {
        let f = fixture("method", 10);
        let request = format!("POST {} HTTP/1.1\r\nHost: {}\r\n\r\n", f.target(&f.allowed), f.host());
        let (head, _) = f.send(&request);
        assert!(head.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"));
    }

    #[test]
    fn serves_file_names_that_are_not_utf8() {
        let f = fixture("bytes", 10);
        let odd = f.dir.join(OsString::from_vec(b"caf\xE9.wav".to_vec()));
        fs::write(&odd, b"odd").unwrap();
        let expected = odd.clone();
        let server = LocalMediaServer::start(ORIGIN.to_string(), move |path| path == expected).unwrap();
        let f = Fixture { dir: f.dir.clone(), allowed: odd, server };
        assert_eq!(f.get(&f.target(&f.allowed), "").1, b"odd");
    }

    #[test]
    fn redacted_text_keeps_the_path_without_the_token() {
        let f = fixture("redact", 1);
        let json = format!("[{{\"src\":\"{}\"}}]", f.server.url_for(Path::new("/a.mp3")));
        assert_eq!(f.server.redact(&json), "[{\"src\":\"mplay3r://localhost/%2Fa%2Emp3\"}]");
    }

    #[test]
    fn idle_connections_are_limited_in_number_and_in_time() {
        let f = fixture("idle", 10);
        let target = f.target(&f.allowed);
        let idle: Vec<TcpStream> = (0..MAX_CONNECTIONS)
            .map(|_| {
                let mut socket = TcpStream::connect(f.host()).unwrap();
                socket.write_all(b"GET / HTTP/1.1\r\n").unwrap();
                socket
            })
            .collect();

        // One more is closed at once, without an answer. Closing may also surface as a reset.
        let mut extra = TcpStream::connect(f.host()).unwrap();
        extra.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let answer = extra.read(&mut [0u8; 16]);
        assert!(
            matches!(&answer, Ok(0)) || answer.is_err_and(|e| e.kind() == io::ErrorKind::ConnectionReset)
        );

        // The idle ones are dropped at the deadline, which makes room again.
        for mut socket in idle {
            socket.set_read_timeout(Some(REQUEST_TIMEOUT * 3)).unwrap();
            assert_eq!(socket.read(&mut [0u8; 16]).unwrap(), 0);
        }
        thread::sleep(Duration::from_millis(200));
        assert!(f.get(&target, "").0.starts_with("HTTP/1.1 200 OK\r\n"));
    }
}
