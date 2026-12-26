use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Resolved display units used across domain formatters, renderer, and IPC snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedUnits {
    pub system: String,
    pub temp_unit: String,
    pub speed_unit: String,
    pub dist_unit: String,
    pub fuel_eff_unit: String,
    pub ev_eff_unit: String,
    pub press_unit: String,
    #[serde(default)]
    pub car_temp_unit: String,
}

impl Default for ResolvedUnits {
    fn default() -> Self {
        Self {
            system: "us".to_string(),
            temp_unit: "F".to_string(),
            speed_unit: "mph".to_string(),
            dist_unit: "mi".to_string(),
            fuel_eff_unit: "mpg_us".to_string(),
            ev_eff_unit: "mi_kwh".to_string(),
            press_unit: "psi".to_string(),
            car_temp_unit: "F".to_string(),
        }
    }
}

/// Active iDrive display language metadata from HMIContext / HMIContext2.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayLanguageInfo {
    pub valid: bool,
    pub enum_name: String,
    pub locale: String,
    pub app_lang: String,
    pub source: String,
}

/// Per-BMW-driver-profile status reported via IPC `hello` and snapshots.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverProfileStatus {
    pub profile_id: Option<String>,
    pub short_id: String,
    pub own: bool,
    pub known_profiles: u32,
}

/// Pixel-calibrated 1920x720 right-wing backdrop curve geometry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WingGeometry {
    pub top: Vec<[i32; 2]>,
    pub handle_bottom: Vec<[i32; 2]>,
    pub outer: Vec<[i32; 2]>,
    pub inner: Vec<[i32; 2]>,
    pub bottom_y: i32,
    pub rev: u64,
    pub is_custom: bool,
}

impl Default for WingGeometry {
    fn default() -> Self {
        Self {
            top: vec![
                [1246, 90],
                [1295, 94],
                [1345, 99],
                [1395, 104],
                [1445, 110],
            ],
            handle_bottom: vec![
                [1246, 92],
                [1249, 99],
                [1256, 106],
                [1304, 111],
                [1344, 116],
                [1364, 122],
            ],
            outer: vec![
                [110, 1445],
                [119, 1495],
                [127, 1531],
                [133, 1551],
                [138, 1566],
                [145, 1582],
                [154, 1598],
                [164, 1613],
                [173, 1626],
                [198, 1658],
                [228, 1692],
                [254, 1718],
                [268, 1731],
                [284, 1744],
                [299, 1754],
                [316, 1762],
                [332, 1767],
                [348, 1769],
                [364, 1768],
                [380, 1763],
                [396, 1756],
                [425, 1743],
                [455, 1727],
                [485, 1709],
                [515, 1690],
                [545, 1668],
                [573, 1645],
                [586, 1627],
                [597, 1602],
                [601, 1576],
            ],
            inner: vec![
                [122, 1364],
                [132, 1376],
                [142, 1385],
                [285, 1485],
                [303, 1495],
                [319, 1502],
                [336, 1507],
                [352, 1509],
                [366, 1508],
                [380, 1506],
                [394, 1502],
                [407, 1497],
                [600, 1416],
            ],
            bottom_y: 600,
            rev: 1,
            is_custom: false,
        }
    }
}

/// Interactive backdrop calibration state shared between IPC and renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackdropCalState {
    pub active: bool,
    pub curve: String,
    pub point_idx: usize,
    pub step: i32,
    pub saved: bool,
    pub is_custom: bool,
    pub x: i32,
    pub y: i32,
    pub count: usize,
    pub bottom_y: i32,
    pub path: String,
    #[serde(skip_serializing, default)]
    pub geometry: WingGeometry,
}

impl Default for BackdropCalState {
    fn default() -> Self {
        let geometry = WingGeometry::default();
        let first = geometry.outer[0];
        Self {
            active: false,
            curve: "outer".to_string(),
            point_idx: 0,
            step: 5,
            saved: false,
            is_custom: false,
            x: first[1],
            y: first[0],
            count: geometry.outer.len(),
            bottom_y: geometry.bottom_y,
            path: String::new(),
            geometry,
        }
    }
}

/// Last gearbox shift event recorded by the powertrain tracker.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftInfo {
    pub from: i32,
    pub to: i32,
    pub duration_ms: Option<u32>,
}

/// ZF 8HP / automatic gearbox clutch and shaft telemetry.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GearboxSnapshot {
    pub clutch_state: Option<String>,
    pub shaft_rpm: Option<f32>,
    pub slip_rpm: Option<f32>,
    pub input_torque_nm: Option<f32>,
    pub last_shift: Option<ShiftInfo>,
}

/// Single corner tire pressure and temperature sample.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TireSnapshot {
    pub pressure_bar: Option<f32>,
    pub target_bar: Option<f32>,
    pub temp_c: Option<f32>,
}

/// Four-corner TPMS snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TpmsSnapshot {
    pub fl: TireSnapshot,
    pub fr: TireSnapshot,
    pub rl: TireSnapshot,
    pub rr: TireSnapshot,
}

/// Plug-in AC/DC charging session state and ETA prognosis.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ChargingSnapshot {
    pub active: bool,
    pub plug_connected: bool,
    pub plug_locked: bool,
    pub precon_active: bool,
    pub charge_kw: Option<f32>,
    pub max_amps: Option<f32>,
    pub finish_time_text: Option<String>,
    pub remain_text: Option<String>,
    pub lsc_status: Option<String>,
    pub source: Option<String>,
}

/// Media playback metadata, cover artwork bytes, and BC button state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MediaSnapshot {
    pub active: bool,
    pub playing: bool,
    pub source: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub elapsed_sec: Option<f32>,
    pub remain_sec: Option<f32>,
    pub total_sec: Option<f32>,
    pub frac: Option<f32>,
    pub track_since_ms: u64,
    pub bc_step: i64,
    pub bc_clicks: u64,
    pub last_bc_source: Option<String>,
    pub raw_shape: Option<String>,
    pub raw_stalk: Option<i32>,
    pub raw_kombi_sel: Option<String>,
    pub cover_rev: u64,
    #[serde(skip)]
    pub cover_art_bytes: Option<Vec<u8>>,
    pub cover_diag: Option<String>,
    pub cover_source: Option<String>,
    pub hmi_cover_frames: Option<String>,
    pub active_mp_instance: Option<String>,
}

/// Radar/camera lead-car headway measurement.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HeadwaySnapshot {
    pub active: bool,
    pub gap_m: Option<f32>,
    pub headway_sec: Option<f32>,
    pub rel_speed_kmh: Option<f32>,
    pub status: Option<String>,
    pub raw_gap_x: Option<i32>,
    pub raw_gap_8: Option<i32>,
}

/// Follow-on ("then") maneuver paired with the hero turn maneuver.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavThenManeuver {
    pub kind: String,
    pub dir: String,
    pub dist: String,
    pub unit: String,
    pub metres: Option<f32>,
}

/// Primary HUD turn-by-turn maneuver state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavManeuver {
    pub kind: String,
    pub dir: String,
    pub geom: String,
    pub exit: Option<u32>,
    pub exit_angle: Option<i32>,
    pub side: Option<String>,
    pub flag: Option<String>,
    pub stop: bool,
    pub dist: String,
    pub unit: String,
    pub metres: Option<f32>,
    pub countdown_frac: Option<f32>,
    pub uk: bool,
    pub road: String,
    pub exit_badge: String,
    pub shields: Vec<String>,
    pub then: Option<NavThenManeuver>,
}

/// Single lane column in flat upright lane guidance.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavLaneItem {
    pub follows: Vec<String>,
    pub others: Vec<String>,
    pub hi: bool,
    pub info: Option<String>,
}

/// Active and upcoming 2-tier lane guidance row + ego car lane position.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavLanes {
    pub lanes: Vec<NavLaneItem>,
    pub markers: Vec<String>,
    pub rec: Vec<usize>,
    pub ego_lane: Option<usize>,
    pub next: Vec<NavLaneItem>,
    pub anim: f32,
}

/// Destination ETA and remaining route distance.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavEta {
    pub arrival_text: String,
    pub remaining_dist_text: String,
    pub travel_time_sec: Option<u32>,
}

/// Aggregated HUD navigation, mini-map detection, and lane guidance state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NavSnapshot {
    pub route_active: bool,
    pub has_lanes: bool,
    pub woc_hud_showing: bool,
    pub mini_map_active: bool,
    pub mini_map_reason: Option<String>,
    pub no_turn_fallback: bool,
    pub guide: Option<String>,
    pub maneuver: Option<NavManeuver>,
    pub lanes: Option<NavLanes>,
    pub eta: Option<NavEta>,
    pub summary: Option<String>,
    pub grc_diag: Option<String>,
    pub hud_slots: Option<String>,
    pub lane_animating: bool,
}

/// Proportional traffic flow span inside the HUD traffic progress pill.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrafficSegment {
    pub flow: String,
    pub weight: f32,
}

/// Waze-style segmented traffic jam ribbon.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrafficRibbon {
    pub segments: Vec<TrafficSegment>,
    pub length_m: f32,
    pub length_dist: String,
    pub length_unit: String,
    pub delay_sec: u32,
    pub delay_text: String,
    pub severity_level: String,
    pub progress_frac: f32,
}

/// HUD road hazard / traffic alert pill.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HudHazardAlert {
    pub id: String,
    pub source: String,
    pub icon: String,
    pub title: String,
    pub subtitle: String,
    pub dist: Option<String>,
    pub unit: Option<String>,
    pub metres: Option<f32>,
    pub length_m: Option<f32>,
    pub length_dist: Option<String>,
    pub length_unit: Option<String>,
    pub severity: String,
    pub inside: bool,
    pub presentation: String,
    pub traffic: Option<TrafficRibbon>,
    pub hud_text: String,
    pub preview_key: Option<String>,
}

/// Diagnostic counters for HUD road alerts & auto-yield.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HudAlertsStats {
    pub rendered: u64,
    pub yielded: u64,
    pub unseen_logged: u64,
    pub watchers: u32,
    pub last_event: Option<String>,
}

/// HUD hazard alert & auto-yield status.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HudAlertsSnapshot {
    pub yield_hud: bool,
    pub safety_yield: bool,
    pub yield_reason: Option<String>,
    pub active_alert: Option<HudHazardAlert>,
    pub stats: HudAlertsStats,
    pub log_path: Option<String>,
}

/// DSC 0x29 hydraulic brake diagnostic details (read-only UDS).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DscBrakeDiag {
    pub sgbd: Option<String>,
    pub did: Option<String>,
    pub caliper_bar: Option<f32>,
    pub k1_bar: Option<f32>,
    pub k2_bar: Option<f32>,
    pub ch4_bar: Option<f32>,
    pub ch8_bar: Option<f32>,
    pub weg_ist_mm: Option<f32>,
    pub weg_leer_mm: Option<f32>,
    pub regen_ist_nm: Option<f32>,
    pub nrc: Option<String>,
}

/// Read-only UDS transport statistics.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UdsStatsDiag {
    pub sent: u64,
    pub replies: u64,
    pub missed: u64,
    pub silent: u64,
    pub blocked: u64,
    pub ipc_active: bool,
    pub sme_silent: bool,
}

/// Process CPU & memory diagnostics sample.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PerfSnapshot {
    pub cpu_pct: Option<f32>,
    pub rss_kb: Option<u64>,
    pub peak_rss_kb: Option<u64>,
    pub threads: Option<u32>,
    pub summary: String,
}

/// Per-domain vehicle alert card (TPMS / thermals / electrical / brakes).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DomainAlert {
    pub id: String,
    pub page: String,
    pub severity: String,
    pub title: String,
    pub label: String,
    pub hero_val: String,
    pub detail: String,
    pub advice: String,
    pub hud_text: String,
    pub corner: Option<String>,
    pub preview_key: Option<String>,
    pub seq: u32,
    pub preview_tpms: Option<TpmsSnapshot>,
}

/// Instantaneous efficiency tracker output.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EfficiencySnapshot {
    pub ev_km_per_kwh: Option<f32>,
    pub fuel_l_per_100km: Option<f32>,
    pub l_per_hour: Option<f32>,
    pub is_dfco: bool,
    pub is_ev_regen: bool,
}

/// Vehicle profile evaluation output (powertrain, mode, cold state, active alerts).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VehicleProfileSnapshot {
    pub vehicle_type: String,
    pub detected_type: Option<String>,
    pub chassis: Option<String>,
    pub detection_source: Option<String>,
    pub engine_on: bool,
    pub mode: String,
    pub is_ev: bool,
    pub is_cold: bool,
    pub cold_ceiling_rpm: Option<u32>,
    pub manual_gearbox: bool,
    pub has_hud: bool,
    pub detected_has_hud: Option<bool>,
    pub brake_heat_pct: f32,
    pub alerts: Vec<DomainAlert>,
    pub alerts_by_page: BTreeMap<String, DomainAlert>,
}

impl Default for VehicleProfileSnapshot {
    fn default() -> Self {
        Self {
            vehicle_type: "phev".to_string(),
            detected_type: None,
            chassis: None,
            detection_source: None,
            engine_on: false,
            mode: "ev".to_string(),
            is_ev: true,
            is_cold: false,
            cold_ceiling_rpm: None,
            manual_gearbox: false,
            has_hud: true,
            detected_has_hud: None,
            brake_heat_pct: 0.0,
            alerts: Vec::new(),
            alerts_by_page: BTreeMap::new(),
        }
    }
}

/// Contextual engine oil warm-up countdown and turbo cool-down timer state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WarmupCooldownSnapshot {
    pub phase: String,
    pub eta_sec: Option<u32>,
    pub label: String,
    pub oil_slope_c_per_min: Option<f32>,
    pub target_oil_c: f32,
    pub turbo_heat_pct: f32,
}

impl Default for WarmupCooldownSnapshot {
    fn default() -> Self {
        Self {
            phase: "off".to_string(),
            eta_sec: None,
            label: String::new(),
            oil_slope_c_per_min: None,
            target_oil_c: 0.0,
            turbo_heat_pct: 0.0,
        }
    }
}

/// Full live/demo telemetry snapshot emitted by `domain` for `render` and Diagnostics.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TelemetrySnapshot {
    pub speed_kmh: Option<f32>,
    pub rpm: Option<f32>,
    pub hv_kw: Option<f32>,
    pub ev_power_kw: Option<f32>,
    pub ice_power_kw: Option<f32>,
    pub regen_kw: Option<f32>,
    pub charge_kw: Option<f32>,
    pub recuperation_48v_pct: Option<f32>,
    pub recuperation_12v_pct: Option<f32>,
    pub soc: Option<f32>,
    pub soc_12v: Option<f32>,
    pub v12: Option<f32>,
    pub hv_volts: Option<f32>,
    pub batt_temp_c: Option<f32>,
    pub oil_temp_c: Option<f32>,
    pub coolant_temp_c: Option<f32>,
    pub gearbox_oil_c: Option<f32>,
    pub iat_c: Option<f32>,
    pub ambient_c: Option<f32>,
    pub cabin_temp_c: Option<f32>,
    pub cabin_hvac_mode: Option<String>,
    pub boost_bar: Option<f32>,
    pub torque_nm: Option<f32>,
    pub pedal_pct: Option<f32>,
    pub stage: Option<String>,
    pub program: Option<String>,
    pub gear: Option<i32>,
    pub bmw_showing_gear: bool,
    pub drive_mode: String,
    pub drive_mode_raw: Option<String>,
    pub acc_display_active: bool,
    pub acc_raw: Option<String>,
    pub mdrive_active: bool,
    pub mdrive_raw: Option<String>,
    pub friction_g: f32,
    pub friction_kw: Option<f32>,
    pub brake_bar: Option<f32>,
    pub brake_hold: bool,
    pub pure_regen: bool,
    pub abs_active: bool,
    pub driver_braking: Option<bool>,
    pub recup_pct: Option<f32>,
    pub g_lat: Option<f32>,
    pub g_long: Option<f32>,
    pub peak_g: Option<f32>,
    pub road_grip_mu: Option<f32>,
    pub xdrive_front_pct: Option<f32>,
    pub sailing: bool,
    pub ice_start_reason: Option<String>,
    pub op_mode_hybrid: Option<String>,
    pub regen_recovery_pct: Option<f32>,
    pub avg_ev_km_per_kwh: Option<f32>,
    pub avg_fuel_l100: Option<f32>,
    pub erange_km: Option<f32>,
    pub frange_km: Option<f32>,
    pub trip_dist_km: Option<f32>,
    pub trip_minutes: Option<f32>,
    pub bc_avg_speed_kmh: Option<f32>,
    pub bc_coasting_km: Option<f32>,
    pub bc_edrive_km: Option<f32>,
    pub bc_reset_label: Option<String>,
    pub bc_raw_diag: Option<String>,
    pub local_clock_offset_min: Option<i32>,
    pub car_clock_source: Option<String>,
    pub sleep_active: bool,
    pub car_condition: Option<i32>,
    pub hu_off: bool,
    pub call_active: bool,
    pub call_hold_active: bool,
    pub demo: bool,
    pub reading_uds: bool,
    pub probe_remaining_sec: u32,
    pub probe_saved_path: Option<String>,
    pub display_language: Option<DisplayLanguageInfo>,
    pub gearbox: GearboxSnapshot,
    pub tpms: TpmsSnapshot,
    pub charging: ChargingSnapshot,
    pub media: MediaSnapshot,
    pub headway: HeadwaySnapshot,
    pub nav: NavSnapshot,
    pub hazards: HudAlertsSnapshot,
    pub dsc_brake: Option<DscBrakeDiag>,
    pub uds_stats: UdsStatsDiag,
    #[serde(default)]
    pub warmup: WarmupCooldownSnapshot,
}

/// Unified render input snapshot passed from `domain` (Phase N2) into `render` (Phase N3).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenderSnapshot {
    pub telemetry: TelemetrySnapshot,
    pub profile: VehicleProfileSnapshot,
    pub efficiency: EfficiencySnapshot,
    pub units: ResolvedUnits,
    pub lang: String,
    pub hud_left_occupied: bool,
    pub preview_alerts: Vec<DomainAlert>,
    pub preview_hud_nav_alert: Option<HudHazardAlert>,
    pub alert_preview_rem_sec: u32,
    pub backdrop_cal: BackdropCalState,
    pub position_guide: String,
    pub perf: PerfSnapshot,
}

impl Default for RenderSnapshot {
    fn default() -> Self {
        Self {
            telemetry: TelemetrySnapshot::default(),
            profile: VehicleProfileSnapshot::default(),
            efficiency: EfficiencySnapshot::default(),
            units: ResolvedUnits::default(),
            lang: "en".to_string(),
            hud_left_occupied: false,
            preview_alerts: Vec::new(),
            preview_hud_nav_alert: None,
            alert_preview_rem_sec: 0,
            backdrop_cal: BackdropCalState::default(),
            position_guide: String::new(),
            perf: PerfSnapshot::default(),
        }
    }
}

/// Formatted hero numeric value + unit reported by renderer to UI summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeroValue {
    pub value: String,
    pub unit: String,
}

impl Default for HeroValue {
    fn default() -> Self {
        Self {
            value: "--".to_string(),
            unit: String::new(),
        }
    }
}

/// Renderer state summary emitted back to IPC snapshots and Diagnostics.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderSummary {
    pub ready: bool,
    pub connected: bool,
    pub conflict_slot: Option<String>,
    pub panel_slot: Option<String>,
    pub hero: HeroValue,
    pub sub_text: String,
    pub in_normal_d: bool,
    pub is_charging: bool,
    pub show_map_overlay: bool,
    pub hud_yielded_to_nav: bool,
    pub hud_yield_reason: Option<String>,
    pub woc_hud_overlay: bool,
    pub show_hud_alert_card: bool,
    pub hud_nav_alert_title: Option<String>,
    pub show_own_hud_nav: bool,
    pub right_widget_page: Option<String>,
    pub alert_dismissed: bool,
    #[serde(skip_serializing, default)]
    pub layer_count: u32,
    #[serde(skip_serializing, default)]
    pub pixel_bytes_total: u64,
    #[serde(skip_serializing, default)]
    pub font_tag: String,
    #[serde(skip_serializing, default)]
    pub refused: Option<String>,
    #[serde(skip_serializing, default)]
    pub quarantine: Option<String>,
    #[serde(skip_serializing, default)]
    pub cap_note: Option<String>,
    #[serde(skip_serializing, default)]
    pub image_stats_note: Option<String>,
    #[serde(skip_serializing, default)]
    pub sleep_yield: bool,
    #[serde(skip_serializing, default)]
    pub phone_call_yield: bool,
    #[serde(skip_serializing, default)]
    pub panel_allowed: bool,
}

impl Default for RenderSummary {
    fn default() -> Self {
        Self {
            ready: false,
            connected: false,
            conflict_slot: None,
            panel_slot: None,
            hero: HeroValue::default(),
            sub_text: "--".to_string(),
            in_normal_d: false,
            is_charging: false,
            show_map_overlay: false,
            hud_yielded_to_nav: false,
            hud_yield_reason: None,
            woc_hud_overlay: false,
            show_hud_alert_card: false,
            hud_nav_alert_title: None,
            show_own_hud_nav: false,
            right_widget_page: None,
            alert_dismissed: false,
            layer_count: 0,
            pixel_bytes_total: 0,
            font_tag: "Vector".to_string(),
            refused: None,
            quarantine: None,
            cap_note: None,
            image_stats_note: None,
            sleep_yield: false,
            phone_call_yield: false,
            panel_allowed: false,
        }
    }
}

/// Compact IPC alert preview item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertPreviewItem {
    pub key: String,
    pub title: String,
    pub hud_text: String,
    pub label: String,
    pub severity: String,
    pub is_hud_nav: bool,
}

/// IPC alert preview status block.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertPreviewStatus {
    pub active_keys: Vec<String>,
    pub rem_sec: u32,
    pub dismissed: bool,
    pub items: Vec<AlertPreviewItem>,
}

/// Single diagnostic row (`{ title, detail }`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagRow {
    pub title: String,
    pub detail: String,
}

/// Diagnostics table keyed by the 14 `DIAG_*` identifiers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagSnapshot {
    pub rows: BTreeMap<String, DiagRow>,
}

/// Single log file descriptor returned by `get_logs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileInfo {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub mime_type: String,
}

/// Result of `get_logs` command for LocalSend export & SSH fallback.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsInfo {
    pub data_dir: String,
    pub primary_path: String,
    pub files: Vec<LogFileInfo>,
    pub total_bytes: u64,
}
