//! One-shot startup BMW iDrive 7 powertrain detection (PHEV / ICE / BEV), physical HUD
//! hardware auto-detection, PHEV EV/Gas operating mode hysteresis, cold-oil RPM ceiling,
//! brake thermal load estimation, and multi-domain Tier-1 smart anomaly alerts.
//!
//! 1:1 port of `apps/cluster_metrics/vehicle_profile.js`.

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::config::Settings;
use crate::someip::codec::SomeipValue;
use crate::types::{
    DomainAlert, ResolvedUnits, TelemetrySnapshot, TireSnapshot, VehicleProfileSnapshot,
};

pub const STARTUP_CAPABILITY_WINDOW_MS: u64 = 3_000;
const TPMS_LEAK_WINDOW_MS: u64 = 300_000;
const TPMS_LEAK_SAMPLE_MS: u64 = 15_000;

pub fn chassis_from_num(n: u32) -> Option<&'static str> {
    match n {
        55 => Some("I01"),
        75 => Some("G11"),
        76 => Some("G12"),
        77 => Some("G32"),
        78 => Some("G30"),
        79 => Some("G38"),
        80 => Some("G31"),
        81 => Some("G01"),
        82 => Some("G20"),
        83 => Some("G05"),
        84 => Some("G14"),
        85 => Some("G16"),
        86 => Some("G28"),
        87 => Some("G15"),
        88 => Some("G21"),
        89 => Some("G06"),
        92 => Some("G22"),
        93 => Some("G23"),
        94 => Some("G26"),
        96 => Some("F48"),
        101 => Some("F39"),
        102 => Some("F40"),
        104 => Some("F90"),
        105 => Some("F91"),
        106 => Some("F92"),
        107 => Some("F93"),
        110 => Some("G02"),
        111 => Some("G07"),
        112 => Some("G08"),
        113 => Some("G29"),
        121 => Some("G80"),
        122 => Some("G82"),
        123 => Some("G83"),
        124 => Some("F95"),
        125 => Some("F96"),
        126 => Some("F97"),
        127 => Some("F98"),
        132 => Some("F44"),
        133 => Some("G42"),
        135 => Some("I20"),
        149 => Some("G81"),
        150 => Some("G87"),
        _ => None,
    }
}

pub fn is_bev_only_chassis(c: &str) -> bool {
    matches!(c, "G08" | "I01" | "I20")
}

pub fn is_ice_only_chassis(c: &str) -> bool {
    matches!(
        c,
        "G02"
            | "G06"
            | "G07"
            | "G14"
            | "G15"
            | "G16"
            | "G22"
            | "G23"
            | "G29"
            | "G42"
            | "G80"
            | "G81"
            | "G82"
            | "G83"
            | "G87"
            | "F40"
            | "F44"
            | "F90"
            | "F91"
            | "F92"
            | "F93"
            | "F95"
            | "F96"
            | "F97"
            | "F98"
    )
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VehicleSpec {
    pub chassis: Option<String>,
    pub engine_type: Option<String>,
    pub gearbox_type: Option<String>,
    pub gear_count: Option<u8>,
    pub cylinders: Option<u8>,
}

pub fn decode_chassis_code(v: &SomeipValue) -> Option<String> {
    if let Some(n) = v.enum_value() {
        if n > 0 && n != 255 {
            if let Some(c) = chassis_from_num(n as u32) {
                return Some(c.to_string());
            }
        }
    }
    let s = v.enum_name().or_else(|| v.as_str())?.trim().to_ascii_uppercase();
    if s.is_empty()
        || s == "SIGNAL_UNBEFUELLT"
        || s == "SIGNAL_UNGUELTIG"
        || s == "KEINE_ANGABE"
    {
        return None;
    }
    if let Ok(n) = s.parse::<u32>() {
        return chassis_from_num(n).map(ToOwned::to_owned);
    }
    let b = s.as_bytes();
    if b.len() == 3
        && matches!(b[0], b'E' | b'F' | b'G' | b'I' | b'J' | b'R' | b'U')
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
    {
        return Some(s);
    }
    None
}

pub fn decode_vehicle_part_type(v: &SomeipValue) -> Option<VehicleSpec> {
    let chassis = v.field("typeVehicle").and_then(decode_chassis_code);
    let engine_type = v.field("typeEngine").and_then(|e| {
        if let Some(n) = e.enum_value() {
            return match n {
                8 => Some("bev".to_string()),
                9 => Some("phev".to_string()),
                4..=7 => Some("ice".to_string()),
                _ => None,
            };
        }
        let s = e.enum_name().or_else(|| e.as_str())?.trim().to_ascii_uppercase();
        if s == "ELEKTROMOTOR" || s == "8" {
            Some("bev".to_string())
        } else if s == "HYBRIDMOTOR" || s == "9" {
            Some("phev".to_string())
        } else if s.starts_with("BENZIN")
            || s.starts_with("DIESEL")
            || matches!(s.as_str(), "4" | "5" | "6" | "7")
        {
            Some("ice".to_string())
        } else {
            None
        }
    });
    let gearbox_type = v.field("typeGearbox").and_then(|g| {
        if let Some(n) = g.enum_value() {
            return match n {
                0 => Some("manual".to_string()),
                1 | 2 => Some("auto".to_string()),
                3 => Some("seq".to_string()),
                4 => Some("dct".to_string()),
                _ => None,
            };
        }
        let s = g.enum_name().or_else(|| g.as_str())?.trim().to_ascii_uppercase();
        match s.as_str() {
            "0" | "HANDSCHALTUNG" => Some("manual".to_string()),
            "1" | "2" | "AUTOMATIK" | "STEPTRONIK" => Some("auto".to_string()),
            "3" | "SEQUENTIELLES_SCHALTGETRIEBE" => Some("seq".to_string()),
            "4" | "DOPPELKUPPLUNGSGETRIEBE" => Some("dct".to_string()),
            _ => None,
        }
    });
    let gear_count = v.field("quantityGear").and_then(|g| {
        if let Some(n) = g.enum_value() {
            if n != 15 && (0..=10).contains(&n) {
                return Some(n as u8);
            }
        }
        let s = g.enum_name().or_else(|| g.as_str())?.trim().to_ascii_uppercase();
        if s == "STUFENLOS" || s == "0" {
            return Some(0);
        }
        let stripped = s.trim_start_matches('_').strip_suffix("_GAENGE")?;
        stripped.parse::<u8>().ok().filter(|&n| n <= 10)
    });
    let cylinders = v.field("quantityCylinder").and_then(|c| {
        if let Some(n) = c.enum_value() {
            if n != 15 && (0..=12).contains(&n) {
                return Some(n as u8);
            }
        }
        let s = c.enum_name().or_else(|| c.as_str())?.trim().to_ascii_uppercase();
        if s == "KEINE_ZYLINDER_VORHANDEN" || s == "0" {
            return Some(0);
        }
        let stripped = s.trim_start_matches('_').strip_suffix("_ZYLINDER")?;
        stripped.parse::<u8>().ok().filter(|&n| n <= 12)
    });
    if chassis.is_none()
        && engine_type.is_none()
        && gearbox_type.is_none()
        && gear_count.is_none()
        && cylinders.is_none()
    {
        return None;
    }
    Some(VehicleSpec {
        chassis,
        engine_type,
        gearbox_type,
        gear_count,
        cylinders,
    })
}

/// Detect physical Head-Up Display presence from `KombiIF.configurationHUD`, `configurationHUD2`,
/// and `statusHUDSelection`.
pub fn decode_hud_hardware(
    cfg_hud: Option<&SomeipValue>,
    cfg_hud2: Option<&SomeipValue>,
    status_hud: Option<&SomeipValue>,
) -> (Option<bool>, Option<&'static str>) {
    let num_pos = |obj: &SomeipValue, field: &str, sentinel: u64| -> bool {
        obj.field(field)
            .and_then(SomeipValue::as_u64)
            .map(|n| n > 0 && n < sentinel)
            .unwrap_or(false)
    };

    let mut saw_cfg = false;
    let mut saw_cfg_zero = false;
    if let Some(cfg) = cfg_hud {
        saw_cfg = true;
        if num_pos(cfg, "displayRadioButton", 255)
            || num_pos(cfg, "displaySlideController", 255)
            || num_pos(cfg, "displayLink", 255)
            || num_pos(cfg, "listRegisterSportDisplayHUD", 255)
            || num_pos(cfg, "displayCheckbox", 2_147_483_647)
        {
            return (Some(true), Some("kombi_cfg"));
        }
        for f in [
            "displayRadioButton",
            "displaySlideController",
            "displayLink",
            "displayCheckbox",
            "listRegisterSportDisplayHUD",
        ] {
            if cfg.field(f).and_then(SomeipValue::as_u64) == Some(0) {
                saw_cfg_zero = true;
            }
        }
    }
    if let Some(cfg2) = cfg_hud2 {
        if num_pos(cfg2, "listEntryAdditionalDisplayHUD", 255) {
            return (Some(true), Some("kombi_cfg2"));
        }
    }
    let mut saw_status = false;
    let mut status_all_invalid = false;
    if let Some(st) = status_hud {
        saw_status = true;
        let bl = st.field("statusBacklightHUD3");
        if bl.and_then(SomeipValue::enum_value) == Some(2)
            || bl.and_then(SomeipValue::enum_name) == Some("HUD_ANZEIGEBEREIT")
        {
            return (Some(true), Some("kombi_status"));
        }
        let valid_step = |field: &str, pfx: &str| -> bool {
            let Some(v) = st.field(field) else {
                return false;
            };
            if let Some(n) = v.enum_value() {
                return (1..=21).contains(&n);
            }
            v.enum_name()
                .map(|s| s.starts_with(pfx))
                .unwrap_or(false)
        };
        if valid_step("statusBrightnessOffsetHUD3", "HELLIGKEITSSTUFE_")
            || valid_step("statusHeightAdjustmentHUD3", "HOEHENSTUFE_")
            || valid_step("statusRotationAdjustmentHUD", "DREHSTUFE_")
            || num_pos(st, "statusSelectionDisplayHUD3", 2_147_483_647)
        {
            return (Some(true), Some("kombi_status"));
        }
        if let Some(rb) = st.field("statusSelectionRadiobuttonHUD") {
            if rb.enum_value().map(|n| (0..=3).contains(&n)).unwrap_or(false)
                || rb
                    .enum_name()
                    .map(|s| s.starts_with("BEDIENUNG_RADIOBUTTON_"))
                    .unwrap_or(false)
            {
                return (Some(true), Some("kombi_status"));
            }
        }
        let bl_inv = matches!(bl.and_then(SomeipValue::enum_value), Some(0 | 3));
        let br_inv = matches!(
            st.field("statusBrightnessOffsetHUD3")
                .and_then(SomeipValue::enum_value),
            Some(0 | 31)
        );
        let ht_inv = matches!(
            st.field("statusHeightAdjustmentHUD3")
                .and_then(SomeipValue::enum_value),
            Some(0 | 31)
        );
        let rot_inv = matches!(
            st.field("statusRotationAdjustmentHUD")
                .and_then(SomeipValue::enum_value),
            Some(0 | 31)
        );
        if bl_inv && br_inv && ht_inv && rot_inv {
            status_all_invalid = true;
        }
    }
    if saw_cfg_zero || (saw_cfg && saw_status && status_all_invalid) {
        return (
            Some(false),
            Some(if saw_cfg_zero {
                "kombi_cfg"
            } else {
                "kombi_status"
            }),
        );
    }
    (None, None)
}

pub fn normalize_vehicle_type(v: &str) -> Option<&'static str> {
    match v {
        "phev" => Some("phev"),
        "ice" => Some("ice"),
        "bev" => Some("bev"),
        _ => None,
    }
}

pub fn classify_vehicle_spec(spec: &VehicleSpec) -> (Option<&'static str>, Option<&'static str>) {
    if let Some(eng) = spec.engine_type.as_deref().and_then(normalize_vehicle_type) {
        return (Some(eng), Some("spec"));
    }
    if spec.cylinders == Some(0) {
        return (Some("bev"), Some("spec"));
    }
    if let Some(chassis) = spec.chassis.as_deref() {
        let up = chassis.trim().to_ascii_uppercase();
        if is_bev_only_chassis(&up) {
            return (Some("bev"), Some("chassis"));
        }
        if is_ice_only_chassis(&up) {
            return (Some("ice"), Some("chassis"));
        }
    }
    (None, None)
}

pub fn cold_rev_ceiling_rpm(oil_temp_c: f32, cold_oil_threshold_c: f32) -> Option<u32> {
    if !oil_temp_c.is_finite() {
        return None;
    }
    let thresh = if cold_oil_threshold_c.is_finite() {
        cold_oil_threshold_c
    } else {
        75.0
    };
    if oil_temp_c >= thresh {
        return None;
    }
    let rpm = if oil_temp_c <= 20.0 {
        3000.0
    } else if oil_temp_c <= 40.0 {
        ((3000.0 + (oil_temp_c - 20.0) / 20.0 * 500.0) / 100.0).round() * 100.0
    } else if oil_temp_c <= 60.0 {
        ((3500.0 + (oil_temp_c - 40.0) / 20.0 * 1000.0) / 100.0).round() * 100.0
    } else {
        ((4500.0 + (oil_temp_c - 60.0) / (thresh - 60.0).max(1.0) * 1000.0) / 100.0).round()
            * 100.0
    };
    Some(rpm as u32)
}

#[derive(Debug, Clone, Default)]
struct AlertTrackerState {
    v12_low_since: Option<u64>,
    soc12_low_since: Option<u64>,
    v12_chg_low_since: Option<u64>,
    cold_rpm_since: Option<u64>,
    brake_heat_e: f64,
    brake_heat_at: u64,
    brake_heat_active: bool,
    tpms_hist: [VecDeque<(u64, f32)>; 4],
    tpms_leak_streak: [u32; 4],
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedVehicleIdentity {
    vehicle_type: Option<String>,
    chassis: Option<String>,
    gearbox_type: Option<String>,
    #[serde(default)]
    manual_gearbox: bool,
    has_hud: Option<bool>,
    #[serde(default)]
    source: Option<String>,
}

/// Capabilities & static identity hints passed into `VehicleProfile::evaluate`.
#[derive(Debug, Clone, Default)]
pub struct ProfileEvalHints<'a> {
    pub spec: Option<&'a VehicleSpec>,
    pub has_ev: bool,
    pub has_fuel_tank: Option<bool>,
    pub sme_answered: bool,
    pub demo_vehicle_type: Option<&'a str>,
    pub hud_detected: Option<bool>,
    pub hud_detect_source: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct VehicleProfile {
    cache_path: Option<PathBuf>,
    detected_type: Option<String>,
    detected_source: String,
    latched: bool,
    chassis: Option<String>,
    gearbox_type: Option<String>,
    manual_gearbox: bool,
    detected_has_hud: Option<bool>,
    hud_detect_source: String,
    cached_identity: Option<CachedVehicleIdentity>,
    startup_window_start_ms: Option<u64>,
    seen_ev: bool,
    seen_fuel_tank: bool,
    seen_no_fuel_tank: bool,
    engine_on: bool,
    engine_off_since: Option<u64>,
    alert_state: AlertTrackerState,
}

impl VehicleProfile {
    pub fn new(cache_path: Option<PathBuf>) -> Self {
        let mut s = Self {
            cache_path,
            detected_type: None,
            detected_source: "default".to_string(),
            latched: false,
            chassis: None,
            gearbox_type: None,
            manual_gearbox: false,
            detected_has_hud: None,
            hud_detect_source: "default".to_string(),
            cached_identity: None,
            startup_window_start_ms: None,
            seen_ev: false,
            seen_fuel_tank: false,
            seen_no_fuel_tank: false,
            engine_on: false,
            engine_off_since: None,
            alert_state: AlertTrackerState::default(),
        };
        s.load_cache();
        s
    }

    pub fn cached_vehicle_type(&self) -> Option<&str> {
        self.detected_type
            .as_deref()
            .or_else(|| self.cached_identity.as_ref()?.vehicle_type.as_deref())
    }

    pub fn detected_has_hud(&self) -> Option<bool> {
        self.detected_has_hud
    }

    fn load_cache(&mut self) {
        let Some(ref path) = self.cache_path else {
            return;
        };
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        let Ok(parsed) = serde_json::from_str::<CachedVehicleIdentity>(&raw) else {
            return;
        };
        let vt = parsed
            .vehicle_type
            .as_deref()
            .and_then(normalize_vehicle_type)
            .map(ToOwned::to_owned);
        if vt.is_none() && parsed.has_hud.is_none() {
            return;
        }
        self.chassis = parsed.chassis.clone();
        self.gearbox_type = parsed.gearbox_type.clone();
        self.manual_gearbox = parsed.manual_gearbox;
        if let Some(hh) = parsed.has_hud {
            self.detected_has_hud = Some(hh);
            self.hud_detect_source = "cache".to_string();
        }
        self.cached_identity = Some(CachedVehicleIdentity {
            vehicle_type: vt,
            chassis: parsed.chassis,
            gearbox_type: parsed.gearbox_type,
            manual_gearbox: parsed.manual_gearbox,
            has_hud: parsed.has_hud,
            source: parsed.source,
        });
    }

    fn save_cache(&mut self) {
        let vt_to_save = self.detected_type.clone().or_else(|| {
            self.cached_identity
                .as_ref()
                .and_then(|c| c.vehicle_type.clone())
        });
        let hud_to_save = self
            .detected_has_hud
            .or_else(|| self.cached_identity.as_ref().and_then(|c| c.has_hud));
        let Some(ref path) = self.cache_path else {
            return;
        };
        if vt_to_save.is_none() && hud_to_save.is_none() {
            return;
        }
        let payload = CachedVehicleIdentity {
            vehicle_type: vt_to_save,
            chassis: self.chassis.clone(),
            gearbox_type: self.gearbox_type.clone(),
            manual_gearbox: self.manual_gearbox,
            has_hud: hud_to_save,
            source: Some(self.detected_source.clone()),
        };
        if let Some(ref prev) = self.cached_identity {
            if prev.vehicle_type == payload.vehicle_type
                && prev.chassis == payload.chassis
                && prev.gearbox_type == payload.gearbox_type
                && prev.manual_gearbox == payload.manual_gearbox
                && prev.has_hud == payload.has_hud
            {
                return;
            }
        }
        self.cached_identity = Some(payload.clone());
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&payload) {
            let _ = fs::write(path, format!("{json}\n"));
        }
    }

    fn latch_identity(&mut self, vt: &str, source: &str) {
        self.detected_type = Some(vt.to_string());
        self.detected_source = source.to_string();
        self.latched = true;
        self.save_cache();
    }

    fn update_brake_heat(&mut self, t: &TelemetrySnapshot, now_ms: u64) -> f32 {
        let st = &mut self.alert_state;
        let prev_at = st.brake_heat_at;
        st.brake_heat_at = now_ms;
        if prev_at == 0 || now_ms <= prev_at {
            return ((st.brake_heat_e / 3000.0) * 100.0).round().clamp(0.0, 100.0) as f32;
        }
        let dt = ((now_ms - prev_at) as f64 / 1000.0).clamp(0.0, 5.0);
        let speed_kmh = t.speed_kmh.unwrap_or(0.0);
        let is_parked = t.stage.as_deref() == Some("P");
        let in_kw = if !is_parked {
            t.friction_kw
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(f64::from)
                .unwrap_or(0.0)
        } else {
            0.0
        };
        let tau = if speed_kmh >= 40.0 {
            45.0
        } else if speed_kmh >= 15.0 {
            65.0
        } else {
            95.0
        };
        st.brake_heat_e = (st.brake_heat_e * (-dt / tau).exp() + in_kw * dt).clamp(0.0, 4500.0);
        ((st.brake_heat_e / 3000.0) * 100.0).round().clamp(0.0, 100.0) as f32
    }

    pub fn evaluate(
        &mut self,
        t: &TelemetrySnapshot,
        settings: &Settings,
        units: &ResolvedUnits,
        now_ms: u64,
        hints: &ProfileEvalHints<'_>,
    ) -> VehicleProfileSnapshot {
        let manual_pref = normalize_vehicle_type(&settings.vehicle);
        if let Some(spec) = hints.spec {
            if !t.demo {
                if let Some(ref c) = spec.chassis {
                    self.chassis = Some(c.clone());
                }
                if let Some(ref g) = spec.gearbox_type {
                    self.gearbox_type = Some(g.clone());
                    self.manual_gearbox = g == "manual";
                }
            }
        }

        let mut active_chassis = self.chassis.clone();
        let mut active_manual = self.manual_gearbox;
        let (vehicle_type, detection_source): (&str, String) = if let Some(m) = manual_pref {
            if t.demo {
                if let Some(spec) = hints.spec {
                    if spec.chassis.is_some() {
                        active_chassis = spec.chassis.clone();
                    }
                    active_manual = spec.gearbox_type.as_deref() == Some("manual");
                }
            }
            (m, "override".to_string())
        } else if t.demo {
            let dt = hints
                .demo_vehicle_type
                .and_then(normalize_vehicle_type)
                .or_else(|| hints.spec.and_then(|s| classify_vehicle_spec(s).0))
                .unwrap_or_else(|| {
                    if hints.has_ev || t.soc.is_some() || t.erange_km.is_some() || hints.sme_answered
                    {
                        if hints.has_fuel_tank == Some(false)
                            || (t.frange_km.is_none()
                                && t.oil_temp_c.is_none()
                                && t.coolant_temp_c.is_none())
                        {
                            "bev"
                        } else {
                            "phev"
                        }
                    } else {
                        "ice"
                    }
                });
            active_chassis = hints.spec.and_then(|s| s.chassis.clone());
            active_manual = hints
                .spec
                .and_then(|s| s.gearbox_type.as_deref())
                == Some("manual");
            (dt, "demo".to_string())
        } else if self.latched {
            let vt = self
                .detected_type
                .as_deref()
                .and_then(normalize_vehicle_type)
                .unwrap_or("phev");
            (vt, self.detected_source.clone())
        } else if let Some((vt, src)) = hints.spec.and_then(|s| {
            let (v, src) = classify_vehicle_spec(s);
            Some((v?, src?))
        }) {
            self.latch_identity(vt, src);
            (vt, src.to_string())
        } else {
            let has_ev_now = hints.has_ev
                || t.soc.is_some()
                || t.erange_km.is_some()
                || t.hv_kw.is_some()
                || t.batt_temp_c.is_some()
                || hints.sme_answered;
            let has_fuel_now = hints.has_fuel_tank == Some(true) || t.frange_km.is_some();
            if has_ev_now {
                self.seen_ev = true;
            }
            if has_fuel_now {
                self.seen_fuel_tank = true;
                self.seen_no_fuel_tank = false;
            } else if hints.has_fuel_tank == Some(false) && !self.seen_fuel_tank {
                self.seen_no_fuel_tank = true;
            }

            if self.seen_ev && self.seen_fuel_tank {
                self.latch_identity("phev", "capabilities");
                ("phev", "capabilities".to_string())
            } else if self.seen_ev && self.seen_no_fuel_tank {
                self.latch_identity("bev", "capabilities");
                ("bev", "capabilities".to_string())
            } else if self.seen_fuel_tank && !self.seen_ev {
                let start = *self.startup_window_start_ms.get_or_insert(now_ms);
                if now_ms.saturating_sub(start) >= STARTUP_CAPABILITY_WINDOW_MS {
                    self.latch_identity("ice", "capabilities");
                    ("ice", "capabilities".to_string())
                } else if let Some(cached) = self
                    .cached_identity
                    .as_ref()
                    .and_then(|c| c.vehicle_type.as_deref())
                    .and_then(normalize_vehicle_type)
                {
                    (cached, "cache".to_string())
                } else {
                    ("ice", "capabilities".to_string())
                }
            } else if let Some(cached) = self
                .cached_identity
                .as_ref()
                .and_then(|c| c.vehicle_type.as_deref())
                .and_then(normalize_vehicle_type)
            {
                (cached, "cache".to_string())
            } else if self.seen_ev {
                ("phev", "capabilities".to_string())
            } else {
                ("phev", "default".to_string())
            }
        };

        // 2. Operating mode hysteresis
        let rpm = t.rpm.filter(|v| v.is_finite()).unwrap_or(0.0);
        if vehicle_type == "bev" {
            self.engine_on = false;
            self.engine_off_since = None;
        } else if vehicle_type == "ice" || rpm >= 450.0 {
            self.engine_on = true;
            self.engine_off_since = None;
        } else if rpm < 250.0 {
            if self.engine_on {
                let since = *self.engine_off_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= 1500 {
                    self.engine_on = false;
                }
            }
        } else {
            self.engine_off_since = None;
        }

        let cold_oil_c = settings.cold_oil_c.clamp(50, 100) as f32;
        let speed_kmh = t.speed_kmh.unwrap_or(0.0);
        let mode = if vehicle_type == "bev" || (vehicle_type == "phev" && !self.engine_on) {
            if t.hv_kw.map(|kw| kw <= -1.5).unwrap_or(false) && speed_kmh > 2.0 {
                "ev_regen"
            } else {
                "ev_drive"
            }
        } else {
            let ref_temp = t.oil_temp_c.or_else(|| t.coolant_temp_c.map(|c| c + 5.0));
            if ref_temp.map(|c| c < cold_oil_c).unwrap_or(false) {
                "gas_cold"
            } else {
                "gas_warm"
            }
        };

        let cold_ceiling_rpm = if mode == "gas_cold" {
            t.oil_temp_c
                .and_then(|o| cold_rev_ceiling_rpm(o, cold_oil_c))
        } else {
            None
        };

        let brake_heat_pct = self.update_brake_heat(t, now_ms);
        let (alerts, alerts_by_page) = self.detect_anomalies(
            t,
            settings,
            units,
            now_ms,
            vehicle_type,
            mode,
            cold_ceiling_rpm,
            brake_heat_pct,
        );

        // Physical HUD hardware detection (never regress true -> false)
        if !t.demo {
            if let Some(hud_det) = hints.hud_detected {
                if hud_det && self.detected_has_hud != Some(true) {
                    self.detected_has_hud = Some(true);
                    self.hud_detect_source =
                        hints.hud_detect_source.unwrap_or("kombi").to_string();
                    self.save_cache();
                } else if !hud_det && self.detected_has_hud != Some(true) {
                    let changed = self.detected_has_hud != Some(false);
                    self.detected_has_hud = Some(false);
                    self.hud_detect_source =
                        hints.hud_detect_source.unwrap_or("kombi").to_string();
                    if changed {
                        self.save_cache();
                    }
                }
            }
        }
        let detected_has_hud = if t.demo {
            Some(true)
        } else {
            self.detected_has_hud
        };
        let has_hud = if settings.force_hud {
            true
        } else {
            detected_has_hud != Some(false)
        };

        VehicleProfileSnapshot {
            vehicle_type: vehicle_type.to_string(),
            detected_type: self.cached_vehicle_type().map(ToOwned::to_owned),
            chassis: active_chassis,
            detection_source: Some(detection_source),
            engine_on: self.engine_on,
            mode: mode.to_string(),
            is_ev: mode == "ev_drive" || mode == "ev_regen",
            is_cold: mode == "gas_cold",
            cold_ceiling_rpm,
            manual_gearbox: active_manual,
            has_hud,
            detected_has_hud,
            brake_heat_pct,
            alerts,
            alerts_by_page,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn detect_anomalies(
        &mut self,
        t: &TelemetrySnapshot,
        s: &Settings,
        units: &ResolvedUnits,
        now_ms: u64,
        vehicle_type: &str,
        mode: &str,
        cold_ceiling_rpm: Option<u32>,
        brake_heat_pct: f32,
    ) -> (Vec<DomainAlert>, BTreeMap<String, DomainAlert>) {
        if !s.alerts_enabled {
            return (Vec::new(), BTreeMap::new());
        }

        let fmt_temp = |c: f32| -> String {
            if units.temp_unit == "F" {
                format!("{}\u{00B0}F", (c * 9.0 / 5.0 + 32.0).round() as i32)
            } else {
                format!("{}\u{00B0}C", c.round() as i32)
            }
        };
        let fmt_press = |bar: f32| -> String {
            if units.press_unit == "bar" {
                format!("{bar:.1}b")
            } else {
                format!("{}psi", (bar * 14.5038).round() as i32)
            }
        };
        let fmt_press_sp = |bar: f32| -> String {
            if units.press_unit == "bar" {
                format!("{bar:.1} bar")
            } else {
                format!("{} psi", (bar * 14.5038).round() as i32)
            }
        };

        let mut all: Vec<(i32, DomainAlert)> = Vec::new();
        let mut by_page: BTreeMap<String, (i32, DomainAlert)> = BTreeMap::new();
        let mut push_alert = |priority: i32, a: DomainAlert| {
            let rank = if a.severity == "red" { 200 } else { 100 } + priority;
            let page = a.page.clone();
            let replace = by_page.get(&page).map(|(r, _)| rank > *r).unwrap_or(true);
            if replace {
                by_page.insert(page, (rank, a.clone()));
            }
            all.push((priority, a));
        };

        // 1. TIRES (`tpms`)
        if s.alert_tires {
            let corners: [(&str, &str, &TireSnapshot, usize); 4] = [
                ("FL", "Front Left", &t.tpms.fl, 0),
                ("FR", "Front Right", &t.tpms.fr, 1),
                ("RL", "Rear Left", &t.tpms.rl, 2),
                ("RR", "Rear Right", &t.tpms.rr, 3),
            ];
            let mut low_flags = [false; 4];

            for (code, cname, item, idx) in corners {
                if let Some(p) = item
                    .pressure_bar
                    .filter(|v| v.is_finite() && *v > 0.2 && *v <= 6.5)
                {
                    let target = item
                        .target_bar
                        .filter(|v| v.is_finite() && *v > 0.5 && *v <= 6.5);
                    let deficit = match target {
                        Some(tg) => tg - p,
                        None => {
                            if p < 1.72 {
                                1.72 - p
                            } else {
                                0.0
                            }
                        }
                    };
                    if deficit >= 0.28 {
                        let red = deficit >= 0.50 || p < 1.50;
                        let sev = if red { "red" } else { "amber" };
                        let tgt_txt = target
                            .map(|tg| format!(" (Target {})", fmt_press_sp(tg)))
                            .unwrap_or_default();
                        low_flags[idx] = true;
                        push_alert(
                            90,
                            DomainAlert {
                                id: "tpms".to_string(),
                                page: "tpms".to_string(),
                                severity: sev.to_string(),
                                title: if red {
                                    "TIRE FLAT - CRITICAL"
                                } else {
                                    "TIRE PRESSURE LOW"
                                }
                                .to_string(),
                                label: format!("{code} {}", fmt_press(p)),
                                hero_val: fmt_press_sp(p),
                                detail: format!("{cname}: {}{tgt_txt}", fmt_press_sp(p)),
                                advice: if red {
                                    "Stop safely & inspect tire"
                                } else {
                                    "Inflate tire when safe"
                                }
                                .to_string(),
                                hud_text: if red {
                                    "Tire Pressure Critical"
                                } else {
                                    "Tire Pressure Low"
                                }
                                .to_string(),
                                corner: Some(code.to_string()),
                                ..DomainAlert::default()
                            },
                        );
                    }

                    // 5-minute rolling slow-leak detector (>= 0.21 bar drop)
                    let hist = &mut self.alert_state.tpms_hist[idx];
                    while let Some(&(ts, _)) = hist.front() {
                        if now_ms.saturating_sub(ts) > TPMS_LEAK_WINDOW_MS {
                            hist.pop_front();
                        } else {
                            break;
                        }
                    }
                    let should_push = hist
                        .back()
                        .map(|&(ts, _)| now_ms.saturating_sub(ts) >= TPMS_LEAK_SAMPLE_MS)
                        .unwrap_or(true);
                    if should_push {
                        hist.push_back((now_ms, p));
                    }
                    let peak_p = hist.iter().map(|&(_, v)| v).fold(p, f32::max);
                    if peak_p - p >= 0.21 {
                        self.alert_state.tpms_leak_streak[idx] += 1;
                        if self.alert_state.tpms_leak_streak[idx] >= 2 && !low_flags[idx] {
                            let sev = if peak_p - p >= 0.35 { "red" } else { "amber" };
                            push_alert(
                                75,
                                DomainAlert {
                                    id: "tpms_leak".to_string(),
                                    page: "tpms".to_string(),
                                    severity: sev.to_string(),
                                    title: "POSSIBLE TIRE LEAK".to_string(),
                                    label: format!("{code} LEAK"),
                                    hero_val: fmt_press_sp(p),
                                    detail: format!(
                                        "{cname} dropped {} in <5 min",
                                        fmt_press_sp(peak_p - p)
                                    ),
                                    advice: "Check tire for puncture soon".to_string(),
                                    hud_text: format!("Slow Tire Leak ({code})"),
                                    corner: Some(code.to_string()),
                                    ..DomainAlert::default()
                                },
                            );
                        }
                    } else {
                        self.alert_state.tpms_leak_streak[idx] = 0;
                    }
                }

                if let Some(tc) = item.temp_c.filter(|v| v.is_finite() && *v >= 85.0) {
                    let crit = tc >= 98.0;
                    let lim = if units.temp_unit == "F" {
                        "185\u{00B0}F"
                    } else {
                        "85\u{00B0}C"
                    };
                    push_alert(
                        82,
                        DomainAlert {
                            id: "tpms_temp".to_string(),
                            page: "tpms".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "TIRE TEMP CRITICAL"
                            } else {
                                "TIRE TEMP HIGH"
                            }
                            .to_string(),
                            label: format!("{code} {}", fmt_temp(tc)),
                            hero_val: fmt_temp(tc),
                            detail: format!("{cname}: {} (Limit {lim})", fmt_temp(tc)),
                            advice: "Reduce speed & let tire cool".to_string(),
                            hud_text: if crit {
                                "Tire Temp Critical"
                            } else {
                                "Tire Temp High"
                            }
                            .to_string(),
                            corner: Some(code.to_string()),
                            ..DomainAlert::default()
                        },
                    );
                }
            }

            // Axle L/R pressure imbalance (>= 0.28 bar)
            let axles: [(usize, usize, &str, &str, &str, &str, &str); 2] = [
                (0, 1, "FL", "FR", "Front Left", "Front Right", "Front"),
                (2, 3, "RL", "RR", "Rear Left", "Rear Right", "Rear"),
            ];
            for (li, ri, lc, rc, ln, rn, ax_name) in axles {
                if low_flags[li] || low_flags[ri] {
                    continue;
                }
                let pl = corners[li].2.pressure_bar.filter(|v| v.is_finite() && *v > 0.5);
                let pr = corners[ri].2.pressure_bar.filter(|v| v.is_finite() && *v > 0.5);
                if let (Some(p_l), Some(p_r)) = (pl, pr) {
                    let diff = (p_l - p_r).abs();
                    if diff >= 0.28 {
                        let (low_c, low_name, low_p) = if p_l < p_r {
                            (lc, ln, p_l)
                        } else {
                            (rc, rn, p_r)
                        };
                        push_alert(
                            65,
                            DomainAlert {
                                id: "tpms_imbalance".to_string(),
                                page: "tpms".to_string(),
                                severity: "amber".to_string(),
                                title: "AXLE PRESSURE IMBALANCE".to_string(),
                                label: format!("{low_c} {}", fmt_press(low_p)),
                                hero_val: fmt_press_sp(low_p),
                                detail: format!(
                                    "{low_name} is {} below opposite side",
                                    fmt_press_sp(diff)
                                ),
                                advice: format!(
                                    "Check both {} tire pressures",
                                    ax_name.to_ascii_lowercase()
                                ),
                                hud_text: format!("{ax_name} Tire Imbalance"),
                                corner: Some(low_c.to_string()),
                                ..DomainAlert::default()
                            },
                        );
                    }
                }
            }
        }

        // 2. THERMALS (`thermals`)
        let gbx_warn = s.gearbox_warn_c.clamp(85, 130) as f32;
        let gbx_crit = gbx_warn + 10.0;
        let oil_alert = (s.oil_warn_c.clamp(95, 145) + 7) as f32;
        let oil_crit = (s.oil_warn_c.clamp(95, 145) + 14) as f32;
        let cool_warn = s.coolant_warn_c.clamp(90, 125) as f32;
        let cool_crit = cool_warn + 6.0;

        if s.alert_thermals {
            let is_bev = vehicle_type == "bev";
            if !is_bev {
                if let Some(gbx) = t.gearbox_oil_c.filter(|v| v.is_finite() && *v >= gbx_warn) {
                    let crit = gbx >= gbx_crit;
                    push_alert(
                        85,
                        DomainAlert {
                            id: "gbox".to_string(),
                            page: "thermals".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "GEARBOX TEMP CRITICAL"
                            } else {
                                "GEARBOX OIL HOT"
                            }
                            .to_string(),
                            label: format!("GBX {}", fmt_temp(gbx)),
                            hero_val: fmt_temp(gbx),
                            detail: format!(
                                "Transmission oil > {}",
                                fmt_temp(if crit { gbx_crit } else { gbx_warn })
                            ),
                            advice: if crit {
                                "Pull over safely & cool down"
                            } else {
                                "Reduce load & allow cooling"
                            }
                            .to_string(),
                            hud_text: if crit {
                                "Gearbox Critical"
                            } else {
                                "Gearbox Hot"
                            }
                            .to_string(),
                            ..DomainAlert::default()
                        },
                    );
                }

                if let Some(oil) = t.oil_temp_c.filter(|v| v.is_finite() && *v >= oil_alert) {
                    let crit = oil >= oil_crit;
                    push_alert(
                        88,
                        DomainAlert {
                            id: "oil_temp".to_string(),
                            page: "thermals".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "ENGINE OIL CRITICAL"
                            } else {
                                "ENGINE OIL HOT"
                            }
                            .to_string(),
                            label: format!("OIL {}", fmt_temp(oil)),
                            hero_val: fmt_temp(oil),
                            detail: format!(
                                "Engine oil temperature > {}",
                                fmt_temp(if crit { oil_crit } else { oil_alert })
                            ),
                            advice: if crit {
                                "Ease off immediately & cool engine"
                            } else {
                                "Reduce engine load to cool oil"
                            }
                            .to_string(),
                            hud_text: if crit {
                                "Engine Oil Critical"
                            } else {
                                "Engine Oil Hot"
                            }
                            .to_string(),
                            ..DomainAlert::default()
                        },
                    );
                }

                if let Some(cool) = t
                    .coolant_temp_c
                    .filter(|v| v.is_finite() && *v >= cool_warn)
                {
                    let crit = cool >= cool_crit;
                    push_alert(
                        92,
                        DomainAlert {
                            id: "coolant_temp".to_string(),
                            page: "thermals".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "COOLANT OVERHEAT"
                            } else {
                                "COOLANT TEMP HIGH"
                            }
                            .to_string(),
                            label: format!("COOL {}", fmt_temp(cool)),
                            hero_val: fmt_temp(cool),
                            detail: format!(
                                "Engine coolant > {}",
                                fmt_temp(if crit { cool_crit } else { cool_warn })
                            ),
                            advice: if crit {
                                "Stop safely & shut off engine"
                            } else {
                                "Avoid heavy load & watch temp"
                            }
                            .to_string(),
                            hud_text: if crit {
                                "Coolant Critical"
                            } else {
                                "Coolant Temp High"
                            }
                            .to_string(),
                            ..DomainAlert::default()
                        },
                    );
                }
            }

            if vehicle_type != "ice" {
                if let Some(bt) = t.batt_temp_c.filter(|v| v.is_finite()) {
                    if bt >= 42.0 {
                        let crit = bt >= 48.0;
                        let lim = if units.temp_unit == "F" {
                            if crit { "118\u{00B0}F" } else { "108\u{00B0}F" }
                        } else if crit {
                            "48\u{00B0}C"
                        } else {
                            "42\u{00B0}C"
                        };
                        push_alert(
                            78,
                            DomainAlert {
                                id: "hv_temp".to_string(),
                                page: "thermals".to_string(),
                                severity: if crit { "red" } else { "amber" }.to_string(),
                                title: if crit {
                                    "HV BATTERY OVER-TEMP"
                                } else {
                                    "HV BATTERY HOT"
                                }
                                .to_string(),
                                label: format!("HV {}", fmt_temp(bt)),
                                hero_val: fmt_temp(bt),
                                detail: format!("HV pack temperature > {lim}"),
                                advice: "EV power & regen may be reduced".to_string(),
                                hud_text: if crit {
                                    "HV Battery Critical"
                                } else {
                                    "HV Battery Hot"
                                }
                                .to_string(),
                                ..DomainAlert::default()
                            },
                        );
                    } else if bt <= 0.0 && bt > -45.0 {
                        let lim = if units.temp_unit == "F" {
                            "32\u{00B0}F"
                        } else {
                            "0\u{00B0}C"
                        };
                        push_alert(
                            60,
                            DomainAlert {
                                id: "hv_temp".to_string(),
                                page: "thermals".to_string(),
                                severity: "amber".to_string(),
                                title: "HV BATTERY COLD".to_string(),
                                label: format!("HV {}", fmt_temp(bt)),
                                hero_val: fmt_temp(bt),
                                detail: format!("HV pack below {lim}"),
                                advice: "EV power & regen temporarily limited".to_string(),
                                hud_text: "HV Battery Cold".to_string(),
                                ..DomainAlert::default()
                            },
                        );
                    }
                }
            }
        }

        if s.alert_cold_rpm && mode == "gas_cold" {
            if let (Some(ceil), Some(rpm)) =
                (cold_ceiling_rpm, t.rpm.filter(|v| v.is_finite()))
            {
                if rpm >= ceil as f32 {
                    let since = *self.alert_state.cold_rpm_since.get_or_insert(now_ms);
                    if now_ms.saturating_sub(since) >= 2000 {
                        let oil_txt = t.oil_temp_c.map(fmt_temp).unwrap_or_else(|| "--".into());
                        push_alert(
                            55,
                            DomainAlert {
                                id: "cold_rpm".to_string(),
                                page: "thermals".to_string(),
                                severity: "amber".to_string(),
                                title: "COLD ENGINE RPM HIGH".to_string(),
                                label: format!("{} RPM", rpm.round() as u32),
                                hero_val: format!("{} RPM", rpm.round() as u32),
                                detail: format!("Oil {oil_txt} (Limit {ceil} RPM)"),
                                advice: "Keep revs gentle until oil warms".to_string(),
                                hud_text: "Cold Oil - Ease RPM".to_string(),
                                ..DomainAlert::default()
                            },
                        );
                    }
                } else {
                    self.alert_state.cold_rpm_since = None;
                }
            } else {
                self.alert_state.cold_rpm_since = None;
            }
        } else {
            self.alert_state.cold_rpm_since = None;
        }

        // 3. ELECTRICAL (`electrical`)
        if s.alert_electrical {
            if let Some(s12) = t
                .soc_12v
                .filter(|v| v.is_finite() && *v >= 0.0 && *v < 55.0)
            {
                let since = *self.alert_state.soc12_low_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= 5000 {
                    let crit = s12 < 40.0;
                    push_alert(
                        80,
                        DomainAlert {
                            id: "soc12".to_string(),
                            page: "electrical".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "12V BATTERY CRITICAL"
                            } else {
                                "12V BATTERY LOW"
                            }
                            .to_string(),
                            label: format!("12V {}%", s12.round() as i32),
                            hero_val: format!("{}%", s12.round() as i32),
                            detail: format!(
                                "12V Aux State of Charge < {}",
                                if crit { "40%" } else { "55%" }
                            ),
                            advice: "Drive or charge to replenish 12V".to_string(),
                            hud_text: if crit {
                                "12V Battery Critical"
                            } else {
                                "12V Battery Low"
                            }
                            .to_string(),
                            ..DomainAlert::default()
                        },
                    );
                }
            } else {
                self.alert_state.soc12_low_since = None;
            }

            if let Some(v12) = t.v12.filter(|v| v.is_finite() && *v > 5.0 && *v < 12.1) {
                let since = *self.alert_state.v12_low_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= 5000 {
                    let crit = v12 < 11.7;
                    push_alert(
                        86,
                        DomainAlert {
                            id: "v12".to_string(),
                            page: "electrical".to_string(),
                            severity: if crit { "red" } else { "amber" }.to_string(),
                            title: if crit {
                                "12V VOLTAGE CRITICAL"
                            } else {
                                "12V BATTERY LOW"
                            }
                            .to_string(),
                            label: format!("12V {v12:.1}V"),
                            hero_val: format!("{v12:.1} V"),
                            detail: format!(
                                "12V Aux Voltage < {}",
                                if crit { "11.7 V" } else { "12.1 V" }
                            ),
                            advice: if crit {
                                "Check charging system / battery"
                            } else {
                                "Drive or charge to replenish 12V"
                            }
                            .to_string(),
                            hud_text: if crit {
                                "12V Battery Critical"
                            } else {
                                "12V Battery Low"
                            }
                            .to_string(),
                            ..DomainAlert::default()
                        },
                    );
                }
            } else {
                self.alert_state.v12_low_since = None;
            }

            let speed_kmh = t.speed_kmh.unwrap_or(0.0);
            if t.stage.as_deref() == Some("D") && speed_kmh >= 10.0 {
                if let Some(v12) = t
                    .v12
                    .filter(|v| v.is_finite() && *v >= 12.1 && *v < 12.6)
                {
                    let since = *self.alert_state.v12_chg_low_since.get_or_insert(now_ms);
                    if now_ms.saturating_sub(since) >= 10_000 {
                        push_alert(
                            70,
                            DomainAlert {
                                id: "v12_chg".to_string(),
                                page: "electrical".to_string(),
                                severity: "amber".to_string(),
                                title: "12V NOT CHARGING".to_string(),
                                label: format!("12V {v12:.1}V"),
                                hero_val: format!("{v12:.1} V"),
                                detail: "Voltage < 12.6 V while driving".to_string(),
                                advice: "Check 12V DC-DC / alternator output".to_string(),
                                hud_text: "12V Not Charging".to_string(),
                                ..DomainAlert::default()
                            },
                        );
                    }
                } else {
                    self.alert_state.v12_chg_low_since = None;
                }
            } else {
                self.alert_state.v12_chg_low_since = None;
            }

            if vehicle_type != "ice"
                && t.charging.plug_connected
                && t.charging.lsc_status.as_deref() == Some("error")
            {
                push_alert(
                    76,
                    DomainAlert {
                        id: "chg_fault".to_string(),
                        page: "electrical".to_string(),
                        severity: "amber".to_string(),
                        title: "CHARGING FAULT".to_string(),
                        label: "CHG FAULT".to_string(),
                        hero_val: "FAULT".to_string(),
                        detail: "Plug-in charger reported an error".to_string(),
                        advice: "Check EVSE cable & power outlet".to_string(),
                        hud_text: "Charging Interrupted".to_string(),
                        ..DomainAlert::default()
                    },
                );
            }
        }

        // 4. BRAKE THERMAL LOAD (`brakes`)
        if s.alert_brakes && brake_heat_pct.is_finite() {
            if brake_heat_pct >= 65.0 {
                self.alert_state.brake_heat_active = true;
            } else if brake_heat_pct < 52.0 {
                self.alert_state.brake_heat_active = false;
            }
            if self.alert_state.brake_heat_active {
                let crit = brake_heat_pct >= 85.0;
                let hp = brake_heat_pct.round() as i32;
                push_alert(
                    89,
                    DomainAlert {
                        id: "brake_heat".to_string(),
                        page: "brakes".to_string(),
                        severity: if crit { "red" } else { "amber" }.to_string(),
                        title: if crit {
                            "BRAKES HOT"
                        } else {
                            "BRAKE HEAT HIGH"
                        }
                        .to_string(),
                        label: format!("BRK {hp}%"),
                        hero_val: format!("{hp}%"),
                        detail: format!(
                            "Estimated rotor heat > {}",
                            if crit { "85%" } else { "65%" }
                        ),
                        advice: "Use lower gear / coast to cool".to_string(),
                        hud_text: if crit {
                            "Brakes Hot - Downshift"
                        } else {
                            "Brake Heat Rising"
                        }
                        .to_string(),
                        ..DomainAlert::default()
                    },
                );
            }
        }

        let page_order = |p: &str| -> u8 {
            match p {
                "tpms" => 0,
                "brakes" => 1,
                "thermals" => 2,
                "electrical" => 3,
                _ => 9,
            }
        };
        all.sort_by(|(pa, a), (pb, b)| {
            let sa = u8::from(a.severity == "red");
            let sb = u8::from(b.severity == "red");
            sb.cmp(&sa)
                .then_with(|| page_order(&a.page).cmp(&page_order(&b.page)))
                .then_with(|| pb.cmp(pa))
        });

        let alerts = all.into_iter().map(|(_, a)| a).collect();
        let alerts_by_page = by_page.into_iter().map(|(k, (_, a))| (k, a)).collect();
        (alerts, alerts_by_page)
    }
}
