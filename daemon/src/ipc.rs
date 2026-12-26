use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::config::{
    position_guide_for_setting, BackdropCalibrationStore, ConfigError, Settings, SettingsStore,
    DEFAULT_WIDGET_ORDER,
};
use crate::logger::{chgrp_best_effort, lookup_group_gid, DaemonLogger};
use crate::peercred::{peer_credentials, PeerAuthPolicy};
use crate::profiles::{DriverProfileStore, ProfileError};
use crate::types::{
    AlertPreviewItem, AlertPreviewStatus, BackdropCalState, DiagRow, DiagSnapshot, DomainAlert,
    DriverProfileStatus, HudHazardAlert, RenderSnapshot, RenderSummary, ResolvedUnits,
    TireSnapshot, TpmsSnapshot, TrafficRibbon, TrafficSegment,
};
use crate::{DAEMON_VERSION, IPC_API_VERSION};

pub const IPC_MAX_LINE_BYTES: usize = 64 * 1024;
const POSITION_GUIDE_TTL: Duration = Duration::from_secs(6);
const ALERT_PREVIEW_TTL: Duration = Duration::from_secs(30);
const HUB_PUSH_INTERVAL_MS: i32 = 400;
const FAST_PUSH_INTERVAL_MS: i32 = 250;

pub const DAEMON_CAPABILITIES: &[&str] = &[
    "settings_v1",
    "driver_profiles",
    "backdrop_cal",
    "alert_preview",
    "hud_v9",
    "uds_read",
    "probe_30s",
    "log_export",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiMode {
    Off,
    Hub,
    Diag,
    Cal,
}

impl UiMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "off" => Some(Self::Off),
            "hub" => Some(Self::Hub),
            "diag" => Some(Self::Diag),
            "cal" => Some(Self::Cal),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Hub => "hub",
            Self::Diag => "diag",
            Self::Cal => "cal",
        }
    }

    fn poll_interval_ms(self) -> i32 {
        match self {
            Self::Off => -1,
            Self::Hub => HUB_PUSH_INTERVAL_MS,
            Self::Diag | Self::Cal => FAST_PUSH_INTERVAL_MS,
        }
    }
}

/// Hooks connecting the IPC server to the daemon's domain and rendering loops.
pub trait IpcActionHooks: Send + Sync {
    fn on_settings_changed(&self, _settings: &Settings) {}
    fn on_ui_demand_changed(&self, _diag_visible: bool, _cal_active: bool) {}
    fn on_repaint_requested(&self) {}
    fn on_trigger_uds_read(&self) -> bool {
        true
    }
    fn on_start_probe(&self, duration_sec: u32) -> (u32, String) {
        (duration_sec.clamp(5, 120), String::new())
    }
}

#[derive(Default)]
pub struct NoopActionHooks;
impl IpcActionHooks for NoopActionHooks {}

struct ClientWake {
    write_fd: RawFd,
}

impl ClientWake {
    fn wake(&self) {
        let b: [u8; 1] = [1];
        unsafe {
            let _ = libc::write(self.write_fd, b.as_ptr().cast::<libc::c_void>(), 1);
        }
    }
}

struct SharedState {
    settings: SettingsStore,
    profiles: DriverProfileStore,
    cal: BackdropCalibrationStore,
    render_snap: RenderSnapshot,
    render_summary: RenderSummary,
    settings_rev: u64,
    snapshot_seq: u64,
    position_guide_target: String,
    position_guide_until: Option<Instant>,
    alert_preview_keys: Vec<String>,
    alert_preview_seq: u32,
    alert_preview_started_at: Option<Instant>,
    alert_preview_until: Option<Instant>,
    manual_cal_clients: HashSet<u64>,
    subscriptions: HashMap<u64, UiMode>,
    client_wakes: HashMap<u64, ClientWake>,
}

fn effective_cal_active(st: &SharedState) -> bool {
    !st.manual_cal_clients.is_empty() || st.subscriptions.values().any(|&m| m == UiMode::Cal)
}

/// Thread-safe daemon state shared between the main loop and `IpcServer`.
pub struct DaemonControlState {
    inner: Mutex<SharedState>,
    logger: Arc<DaemonLogger>,
    hooks: Arc<dyn IpcActionHooks>,
}

impl DaemonControlState {
    pub fn new(
        settings: SettingsStore,
        profiles: DriverProfileStore,
        cal: BackdropCalibrationStore,
        logger: Arc<DaemonLogger>,
        hooks: Arc<dyn IpcActionHooks>,
    ) -> Self {
        Self {
            inner: Mutex::new(SharedState {
                settings,
                profiles,
                cal,
                render_snap: RenderSnapshot::default(),
                render_summary: RenderSummary::default(),
                settings_rev: 1,
                snapshot_seq: 0,
                position_guide_target: String::new(),
                position_guide_until: None,
                alert_preview_keys: Vec::new(),
                alert_preview_seq: 0,
                alert_preview_started_at: None,
                alert_preview_until: None,
                manual_cal_clients: HashSet::new(),
                subscriptions: HashMap::new(),
                client_wakes: HashMap::new(),
            }),
            logger,
            hooks,
        }
    }

    pub fn settings_snapshot(&self) -> Settings {
        self.inner.lock().unwrap().settings.snapshot()
    }

    pub fn driver_profile_status(&self) -> DriverProfileStatus {
        self.inner.lock().unwrap().profiles.status()
    }

    pub fn ui_demand(&self) -> (bool, bool) {
        let st = self.inner.lock().unwrap();
        let diag = st.subscriptions.values().any(|&m| m == UiMode::Diag);
        let cal = effective_cal_active(&st);
        (diag, cal)
    }

    pub fn active_subscriber_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap()
            .subscriptions
            .values()
            .filter(|&&m| m != UiMode::Off)
            .count()
    }

    /// Feed a BMW `SessionManager` profile change into `DriverProfileStore` & `SettingsStore`.
    pub fn apply_driver_profile_event(&self, raw_id: &str) -> bool {
        let updated_settings = {
            let mut st = self.inner.lock().unwrap();
            let cur = st.settings.snapshot();
            match st.profiles.feed_profile_event(raw_id, &cur) {
                Ok(Some(next)) => {
                    if let Err(err) = st.settings.replace(next.clone()) {
                        self.logger
                            .warn(&format!("ipc: save profile settings failed: {err}"));
                    }
                    st.settings_rev = st.settings_rev.saturating_add(1);
                    wake_all_locked(&st);
                    Some(next)
                }
                Ok(None) => None,
                Err(err) => {
                    self.logger
                        .warn(&format!("ipc: driver profile switch failed: {err}"));
                    None
                }
            }
        };
        if let Some(next) = updated_settings {
            self.hooks.on_settings_changed(&next);
            self.hooks.on_repaint_requested();
            true
        } else {
            false
        }
    }

    /// Update the persisted `lastRightWidget` after a left-stalk BC button cycle.
    pub fn record_last_right_widget(&self, page: &str) {
        let mut st = self.inner.lock().unwrap();
        if st.settings.snapshot().last_right_widget == page {
            return;
        }
        if st
            .settings
            .set("lastRightWidget", &Value::from(page))
            .is_ok()
        {
            let snap = st.settings.snapshot();
            let _ = st.profiles.on_settings_mutated(&snap);
        }
    }

    /// Populate interactive overlays (active alert previews, backdrop cal, position guide)
    /// onto a freshly computed `RenderSnapshot` before rendering.
    pub fn overlay_interactive_state(&self, snap: &mut RenderSnapshot) {
        let mut st = self.inner.lock().unwrap();
        let now = Instant::now();
        prune_expired_locked(&mut st, now);

        snap.position_guide = st.position_guide_target.clone();
        let mut cal_state = st.cal.state();
        cal_state.active = effective_cal_active(&st);
        snap.backdrop_cal = cal_state;

        let elapsed_ms = st
            .alert_preview_started_at
            .map(|started| now.saturating_duration_since(started).as_millis())
            .unwrap_or(0);
        let (veh_alerts, nav_alert, rem_sec) = build_preview_models(
            &st.alert_preview_keys,
            st.alert_preview_seq,
            st.alert_preview_until,
            now,
            elapsed_ms,
            &snap.units,
            &snap.telemetry.tpms,
        );
        snap.preview_alerts = veh_alerts;
        snap.preview_hud_nav_alert = nav_alert;
        snap.alert_preview_rem_sec = rem_sec;
    }

    /// Publish the latest rendered snapshot and summary for subscribed UI clients.
    pub fn publish_render_state(&self, snap: RenderSnapshot, summary: RenderSummary) {
        let mut st = self.inner.lock().unwrap();
        st.render_snap = snap;
        st.render_summary = summary;
    }

    fn notify_subscribers(&self) {
        let st = self.inner.lock().unwrap();
        wake_all_locked(&st);
    }

    fn build_hello_reply(&self, rid: Option<String>) -> Value {
        let st = self.inner.lock().unwrap();
        let settings = st.settings.snapshot();
        let dp = st.profiles.status();
        let prof = &st.render_snap.profile;
        let hud_available = settings.force_hud || prof.has_hud;
        json!({
            "type": "reply",
            "rid": rid,
            "ok": true,
            "api": IPC_API_VERSION,
            "version": DAEMON_VERSION,
            "vehicleType": prof.vehicle_type,
            "detectedVehicleType": prof.detected_type,
            "chassis": prof.chassis,
            "manualGearbox": prof.manual_gearbox,
            "hudAvailable": hud_available,
            "detectedHasHud": prof.detected_has_hud,
            "displayLanguage": st.render_snap.telemetry.display_language,
            "driverProfile": dp,
            "settings": settings,
            "capabilities": DAEMON_CAPABILITIES,
        })
    }

    fn build_snapshot_event(
        &self,
        mode: UiMode,
        last_settings_rev: &mut u64,
        force_settings: bool,
    ) -> Value {
        let mut st = self.inner.lock().unwrap();
        let now = Instant::now();
        prune_expired_locked(&mut st, now);

        st.snapshot_seq = st.snapshot_seq.saturating_add(1);
        let seq = st.snapshot_seq;
        let settings = st.settings.snapshot();
        let include_settings = force_settings || *last_settings_rev != st.settings_rev;
        *last_settings_rev = st.settings_rev;

        let dp = st.profiles.status();
        let snap = &st.render_snap;
        let sum = &st.render_summary;
        let prof = &snap.profile;
        let t = &snap.telemetry;

        let alert_preview = build_alert_preview_status(
            &st.alert_preview_keys,
            st.alert_preview_until,
            now,
            &snap.units,
            sum.alert_dismissed,
        );

        let mut obj = Map::new();
        obj.insert("type".to_string(), Value::from("snapshot"));
        obj.insert("seq".to_string(), Value::from(seq));
        obj.insert("mode".to_string(), Value::from(mode.as_str()));
        if include_settings {
            obj.insert(
                "settings".to_string(),
                serde_json::to_value(&settings).unwrap_or(Value::Null),
            );
        }
        obj.insert(
            "driverProfile".to_string(),
            serde_json::to_value(&dp).unwrap_or(Value::Null),
        );
        obj.insert(
            "units".to_string(),
            json!({
                "system": snap.units.system,
                "tempUnit": snap.units.temp_unit,
                "speedUnit": snap.units.speed_unit,
                "distUnit": snap.units.dist_unit,
                "fuelEffUnit": snap.units.fuel_eff_unit,
                "evEffUnit": snap.units.ev_eff_unit,
                "pressUnit": snap.units.press_unit,
            }),
        );
        obj.insert("lang".to_string(), Value::from(snap.lang.clone()));
        obj.insert(
            "displayLanguage".to_string(),
            serde_json::to_value(&t.display_language).unwrap_or(Value::Null),
        );
        obj.insert(
            "profile".to_string(),
            json!({
                "vehicleType": prof.vehicle_type,
                "detectedType": prof.detected_type,
                "chassis": prof.chassis,
                "detectionSource": prof.detection_source,
                "manualGearbox": prof.manual_gearbox,
                "hasHud": settings.force_hud || prof.has_hud,
                "detectedHasHud": prof.detected_has_hud,
                "mode": prof.mode,
                "activeAlertsCount": prof.alerts.len(),
                "topAlertLabel": prof.alerts.first().map(|a| a.label.clone()),
            }),
        );
        obj.insert(
            "telemetry".to_string(),
            json!({
                "demo": t.demo,
                "driveMode": if t.drive_mode.is_empty() { "comfort" } else { t.drive_mode.as_str() },
                "readingUds": t.reading_uds,
                "probeRemainingSec": t.probe_remaining_sec,
                "probeSavedPath": t.probe_saved_path,
                "stage": t.stage,
                "gear": t.gear,
                "soc": t.soc,
                "oilTempC": t.oil_temp_c,
            }),
        );
        obj.insert(
            "renderSummary".to_string(),
            serde_json::to_value(sum).unwrap_or(Value::Null),
        );
        obj.insert(
            "alertPreview".to_string(),
            serde_json::to_value(&alert_preview).unwrap_or(Value::Null),
        );

        if mode == UiMode::Cal {
            let mut cal = st.cal.state();
            cal.active = effective_cal_active(&st);
            obj.insert(
                "cal".to_string(),
                serde_json::to_value(&cal).unwrap_or(Value::Null),
            );
        }

        if mode == UiMode::Diag {
            let diag = build_diag_snapshot(snap, sum, &settings, &dp);
            obj.insert(
                "diag".to_string(),
                serde_json::to_value(&diag).unwrap_or(Value::Null),
            );
        }

        Value::Object(obj)
    }

    fn dispatch(
        &self,
        client_id: u64,
        client_mode: &mut UiMode,
        last_settings_rev: &mut u64,
        raw_line: &str,
    ) -> Value {
        let req: IpcRequest = match serde_json::from_str(raw_line) {
            Ok(r) => r,
            Err(_) => {
                return err_reply(None, "invalid_request", "invalid json request");
            }
        };
        let rid = req.rid.clone();

        match req.op.as_str() {
            "hello" => self.build_hello_reply(rid),

            "set_setting" => {
                let Some(key) = req.key.as_deref() else {
                    return err_reply(rid, "invalid_request", "missing key");
                };
                let Some(value) = req.value.as_ref() else {
                    return err_reply(rid, "invalid_request", "missing value");
                };
                self.handle_set_setting(rid, key, value)
            }

            "set_settings" => {
                let Some(values) = req.values.as_ref() else {
                    return err_reply(rid, "invalid_request", "missing values object");
                };
                self.handle_set_settings(rid, values)
            }

            "reset_widget_order" => {
                let res = {
                    let mut st = self.inner.lock().unwrap();
                    match st.settings.reset_widget_order() {
                        Ok(order) => {
                            let snap = st.settings.snapshot();
                            let _ = st.profiles.on_settings_mutated(&snap);
                            st.settings_rev = st.settings_rev.saturating_add(1);
                            wake_all_locked(&st);
                            Ok((order, snap))
                        }
                        Err(err) => Err(err),
                    }
                };
                match res {
                    Ok((order, snap)) => {
                        self.hooks.on_settings_changed(&snap);
                        self.hooks.on_repaint_requested();
                        json!({
                            "type": "reply",
                            "rid": rid,
                            "ok": true,
                            "widgetOrder": order,
                            "settings": snap,
                        })
                    }
                    Err(err) => err_reply(rid, "internal_error", &err.to_string()),
                }
            }

            "backdrop_cal" => self.handle_backdrop_cal(client_id, rid, &req),

            "set_alert_preview" => self.handle_alert_preview(rid, req.key.as_deref()),

            "trigger_uds_read" => {
                let reading = self.hooks.on_trigger_uds_read();
                self.notify_subscribers();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "reading": reading,
                })
            }

            "start_probe_30s" => {
                let dur = req.duration_sec.unwrap_or(30).clamp(5, 120);
                let (rem, path) = self.hooks.on_start_probe(dur);
                self.notify_subscribers();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "probeRemainingSec": rem,
                    "probePath": path,
                })
            }

            "subscribe_ui" => {
                let Some(mode_str) = req.mode.as_deref() else {
                    return err_reply(rid, "invalid_request", "missing mode");
                };
                let Some(next_mode) = UiMode::parse(mode_str) else {
                    return err_reply(
                        rid,
                        "invalid_value",
                        &format!("unsupported subscribe_ui mode '{mode_str}'"),
                    );
                };
                let (diag, cal, cal_changed) = {
                    let mut st = self.inner.lock().unwrap();
                    let prev_cal = effective_cal_active(&st);
                    if next_mode == UiMode::Off {
                        st.subscriptions.remove(&client_id);
                    } else {
                        st.subscriptions.insert(client_id, next_mode);
                    }
                    let diag = st.subscriptions.values().any(|&m| m == UiMode::Diag);
                    let cal = effective_cal_active(&st);
                    st.cal.set_active(cal);
                    (diag, cal, prev_cal != cal)
                };
                *client_mode = next_mode;
                self.hooks.on_ui_demand_changed(diag, cal);
                if cal_changed {
                    self.hooks.on_repaint_requested();
                }
                if next_mode == UiMode::Off {
                    json!({
                        "type": "reply",
                        "rid": rid,
                        "ok": true,
                        "mode": "off",
                    })
                } else {
                    let snapshot = self.build_snapshot_event(next_mode, last_settings_rev, true);
                    json!({
                        "type": "reply",
                        "rid": rid,
                        "ok": true,
                        "mode": next_mode.as_str(),
                        "snapshot": snapshot,
                    })
                }
            }

            "get_logs" => {
                let info = self.logger.collect_logs();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "dataDir": info.data_dir,
                    "primaryPath": info.primary_path,
                    "files": info.files,
                    "totalBytes": info.total_bytes,
                })
            }

            "clear_position_guide" => {
                {
                    let mut st = self.inner.lock().unwrap();
                    st.position_guide_target.clear();
                    st.position_guide_until = None;
                }
                self.hooks.on_repaint_requested();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                })
            }

            other => err_reply(
                rid,
                "unknown_op",
                &format!("unknown operation: {other}"),
            ),
        }
    }

    fn handle_set_setting(&self, rid: Option<String>, key: &str, value: &Value) -> Value {
        if key == "driverProfileOwn" {
            let Some(own_flag) = value.as_bool() else {
                return err_reply(rid, "invalid_value", "driverProfileOwn expects boolean");
            };
            let result = {
                let mut st = self.inner.lock().unwrap();
                let cur = st.settings.snapshot();
                match st.profiles.set_own_for_current_driver(own_flag, &cur) {
                    Ok(next) => match st.settings.replace(next.clone()) {
                        Ok(()) => {
                            st.settings_rev = st.settings_rev.saturating_add(1);
                            let dp = st.profiles.status();
                            wake_all_locked(&st);
                            Ok((next, dp))
                        }
                        Err(e) => Err(("internal_error", e.to_string())),
                    },
                    Err(ProfileError::NoActiveProfile) => {
                        Err(("no_driver_profile", "no active BMW driver profile".to_string()))
                    }
                    Err(ProfileError::Io(msg)) => Err(("internal_error", msg)),
                }
            };
            return match result {
                Ok((settings, dp)) => {
                    self.hooks.on_settings_changed(&settings);
                    self.hooks.on_repaint_requested();
                    json!({
                        "type": "reply",
                        "rid": rid,
                        "ok": true,
                        "key": key,
                        "value": settings.driver_profile_own,
                        "settings": settings,
                        "driverProfile": dp,
                    })
                }
                Err((code, msg)) => err_reply(rid, code, &msg),
            };
        }

        let result = {
            let mut st = self.inner.lock().unwrap();
            match st.settings.set(key, value) {
                Ok(normalized) => {
                    let snap = st.settings.snapshot();
                    let _ = st.profiles.on_settings_mutated(&snap);
                    if let Some(target) = position_guide_for_setting(key) {
                        st.position_guide_target = target.to_string();
                        st.position_guide_until = Some(Instant::now() + POSITION_GUIDE_TTL);
                    }
                    st.settings_rev = st.settings_rev.saturating_add(1);
                    let dp = st.profiles.status();
                    wake_all_locked(&st);
                    Ok((normalized, snap, dp))
                }
                Err(err) => Err(err),
            }
        };

        match result {
            Ok((normalized, settings, dp)) => {
                self.hooks.on_settings_changed(&settings);
                self.hooks.on_repaint_requested();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "key": key,
                    "value": normalized,
                    "settings": settings,
                    "driverProfile": dp,
                })
            }
            Err(ConfigError::UnknownSetting(k)) => {
                err_reply(rid, "invalid_setting", &format!("unknown setting '{k}'"))
            }
            Err(ConfigError::InvalidValue { detail, .. }) => {
                err_reply(rid, "invalid_value", &detail)
            }
            Err(ConfigError::Io(msg)) => err_reply(rid, "internal_error", &msg),
        }
    }

    fn handle_set_settings(&self, rid: Option<String>, values: &Map<String, Value>) -> Value {
        if values.is_empty() {
            let st = self.inner.lock().unwrap();
            return json!({
                "type": "reply",
                "rid": rid,
                "ok": true,
                "settings": st.settings.snapshot(),
                "driverProfile": st.profiles.status(),
            });
        }
        if values.contains_key("driverProfileOwn") {
            return err_reply(
                rid,
                "invalid_value",
                "driverProfileOwn must be changed via set_setting",
            );
        }

        let result = {
            let mut st = self.inner.lock().unwrap();
            match st.settings.set_many(values) {
                Ok(()) => {
                    let snap = st.settings.snapshot();
                    let _ = st.profiles.on_settings_mutated(&snap);
                    for k in values.keys() {
                        if let Some(target) = position_guide_for_setting(k) {
                            st.position_guide_target = target.to_string();
                            st.position_guide_until = Some(Instant::now() + POSITION_GUIDE_TTL);
                            break;
                        }
                    }
                    st.settings_rev = st.settings_rev.saturating_add(1);
                    let dp = st.profiles.status();
                    wake_all_locked(&st);
                    Ok((snap, dp))
                }
                Err(err) => Err(err),
            }
        };

        match result {
            Ok((settings, dp)) => {
                self.hooks.on_settings_changed(&settings);
                self.hooks.on_repaint_requested();
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "settings": settings,
                    "driverProfile": dp,
                })
            }
            Err(ConfigError::UnknownSetting(k)) => {
                err_reply(rid, "invalid_setting", &format!("unknown setting '{k}'"))
            }
            Err(ConfigError::InvalidValue { detail, .. }) => {
                err_reply(rid, "invalid_value", &detail)
            }
            Err(ConfigError::Io(msg)) => err_reply(rid, "internal_error", &msg),
        }
    }

    fn handle_backdrop_cal(
        &self,
        client_id: u64,
        rid: Option<String>,
        req: &IpcRequest,
    ) -> Value {
        let Some(action) = req.action.as_deref() else {
            return err_reply(rid, "invalid_request", "missing backdrop_cal action");
        };
        let mut demand_changed = None;
        let res: Result<BackdropCalState, (&'static str, String)> = {
            let mut st = self.inner.lock().unwrap();
            let out = match action {
                "get" => Ok(st.cal.state()),
                "set_active" => {
                    let Some(active) = req.active else {
                        return err_reply(rid, "invalid_request", "missing active boolean");
                    };
                    if active {
                        st.manual_cal_clients.insert(client_id);
                        st.position_guide_target.clear();
                        st.position_guide_until = None;
                    } else {
                        st.manual_cal_clients.remove(&client_id);
                    }
                    let diag = st.subscriptions.values().any(|&m| m == UiMode::Diag);
                    let cal_on = effective_cal_active(&st);
                    demand_changed = Some((diag, cal_on));
                    Ok(st.cal.set_active(cal_on))
                }
                "set_curve" => {
                    let Some(curve) = req.curve.as_deref() else {
                        return err_reply(rid, "invalid_request", "missing curve");
                    };
                    st.cal
                        .set_curve(curve)
                        .map_err(|e| ("invalid_value", e.to_string()))
                }
                "set_step" => {
                    let Some(step) = req.step else {
                        return err_reply(rid, "invalid_request", "missing step");
                    };
                    st.cal
                        .set_step(step)
                        .map_err(|e| ("invalid_value", e.to_string()))
                }
                "prev_point" => Ok(st.cal.prev_point()),
                "next_point" => Ok(st.cal.next_point()),
                "nudge" => {
                    let dx = req.dx.unwrap_or(0);
                    let dy = req.dy.unwrap_or(0);
                    Ok(st.cal.nudge(dx, dy))
                }
                "add_point" => Ok(st.cal.add_point()),
                "del_point" => Ok(st.cal.del_point()),
                "save" => st
                    .cal
                    .save()
                    .map_err(|e| ("internal_error", e.to_string())),
                "reset" => Ok(st.cal.reset()),
                other => Err((
                    "invalid_value",
                    format!("unsupported backdrop_cal action '{other}'"),
                )),
            };
            let eff_cal = effective_cal_active(&st);
            let out = out.map(|mut cal| {
                cal.active = eff_cal;
                cal
            });
            if out.is_ok() {
                wake_all_locked(&st);
            }
            out
        };

        if let Some((diag, cal_on)) = demand_changed {
            self.hooks.on_ui_demand_changed(diag, cal_on);
        }
        match res {
            Ok(cal) => {
                if action != "get" {
                    self.hooks.on_repaint_requested();
                }
                json!({
                    "type": "reply",
                    "rid": rid,
                    "ok": true,
                    "cal": cal,
                })
            }
            Err((code, msg)) => err_reply(rid, code, &msg),
        }
    }

    fn handle_alert_preview(&self, rid: Option<String>, key: Option<&str>) -> Value {
        let trimmed = key.map(str::trim).filter(|s| !s.is_empty());
        if let Some(k) = trimmed {
            if !is_valid_alert_preview_key(k) {
                return err_reply(
                    rid,
                    "invalid_value",
                    &format!("unsupported alert preview key '{k}'"),
                );
            }
        }

        let status = {
            let mut st = self.inner.lock().unwrap();
            let now = Instant::now();
            prune_expired_locked(&mut st, now);

            match trimmed {
                None => {
                    st.alert_preview_keys.clear();
                    st.alert_preview_started_at = None;
                    st.alert_preview_until = None;
                }
                Some(k) => {
                    if let Some(pos) = st.alert_preview_keys.iter().position(|x| x == k) {
                        st.alert_preview_keys.remove(pos);
                    } else {
                        st.alert_preview_keys.push(k.to_string());
                    }
                    st.alert_preview_seq = (st.alert_preview_seq + 1) % 1_000_000;
                    if st.alert_preview_keys.is_empty() {
                        st.alert_preview_started_at = None;
                        st.alert_preview_until = None;
                    } else {
                        st.alert_preview_started_at.get_or_insert(now);
                        st.alert_preview_until = Some(now + ALERT_PREVIEW_TTL);
                    }
                }
            }
            let status = build_alert_preview_status(
                &st.alert_preview_keys,
                st.alert_preview_until,
                now,
                &st.render_snap.units,
                st.render_summary.alert_dismissed,
            );
            wake_all_locked(&st);
            status
        };

        self.hooks.on_repaint_requested();
        json!({
            "type": "reply",
            "rid": rid,
            "ok": true,
            "alertPreview": status,
        })
    }

    fn register_client_wake(&self, client_id: u64, write_fd: RawFd) {
        let mut st = self.inner.lock().unwrap();
        st.client_wakes.insert(client_id, ClientWake { write_fd });
    }

    fn on_client_disconnected(&self, client_id: u64) {
        let (demand_changed, cal_dropped, diag, cal) = {
            let mut st = self.inner.lock().unwrap();
            let prev_diag = st.subscriptions.values().any(|&m| m == UiMode::Diag);
            let prev_cal = effective_cal_active(&st);
            st.client_wakes.remove(&client_id);
            let was_sub = st.subscriptions.remove(&client_id).is_some();
            let was_manual_cal = st.manual_cal_clients.remove(&client_id);
            let diag = st.subscriptions.values().any(|&m| m == UiMode::Diag);
            let cal = effective_cal_active(&st);
            st.cal.set_active(cal);
            let changed = was_sub || was_manual_cal || prev_diag != diag || prev_cal != cal;
            (changed, prev_cal && !cal, diag, cal)
        };
        if demand_changed {
            self.hooks.on_ui_demand_changed(diag, cal);
        }
        if cal_dropped {
            self.hooks.on_repaint_requested();
        }
    }
}

fn wake_all_locked(st: &SharedState) {
    for (&cid, &mode) in &st.subscriptions {
        if mode != UiMode::Off {
            if let Some(w) = st.client_wakes.get(&cid) {
                w.wake();
            }
        }
    }
}

fn prune_expired_locked(st: &mut SharedState, now: Instant) {
    if let Some(until) = st.position_guide_until {
        if until <= now {
            st.position_guide_target.clear();
            st.position_guide_until = None;
        }
    }
    if let Some(until) = st.alert_preview_until {
        if until <= now {
            st.alert_preview_keys.clear();
            st.alert_preview_started_at = None;
            st.alert_preview_until = None;
        }
    }
}

fn err_reply(rid: Option<String>, code: &str, message: &str) -> Value {
    json!({
        "type": "reply",
        "rid": rid,
        "ok": false,
        "code": code,
        "error": message,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IpcRequest {
    op: String,
    #[serde(default)]
    rid: Option<String>,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    value: Option<Value>,
    #[serde(default)]
    values: Option<Map<String, Value>>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    active: Option<bool>,
    #[serde(default)]
    curve: Option<String>,
    #[serde(default)]
    step: Option<i32>,
    #[serde(default)]
    dx: Option<i32>,
    #[serde(default)]
    dy: Option<i32>,
    #[serde(default)]
    duration_sec: Option<u32>,
}

/// Running NDJSON Unix stream socket server.
pub struct IpcServer {
    sock_path: PathBuf,
    shutdown_flag: Arc<AtomicBool>,
    stop_pipe_write: RawFd,
    accept_thread: Option<JoinHandle<()>>,
    state: Arc<DaemonControlState>,
}

impl IpcServer {
    /// Bind `sock_path` (mode `0660`, group `tm_oap_app` if available) and spawn the accept loop.
    pub fn start(
        sock_path: PathBuf,
        state: Arc<DaemonControlState>,
        policy: PeerAuthPolicy,
        logger: Arc<DaemonLogger>,
    ) -> io::Result<Self> {
        if let Some(parent) = sock_path.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Ok(meta) = fs::symlink_metadata(&sock_path) {
            if meta.file_type().is_socket() {
                let _ = fs::remove_file(&sock_path);
            } else {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!(
                        "refusing to remove non-socket path {}",
                        sock_path.display()
                    ),
                ));
            }
        }

        let listener = UnixListener::bind(&sock_path)?;
        listener.set_nonblocking(true)?;
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o660))?;
        if let Some(gid) = lookup_group_gid("tm_oap_app") {
            chgrp_best_effort(&sock_path, gid);
        }

        let (stop_r, stop_w) = create_nonblocking_pipe()?;
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let next_client_id = Arc::new(AtomicU64::new(1));

        let accept_shutdown = Arc::clone(&shutdown_flag);
        let accept_state = Arc::clone(&state);
        let accept_logger = Arc::clone(&logger);
        let accept_path = sock_path.clone();

        let accept_thread = thread::Builder::new()
            .name("ipc-accept".to_string())
            .spawn(move || {
                accept_loop(
                    listener,
                    stop_r,
                    accept_shutdown,
                    accept_state,
                    policy,
                    accept_logger,
                    next_client_id,
                );
                unsafe {
                    libc::close(stop_r);
                }
                let _ = fs::remove_file(&accept_path);
            })?;

        logger.info(&format!(
            "ipc: listening on {} (mode 0660)",
            sock_path.display()
        ));

        Ok(Self {
            sock_path,
            shutdown_flag,
            stop_pipe_write: stop_w,
            accept_thread: Some(accept_thread),
            state,
        })
    }

    pub fn sock_path(&self) -> &Path {
        &self.sock_path
    }

    pub fn state(&self) -> &Arc<DaemonControlState> {
        &self.state
    }

    pub fn shutdown(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        if !self.shutdown_flag.swap(true, Ordering::SeqCst) {
            let b: [u8; 1] = [1];
            unsafe {
                let _ = libc::write(self.stop_pipe_write, b.as_ptr().cast::<libc::c_void>(), 1);
                libc::close(self.stop_pipe_write);
            }
            self.stop_pipe_write = -1;
            // Wake every connected client so its poll loop sees shutdown_flag immediately.
            let st = self.state.inner.lock().unwrap();
            for w in st.client_wakes.values() {
                w.wake();
            }
            drop(st);
        }
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for IpcServer {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

fn create_nonblocking_pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds: [libc::c_int; 2] = [-1, -1];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for &fd in &fds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            if fd_flags >= 0 {
                let _ = libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
            }
        }
    }
    Ok((fds[0], fds[1]))
}

fn accept_loop(
    listener: UnixListener,
    stop_r: RawFd,
    shutdown: Arc<AtomicBool>,
    state: Arc<DaemonControlState>,
    policy: PeerAuthPolicy,
    logger: Arc<DaemonLogger>,
    next_client_id: Arc<AtomicU64>,
) {
    let mut client_handles: Vec<JoinHandle<()>> = Vec::new();
    let listen_fd = listener.as_raw_fd();

    while !shutdown.load(Ordering::SeqCst) {
        let mut fds = [
            libc::pollfd {
                fd: listen_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: stop_r,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if shutdown.load(Ordering::SeqCst) || (fds[1].revents & libc::POLLIN) != 0 {
            break;
        }
        if (fds[0].revents & libc::POLLIN) != 0 {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let peer = match peer_credentials(&stream) {
                            Ok(p) => p,
                            Err(err) => {
                                logger.warn(&format!("ipc: rejected peer (peercred error: {err})"));
                                continue;
                            }
                        };
                        if !policy.is_authorized(&peer) {
                            logger.warn(&format!(
                                "ipc: rejected unauthorized peer uid={} gid={} pid={:?}",
                                peer.uid, peer.gid, peer.pid
                            ));
                            continue;
                        }
                        let cid = next_client_id.fetch_add(1, Ordering::Relaxed);
                        let c_state = Arc::clone(&state);
                        let c_shutdown = Arc::clone(&shutdown);
                        let c_logger = Arc::clone(&logger);
                        if let Ok(h) = thread::Builder::new()
                            .name(format!("ipc-cli-{cid}"))
                            .spawn(move || {
                                handle_client(cid, stream, c_state, c_shutdown, c_logger);
                            })
                        {
                            client_handles.push(h);
                        }
                    }
                    Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => {
                        logger.warn(&format!("ipc: accept error: {err}"));
                        break;
                    }
                }
            }
        }
        client_handles.retain(|h| !h.is_finished());
    }

    for h in client_handles {
        let _ = h.join();
    }
}

struct ClientCleanupGuard {
    client_id: u64,
    state: Arc<DaemonControlState>,
    wake_r: RawFd,
    wake_w: RawFd,
}

impl Drop for ClientCleanupGuard {
    fn drop(&mut self) {
        self.state.on_client_disconnected(self.client_id);
        unsafe {
            libc::close(self.wake_r);
            libc::close(self.wake_w);
        }
    }
}

fn handle_client(
    client_id: u64,
    mut stream: UnixStream,
    state: Arc<DaemonControlState>,
    shutdown: Arc<AtomicBool>,
    logger: Arc<DaemonLogger>,
) {
    if stream.set_nonblocking(true).is_err() {
        return;
    }
    let Ok((wake_r, wake_w)) = create_nonblocking_pipe() else {
        return;
    };
    state.register_client_wake(client_id, wake_w);
    let _guard = ClientCleanupGuard {
        client_id,
        state: Arc::clone(&state),
        wake_r,
        wake_w,
    };

    let sock_fd = stream.as_raw_fd();
    let mut mode = UiMode::Off;
    let mut last_settings_rev = 0u64;
    let mut read_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut last_push = Instant::now();

    while !shutdown.load(Ordering::SeqCst) {
        let timeout_ms = mode.poll_interval_ms();
        let mut fds = [
            libc::pollfd {
                fd: sock_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: wake_r,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), 2, timeout_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if shutdown.load(Ordering::SeqCst) {
            break;
        }

        let mut woke_by_event = false;
        if (fds[1].revents & libc::POLLIN) != 0 {
            woke_by_event = true;
            let mut drain = [0u8; 64];
            loop {
                let n = unsafe {
                    libc::read(wake_r, drain.as_mut_ptr().cast::<libc::c_void>(), drain.len())
                };
                if n <= 0 {
                    break;
                }
            }
        }

        if (fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            let mut peer_closed = false;
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => {
                        peer_closed = true;
                        break;
                    }
                    Ok(n) => {
                        read_buf.extend_from_slice(&chunk[..n]);
                        if read_buf.len() > IPC_MAX_LINE_BYTES + 1
                            && !read_buf[..=IPC_MAX_LINE_BYTES].contains(&b'\n')
                        {
                            let resp = err_reply(
                                None,
                                "invalid_request",
                                "request exceeds maximum line size",
                            );
                            let _ = write_ndjson(&mut stream, &resp);
                            return;
                        }
                    }
                    Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        peer_closed = true;
                        break;
                    }
                }
            }

            while let Some(nl_pos) = read_buf.iter().position(|&b| b == b'\n') {
                if nl_pos > IPC_MAX_LINE_BYTES {
                    let resp = err_reply(
                        None,
                        "invalid_request",
                        "request exceeds maximum line size",
                    );
                    let _ = write_ndjson(&mut stream, &resp);
                    return;
                }
                let line_bytes: Vec<u8> = read_buf.drain(..=nl_pos).collect();
                let line_str = String::from_utf8_lossy(&line_bytes[..nl_pos]);
                let trimmed = line_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let reply = state.dispatch(client_id, &mut mode, &mut last_settings_rev, trimmed);
                if write_ndjson(&mut stream, &reply).is_err() {
                    return;
                }
                last_push = Instant::now();
            }

            if peer_closed {
                break;
            }
        }

        if mode != UiMode::Off {
            let interval = Duration::from_millis(mode.poll_interval_ms() as u64);
            if woke_by_event || last_push.elapsed() >= interval {
                let snap = state.build_snapshot_event(mode, &mut last_settings_rev, false);
                if write_ndjson(&mut stream, &snap).is_err() {
                    break;
                }
                last_push = Instant::now();
            }
        }
    }
    logger.debug(&format!("ipc: client {client_id} disconnected"));
}

fn write_ndjson(stream: &mut UnixStream, value: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    bytes.push(b'\n');

    let mut written = 0usize;
    let deadline = Instant::now() + Duration::from_secs(2);
    while written < bytes.len() {
        match stream.write(&bytes[written..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "short write on ipc socket",
                ));
            }
            Ok(n) => written += n,
            Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "ipc socket write timed out",
                    ));
                }
                let rem_ms = (deadline - now).as_millis().min(2000) as i32;
                let mut pfd = libc::pollfd {
                    fd: stream.as_raw_fd(),
                    events: libc::POLLOUT,
                    revents: 0,
                };
                unsafe {
                    let _ = libc::poll(&mut pfd, 1, rem_ms);
                }
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// Validate whether `key` is one of the 15 supported alert preview identifiers.
pub fn is_valid_alert_preview_key(key: &str) -> bool {
    matches!(
        key,
        "tpms_low"
            | "tpms_crit"
            | "tpms_hot"
            | "gbx_warn"
            | "gbx_crit"
            | "oil_hot"
            | "hv_hot"
            | "soc12"
            | "v12"
            | "brake_hot"
            | "nav_traffic"
            | "nav_uneven"
            | "nav_rough"
            | "nav_camera"
            | "nav_curve"
    )
}

fn build_alert_preview_status(
    keys: &[String],
    until: Option<Instant>,
    now: Instant,
    units: &ResolvedUnits,
    dismissed: bool,
) -> AlertPreviewStatus {
    let rem_sec = match until {
        Some(t) if t > now => ((t - now).as_millis().div_ceil(1000)) as u32,
        _ => 0,
    };
    if rem_sec == 0 || keys.is_empty() {
        return AlertPreviewStatus::default();
    }
    let items = keys
        .iter()
        .filter_map(|k| preview_item_for_key(k, units))
        .collect();
    AlertPreviewStatus {
        active_keys: keys.to_vec(),
        rem_sec,
        dismissed,
        items,
    }
}

fn preview_item_for_key(key: &str, units: &ResolvedUnits) -> Option<AlertPreviewItem> {
    let is_bar = units.press_unit == "bar";
    let is_f = units.temp_unit == "F";
    let (title, hud_text, label, severity, is_hud_nav) = match key {
        "tpms_low" => (
            "TIRE PRESSURE LOW",
            "Tire Pressure Low",
            if is_bar { "FL 1.9b" } else { "FL 28psi" },
            "amber",
            false,
        ),
        "tpms_crit" => (
            "TIRE FLAT - CRITICAL",
            "Tire Pressure Critical",
            if is_bar { "FL 1.4b" } else { "FL 21psi" },
            "red",
            false,
        ),
        "tpms_hot" => (
            "TIRE TEMP HIGH",
            "Tire Temp High",
            if is_f { "FR 187°F" } else { "FR 86°C" },
            "amber",
            false,
        ),
        "gbx_warn" => (
            "GEARBOX OIL HOT",
            "Gearbox Hot",
            if is_f { "GBX 226°F" } else { "GBX 108°C" },
            "amber",
            false,
        ),
        "gbx_crit" => (
            "GEARBOX TEMP CRITICAL",
            "Gearbox Critical",
            if is_f { "GBX 244°F" } else { "GBX 118°C" },
            "red",
            false,
        ),
        "oil_hot" => (
            "ENGINE OIL HOT",
            "Engine Oil Hot",
            if is_f { "OIL 262°F" } else { "OIL 128°C" },
            "amber",
            false,
        ),
        "hv_hot" => (
            "HV BATTERY HOT",
            "HV Battery Hot",
            if is_f { "HV 113°F" } else { "HV 45°C" },
            "amber",
            false,
        ),
        "soc12" => ("12V BATTERY LOW", "12V Battery Low", "12V 52%", "amber", false),
        "v12" => (
            "12V VOLTAGE CRITICAL",
            "12V Battery Critical",
            "12V 11.5V",
            "red",
            false,
        ),
        "brake_hot" => ("BRAKES HOT", "Brakes Hot - Downshift", "BRK 90%", "red", false),
        "nav_traffic" => ("TRAFFIC AHEAD", "Traffic Jam Ahead", "TRAFFIC", "amber", true),
        "nav_uneven" => ("UNEVEN SURFACE", "Uneven Surface", "UNEVEN", "amber", true),
        "nav_rough" => ("ROUGH ROAD", "Rough Road", "ROUGH", "amber", true),
        "nav_camera" => ("SPEED CAMERA", "Speed Camera", "CAMERA", "red", true),
        "nav_curve" => ("SHARP RIGHT", "Sharp Curve Ahead", "CURVE", "amber", true),
        _ => return None,
    };
    Some(AlertPreviewItem {
        key: key.to_string(),
        title: title.to_string(),
        hud_text: hud_text.to_string(),
        label: label.to_string(),
        severity: severity.to_string(),
        is_hud_nav,
    })
}

const HUD_NAV_PREVIEW_CYCLE_MS: u128 = 4_000;

/// Select which active HUD nav preview alert to display when multiple are toggled on (4s cycle).
pub fn select_preview_hud_nav_index(count: usize, elapsed_ms: u128) -> usize {
    if count <= 1 {
        return 0;
    }
    ((elapsed_ms / HUD_NAV_PREVIEW_CYCLE_MS) as usize) % count
}

fn build_preview_tpms(
    live: &TpmsSnapshot,
    override_corner: &str,
    pressure_bar: Option<f32>,
    target_bar: Option<f32>,
    temp_c: Option<f32>,
) -> TpmsSnapshot {
    let merge = |live_t: &TireSnapshot, def_p: f32, def_tgt: f32, def_temp: f32| TireSnapshot {
        pressure_bar: live_t.pressure_bar.or(Some(def_p)),
        target_bar: live_t.target_bar.or(Some(def_tgt)),
        temp_c: live_t.temp_c.or(Some(def_temp)),
    };
    let mut out = TpmsSnapshot {
        fl: merge(&live.fl, 2.41, 2.41, 24.0),
        fr: merge(&live.fr, 2.41, 2.41, 24.0),
        rl: merge(&live.rl, 2.62, 2.62, 23.0),
        rr: merge(&live.rr, 2.62, 2.62, 23.0),
    };
    let slot = match override_corner {
        "FL" => Some(&mut out.fl),
        "FR" => Some(&mut out.fr),
        "RL" => Some(&mut out.rl),
        "RR" => Some(&mut out.rr),
        _ => None,
    };
    if let Some(tire) = slot {
        if let Some(p) = pressure_bar {
            tire.pressure_bar = Some(p);
        }
        if let Some(t) = target_bar {
            tire.target_bar = Some(t);
        }
        if let Some(c) = temp_c {
            tire.temp_c = Some(c);
        }
    }
    out
}

fn build_preview_models(
    keys: &[String],
    seq: u32,
    until: Option<Instant>,
    now: Instant,
    elapsed_ms: u128,
    units: &ResolvedUnits,
    live_tpms: &TpmsSnapshot,
) -> (Vec<DomainAlert>, Option<HudHazardAlert>, u32) {
    let rem_sec = match until {
        Some(t) if t > now => ((t - now).as_millis().div_ceil(1000)) as u32,
        _ => 0,
    };
    if rem_sec == 0 || keys.is_empty() {
        return (Vec::new(), None, 0);
    }

    let is_mi = units.dist_unit == "mi";
    let mut veh = Vec::new();
    let mut nav_list = Vec::new();
    for k in keys {
        let Some(item) = preview_item_for_key(k, units) else {
            continue;
        };
        if item.is_hud_nav {
            nav_list.push(build_preview_hud_hazard(k, seq, is_mi, &item));
        } else {
            let page = match k.as_str() {
                "tpms_low" | "tpms_crit" | "tpms_hot" => "tpms",
                "soc12" | "v12" => "electrical",
                "brake_hot" => "brakes",
                _ => "thermals",
            };
            let preview_tpms = match k.as_str() {
                "tpms_low" => Some(build_preview_tpms(
                    live_tpms,
                    "FL",
                    Some(1.93),
                    Some(2.41),
                    None,
                )),
                "tpms_crit" => Some(build_preview_tpms(
                    live_tpms,
                    "FL",
                    Some(1.44),
                    Some(2.41),
                    None,
                )),
                "tpms_hot" => Some(build_preview_tpms(
                    live_tpms,
                    "FR",
                    None,
                    None,
                    Some(86.0),
                )),
                _ => None,
            };
            veh.push(DomainAlert {
                id: page.to_string(),
                page: page.to_string(),
                severity: item.severity,
                title: item.title,
                label: item.label.clone(),
                hero_val: item.label,
                detail: item.hud_text.clone(),
                advice: String::new(),
                hud_text: item.hud_text,
                corner: match k.as_str() {
                    "tpms_low" | "tpms_crit" => Some("FL".to_string()),
                    "tpms_hot" => Some("FR".to_string()),
                    _ => None,
                },
                preview_key: Some(k.clone()),
                seq,
                preview_tpms,
            });
        }
    }
    let nav = if nav_list.is_empty() {
        None
    } else {
        let idx = select_preview_hud_nav_index(nav_list.len(), elapsed_ms);
        Some(nav_list.swap_remove(idx))
    };
    (veh, nav, rem_sec)
}

fn build_preview_hud_hazard(
    key: &str,
    seq: u32,
    is_mi: bool,
    item: &AlertPreviewItem,
) -> HudHazardAlert {
    let traffic = if key == "nav_traffic" {
        Some(TrafficRibbon {
            segments: vec![
                TrafficSegment { flow: "yellow".to_string(), weight: 650.0 },
                TrafficSegment { flow: "orange".to_string(), weight: 800.0 },
                TrafficSegment { flow: "red".to_string(), weight: 950.0 },
                TrafficSegment { flow: "dark_red".to_string(), weight: 500.0 },
            ],
            length_m: 2900.0,
            length_dist: if is_mi { "1.8" } else { "2.9" }.to_string(),
            length_unit: if is_mi { "mi" } else { "km" }.to_string(),
            delay_sec: 420,
            delay_text: "+7 min".to_string(),
            severity_level: "red".to_string(),
            progress_frac: 0.0,
        })
    } else {
        None
    };

    let (icon, dist, unit, metres, inside, presentation) = match key {
        "nav_traffic" => (
            "traffic",
            Some(if is_mi { "0.4" } else { "0.6" }),
            Some(if is_mi { "mi" } else { "km" }),
            Some(640.0),
            false,
            "pill_only",
        ),
        "nav_uneven" => (
            "bump",
            Some(if is_mi { "2000" } else { "600" }),
            Some(if is_mi { "ft" } else { "m" }),
            Some(610.0),
            false,
            "pill_only",
        ),
        "nav_rough" => ("bump", None, None, Some(0.0), true, "pill_only"),
        "nav_camera" => (
            "camera",
            Some(if is_mi { "500" } else { "150" }),
            Some(if is_mi { "ft" } else { "m" }),
            Some(152.0),
            false,
            "flash_then_pill",
        ),
        _ => (
            "curve_right",
            Some(if is_mi { "800" } else { "250" }),
            Some(if is_mi { "ft" } else { "m" }),
            Some(244.0),
            false,
            "flash_then_pill",
        ),
    };

    HudHazardAlert {
        id: format!("preview:{key}:{seq}"),
        source: "preview".to_string(),
        icon: icon.to_string(),
        title: item.title.clone(),
        subtitle: String::new(),
        dist: dist.map(str::to_string),
        unit: unit.map(str::to_string),
        metres,
        length_m: if inside { Some(122.0) } else { None },
        length_dist: if inside {
            Some(if is_mi { "400" } else { "120" }.to_string())
        } else {
            None
        },
        length_unit: if inside {
            Some(if is_mi { "ft" } else { "m" }.to_string())
        } else {
            None
        },
        severity: item.severity.clone(),
        inside,
        presentation: presentation.to_string(),
        traffic,
        hud_text: item.hud_text.clone(),
        preview_key: Some(key.to_string()),
    }
}

/// Build all 14 canonical Diagnostics rows (`DIAG_*`) for `mode == "diag"` snapshots.
pub fn build_diag_snapshot(
    snap: &RenderSnapshot,
    sum: &RenderSummary,
    settings: &Settings,
    dp: &DriverProfileStatus,
) -> DiagSnapshot {
    let mut rows = BTreeMap::new();
    let t = &snap.telemetry;
    let prof = &snap.profile;
    let units = &snap.units;

    let dp_note = dp
        .profile_id
        .as_ref()
        .map(|_| {
            format!(
                " | Profile: {} ({})",
                dp.short_id,
                if dp.own { "Own" } else { "Shared" }
            )
        })
        .unwrap_or_default();
    let lang_detail = match &t.display_language {
        Some(dl) => format!(
            "Active: {} | Car: {} ({}) [{}]{}",
            snap.lang, dl.locale, dl.enum_name, dl.source, dp_note
        ),
        None => format!("Active: {} (setting: {}){}", snap.lang, settings.language, dp_note),
    };
    rows.insert(
        "DIAG_LANG".to_string(),
        DiagRow {
            title: "Display Language".to_string(),
            detail: lang_detail,
        },
    );

    let conn_state = if sum.ready {
        "Connected"
    } else if sum.connected {
        "Handshake"
    } else {
        "Disconnected"
    };
    let mib = (sum.pixel_bytes_total as f64) / 1_048_576.0;
    let panel_note = if let Some(ref conflict) = sum.conflict_slot {
        format!("{conflict} (BLOCKS POWER GAUGE - revert local.conf!)")
    } else if sum.sleep_yield {
        format!(
            "sleep release (cond={}, huOff={})",
            t.car_condition
                .map(|c| c.to_string())
                .unwrap_or_else(|| "-".to_string()),
            if t.hu_off { 1 } else { 0 }
        )
    } else if sum.phone_call_yield {
        "phone call yield".to_string()
    } else if sum.show_map_overlay {
        "map 0x100 (BC widget OK)".to_string()
    } else if sum.panel_allowed {
        format!(
            "panel {} [RW:{}]",
            sum.panel_slot.as_deref().unwrap_or("0x203"),
            sum.right_widget_page.as_deref().unwrap_or("off")
        )
    } else {
        "cluster idle".to_string()
    };
    let hud_equipped = settings.force_hud || prof.has_hud;
    let hud_forced = settings.force_hud && prof.detected_has_hud == Some(false);
    let hud_note = if !hud_equipped {
        "HUD not equipped (auto-disabled)".to_string()
    } else if sum.hud_yielded_to_nav {
        format!(
            "HUD yielded ({})",
            sum.hud_yield_reason.as_deref().unwrap_or("nav")
        )
    } else if sum.woc_hud_overlay {
        "HUD over Waze".to_string()
    } else if sum.show_hud_alert_card {
        format!(
            "HUD Alert ({})",
            sum.hud_nav_alert_title.as_deref().unwrap_or("Road")
        )
    } else if sum.show_own_hud_nav {
        "HUD FullNav".to_string()
    } else if settings.hud_mode == "off" {
        "HUD off".to_string()
    } else if hud_forced {
        "HUD active [forced]".to_string()
    } else {
        "HUD active".to_string()
    };
    let mut render_detail = format!(
        "{panel_note} | {hud_note} | Layers: {}/64 ({mib:.2} MiB)",
        sum.layer_count
    );
    if let Some(ref cap) = sum.cap_note {
        render_detail.push_str(&format!(" | Cap {cap}"));
    }
    if let Some(ref istats) = sum.image_stats_note {
        render_detail.push_str(&format!(" | Frames {istats}"));
    }
    if let Some(ref q) = sum.quarantine {
        render_detail.push_str(&format!(" | Quarantined: {q}"));
    }
    if let Some(ref r) = sum.refused {
        render_detail.push_str(&format!(" | Refused: {r}"));
    }
    rows.insert(
        "DIAG_RENDER".to_string(),
        DiagRow {
            title: format!(
                "Cluster+ v{DAEMON_VERSION} Renderer ({conn_state} - Font: {})",
                if sum.font_tag.is_empty() {
                    "Vector"
                } else {
                    sum.font_tag.as_str()
                }
            ),
            detail: render_detail,
        },
    );

    let perf_detail = if !snap.perf.summary.is_empty() {
        snap.perf.summary.clone()
    } else {
        let cpu = snap
            .perf
            .cpu_pct
            .map(|c| format!("{c:.1}%"))
            .unwrap_or_else(|| "--".to_string());
        let rss = snap
            .perf
            .rss_kb
            .map(|k| format!("{:.1} MB", (k as f64) / 1024.0))
            .unwrap_or_else(|| "--".to_string());
        format!("CPU: {cpu} | RSS: {rss}")
    };
    rows.insert(
        "DIAG_PERF".to_string(),
        DiagRow {
            title: "Process CPU & Memory".to_string(),
            detail: perf_detail,
        },
    );

    rows.insert(
        "DIAG_NAV".to_string(),
        DiagRow {
            title: "HUD Navigation & Mini-Map Detector".to_string(),
            detail: format!(
                "{} | Mode: {}",
                t.nav.summary.as_deref().unwrap_or("No active route"),
                settings.hud_nav_mode
            ),
        },
    );

    let ha = &t.hazards;
    let ha_state = if ha.yield_hud {
        format!("YIELDING: {}", ha.yield_reason.as_deref().unwrap_or("alert"))
    } else if let Some(ref a) = ha.active_alert {
        format!("ALERT: {}", a.title)
    } else {
        format!("Watching ({})", settings.hud_nav_alerts)
    };
    rows.insert(
        "DIAG_HUD_ALERTS".to_string(),
        DiagRow {
            title: format!("HUD Road Alerts & Auto-Yield ({ha_state})"),
            detail: format!(
                "Rendered:{} Yielded:{} Unseen:{} | Watchers:{}",
                ha.stats.rendered, ha.stats.yielded, ha.stats.unseen_logged, ha.stats.watchers
            ),
        },
    );

    let hw = &t.headway;
    let hw_detail = if hw.active {
        format!(
            "Headway: {} | Dist: {}",
            hw.headway_sec
                .map(|s| format!("{s:.2}s"))
                .unwrap_or_else(|| "low-spd".to_string()),
            hw.gap_m
                .map(|m| if units.dist_unit == "mi" {
                    format!("{} ft", (m * 3.28084).round() as i32)
                } else {
                    format!("{m:.1} m")
                })
                .unwrap_or_else(|| "--".to_string())
        )
    } else {
        format!(
            "No lead vehicle ahead (st={})",
            hw.status.as_deref().unwrap_or("idle")
        )
    };
    rows.insert(
        "DIAG_HEADWAY".to_string(),
        DiagRow {
            title: format!(
                "HUD Lead-Car Headway ({} - mode: {})",
                if hw.active { "TRACKING" } else { "Clear" },
                settings.hud_headway
            ),
            detail: hw_detail,
        },
    );

    let md = &t.media;
    let md_detail = if md.active {
        if md.artist.is_empty() {
            md.title.clone()
        } else {
            format!("{} - {}", md.title, md.artist)
        }
    } else {
        "No active media".to_string()
    };
    rows.insert(
        "DIAG_MEDIA".to_string(),
        DiagRow {
            title: format!(
                "Right Widget (Page: {}, BC clicks: {})",
                sum.right_widget_page
                    .as_deref()
                    .unwrap_or("off")
                    .to_ascii_uppercase(),
                md.bc_clicks
            ),
            detail: md_detail,
        },
    );

    let chg = &t.charging;
    rows.insert(
        "DIAG_CHARGING".to_string(),
        DiagRow {
            title: format!(
                "Plug-In Charging ({})",
                if chg.active { "ACTIVE" } else { "Inactive" }
            ),
            detail: if chg.active {
                format!(
                    "Finish: {} | {:.1} kW",
                    chg.finish_time_text.as_deref().unwrap_or("--:--"),
                    chg.charge_kw.unwrap_or(0.0)
                )
            } else if chg.plug_connected {
                "Plug: Connected (idle)".to_string()
            } else {
                "Plug: Unplugged".to_string()
            },
        },
    );

    let spd_val = t
        .speed_kmh
        .map(|kmh| {
            if units.speed_unit == "mph" {
                format!("{:.0} mph", kmh * 0.621_371)
            } else {
                format!("{kmh:.0} km/h")
            }
        })
        .unwrap_or_else(|| "--".to_string());
    rows.insert(
        "DIAG_POWERTRAIN".to_string(),
        DiagRow {
            title: format!(
                "Powertrain ({}{} - {})",
                prof.vehicle_type.to_ascii_uppercase(),
                if t.demo { " DEMO" } else { " LIVE" },
                prof.mode.to_ascii_uppercase()
            ),
            detail: format!(
                "Efficiency: {} {} | Secondary: {} | Speed: {} @ {:.0} rpm",
                sum.hero.value,
                sum.hero.unit,
                sum.sub_text,
                spd_val,
                t.rpm.unwrap_or(0.0)
            ),
        },
    );

    rows.insert(
        "DIAG_BATTERY".to_string(),
        DiagRow {
            title: "HV Battery (Charge / Power / Temp)".to_string(),
            detail: format!(
                "SoC: {} | Power: {} | Temp: {}",
                t.soc
                    .map(|s| format!("{s:.1}%"))
                    .unwrap_or_else(|| "--".to_string()),
                t.hv_kw
                    .map(|kw| format!("{kw:.1} kW"))
                    .unwrap_or_else(|| "--".to_string()),
                fmt_temp_diag(t.batt_temp_c, &units.temp_unit)
            ),
        },
    );

    let mut temps_detail = format!(
        "Oil: {} | Cool: {} | GBX: {} | Cabin: {} | IAT: {}",
        fmt_temp_diag(t.oil_temp_c, &units.temp_unit),
        fmt_temp_diag(t.coolant_temp_c, &units.temp_unit),
        fmt_temp_diag(t.gearbox_oil_c, &units.temp_unit),
        fmt_temp_diag(t.cabin_temp_c, &units.temp_unit),
        fmt_temp_diag(t.iat_c, &units.temp_unit)
    );
    if t.warmup.phase != "off" && !t.warmup.label.is_empty() {
        if t.warmup.phase == "warming" {
            if let Some(slope) = t.warmup.oil_slope_c_per_min.filter(|v| v.is_finite()) {
                temps_detail.push_str(&format!(" | {} ({slope:+.1}\u{00B0}C/m)", t.warmup.label));
            } else {
                temps_detail.push_str(&format!(" | {}", t.warmup.label));
            }
        } else {
            temps_detail.push_str(&format!(" | {}", t.warmup.label));
        }
    }
    rows.insert(
        "DIAG_TEMPS".to_string(),
        DiagRow {
            title: "Engine, Gearbox & Cabin Temperatures".to_string(),
            detail: temps_detail,
        },
    );

    let dsc_detail = match &t.dsc_brake {
        Some(dsc) => format!(
            "Caliper: {} | K1/K2: {}/{}",
            fmt_bar_diag(dsc.caliper_bar),
            fmt_bar_diag(dsc.k1_bar),
            fmt_bar_diag(dsc.k2_bar)
        ),
        None if t.demo => {
            "Demo mode (connect to car for live DSC 0x29 hydraulic pressure & 30s probe)"
                .to_string()
        }
        None => "Caliper: -- | K1/K2: --/--".to_string(),
    };
    rows.insert(
        "DIAG_BRAKE_ECU".to_string(),
        DiagRow {
            title: "Brake ECU (DSC 0x29)".to_string(),
            detail: dsc_detail,
        },
    );

    rows.insert(
        "DIAG_CHASSIS".to_string(),
        DiagRow {
            title: "Gearbox & Friction Brake".to_string(),
            detail: format!(
                "Stage: {} | Gear: {} | Brake: {:.2}g ({})",
                t.stage.as_deref().unwrap_or("--"),
                t.gear
                    .map(|g| g.to_string())
                    .unwrap_or_else(|| "--".to_string()),
                t.friction_g,
                fmt_bar_diag(t.brake_bar)
            ),
        },
    );

    let v12_str = match (t.v12, t.soc_12v) {
        (Some(v), Some(s)) => format!("{v:.2}V {:.0}%", s),
        (Some(v), None) => format!("{v:.2}V"),
        (None, Some(s)) => format!("{s:.0}%"),
        (None, None) => "--".to_string(),
    };
    rows.insert(
        "DIAG_UDS".to_string(),
        DiagRow {
            title: format!(
                "Read-Only UDS & Aux Telemetry (Units: {})",
                units.system.to_ascii_uppercase()
            ),
            detail: format!(
                "UDS sent={} ok={} miss={} blk={} | 12V: {} | Alerts: {}",
                t.uds_stats.sent,
                t.uds_stats.replies,
                t.uds_stats.missed,
                t.uds_stats.blocked,
                v12_str,
                prof.alerts
                    .first()
                    .map(|a| a.label.as_str())
                    .unwrap_or("Nominal")
            ),
        },
    );

    let _ = DEFAULT_WIDGET_ORDER;
    DiagSnapshot { rows }
}

fn fmt_temp_diag(c: Option<f32>, temp_unit: &str) -> String {
    match c {
        Some(v) if v.is_finite() => {
            if temp_unit == "F" {
                format!("{:.0} F", v * 1.8 + 32.0)
            } else {
                format!("{v:.0} C")
            }
        }
        _ => "--".to_string(),
    }
}

fn fmt_bar_diag(bar: Option<f32>) -> String {
    match bar {
        Some(v) if v.is_finite() => format!("{v:.1}b"),
        _ => "--".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_ipc_{}_{}_{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    struct RecordingHooks {
        settings_changes: AtomicU64,
        demand_diag: AtomicBool,
        demand_cal: AtomicBool,
        repaints: AtomicU64,
        uds_triggers: AtomicU64,
        probe_path: String,
    }

    impl IpcActionHooks for RecordingHooks {
        fn on_settings_changed(&self, _settings: &Settings) {
            self.settings_changes.fetch_add(1, Ordering::SeqCst);
        }
        fn on_ui_demand_changed(&self, diag_visible: bool, cal_active: bool) {
            self.demand_diag.store(diag_visible, Ordering::SeqCst);
            self.demand_cal.store(cal_active, Ordering::SeqCst);
        }
        fn on_repaint_requested(&self) {
            self.repaints.fetch_add(1, Ordering::SeqCst);
        }
        fn on_trigger_uds_read(&self) -> bool {
            self.uds_triggers.fetch_add(1, Ordering::SeqCst);
            true
        }
        fn on_start_probe(&self, duration_sec: u32) -> (u32, String) {
            (duration_sec, self.probe_path.clone())
        }
    }

    fn send_cmd(
        writer: &mut UnixStream,
        reader: &mut BufReader<UnixStream>,
        cmd: &Value,
    ) -> Value {
        let mut raw = serde_json::to_vec(cmd).unwrap();
        raw.push(b'\n');
        writer.write_all(&raw).unwrap();
        writer.flush().unwrap();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).unwrap();
            assert!(n > 0, "unexpected EOF waiting for reply");
            let val: Value = serde_json::from_str(&line).unwrap();
            if val.get("type").and_then(Value::as_str) == Some("reply") {
                return val;
            }
        }
    }

    #[test]
    fn full_ipc_v1_lifecycle_commands_and_disconnect_cleanup() {
        let dir = temp_dir("lifecycle");
        let sock = dir.join("control.sock");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        logger.info("startup log entry for get_logs");

        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let hooks = Arc::new(RecordingHooks {
            settings_changes: AtomicU64::new(0),
            demand_diag: AtomicBool::new(false),
            demand_cal: AtomicBool::new(false),
            repaints: AtomicU64::new(0),
            uds_triggers: AtomicU64::new(0),
            probe_path: dir.join("brake-probe.log").to_string_lossy().into_owned(),
        });

        let state = Arc::new(DaemonControlState::new(
            settings,
            profiles,
            cal,
            Arc::clone(&logger),
            hooks.clone(),
        ));
        let server = IpcServer::start(
            sock.clone(),
            Arc::clone(&state),
            PeerAuthPolicy::default_mgu(),
            Arc::clone(&logger),
        )
        .unwrap();

        let sock_mode = fs::metadata(&sock).unwrap().permissions().mode() & 0o777;
        assert_eq!(sock_mode, 0o660);

        let stream = UnixStream::connect(&sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut writer = stream;

        // 1. hello
        let hello = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"hello","rid":"1","client":"cluster_metrics"}),
        );
        assert_eq!(hello["ok"], true);
        assert_eq!(hello["api"], 1);
        assert_eq!(hello["settings"]["hudRightSlot"], "auto");
        assert_eq!(hello["settings"]["hudColorTheme"], "auto");
        assert_eq!(hello["settings"]["hudLeftYield"], "auto");

        // 2. set_setting (valid + invalid + no_driver_profile)
        let s_ok = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"2","key":"hudColorTheme","value":"cyan"}),
        );
        assert_eq!(s_ok["ok"], true);
        assert_eq!(s_ok["value"], "cyan");
        assert_eq!(hooks.settings_changes.load(Ordering::SeqCst), 1);

        let s_bad = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"3","key":"hudColorTheme","value":"invalid"}),
        );
        assert_eq!(s_bad["ok"], false);
        assert_eq!(s_bad["code"], "invalid_value");

        let s_dp = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"4","key":"driverProfileOwn","value":true}),
        );
        assert_eq!(s_dp["ok"], false);
        assert_eq!(s_dp["code"], "no_driver_profile");

        // 3. set_settings (batch + position guide trigger)
        let batch = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_settings","rid":"5","values":{"hudNudgeX":10,"hudNudgeY":-20}}),
        );
        assert_eq!(batch["ok"], true);
        assert_eq!(batch["settings"]["hudNudgeX"], 10);

        let mut check_snap = RenderSnapshot::default();
        state.overlay_interactive_state(&mut check_snap);
        assert_eq!(check_snap.position_guide, "hud");

        let clr = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"clear_position_guide","rid":"5b"}),
        );
        assert_eq!(clr["ok"], true);
        state.overlay_interactive_state(&mut check_snap);
        assert!(check_snap.position_guide.is_empty());

        // 4. reset_widget_order
        let _ = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"6a","key":"widgetOrder","value":"health,media,efficiency,performance"}),
        );
        let rwo = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"reset_widget_order","rid":"6"}),
        );
        assert_eq!(rwo["ok"], true);
        assert_eq!(rwo["widgetOrder"], DEFAULT_WIDGET_ORDER);

        // 5. backdrop_cal
        let cal_r = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"backdrop_cal","rid":"7","action":"nudge","dx":5,"dy":-5}),
        );
        assert_eq!(cal_r["ok"], true);
        assert_eq!(cal_r["cal"]["isCustom"], true);

        // 6. set_alert_preview (toggle on & clear)
        let ap_on = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_alert_preview","rid":"8","key":"tpms_low"}),
        );
        assert_eq!(ap_on["ok"], true);
        assert_eq!(ap_on["alertPreview"]["activeKeys"], json!(["tpms_low"]));
        let ap_clr = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_alert_preview","rid":"8b","key":null}),
        );
        assert_eq!(ap_clr["ok"], true);
        assert_eq!(ap_clr["alertPreview"]["activeKeys"], json!([]));

        // 7 & 8. trigger_uds_read & start_probe_30s
        let uds = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"trigger_uds_read","rid":"9"}),
        );
        assert_eq!(uds["ok"], true);
        assert_eq!(uds["reading"], true);
        assert_eq!(hooks.uds_triggers.load(Ordering::SeqCst), 1);

        let probe = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"start_probe_30s","rid":"10","durationSec":30}),
        );
        assert_eq!(probe["ok"], true);
        assert_eq!(probe["probeRemainingSec"], 30);

        // 9. subscribe_ui("diag") -> embeds all 14 DIAG_* rows + sets diag demand
        let sub_diag = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"subscribe_ui","rid":"11","mode":"diag"}),
        );
        assert_eq!(sub_diag["ok"], true);
        assert!(hooks.demand_diag.load(Ordering::SeqCst));
        let diag_rows = sub_diag["snapshot"]["diag"]["rows"].as_object().unwrap();
        assert_eq!(diag_rows.len(), 14);
        assert!(diag_rows.contains_key("DIAG_LANG"));
        assert!(diag_rows.contains_key("DIAG_UDS"));

        // 10. get_logs
        let logs = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"get_logs","rid":"12"}),
        );
        assert_eq!(logs["ok"], true);
        assert!(!logs["files"].as_array().unwrap().is_empty());

        // Graceful disconnect must immediately clear diag demand & subscriber count.
        drop(reader);
        drop(writer);
        let deadline = Instant::now() + Duration::from_secs(2);
        while hooks.demand_diag.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!hooks.demand_diag.load(Ordering::SeqCst));
        assert_eq!(state.active_subscriber_count(), 0);

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unauthorized_peer_is_immediately_disconnected() {
        let dir = temp_dir("unauth");
        let sock = dir.join("control.sock");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let state = Arc::new(DaemonControlState::new(
            settings,
            profiles,
            cal,
            Arc::clone(&logger),
            Arc::new(NoopActionHooks),
        ));
        // Disallow current non-root test user by setting impossible allowlist UIDs/GIDs.
        let strict = PeerAuthPolicy::with_allowlist(vec![999_998], vec![999_999]);
        let server = IpcServer::start(sock.clone(), state, strict, logger).unwrap();

        let current_uid = unsafe { libc::geteuid() };
        if current_uid != 0 {
            let mut stream = UnixStream::connect(&sock).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let _ = stream.write_all(b"{\"op\":\"hello\"}\n");
            let mut buf = [0u8; 64];
            let res = stream.read(&mut buf);
            // Server must close immediately with 0 bytes (or ECONNRESET/EPIPE).
            assert!(matches!(res, Ok(0) | Err(_)));
        }

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn subscribe_pushes_snapshots_and_stops_cleanly_on_off() {
        let dir = temp_dir("sub_push");
        let sock = dir.join("control.sock");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let hooks = Arc::new(RecordingHooks {
            settings_changes: AtomicU64::new(0),
            demand_diag: AtomicBool::new(false),
            demand_cal: AtomicBool::new(false),
            repaints: AtomicU64::new(0),
            uds_triggers: AtomicU64::new(0),
            probe_path: String::new(),
        });
        let state = Arc::new(DaemonControlState::new(
            settings,
            profiles,
            cal,
            Arc::clone(&logger),
            hooks.clone(),
        ));
        let server = IpcServer::start(
            sock.clone(),
            Arc::clone(&state),
            PeerAuthPolicy::default_mgu(),
            logger,
        )
        .unwrap();

        let stream = UnixStream::connect(&sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_millis(800)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut writer = stream;

        // Subscribe in "cal" mode -> cal object present & cal demand active.
        let sub = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"subscribe_ui","rid":"s1","mode":"cal"}),
        );
        assert_eq!(sub["ok"], true);
        assert_eq!(sub["mode"], "cal");
        assert!(sub["snapshot"]["cal"].is_object());
        assert!(sub["snapshot"]["diag"].is_null());
        assert!(hooks.demand_cal.load(Ordering::SeqCst));

        // Receive an unsolicited periodic snapshot push (250ms cadence in cal mode).
        let mut line = String::new();
        let n = reader.read_line(&mut line).unwrap();
        assert!(n > 0);
        let pushed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(pushed["type"], "snapshot");
        assert_eq!(pushed["mode"], "cal");
        assert!(pushed["cal"].is_object());

        // Switch to "off" -> cal demand clears and zero pushes arrive afterward.
        let off = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"subscribe_ui","rid":"s2","mode":"off"}),
        );
        assert_eq!(off["ok"], true);
        assert!(!hooks.demand_cal.load(Ordering::SeqCst));
        assert_eq!(state.active_subscriber_count(), 0);

        reader
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(450)))
            .unwrap();
        let mut quiet = String::new();
        let res = reader.read_line(&mut quiet);
        assert!(
            res.is_err(),
            "expected zero pushes after subscribe_ui off, got: {quiet}"
        );

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_driver_profile_switching_and_error_cases() {
        let dir = temp_dir("errors");
        let sock = dir.join("control.sock");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let state = Arc::new(DaemonControlState::new(
            settings,
            profiles,
            cal,
            Arc::clone(&logger),
            Arc::new(NoopActionHooks),
        ));
        let server = IpcServer::start(
            sock.clone(),
            Arc::clone(&state),
            PeerAuthPolicy::default_mgu(),
            logger,
        )
        .unwrap();

        let stream = UnixStream::connect(&sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut writer = stream;

        // Malformed JSON -> invalid_request
        writer.write_all(b"{bad json\n").unwrap();
        writer.flush().unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let bad: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["code"], "invalid_request");

        // Unknown op -> unknown_op
        let unk = send_cmd(&mut writer, &mut reader, &json!({"op":"bogus","rid":"e1"}));
        assert_eq!(unk["ok"], false);
        assert_eq!(unk["code"], "unknown_op");

        // Unknown setting -> invalid_setting
        let unk_set = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"e2","key":"noSuchKey","value":true}),
        );
        assert_eq!(unk_set["ok"], false);
        assert_eq!(unk_set["code"], "invalid_setting");

        // Activate BMW driver profile and switch to own settings via IPC.
        assert!(state.apply_driver_profile_event("KeyFob_Driver1"));
        let own_on = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"p1","key":"driverProfileOwn","value":true}),
        );
        assert_eq!(own_on["ok"], true);
        assert_eq!(own_on["driverProfile"]["own"], true);
        let _ = send_cmd(
            &mut writer,
            &mut reader,
            &json!({"op":"set_setting","rid":"p2","key":"hudRightSlot","value":"rpm_torque"}),
        );

        // Switch to second driver -> reverts to shared ("auto").
        assert!(state.apply_driver_profile_event("KeyFob_Driver2"));
        let hello2 = send_cmd(&mut writer, &mut reader, &json!({"op":"hello","rid":"p3"}));
        assert_eq!(hello2["settings"]["hudRightSlot"], "auto");
        assert_eq!(hello2["driverProfile"]["own"], false);

        // Oversized line (> 64 KiB) -> error reply & disconnect.
        let huge = format!("{{\"op\":\"hello\",\"pad\":\"{}\"}}\n", "a".repeat(IPC_MAX_LINE_BYTES + 128));
        let _ = writer.write_all(huge.as_bytes());
        let _ = writer.flush();
        line.clear();
        let n = reader.read_line(&mut line).unwrap_or(0);
        if n > 0 {
            let over: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(over["ok"], false);
            assert_eq!(over["code"], "invalid_request");
        }

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backdrop_cal_active_syncs_with_subscribe_and_clears_on_unsubscribed_disconnect() {
        let dir = temp_dir("cal_cleanup");
        let sock = dir.join("control.sock");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let hooks = Arc::new(RecordingHooks {
            settings_changes: AtomicU64::new(0),
            demand_diag: AtomicBool::new(false),
            demand_cal: AtomicBool::new(false),
            repaints: AtomicU64::new(0),
            uds_triggers: AtomicU64::new(0),
            probe_path: String::new(),
        });
        let state = Arc::new(DaemonControlState::new(
            settings,
            profiles,
            cal,
            Arc::clone(&logger),
            hooks.clone(),
        ));
        let server = IpcServer::start(
            sock.clone(),
            Arc::clone(&state),
            PeerAuthPolicy::default_mgu(),
            logger,
        )
        .unwrap();

        // Case 1: unsubscribed client calls backdrop_cal(set_active=true) then disconnects abruptly.
        let repaints_before;
        {
            let stream = UnixStream::connect(&sock).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;

            let r = send_cmd(
                &mut writer,
                &mut reader,
                &json!({"op":"backdrop_cal","rid":"c1","action":"set_active","active":true}),
            );
            assert_eq!(r["ok"], true);
            assert_eq!(r["cal"]["active"], true);
            assert!(hooks.demand_cal.load(Ordering::SeqCst));
            repaints_before = hooks.repaints.load(Ordering::SeqCst);
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        while hooks.demand_cal.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!hooks.demand_cal.load(Ordering::SeqCst));
        assert_eq!(state.ui_demand(), (false, false));
        assert!(hooks.repaints.load(Ordering::SeqCst) > repaints_before);

        // Case 2: subscribe_ui("cal") + backdrop_cal("get") and ("set_step") both report cal.active == true.
        {
            let stream = UnixStream::connect(&sock).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;

            let sub = send_cmd(
                &mut writer,
                &mut reader,
                &json!({"op":"subscribe_ui","rid":"c2","mode":"cal"}),
            );
            assert_eq!(sub["ok"], true);
            assert_eq!(sub["snapshot"]["cal"]["active"], true);

            let got = send_cmd(
                &mut writer,
                &mut reader,
                &json!({"op":"backdrop_cal","rid":"c3","action":"get"}),
            );
            assert_eq!(got["ok"], true);
            assert_eq!(got["cal"]["active"], true);

            let stepped = send_cmd(
                &mut writer,
                &mut reader,
                &json!({"op":"backdrop_cal","rid":"c4","action":"set_step","step":15}),
            );
            assert_eq!(stepped["ok"], true);
            assert_eq!(stepped["cal"]["active"], true);
            assert_eq!(stepped["cal"]["step"], 15);
        }

        let deadline2 = Instant::now() + Duration::from_secs(2);
        while hooks.demand_cal.load(Ordering::SeqCst) && Instant::now() < deadline2 {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(state.ui_demand(), (false, false));

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tpms_preview_populates_schematic_and_nav_previews_cycle_every_4s() {
        let dir = temp_dir("preview_tpms");
        let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));
        logger.set_mirror_stderr(false);
        let settings = SettingsStore::load(&dir, Some(&logger)).unwrap();
        let profiles = DriverProfileStore::load(&dir, &settings.snapshot());
        let cal = BackdropCalibrationStore::load(&dir, None);
        let state = DaemonControlState::new(
            settings,
            profiles,
            cal,
            logger,
            Arc::new(NoopActionHooks),
        );

        let _ = state.handle_alert_preview(Some("p1".to_string()), Some("tpms_low"));
        let _ = state.handle_alert_preview(Some("p2".to_string()), Some("nav_traffic"));
        let _ = state.handle_alert_preview(Some("p3".to_string()), Some("nav_camera"));

        let mut snap = RenderSnapshot::default();
        snap.telemetry.tpms.rr.pressure_bar = Some(2.70);
        state.overlay_interactive_state(&mut snap);

        assert_eq!(snap.preview_alerts.len(), 1);
        let tpms_alert = &snap.preview_alerts[0];
        let pt = tpms_alert
            .preview_tpms
            .as_ref()
            .expect("tpms_low preview must populate preview_tpms");
        assert!((pt.fl.pressure_bar.unwrap() - 1.93).abs() < 0.01);
        assert!((pt.rr.pressure_bar.unwrap() - 2.70).abs() < 0.01);
        assert_eq!(
            snap.preview_hud_nav_alert
                .as_ref()
                .and_then(|a| a.preview_key.as_deref()),
            Some("nav_traffic")
        );

        // Verify deterministic 4-second cycling across multiple HUD nav previews.
        assert_eq!(select_preview_hud_nav_index(2, 0), 0);
        assert_eq!(select_preview_hud_nav_index(2, 3_999), 0);
        assert_eq!(select_preview_hud_nav_index(2, 4_000), 1);
        assert_eq!(select_preview_hud_nav_index(2, 8_000), 0);

        // Verify record_last_right_widget persists to settings.json cleanly.
        state.record_last_right_widget("performance");
        assert_eq!(state.settings_snapshot().last_right_widget, "performance");
        let reloaded = SettingsStore::load(&dir, None).unwrap();
        assert_eq!(reloaded.snapshot().last_right_widget, "performance");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diag_render_surfaces_conflict_sleep_budget_and_refused_health() {
        let snap = RenderSnapshot::default();
        let settings = Settings::default();
        let dp = DriverProfileStatus::default();
        let sum = RenderSummary {
            ready: true,
            connected: true,
            conflict_slot: Some("0x202".to_string()),
            panel_slot: Some("0x202".to_string()),
            hud_yielded_to_nav: true,
            hud_yield_reason: Some("mini-map".to_string()),
            cap_note: Some("300KB/s (congestion)".to_string()),
            image_stats_note: Some("full=2 part=8 kb=120 cache_kb=64".to_string()),
            quarantine: Some("panel_slow".to_string()),
            refused: Some("layer_limit".to_string()),
            layer_count: 9,
            pixel_bytes_total: 2 * 1_048_576,
            font_tag: "BMW TTF".to_string(),
            ..Default::default()
        };

        let diag = build_diag_snapshot(&snap, &sum, &settings, &dp);
        let row = diag.rows.get("DIAG_RENDER").expect("DIAG_RENDER present");
        assert!(row.title.contains("BMW TTF"));
        assert!(row.detail.contains("BLOCKS POWER GAUGE"));
        assert!(row.detail.contains("HUD yielded (mini-map)"));
        assert!(row.detail.contains("Cap 300KB/s (congestion)"));
        assert!(row.detail.contains("Frames full=2 part=8"));
        assert!(row.detail.contains("Quarantined: panel_slow"));
        assert!(row.detail.contains("Refused: layer_limit"));

        let mut sleep_snap = RenderSnapshot::default();
        sleep_snap.telemetry.car_condition = Some(2);
        sleep_snap.telemetry.hu_off = true;
        let sleep_sum = RenderSummary {
            sleep_yield: true,
            ..Default::default()
        };
        let sleep_diag = build_diag_snapshot(&sleep_snap, &sleep_sum, &settings, &dp);
        assert!(sleep_diag.rows["DIAG_RENDER"]
            .detail
            .contains("sleep release (cond=2, huOff=1)"));
    }

    #[test]
    fn diag_temps_surfaces_warmup_and_cooldown_only_when_active() {
        let settings = Settings::default();
        let dp = DriverProfileStatus::default();
        let sum = RenderSummary::default();

        let mut snap = RenderSnapshot::default();
        let off_diag = build_diag_snapshot(&snap, &sum, &settings, &dp);
        let off_detail = &off_diag.rows["DIAG_TEMPS"].detail;
        assert!(!off_detail.contains("WARM") && !off_detail.contains("COOL"));

        snap.telemetry.warmup = crate::types::WarmupCooldownSnapshot {
            phase: "warming".to_string(),
            eta_sec: Some(240),
            label: "WARM ~4m".to_string(),
            oil_slope_c_per_min: Some(3.2),
            target_oil_c: 70.0,
            turbo_heat_pct: 12.0,
        };
        let warm_diag = build_diag_snapshot(&snap, &sum, &settings, &dp);
        assert!(warm_diag.rows["DIAG_TEMPS"]
            .detail
            .contains(" | WARM ~4m (+3.2\u{00B0}C/m)"));

        snap.telemetry.warmup = crate::types::WarmupCooldownSnapshot {
            phase: "cooldown".to_string(),
            eta_sec: Some(45),
            label: "COOL 45s".to_string(),
            oil_slope_c_per_min: None,
            target_oil_c: 70.0,
            turbo_heat_pct: 62.0,
        };
        let cool_diag = build_diag_snapshot(&snap, &sum, &settings, &dp);
        assert!(cool_diag.rows["DIAG_TEMPS"].detail.ends_with(" | COOL 45s"));
    }
}
