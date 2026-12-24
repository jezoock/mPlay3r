//! Paths which lead to another computer, on Windows.
//!
//! Only looking at `\\server\share\a.mp3` makes Windows connect to this server, and prove to it who the user is: the server
//! can then try to guess the password. The page and the playlists may contain any path, so theirs are checked as text first,
//! and such a path reaches the disk only once the user has chosen the file, or agreed to its server.

use crate::path_for_js;
use std::path::Path;

/// Whether looking at `path` may contact another computer. Every form other than a drive (`C:\a.mp3`, or a network drive that
/// the user has connected) or a relative path is suspected, as Windows has several ways to write a network path.
pub fn is_remote(path: &str) -> bool {
    cfg!(windows) && may_leave(path)
}

/// Same as [`is_remote`] on every system: the text of a path is all that matters.
fn may_leave(path: &str) -> bool {
    let is_drive = |path: &str| matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    path.starts_with(['\\', '/']) && !path.strip_prefix(r"\\?\").is_some_and(is_drive)
}

/// The computer in `\\server\share\a.mp3`, or `None` for another form: nothing says where that one leads.
pub fn server_of(path: &str) -> Option<String> {
    let path = path_for_js(Path::new(path)).replace('/', r"\");
    let server = path.strip_prefix(r"\\")?.split('\\').next()?;
    let is_name = !server.is_empty() && !["?", "."].contains(&server);
    is_name.then(|| server.to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_way_to_write_a_network_path_is_suspected() {
        for path in [
            r"\\nas\music\a.mp3",
            "//nas/music/a.mp3",
            r"\/nas\music\a.mp3",
            r"\\nas@SSL@443\DavWWWRoot\a.mp3",
            r"\\?\UNC\nas\music\a.mp3",
            r"\\?\GLOBALROOT\Device\Mup\nas\music\a.mp3",
            r"\\.\UNC\nas\music\a.mp3",
            r"\??\UNC\nas\music\a.mp3",
            "//?/UNC/nas/music/a.mp3",
            "//?/C:/a.mp3",
        ] {
            assert!(may_leave(path), "{path}");
        }
        for path in [r"C:\Music\a.mp3", "c:/Music/a.mp3", r"\\?\C:\Music\a.mp3", "a.mp3", r"..\a.mp3", ""] {
            assert!(!may_leave(path), "{path}");
        }
        assert_eq!(is_remote(r"\\nas\music\a.mp3"), cfg!(windows));
        assert!(!is_remote(r"C:\Music\a.mp3"));
    }

    #[test]
    fn the_server_is_named_only_when_it_is_certain() {
        for path in [r"\\NAS\music\a.mp3", "//nas/music/a.mp3", r"\\?\UNC\nas\music\a.mp3", r"\\nas"] {
            assert_eq!(server_of(path).as_deref(), Some("nas"), "{path}");
        }
        for path in [r"\\.\UNC\nas\music", r"\??\UNC\nas\music", "//?/UNC/nas/music", r"\\\nas\music", r"C:\a.mp3", r"\a.mp3"] {
            assert_eq!(server_of(path), None, "{path}");
        }
    }
}
