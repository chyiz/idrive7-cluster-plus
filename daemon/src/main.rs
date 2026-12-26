use std::env;
use std::path::PathBuf;
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use cluster_plusd::config::{
    BackdropCalibrationStore, Settings, SettingsStore, BACKDROP_CAL_MIRROR_PATH,
};
use cluster_plusd::domain::DomainRuntime;
use cluster_plusd::ipc::{DaemonControlState, IpcActionHooks, IpcServer};
use cluster_plusd::logger::DaemonLogger;
use cluster_plusd::migrate::{migrate_from_oap_if_needed, DEFAULT_OAP_ROOT};
use cluster_plusd::peercred::PeerAuthPolicy;
use cluster_plusd::profiles::DriverProfileStore;
use cluster_plusd::render::NativeRenderer;
use cluster_plusd::{
    DAEMON_VERSION, DEFAULT_CONTROL_SOCK, DEFAULT_DATA_DIR, DEFAULT_RENDER_SOCK,
};

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_signal(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

struct CliArgs {
    data_dir: PathBuf,
    control_sock: PathBuf,
    render_sock: PathBuf,
    oap_root: PathBuf,
    no_migrate: bool,
    verbose: bool,
    show_version: bool,
}

impl CliArgs {
    fn parse() -> Result<Self, String> {
        let mut args = Self {
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            control_sock: PathBuf::from(DEFAULT_CONTROL_SOCK),
            render_sock: PathBuf::from(DEFAULT_RENDER_SOCK),
            oap_root: PathBuf::from(DEFAULT_OAP_ROOT),
            no_migrate: false,
            verbose: false,
            show_version: false,
        };
        let mut it = env::args().skip(1);
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--data-dir" => {
                    let val = it.next().ok_or("--data-dir requires a path")?;
                    args.data_dir = PathBuf::from(val);
                }
                "--control-sock" => {
                    let val = it.next().ok_or("--control-sock requires a path")?;
                    args.control_sock = PathBuf::from(val);
                }
                "--render-sock" => {
                    let val = it.next().ok_or("--render-sock requires a path")?;
                    args.render_sock = PathBuf::from(val);
                }
                "--oap-root" => {
                    let val = it.next().ok_or("--oap-root requires a path")?;
                    args.oap_root = PathBuf::from(val);
                }
                "--no-migrate" => args.no_migrate = true,
                "--verbose" => args.verbose = true,
                "--version" | "-V" => args.show_version = true,
                "--help" | "-h" => {
                    eprintln!(
                        "cluster-plusd {DAEMON_VERSION}\n\
                         Usage: cluster-plusd [--data-dir PATH] [--control-sock PATH] \
                         [--render-sock PATH] [--oap-root PATH] [--no-migrate] [--verbose]"
                    );
                    process::exit(0);
                }
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        Ok(args)
    }
}

struct LoopWake {
    mu: Mutex<WakeState>,
    cv: Condvar,
}

struct WakeState {
    repaint: bool,
    demand_dirty: bool,
    diag_visible: bool,
    uds_trigger: bool,
    probe_req: Option<u32>,
}

impl LoopWake {
    fn new() -> Self {
        Self {
            mu: Mutex::new(WakeState {
                repaint: false,
                demand_dirty: false,
                diag_visible: false,
                uds_trigger: false,
                probe_req: None,
            }),
            cv: Condvar::new(),
        }
    }

    fn signal_repaint(&self) {
        if let Ok(mut g) = self.mu.lock() {
            g.repaint = true;
            self.cv.notify_all();
        }
    }

    fn wait_or_timeout(&self, dur: Duration) -> (bool, bool, bool, Option<u32>) {
        let mut g = self.mu.lock().unwrap();
        if !g.repaint && !g.demand_dirty && !g.uds_trigger && g.probe_req.is_none() {
            let (guard, _) = self.cv.wait_timeout(g, dur).unwrap();
            g = guard;
        }
        let demand_dirty = std::mem::take(&mut g.demand_dirty);
        let diag_visible = g.diag_visible;
        let uds_trigger = std::mem::take(&mut g.uds_trigger);
        let probe_req = g.probe_req.take();
        g.repaint = false;
        (demand_dirty, diag_visible, uds_trigger, probe_req)
    }
}

struct MainHooks {
    wake: Arc<LoopWake>,
    probe_path: String,
}

impl IpcActionHooks for MainHooks {
    fn on_settings_changed(&self, _settings: &Settings) {
        if let Ok(mut g) = self.wake.mu.lock() {
            g.demand_dirty = true;
            g.repaint = true;
            self.wake.cv.notify_all();
        }
    }

    fn on_ui_demand_changed(&self, diag_visible: bool, _cal_active: bool) {
        if let Ok(mut g) = self.wake.mu.lock() {
            g.diag_visible = diag_visible;
            g.demand_dirty = true;
            g.repaint = true;
            self.wake.cv.notify_all();
        }
    }

    fn on_repaint_requested(&self) {
        self.wake.signal_repaint();
    }

    fn on_trigger_uds_read(&self) -> bool {
        if let Ok(mut g) = self.wake.mu.lock() {
            g.uds_trigger = true;
            g.repaint = true;
            self.wake.cv.notify_all();
        }
        true
    }

    fn on_start_probe(&self, duration_sec: u32) -> (u32, String) {
        let clamped = duration_sec.clamp(5, 120);
        if let Ok(mut g) = self.wake.mu.lock() {
            g.probe_req = Some(clamped);
            g.repaint = true;
            self.wake.cv.notify_all();
        }
        (clamped, self.probe_path.clone())
    }
}

fn main() {
    let args = match CliArgs::parse() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("cluster-plusd: {msg}");
            process::exit(2);
        }
    };
    if args.show_version {
        println!("cluster-plusd {DAEMON_VERSION}");
        return;
    }

    unsafe {
        libc::signal(libc::SIGTERM, handle_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, handle_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    let logger = Arc::new(DaemonLogger::new(Some(args.data_dir.clone()), args.verbose));
    logger.info(&format!(
        "cluster-plusd v{DAEMON_VERSION} starting (data_dir={}, control_sock={})",
        args.data_dir.display(),
        args.control_sock.display()
    ));

    if !args.no_migrate {
        let _ = migrate_from_oap_if_needed(&args.data_dir, &args.oap_root, Some(&logger));
    }

    let settings = match SettingsStore::load(&args.data_dir, Some(&logger)) {
        Ok(s) => s,
        Err(err) => {
            logger.error(&format!("failed to load settings: {err}"));
            process::exit(1);
        }
    };
    let initial_settings = settings.snapshot();
    let profiles = DriverProfileStore::load(&args.data_dir, &initial_settings);
    let mirror = PathBuf::from(BACKDROP_CAL_MIRROR_PATH);
    let cal = BackdropCalibrationStore::load(&args.data_dir, Some(mirror));

    let wake = Arc::new(LoopWake::new());
    let probe_path = args
        .data_dir
        .join(cluster_plusd::logger::LOG_BRAKE_PROBE_FILE)
        .to_string_lossy()
        .into_owned();
    let hooks = Arc::new(MainHooks {
        wake: Arc::clone(&wake),
        probe_path,
    });
    let control = Arc::new(DaemonControlState::new(
        settings,
        profiles,
        cal,
        Arc::clone(&logger),
        hooks,
    ));

    let mut domain = DomainRuntime::new(&initial_settings, &args.data_dir, Arc::clone(&logger));
    let mut renderer =
        NativeRenderer::new(&args.data_dir, &args.render_sock, Arc::clone(&logger));

    // Seed initial demand, telemetry snapshot, and render summary BEFORE opening
    // control.sock so immediate startup `hello` / `subscribe_ui` never observes empty defaults.
    let boot_instant = Instant::now();
    domain.sync_demand(&initial_settings, false);
    let mut init_snap = domain.snapshot(&initial_settings, 0);
    control.overlay_interactive_state(&mut init_snap);
    let init_summary = renderer.render(&init_snap, &initial_settings, 0);
    let mut last_persisted_bc_step: Option<i64> = Some(init_snap.telemetry.media.bc_step);
    let mut last_demand_veh: Option<String> = Some(init_snap.profile.vehicle_type.clone());
    let mut last_demand_hud: Option<bool> =
        Some(initial_settings.force_hud || init_snap.profile.has_hud);
    let mut last_probe_active: bool = init_snap.telemetry.probe_remaining_sec > 0;
    let mut prev_lane_animating: bool = init_snap.telemetry.nav.lane_animating;
    control.publish_render_state(init_snap, init_summary);

    let ipc_server = match IpcServer::start(
        args.control_sock.clone(),
        Arc::clone(&control),
        PeerAuthPolicy::default_mgu(),
        Arc::clone(&logger),
    ) {
        Ok(s) => s,
        Err(err) => {
            logger.error(&format!("failed to start IPC server: {err}"));
            domain.stop();
            renderer.close();
            process::exit(1);
        }
    };

    let mut tick_count: u64 = 0;

    while !STOP_REQUESTED.load(Ordering::SeqCst) {
        let tick_wait = if prev_lane_animating {
            Duration::from_millis(50)
        } else {
            Duration::from_millis(250)
        };
        let (mut demand_dirty, diag_visible, uds_trigger, probe_req) =
            wake.wait_or_timeout(tick_wait);
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            break;
        }

        let now_ms = boot_instant.elapsed().as_millis() as u64;
        if let Some(pid) = domain.poll_driver_profile_change() {
            if control.apply_driver_profile_event(&pid) {
                demand_dirty = true;
            }
        }
        let cur_settings = control.settings_snapshot();
        if let Some(dur) = probe_req {
            let _ = domain.start_probe(dur, now_ms);
            demand_dirty = true;
        }
        if demand_dirty {
            domain.sync_demand(&cur_settings, diag_visible);
        }
        if uds_trigger {
            let _ = domain.trigger_uds_read();
        }

        tick_count = tick_count.wrapping_add(1);
        let mut snap = domain.snapshot(&cur_settings, now_ms);
        control.overlay_interactive_state(&mut snap);

        // Re-sync demand immediately when async vehicle/HUD detection or 30s probe state transitions.
        let cur_veh = snap.profile.vehicle_type.clone();
        let cur_hud = cur_settings.force_hud || snap.profile.has_hud;
        let cur_probe_active = snap.telemetry.probe_remaining_sec > 0;
        if last_demand_veh.as_deref() != Some(cur_veh.as_str())
            || last_demand_hud != Some(cur_hud)
            || last_probe_active != cur_probe_active
        {
            last_demand_veh = Some(cur_veh);
            last_demand_hud = Some(cur_hud);
            last_probe_active = cur_probe_active;
            domain.sync_demand(&cur_settings, diag_visible);
        }

        prev_lane_animating = snap.telemetry.nav.lane_animating;

        let parked_idle = !diag_visible
            && !snap.backdrop_cal.active
            && snap.position_guide.is_empty()
            && snap.preview_alerts.is_empty()
            && snap.preview_hud_nav_alert.is_none()
            && snap.telemetry.probe_remaining_sec == 0
            && !snap.telemetry.demo
            && snap.telemetry.stage.as_deref() == Some("P")
            && snap.telemetry.speed_kmh.unwrap_or(0.0) <= 0.5
            && snap.telemetry.rpm.unwrap_or(0.0) < 350.0
            && !snap.telemetry.charging.active;
        if parked_idle && (tick_count & 1) == 1 && !demand_dirty {
            continue;
        }

        let summary = renderer.render(&snap, &cur_settings, now_ms);

        // Persist last-used right widget page after left-stalk BC clicks.
        let cur_bc_step = snap.telemetry.media.bc_step;
        match last_persisted_bc_step {
            None => last_persisted_bc_step = Some(cur_bc_step),
            Some(prev) if prev != cur_bc_step => {
                last_persisted_bc_step = Some(cur_bc_step);
                if summary.panel_allowed {
                    if let Some(ref page) = summary.right_widget_page {
                        if is_persistable_right_widget(page) {
                            control.record_last_right_widget(page);
                        }
                    }
                }
            }
            _ => {}
        }

        control.publish_render_state(snap, summary);
    }

    logger.info("cluster-plusd shutting down");
    domain.stop();
    renderer.close();
    ipc_server.shutdown();
}

fn is_persistable_right_widget(page: &str) -> bool {
    matches!(page, "media" | "efficiency" | "performance" | "health" | "off")
}
