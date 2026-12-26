//! Zero-dependency `/proc` CPU & memory sampler for Linux MGU (with clean macOS/host fallback).
//!
//! 1:1 port of `apps/cluster_metrics/perf_sampler.js`:
//! - Machine-normalized CPU percentages (entire machine = 100%).
//! - Reads numeric counters from `<proc_root>/stat`, `meminfo`, `loadavg`, `self/stat`, `self/status`,
//!   scans for `cluster-render` / `waze-on-cluster`, and reads `/run/cluster-render/counters.txt`.
//! - Works with synthetic `<proc_root>` directories in offline unit tests on macOS and Linux.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::types::PerfSnapshot;

pub const DEFAULT_PROC_ROOT: &str = "/proc";
pub const DEFAULT_CR_COUNTERS_PATH: &str = "/run/cluster-render/counters.txt";

#[derive(Debug, Clone)]
struct TaskSample {
    name: String,
    id: String,
    ticks: u64,
}

#[derive(Debug, Clone, Copy)]
struct CrCounters {
    bytes: u64,
    frames: u64,
    holds: u64,
}

#[derive(Debug, Clone)]
struct PrevProcState {
    now_ms: u64,
    cores: u32,
    total: u64,
    idle: u64,
    wait: u64,
    scan_ms: u64,
    tasks: BTreeMap<String, TaskSample>,
    cr_counters: Option<CrCounters>,
}

#[derive(Debug, Clone)]
pub struct PerfSampler {
    proc_root: PathBuf,
    counters_path: PathBuf,
    prev: Option<PrevProcState>,
    last_sample_ms: u64,
    last_snapshot: PerfSnapshot,
}

impl Default for PerfSampler {
    fn default() -> Self {
        Self::new(
            PathBuf::from(DEFAULT_PROC_ROOT),
            PathBuf::from(DEFAULT_CR_COUNTERS_PATH),
        )
    }
}

fn read_text(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

fn parse_task_stat(stat: &str) -> Option<TaskSample> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let pid = stat[..open].trim();
    let name = stat[open + 1..close].to_string();
    let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    if rest.len() <= 19 {
        return None;
    }
    let utime: u64 = rest[11].parse().ok()?;
    let stime: u64 = rest[12].parse().ok()?;
    let start_time = rest[19];
    Some(TaskSample {
        name,
        id: format!("{pid}:{start_time}"),
        ticks: utime.saturating_add(stime),
    })
}

fn parse_status_kb(status: &str, key: &str) -> Option<u64> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix(key) {
            let num = rest.split_whitespace().next()?;
            return num.parse::<u64>().ok();
        }
    }
    None
}

fn parse_cr_counters(text: &str) -> Option<CrCounters> {
    // Matches: upload: bytes=123 frames=45 holds=0
    let idx = text.find("upload:")?;
    let tail = &text[idx + "upload:".len()..];
    let mut bytes = None;
    let mut frames = None;
    let mut holds = None;
    for tok in tail.split_whitespace() {
        if let Some(v) = tok.strip_prefix("bytes=") {
            bytes = v.parse::<u64>().ok();
        } else if let Some(v) = tok.strip_prefix("frames=") {
            frames = v.parse::<u64>().ok();
        } else if let Some(v) = tok.strip_prefix("holds=") {
            holds = v.parse::<u64>().ok();
        }
    }
    Some(CrCounters {
        bytes: bytes?,
        frames: frames?,
        holds: holds?,
    })
}

fn host_fallback_rss_kb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 && usage.ru_maxrss > 0 {
                // macOS ru_maxrss is in bytes.
                return Some((usage.ru_maxrss as u64) / 1024);
            }
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

impl PerfSampler {
    pub fn new(proc_root: PathBuf, counters_path: PathBuf) -> Self {
        Self {
            proc_root,
            counters_path,
            prev: None,
            last_sample_ms: 0,
            last_snapshot: PerfSnapshot::default(),
        }
    }

    /// Sample `/proc` (throttled to ~900ms unless `force` is true) and return `PerfSnapshot`.
    pub fn sample(&mut self, now_ms: u64, force: bool) -> PerfSnapshot {
        if !force
            && self.last_sample_ms > 0
            && now_ms >= self.last_sample_ms
            && now_ms - self.last_sample_ms < 900
        {
            return self.last_snapshot.clone();
        }
        self.last_sample_ms = now_ms;

        let status_txt = read_text(&self.proc_root.join("self/status"));
        let rss_kb = status_txt
            .as_deref()
            .and_then(|s| parse_status_kb(s, "VmRSS:"))
            .or_else(host_fallback_rss_kb);
        let peak_rss_kb = status_txt
            .as_deref()
            .and_then(|s| parse_status_kb(s, "VmHWM:"))
            .or(rss_kb);
        let threads = status_txt
            .as_deref()
            .and_then(|s| parse_status_kb(s, "Threads:"))
            .and_then(|n| u32::try_from(n).ok());

        let Some(stat_txt) = read_text(&self.proc_root.join("stat")) else {
            let summary = rss_kb
                .map(|kb| format!("Daemon {:.1} MB", kb as f64 / 1024.0))
                .unwrap_or_else(|| "--".to_string());
            self.last_snapshot = PerfSnapshot {
                cpu_pct: None,
                rss_kb,
                peak_rss_kb,
                threads,
                summary,
            };
            return self.last_snapshot.clone();
        };

        let mut cpu_counts: Option<Vec<u64>> = None;
        let mut cores: u32 = 0;
        for line in stat_txt.lines() {
            if let Some(rest) = line.strip_prefix("cpu ") {
                let vals: Vec<u64> = rest
                    .split_whitespace()
                    .take(8)
                    .filter_map(|t| t.parse::<u64>().ok())
                    .collect();
                if vals.len() >= 5 {
                    cpu_counts = Some(vals);
                }
            } else if line.starts_with("cpu")
                && line
                    .as_bytes()
                    .get(3)
                    .map(|b| b.is_ascii_digit())
                    .unwrap_or(false)
            {
                cores += 1;
            }
        }
        let Some(counts) = cpu_counts else {
            return self.last_snapshot.clone();
        };

        let total: u64 = counts.iter().copied().sum();
        let idle = counts[3];
        let wait = counts[4];

        let mut tasks: BTreeMap<String, TaskSample> = BTreeMap::new();
        if let Some(self_stat) = read_text(&self.proc_root.join("self/stat")) {
            if let Some(t) = parse_task_stat(&self_stat) {
                tasks.insert("daemon".to_string(), t);
            }
        }

        let matches_proc = |key: &str, name: &str| -> bool {
            match key {
                "render" => name == "cluster-render" || name == "cluster-render-",
                "map" => name == "waze-on-cluster",
                _ => false,
            }
        };

        let mut need_scan = match &self.prev {
            None => true,
            Some(p) => now_ms < p.scan_ms || now_ms.saturating_sub(p.scan_ms) >= 30_000,
        };
        let mut scan_ms = if need_scan {
            now_ms
        } else {
            self.prev.as_ref().map(|p| p.scan_ms).unwrap_or(now_ms)
        };

        if let Some(prev) = &self.prev {
            for key in ["render", "map"] {
                if let Some(old) = prev.tasks.get(key) {
                    if let Some(pid) = old.id.split(':').next() {
                        if let Some(s) = read_text(&self.proc_root.join(pid).join("stat")) {
                            if let Some(p) = parse_task_stat(&s) {
                                if matches_proc(key, &p.name) {
                                    tasks.insert(key.to_string(), p);
                                    continue;
                                }
                            }
                        }
                    }
                    need_scan = true;
                }
            }
        }

        if need_scan && (!tasks.contains_key("render") || !tasks.contains_key("map")) {
            scan_ms = now_ms;
            if let Ok(entries) = fs::read_dir(&self.proc_root) {
                for ent in entries.flatten() {
                    if tasks.contains_key("render") && tasks.contains_key("map") {
                        break;
                    }
                    let fname = ent.file_name();
                    let Some(pid_str) = fname.to_str() else {
                        continue;
                    };
                    if !pid_str.bytes().all(|b| b.is_ascii_digit()) {
                        continue;
                    }
                    let Some(comm) = read_text(&ent.path().join("comm")) else {
                        continue;
                    };
                    let comm = comm.trim();
                    for key in ["render", "map"] {
                        if !tasks.contains_key(key) && matches_proc(key, comm) {
                            if let Some(s) = read_text(&ent.path().join("stat")) {
                                if let Some(p) = parse_task_stat(&s) {
                                    if p.name == comm {
                                        tasks.insert(key.to_string(), p);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let cr_counters = read_text(&self.counters_path).and_then(|t| parse_cr_counters(&t));
        let avail_mb = read_text(&self.proc_root.join("meminfo"))
            .and_then(|m| parse_status_kb(&m, "MemAvailable:"))
            .map(|kb| (kb as f64 / 1024.0).round() as u64);
        let load1 = read_text(&self.proc_root.join("loadavg"))
            .and_then(|l| l.split_whitespace().next()?.parse::<f32>().ok());

        let mut daemon_cpu_pct = None;
        let mut render_cpu_pct = None;
        let mut map_cpu_pct = None;
        let mut sys_busy_pct = None;
        let mut cr_upload_str = None;

        if let Some(prev) = &self.prev {
            if total > prev.total && prev.cores == cores && now_ms > prev.now_ms {
                let dt = (total - prev.total) as f64;
                let pct = |n: u64| -> f32 { (((n as f64) * 1000.0 / dt).round() / 10.0) as f32 };
                if wait >= prev.wait && idle >= prev.idle {
                    let dw = wait - prev.wait;
                    let di = idle - prev.idle;
                    if dw + di <= total - prev.total {
                        sys_busy_pct = Some(pct((total - prev.total) - di - dw));
                    }
                }
                for (key, target) in [
                    ("daemon", &mut daemon_cpu_pct),
                    ("render", &mut render_cpu_pct),
                    ("map", &mut map_cpu_pct),
                ] {
                    if let (Some(cur), Some(old)) = (tasks.get(key), prev.tasks.get(key)) {
                        if cur.id == old.id && cur.ticks >= old.ticks {
                            *target = Some(pct(cur.ticks - old.ticks));
                        }
                    }
                }
            }
            if let (Some(cur_c), Some(prev_c)) = (cr_counters, prev.cr_counters) {
                let dt_s = (now_ms.saturating_sub(prev.now_ms)) as f64 / 1000.0;
                if dt_s > 0.0
                    && cur_c.bytes >= prev_c.bytes
                    && cur_c.frames >= prev_c.frames
                    && cur_c.holds >= prev_c.holds
                {
                    let kb_s = ((cur_c.bytes - prev_c.bytes) as f64 / 1024.0) / dt_s;
                    let holds_delta = cur_c.holds - prev_c.holds;
                    cr_upload_str = Some(if holds_delta > 0 {
                        format!("UL {kb_s:.1} KB/s (holds +{holds_delta})")
                    } else {
                        format!("UL {kb_s:.1} KB/s")
                    });
                }
            }
        }

        self.prev = Some(PrevProcState {
            now_ms,
            cores,
            total,
            idle,
            wait,
            scan_ms,
            tasks,
            cr_counters,
        });

        let mut parts = Vec::new();
        if let Some(kb) = rss_kb {
            let mb = (kb as f64 / 1024.0).round() as u64;
            let hwm = peak_rss_kb
                .map(|p| format!(" / Peak {} MB", (p as f64 / 1024.0).round() as u64))
                .unwrap_or_default();
            parts.push(format!("Daemon {mb} MB{hwm}"));
        }
        let mut cpu_parts = Vec::new();
        if let Some(c) = daemon_cpu_pct {
            cpu_parts.push(format!("Daemon {c:.1}%"));
        }
        if let Some(c) = render_cpu_pct {
            cpu_parts.push(format!("Render {c:.1}%"));
        }
        if let Some(c) = map_cpu_pct {
            cpu_parts.push(format!("Map {c:.1}%"));
        }
        if !cpu_parts.is_empty() {
            parts.push(format!("CPU {}", cpu_parts.join(" ")));
        }
        if let Some(b) = sys_busy_pct {
            parts.push(format!("Sys {b:.1}%"));
        }
        if let Some(av) = avail_mb {
            parts.push(format!("Free {av} MB"));
        }
        if let Some(l1) = load1 {
            parts.push(format!("Load {l1:.2}"));
        }
        if let Some(ul) = cr_upload_str {
            parts.push(ul);
        }

        self.last_snapshot = PerfSnapshot {
            cpu_pct: daemon_cpu_pct,
            rss_kb,
            peak_rss_kb,
            threads,
            summary: if parts.is_empty() {
                "--".to_string()
            } else {
                parts.join(" | ")
            },
        };
        self.last_snapshot.clone()
    }
}
