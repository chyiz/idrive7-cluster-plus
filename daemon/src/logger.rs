use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::types::{LogFileInfo, LogsInfo};

pub const LOG_MAIN_FILE: &str = "cluster_plus.log";
pub const LOG_ROTATED_FILE: &str = "cluster_plus.log.1";
pub const LOG_HUD_ALERTS_FILE: &str = "hud-alerts.jsonl";
pub const LOG_BRAKE_PROBE_FILE: &str = "brake-probe.log";

pub const LOG_CANDIDATES: &[&str] = &[
    LOG_MAIN_FILE,
    LOG_ROTATED_FILE,
    LOG_HUD_ALERTS_FILE,
    LOG_BRAKE_PROBE_FILE,
];

pub const DEFAULT_MAX_LOG_BYTES: u64 = 256 * 1024;
pub const DEFAULT_TAIL_BYTES: usize = 48 * 1024;

/// Structured rotating file logger writing to `<data_dir>/cluster_plus.log` (+ `.1`),
/// `hud-alerts.jsonl`, and `brake-probe.log` with `0640` permissions (group-readable by
/// `tm_oap_app` when the directory carries setgid `tm_oap_app` or matching group).
pub struct DaemonLogger {
    mu: Mutex<LoggerInner>,
    verbose: AtomicBool,
    mirror_stderr: AtomicBool,
}

struct LoggerInner {
    data_dir: Option<PathBuf>,
    max_bytes: u64,
    group_gid: Option<u32>,
}

impl DaemonLogger {
    /// Create a logger backed by `data_dir` (creating it if needed).
    pub fn new(data_dir: Option<PathBuf>, verbose: bool) -> Self {
        Self::with_max_bytes(data_dir, verbose, DEFAULT_MAX_LOG_BYTES)
    }

    pub fn with_max_bytes(data_dir: Option<PathBuf>, verbose: bool, max_bytes: u64) -> Self {
        if let Some(ref dir) = data_dir {
            let _ = fs::create_dir_all(dir);
        }
        Self {
            mu: Mutex::new(LoggerInner {
                data_dir,
                max_bytes: max_bytes.max(1024),
                group_gid: lookup_group_gid("tm_oap_app"),
            }),
            verbose: AtomicBool::new(verbose),
            mirror_stderr: AtomicBool::new(true),
        }
    }

    pub fn set_verbose(&self, on: bool) {
        self.verbose.store(on, Ordering::Relaxed);
    }

    pub fn is_verbose(&self) -> bool {
        self.verbose.load(Ordering::Relaxed)
    }

    pub fn set_mirror_stderr(&self, on: bool) {
        self.mirror_stderr.store(on, Ordering::Relaxed);
    }

    pub fn data_dir(&self) -> Option<PathBuf> {
        self.mu.lock().ok().and_then(|g| g.data_dir.clone())
    }

    pub fn info(&self, msg: &str) {
        self.emit("INFO", msg);
    }

    pub fn warn(&self, msg: &str) {
        self.emit("WARN", msg);
    }

    pub fn error(&self, msg: &str) {
        self.emit("ERROR", msg);
    }

    pub fn debug(&self, msg: &str) {
        if self.verbose.load(Ordering::Relaxed) {
            self.emit("DEBUG", msg);
        }
    }

    fn emit(&self, level: &str, msg: &str) {
        let ts = format_utc_now();
        let clean = msg.replace(['\r', '\n'], " ");
        let line = format!("{ts} {level} {clean}\n");

        if self.mirror_stderr.load(Ordering::Relaxed) {
            let _ = std::io::stderr().write_all(format!("[{level}] {clean}\n").as_bytes());
        }

        let guard = match self.mu.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let Some(ref dir) = guard.data_dir else {
            return;
        };
        let path = dir.join(LOG_MAIN_FILE);
        append_rotating_line(&path, line.as_bytes(), guard.max_bytes, guard.group_gid);
    }

    /// Append one JSON line to `hud-alerts.jsonl` (with bounded rotation).
    pub fn append_hud_alert_jsonl(&self, json_line: &str) {
        let guard = match self.mu.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let Some(ref dir) = guard.data_dir else {
            return;
        };
        let path = dir.join(LOG_HUD_ALERTS_FILE);
        let mut buf = Vec::with_capacity(json_line.len() + 1);
        buf.extend_from_slice(json_line.trim_end_matches(&['\r', '\n'][..]).as_bytes());
        buf.push(b'\n');
        append_rotating_line(&path, &buf, guard.max_bytes, guard.group_gid);
    }

    /// Write or append a brake/HUD probe sample line to `brake-probe.log`.
    pub fn append_brake_probe(&self, line: &str) -> Option<PathBuf> {
        let guard = self.mu.lock().ok()?;
        let dir = guard.data_dir.as_ref()?;
        let path = dir.join(LOG_BRAKE_PROBE_FILE);
        let mut buf = Vec::with_capacity(line.len() + 1);
        buf.extend_from_slice(line.trim_end_matches(&['\r', '\n'][..]).as_bytes());
        buf.push(b'\n');
        append_rotating_line(&path, &buf, guard.max_bytes * 2, guard.group_gid);
        Some(path)
    }

    /// Reset `brake-probe.log` for a fresh 30s recording session and return its path.
    pub fn reset_brake_probe(&self, header: &str) -> Option<PathBuf> {
        let guard = self.mu.lock().ok()?;
        let dir = guard.data_dir.as_ref()?;
        let _ = fs::create_dir_all(dir);
        let path = dir.join(LOG_BRAKE_PROBE_FILE);
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
        {
            let _ = f.write_all(header.as_bytes());
            if !header.ends_with('\n') {
                let _ = f.write_all(b"\n");
            }
            apply_log_permissions(&path, guard.group_gid);
        }
        Some(path)
    }

    /// Read up to `max_bytes` from the tail of `cluster_plus.log.1` + `cluster_plus.log`.
    pub fn read_tail(&self, max_bytes: usize) -> String {
        let cap = if max_bytes == 0 {
            DEFAULT_TAIL_BYTES
        } else {
            max_bytes
        };
        let dir = match self.mu.lock().ok().and_then(|g| g.data_dir.clone()) {
            Some(d) => d,
            None => return String::new(),
        };
        let mut combined = Vec::new();
        if let Ok(prev) = fs::read(dir.join(LOG_ROTATED_FILE)) {
            combined.extend_from_slice(&prev);
        }
        if let Ok(cur) = fs::read(dir.join(LOG_MAIN_FILE)) {
            combined.extend_from_slice(&cur);
        }
        if combined.len() <= cap {
            return String::from_utf8_lossy(&combined).into_owned();
        }
        let tail = &combined[combined.len() - cap..];
        if let Some(pos) = tail.iter().position(|&b| b == b'\n') {
            String::from_utf8_lossy(&tail[pos + 1..]).into_owned()
        } else {
            String::from_utf8_lossy(tail).into_owned()
        }
    }

    /// Scan `data_dir` for exportable Cluster+ log files (`get_logs` IPC op).
    pub fn collect_logs(&self) -> LogsInfo {
        let dir = self.data_dir();
        collect_log_files(dir.as_deref())
    }
}

/// Scan `data_dir` for the canonical Cluster+ log files.
pub fn collect_log_files(data_dir: Option<&Path>) -> LogsInfo {
    let dir_str = data_dir
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let primary_path = match data_dir {
        Some(d) => d.join(LOG_MAIN_FILE).to_string_lossy().into_owned(),
        None => LOG_MAIN_FILE.to_string(),
    };
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    if let Some(d) = data_dir {
        for &name in LOG_CANDIDATES {
            let full = d.join(name);
            if let Ok(meta) = fs::metadata(&full) {
                if meta.is_file() && meta.len() > 0 {
                    total_bytes = total_bytes.saturating_add(meta.len());
                    files.push(LogFileInfo {
                        name: name.to_string(),
                        path: full.to_string_lossy().into_owned(),
                        size: meta.len(),
                        mime_type: "text/plain".to_string(),
                    });
                }
            }
        }
    }
    LogsInfo {
        data_dir: dir_str,
        primary_path,
        files,
        total_bytes,
    }
}

fn append_rotating_line(path: &Path, bytes: &[u8], max_bytes: u64, group_gid: Option<u32>) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(path) {
        if meta.len().saturating_add(bytes.len() as u64) > max_bytes && meta.len() > 0 {
            let rotated = PathBuf::from(format!("{}.1", path.display()));
            let _ = fs::rename(path, &rotated);
            apply_log_permissions(&rotated, group_gid);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(bytes);
        apply_log_permissions(path, group_gid);
    }
}

pub(crate) fn apply_log_permissions(path: &Path, group_gid: Option<u32>) {
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o640));
    if let Some(gid) = group_gid {
        chgrp_best_effort(path, gid);
    }
}

pub(crate) fn lookup_group_gid(group_name: &str) -> Option<u32> {
    let c_name = std::ffi::CString::new(group_name).ok()?;
    let mut grp: libc::group = unsafe { std::mem::zeroed() };
    let mut buf = vec![0u8; 4096];
    let mut result: *mut libc::group = std::ptr::null_mut();
    let rc = unsafe {
        libc::getgrnam_r(
            c_name.as_ptr(),
            &mut grp,
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len(),
            &mut result,
        )
    };
    if rc == 0 && !result.is_null() {
        Some(grp.gr_gid)
    } else {
        None
    }
}

pub(crate) fn chgrp_best_effort(path: &Path, gid: u32) {
    use std::os::unix::ffi::OsStrExt;
    if let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) {
        // uid = !0 leaves file owner unchanged and updates group only (permitted
        // for unprivileged processes that belong to the target supplementary group).
        unsafe {
            let _ = libc::chown(c_path.as_ptr(), !0 as libc::uid_t, gid as libc::gid_t);
        }
    }
}

/// Format current UTC wall clock as `YYYY-MM-DDTHH:MM:SSZ` without pulling in `chrono`.
pub fn format_utc_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_secs(secs)
}

pub fn format_utc_secs(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant civil-from-days algorithm (Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_logger_{}_{}_{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn utc_formatting_matches_known_epochs() {
        assert_eq!(format_utc_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_secs(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(format_utc_secs(1_735_689_600), "2025-01-01T00:00:00Z");
    }

    #[test]
    fn rotates_log_and_collects_all_candidates() {
        let dir = temp_dir("rotate");
        let logger = DaemonLogger::with_max_bytes(Some(dir.clone()), false, 1024);
        logger.set_mirror_stderr(false);

        for i in 0..40 {
            logger.info(&format!("line {i:03} padding-0123456789-abcdefghij"));
        }
        logger.debug("should-not-appear-when-not-verbose");
        logger.set_verbose(true);
        logger.debug("verbose-marker-ok");
        logger.append_hud_alert_jsonl(r#"{"icon":"camera","dist":150}"#);
        logger.reset_brake_probe("# probe header");
        logger.append_brake_probe("t=100 bar=12.4");

        let main_path = dir.join(LOG_MAIN_FILE);
        let rot_path = dir.join(LOG_ROTATED_FILE);
        assert!(main_path.exists());
        assert!(rot_path.exists());

        let mode = fs::metadata(&main_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o640);

        let tail = logger.read_tail(64 * 1024);
        assert!(tail.contains("verbose-marker-ok"));
        assert!(!tail.contains("should-not-appear-when-not-verbose"));

        let info = logger.collect_logs();
        assert_eq!(info.files.len(), 4);
        assert!(info.total_bytes > 0);
        let names: Vec<&str> = info.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                LOG_MAIN_FILE,
                LOG_ROTATED_FILE,
                LOG_HUD_ALERTS_FILE,
                LOG_BRAKE_PROBE_FILE
            ]
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
