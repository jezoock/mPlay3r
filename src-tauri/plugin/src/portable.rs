use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Resolves whether mPlay3r is running in portable mode and returns its data directory.
///
/// Portable mode activates automatically when:
/// - `MPLAY3R_PORTABLE=1` is set in the environment, OR
/// - a `portable.flag` file exists next to the executable, OR
/// - a `data/` directory already exists next to the executable.
pub fn resolve_data_dir(exe_dir: Option<&Path>, fallback_config_dir: Option<&Path>) -> (bool, PathBuf) {
    if let Some(dir) = exe_dir {
        let env_portable = std::env::var("MPLAY3R_PORTABLE")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        let flag_exists = dir.join("portable.flag").exists();
        let data_dir = dir.join("data");
        if env_portable || flag_exists || data_dir.is_dir() {
            return (true, data_dir);
        }
    }

    let config = fallback_config_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("mplay3r-data"));
    (false, config)
}

pub fn read_state_file(data_dir: &Path) -> Option<String> {
    fs::read_to_string(data_dir.join("state.json")).ok()
}

pub fn write_state_file(data_dir: &Path, json: &str) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    replace_file(&data_dir.join("state.json"), |file| file.write_all(json.as_bytes()))
        .map_err(|e| e.to_string())
}

/// Replaces `target` in one step: an interruption leaves either the old or the new content, never a mix.
fn replace_file(target: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    // Same folder as the target, because a rename is only atomic within one filesystem.
    let temp = target.with_extension(format!("{}.tmp", std::process::id()));
    let result = File::create(&temp)
        .and_then(|mut file| {
            write(&mut file)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, target));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("mplay3r_{prefix}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_portable_mode_via_flag_file() {
        let exe_dir = temp_dir("portable_flag");
        let cfg_dir = temp_dir("fallback_cfg");
        fs::write(exe_dir.join("portable.flag"), "").unwrap();

        let (portable, resolved) = resolve_data_dir(Some(&exe_dir), Some(&cfg_dir));
        assert!(portable);
        assert_eq!(resolved, exe_dir.join("data"));

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&cfg_dir);
    }

    #[test]
    fn detects_portable_mode_via_existing_data_dir() {
        let exe_dir = temp_dir("portable_data_dir");
        let cfg_dir = temp_dir("fallback_cfg_2");
        let existing_data = exe_dir.join("data");
        fs::create_dir_all(&existing_data).unwrap();

        let (portable, resolved) = resolve_data_dir(Some(&exe_dir), Some(&cfg_dir));
        assert!(portable);
        assert_eq!(resolved, existing_data);

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&cfg_dir);
    }

    #[test]
    fn falls_back_to_os_config_dir_when_installed() {
        let exe_dir = temp_dir("installed_exe");
        let cfg_dir = temp_dir("installed_cfg");

        let (portable, resolved) = resolve_data_dir(Some(&exe_dir), Some(&cfg_dir));
        assert!(!portable);
        assert_eq!(resolved, cfg_dir);

        write_state_file(&resolved, r#"{"volume":0.8}"#).unwrap();
        assert_eq!(read_state_file(&resolved).as_deref(), Some(r#"{"volume":0.8}"#));

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&cfg_dir);
    }

    #[test]
    fn interrupted_write_keeps_the_previous_state_readable() {
        let dir = temp_dir("interrupted_state");
        write_state_file(&dir, r#"{"volume":0.8}"#).unwrap();

        let interrupted = replace_file(&dir.join("state.json"), |file| {
            file.write_all(br#"{"vol"#)?;
            Err(io::Error::other("disk full"))
        });

        assert!(interrupted.is_err());
        assert_eq!(read_state_file(&dir).as_deref(), Some(r#"{"volume":0.8}"#));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "temporary file left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn readers_never_observe_a_partially_written_state() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = temp_dir("atomic_state");
        let states: Vec<String> = ["a", "b"].iter().map(|c| c.repeat(4 * 1024 * 1024)).collect();
        write_state_file(&dir, &states[0]).unwrap();

        // Whatever a reader sees is what an interruption at that instant would leave on disk.
        let done = Arc::new(AtomicBool::new(false));
        let reader = {
            let (dir, done, states) = (dir.clone(), Arc::clone(&done), states.clone());
            std::thread::spawn(move || {
                let mut torn = 0;
                while !done.load(Ordering::SeqCst) {
                    match read_state_file(&dir) {
                        Some(json) if states.contains(&json) => {}
                        _ => torn += 1,
                    }
                }
                torn
            })
        };
        for i in 0..40 {
            write_state_file(&dir, &states[i % 2]).unwrap();
        }
        done.store(true, Ordering::SeqCst);
        let torn = reader.join().unwrap();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(torn, 0, "reads that saw a missing or truncated state");
    }
}
