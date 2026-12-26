//! Central SOME/IP + Read-Only UDS + Domain Engine Coordinator (`SignalHub`).
//!
//! 1:1 port of `apps/cluster_metrics/signals.js` + `i18n.js` language decoding + `SessionManager`
//! driver profile detection + v9 HUD additions (`hudLeftOccupied`, 48V/12V recuperation,
//! `NavigationStatus` ETA, EV/ICE/Regen/Charge power decomposition).

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value as JsonValue;

use crate::config::Settings;
use crate::domain::efficiency::{
    bc_ev_to_km_per_kwh, bc_to_l100, decode_ice_start_reason, decode_reset_logic_data,
    decode_reset_option, decode_sailing_state, EfficiencySample, EfficiencyTracker, FastKw,
    RegenTracker, ResetLogicOpts,
};
use crate::domain::hud_alerts::{decode_call_state, HudAlertTracker};
use crate::domain::hud_yield::HudLeftYieldTracker;
use crate::domain::media::MediaTracker;
use crate::domain::nav::{NavTracker, DEFAULT_CR_STATUS_PATH, DEFAULT_WAZE_STATUS_PATH};
use crate::domain::perf_sampler::PerfSampler;
use crate::domain::sleep_guard::SleepGuard;
use crate::domain::units::{decode_car_units, resolve_units, DetectedCarUnits, KM_PER_MI};
use crate::domain::vehicle_profile::{
    decode_chassis_code, decode_hud_hardware, decode_vehicle_part_type, ProfileEvalHints,
    VehicleProfile, VehicleSpec,
};
use crate::domain::warmup::{WarmupInput, WarmupTracker};
use crate::logger::{DaemonLogger, LOG_BRAKE_PROBE_FILE, LOG_HUD_ALERTS_FILE};
use crate::profiles::sanitize_profile_id;
use crate::someip::codec::{
    decode_event_outputs, decode_field, decode_method_outputs, encode_method_inputs, SomeipValue,
};
use crate::someip::schema::{DispatchTarget, SomeipCatalog};
use crate::someip::transport::{
    EventType, RawSomeipMessage, Reliability, SomeipEvent, SomeipTransport, ANY_MINOR, MT_RESPONSE,
};
use crate::someip::uds::{
    decode_dsc_pedal, decode_dsc_pressure, decode_dsc_regen, hex_upper, is_positive_did,
    ReadDidRequest, ReadOnlyUdsClient, StandardDidTables, TasuResponseFrame, ECU_DME, ECU_DSC,
    ECU_SME, TASU_INTERFACE,
};
use crate::types::{
    ChargingSnapshot, DisplayLanguageInfo, DscBrakeDiag, GearboxSnapshot, HeadwaySnapshot,
    HudAlertsSnapshot, NavEta, NavLaneItem, NavLanes, NavManeuver, NavSnapshot, RenderSnapshot,
    ResolvedUnits, ShiftInfo, TelemetrySnapshot, TireSnapshot, TpmsSnapshot,
};

pub const DEFAULT_IPC_DIR: &str = "/dev/shm/cluster-info";
pub const DEFAULT_EDRIVE_WANTED_PATH: &str = "/tmp/mgu-edrive-wanted.json";
pub const DEFAULT_EDRIVE_SHARED_PATH: &str = "/tmp/mgu-edrive.json";
pub const ZF8_RATIOS: [f64; 8] = [4.714, 3.143, 2.106, 1.667, 1.285, 1.000, 0.839, 0.667];

const IPC_STALE_MS: u64 = 3_000;
const LEAD_STALE_MS: u64 = 2_500;
const UDS_KW_KEEP_MS: u64 = 15_000;
const UDS_INFLIGHT_TIMEOUT_MS: u64 = 1_200;

// ---------------------------------------------------------------------------
// Scaling & enum helpers (exact parity with app.json config.scaling & signals.js)
// ---------------------------------------------------------------------------

fn sc_rpm(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 65535 {
        return None;
    }
    Some((raw as f64) * 0.25)
}

fn sc_speed(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 65535 {
        return None;
    }
    Some((raw as f64) * 0.015625)
}

fn sc_accel(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 65535 {
        return None;
    }
    Some((raw as f64) * 0.002 - 65.0)
}

fn sc_temp(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 255 {
        return None;
    }
    Some((raw as f64) - 48.0)
}

fn sc_boost(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 255 {
        return None;
    }
    Some((raw as f64) * 0.01)
}

fn sc_battery_temp(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 255 {
        return None;
    }
    Some((raw as f64) - 50.0)
}

fn sc_ambient(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 255 {
        return None;
    }
    Some((raw as f64) * 0.5 - 40.0)
}

fn sc_pedal(v: Option<&SomeipValue>) -> Option<f64> {
    let raw = v?.as_u64()?;
    if raw == 65535 {
        return None;
    }
    Some((raw as f64) * 0.025)
}

pub fn decode_status_battery2(v: &SomeipValue) -> Option<f32> {
    let raw = v
        .field("conditionBatteryChargingCondition")
        .unwrap_or(v)
        .as_f64()?;
    if raw.is_finite() && (0.0..=100.0).contains(&raw) {
        Some(raw as f32)
    } else {
        None
    }
}

pub fn decode_cabin_temp(v: &SomeipValue) -> Option<f32> {
    let raw = v.field("temperatureInside").unwrap_or(v).as_f64()?;
    if !raw.is_finite() || !(0.0..251.0).contains(&raw) {
        return None;
    }
    let temp_c = ((raw * 0.1 + 6.0) * 10.0).round() / 10.0;
    if (6.0..=31.0).contains(&temp_c) {
        Some(temp_c as f32)
    } else {
        None
    }
}

pub fn gear_of(v: &SomeipValue) -> Option<i32> {
    if let Some(s) = v.enum_name().or_else(|| v.as_str()) {
        return match s.trim().to_ascii_uppercase().as_str() {
            "G1" => Some(1),
            "G2" => Some(2),
            "G3" => Some(3),
            "G4" => Some(4),
            "G5" => Some(5),
            "G6" => Some(6),
            "G7" => Some(7),
            "G8" => Some(8),
            "G9" => Some(9),
            "G10" => Some(10),
            "R" => Some(-1),
            "N_OR_P" => Some(0),
            _ => None,
        };
    }
    let n = v.enum_value().or_else(|| v.as_i64())?;
    if (3..=12).contains(&n) {
        Some((n - 2) as i32)
    } else if n == 1 {
        Some(-1)
    } else if n == 2 {
        Some(0)
    } else {
        None
    }
}

pub fn stage_of(v: &SomeipValue) -> Option<&'static str> {
    if let Some(s) = v.enum_name().or_else(|| v.as_str()) {
        return match s.trim().to_ascii_uppercase().as_str() {
            "P" => Some("P"),
            "R" => Some("R"),
            "N" => Some("N"),
            "D" => Some("D"),
            _ => None,
        };
    }
    match v.enum_value().or_else(|| v.as_i64())? {
        1 => Some("P"),
        2 => Some("R"),
        3 => Some("N"),
        4 => Some("D"),
        _ => None,
    }
}

pub fn program_enum_of(v: &SomeipValue) -> Option<&'static str> {
    if let Some(s) = v.enum_name().or_else(|| v.as_str()) {
        return match s.trim().to_ascii_uppercase().as_str() {
            "S_MINUS_PROGRAMM" => Some("S"),
            "M_MINUS_PROGRAMM" => Some("M"),
            "L_MINUS_PROGRAMM" => Some("L"),
            "C_MINUS_PROGRAMM" => Some("C"),
            "B_PROGRAMM" => Some("B"),
            _ => None,
        };
    }
    match v.enum_value().or_else(|| v.as_i64())? {
        1 => Some("S"),
        2 => Some("M"),
        3 => Some("L"),
        4 => Some("C"),
        5 => Some("B"),
        _ => None,
    }
}

pub fn program_of_struct(v: &SomeipValue) -> Option<&'static str> {
    let map = v.as_struct()?;
    for (k, val) in map {
        if k == "statusActualGearDrive" || k.contains("StageDrive") {
            continue;
        }
        let kl = k.to_ascii_lowercase();
        let relevant = [
            "select", "lever", "position", "program", "mode", "range", "manual", "sport", "tip",
        ]
        .iter()
        .any(|tok| kl.contains(tok));
        if !relevant {
            continue;
        }
        if val.as_bool() == Some(true) || val.as_i64() == Some(1) {
            if kl.contains("manual") || kl.contains("tip") {
                return Some("M");
            }
            if kl.contains("sport") {
                return Some("S");
            }
            continue;
        }
        let u = val
            .enum_name()
            .or_else(|| val.as_str())
            .map(|s| s.to_ascii_uppercase())
            .unwrap_or_default();
        if u.is_empty()
            || ["NOT", "INACTIVE", "INVALID", "SIGNAL", "UNKNOWN", "OFF", "NO_"]
                .iter()
                .any(|bad| u.contains(bad))
        {
            continue;
        }
        if u.contains("MANU")
            || u.contains("TIPP")
            || u == "M"
            || u.starts_with("M_")
            || u.ends_with("_M")
            || (u.starts_with('M') && u.len() == 2 && u.as_bytes()[1].is_ascii_digit())
        {
            return Some("M");
        }
        if u.contains("SPORT") || u == "S" || u.ends_with("_S") || u == "DS" {
            return Some("S");
        }
    }
    None
}

pub fn selection_of(v: &SomeipValue) -> Option<(Option<&'static str>, i32)> {
    let n = if let Some(s) = v.enum_name().or_else(|| v.as_str()) {
        match s.trim() {
            "N" => Some(1),
            "R" => Some(2),
            "P" => Some(3),
            "NP" => Some(4),
            other if other.len() == 2 && other.starts_with('_') => {
                other[1..].parse::<i64>().ok().map(|d| d + 4)
            }
            _ => None,
        }
    } else {
        None
    }
    .or_else(|| v.enum_value().or_else(|| v.as_i64()))?;
    match n {
        1 => Some((Some("N"), 0)),
        2 => Some((Some("R"), -1)),
        3 => Some((Some("P"), 0)),
        4 => Some((None, 0)),
        5..=13 => Some((Some("D"), (n - 4) as i32)),
        _ => None,
    }
}

pub fn drive_mode_of(v: &SomeipValue) -> Option<&'static str> {
    if let Some(n) = v.enum_value().or_else(|| v.as_i64()) {
        if (1..=3).contains(&n) || matches!(n, 15 | 16 | 23 | 28) {
            return Some("sport");
        }
        if (7..=9).contains(&n) || matches!(n, 18 | 20 | 21) {
            return Some("eco");
        }
        if (4..=6).contains(&n) || matches!(n, 10 | 17 | 19 | 22) {
            return Some("comfort");
        }
    }
    let u = v.enum_name().or_else(|| v.as_str())?.trim().to_ascii_uppercase();
    if u.contains("SPORT") || u.contains("BOOST") {
        Some("sport")
    } else if u.contains("ECO") || u.contains("ELECTRIC") {
        Some("eco")
    } else if u.contains("COMFORT")
        || u.contains("ADAPTIVE")
        || u.contains("HYBRID")
        || u.contains("BATTERYCONTROL")
    {
        Some("comfort")
    } else {
        None
    }
}

#[derive(Debug, Clone)]
pub struct DecodedGearboxSecure {
    pub bmw_showing_gear: bool,
    pub bmw_gear: Option<i32>,
    pub program: Option<&'static str>,
    pub stage: Option<&'static str>,
    pub raw: String,
}

pub fn decode_gearbox_secure(v: &SomeipValue) -> Option<DecodedGearboxSecure> {
    v.as_struct()?;
    let raw_g = v.field("dummy1");
    let raw_p = v.field("dummy2");
    let raw_pos = v.field("dummy4");

    let mut bmw_gear = None;
    let mut bmw_showing_gear = false;
    if let Some(g) = raw_g {
        if let Some(n) = g.enum_value().or_else(|| g.as_i64()) {
            if (1..=9).contains(&n) {
                bmw_gear = Some(n as i32);
                bmw_showing_gear = true;
            }
        }
        if bmw_gear.is_none() {
            if let Some(s) = g.enum_name().or_else(|| g.as_str()) {
                let u = s.trim().to_ascii_uppercase();
                let trimmed = u.trim_start_matches('_');
                if let Some(ch) = trimmed.chars().next() {
                    if ch.is_ascii_digit() && trimmed.contains("_P_") && trimmed.ends_with("GANG") {
                        bmw_gear = Some((ch as u8 - b'0') as i32);
                        bmw_showing_gear = true;
                    }
                }
            }
        }
    }

    let program = raw_p.and_then(|p| {
        program_enum_of(p).or_else(|| {
            if p.enum_value() == Some(0)
                || p.enum_name()
                    .map(|s| s.eq_ignore_ascii_case("DUNKELSCHALTUNG"))
                    .unwrap_or(false)
            {
                Some("D")
            } else {
                None
            }
        })
    });
    let stage = raw_pos.and_then(stage_of);
    let fmt_v = |o: Option<&SomeipValue>| -> String {
        o.and_then(|x| {
            x.enum_name()
                .map(ToOwned::to_owned)
                .or_else(|| x.enum_value().map(|n| n.to_string()))
        })
        .unwrap_or_else(|| "-".to_string())
    };
    let raw = format!(
        "g={},p={},pos={}",
        fmt_v(raw_g),
        fmt_v(raw_p),
        fmt_v(raw_pos)
    );
    Some(DecodedGearboxSecure {
        bmw_showing_gear,
        bmw_gear,
        program,
        stage,
        raw,
    })
}

pub fn decode_mdrive_gearbox(v: &SomeipValue) -> Option<(&'static str, bool, String)> {
    v.as_struct()?;
    let prog = v
        .field("displayProgramGearbox")
        .and_then(program_enum_of)
        .unwrap_or("D");
    let dl_val = v.field("displayDriveLogicGearbox");
    let drivelogic_active = dl_val
        .map(|dl| {
            if let Some(n) = dl.enum_value().or_else(|| dl.as_i64()) {
                return (1..=3).contains(&n) || n == 10;
            }
            if let Some(s) = dl.enum_name().or_else(|| dl.as_str()) {
                return matches!(
                    s.trim().to_ascii_uppercase().as_str(),
                    "_1" | "_2" | "_3" | "1" | "2" | "3" | "DUENENMODUS"
                );
            }
            false
        })
        .unwrap_or(false);
    let raw = format!(
        "prog={},dl={}",
        v.field("displayProgramGearbox")
            .and_then(|x| x
                .enum_name()
                .map(ToOwned::to_owned)
                .or_else(|| x.enum_value().map(|n| n.to_string())))
            .unwrap_or_else(|| "-".to_string()),
        dl_val
            .and_then(|x| x
                .enum_name()
                .map(ToOwned::to_owned)
                .or_else(|| x.enum_value().map(|n| n.to_string())))
            .unwrap_or_else(|| "-".to_string()),
    );
    Some((prog, drivelogic_active, raw))
}

fn is_qualifier_invalid(v: Option<&SomeipValue>) -> bool {
    let Some(q) = v else {
        return false;
    };
    if let Some(n) = q.enum_value().or_else(|| q.as_i64()) {
        if matches!(n, 14 | 15 | 255) {
            return true;
        }
    }
    if let Some(s) = q.enum_name().or_else(|| q.as_str()) {
        let u = s.to_ascii_uppercase();
        if u.contains("UNGUELTIG")
            || u.contains("INVALID")
            || u.contains("NICHT_VERFUEGBAR")
            || u.contains("UNBEFUELLT")
            || u.contains("FEHLER")
        {
            return true;
        }
    }
    false
}

pub fn decode_positive_engagement(v: &SomeipValue) -> (Option<&'static str>, Option<f64>) {
    let raw = v.field("statusPositiveEngagementPowerTrain").unwrap_or(v);
    let state = if let Some(n) = raw.enum_value().or_else(|| raw.as_i64()) {
        match n {
            4 => Some("locked"),
            8 | 9 | 13 => Some("shifting"),
            12 => Some("open"),
            14 => Some("parked"),
            _ => None,
        }
    } else if let Some(s) = raw.enum_name().or_else(|| raw.as_str()) {
        let u = s.trim().to_ascii_uppercase();
        if u.contains("VOLLER_KRAFTSCHLUSS") {
            Some("locked")
        } else if u.contains("SCHALTVORGANG") {
            Some("shifting")
        } else if u.contains("AUSGEKUPPELT") {
            Some("open")
        } else if u.contains("KAROSSERIE") {
            Some("parked")
        } else {
            None
        }
    } else {
        None
    };

    let mut rear_axle_rpm = None;
    if !is_qualifier_invalid(v.field("qualifierActualValueRPMBackAxleRedundant")) {
        if let Some(rr) = v
            .field("actualValueRPMBackAxleRedundant")
            .and_then(SomeipValue::as_f64)
        {
            if rr.is_finite() && (0.0..65530.0).contains(&rr) {
                rear_axle_rpm = Some(if rr >= 32768.0 {
                    (rr - 32768.0).abs()
                } else {
                    rr
                });
            }
        }
    }
    (state, rear_axle_rpm)
}

pub fn decode_sport_powertrain(v: &SomeipValue) -> Option<(Option<f64>, Option<f64>, Option<f64>)> {
    v.as_struct()?;
    let emotor_rpm = v
        .field("displaySportRpmEmachine")
        .and_then(SomeipValue::as_f64)
        .filter(|&r| r.is_finite() && (0.0..65530.0).contains(&r))
        .map(|r| if r >= 32768.0 { (r - 32768.0).abs() } else { r })
        .filter(|&r| r <= 18_000.0);
    let torque_nm = v
        .field("displaySportTorquePowertrain")
        .and_then(SomeipValue::as_f64)
        .filter(|&t| t.is_finite() && (0.0..4090.0).contains(&t))
        .map(|t| if t >= 1400.0 { t * 0.5 - 1023.5 } else { t })
        .filter(|&t| (-400.0..=1200.0).contains(&t));
    let power_kw = v
        .field("displaySportPowerPowertrain")
        .and_then(SomeipValue::as_f64)
        .filter(|&p| p.is_finite() && (0.0..=900.0).contains(&p));
    if emotor_rpm.is_none() && torque_nm.is_none() && power_kw.is_none() {
        None
    } else {
        Some((emotor_rpm, torque_nm, power_kw))
    }
}

#[derive(Debug, Clone, Default)]
pub struct BasicDataSetExtras {
    pub emotor_rpm: Option<f64>,
    pub emotor_torque_nm: Option<f64>,
    pub road_grip_mu: Option<f32>,
    pub ibs_v12: Option<f32>,
    pub xdrive_front_pct: Option<f32>,
}

pub fn decode_basic_data_set_extras(v: &SomeipValue) -> BasicDataSetExtras {
    let mut out = BasicDataSetExtras::default();
    if !is_qualifier_invalid(v.field("qualifierRpmEmETractSys1ActualValue")) {
        if let Some(r) = v
            .field("rpmEmETractSys1ActualValue")
            .and_then(SomeipValue::as_f64)
        {
            if r.is_finite() && (0.0..65530.0).contains(&r) {
                let val = if r >= 20000.0 { (r - 32768.0).abs() } else { r };
                if val <= 18_000.0 {
                    out.emotor_rpm = Some(val);
                }
            }
        }
        if let Some(tq) = v
            .field("torquerpmEmETractSys1ActualValue")
            .and_then(SomeipValue::as_f64)
        {
            if tq.is_finite() && (0.0..4090.0).contains(&tq) {
                let val = tq * 0.5 - 1023.5;
                if (-400.0..=600.0).contains(&val) {
                    out.emotor_torque_nm = Some(val);
                }
            }
        }
    }
    if let Some(mu) = v
        .field("mueEstimatedTyresStreet")
        .and_then(SomeipValue::as_f64)
    {
        if mu.is_finite() && mu > 0.0 && mu <= 200.0 {
            out.road_grip_mu = Some((mu.round() / 100.0) as f32);
        }
    }
    if let Some(rv) = v
        .field("statusVoltageIntelligentBoardnetSensor")
        .and_then(SomeipValue::as_f64)
    {
        if rv.is_finite() && rv < 65530.0 {
            if (90.0..=170.0).contains(&rv) {
                out.ibs_v12 = Some((rv * 0.1) as f32);
            } else if (9000.0..=17000.0).contains(&rv) {
                out.ibs_v12 = Some((rv * 0.001) as f32);
            } else if (9.0..=17.0).contains(&rv) {
                out.ibs_v12 = Some(rv as f32);
            }
        }
    }
    if !is_qualifier_invalid(v.field("qualifierValueDistributionLongitudinalTorqueRearAxisFrontAxis"))
    {
        if let Some(xd) = v
            .field("valueDistributionLongitudinalTorqueRearAxisFrontAxis")
            .and_then(SomeipValue::as_f64)
        {
            if xd.is_finite() && (0.0..=100.0).contains(&xd) {
                out.xdrive_front_pct = Some(xd as f32);
            }
        }
    }
    out
}

pub fn flag_active(v: Option<&SomeipValue>, rest_val: Option<i64>) -> Option<bool> {
    let val = v?;
    let num = val.enum_value().or_else(|| val.as_i64());
    if let (Some(n), Some(rest)) = (num, rest_val) {
        if n == rest {
            return Some(false);
        }
    }
    if let Some(b) = val.as_bool() {
        return Some(b);
    }
    if let Some(n) = num {
        if n == 0 {
            return Some(false);
        }
        if !(0..3).contains(&n) {
            return None;
        }
        if rest_val == Some(1) {
            return Some(n == 2);
        }
        return Some(n == 1 || n == 2);
    }
    let u = val.enum_name().or_else(|| val.as_str())?.trim().to_ascii_uppercase();
    if u.is_empty()
        || u.contains("INVALID")
        || u.contains("UNGUELTIG")
        || u.contains("UNKNOWN")
        || u.contains("SIGNAL_UN")
    {
        return None;
    }
    if u.contains("NICHT")
        || u.contains("KEINE")
        || u.contains("NO_")
        || u.contains("NOT_")
        || u.contains("INACTIVE")
        || u.contains("PASSIVE")
        || u.contains("RELEASED")
        || u.contains("GELOEST")
        || u.contains("OFF")
        || u == "0"
    {
        return Some(false);
    }
    if u.contains("BRAK")
        || u.contains("BREMST")
        || u.contains("BREMSUNG")
        || u.contains("ACTIVE")
        || u.contains("AKTIV")
        || u.contains("TRUE")
        || u.contains("APPLIED")
        || u.contains("ANGEZOGEN")
        || u.contains("ON")
        || u.contains("YES")
        || u == "1"
        || u == "2"
    {
        return Some(true);
    }
    None
}

// ---------------------------------------------------------------------------
// Language decoder (1:1 port of apps/cluster_metrics/i18n.js)
// ---------------------------------------------------------------------------

pub fn parse_hmi_language(v: &SomeipValue, source: &str) -> Option<DisplayLanguageInfo> {
    let num = v.enum_value().or_else(|| v.as_i64());
    let name_raw = v.enum_name().or_else(|| v.as_str()).map(|s| s.trim());

    let enum_name = if let Some(n) = num {
        match n {
            0 => "KEINE_SPRACHE",
            1 => "DEUTSCH",
            2 => "ENGLISCH__UK",
            3 => "ENGLISCH__US",
            4 => "SPANISCH",
            5 => "ITALIENISCH",
            6 => "FRANZOESISCH",
            7 => "FLAEMISCH",
            8 => "NIEDERLAENDISCH",
            9 => "ARABISCH",
            10 => "CHINESISCH_TRADITIONELL",
            11 => "CHINESISCH_SIMPLE",
            12 => "KOREANISCH",
            13 => "JAPANISCH",
            14 => "RUSSISCH",
            15 => "FRANZOESISCH__CA",
            16 => "SPANISCH__US",
            17 => "PORTUGIESISCH",
            18 => "POLNISCH",
            19 => "GRIECHISCH",
            20 => "TUERKISCH",
            21 => "UNGARISCH",
            22 => "RUMAENISCH",
            23 => "SCHWEDISCH",
            24 => "PORTUGIESISCH__BR",
            25 => "KANTONESISCH_TRADITIONELL",
            26 => "KANTONESISCH_SIMPLE",
            27 => "SLOWAKISCH",
            28 => "TSCHECHISCH",
            29 => "SLOWENISCH",
            30 => "DAENISCH",
            31 => "NORWEGISCH",
            32 => "FINNISCH",
            33 => "INDONESISCH",
            34 => "THAI",
            35 => "HEBRAEISCH_IVRIT",
            36 => "VIETNAMESISCH",
            37 => "UKRAINISCH",
            255 => "SIGNAL_UNGUELTIG",
            _ => "",
        }
        .to_string()
    } else {
        name_raw?.to_string()
    };

    let upper = enum_name.trim().to_ascii_uppercase();
    if upper.is_empty() {
        return None;
    }
    if matches!(
        upper.as_str(),
        "KEINE_SPRACHE" | "SIGNAL_UNGUELTIG" | "UNDEFINED" | "INVALID"
    ) {
        return Some(DisplayLanguageInfo {
            valid: false,
            enum_name: upper,
            locale: String::new(),
            app_lang: String::new(),
            source: source.to_string(),
        });
    }

    let (canonical_enum, locale, app_lang) = match upper.as_str() {
        "DEUTSCH" => ("DEUTSCH", "de-DE", "en"),
        "ENGLISCH__UK" => ("ENGLISCH__UK", "en-GB", "en"),
        "ENGLISCH__US" => ("ENGLISCH__US", "en-US", "en"),
        "SPANISCH" => ("SPANISCH", "es-ES", "es"),
        "SPANISCH__US" => ("SPANISCH__US", "es-MX", "es"),
        "ITALIENISCH" => ("ITALIENISCH", "it-IT", "en"),
        "FRANZOESISCH" => ("FRANZOESISCH", "fr-FR", "en"),
        "FRANZOESISCH__CA" => ("FRANZOESISCH__CA", "fr-CA", "en"),
        "FLAEMISCH" => ("FLAEMISCH", "nl-BE", "en"),
        "NIEDERLAENDISCH" => ("NIEDERLAENDISCH", "nl-NL", "en"),
        "ARABISCH" => ("ARABISCH", "ar-AE", "en"),
        "CHINESISCH_TRADITIONELL" => ("CHINESISCH_TRADITIONELL", "zh-TW", "en"),
        "CHINESISCH_SIMPLE" => ("CHINESISCH_SIMPLE", "zh-CN", "zh-CN"),
        "KANTONESISCH_TRADITIONELL" => ("KANTONESISCH_TRADITIONELL", "zh-HK", "en"),
        "KANTONESISCH_SIMPLE" => ("KANTONESISCH_SIMPLE", "zh-CN", "zh-CN"),
        "KOREANISCH" => ("KOREANISCH", "ko-KR", "en"),
        "JAPANISCH" => ("JAPANISCH", "ja-JP", "en"),
        "RUSSISCH" => ("RUSSISCH", "ru-RU", "ru"),
        "PORTUGIESISCH" => ("PORTUGIESISCH", "pt-PT", "en"),
        "PORTUGIESISCH__BR" => ("PORTUGIESISCH__BR", "pt-BR", "en"),
        _ => {
            let iso = enum_name.to_ascii_lowercase().replace('_', "-");
            if iso.starts_with("ru") {
                ("RUSSISCH", "ru-RU", "ru")
            } else if iso.starts_with("es") {
                ("SPANISCH", "es-ES", "es")
            } else if iso.starts_with("zh") {
                if iso.contains("tw") || iso.contains("hk") || iso.contains("hant") {
                    ("CHINESISCH_TRADITIONELL", "zh-TW", "en")
                } else {
                    ("CHINESISCH_SIMPLE", "zh-CN", "zh-CN")
                }
            } else {
                ("ENGLISCH__US", "en-US", "en")
            }
        }
    };

    Some(DisplayLanguageInfo {
        valid: true,
        enum_name: canonical_enum.to_string(),
        locale: locale.to_string(),
        app_lang: app_lang.to_string(),
        source: source.to_string(),
    })
}

// ---------------------------------------------------------------------------
// HVAC state classifier (1:1 port of signals.js)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct HvacState {
    pub zones_on: BTreeMap<String, bool>,
    pub zones_ac: BTreeMap<String, bool>,
    pub zones_max_ac: BTreeMap<String, bool>,
    pub zones_target_c: BTreeMap<String, f64>,
    pub ac_front: Option<bool>,
    pub max_ac_front: Option<bool>,
    pub defrost_front: Option<bool>,
    pub compressor_cmd: Option<bool>,
    pub compressor_raw: Option<f64>,
    pub blower: Option<f64>,
    pub program_dr: Option<String>,
    pub program_dr_num: Option<i64>,
}

fn collect_entries<'a>(v: &'a SomeipValue, key: &str, out: &mut Vec<&'a SomeipValue>) {
    match v {
        SomeipValue::Struct(m) => {
            if m.contains_key(key) {
                out.push(v);
                return;
            }
            for child in m.values() {
                collect_entries(child, key, out);
            }
        }
        SomeipValue::Array(arr) => {
            for child in arr {
                collect_entries(child, key, out);
            }
        }
        _ => {}
    }
}

fn zone_key(v: Option<&SomeipValue>) -> String {
    let Some(z) = v else {
        return "0".to_string();
    };
    if z.enum_name() == Some("ALL_ZONES") || z.enum_value() == Some(0) {
        return "0".to_string();
    }
    z.enum_name()
        .map(ToOwned::to_owned)
        .or_else(|| z.enum_value().map(|n| n.to_string()))
        .unwrap_or_else(|| "0".to_string())
}

fn any_zone_true(map: &BTreeMap<String, bool>) -> Option<bool> {
    if map.is_empty() {
        return None;
    }
    Some(map.values().any(|&v| v))
}

fn primary_target_temp_c(map: &BTreeMap<String, f64>) -> Option<f64> {
    for k in ["1", "DRIVER", "0", "ALL_ZONES", "2", "PASSENGER"] {
        if let Some(&t) = map.get(k) {
            if (14.0..=34.0).contains(&t) {
                return Some(t);
            }
        }
    }
    map.values().copied().find(|t| (14.0..=34.0).contains(t))
}

impl HvacState {
    pub fn feed_climate_master(&mut self, field: &str, v: &SomeipValue) {
        match field {
            "statusClimateSystemOn" => {
                let mut entries = Vec::new();
                collect_entries(v, "airConditioningOn", &mut entries);
                for e in entries {
                    if let Some(b) = e.field("airConditioningOn").and_then(SomeipValue::as_bool) {
                        self.zones_on.insert(zone_key(e.field("operationZone")), b);
                    }
                }
            }
            "statusAirCondAC" => {
                let mut entries = Vec::new();
                collect_entries(v, "acButton", &mut entries);
                for e in entries {
                    if let Some(b) = e.field("acButton").and_then(SomeipValue::as_bool) {
                        self.zones_ac.insert(zone_key(e.field("operationZone")), b);
                    }
                }
            }
            "statusAirCondMaxAC" => {
                for key in ["maxAirConditioning", "maxAC"] {
                    let mut entries = Vec::new();
                    collect_entries(v, key, &mut entries);
                    for e in entries {
                        if let Some(b) = e.field(key).and_then(SomeipValue::as_bool) {
                            self.zones_max_ac
                                .insert(zone_key(e.field("operationZone")), b);
                        }
                    }
                }
            }
            "statusTemperature" => {
                let mut entries = Vec::new();
                collect_entries(v, "targetTemperature", &mut entries);
                for e in entries {
                    if let Some(t) = e.field("targetTemperature").and_then(SomeipValue::as_f64) {
                        if t.is_finite() && (14.0..=34.0).contains(&t) {
                            self.zones_target_c
                                .insert(zone_key(e.field("operationZone")), t);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    pub fn feed_climate2(&mut self, field: &str, v: &SomeipValue) {
        let ac_enum = |o: Option<&SomeipValue>| -> Option<bool> {
            let x = o?;
            if let Some(s) = x.enum_name().or_else(|| x.as_str()) {
                return match s {
                    "KLIMAANLAGE_EIN"
                    | "MAX_AC_EIN"
                    | "DEFROST_EIN"
                    | "KLIMAKOMPRESSOR_EINSCHALTEN__S__EIN" => Some(true),
                    "KLIMAANLAGE_AUS"
                    | "MAX_AC_AUS"
                    | "DEFROST_AUS"
                    | "KLIMAKOMPRESSOR_AUSSCHALTEN__S__AUS" => Some(false),
                    _ => None,
                };
            }
            match x.enum_value().or_else(|| x.as_i64())? {
                1 => Some(true),
                0 => Some(false),
                _ => None,
            }
        };
        let first = |key: &str| -> Option<&SomeipValue> {
            let mut entries = Vec::new();
            collect_entries(v, key, &mut entries);
            entries.first().and_then(|e| e.field(key))
        };
        match field {
            "statusACFront" => {
                if let Some(b) = ac_enum(first("statusAircon")) {
                    self.ac_front = Some(b);
                }
            }
            "statusACFrontFunctions" => {
                if let Some(b) = ac_enum(first("statusMaximumAircon")) {
                    self.max_ac_front = Some(b);
                }
                if let Some(b) = ac_enum(first("statusDefrost")) {
                    self.defrost_front = Some(b);
                }
                if let Some(b) = ac_enum(first("statusAC")) {
                    self.ac_front = Some(b);
                }
                if let Some(b) = ac_enum(first("statusAirconFront")) {
                    self.compressor_cmd = Some(b);
                }
            }
            "statusActualValuePowerACCompressor" => {
                if let Some(p) = first("actualValuePowerACCompressor").and_then(SomeipValue::as_f64)
                {
                    if p.is_finite() && (0.0..255.0).contains(&p) {
                        self.compressor_raw = Some(p);
                    }
                }
            }
            "statusAirConditionDRStatus" => {
                if let Some(b) = first("statusBlowerSettingDR").and_then(SomeipValue::as_f64) {
                    if b.is_finite() && (0.0..255.0).contains(&b) {
                        self.blower = Some(b);
                    }
                }
                if let Some(prog) = first("statusAirInjectionManifoldProgramDR") {
                    let n = prog.enum_value().or_else(|| prog.as_i64());
                    let s = prog.enum_name().or_else(|| prog.as_str());
                    if n != Some(63) && s != Some("SIGNAL_UNGUELTIG") {
                        self.program_dr_num = n;
                        self.program_dr = s.map(ToOwned::to_owned);
                    }
                }
            }
            _ => {}
        }
    }

    pub fn resolve_mode(&self, cabin_temp_c: Option<f32>) -> Option<String> {
        let is_prog_off = self.program_dr_num == Some(43)
            || self.program_dr.as_deref() == Some("OFF");
        let z_on = any_zone_true(&self.zones_on);
        if is_prog_off || z_on == Some(false) || (z_on.is_none() && self.blower == Some(0.0)) {
            return Some("off".to_string());
        }
        let z_ac = any_zone_true(&self.zones_ac);
        let z_max = any_zone_true(&self.zones_max_ac);
        let max_ac = z_max == Some(true)
            || self.max_ac_front == Some(true)
            || self.program_dr_num == Some(41)
            || self.program_dr.as_deref() == Some("MAX_AC");
        let defrost = self.defrost_front == Some(true)
            || self.program_dr_num == Some(42)
            || self.program_dr.as_deref() == Some("DEFROST");
        let heat_prog =
            self.program_dr_num == Some(21) || self.program_dr.as_deref() == Some("HEAT");
        let vent_prog =
            self.program_dr_num == Some(18) || self.program_dr.as_deref() == Some("VENT");
        let ac_button = z_ac.or(self.ac_front);
        let comp_power_on = self
            .compressor_raw
            .map(|p| p > 0.0 && p < 255.0)
            .unwrap_or(false);
        let comp_explicit_off =
            self.compressor_cmd == Some(false) && self.compressor_raw == Some(0.0);

        let system_active = z_on == Some(true)
            || self.blower.map(|b| b > 0.0 && b < 255.0).unwrap_or(false)
            || max_ac
            || defrost
            || heat_prog
            || vent_prog
            || ac_button == Some(true)
            || comp_power_on;
        if !system_active {
            return None;
        }
        let target_c = primary_target_temp_c(&self.zones_target_c);
        if max_ac || (target_c.map(|t| t <= 16.0).unwrap_or(false) && ac_button != Some(false)) {
            return Some("cooling".to_string());
        }
        if heat_prog || defrost || target_c.map(|t| t >= 28.0).unwrap_or(false) {
            return Some("heating".to_string());
        }
        if let (Some(tc), Some(cab)) = (target_c, cabin_temp_c.map(f64::from)) {
            if tc >= cab + 1.2 {
                return Some("heating".to_string());
            }
            if tc <= cab - 1.0
                && (ac_button == Some(true)
                    || self.compressor_cmd == Some(true)
                    || comp_power_on)
            {
                return Some("cooling".to_string());
            }
        }
        if vent_prog && !comp_power_on && ac_button != Some(true) {
            return Some("fan".to_string());
        }
        if (ac_button == Some(true) || self.compressor_cmd == Some(true) || comp_power_on)
            && !comp_explicit_off
        {
            return Some("cooling".to_string());
        }
        if ac_button == Some(false)
            || comp_explicit_off
            || z_on == Some(true)
            || self.blower.map(|b| b > 0.0).unwrap_or(false)
        {
            return Some("fan".to_string());
        }
        None
    }
}

// ---------------------------------------------------------------------------
// Lead vehicle tracker, GearGuess, GearboxTracker, FrictionBrake, ICE Charge, Charging
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct LeadVehicleTracker {
    obj_id: Option<u64>,
    gap_m: Option<f64>,
    rel_speed_kmh: Option<f64>,
    veh_type: Option<String>,
    status: String,
    raw_gap_8: Option<i32>,
    raw_gap_x: Option<i32>,
    last_valid_ms: u64,
    ref_gap_m: Option<f64>,
    ref_ms: u64,
}

impl LeadVehicleTracker {
    pub fn reset(&mut self) {
        *self = Self::default();
        self.status = "idle".to_string();
    }

    fn clear_target(&mut self, reason: &str) {
        self.gap_m = None;
        self.rel_speed_kmh = None;
        self.last_valid_ms = 0;
        self.ref_gap_m = None;
        self.ref_ms = 0;
        self.status = reason.to_string();
    }

    fn update_distance(&mut self, gap_m: f64, obj_id: Option<u64>, now_ms: u64) {
        if !gap_m.is_finite() || !(0.4..=260.0).contains(&gap_m) {
            return;
        }
        let same_obj = obj_id.is_none() || self.obj_id.is_none() || obj_id == self.obj_id;
        if !same_obj {
            self.rel_speed_kmh = None;
            self.ref_gap_m = Some(gap_m);
            self.ref_ms = now_ms;
        } else if let Some(ref_g) = self.ref_gap_m {
            if self.ref_ms > 0 && now_ms >= self.ref_ms {
                let dt_ms = now_ms - self.ref_ms;
                if (240..=2200).contains(&dt_ms) {
                    let inst_kmh = ((gap_m - ref_g) / (dt_ms as f64 / 1000.0)) * 3.6;
                    if inst_kmh.is_finite() && inst_kmh.abs() <= 140.0 {
                        self.rel_speed_kmh = Some(match self.rel_speed_kmh {
                            None => inst_kmh,
                            Some(prev) => prev * 0.62 + inst_kmh * 0.38,
                        });
                    }
                    self.ref_gap_m = Some(gap_m);
                    self.ref_ms = now_ms;
                } else if dt_ms > 2200 {
                    self.ref_gap_m = Some(gap_m);
                    self.ref_ms = now_ms;
                }
            }
        } else {
            self.ref_gap_m = Some(gap_m);
            self.ref_ms = now_ms;
        }
        if obj_id.is_some() {
            self.obj_id = obj_id;
        }
        self.gap_m = Some(gap_m);
        self.last_valid_ms = now_ms;
    }

    pub fn feed_gap_ahead(&mut self, v: &SomeipValue, now_ms: u64) {
        let st = v.field("statusMeasurementVehicleDrivingAhead");
        let g8 = v
            .field("gapVehicleDrivingAhead")
            .and_then(SomeipValue::as_i64);
        if let Some(g) = g8 {
            self.raw_gap_8 = Some(g as i32);
        }
        let st_num = st.and_then(|s| s.enum_value().or_else(|| s.as_i64()));
        let st_str = st
            .and_then(|s| s.enum_name().or_else(|| s.as_str()))
            .unwrap_or("");
        let is_no_target = st_num == Some(0)
            || st_num.map(|n| n >= 5).unwrap_or(false)
            || st_str.contains("KEIN_ELEMENT")
            || st_str.contains("UNGUELTIG")
            || st_str.contains("FEHLER");
        if is_no_target {
            if now_ms.saturating_sub(self.last_valid_ms) > 600
                || self.raw_gap_x.map(|x| x >= 4090).unwrap_or(true)
            {
                let label = if !st_str.is_empty() {
                    st_str.to_string()
                } else {
                    st_num.map(|n| n.to_string()).unwrap_or_else(|| "none".into())
                };
                self.clear_target(&label);
            }
            return;
        }
        let is_measured = matches!(st_num, Some(1..=4))
            || st_str.contains("GEMESSEN")
            || st_str.contains("PRAEDIZIERT");
        if is_measured {
            self.status = if !st_str.is_empty() {
                st_str.to_string()
            } else {
                st_num.map(|n| n.to_string()).unwrap_or_else(|| "ok".into())
            };
            let has_fresh_front_x = self.raw_gap_x.map(|x| x > 0 && x < 4090).unwrap_or(false)
                && now_ms.saturating_sub(self.last_valid_ms) < 900;
            if !has_fresh_front_x {
                if let Some(g) = g8.filter(|&x| x > 0 && x < 250) {
                    self.update_distance(g as f64, self.obj_id, now_ms);
                }
            }
        }
    }

    pub fn feed_data_front(&mut self, v: &SomeipValue, now_ms: u64) {
        let q = v.field("qualifierEventDataFunctionFrontVehicle");
        let oid = v.field("frontVehicleObjectID").and_then(SomeipValue::as_u64);
        let gx = v.field("frontVehicleGapX").and_then(SomeipValue::as_i64);
        if let Some(g) = gx {
            self.raw_gap_x = Some(g as i32);
        }
        let q_num = q.and_then(|x| x.enum_value().or_else(|| x.as_i64()));
        let q_str = q
            .and_then(|x| x.enum_name().or_else(|| x.as_str()))
            .unwrap_or("");
        let q_invalid = matches!(q_num, Some(2 | 15))
            || q_str.contains("NOT_AVAILABLE")
            || q_str.contains("UNBEFUELLT")
            || q_str.contains("INVALID");
        if q_invalid
            || oid.map(|o| o >= 250).unwrap_or(false)
            || gx.map(|g| g <= 0 || g >= 4090).unwrap_or(false)
        {
            self.clear_target(if q_invalid { q_str } else { "no_obj" });
            return;
        }
        if let Some(g) = gx.filter(|&x| x > 0 && x < 4090) {
            self.status = if !q_str.is_empty() {
                q_str.to_string()
            } else {
                "front_ok".to_string()
            };
            self.update_distance((g as f64) * 0.0625, oid, now_ms);
        }
    }

    pub fn feed_data_front_ext(&mut self, v: &SomeipValue) {
        let Some(ot) = v.field("frontVehicleExtendedObjectType") else {
            return;
        };
        let n = ot.enum_value().or_else(|| ot.as_i64());
        let s = ot
            .enum_name()
            .or_else(|| ot.as_str())
            .map(|x| x.trim().to_string())
            .unwrap_or_default();
        if n == Some(0) || s == "KEIN_OBJEKT" || s == "SIGNAL_UNBEFUELLT" {
            return;
        }
        if !s.is_empty() {
            self.veh_type = Some(s);
        } else if let Some(code) = n {
            self.veh_type = Some(code.to_string());
        }
    }

    pub fn veh_type(&self) -> Option<&str> {
        self.veh_type.as_deref()
    }

    pub fn snapshot(&self, ego_speed_kmh: Option<f32>, now_ms: u64) -> HeadwaySnapshot {
        let active = self.gap_m.is_some()
            && self.last_valid_ms > 0
            && now_ms.saturating_sub(self.last_valid_ms) <= LEAD_STALE_MS;
        if !active {
            return HeadwaySnapshot {
                active: false,
                gap_m: None,
                headway_sec: None,
                rel_speed_kmh: None,
                status: (!self.status.is_empty()).then(|| self.status.clone()),
                raw_gap_x: self.raw_gap_x,
                raw_gap_8: self.raw_gap_8,
            };
        }
        let gap_m = self.gap_m.unwrap_or(0.0);
        let spd = ego_speed_kmh.map(f64::from).unwrap_or(0.0);
        let headway_sec = if spd >= 12.0 {
            let raw = gap_m / (spd / 3.6);
            if raw.is_finite() && raw > 0.0 {
                Some(raw.clamp(0.1, 9.9) as f32)
            } else {
                None
            }
        } else {
            None
        };
        HeadwaySnapshot {
            active: true,
            gap_m: Some(gap_m as f32),
            headway_sec,
            rel_speed_kmh: self.rel_speed_kmh.map(|r| r as f32),
            status: (!self.status.is_empty()).then(|| self.status.clone()),
            raw_gap_x: self.raw_gap_x,
            raw_gap_8: self.raw_gap_8,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GearGuess {
    clusters: Vec<(f64, u32)>,
}

impl GearGuess {
    pub fn feed(&mut self, rpm: f64, kmh: f64) -> Option<i32> {
        if !(rpm > 1100.0 && kmh > 8.0) {
            return None;
        }
        let k = rpm / kmh;
        if let Some(c) = self
            .clusters
            .iter_mut()
            .find(|(ck, _)| (*ck - k).abs() / *ck < 0.05)
        {
            c.1 = c.1.saturating_add(1);
            c.0 += (k - c.0) / f64::from(c.1.min(50));
        } else {
            if self.clusters.len() > 24 {
                self.clusters.sort_by_key(|a| std::cmp::Reverse(a.1));
                self.clusters.pop();
            }
            self.clusters.push((k, 1));
        }
        let mut gears: Vec<f64> = self
            .clusters
            .iter()
            .filter(|(_, n)| *n > 30)
            .map(|(ck, _)| *ck)
            .collect();
        gears.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
        for (i, ck) in gears.iter().enumerate() {
            if (*ck - k).abs() / *ck < 0.05 {
                return Some((i + 1) as i32);
            }
        }
        None
    }
}

#[derive(Debug, Clone)]
pub struct HwShiftEvent {
    pub from: Option<i32>,
    pub to: Option<i32>,
    pub duration_ms: u32,
    pub at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct GearboxTracker {
    rpm_per_kmh_ratio: f64,
    cal_count: u32,
    prev_gear: Option<i32>,
    prev_eng: Option<&'static str>,
    shift_active: bool,
    shift_from: Option<i32>,
    shift_to: Option<i32>,
    shift_start_ms: u64,
    shift_has_hw_start: bool,
    last_shift: Option<(ShiftInfo, u64)>,
    peak_g: f64,
    peak_g_at: u64,
}

impl Default for GearboxTracker {
    fn default() -> Self {
        Self {
            rpm_per_kmh_ratio: 22.93,
            cal_count: 0,
            prev_gear: None,
            prev_eng: None,
            shift_active: false,
            shift_from: None,
            shift_to: None,
            shift_start_ms: 0,
            shift_has_hw_start: false,
            last_shift: None,
            peak_g: 0.0,
            peak_g_at: 0,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GearboxInput<'a> {
    pub gear: Option<i32>,
    pub stage: Option<&'a str>,
    pub speed_kmh: f64,
    pub ice_rpm: f64,
    pub emotor_rpm: Option<f64>,
    pub torque_nm: Option<f64>,
    pub emotor_torque_nm: Option<f64>,
    pub sport_torque_nm: Option<f64>,
    pub hv_kw: Option<f64>,
    pub engagement: Option<&'static str>,
    pub hw_shift: Option<&'a HwShiftEvent>,
    pub sailing: bool,
    pub g_lat: f64,
    pub g_long: f64,
}

impl GearboxTracker {
    pub fn update(&mut self, d: &GearboxInput<'_>, now_ms: u64) -> (GearboxSnapshot, f32) {
        let gear = d.gear.filter(|&g| (1..=8).contains(&g));
        let ratio = gear.map(|g| ZF8_RATIOS[(g - 1) as usize]);
        let is_ev_drive = d.ice_rpm < 350.0;
        let measured_rpm = if !is_ev_drive {
            Some(d.ice_rpm)
        } else {
            d.emotor_rpm
        };

        if let (Some(r), Some(mr)) = (ratio, measured_rpm) {
            if d.speed_kmh >= 20.0
                && mr >= 600.0
                && !d.sailing
                && matches!(d.engagement, Some("locked") | None)
            {
                let obs_k = mr / (d.speed_kmh * r);
                if (16.0..=34.0).contains(&obs_k) {
                    if self.cal_count == 0 {
                        self.rpm_per_kmh_ratio = obs_k;
                    } else {
                        let alpha = if self.cal_count < 20 { 0.15 } else { 0.03 };
                        self.rpm_per_kmh_ratio =
                            self.rpm_per_kmh_ratio * (1.0 - alpha) + obs_k * alpha;
                    }
                    self.cal_count = self.cal_count.saturating_add(1);
                }
            }
        }

        let expected_locked = ratio.and_then(|r| {
            (d.speed_kmh >= 2.0).then(|| (d.speed_kmh * self.rpm_per_kmh_ratio * r).round())
        });
        let shaft_rpm = measured_rpm.map(f64::round).unwrap_or_else(|| {
            if !d.sailing && !matches!(d.stage, Some("N" | "P")) {
                expected_locked.unwrap_or(0.0)
            } else {
                0.0
            }
        });
        let slip_rpm = if let (Some(mr), Some(exp)) = (measured_rpm, expected_locked) {
            if d.speed_kmh >= 10.0 && !d.sailing && d.engagement != Some("open") {
                Some((mr - exp).round())
            } else {
                None
            }
        } else {
            None
        };

        if let Some(hws) = d.hw_shift {
            if (60..=1200).contains(&hws.duration_ms) {
                let hf = hws.from.or(self.prev_gear);
                let ht = hws.to.or(gear);
                if let (Some(from), Some(to)) = (hf, ht) {
                    if from != to
                        && self
                            .last_shift
                            .as_ref()
                            .map(|(_, at)| hws.at_ms > *at)
                            .unwrap_or(true)
                    {
                        self.last_shift = Some((
                            ShiftInfo {
                                from,
                                to,
                                duration_ms: Some(hws.duration_ms),
                            },
                            hws.at_ms,
                        ));
                        self.shift_active = false;
                    }
                }
            }
        }
        if d.engagement == Some("shifting") && self.prev_eng != Some("shifting") {
            self.shift_active = true;
            self.shift_from = self.prev_gear.or(gear);
            self.shift_to = None;
            self.shift_start_ms = now_ms;
            self.shift_has_hw_start = true;
        }
        if let (Some(g), Some(pg)) = (gear, self.prev_gear) {
            if g != pg {
                if !self.shift_active {
                    self.shift_active = true;
                    self.shift_from = Some(pg);
                    self.shift_start_ms = now_ms;
                    self.shift_has_hw_start = false;
                }
                self.shift_to = Some(g);
                if !self.shift_has_hw_start && d.engagement.is_none() {
                    self.last_shift = Some((
                        ShiftInfo {
                            from: self.shift_from.unwrap_or(pg),
                            to: g,
                            duration_ms: None,
                        },
                        now_ms,
                    ));
                }
            }
        }
        if self.shift_active {
            let elapsed = now_ms.saturating_sub(self.shift_start_ms);
            let locked_again = d.engagement == Some("locked") && self.prev_eng == Some("shifting");
            let rpm_settled = !self.shift_has_hw_start
                && self.shift_to.is_some()
                && slip_rpm.map(|s| s.abs() <= 85.0).unwrap_or(false)
                && elapsed >= 90;
            if let (Some(sf), Some(st)) = (self.shift_from, self.shift_to.or(gear)) {
                if (locked_again || rpm_settled) && sf != st {
                    let dur = (80..=950).contains(&elapsed).then_some(elapsed as u32);
                    self.last_shift = Some((
                        ShiftInfo {
                            from: sf,
                            to: st,
                            duration_ms: dur,
                        },
                        now_ms,
                    ));
                    self.shift_active = false;
                } else if elapsed > 1400 {
                    if sf != st {
                        self.last_shift = Some((
                            ShiftInfo {
                                from: sf,
                                to: st,
                                duration_ms: None,
                            },
                            now_ms,
                        ));
                    }
                    self.shift_active = false;
                }
            } else if elapsed > 1400 {
                self.shift_active = false;
            }
        }
        if gear.is_some() {
            self.prev_gear = gear;
        }
        if d.engagement.is_some() {
            self.prev_eng = d.engagement;
        }

        let clutch_state = if d.stage == Some("P") || d.engagement == Some("parked") {
            "parked"
        } else if d.sailing {
            "sailing"
        } else if d.engagement == Some("shifting") {
            "shifting"
        } else if d.engagement == Some("open") || d.stage == Some("N") {
            "open"
        } else if slip_rpm.map(|s| s.abs() >= 120.0).unwrap_or(false) && d.speed_kmh >= 12.0 {
            "slip"
        } else if d.engagement == Some("locked")
            || (gear.is_some() && d.speed_kmh >= 10.0 && d.stage == Some("D"))
        {
            "locked"
        } else {
            "idle"
        };

        let input_torque_nm = if let Some(st) = d.sport_torque_nm {
            Some(st.round())
        } else if !is_ev_drive {
            d.torque_nm
                .map(|t| (t + d.emotor_torque_nm.unwrap_or(0.0)).round())
        } else if let Some(et) = d.emotor_torque_nm {
            Some(et.round())
        } else if let Some(kw) = d.hv_kw {
            if shaft_rpm >= 250.0 {
                Some(((kw * 8600.0) / shaft_rpm).clamp(-300.0, 450.0).round())
            } else {
                None
            }
        } else {
            None
        };

        let g_mag = (d.g_lat * d.g_lat + d.g_long * d.g_long).sqrt();
        if d.stage == Some("P") {
            self.peak_g = 0.0;
            self.peak_g_at = now_ms;
        } else if g_mag >= self.peak_g || now_ms.saturating_sub(self.peak_g_at) > 60_000 {
            self.peak_g = g_mag;
            self.peak_g_at = now_ms;
        }

        let snap = GearboxSnapshot {
            clutch_state: Some(clutch_state.to_string()),
            shaft_rpm: Some(shaft_rpm as f32),
            slip_rpm: slip_rpm.map(|s| s as f32),
            input_torque_nm: input_torque_nm.map(|t| t as f32),
            last_shift: self.last_shift.as_ref().map(|(s, _)| s.clone()),
        };
        let peak_g = ((self.peak_g * 100.0).round() / 100.0) as f32;
        (snap, peak_g)
    }
}

#[derive(Debug, Clone, Default)]
pub struct FrictionBrakeInput {
    pub speed_kmh: Option<f64>,
    pub rpm: f64,
    pub gear: Option<i32>,
    pub hv_kw: Option<f64>,
    pub recup_pct: f64,
    pub g_long: Option<f64>,
    pub pedal_pct: Option<f64>,
    pub driver_braking: Option<bool>,
    pub abs_active: bool,
    pub torque_nm: Option<f64>,
    pub mass_kg: Option<f64>,
    pub brake_bar: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FrictionBrakeResult {
    pub friction_g: f32,
    pub friction_kw: f32,
    pub pure_regen: bool,
    pub brake_hold: bool,
    pub abs_active: bool,
}

pub fn compute_friction_brake(r: &FrictionBrakeInput) -> FrictionBrakeResult {
    let mass_kg = r
        .mass_kg
        .filter(|m| m.is_finite() && (1200.0..=3200.0).contains(m))
        .unwrap_or(2100.0);
    let g0 = 9.80665;
    let speed_kmh = r.speed_kmh.filter(|s| s.is_finite() && *s >= 0.0);
    let v = speed_kmh.map(|s| s / 3.6).unwrap_or(0.0);
    let eff_hv_kw = r
        .hv_kw
        .or_else(|| (r.recup_pct > 1.0).then(|| -r.recup_pct * 0.45));
    let brake_hold = r.driver_braking == Some(true)
        && speed_kmh.map(|s| s < 1.5).unwrap_or(false);

    if let Some(bar) = r.brake_bar.filter(|b| b.is_finite() && *b >= 0.0) {
        let fg = if bar >= 1.5 {
            (bar * 0.012).clamp(0.025, 1.2)
        } else {
            0.0
        };
        let pure_regen = eff_hv_kw.map(|k| k <= -1.0).unwrap_or(false)
            && speed_kmh.map(|s| s > 3.0).unwrap_or(false)
            && fg == 0.0
            && r.pedal_pct.map(|p| p <= 2.5).unwrap_or(true);
        let f_kw = if fg > 0.0 && v > 0.3 {
            (mass_kg * g0 * fg * v) / 1000.0
        } else {
            0.0
        };
        return FrictionBrakeResult {
            friction_g: fg as f32,
            friction_kw: f_kw as f32,
            pure_regen,
            brake_hold: brake_hold && fg <= 0.02,
            abs_active: r.abs_active,
        };
    }

    if r.driver_braking == Some(false) && !r.abs_active {
        let pure_lift = eff_hv_kw.map(|k| k <= -1.0).unwrap_or(false)
            && speed_kmh.map(|s| s > 3.0).unwrap_or(false)
            && r.pedal_pct.map(|p| p <= 2.5).unwrap_or(true);
        return FrictionBrakeResult {
            friction_g: 0.0,
            friction_kw: 0.0,
            pure_regen: pure_lift,
            brake_hold: false,
            abs_active: false,
        };
    }

    let Some(g_long) = r.g_long.filter(|g| g.is_finite()) else {
        let pure_only = eff_hv_kw.map(|k| k <= -1.0).unwrap_or(false)
            && speed_kmh.map(|s| s > 3.0).unwrap_or(false)
            && r.pedal_pct.map(|p| p <= 2.5).unwrap_or(true);
        return FrictionBrakeResult {
            friction_g: 0.0,
            friction_kw: 0.0,
            pure_regen: pure_only,
            brake_hold,
            abs_active: r.abs_active,
        };
    };

    if r.pedal_pct.map(|p| p > 2.5).unwrap_or(false) && r.driver_braking != Some(true) {
        return FrictionBrakeResult {
            friction_g: 0.0,
            friction_kw: 0.0,
            pure_regen: false,
            brake_hold: false,
            abs_active: r.abs_active,
        };
    }

    let a_total_decel_g = (-g_long).max(0.0);
    let f_drag_n = (if v > 0.5 { mass_kg * g0 * 0.011 } else { 0.0 }) + 0.345 * v * v;
    let a_drag_g = f_drag_n / (mass_kg * g0);

    let mut f_regen_n = 0.0;
    if let Some(kw) = eff_hv_kw {
        if kw < 0.0 && v > 0.5 {
            let v_min = 10.0 / 3.6;
            let p_regen_wheel_w = (-kw + 0.6).max(0.0) * 1000.0 / 0.88;
            let creep_taper = if v < v_min {
                ((v - 0.5) / (v_min - 0.5)).max(0.0)
            } else {
                1.0
            };
            f_regen_n = (p_regen_wheel_w / v.max(v_min)) * creep_taper;
        }
    }

    let mut f_ice_n = 0.0;
    if r.rpm >= 500.0 && v > 1.0 {
        let ratio = r
            .gear
            .filter(|&g| (1..=8).contains(&g))
            .map(|g| ZF8_RATIOS[(g - 1) as usize])
            .unwrap_or(1.285);
        let total_ratio = ratio * 2.93;
        if let Some(tq) = r.torque_nm {
            if tq < 0.0 {
                f_ice_n = (-tq) * total_ratio * 0.90 / 0.342;
            }
        } else if r.rpm >= 900.0 && r.pedal_pct.map(|p| p < 1.5).unwrap_or(true) {
            f_ice_n = 30.0 * total_ratio * 0.90 / 0.342;
        }
    }

    let a_non_friction_g = a_drag_g + (f_regen_n + f_ice_n) / (mass_kg * g0);
    let resid_g = (a_total_decel_g - a_non_friction_g).max(0.0);
    let gate = if r.driver_braking == Some(true) || r.abs_active {
        0.025
    } else if eff_hv_kw.map(|k| k < -1.0).unwrap_or(false) {
        0.16
    } else {
        0.07
    };
    let fg = if resid_g >= gate { resid_g } else { 0.0 };
    let f_kw = if fg > 0.0 && v > 0.3 {
        (mass_kg * g0 * fg * v) / 1000.0
    } else {
        0.0
    };
    let pure_regen = eff_hv_kw.map(|k| k <= -1.0).unwrap_or(false)
        && speed_kmh.map(|s| s > 3.0).unwrap_or(false)
        && fg == 0.0
        && r.pedal_pct.map(|p| p <= 2.5).unwrap_or(true);

    FrictionBrakeResult {
        friction_g: fg as f32,
        friction_kw: f_kw as f32,
        pure_regen,
        brake_hold: brake_hold && fg <= 0.02,
        abs_active: r.abs_active,
    }
}

#[derive(Debug, Clone, Default)]
pub struct IceChargeState {
    pub active: bool,
    pub last_kw: Option<f64>,
    pub last_valid_ms: u64,
}

#[allow(clippy::too_many_arguments)]
pub fn compute_ice_battery_charge(
    st: &mut IceChargeState,
    plug_connected: bool,
    charging_active: bool,
    engine_on: bool,
    rpm: f64,
    driver_braking: Option<bool>,
    abs_active: bool,
    friction_g: f32,
    brake_bar: Option<f32>,
    is_dfco: bool,
    pure_regen: bool,
    speed_kmh: Option<f64>,
    torque_nm: Option<f64>,
    pedal_pct: Option<f64>,
    recup_pct: f64,
    g_long: Option<f64>,
    hv_kw: Option<f64>,
    now_ms: u64,
) -> Option<f32> {
    let clear = |s: &mut IceChargeState| -> Option<f32> {
        s.active = false;
        s.last_kw = None;
        s.last_valid_ms = 0;
        None
    };

    if plug_connected
        || charging_active
        || !engine_on
        || rpm < 350.0
        || driver_braking == Some(true)
        || abs_active
        || friction_g > 0.02
        || brake_bar.map(|b| b >= 1.5).unwrap_or(false)
        || is_dfco
        || pure_regen
    {
        return clear(st);
    }

    let is_moving = speed_kmh.map(|s| s >= 3.0).unwrap_or(false);
    if is_moving && torque_nm.map(|t| t <= 4.0).unwrap_or(false) {
        return clear(st);
    }
    if !is_moving && torque_nm.map(|t| t < -2.0).unwrap_or(false) {
        return clear(st);
    }

    let combustion_propelling = if is_moving {
        let on_pedal = pedal_pct.map(|p| p >= 2.5).unwrap_or(false);
        if on_pedal {
            true
        } else if recup_pct >= 3.0 || g_long.map(|g| g < -0.045).unwrap_or(false) {
            false
        } else if let Some(tq) = torque_nm {
            tq > 10.0
        } else if pedal_pct.is_some() {
            false
        } else {
            g_long.map(|g| g >= -0.02).unwrap_or(true)
        }
    } else {
        true
    };

    let in_kw = hv_kw.filter(|&k| k < 0.0).map(|k| -k).unwrap_or(0.0);
    let min_kw = if st.active { 0.50 } else { 0.85 };
    if combustion_propelling && in_kw >= min_kw {
        let clamped = in_kw.clamp(0.5, 30.0);
        st.last_kw = Some(clamped);
        st.last_valid_ms = now_ms;
        st.active = true;
        return Some(clamped as f32);
    }
    if st.active && st.last_valid_ms > 0 && now_ms.saturating_sub(st.last_valid_ms) <= 650 {
        if let Some(last) = st.last_kw {
            return Some(last as f32);
        }
    }
    clear(st)
}

#[derive(Debug, Clone, Default)]
pub struct ChargingRawState {
    pub wire_plugged: Option<bool>,
    pub dc_plugged: Option<bool>,
    pub plug_locked: Option<bool>,
    pub charge_method: Option<i64>,
    pub target_soc: Option<u32>,
    pub lsc_status: Option<String>,
    pub phases: Option<u8>,
    pub precon_active: bool,
    pub pred_dur_min: Option<u32>,
    pub residual_min: Option<u32>,
    pub end_hour: Option<u8>,
    pub end_min: Option<u8>,
    pub max_amps: Option<f32>,
    pub rest_status: Option<i64>,
    pub hr_status: Option<i64>,
    pub mn_status: Option<i64>,
    pub eff_status: Option<i64>,
    shore_power_since: u64,
    smooth_charge_kw: Option<f64>,
    smooth_kw_ms: u64,
    last_est_min: Option<i32>,
}

fn format_remain_duration(mins: i32) -> String {
    if mins <= 0 {
        return String::new();
    }
    let h = mins / 60;
    let rem = mins % 60;
    if h > 0 && rem > 0 {
        format!("{h}h {rem}m")
    } else if h > 0 {
        format!("{h}h")
    } else {
        format!("{rem}m")
    }
}

fn wall_hm_plus(add_min: i64, local_offset_min: Option<i32>) -> (u32, u32) {
    let wall_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let total_min = (wall_sec / 60) + add_min + i64::from(local_offset_min.unwrap_or(0));
    let day_min = total_min.rem_euclid(1440) as u32;
    (day_min / 60, day_min % 60)
}

impl ChargingRawState {
    #[allow(clippy::too_many_arguments)]
    pub fn compute(
        &mut self,
        speed_kmh: Option<f32>,
        rpm: f32,
        hv_kw: Option<f32>,
        soc: Option<f32>,
        stage: Option<&str>,
        local_offset_min: Option<i32>,
        now_ms: u64,
    ) -> ChargingSnapshot {
        let not_stationary =
            speed_kmh.map(|s| s >= 1.5).unwrap_or(false) || matches!(stage, Some("D" | "R"));
        if not_stationary {
            self.shore_power_since = 0;
            self.smooth_charge_kw = None;
            self.smooth_kw_ms = 0;
            self.last_est_min = None;
            return ChargingSnapshot {
                source: Some("driving".to_string()),
                ..ChargingSnapshot::default()
            };
        }

        let plug_connected = if self.wire_plugged == Some(true)
            || self.dc_plugged == Some(true)
            || self.plug_locked == Some(true)
            || self
                .charge_method
                .map(|m| m > 0 && m < 200)
                .unwrap_or(false)
        {
            Some(true)
        } else if self.wire_plugged == Some(false) && self.dc_plugged != Some(true) {
            Some(false)
        } else {
            None
        };

        if plug_connected == Some(false) {
            self.smooth_charge_kw = None;
            self.smooth_kw_ms = 0;
            self.last_est_min = None;
        }

        let stationary_shore = matches!(stage, Some("P") | None)
            && rpm < 100.0
            && hv_kw.map(|k| k <= -0.65).unwrap_or(false)
            && plug_connected != Some(false);
        let mut shore_power_active = false;
        if stationary_shore {
            if self.shore_power_since == 0 {
                self.shore_power_since = now_ms;
            }
            if plug_connected == Some(true)
                || now_ms.saturating_sub(self.shore_power_since) >= 1_500
            {
                shore_power_active = true;
            }
        } else {
            self.shore_power_since = 0;
        }

        let lsc = self.lsc_status.as_deref();
        let is_lsc_active = matches!(lsc, Some("active" | "init"));
        let is_lsc_stopped = matches!(lsc, Some("done" | "none" | "error"));

        let mut remain_min: Option<i32> = self
            .residual_min
            .filter(|&m| m > 0 && m <= 2880)
            .or_else(|| self.pred_dur_min.filter(|&m| m > 0 && m <= 2880))
            .map(|m| m as i32);
        let has_clock = self.end_hour.map(|h| h <= 23).unwrap_or(false)
            && self.end_min.map(|m| m <= 59).unwrap_or(false);

        let active = is_lsc_active
            || shore_power_active
            || (plug_connected == Some(true)
                && !is_lsc_stopped
                && (hv_kw.map(|k| k <= -0.3).unwrap_or(false)
                    || remain_min.unwrap_or(0) > 0
                    || has_clock));
        let target_soc = self
            .target_soc
            .filter(|&t| (10..=100).contains(&t))
            .unwrap_or(100) as f64;
        let charge_kw = if active {
            hv_kw.filter(|&k| k < -0.05).map(|k| k.abs())
        } else {
            None
        };

        if let Some(ckw) = charge_kw.filter(|&k| k >= 0.35).map(f64::from) {
            if self.smooth_charge_kw.is_none()
                || self.smooth_kw_ms == 0
                || now_ms.saturating_sub(self.smooth_kw_ms) > 60_000
            {
                self.smooth_charge_kw = Some(ckw);
            } else if let Some(prev) = self.smooth_charge_kw {
                let dt_s =
                    ((now_ms.saturating_sub(self.smooth_kw_ms)) as f64 / 1000.0).clamp(0.05, 10.0);
                let alpha = dt_s / (25.0 + dt_s);
                self.smooth_charge_kw = Some(prev + (ckw - prev) * alpha);
            }
            self.smooth_kw_ms = now_ms;
        } else if !active {
            self.smooth_charge_kw = None;
            self.smooth_kw_ms = 0;
            self.last_est_min = None;
        }

        if active && remain_min.is_none() && has_clock {
            let (nh, nm) = wall_hm_plus(0, local_offset_min);
            let now_min = (nh * 60 + nm) as i32;
            let mut tgt_min =
                i32::from(self.end_hour.unwrap_or(0)) * 60 + i32::from(self.end_min.unwrap_or(0));
            if tgt_min + 10 < now_min {
                tgt_min += 1440;
            }
            let diff = tgt_min - now_min;
            if (1..=2880).contains(&diff) {
                remain_min = Some(diff);
            }
        }

        let est_kw = self
            .smooth_charge_kw
            .filter(|&k| k >= 0.4)
            .or_else(|| charge_kw.map(f64::from));
        if active && remain_min.is_none() {
            if let (Some(ekw), Some(sc)) = (est_kw.filter(|&k| k >= 0.4), soc.map(f64::from)) {
                if sc < target_soc {
                    let raw_est = ((target_soc - sc) / 100.0) * 10.8 / (ekw * 0.96) * 60.0;
                    let mut est = raw_est.round() as i32;
                    if let Some(prev) = self.last_est_min {
                        if (raw_est - f64::from(prev)).abs() < 1.35 {
                            est = prev;
                        } else {
                            self.last_est_min = Some(est);
                        }
                    } else {
                        self.last_est_min = Some(est);
                    }
                    if (1..=2880).contains(&est) {
                        remain_min = Some(est);
                    }
                }
            }
        }

        let finish_time_text = if active {
            if has_clock {
                Some(format!(
                    "{:02}:{:02}",
                    self.end_hour.unwrap_or(0),
                    self.end_min.unwrap_or(0)
                ))
            } else if let Some(rm) = remain_min.filter(|&r| r > 0) {
                let (fh, fm) = wall_hm_plus(i64::from(rm), local_offset_min);
                Some(format!("{fh:02}:{fm:02}"))
            } else if soc.map(|s| f64::from(s) >= target_soc - 0.5).unwrap_or(false) {
                Some("FULL".to_string())
            } else {
                Some("--:--".to_string())
            }
        } else {
            None
        };

        let source = if active {
            if is_lsc_active {
                "bmw_lsc"
            } else if plug_connected == Some(true) {
                "bmw_plug"
            } else {
                "shore_kw"
            }
        } else if plug_connected == Some(true) {
            match lsc {
                Some("done") => "complete",
                Some("paused") => "paused",
                _ => "plugged_idle",
            }
        } else {
            "idle"
        };

        ChargingSnapshot {
            active,
            plug_connected: plug_connected == Some(true) || shore_power_active,
            plug_locked: self.plug_locked == Some(true),
            precon_active: self.precon_active,
            charge_kw,
            max_amps: self.max_amps.filter(|&a| a > 0.0 && a <= 80.0).map(f32::round),
            finish_time_text,
            remain_text: if active {
                remain_min
                    .map(format_remain_duration)
                    .filter(|s| !s.is_empty())
            } else {
                None
            },
            lsc_status: self.lsc_status.clone(),
            source: Some(source.to_string()),
        }
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Derive exact signed UTC offset (minutes, snapped to 15-min increments) from a full local
/// date+time struct. Strictly rejects uninitialized zero/0xFF/0xFFFF sentinels.
pub fn calc_full_local_date_offset_min(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: Option<i64>,
    wall_now_ms: i64,
) -> Option<i32> {
    if !(2020..=2099).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
    {
        return None;
    }
    let sec = second.filter(|&s| (0..=59).contains(&s)).unwrap_or(0);
    let days = days_from_civil(year, month, day);
    let local_as_utc_ms = (days * 86_400 + hour * 3_600 + minute * 60 + sec) * 1_000;
    let diff_min = (local_as_utc_ms - wall_now_ms) as f64 / 60_000.0;
    if !diff_min.is_finite() || !(-780.0..=870.0).contains(&diff_min) {
        return None;
    }
    let snapped = ((diff_min / 15.0).round() as i32) * 15;
    (-720..=840).contains(&snapped).then_some(snapped)
}

pub fn calc_auto_time_offset_min(v: &SomeipValue, wall_now_ms: i64) -> Option<i32> {
    let tm = v.field("time")?;
    let dt = v.field("date")?;
    calc_full_local_date_offset_min(
        dt.field("year")?.as_i64()?,
        dt.field("month")?.as_i64()?,
        dt.field("day")?.as_i64()?,
        tm.field("hour")?.as_i64()?,
        tm.field("minute")?.as_i64()?,
        tm.field("second").and_then(SomeipValue::as_i64),
        wall_now_ms,
    )
}

pub fn calc_kombi_show_time_offset_min(v: &SomeipValue, wall_now_ms: i64) -> Option<i32> {
    if v.field("statusDisplayClockTimeDate")
        .and_then(|s| s.enum_value().or_else(|| s.as_i64()))
        == Some(15)
    {
        return None;
    }
    calc_full_local_date_offset_min(
        v.field("displayDateYear")?.as_i64()?,
        v.field("displayDateMonth")?.as_i64()?,
        v.field("displayDateDay")?.as_i64()?,
        v.field("displayHour")?.as_i64()?,
        v.field("displayMinute")?.as_i64()?,
        v.field("displaySecond").and_then(SomeipValue::as_i64),
        wall_now_ms,
    )
}

pub fn parse_hmi_timezone_offset_min(v: &SomeipValue) -> Option<i32> {
    if let Some(s) = v.enum_name().or_else(|| v.as_str()) {
        let u = s.trim().to_ascii_uppercase();
        if u.is_empty() || u == "UNKNOWN" {
            return None;
        }
        if u.starts_with("UTC_0000") {
            return Some(0);
        }
        if let Some(rest) = u.strip_prefix("UTC_MINUS_") {
            if rest.len() >= 4 {
                let hh: i32 = rest[0..2].parse().ok()?;
                let mm: i32 = rest[2..4].parse().ok()?;
                return Some(-(hh * 60 + mm));
            }
        }
        if let Some(rest) = u.strip_prefix("UTC_PLUS_") {
            if rest.len() >= 4 {
                let hh: i32 = rest[0..2].parse().ok()?;
                let mm: i32 = rest[2..4].parse().ok()?;
                return Some(hh * 60 + mm);
            }
        }
    }
    let n = v.enum_value().or_else(|| v.as_i64())?;
    let off = match n {
        1 => -660,
        2 => -600,
        3 => -540,
        4..=6 => -480,
        7..=10 => -420,
        11..=15 => -360,
        16..=19 => -300,
        20 => -270,
        21..=27 => -240,
        28 => -210,
        29..=33 => -180,
        34..=35 => -60,
        36..=38 => 0,
        39..=42 => 60,
        43..=52 => 120,
        53..=54 => 180,
        55 => 210,
        56..=60 => 240,
        61..=63 => 300,
        64 => 330,
        65 => 345,
        66..=67 => 360,
        68 => 390,
        69..=70 => 420,
        71..=73 => 480,
        74..=75 => 540,
        76..=77 => 570,
        78..=82 => 600,
        83..=84 => 660,
        85..=87 => 720,
        _ => return None,
    };
    Some(off)
}

// ---------------------------------------------------------------------------
// Section 5 car-return probe signal allowlist & JSON value serializer
// ---------------------------------------------------------------------------

const MAX_PROBE_RAW_EVENTS: u64 = 1_000;
const PROBE_DUP_THROTTLE_MS: u64 = 500;

/// Returns true iff `(iface, field)` belongs to the bundled Section 5 car-return probe set.
pub fn is_section5_probe_field(iface: &str, field: &str) -> bool {
    matches!(
        (iface, field),
        ("de.bmw.infotainment.KombiIF", "statusHUDSelection")
            | (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
                "statusPowerRelativRecuperation"
            )
            | (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "statusPowerRelativHybrid"
            )
            | (
                "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
                "guidingState" | "nextDestinationInfo"
            )
            | (
                "de.bmw.infotainment.navigation.PositioningCAN",
                "statusGpsPositionExtension"
            )
            | (
                "de.bmw.infotainment.navigation.positioning.Positioning",
                "rawPositionData"
            )
            | ("de.bmw.chassis.VehicleModel", "LaneSlope")
    )
}

/// Serialize a decoded `SomeipValue` into compact JSON for diagnostic probe logs.
pub fn someip_value_to_json(v: &SomeipValue) -> JsonValue {
    match v {
        SomeipValue::Bool(b) => JsonValue::Bool(*b),
        SomeipValue::I8(n) => JsonValue::from(*n),
        SomeipValue::U8(n) => JsonValue::from(*n),
        SomeipValue::I16(n) => JsonValue::from(*n),
        SomeipValue::U16(n) => JsonValue::from(*n),
        SomeipValue::I32(n) => JsonValue::from(*n),
        SomeipValue::U32(n) => JsonValue::from(*n),
        SomeipValue::I64(n) => JsonValue::from(*n),
        SomeipValue::U64(n) => JsonValue::from(*n),
        SomeipValue::F32(n) => {
            if n.is_finite() {
                serde_json::json!(n)
            } else {
                JsonValue::Null
            }
        }
        SomeipValue::F64(n) => {
            if n.is_finite() {
                serde_json::json!(n)
            } else {
                JsonValue::Null
            }
        }
        SomeipValue::String(s) => JsonValue::String(s.clone()),
        SomeipValue::Bytes(b) => {
            let cap = b.len().min(256);
            serde_json::json!({
                "len": b.len(),
                "hex": hex_upper(&b[..cap]),
            })
        }
        SomeipValue::Enum { value, name } => serde_json::json!({
            "value": value,
            "name": name,
        }),
        SomeipValue::Struct(map) => {
            let mut obj = serde_json::Map::with_capacity(map.len());
            for (k, val) in map {
                obj.insert(k.clone(), someip_value_to_json(val));
            }
            JsonValue::Object(obj)
        }
        SomeipValue::Array(items) => {
            JsonValue::Array(items.iter().map(someip_value_to_json).collect())
        }
        SomeipValue::Map(entries) => JsonValue::Array(
            entries
                .iter()
                .map(|(k, val)| {
                    serde_json::json!({
                        "k": someip_value_to_json(k),
                        "v": someip_value_to_json(val),
                    })
                })
                .collect(),
        ),
        SomeipValue::Union { tag, member, value } => serde_json::json!({
            "tag": tag,
            "member": member,
            "value": someip_value_to_json(value),
        }),
        SomeipValue::EmptyUnion => JsonValue::Null,
    }
}

// ---------------------------------------------------------------------------
// DemandSet: strict demand-driven SOME/IP & UDS gating
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DemandSet {
    pub any_active: bool,
    pub gap_ahead: bool,
    pub climate: bool,
    pub media: bool,
    pub consumption: bool,
    pub performance: bool,
    pub nav: bool,
    pub nav_eta: bool,
    pub hud_alerts: bool,
    pub hud_yield: bool,
    pub call_state: bool,
    pub eff_reason: bool,
    pub eff_sailing: bool,
    pub eff_recup_12v: bool,
    pub gear_secure: bool,
    pub acc_cluster: bool,
    pub tpms: bool,
    pub probe_section5: bool,
    pub brake_uds: bool,
    pub hv_uds: bool,
    pub fuel_uds: bool,
    pub oil_uds: bool,
    pub v12_uds: bool,
    pub gbx_uds: bool,
    pub iat_uds: bool,
    pub uds_any: bool,
}

pub fn compute_demand(
    s: &Settings,
    diag_visible: bool,
    probe_active: bool,
    resolved_vehicle_type: &str,
    hud_available: bool,
) -> DemandSet {
    let force_all = diag_visible || probe_active;
    let want_panel = s.cluster_slot_mode == "panel_only";
    let want_map = s.cluster_slot_mode == "map_only";
    let want_cluster = want_panel || want_map;
    let want_hud = hud_available && s.hud_mode == "on";
    let any_display_on = want_cluster || want_hud;
    let alerts_on = s.alerts_enabled;

    let is_ice = resolved_vehicle_type == "ice";
    let is_bev = resolved_vehicle_type == "bev";

    let l1 = s.hud_line1.as_str();
    let l2 = s.hud_line2.as_str();
    let l3 = if s.hud_line3 == "auto" {
        if is_ice { "off" } else { "brake" }
    } else {
        s.hud_line3.as_str()
    };
    let any_hud_headway = l1 == "headway" || l2 == "headway" || l3 == "headway";
    let any_hud_brake = l1 == "brake" || l2 == "brake" || l3 == "brake";
    let any_hud_eff = matches!(l1, "efficiency_gear" | "efficiency");
    let any_hud_power = matches!(l1, "power_gear")
        || matches!(l2, "power" | "power_gear")
        || matches!(s.hud_right_slot.as_str(), "auto" | "power");
    let any_hud_soc = matches!(l1, "soc")
        || matches!(l2, "soc" | "soc_oil")
        || matches!(l3, "soc" | "soc_oil")
        || s.hud_right_slot == "hv_soc";
    let any_hud_soc12 = l1 == "soc12" || l2 == "soc12" || l3 == "soc12";
    let any_hud_temps = matches!(l1, "temps")
        || matches!(l2, "temps" | "soc_oil")
        || matches!(l3, "temps" | "soc_oil")
        || s.hud_right_slot == "oil_coolant";

    let want_below1 = want_panel && s.below_speed_line1 != "off";
    let want_below2 = want_panel && s.below_speed_line2 != "off";
    let want_acc_cluster =
        (want_panel && (want_below1 || want_below2 || s.gear_display == "below_speed"))
            || force_all;
    let want_hud_yield =
        hud_available && (want_hud && s.hud_left_yield == "auto") || force_all;
    let want_gap_ahead = hud_available
        && ((want_hud && (s.hud_headway != "off" || any_hud_headway)) || force_all);
    let want_climate = (want_panel && s.cabin_temp_display)
        || (want_map && s.map_right_display == "cabin")
        || force_all;
    let want_media = (want_panel && s.widget_media) || force_all;
    let want_consumption = (want_panel && s.widget_efficiency) || force_all;
    let want_performance = (want_panel && s.widget_performance) || force_all;
    let want_nav = hud_available && (want_hud || force_all);
    let want_hud_alerts = hud_available && (want_hud || force_all);
    let want_call_state = (want_cluster && s.cluster_call_yield) || want_hud_alerts || force_all;

    let want_tire_alerts = alerts_on && s.alert_tires;
    let want_elec_alerts = alerts_on && s.alert_electrical;
    let want_therm_alerts = alerts_on && s.alert_thermals;
    let want_brake_alerts = alerts_on && s.alert_brakes;
    let want_cold_rpm_alerts = alerts_on && s.alert_cold_rpm;

    let want_tpms =
        (any_display_on && want_tire_alerts) || (want_panel && s.widget_health) || force_all;
    let want_brake_panel = want_panel
        && if s.brake_indicator == "auto" {
            !is_ice
        } else {
            s.brake_indicator != "off"
        };
    let want_brake_map = want_map
        && if s.map_right_brake == "auto" {
            !is_ice
        } else {
            s.map_right_brake != "off"
        };

    let want_ice_reason = (any_display_on
        && !is_ice
        && !is_bev
        && (want_consumption
            || (s.ice_charge_bar
                && (want_brake_panel || want_brake_map || (want_hud && any_hud_brake)))))
        || force_all;
    let want_sailing =
        (any_display_on && !is_bev && (want_consumption || want_performance)) || force_all;
    let want_recup_12v = (any_display_on && (want_hud || want_consumption)) || force_all;
    let want_gear_secure = (any_display_on
        && !is_bev
        && ((want_panel && s.gear_display != "off")
            || (want_map && s.map_right_gear)
            || (want_hud
                && (matches!(l1, "efficiency_gear" | "power_gear" | "gear")
                    || matches!(l2, "power_gear" | "gear")
                    || l3 == "gear"))))
        || force_all;

    let cr = s.corner_right_display.as_str();
    let cl = s.corner_left_display.as_str();
    let ml = s.map_left_display.as_str();
    let mr = s.map_right_display.as_str();

    let hv_uds = (any_display_on
        && !is_ice
        && (want_below1
            || want_below2
            || (want_panel
                && (s.widget_efficiency
                    || s.widget_performance
                    || s.widget_health
                    || s.hv_soc_gauge
                    || (is_bev
                        && (s.temp_gauge_overlay != "off"
                            || matches!(cr, "auto" | "hv_volts")))
                    || (!is_bev && s.ice_charge_bar)
                    || matches!(cr, "batt" | "soc" | "hv_volts")))
            || (want_map
                && (matches!(ml, "eff_power" | "hv_temp")
                    || matches!(mr, "batt" | "soc" | "hv_volts")))
            || want_therm_alerts
            || (want_hud && (any_hud_eff || any_hud_power || any_hud_soc))))
        || force_all;

    let fuel_uds = (any_display_on
        && !is_bev
        && (want_below1
            || (want_map && ml == "eff_power")
            || (want_panel && (s.widget_efficiency || s.widget_performance))
            || (want_hud && any_hud_eff)))
        || force_all;

    let oil_uds = (any_display_on
        && !is_bev
        && (want_therm_alerts
            || want_cold_rpm_alerts
            || (want_panel
                && (s.widget_performance
                    || s.widget_health
                    || !matches!(cl, "off" | "soc12")
                    || cr == "oil"
                    || s.temp_gauge_overlay == "oil"))
            || (want_map
                && (matches!(ml, "oil_cool" | "oil_gbx" | "oil" | "hv_temp" | "auto")
                    || mr == "oil"))
            || (want_hud && any_hud_temps)))
        || force_all;

    let brake_uds = (want_panel && (s.widget_performance || want_brake_panel))
        || want_brake_map
        || (want_hud && any_hud_brake)
        || (any_display_on && want_brake_alerts)
        || force_all;

    let v12_uds = (any_display_on
        && (want_elec_alerts
            || (want_panel
                && (s.widget_health
                    || s.widget_performance
                    || matches!(cr, "auto" | "soc12" | "v12")
                    || cl == "soc12"
                    || (is_bev && cl == "auto")))
            || (want_map
                && (matches!(mr, "auto" | "soc12" | "v12")
                    || ml == "soc12"
                    || (is_bev && ml == "auto")))
            || (want_hud && any_hud_soc12)))
        || force_all;

    let gbx_uds = (any_display_on
        && !is_bev
        && (want_therm_alerts
            || (want_panel
                && (s.widget_performance
                    || s.widget_health
                    || cl == "oil_gbx"
                    || (is_ice && cl == "auto")
                    || cr == "gbx"))
            || (want_map
                && (ml == "oil_gbx" || (is_ice && ml == "auto") || mr == "gbx"))))
        || force_all;

    let iat_uds = (any_display_on
        && !is_bev
        && ((want_panel && s.widget_performance && resolved_vehicle_type != "phev")
            || (want_panel && matches!(cr, "iat" | "auto"))
            || (want_map && matches!(mr, "iat" | "auto"))))
        || force_all;

    let uds_any = brake_uds || hv_uds || fuel_uds || oil_uds || v12_uds || gbx_uds || iat_uds;

    DemandSet {
        any_active: any_display_on || force_all,
        gap_ahead: want_gap_ahead,
        climate: want_climate,
        media: want_media,
        consumption: want_consumption,
        performance: want_performance,
        nav: want_nav,
        nav_eta: want_nav || probe_active,
        hud_alerts: want_hud_alerts,
        hud_yield: want_hud_yield,
        call_state: want_call_state,
        eff_reason: want_ice_reason,
        eff_sailing: want_sailing,
        eff_recup_12v: want_recup_12v,
        gear_secure: want_gear_secure,
        acc_cluster: want_acc_cluster,
        tpms: want_tpms,
        probe_section5: probe_active,
        brake_uds,
        hv_uds,
        fuel_uds,
        oil_uds,
        v12_uds,
        gbx_uds,
        iat_uds,
        uds_any,
    }
}

// ---------------------------------------------------------------------------
// Ref-counted SOME/IP Subscription Manager (clean unsubscribe + release)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct GetterSpec {
    service_id: u16,
    instance_id: u16,
    method_id: u16,
    major: u8,
    reliable: bool,
}

#[derive(Debug, Clone)]
struct GroupBinding {
    services: BTreeSet<(u16, u16, u8)>,
    events: BTreeSet<(u16, u16, u16, u16, EventType, Reliability)>,
    subs: BTreeSet<(u16, u16, u16, u8, u16)>,
    getters: Vec<GetterSpec>,
}

#[derive(Debug, Default)]
struct SubscriptionManager {
    groups: BTreeMap<String, GroupBinding>,
    svc_refs: HashMap<(u16, u16), usize>,
    ev_refs: HashMap<(u16, u16, u16), usize>,
    sub_refs: HashMap<(u16, u16, u16, u16), usize>,
    available: BTreeSet<(u16, u16)>,
    pending_getters: HashMap<(u16, u16), Vec<GetterSpec>>,
}

impl SubscriptionManager {
    fn is_group_active(&self, key: &str) -> bool {
        self.groups.contains_key(key)
    }

    #[allow(clippy::too_many_arguments)]
    fn set_group(
        &mut self,
        key: &str,
        want: bool,
        iface_name: &str,
        inst_name: &str,
        fields: &[&str],
        events: &[&str],
        catalog: &SomeipCatalog,
        transport: &dyn SomeipTransport,
    ) {
        if !want {
            self.release_group(key, transport);
            return;
        }
        if self.groups.contains_key(key) {
            return;
        }
        let Ok(iface) = catalog.interface(iface_name) else {
            return;
        };
        let Ok(inst_id) = catalog.instance_id(iface_name, inst_name) else {
            return;
        };
        let mut binding = GroupBinding {
            services: BTreeSet::new(),
            events: BTreeSet::new(),
            subs: BTreeSet::new(),
            getters: Vec::new(),
        };
        binding
            .services
            .insert((iface.service_id, inst_id, iface.major_version));

        for &fname in fields {
            if let Some(fdef) = iface.fields.get(fname) {
                if let Some(ref notif) = fdef.notifier {
                    let rel = match notif.reliable {
                        Some(true) => Reliability::Reliable,
                        Some(false) => Reliability::Unreliable,
                        None => Reliability::Unknown,
                    };
                    let eg = notif.eventgroups.first().copied().unwrap_or(1);
                    binding.events.insert((
                        iface.service_id,
                        inst_id,
                        notif.id,
                        eg,
                        EventType::Field,
                        rel,
                    ));
                    binding.subs.insert((
                        iface.service_id,
                        inst_id,
                        eg,
                        iface.major_version,
                        notif.id,
                    ));
                }
                if let Some(ref getter) = fdef.getter {
                    binding.getters.push(GetterSpec {
                        service_id: iface.service_id,
                        instance_id: inst_id,
                        method_id: getter.id,
                        major: iface.major_version,
                        reliable: getter.reliable.unwrap_or(false),
                    });
                }
            }
        }
        for &ename in events {
            if let Some(edef) = iface.events.get(ename) {
                let ev_type = if edef.selective {
                    EventType::SelectiveEvent
                } else {
                    EventType::Event
                };
                let rel = match edef.reliable {
                    Some(true) => Reliability::Reliable,
                    Some(false) => Reliability::Unreliable,
                    None => Reliability::Unknown,
                };
                let eg = edef.eventgroups.first().copied().unwrap_or(1);
                binding.events.insert((
                    iface.service_id,
                    inst_id,
                    edef.event_id,
                    eg,
                    ev_type,
                    rel,
                ));
                binding.subs.insert((
                    iface.service_id,
                    inst_id,
                    eg,
                    iface.major_version,
                    edef.event_id,
                ));
            }
        }

        // Apply ref-counted transport calls
        for &(sid, iid, major) in &binding.services {
            let cnt = self.svc_refs.entry((sid, iid)).or_insert(0);
            if *cnt == 0 {
                let _ = transport.request_service(sid, iid, major, ANY_MINOR);
            }
            *cnt += 1;
        }
        for &(sid, iid, eid, eg, etype, rel) in &binding.events {
            let cnt = self.ev_refs.entry((sid, iid, eid)).or_insert(0);
            if *cnt == 0 {
                let _ = transport.request_event(sid, iid, eid, eg, etype, rel);
            }
            *cnt += 1;
        }
        for &(sid, iid, eg, major, eid) in &binding.subs {
            let cnt = self.sub_refs.entry((sid, iid, eg, eid)).or_insert(0);
            if *cnt == 0 {
                let _ = transport.subscribe(sid, iid, eg, major, eid);
            }
            *cnt += 1;
        }

        // Trigger getters immediately if service is already available, else queue for Availability
        for g in &binding.getters {
            if self.available.contains(&(g.service_id, g.instance_id)) {
                let _ = transport.send_request(
                    g.service_id,
                    g.instance_id,
                    g.method_id,
                    g.major,
                    g.reliable,
                    true,
                    &[],
                );
            } else {
                self.pending_getters
                    .entry((g.service_id, g.instance_id))
                    .or_default()
                    .push(g.clone());
            }
        }

        self.groups.insert(key.to_string(), binding);
    }

    fn release_group(&mut self, key: &str, transport: &dyn SomeipTransport) {
        let Some(binding) = self.groups.remove(key) else {
            return;
        };
        for &(sid, iid, eg, _major, eid) in &binding.subs {
            if let Some(cnt) = self.sub_refs.get_mut(&(sid, iid, eg, eid)) {
                *cnt = cnt.saturating_sub(1);
                if *cnt == 0 {
                    self.sub_refs.remove(&(sid, iid, eg, eid));
                    let _ = transport.unsubscribe(sid, iid, eg, eid);
                }
            }
        }
        for &(sid, iid, eid, _eg, _etype, _rel) in &binding.events {
            if let Some(cnt) = self.ev_refs.get_mut(&(sid, iid, eid)) {
                *cnt = cnt.saturating_sub(1);
                if *cnt == 0 {
                    self.ev_refs.remove(&(sid, iid, eid));
                    let _ = transport.release_event(sid, iid, eid);
                }
            }
        }
        for &(sid, iid, _major) in &binding.services {
            if let Some(cnt) = self.svc_refs.get_mut(&(sid, iid)) {
                *cnt = cnt.saturating_sub(1);
                if *cnt == 0 {
                    self.svc_refs.remove(&(sid, iid));
                    self.pending_getters.remove(&(sid, iid));
                    self.available.remove(&(sid, iid));
                    let _ = transport.release_service(sid, iid);
                }
            }
        }
    }

    fn on_availability(
        &mut self,
        service: u16,
        instance: u16,
        avail: bool,
        transport: &dyn SomeipTransport,
    ) {
        if avail {
            self.available.insert((service, instance));
            if let Some(getters) = self.pending_getters.remove(&(service, instance)) {
                for g in getters {
                    let _ = transport.send_request(
                        g.service_id,
                        g.instance_id,
                        g.method_id,
                        g.major,
                        g.reliable,
                        true,
                        &[],
                    );
                }
            }
        } else {
            self.available.remove(&(service, instance));
        }
    }

    fn release_all(&mut self, transport: &dyn SomeipTransport) {
        let keys: Vec<String> = self.groups.keys().cloned().collect();
        for k in keys {
            self.release_group(&k, transport);
        }
    }
}

// ---------------------------------------------------------------------------
// DemoGenerator (1:1 port of signals.js 48s PHEV / ICE / BEV / Charging loops)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct DemoGenerator {
    t0_ms: Option<u64>,
    inj_acc: f64,
}

impl DemoGenerator {
    fn demo_hud_nav(cycle: f64) -> NavSnapshot {
        let eta = Some(NavEta {
            arrival_text: "14:35".to_string(),
            remaining_dist_text: "12.4 mi".to_string(),
            travel_time_sec: Some(1140),
        });
        if (24.0..38.0).contains(&cycle) {
            return NavSnapshot {
                route_active: true,
                has_lanes: false,
                guide: Some("BMW".to_string()),
                maneuver: Some(NavManeuver {
                    kind: "branch".to_string(),
                    dir: "HIGHWAY_OUT_RIGHT".to_string(),
                    geom: "EXIT_RIGHT_TAKE_RIGHT".to_string(),
                    dist: "0.4".to_string(),
                    unit: "mi".to_string(),
                    metres: Some(644.0),
                    countdown_frac: Some(0.55),
                    exit_badge: "14B".to_string(),
                    road: "I-280 North - San Francisco".to_string(),
                    shields: vec!["I-280".to_string()],
                    ..NavManeuver::default()
                }),
                eta,
                summary: Some("BMW: branch HIGHWAY_OUT_RIGHT [Exit 14B] 0.4mi (demo)".to_string()),
                ..NavSnapshot::default()
            };
        }
        if (38.0..44.0).contains(&cycle) {
            return NavSnapshot {
                route_active: true,
                has_lanes: false,
                guide: Some("BMW".to_string()),
                maneuver: Some(NavManeuver {
                    kind: "roundabout".to_string(),
                    exit: Some(2),
                    exit_angle: Some(180),
                    side: Some("right".to_string()),
                    dist: "450".to_string(),
                    unit: "ft".to_string(),
                    metres: Some(137.0),
                    countdown_frac: Some(0.25),
                    road: "N First St".to_string(),
                    ..NavManeuver::default()
                }),
                eta,
                summary: Some("BMW: roundabout exit 2 450ft (demo)".to_string()),
                ..NavSnapshot::default()
            };
        }
        let dist = if cycle < 18.0 { "0.3" } else { "400" };
        let unit = if cycle < 18.0 { "mi" } else { "ft" };
        NavSnapshot {
            route_active: true,
            has_lanes: true,
            guide: Some("BMW".to_string()),
            maneuver: Some(NavManeuver {
                kind: "turn".to_string(),
                dir: "RIGHT".to_string(),
                dist: dist.to_string(),
                unit: unit.to_string(),
                metres: Some(if cycle < 18.0 { 482.0 } else { 122.0 }),
                countdown_frac: Some(if cycle < 18.0 { 0.60 } else { 0.20 }),
                road: "Stevens Creek Blvd / Valley Fair".to_string(),
                ..NavManeuver::default()
            }),
            lanes: Some(NavLanes {
                lanes: vec![
                    NavLaneItem {
                        follows: vec![],
                        others: vec!["LEFT".to_string()],
                        hi: false,
                        info: Some("NONE".to_string()),
                    },
                    NavLaneItem {
                        follows: vec![],
                        others: vec!["STRAIGHT_ON".to_string()],
                        hi: false,
                        info: Some("NONE".to_string()),
                    },
                    NavLaneItem {
                        follows: vec!["RIGHT".to_string()],
                        others: vec!["STRAIGHT_ON".to_string()],
                        hi: true,
                        info: Some("NONE".to_string()),
                    },
                    NavLaneItem {
                        follows: vec!["RIGHT".to_string()],
                        others: vec![],
                        hi: true,
                        info: Some("NONE".to_string()),
                    },
                ],
                markers: vec![
                    "SOLID".to_string(),
                    "DASHED".to_string(),
                    "DASHED".to_string(),
                    "DASHED".to_string(),
                    "SOLID".to_string(),
                ],
                rec: vec![3],
                ego_lane: Some(2),
                next: vec![],
                anim: 0.0,
            }),
            eta,
            summary: Some("BMW: turn RIGHT (demo)".to_string()),
            ..NavSnapshot::default()
        }
    }

    pub fn sample(
        &mut self,
        kind: &str,
        now_ms: u64,
        media: &mut MediaTracker,
        gearbox: &mut GearboxTracker,
    ) -> (TelemetrySnapshot, VehicleSpec, Option<f64>, Option<u32>) {
        let t0 = *self.t0_ms.get_or_insert(now_ms);
        let t = now_ms.saturating_sub(t0) as f64 / 1000.0;
        let tpms_std = TpmsSnapshot {
            fl: TireSnapshot {
                pressure_bar: Some(2.4),
                target_bar: Some(2.4),
                temp_c: Some(28.0),
            },
            fr: TireSnapshot {
                pressure_bar: Some(2.4),
                target_bar: Some(2.4),
                temp_c: Some(29.0),
            },
            rl: TireSnapshot {
                pressure_bar: Some(2.6),
                target_bar: Some(2.6),
                temp_c: Some(28.0),
            },
            rr: TireSnapshot {
                pressure_bar: Some(2.6),
                target_bar: Some(2.6),
                temp_c: Some(28.0),
            },
        };

        if kind == "charging" {
            let soc = (68 + ((t % 120.0) / 15.0) as i32).min(99) as f32;
            let remain_min = (((100.0 - soc) * 3.1).round() as i32).max(12);
            let (fh, fm) = wall_hm_plus(i64::from(remain_min), None);
            let spec = VehicleSpec {
                chassis: Some("G30".to_string()),
                engine_type: Some("phev".to_string()),
                gearbox_type: Some("auto".to_string()),
                gear_count: Some(8),
                cylinders: Some(4),
            };
            let tel = TelemetrySnapshot {
                speed_kmh: Some(0.0),
                rpm: Some(0.0),
                hv_kw: Some(-3.5),
                ev_power_kw: Some(0.0),
                ice_power_kw: Some(0.0),
                regen_kw: Some(0.0),
                charge_kw: Some(3.5),
                soc: Some(soc),
                soc_12v: Some(91.0),
                v12: Some(13.7),
                hv_volts: Some(396.0),
                batt_temp_c: Some(24.0),
                oil_temp_c: Some(29.0),
                coolant_temp_c: Some(31.0),
                gearbox_oil_c: Some(32.0),
                iat_c: Some(22.0),
                ambient_c: Some(19.0),
                cabin_temp_c: Some(20.5),
                cabin_hvac_mode: Some("fan".to_string()),
                torque_nm: Some(0.0),
                pedal_pct: Some(0.0),
                stage: Some("P".to_string()),
                program: Some("D".to_string()),
                gear: Some(0),
                drive_mode: "eco".to_string(),
                driver_braking: Some(false),
                erange_km: Some(26.0),
                frange_km: Some(390.0),
                trip_dist_km: Some(42.6),
                trip_minutes: Some(54.0),
                bc_avg_speed_kmh: Some(64.0),
                bc_coasting_km: Some(5.4),
                bc_edrive_km: Some(19.1),
                bc_reset_label: Some("SINCE START".to_string()),
                bc_raw_diag: Some("DEMO".to_string()),
                avg_ev_km_per_kwh: Some(5.47),
                avg_fuel_l100: Some(7.8),
                regen_recovery_pct: Some(74.0),
                road_grip_mu: Some(0.94),
                demo: true,
                tpms: tpms_std,
                charging: ChargingSnapshot {
                    active: true,
                    plug_connected: true,
                    plug_locked: true,
                    precon_active: false,
                    charge_kw: Some(3.5),
                    max_amps: Some(16.0),
                    finish_time_text: Some(format!("{fh:02}:{fm:02}")),
                    remain_text: Some(format_remain_duration(remain_min)),
                    lsc_status: Some("active".to_string()),
                    source: Some("bmw_lsc".to_string()),
                },
                media: media.snapshot(now_ms, true),
                headway: HeadwaySnapshot {
                    status: Some("parked".to_string()),
                    ..HeadwaySnapshot::default()
                },
                nav: NavSnapshot {
                    summary: Some("No active route".to_string()),
                    ..NavSnapshot::default()
                },
                ..TelemetrySnapshot::default()
            };
            return (tel, spec, Some(0.0), Some(0));
        }

        let cycle = t % 48.0;
        let hvac_mode = if cycle < 20.0 {
            "cooling"
        } else if cycle < 34.0 {
            "fan"
        } else {
            "heating"
        };

        let (
            speed_kmh,
            rpm,
            gear,
            stage,
            program,
            hv_kw,
            hv_volts,
            soc,
            batt_temp_c,
            oil_temp_c,
            coolant_temp_c,
            boost_bar,
            dme_fuel_lh,
            erange_km,
            frange_km,
            g_long,
            g_lat,
            pedal_pct,
            driver_braking,
            torque_nm,
            emotor_rpm,
            emotor_torque_nm,
            mass_kg,
            brake_bar,
            drive_mode,
            gearbox_oil_c,
            iat_c,
            xdrive_front_pct,
            spec,
        ) = if kind == "bev" {
            let (spd, kw, gl, ped, brk, erpm, etq, hv, bb, dm) = if (10.0..20.0).contains(&cycle) {
                (104.0, 142.0, 0.42, 68.0, false, 8420.0, 340.0, 378.0, 0.0, "sport")
            } else if (20.0..28.0).contains(&cycle) {
                (58.0, -52.0, -0.18, 0.0, true, 4810.0, -175.0, 402.0, 0.0, "comfort")
            } else if (28.0..36.0).contains(&cycle) {
                (38.0, -68.0, -0.44, 0.0, true, 3150.0, -215.0, 404.0, 22.0, "comfort")
            } else if (36.0..42.0).contains(&cycle) {
                (84.0, 14.8, 0.0, 18.0, false, 6950.0, 85.0, 390.0, 0.0, "eco")
            } else if cycle >= 42.0 {
                (0.0, 1.4, 0.0, 0.0, true, 0.0, 0.0, 394.0, 14.0, "comfort")
            } else {
                (68.0, 18.4, 0.03, 24.0, false, 5640.0, 128.0, 388.0, 0.0, "comfort")
            };
            (
                spd,
                0.0,
                0,
                "D",
                "D",
                Some(kw),
                Some(hv),
                Some(64.0 - (cycle * 0.08).floor()),
                Some(24.5),
                None,
                None,
                None,
                None,
                Some(286.0),
                None,
                gl,
                0.16 * (t * 0.65).sin(),
                ped,
                brk,
                etq,
                Some(erpm),
                Some(etq),
                2185.0,
                Some(bb),
                dm,
                None,
                None,
                0.0,
                VehicleSpec {
                    chassis: Some("G08".to_string()),
                    engine_type: Some("bev".to_string()),
                    gearbox_type: Some("auto".to_string()),
                    gear_count: Some(0),
                    cylinders: Some(0),
                },
            )
        } else if kind == "ice" {
            let warm = ((cycle - 4.0) / 22.0).clamp(0.0, 1.0);
            let oil = 32.0 + warm * 64.0;
            let cool = 55.0 + warm * 35.0;
            let (spd, r, g, bst, flh, gl, ped, brk, tq, prg) = if (16.0..26.0).contains(&cycle) {
                (96.0, 3200.0, 5, 0.58, 12.4, 0.26, 58.0, false, 260.0, "D")
            } else if (26.0..32.0).contains(&cycle) {
                (108.0, 1750.0, 7, 0.0, 0.0, -0.05, 0.0, false, -32.0, "D")
            } else if (32.0..38.0).contains(&cycle) {
                (48.0, 1400.0, 4, 0.0, 0.0, -0.32, 0.0, true, -25.0, "D")
            } else if (38.0..44.0).contains(&cycle) {
                (72.0, 2600.0, 4, 0.42, 9.1, 0.10, 36.0, false, 185.0, "S")
            } else if cycle >= 44.0 {
                (0.0, 720.0, 1, 0.0, 0.9, 0.0, 0.0, true, 15.0, "D")
            } else {
                (68.0, 1850.0, 5, 0.25, 6.2, 0.02, 22.0, false, 120.0, "D")
            };
            self.inj_acc += flh * 140.0;
            (
                spd,
                r,
                g,
                "D",
                prg,
                None,
                None,
                None,
                None,
                Some(oil),
                Some(cool),
                Some(bst),
                Some(flh),
                None,
                Some(418.0),
                gl,
                0.14 * (t * 0.7).sin(),
                ped,
                brk,
                tq,
                None,
                None,
                1780.0,
                None,
                if prg == "S" { "sport" } else { "comfort" },
                Some(72.0 + warm * 14.0),
                Some(34.0),
                22.0,
                VehicleSpec {
                    chassis: Some("G20".to_string()),
                    engine_type: Some("ice".to_string()),
                    gearbox_type: Some("auto".to_string()),
                    gear_count: Some(8),
                    cylinders: Some(6),
                },
            )
        } else {
            // Default PHEV (G30 530e)
            let (spd, r, g, prg, kw, oil, cool, bst, flh, dm, gl, ped, brk, tq) =
                if (12.0..17.0).contains(&cycle) {
                    (54.0, 0.0, 4, "D", -26.0, 48.0, 73.0, 0.0, 0.0, "comfort", -0.11, 0.0, true, 0.0)
                } else if (17.0..22.0).contains(&cycle) {
                    (36.0, 0.0, 3, "D", -22.0, 48.0, 73.0, 0.0, 0.0, "comfort", -0.34, 0.0, true, 0.0)
                } else if (22.0..26.0).contains(&cycle) {
                    (0.0, 0.0, 1, "D", 1.6, 48.0, 73.0, 0.0, 0.0, "comfort", 0.0, 0.0, true, 0.0)
                } else if (26.0..36.0).contains(&cycle) {
                    (98.0, 2350.0, 6, "D", -6.2, 48.0, 73.0, 0.24, 7.4, "comfort", 0.04, 28.0, false, 110.0)
                } else if (36.0..44.0).contains(&cycle) {
                    (104.0, 2950.0, 5, "D", 4.5, 94.0, 92.0, 0.58, 10.6, "comfort", 0.22, 55.0, false, 240.0)
                } else if cycle >= 44.0 {
                    (82.0, 2650.0, 4, "S", 3.0, 96.0, 92.0, 0.36, 8.8, "sport", 0.08, 35.0, false, 165.0)
                } else {
                    (72.0, 0.0, 5, "D", 14.2, 48.0, 73.0, 0.0, 0.0, "comfort", 0.02, 18.0, false, 0.0)
                };
            self.inj_acc += flh * 140.0;
            let em_rpm = if r < 350.0 && (1..=8).contains(&g) {
                Some((spd * 22.93 * ZF8_RATIOS[(g - 1) as usize]).round())
            } else {
                None
            };
            (
                spd,
                r,
                g,
                "D",
                prg,
                Some(kw),
                Some(364.0),
                Some(68.0 - (cycle * 0.12).floor()),
                Some(23.5),
                Some(oil),
                Some(cool),
                Some(bst),
                Some(flh),
                Some(31.0),
                Some(410.0),
                gl,
                0.12 * (t * 0.6).sin(),
                ped,
                brk,
                tq,
                em_rpm,
                None,
                2100.0,
                None,
                dm,
                Some(76.0),
                Some(29.0),
                0.0,
                VehicleSpec {
                    chassis: Some("G30".to_string()),
                    engine_type: Some("phev".to_string()),
                    gearbox_type: Some("auto".to_string()),
                    gear_count: Some(8),
                    cylinders: Some(4),
                },
            )
        };

        let fb = compute_friction_brake(&FrictionBrakeInput {
            speed_kmh: Some(speed_kmh),
            rpm,
            gear: (gear >= 1).then_some(gear),
            hv_kw,
            recup_pct: hv_kw.filter(|&k| k < 0.0).map(|k| (-k * 1.5).min(100.0)).unwrap_or(0.0),
            g_long: Some(g_long),
            pedal_pct: Some(pedal_pct),
            driver_braking: Some(driver_braking),
            abs_active: false,
            torque_nm: Some(torque_nm),
            mass_kg: Some(mass_kg),
            brake_bar,
        });

        let (gbx_snap, peak_g) = gearbox.update(
            &GearboxInput {
                gear: (gear >= 1).then_some(gear),
                stage: Some(stage),
                speed_kmh,
                ice_rpm: rpm,
                emotor_rpm,
                torque_nm: Some(torque_nm),
                emotor_torque_nm,
                sport_torque_nm: None,
                hv_kw,
                engagement: Some(if stage == "P" { "parked" } else { "locked" }),
                hw_shift: None,
                sailing: false,
                g_lat,
                g_long,
            },
            now_ms,
        );

        let headway = if speed_kmh < 5.0 {
            HeadwaySnapshot {
                active: true,
                gap_m: Some(4.6),
                headway_sec: None,
                rel_speed_kmh: Some(0.0),
                status: Some("demo".to_string()),
                ..HeadwaySnapshot::default()
            }
        } else if driver_braking {
            HeadwaySnapshot {
                active: true,
                gap_m: Some(16.5),
                headway_sec: Some((16.5 / (speed_kmh.max(12.0) / 3.6)) as f32),
                rel_speed_kmh: Some(-10.2),
                status: Some("demo".to_string()),
                ..HeadwaySnapshot::default()
            }
        } else {
            HeadwaySnapshot {
                active: true,
                gap_m: Some(36.0),
                headway_sec: Some((36.0 / (speed_kmh / 3.6)) as f32),
                rel_speed_kmh: Some(-1.2),
                status: Some("demo".to_string()),
                ..HeadwaySnapshot::default()
            }
        };

        let ice_power_kw = if rpm >= 350.0 && torque_nm > 0.0 {
            Some(((torque_nm * rpm) / 9549.3) as f32)
        } else {
            Some(0.0)
        };
        let ev_power_kw = hv_kw.map(|k| if k > 0.05 { k as f32 } else { 0.0 });
        let is_ice_charge = rpm >= 350.0 && !driver_braking && hv_kw.map(|k| k < -0.5).unwrap_or(false);
        let regen_kw = if !is_ice_charge {
            hv_kw.map(|k| if k < -0.05 { (-k) as f32 } else { 0.0 })
        } else {
            Some(0.0)
        };
        let charge_kw = if is_ice_charge {
            hv_kw.map(|k| (-k) as f32)
        } else {
            Some(0.0)
        };

        let tel = TelemetrySnapshot {
            speed_kmh: Some(speed_kmh as f32),
            rpm: Some(rpm as f32),
            hv_kw: hv_kw.map(|v| v as f32),
            ev_power_kw,
            ice_power_kw,
            regen_kw,
            charge_kw,
            recuperation_48v_pct: hv_kw
                .filter(|&k| k < 0.0)
                .map(|k| ((-k * 1.6).min(100.0)) as f32),
            recuperation_12v_pct: if kind == "ice" && g_long < -0.02 {
                Some(38.0)
            } else {
                None
            },
            soc: soc.map(|v| v as f32),
            soc_12v: Some(86.0),
            v12: Some(13.8),
            hv_volts: hv_volts.map(|v| v as f32),
            batt_temp_c: batt_temp_c.map(|v| v as f32),
            oil_temp_c: oil_temp_c.map(|v| v as f32),
            coolant_temp_c: coolant_temp_c.map(|v| v as f32),
            gearbox_oil_c: gearbox_oil_c.map(|v| v as f32),
            iat_c: iat_c.map(|v| v as f32),
            ambient_c: Some(21.5),
            cabin_temp_c: Some(22.0),
            cabin_hvac_mode: Some(hvac_mode.to_string()),
            boost_bar: boost_bar.map(|v| v as f32),
            torque_nm: Some(torque_nm as f32),
            pedal_pct: Some(pedal_pct as f32),
            stage: Some(stage.to_string()),
            program: Some(program.to_string()),
            gear: Some(gear),
            bmw_showing_gear: matches!(program, "S" | "M"),
            drive_mode: drive_mode.to_string(),
            friction_g: fb.friction_g,
            friction_kw: Some(fb.friction_kw),
            brake_bar: brake_bar.map(|v| v as f32),
            brake_hold: fb.brake_hold,
            pure_regen: fb.pure_regen,
            abs_active: fb.abs_active,
            driver_braking: Some(driver_braking),
            recup_pct: hv_kw
                .filter(|&k| k < 0.0)
                .map(|k| ((-k * 1.5).min(100.0)) as f32),
            g_lat: Some(g_lat as f32),
            g_long: Some(g_long as f32),
            peak_g: Some(peak_g),
            road_grip_mu: Some(0.94),
            xdrive_front_pct: Some(xdrive_front_pct as f32),
            sailing: false,
            regen_recovery_pct: (kind != "ice").then_some(74.0),
            avg_ev_km_per_kwh: (kind != "ice").then_some(5.47),
            avg_fuel_l100: (kind != "bev").then_some(7.8),
            erange_km: erange_km.map(|v| v as f32),
            frange_km: frange_km.map(|v| v as f32),
            trip_dist_km: Some(42.6),
            trip_minutes: Some(54.0),
            bc_avg_speed_kmh: Some(64.0),
            bc_coasting_km: Some(5.4),
            bc_edrive_km: if kind == "ice" {
                None
            } else if kind == "bev" {
                Some(42.6)
            } else {
                Some(19.1)
            },
            bc_reset_label: Some("SINCE START".to_string()),
            bc_raw_diag: Some("DEMO".to_string()),
            demo: true,
            gearbox: gbx_snap,
            tpms: tpms_std,
            media: media.snapshot(now_ms, true),
            headway,
            nav: Self::demo_hud_nav(cycle),
            ..TelemetrySnapshot::default()
        };

        (
            tel,
            spec,
            dme_fuel_lh,
            (kind != "bev").then_some((self.inj_acc.round() as u32) & 0xFFFF),
        )
    }
}

// ---------------------------------------------------------------------------
// UDS Scheduler state (strictly ReadDidRequest 0x22 only)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UdsPurpose {
    SmeHvV(usize),
    SmeHvI,
    SmeSoc,
    SmeCellT,
    DmeFuel(usize),
    DmeOil,
    DmeV12(usize),
    DmeIat,
    EgsOil,
    DscF150,
    DscProbeE5,
    DscProbe29,
    DscPress(u16),
    DscPedal,
    DscRegen,
}

#[derive(Debug, Clone)]
struct InflightUds {
    ecu: u8,
    purpose: UdsPurpose,
    sent_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct DscState {
    sgbd: Option<String>,
    press_did: Option<u16>,
    press_unsupported: bool,
    probed: bool,
    wheel_sensor_seen: bool,
    caliper_bar: Option<f32>,
    k1_bar: Option<f32>,
    k2_bar: Option<f32>,
    ch4_bar: Option<f32>,
    ch8_bar: Option<f32>,
    weg_ist_mm: Option<f32>,
    weg_leer_mm: Option<f32>,
    regen_soll_nm: Option<f32>,
    regen_ist_nm: Option<f32>,
    nrc: Option<String>,
    t_ms: u64,
    silent_since_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct IpcPeerCache {
    active: bool,
    kw: Option<f64>,
    soc: Option<f64>,
    erange_km: Option<f64>,
    frange_km: Option<f64>,
    batt_c: Option<f64>,
    brake_bar: Option<f64>,
    last_scan_ms: u64,
    last_wanted_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct LiveSignals {
    speed_kmh: Option<f64>,
    rpm: Option<f64>,
    gear: Option<i32>,
    guessed_gear: Option<i32>,
    stage: Option<String>,
    program: Option<String>,
    mdrive_program: Option<String>,
    mdrive_active: bool,
    mdrive_raw: Option<String>,
    bmw_showing_gear: bool,
    gbx_secure_program: Option<String>,
    gbx_engagement: Option<&'static str>,
    gbx_eng_t: u64,
    gbx_shift_start_ms: u64,
    gbx_shift_from_gear: Option<i32>,
    gbx_hw_shift: Option<HwShiftEvent>,
    oil_temp_c: Option<f64>,
    coolant_temp_c: Option<f64>,
    batt_temp_c: Option<f64>,
    uds_batt_c: Option<f64>,
    gearbox_oil_c: Option<f64>,
    gearbox_oil_egs_c: Option<f64>,
    gearbox_oil_egs_t: u64,
    gearbox_oil_bds_c: Option<f64>,
    bds_gbx_first: Option<u64>,
    bds_gbx_moved: bool,
    egs_fails: u32,
    iat_c: Option<f64>,
    ambient_c: Option<f64>,
    cabin_temp_c: Option<f32>,
    boost_bar: Option<f64>,
    torque_nm: Option<f64>,
    sport_emotor_rpm: Option<f64>,
    sport_torque_nm: Option<f64>,
    sport_power_kw: Option<f64>,
    sport_pt_t: u64,
    bds_emotor_rpm: Option<f64>,
    bds_emotor_torque_nm: Option<f64>,
    bds_emotor_t: u64,
    road_grip_mu: Option<f32>,
    xdrive_front_pct: Option<f32>,
    ibs_v12: Option<f32>,
    v12: Option<f64>,
    soc_12v: Option<f32>,
    pedal_pct: Option<f64>,
    g_long: Option<f64>,
    g_lat: Option<f64>,
    mass_kg: Option<f64>,
    raw_braking: Option<i64>,
    brake_rest_val: Option<i64>,
    driver_braking: Option<bool>,
    abs_active: bool,
    drive_mode: Option<String>,
    drive_mode_raw: Option<String>,
    inj_volume_raw: Option<u32>,
    inj_volume_t: u64,
    dme_fuel_lh: Option<f64>,
    drive_needle_pct: Option<f64>,
    recup_needle_pct: Option<f64>,
    needle_t: u64,
    recup_12v_pct: Option<f32>,
    someip_soc_pct: Option<f64>,
    uds_soc: Option<f64>,
    uds_hv_v: Option<f64>,
    uds_hv_v_t: u64,
    uds_kw: Option<f64>,
    uds_kw_t: u64,
    lsc_volts: Option<f64>,
    lsc_volts_t: u64,
    erange_km: Option<f64>,
    frange_km: Option<f64>,
    has_ev: bool,
    has_fuel_tank: Option<bool>,
    op_mode_hybrid: Option<String>,
    ice_start_reason: Option<String>,
    sailing: bool,
    bc_fuel_l100: Option<f64>,
    bc_ev_km_per_kwh: Option<f64>,
    bc_avg_speed_kmh: Option<f64>,
    raw_way_passed: Option<f64>,
    trip_dist_km: Option<f64>,
    trip_minutes: Option<f64>,
    rl3_seen: bool,
    last_rl_raw: Option<SomeipValue>,
    last_rl_tag: Option<String>,
    ch3_reset_option: Option<u8>,
    rl_avg_fuel_l100: Option<f64>,
    rl_avg_ev_km_per_kwh: Option<f64>,
    rl_avg_speed_kmh: Option<f64>,
    rl_trip_minutes: Option<f64>,
    bc_trip_dist_km: Option<f64>,
    bc_coasting_km: Option<f64>,
    bc_edrive_km: Option<f64>,
    bc_reset_label: Option<String>,
    bc_raw_diag: Option<String>,
    car_clock_offset_min: Option<i32>,
    car_clock_source: Option<String>,
    vehicle_spec: VehicleSpec,
    hud_cfg_raw: Option<SomeipValue>,
    hud_cfg2_raw: Option<SomeipValue>,
    hud_status_raw: Option<SomeipValue>,
    hud_detected: Option<bool>,
    hud_detect_source: Option<String>,
    units_ext: Option<SomeipValue>,
    units_bn: Option<SomeipValue>,
    units_bc: Option<SomeipValue>,
    tpms_raw_p: [Option<f64>; 4],
    tpms_raw_target: [Option<f64>; 4],
    tpms_raw_temp: [Option<f64>; 4],
    tpms_psi_seen: bool,
    tpms: TpmsSnapshot,
    lang_hmi1: Option<DisplayLanguageInfo>,
    lang_hmi2: Option<DisplayLanguageInfo>,
    display_language: Option<DisplayLanguageInfo>,
}

// ---------------------------------------------------------------------------
// SignalHub
// ---------------------------------------------------------------------------

pub struct SignalHub {
    catalog: Option<Arc<SomeipCatalog>>,
    transport: Option<Arc<dyn SomeipTransport>>,
    uds: Option<ReadOnlyUdsClient>,
    subs: SubscriptionManager,
    logger: Arc<DaemonLogger>,
    data_dir: PathBuf,
    ipc_dir: PathBuf,
    edrive_wanted_path: PathBuf,
    edrive_shared_path: PathBuf,

    pub sleep_guard: SleepGuard,
    pub hud_yield: HudLeftYieldTracker,
    pub profile: VehicleProfile,
    pub efficiency: EfficiencyTracker,
    pub fast_kw: FastKw,
    pub regen: RegenTracker,
    pub media: MediaTracker,
    pub nav: NavTracker,
    pub hud_alerts: HudAlertTracker,
    pub lead: LeadVehicleTracker,
    pub gearbox: GearboxTracker,
    pub warmup: WarmupTracker,
    pub perf: PerfSampler,

    guess: GearGuess,
    hvac: HvacState,
    charging_raw: ChargingRawState,
    ice_charge_state: IceChargeState,
    demo_gen: DemoGenerator,
    live: LiveSignals,
    dsc: DscState,
    ipc: IpcPeerCache,
    demand: DemandSet,
    core_started: bool,
    diag_visible: bool,
    last_real_signal_ms: u64,
    active_mp_sub_inst: Option<String>,
    pending_profile_id: Option<String>,
    last_profile_id: Option<String>,
    call_state: u8,
    call_state_changed_at: u64,
    call_ended_at: u64,

    // UDS scheduling
    uds_queue: VecDeque<(ReadDidRequest, UdsPurpose)>,
    uds_inflight: Option<InflightUds>,
    hv_v_pinned_idx: Option<usize>,
    dme_fuel_pinned_idx: Option<usize>,
    dme_v12_pinned_idx: Option<usize>,
    sme_answered: bool,
    sme_silent_since_ms: u64,
    last_dsc_poll_ms: u64,
    last_fast_uds_ms: u64,
    last_slow_uds_ms: u64,
    fast_uds_tick: u64,
    slow_uds_tick: u64,
    reading_uds: bool,
    probe_until_ms: u64,
    last_probe_step_ms: u64,
    last_probe_log_ms: u64,
    probe_lines: u64,
    probe_raw_events: u64,
    probe_last_raw: HashMap<(String, String), (Vec<u8>, u64)>,
    probe_path: String,
    nav_query_inflight_at: Option<u64>,
    last_nav_poll_ms: u64,
    nav_grc_views_queried: BTreeSet<String>,
    nav_grc_views_seeded: BTreeSet<String>,
    pending_rpc: HashMap<u16, String>,
}

impl SignalHub {
    pub fn new(
        catalog: Option<Arc<SomeipCatalog>>,
        transport: Option<Arc<dyn SomeipTransport>>,
        data_dir: &Path,
        logger: Arc<DaemonLogger>,
    ) -> Self {
        let uds = catalog
            .as_ref()
            .and_then(|c| ReadOnlyUdsClient::from_catalog(c).ok());
        let profile_cache = Some(data_dir.join("vehicle_profile.json"));
        let alert_log_path = Some(
            data_dir
                .join(LOG_HUD_ALERTS_FILE)
                .to_string_lossy()
                .into_owned(),
        );
        let probe_path = data_dir
            .join(LOG_BRAKE_PROBE_FILE)
            .to_string_lossy()
            .into_owned();
        Self {
            catalog,
            transport,
            uds,
            subs: SubscriptionManager::default(),
            logger: Arc::clone(&logger),
            data_dir: data_dir.to_path_buf(),
            ipc_dir: PathBuf::from(DEFAULT_IPC_DIR),
            edrive_wanted_path: PathBuf::from(DEFAULT_EDRIVE_WANTED_PATH),
            edrive_shared_path: PathBuf::from(DEFAULT_EDRIVE_SHARED_PATH),
            sleep_guard: SleepGuard::new(),
            hud_yield: HudLeftYieldTracker::new(),
            profile: VehicleProfile::new(profile_cache),
            efficiency: EfficiencyTracker::new(),
            fast_kw: FastKw::new(),
            regen: RegenTracker::new(),
            media: MediaTracker::new(),
            nav: NavTracker::new(
                PathBuf::from(DEFAULT_CR_STATUS_PATH),
                PathBuf::from(DEFAULT_WAZE_STATUS_PATH),
            ),
            hud_alerts: HudAlertTracker::new(Some(logger), alert_log_path),
            lead: LeadVehicleTracker::default(),
            gearbox: GearboxTracker::default(),
            warmup: WarmupTracker::new(),
            perf: PerfSampler::default(),
            guess: GearGuess::default(),
            hvac: HvacState::default(),
            charging_raw: ChargingRawState::default(),
            ice_charge_state: IceChargeState::default(),
            demo_gen: DemoGenerator::default(),
            live: LiveSignals::default(),
            dsc: DscState::default(),
            ipc: IpcPeerCache::default(),
            demand: DemandSet::default(),
            core_started: false,
            diag_visible: false,
            last_real_signal_ms: 0,
            active_mp_sub_inst: None,
            pending_profile_id: None,
            last_profile_id: None,
            call_state: 0,
            call_state_changed_at: 0,
            call_ended_at: 0,
            uds_queue: VecDeque::new(),
            uds_inflight: None,
            hv_v_pinned_idx: None,
            dme_fuel_pinned_idx: None,
            dme_v12_pinned_idx: None,
            sme_answered: false,
            sme_silent_since_ms: 0,
            last_dsc_poll_ms: 0,
            last_fast_uds_ms: 0,
            last_slow_uds_ms: 0,
            fast_uds_tick: 0,
            slow_uds_tick: 0,
            reading_uds: false,
            probe_until_ms: 0,
            last_probe_step_ms: 0,
            last_probe_log_ms: 0,
            probe_lines: 0,
            probe_raw_events: 0,
            probe_last_raw: HashMap::new(),
            probe_path,
            nav_query_inflight_at: None,
            last_nav_poll_ms: 0,
            nav_grc_views_queried: BTreeSet::new(),
            nav_grc_views_seeded: BTreeSet::new(),
            pending_rpc: HashMap::new(),
        }
    }

    pub fn set_ipc_paths(&mut self, ipc_dir: PathBuf, wanted: PathBuf, shared: PathBuf) {
        self.ipc_dir = ipc_dir;
        self.edrive_wanted_path = wanted;
        self.edrive_shared_path = shared;
    }

    pub fn demand(&self) -> &DemandSet {
        &self.demand
    }

    pub fn uds_client(&self) -> Option<&ReadOnlyUdsClient> {
        self.uds.as_ref()
    }

    pub fn uds_client_mut(&mut self) -> Option<&mut ReadOnlyUdsClient> {
        self.uds.as_mut()
    }

    pub fn start_core_subscriptions(&mut self) {
        if self.core_started {
            return;
        }
        self.core_started = true;
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };

        // Tier-1 sleep guard + core vitals + driver profile + display language
        self.subs.set_group(
            "core_vehicle_condition",
            true,
            "de.bmw.infrastructure.VehicleCondition",
            "1",
            &["VehicleCondition", "vehicleConditionNoCrc"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_lifecycle",
            true,
            "de.bmw.infotainment.lifecycle.lifecycle.Lifecycle",
            "Front",
            &["powerStateDetailed"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_cds",
            true,
            "de.bmw.infotainment.vehicle.CDS",
            "1",
            &["statusEngineSpeed2", "statusEngineTemperature", "statusBattery2"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_cds2",
            true,
            "de.bmw.infotainment.vehicle.CDS2",
            "1",
            &[
                "statusLongitudinalAccelerationMassCenter",
                "statusLateralAccelerationMassCenter",
                "statusInjectionVolume",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_vehicle2",
            true,
            "de.bmw.infotainment.vehicle.Vehicle2",
            "1",
            &[
                "statusCarSpeed2",
                "highVoltageStorageInfoToExternal",
                "statusMaxCapacityHVBattery",
                "statusVehiclePartType",
                "statusVehicleMass",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_vehicle_info",
            true,
            "de.bmw.infrastructure.VehicleInformation",
            "1",
            &["statusGearboxDrive", "DataPowerTrain2", "VehicleType"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_mdrive",
            true,
            "de.bmw.infotainment.misc.MDrive",
            "1",
            &["dataDisplayGearbox"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_fes",
            true,
            "de.bmw.infotainment.drivingexcitement.FES",
            "1",
            &[
                "statusFESVehicleDynamicSwitchHMI",
                "statusSwitchDriveDynamicSport2",
                "statusActualValueTorque2",
                "displaySportPowertrain",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_eff2",
            true,
            "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
            "1",
            &[
                "statusBatteryTemperature",
                "statusPowerRelativHybrid",
                "statusChargeOfBatteryHybrid",
                "statusOperatingModeHybrid",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_vehicle",
            true,
            "de.bmw.infotainment.vehicle.Vehicle",
            "1",
            &[
                "statusNewCurrentUnitsStatusExt",
                "chargingStatus2",
                "displayChargingCurrentLimit2",
                "lastStateCallCharging",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_charging",
            true,
            "de.bmw.infotainment.vehicle.Charging",
            "1",
            &[
                "statusChargingCable",
                "displayChargingStatus",
                "lastStateCallCharging",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_env",
            true,
            "de.bmw.infrastructure.EnvironmentalInformation",
            "1",
            &["ExteriorTemperature", "UnitBN2020"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_kombi",
            true,
            "de.bmw.infotainment.KombiIF",
            "1",
            &[
                "statusActiveCCMessage",
                "configurationHUD",
                "configurationHUD2",
                "statusHUDSelection",
                "statusRangeTankStatus",
                "displayRangeElectricVehicle",
                "statusBordcomputerAverage",
                "statusBordcomputerTravelData",
                "statusBordcomputerElectricData",
                "statusConsumptionAverageElectricVehicle",
                "statusKombiSelection",
                "statusShowTimeDate",
                "timeDateUTC",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_hmi_ctx",
            true,
            "de.bmw.infotainment.hmi.hmicontext.HMIContext",
            "HMI_CID",
            &["currentTimeZone", "currentDisplayLanguage"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_hmi_ctx2",
            true,
            "de.bmw.infotainment.hmi.hmicontext2.HMIContext2",
            "1",
            &["currentDisplayLanguage"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_light",
            true,
            "de.bmw.body.Light",
            "1",
            &[
                "StatusFunctionsIndicators",
                "IndicatorSteeringColumn",
                "IndicatorSteeringColumnComplete",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_lsc",
            true,
            "de.bmw.infotainment.lsc.LSCDataSink",
            "1",
            &["statusHighVoltageStorage"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_bds",
            true,
            "de.bmw.infrastructure.analytics.BasicDataSet",
            "1",
            &["basicDataSet"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_autotime",
            true,
            "com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime",
            "Inst1",
            &["current"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_vsm",
            true,
            "de.bmw.chassis.VehicleStabilizationManagement",
            "1",
            &["StabilizationManagement"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_pedal",
            true,
            "de.bmw.powertrain.AcceleratorPedal",
            "1",
            &["AngleAcceleratorPedal"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "core_session_mgr",
            true,
            "de.bmw.infotainment.personalization.SessionManager",
            "*",
            &["currentUserAccountReference"],
            &["currentUserOnChange"],
            &cat,
            tr.as_ref(),
        );
    }

    /// Recompute demand from current settings + vehicle profile + diag/probe flags and
    /// immediately subscribe or unsubscribe/release every optional SOME/IP interface & UDS link.
    pub fn sync_demand(&mut self, settings: &Settings, diag_visible: bool, now_ms: u64) {
        self.diag_visible = diag_visible;
        if !self.core_started {
            self.start_core_subscriptions();
        }
        let resolved_veh = if settings.vehicle != "auto" {
            settings.vehicle.as_str()
        } else {
            self.profile.cached_vehicle_type().unwrap_or("auto")
        };
        let hud_available = settings.force_hud
            || self
                .live
                .hud_detected
                .or_else(|| self.profile.detected_has_hud())
                .unwrap_or(true);
        let probe_active = self.probe_until_ms > now_ms;
        let d = compute_demand(
            settings,
            diag_visible,
            probe_active,
            resolved_veh,
            hud_available,
        );
        self.demand = d.clone();

        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };

        // ResetLogic3 / ResetLogic / ConsumptionHistory3
        self.subs.set_group(
            "dyn_reset_logic3",
            d.consumption,
            "de.bmw.infotainment.resetlogic.ResetLogic3",
            "1",
            &["bcDataAll"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_reset_logic1",
            d.consumption,
            "de.bmw.infotainment.resetlogic.ResetLogic",
            "1",
            &["bcDataAll", "averageConsumption"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_ch3",
            d.consumption,
            "de.bmw.infotainment.ConsumptionHistory3",
            "1",
            &["resetOption"],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.consumption {
            self.live.ch3_reset_option = None;
        }

        // Powertrain (shared between gearSecure & performance)
        if !d.gear_secure {
            self.live.bmw_showing_gear = false;
            self.live.gbx_secure_program = None;
        }
        if !d.performance {
            self.live.gbx_engagement = None;
            self.live.gbx_shift_start_ms = 0;
            self.live.gbx_hw_shift = None;
            self.live.sport_emotor_rpm = None;
            self.live.sport_torque_nm = None;
            self.live.sport_power_kw = None;
        }
        self.subs.set_group(
            "dyn_powertrain",
            d.gear_secure || d.performance,
            "de.bmw.powertrain.Powertrain",
            "1",
            &["dataDisplayGearboxSecure", "WheelMomentDrive4"],
            &[],
            &cat,
            tr.as_ref(),
        );

        // Efficiencytainment (shared between ICE reason, sailing, and 12V recuperation)
        if !d.eff_reason {
            self.live.ice_start_reason = None;
        }
        if !d.eff_sailing {
            self.live.sailing = false;
        }
        if !d.eff_recup_12v {
            self.live.recup_12v_pct = None;
        }
        self.subs.set_group(
            "dyn_efficiencytainment",
            d.eff_reason || d.eff_sailing || d.eff_recup_12v,
            "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
            "1",
            &[
                "statusReasonPowerUpCombustionEngine",
                "statusPowerTrainSailing",
                "statusPowerRelativRecuperation",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );

        // GapVehicleAhead
        self.subs.set_group(
            "dyn_gap_ahead",
            d.gap_ahead,
            "de.bmw.dass.GapVehicleAhead",
            "1",
            &[
                "GapVehicleDrivingAhead",
                "DataFrontVehicle",
                "DataFrontVehicleExtended",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.gap_ahead {
            self.lead.reset();
        }

        // Climate2 + ClimateMaster
        self.subs.set_group(
            "dyn_climate2",
            d.climate,
            "de.bmw.infotainment.climate.Climate2",
            "1",
            &[
                "statusTemperatureInside",
                "statusACFront",
                "statusACFrontFunctions",
                "statusAirConditionDRStatus",
                "statusActualValuePowerACCompressor",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_climate_master",
            d.climate,
            "de.bmw.infotainment.climate.climatemaster.ClimateMaster",
            "1",
            &[
                "statusClimateSystemOn",
                "statusAirCondAC",
                "statusAirCondMaxAC",
                "statusTemperature",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.climate {
            self.live.cabin_temp_c = None;
            self.hvac = HvacState::default();
        }

        // ConnectivityAggregator (call state)
        self.subs.set_group(
            "dyn_call_state",
            d.call_state,
            "de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator",
            "1",
            &["aggregatedCallState"],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.call_state {
            self.call_state = 0;
            self.call_state_changed_at = 0;
            self.call_ended_at = 0;
        }

        // TPMS
        self.subs.set_group(
            "dyn_tpms",
            d.tpms,
            "de.bmw.infotainment.vehicle.TPMS",
            "1",
            &[
                "statusTyrePressure",
                "statusTyreTemperature",
                "statusTargetTyrePressure",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );

        // ADAS / HUD Left Yield + ACC Cluster + DisplayForesight
        let want_adas = d.acc_cluster || d.hud_yield;
        if !want_adas {
            self.hud_yield.clear_adas();
        }
        self.subs.set_group(
            "dyn_tsdc",
            want_adas || d.hud_alerts,
            "de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl",
            "1",
            &["displayForesight", "displayDriverAssistanceLongitudinal"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_lateral_adas",
            want_adas,
            "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
            "1",
            &[
                "displaySteeringWheel",
                "displayLaneMarkings",
                "displayHooSymbol",
                "displayArrows",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_xad",
            want_adas,
            "de.bmw.dass.driverassistanceapplications.StatusDisplayXADAndSpeed",
            "1",
            &["statusDisplayXAD"],
            &[],
            &cat,
            tr.as_ref(),
        );

        // Navigation + ETA
        self.subs.set_group(
            "dyn_nav_guidance",
            d.nav,
            "de.bmw.infotainment.navigation.guiding.Guidance",
            "Main_Instance",
            &[
                "guidanceState",
                "guidingProvider",
                "conclusiveDart",
                "currentLaneGuiding",
                "nextIntersection",
                "currentTrafficSituation",
                "nextDestinationInfo",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_status",
            d.nav_eta,
            "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
            "1",
            &["guidingState", "nextDestinationInfo"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_gel",
            d.nav,
            "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
            "Main_Instance",
            &[],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_grc",
            d.nav,
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "Main_Instance",
            &["registeredViews"],
            &["viewContentChanged"],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_proj",
            d.nav,
            "de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding",
            "Main_Instance",
            &["currentLaneGuiding"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_carplay",
            d.nav,
            "de.bmw.infotainment.a4a.carplay.CarPlayManager",
            "CarPlayManagerInst1",
            &["projectedGuidanceActive"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_aa",
            d.nav,
            "de.bmw.infotainment.sdi.aap.androidautoprojectedmanager.AndroidAutoProjectedManager",
            "AndroidAutoProjectedManagerInst1",
            &["projectedGuidanceActive"],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.nav {
            self.nav_grc_views_queried.clear();
            self.nav_grc_views_seeded.clear();
            self.nav_query_inflight_at = None;
        }

        // HUD Road Alerts & Safety Yield
        self.subs.set_group(
            "dyn_alerts_dds2",
            d.hud_alerts,
            "de.bmw.infotainment.displaydata.DisplayDataServer2",
            "1",
            &["functionalLibraryData"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_dds",
            d.hud_alerts,
            "de.bmw.infotainment.displaydataserver.DisplayDataServer",
            "1",
            &["functionalLibraryData"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_ti2",
            d.hud_alerts,
            "de.bmw.infotainment.navigation.traffic2.TrafficInformation2",
            "Main_Instance",
            &[],
            &["warningPopup"],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_ti1",
            d.hud_alerts,
            "de.bmw.infotainment.navigation.traffic.TrafficInformation",
            "Main_Instance",
            &[],
            &["tiDisplayPopup"],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_its",
            d.hud_alerts,
            "de.bmw.infotainment.navigation.trafficits.ITSTraffic",
            "Main_Instance",
            &[],
            &["popupMessage"],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_tw",
            d.hud_alerts,
            "de.bmw.infotainment.navigation.trafficwidget.TrafficWidget",
            "Main_Instance",
            &["trafficLineForActiveGuidedRoute", "trafficWidgetPanel"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_cf",
            d.hud_alerts,
            "de.bmw.infotainment.navigation.foresight.connected.ConnectedForesight",
            "1",
            &[],
            &["backendDataRoadCondition"],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_alerts_df",
            d.hud_alerts,
            "de.bmw.dass.DisplayForesight",
            "1",
            &["displayForesight"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.hud_alerts
            .set_watcher_count(if d.hud_alerts { 9 } else { 0 });

        // Media
        self.subs.set_group(
            "dyn_media_hmi",
            d.media,
            "de.bmw.infotainment.hmi.hmimediastate.HmiMediaState",
            "HMI_CID",
            &[
                "menu",
                "mainMenuMetadata",
                "playerMetadata",
                "trackProgress",
                "coverArt",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_media_source",
            d.media,
            "de.bmw.infotainment.entertainment.mediasource.MediaSource",
            "1",
            &["sources", "activeSourceId"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_media_tuner_fm",
            d.media,
            "de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab",
            "*",
            &["currentStationFmDabAm", "currentStationFmDab"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_media_tuner_sdars",
            d.media,
            "de.bmw.infotainment.tuner.sdars.tunersdars.TunerSdars",
            "*",
            &["currentStationSdars"],
            &[],
            &cat,
            tr.as_ref(),
        );
        if !d.media {
            if self.active_mp_sub_inst.take().is_some() {
                self.subs.release_group("dyn_media_mp", tr.as_ref());
            }
        } else {
            self.sync_media_player_instance();
        }

        // Section 5 car-return probe-only groups (0 overhead outside active 30s probe!)
        self.subs.set_group(
            "probe_pos_can",
            d.probe_section5,
            "de.bmw.infotainment.navigation.PositioningCAN",
            "1",
            &["statusGpsPositionExtension"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "probe_positioning",
            d.probe_section5,
            "de.bmw.infotainment.navigation.positioning.Positioning",
            "Main_Instance",
            &["rawPositionData"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "probe_lane_slope",
            d.probe_section5,
            "de.bmw.chassis.VehicleModel",
            "1",
            &["LaneSlope"],
            &[],
            &cat,
            tr.as_ref(),
        );

        // Strict Read-Only UDS (`InternalTasu`)
        if let Some(ref mut uds) = self.uds {
            if d.uds_any {
                let _ = uds.attach(tr.as_ref());
            } else {
                let _ = uds.detach(tr.as_ref());
                self.uds_queue.clear();
                self.uds_inflight = None;
            }
        }
    }

    fn sync_media_player_instance(&mut self) {
        if !self.demand.media {
            return;
        }
        let desired = self.media.desired_mp_instance().map(ToOwned::to_owned);
        if desired == self.active_mp_sub_inst {
            return;
        }
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };
        if self.active_mp_sub_inst.is_some() {
            self.subs.release_group("dyn_media_mp", tr.as_ref());
        }
        if let Some(ref inst) = desired {
            self.subs.set_group(
                "dyn_media_mp",
                true,
                "de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer",
                inst,
                &[
                    "currentItemMetadata",
                    "currentItemTime",
                    "playerState",
                ],
                &[],
                &cat,
                tr.as_ref(),
            );
        }
        self.active_mp_sub_inst = desired;
    }

    /// Drain all queued `SomeipEvent`s from the transport and dispatch them into domain trackers.
    pub fn drain_events(&mut self, now_ms: u64) {
        let Some(tr) = self.transport.clone() else {
            return;
        };
        let mut events = Vec::new();
        while let Some(ev) = tr.try_recv_event() {
            events.push(ev);
        }
        for ev in events {
            match ev {
                SomeipEvent::Availability {
                    service_id,
                    instance_id,
                    available,
                } => {
                    if let Some(ref mut uds) = self.uds {
                        if service_id == uds.service_id() && instance_id == uds.instance_id() {
                            uds.set_available(available);
                        }
                    }
                    self.subs
                        .on_availability(service_id, instance_id, available, tr.as_ref());
                }
                SomeipEvent::SubscriptionStatus { .. } => {}
                SomeipEvent::Message(msg) => {
                    self.handle_message(&msg, now_ms);
                }
            }
        }
        if self.sleep_guard.take_woke_edge() {
            if let Some(ref mut uds) = self.uds {
                uds.wake(None);
            }
            self.sme_silent_since_ms = 0;
            self.dsc.silent_since_ms = 0;
        }
        self.sync_media_player_instance();
    }

    fn mark_real(&mut self, now_ms: u64) {
        self.last_real_signal_ms = now_ms.max(1);
    }

    fn handle_message(&mut self, msg: &RawSomeipMessage, now_ms: u64) {
        let Some(cat) = self.catalog.clone() else {
            return;
        };

        // 1. InternalTasu UDS response event or method verdict
        if let Some(uds) = self.uds.as_mut() {
            if msg.service_id == uds.service_id() && msg.instance_id == uds.instance_id() {
                if msg.method_or_event_id == uds.response_event_id() {
                    if let Ok(frame) = uds.on_response_event(&cat, &msg.payload, now_ms) {
                        self.handle_tasu_response(frame, now_ms);
                    }
                    return;
                }
                if msg.method_or_event_id == uds.send_method_id()
                    && msg.message_type == MT_RESPONSE
                {
                    let _ = uds.decode_send_verdict(&cat, &msg.payload);
                    return;
                }
            }
        }

        // 2. Method responses for GuidanceEventList / GuidanceRenderedContent
        if msg.message_type == MT_RESPONSE {
            if let Some(tag) = self.pending_rpc.remove(&msg.session_id) {
                self.handle_nav_rpc_reply(&tag, &cat, msg, now_ms);
                return;
            }
        }

        // 3. Reverse-dispatch field notifier, field getter response, or event
        let Some(target) = cat
            .dispatch_target(msg.service_id, msg.method_or_event_id)
            .cloned()
        else {
            return;
        };
        match target {
            DispatchTarget::FieldNotifier { iface, field }
            | DispatchTarget::FieldGetterReply { iface, field } => {
                let probe_hit =
                    self.probe_until_ms > now_ms && is_section5_probe_field(&iface, &field);
                if let Ok(fdef) = cat.field(&iface, &field) {
                    match decode_field(&cat, fdef, &msg.payload) {
                        Ok(val) => {
                            if probe_hit {
                                self.record_probe_raw_field(
                                    &iface,
                                    msg.instance_id,
                                    &field,
                                    msg.method_or_event_id,
                                    &msg.payload,
                                    Ok(&val),
                                    now_ms,
                                );
                            }
                            self.dispatch_field(&iface, msg.instance_id, &field, &val, now_ms);
                        }
                        Err(err) => {
                            if probe_hit {
                                self.record_probe_raw_field(
                                    &iface,
                                    msg.instance_id,
                                    &field,
                                    msg.method_or_event_id,
                                    &msg.payload,
                                    Err(&err.to_string()),
                                    now_ms,
                                );
                            }
                        }
                    }
                }
            }
            DispatchTarget::Event { iface, event } => {
                if let Ok(edef) = cat.event(&iface, &event) {
                    if let Ok(outputs) = decode_event_outputs(&cat, edef, &msg.payload) {
                        self.dispatch_event(&iface, &event, &outputs, now_ms);
                    }
                }
            }
            DispatchTarget::MethodReply { .. } => {}
        }
    }

    fn handle_nav_rpc_reply(
        &mut self,
        tag: &str,
        cat: &SomeipCatalog,
        msg: &RawSomeipMessage,
        now_ms: u64,
    ) {
        if tag == "gel_query" {
            let asked_at = self.nav_query_inflight_at.take().unwrap_or(now_ms);
            if let Ok(mdef) = cat.method(
                "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
                "queryContent",
            ) {
                if let Ok(out) = decode_method_outputs(cat, mdef, &msg.payload) {
                    let reply_val = SomeipValue::Struct(out);
                    self.nav.feed_events_reply(&reply_val, now_ms, asked_at);
                }
            }
        } else if let Some(view_id) = tag.strip_prefix("grc_cfg:") {
            if let Ok(mdef) = cat.method(
                "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
                "getViewConfig",
            ) {
                if let Ok(out) = decode_method_outputs(cat, mdef, &msg.payload) {
                    let is_hud = self
                        .nav
                        .feed_rendered_config(view_id, &SomeipValue::Struct(out));
                    if is_hud
                        && !self.nav.has_view_state(view_id)
                        && self.nav_grc_views_seeded.insert(view_id.to_string())
                    {
                        self.query_grc_view_content(view_id);
                    }
                }
            }
        } else if let Some(view_id) = tag.strip_prefix("grc_cnt:") {
            if let Ok(mdef) = cat.method(
                "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
                "getViewContent",
            ) {
                if let Ok(out) = decode_method_outputs(cat, mdef, &msg.payload) {
                    self.nav
                        .feed_rendered_content_seed(view_id, &SomeipValue::Struct(out), now_ms);
                }
            }
        }
    }

    fn dispatch_event(
        &mut self,
        interface: &str,
        event: &str,
        outputs: &BTreeMap<String, SomeipValue>,
        now_ms: u64,
    ) {
        match (interface, event) {
            ("de.bmw.infotainment.personalization.SessionManager", "currentUserOnChange") => {
                if let Some(v) = outputs.get("currentUserAccountReference") {
                    self.note_driver_profile_value(v);
                }
            }
            (
                "de.bmw.infotainment.navigation.traffic2.TrafficInformation2",
                "warningPopup",
            ) => {
                self.hud_alerts
                    .feed_traffic_popup("traffic_popup2", outputs, now_ms);
            }
            (
                "de.bmw.infotainment.navigation.traffic.TrafficInformation",
                "tiDisplayPopup",
            ) => {
                self.hud_alerts
                    .feed_traffic_popup("traffic_popup", outputs, now_ms);
            }
            ("de.bmw.infotainment.navigation.trafficits.ITSTraffic", "popupMessage") => {
                self.hud_alerts.feed_its_popup(outputs, now_ms);
            }
            (
                "de.bmw.infotainment.navigation.foresight.connected.ConnectedForesight",
                "backendDataRoadCondition",
            ) => {
                self.hud_alerts
                    .feed_connected_road_condition(outputs, now_ms);
            }
            (
                "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
                "viewContentChanged",
            ) => {
                if let Some(vid) = outputs.get("viewId").and_then(SomeipValue::as_str) {
                    self.nav
                        .feed_rendered_content(vid, &SomeipValue::Struct(outputs.clone()), now_ms);
                    if self.nav_grc_views_queried.insert(vid.to_string()) {
                        self.query_grc_view_config(vid);
                    }
                }
            }
            _ => {}
        }
    }

    fn note_driver_profile_value(&mut self, v: &SomeipValue) {
        let raw = v.as_str().or_else(|| v.enum_name()).unwrap_or("");
        if let Some(pid) = sanitize_profile_id(raw) {
            if self.last_profile_id.as_deref() != Some(pid.as_str()) {
                self.last_profile_id = Some(pid.clone());
                self.pending_profile_id = Some(pid);
            }
        }
    }

    fn dispatch_field(
        &mut self,
        interface: &str,
        instance_id: u16,
        field: &str,
        v: &SomeipValue,
        now_ms: u64,
    ) {
        match (interface, field) {
            // Sleep guard
            ("de.bmw.infrastructure.VehicleCondition", "VehicleCondition")
            | ("de.bmw.infrastructure.VehicleCondition", "vehicleConditionNoCrc") => {
                self.sleep_guard.feed_vehicle_condition(field, v, now_ms);
            }
            ("de.bmw.infotainment.lifecycle.lifecycle.Lifecycle", "powerStateDetailed") => {
                self.sleep_guard.feed_power_state(v, now_ms);
            }

            // SessionManager
            (
                "de.bmw.infotainment.personalization.SessionManager",
                "currentUserAccountReference",
            ) => {
                self.note_driver_profile_value(v);
            }

            // CDS
            ("de.bmw.infotainment.vehicle.CDS", "statusEngineSpeed2") => {
                if let Some(val) = sc_rpm(v.field("actualValueRPMEngineCrankshaft")) {
                    self.live.rpm = Some(val);
                    self.mark_real(now_ms);
                    let spd = self.live.speed_kmh.unwrap_or(0.0);
                    if let Some(g) = self.guess.feed(val, spd) {
                        self.live.guessed_gear = Some(g);
                    } else if spd < 3.0 {
                        self.live.guessed_gear = None;
                    }
                }
            }
            ("de.bmw.infotainment.vehicle.CDS", "statusEngineTemperature") => {
                if let Some(cool) = sc_temp(v.field("temperatureEngineDrive")) {
                    self.live.coolant_temp_c = Some(cool);
                    self.mark_real(now_ms);
                }
                if let Some(oil) = sc_temp(v.field("temperatureEngineOilDrive")) {
                    self.live.oil_temp_c = Some(oil);
                    self.mark_real(now_ms);
                }
            }
            ("de.bmw.infotainment.vehicle.CDS", "statusBattery2") => {
                if let Some(s12) = decode_status_battery2(v) {
                    self.live.soc_12v = Some(s12);
                    self.mark_real(now_ms);
                }
            }

            // CDS2
            ("de.bmw.infotainment.vehicle.CDS2", "statusLongitudinalAccelerationMassCenter") => {
                if let Some(a) = sc_accel(v.field("longitudinalAccelerationCentreOfGravity")) {
                    self.live.g_long = Some(a / 9.80665);
                }
            }
            ("de.bmw.infotainment.vehicle.CDS2", "statusLateralAccelerationMassCenter") => {
                if let Some(a) = sc_accel(v.field("lateralAccelerationCentreOfGravity")) {
                    self.live.g_lat = Some(a / 9.80665);
                }
            }
            ("de.bmw.infotainment.vehicle.CDS2", "statusInjectionVolume") => {
                if let Some(inj) = v
                    .field("injectionVolumeFuelEngine")
                    .and_then(SomeipValue::as_u64)
                {
                    if inj < 65535 {
                        self.live.inj_volume_raw = Some(inj as u32);
                        self.live.inj_volume_t = now_ms;
                        self.mark_real(now_ms);
                    }
                }
                if self.live.oil_temp_c.is_none() {
                    if let Some(oil2) = sc_temp(v.field("oilTemperature")) {
                        self.live.oil_temp_c = Some(oil2);
                    }
                }
            }

            // Vehicle2
            ("de.bmw.infotainment.vehicle.Vehicle2", "statusCarSpeed2") => {
                if let Some(val) = sc_speed(v.field("speedVehicleCentreOfGravity")) {
                    self.live.speed_kmh = Some(val);
                    self.mark_real(now_ms);
                    let rpm = self.live.rpm.unwrap_or(0.0);
                    if let Some(g) = self.guess.feed(rpm, val) {
                        self.live.guessed_gear = Some(g);
                    } else if val < 3.0 {
                        self.live.guessed_gear = None;
                    }
                }
            }
            ("de.bmw.infotainment.vehicle.Vehicle2", "highVoltageStorageInfoToExternal") => {
                if let Some(er) = v
                    .field("electricRange")
                    .or_else(|| v.field("rangeElectric"))
                    .and_then(SomeipValue::as_f64)
                {
                    if er.is_finite() && (0.0..1000.0).contains(&er) {
                        self.live.erange_km = Some(er);
                        self.live.has_ev = true;
                    }
                }
                if let (Some(pres), Some(max_e)) = (
                    v.field("energyDischargeHighVoltageStoragePresentDynamic")
                        .and_then(SomeipValue::as_f64),
                    v.field("energyDischargeHighVoltageStorageMaximalDynamic")
                        .and_then(SomeipValue::as_f64),
                ) {
                    if max_e > 50.0 && max_e < 65530.0 && pres >= 0.0 && pres <= max_e {
                        self.live.someip_soc_pct = Some((pres / max_e) * 100.0);
                        self.live.has_ev = true;
                    }
                }
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.vehicle.Vehicle2", "statusMaxCapacityHVBattery") => {
                if let Some(raw_cap) = v
                    .field("displayEnergyContentHighVoltageStorageMaximum")
                    .unwrap_or(v)
                    .as_u64()
                {
                    if raw_cap > 0 && raw_cap < 4095 {
                        self.live.has_ev = true;
                        self.mark_real(now_ms);
                    }
                }
            }
            ("de.bmw.infotainment.vehicle.Vehicle2", "statusVehiclePartType") => {
                if let Some(spec) = decode_vehicle_part_type(v) {
                    if spec.chassis.is_some() {
                        self.live.vehicle_spec.chassis = spec.chassis;
                    }
                    if spec.engine_type.is_some() {
                        self.live.vehicle_spec.engine_type = spec.engine_type;
                    }
                    if spec.gearbox_type.is_some() {
                        self.live.vehicle_spec.gearbox_type = spec.gearbox_type;
                    }
                    if spec.gear_count.is_some() {
                        self.live.vehicle_spec.gear_count = spec.gear_count;
                    }
                    if spec.cylinders.is_some() {
                        self.live.vehicle_spec.cylinders = spec.cylinders;
                    }
                    self.mark_real(now_ms);
                }
            }
            ("de.bmw.infotainment.vehicle.Vehicle2", "statusVehicleMass") => {
                if let Some(m) = v.field("massVehicle").and_then(SomeipValue::as_f64) {
                    if (1000.0..=3500.0).contains(&m) {
                        self.live.mass_kg = Some(m);
                    }
                }
            }

            // VehicleInformation
            ("de.bmw.infrastructure.VehicleInformation", "statusGearboxDrive") => {
                if let Some(st) = v.field("statusActualStageDrive").and_then(stage_of) {
                    self.live.stage = Some(st.to_string());
                }
                if let Some(gr) = v.field("statusActualGearDrive").and_then(gear_of) {
                    self.note_live_gear(gr, now_ms);
                }
                if let Some(pg) = program_of_struct(v) {
                    self.live.program = Some(pg.to_string());
                }
                self.mark_real(now_ms);
            }
            ("de.bmw.infrastructure.VehicleInformation", "DataPowerTrain2") => {
                if let Some((st, gr)) = v.field("statusGearSelectionDrive").and_then(selection_of) {
                    if let Some(s) = st {
                        self.live.stage = Some(s.to_string());
                    }
                    self.note_live_gear(gr, now_ms);
                    self.mark_real(now_ms);
                }
            }
            ("de.bmw.infrastructure.VehicleInformation", "VehicleType") => {
                if let Some(ch) = v.field("typeVehicle").and_then(decode_chassis_code) {
                    if self.live.vehicle_spec.chassis.is_none() {
                        self.live.vehicle_spec.chassis = Some(ch);
                    }
                    self.mark_real(now_ms);
                }
            }

            // MDrive
            ("de.bmw.infotainment.misc.MDrive", "dataDisplayGearbox") => {
                if let Some((prog, dl_act, raw)) = decode_mdrive_gearbox(v) {
                    self.live.mdrive_program = Some(prog.to_string());
                    self.live.mdrive_raw = Some(raw);
                    if dl_act {
                        self.live.mdrive_active = true;
                    }
                    self.mark_real(now_ms);
                }
            }

            // FES
            (
                "de.bmw.infotainment.drivingexcitement.FES",
                "statusFESVehicleDynamicSwitchHMI",
            ) => {
                let raw_act = v.field("actualValueModeDrivingExperience");
                let raw_disp = v.field("displayModeDrivingExperience");
                let mode = raw_act
                    .and_then(drive_mode_of)
                    .or_else(|| raw_disp.and_then(drive_mode_of));
                let raw_used = raw_act.or(raw_disp);
                if let Some(ru) = raw_used {
                    if let Some(s) = ru
                        .enum_name()
                        .map(ToOwned::to_owned)
                        .or_else(|| ru.enum_value().map(|n| n.to_string()))
                    {
                        self.live.drive_mode_raw = Some(s);
                    }
                }
                if let Some(m) = mode {
                    self.live.drive_mode = Some(m.to_string());
                    self.mark_real(now_ms);
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.FES",
                "statusSwitchDriveDynamicSport2",
            ) => {
                if let Some(b) = sc_boost(v.field("displayBoostPressure")) {
                    self.live.boost_bar = Some(b);
                    self.mark_real(now_ms);
                }
            }
            ("de.bmw.infotainment.drivingexcitement.FES", "statusActualValueTorque2") => {
                if let Some(raw) = v
                    .field("actualValueTorqueCrankshaft")
                    .and_then(SomeipValue::as_f64)
                {
                    if raw < 4095.0 {
                        self.live.torque_nm = Some(raw * 0.5 - 1023.5);
                    }
                }
            }
            ("de.bmw.infotainment.drivingexcitement.FES", "displaySportPowertrain") => {
                if self.demand.performance {
                    if let Some((erpm, tq, pw)) = decode_sport_powertrain(v) {
                        if erpm.is_some() {
                            self.live.sport_emotor_rpm = erpm;
                        }
                        if tq.is_some() {
                            self.live.sport_torque_nm = tq;
                        }
                        if pw.is_some() {
                            self.live.sport_power_kw = pw;
                        }
                        self.live.sport_pt_t = now_ms;
                        self.mark_real(now_ms);
                    }
                }
            }

            // Efficiencytainment2
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "statusBatteryTemperature",
            ) => {
                let raw_bt = v
                    .field("actualValueTemperatureHighVoltageStorage")
                    .or_else(|| {
                        v.field("list")
                            .and_then(SomeipValue::as_array)
                            .and_then(|a| a.first())
                            .and_then(|x| x.field("actualValueTemperatureHighVoltageStorage"))
                    });
                if let Some(bt) = sc_battery_temp(raw_bt) {
                    if (-40.0..85.0).contains(&bt) {
                        self.live.batt_temp_c = Some(bt);
                        self.mark_real(now_ms);
                    }
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "statusPowerRelativHybrid",
            ) => {
                let rec = if v.field("displayActualValuePowerRelativeDrivingElectric").is_some() {
                    Some(v)
                } else {
                    v.field("list")
                        .or_else(|| v.field("elements"))
                        .and_then(SomeipValue::as_array)
                        .and_then(|a| a.first())
                };
                if let Some(r) = rec {
                    if let (Some(d), Some(rc)) = (
                        r.field("displayActualValuePowerRelativeDrivingElectric")
                            .and_then(SomeipValue::as_f64),
                        r.field("displayActualValuePowerRelativeRecuperation")
                            .and_then(SomeipValue::as_f64),
                    ) {
                        if d <= 254.0 && rc <= 254.0 {
                            self.live.drive_needle_pct = Some(d);
                            self.live.recup_needle_pct = Some(rc);
                            self.live.needle_t = now_ms;
                            self.fast_kw.needle(d, rc, now_ms);
                            self.mark_real(now_ms);
                        }
                    }
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "statusChargeOfBatteryHybrid",
            ) => {
                if let Some(raw_ch) = v
                    .field("displayChargingConditionHighVoltageStorage")
                    .unwrap_or(v)
                    .as_f64()
                {
                    if raw_ch.is_finite() && raw_ch < 254.0 {
                        self.live.has_ev = true;
                        if (0.0..=100.0).contains(&raw_ch) && self.live.someip_soc_pct.is_none() {
                            self.live.someip_soc_pct = Some(raw_ch);
                        }
                        self.mark_real(now_ms);
                    }
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "statusOperatingModeHybrid",
            ) => {
                let raw = v.field("displayOperatingModeDriveHybrid").unwrap_or(v);
                if let Some(s) = raw
                    .enum_name()
                    .map(ToOwned::to_owned)
                    .or_else(|| raw.enum_value().filter(|&n| (0..4095).contains(&n)).map(|n| n.to_string()))
                {
                    self.live.op_mode_hybrid = Some(s);
                    self.mark_real(now_ms);
                }
            }

            // Efficiencytainment
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
                "statusReasonPowerUpCombustionEngine",
            ) => {
                if self.demand.eff_reason {
                    if let Some(reason) = decode_ice_start_reason(v) {
                        self.live.ice_start_reason = Some(reason);
                        self.mark_real(now_ms);
                    }
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
                "statusPowerTrainSailing",
            ) => {
                if self.demand.eff_sailing {
                    if let Some(sail) = decode_sailing_state(v) {
                        self.live.sailing = sail;
                        self.mark_real(now_ms);
                    }
                }
            }
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
                "statusPowerRelativRecuperation",
            ) => {
                if self.demand.eff_recup_12v {
                    if let Some(raw) = v
                        .field("displayECOActualValuePowerRelativeRecuperation")
                        .unwrap_or(v)
                        .as_f64()
                    {
                        if raw.is_finite() && (0.0..=100.0).contains(&raw) {
                            self.live.recup_12v_pct = Some(raw as f32);
                            self.mark_real(now_ms);
                        }
                    }
                }
            }

            // Powertrain
            ("de.bmw.powertrain.Powertrain", "dataDisplayGearboxSecure") => {
                if self.demand.gear_secure {
                    if let Some(dec) = decode_gearbox_secure(v) {
                        self.live.bmw_showing_gear = dec.bmw_showing_gear;
                        self.live.gbx_secure_program = dec.program.map(ToOwned::to_owned);
                        if let Some(st) = dec.stage {
                            self.live.stage = Some(st.to_string());
                        }
                        self.mark_real(now_ms);
                    }
                }
            }
            ("de.bmw.powertrain.Powertrain", "WheelMomentDrive4") => {
                if self.demand.performance {
                    let (state, _rear_rpm) = decode_positive_engagement(v);
                    if let Some(st) = state {
                        let prev = self.live.gbx_engagement;
                        if st == "shifting" && prev != Some("shifting") {
                            self.live.gbx_shift_start_ms = now_ms;
                            self.live.gbx_shift_from_gear =
                                self.live.gear.filter(|&g| (1..=8).contains(&g));
                        } else if st == "locked"
                            && prev == Some("shifting")
                            && self.live.gbx_shift_start_ms > 0
                        {
                            let dur = now_ms.saturating_sub(self.live.gbx_shift_start_ms) as u32;
                            if (60..=1200).contains(&dur) {
                                self.live.gbx_hw_shift = Some(HwShiftEvent {
                                    from: self.live.gbx_shift_from_gear,
                                    to: self.live.gear.filter(|&g| (1..=8).contains(&g)),
                                    duration_ms: dur,
                                    at_ms: now_ms,
                                });
                            }
                            self.live.gbx_shift_start_ms = 0;
                        }
                        self.live.gbx_engagement = Some(st);
                        self.live.gbx_eng_t = now_ms;
                        self.mark_real(now_ms);
                    }
                }
            }

            // LSCDataSink, BasicDataSet, VSM, AcceleratorPedal
            ("de.bmw.infotainment.lsc.LSCDataSink", "statusHighVoltageStorage") => {
                let raw_v = v
                    .field("actualValueVoltageHighVoltageStorage")
                    .or_else(|| {
                        v.field("list")
                            .and_then(SomeipValue::as_array)
                            .and_then(|a| a.first())
                            .and_then(|x| x.field("actualValueVoltageHighVoltageStorage"))
                    })
                    .and_then(SomeipValue::as_f64);
                if let Some(x) = raw_v {
                    let volts = if x > 1500.0 { x / 10.0 } else { x };
                    if (150.0..500.0).contains(&volts) {
                        self.live.lsc_volts = Some(volts);
                        self.live.lsc_volts_t = now_ms;
                        self.mark_real(now_ms);
                    }
                }
            }
            ("de.bmw.infrastructure.analytics.BasicDataSet", "basicDataSet") => {
                if let Some(raw_gbx) = v
                    .field("valueTemperatureTransmissionOil")
                    .and_then(SomeipValue::as_u64)
                {
                    if raw_gbx != 255 {
                        let bds_c = (raw_gbx as f64) - 48.0;
                        if (-40.0..=180.0).contains(&bds_c) {
                            match self.live.bds_gbx_first {
                                None => self.live.bds_gbx_first = Some(raw_gbx),
                                Some(first) if first != raw_gbx => self.live.bds_gbx_moved = true,
                                _ => {}
                            }
                            self.live.gearbox_oil_bds_c = Some(bds_c);
                            let egs_fresh = self.live.gearbox_oil_egs_t > 0
                                && now_ms.saturating_sub(self.live.gearbox_oil_egs_t) < 20_000;
                            if !egs_fresh
                                && (self.live.bds_gbx_moved
                                    || self.live.egs_fails >= 3
                                    || self.live.gearbox_oil_egs_c.is_none())
                            {
                                self.live.gearbox_oil_c = Some(bds_c);
                            }
                        }
                    }
                }
                let ex = decode_basic_data_set_extras(v);
                if ex.xdrive_front_pct.is_some() {
                    self.live.xdrive_front_pct = ex.xdrive_front_pct;
                }
                if ex.emotor_rpm.is_some() {
                    self.live.bds_emotor_rpm = ex.emotor_rpm;
                    self.live.bds_emotor_t = now_ms;
                }
                if ex.emotor_torque_nm.is_some() {
                    self.live.bds_emotor_torque_nm = ex.emotor_torque_nm;
                    self.live.bds_emotor_t = now_ms;
                }
                if ex.road_grip_mu.is_some() {
                    self.live.road_grip_mu = ex.road_grip_mu;
                }
                if ex.ibs_v12.is_some() && self.live.v12.is_none() {
                    self.live.ibs_v12 = ex.ibs_v12;
                }
                self.mark_real(now_ms);
            }
            ("de.bmw.chassis.VehicleStabilizationManagement", "StabilizationManagement") => {
                if let Some(raw_br) = v.field("statusBrakingDriver") {
                    let num = raw_br.enum_value().or_else(|| raw_br.as_i64());
                    self.live.raw_braking = num;
                    if self.live.pedal_pct.unwrap_or(0.0) > 8.0
                        && self.live.g_long.unwrap_or(0.0) >= 0.01
                        && num != Some(3)
                    {
                        self.live.brake_rest_val = num;
                    }
                    if let Some(br) = flag_active(Some(raw_br), self.live.brake_rest_val) {
                        self.live.driver_braking = Some(br);
                    }
                }
                if let Some(ab) = flag_active(v.field("qualifierFunctionABS"), None) {
                    self.live.abs_active = ab;
                }
            }
            ("de.bmw.powertrain.AcceleratorPedal", "AngleAcceleratorPedal") => {
                if let Some(p) = sc_pedal(v.field("actualValueAngleAcceleratorPedal")) {
                    if (-2.0..=102.0).contains(&p) {
                        let clamped = p.clamp(0.0, 100.0);
                        self.live.pedal_pct = Some(clamped);
                        if clamped > 8.0
                            && self.live.g_long.unwrap_or(0.0) >= 0.01
                            && self.live.raw_braking.is_some()
                            && self.live.raw_braking != Some(3)
                        {
                            self.live.brake_rest_val = self.live.raw_braking;
                            self.live.driver_braking = Some(false);
                        }
                    }
                }
            }

            // Vehicle + Charging + EnvironmentalInformation
            ("de.bmw.infotainment.vehicle.Vehicle", "statusNewCurrentUnitsStatusExt") => {
                self.live.units_ext = Some(v.clone());
                self.recompute_tpms();
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.vehicle.Vehicle", "displayChargingCurrentLimit2") => {
                self.feed_charging_limit(v, now_ms);
            }
            ("de.bmw.infotainment.vehicle.Vehicle", "chargingStatus2") => {
                self.feed_charging_status2(v, now_ms);
            }
            ("de.bmw.infotainment.vehicle.Vehicle", "lastStateCallCharging")
            | ("de.bmw.infotainment.vehicle.Charging", "lastStateCallCharging") => {
                self.feed_last_state_charging(v, now_ms);
            }
            ("de.bmw.infotainment.vehicle.Charging", "statusChargingCable") => {
                let c = &mut self.charging_raw;
                if let Some(w) = v.field("statusChargingWirePlugged") {
                    if w.enum_value() == Some(1) || w.enum_name() == Some("KABEL_GESTECKT") {
                        c.wire_plugged = Some(true);
                    } else if w.enum_value() == Some(0)
                        || w.enum_name() == Some("KEIN_KABEL_GESTECKT")
                    {
                        c.wire_plugged = Some(false);
                    }
                }
                if let Some(dc) = v.field("statusDirectCurrentChargingWirePlugged") {
                    if dc.enum_value() == Some(1)
                        || dc.enum_name() == Some("DC_MINUS_LADESTECKER_GESTECKT")
                    {
                        c.dc_plugged = Some(true);
                    } else if dc.enum_value() == Some(0)
                        || dc.enum_name() == Some("DC_MINUS_LADESTECKER_NICHT_GESTECKT")
                    {
                        c.dc_plugged = Some(false);
                    }
                }
                if let Some(cm) = v.field("chargingTypeImmediate") {
                    c.charge_method = cm.enum_value().or_else(|| {
                        cm.enum_name().map(|s| {
                            if s.contains("KEIN")
                                || s.contains("FEHLER")
                                || s.contains("UNBEFUELLT")
                                || s.contains("NICHT")
                            {
                                0
                            } else {
                                1
                            }
                        })
                    });
                }
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.vehicle.Charging", "displayChargingStatus") => {
                let c = &mut self.charging_raw;
                if let Some(p) = v.field("statusChargeControlPlug") {
                    if p.enum_value() == Some(2)
                        || p.enum_name() == Some("LADESTECKER_VERRIEGELT")
                    {
                        c.plug_locked = Some(true);
                    } else if p.enum_value() == Some(1)
                        || p.enum_name() == Some("LADESTECKER_ENTRIEGELT")
                    {
                        c.plug_locked = Some(false);
                    }
                }
                if let Some(t) = v
                    .field("statusSoeChargingTarget")
                    .and_then(SomeipValue::as_u64)
                {
                    if (10..=100).contains(&t) {
                        c.target_soc = Some(t as u32);
                    }
                }
                self.mark_real(now_ms);
            }
            ("de.bmw.infrastructure.EnvironmentalInformation", "ExteriorTemperature") => {
                if let Some(a) = sc_ambient(v.field("temperatureExterior")) {
                    self.live.ambient_c = Some(a);
                }
            }
            ("de.bmw.infrastructure.EnvironmentalInformation", "UnitBN2020") => {
                self.live.units_bn = Some(v.clone());
                self.recompute_tpms();
                self.mark_real(now_ms);
            }

            // KombiIF
            ("de.bmw.infotainment.KombiIF", "statusActiveCCMessage") => {
                self.hud_alerts.feed_check_control(v, now_ms);
            }
            ("de.bmw.infotainment.KombiIF", "configurationHUD") => {
                self.live.hud_cfg_raw = Some(v.clone());
                self.update_hud_hardware();
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.KombiIF", "configurationHUD2") => {
                self.live.hud_cfg2_raw = Some(v.clone());
                self.update_hud_hardware();
            }
            ("de.bmw.infotainment.KombiIF", "statusHUDSelection") => {
                self.live.hud_status_raw = Some(v.clone());
                self.hud_yield.feed_hud_selection(v);
                self.update_hud_hardware();
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.KombiIF", "statusRangeTankStatus") => {
                let mut valid_tank = false;
                if let Some(r) = v.field("range").and_then(SomeipValue::as_f64) {
                    if r < 4095.0 {
                        self.live.frange_km = Some(r);
                        valid_tank = true;
                    }
                }
                if let Some(fl) = v.field("fluidLevelFuelTank").and_then(SomeipValue::as_u64) {
                    if fl < 255 {
                        valid_tank = true;
                    }
                }
                if valid_tank {
                    self.live.has_fuel_tank = Some(true);
                } else if self.live.has_fuel_tank != Some(true)
                    && (v.field("range").and_then(SomeipValue::as_u64) == Some(4095)
                        || v.field("fluidLevelFuelTank").and_then(SomeipValue::as_u64) == Some(255))
                {
                    self.live.has_fuel_tank = Some(false);
                }
            }
            ("de.bmw.infotainment.KombiIF", "displayRangeElectricVehicle") => {
                if let Some(raw_er) = v
                    .field("displayRangeElectricVehicle")
                    .unwrap_or(v)
                    .as_f64()
                {
                    if raw_er.is_finite() && (0.0..4095.0).contains(&raw_er) {
                        let in_miles = self.detected_units().dist_unit.as_deref() == Some("mi");
                        self.live.erange_km = Some(if in_miles {
                            raw_er * KM_PER_MI
                        } else {
                            raw_er
                        });
                        self.live.has_ev = true;
                        self.mark_real(now_ms);
                    }
                }
            }
            ("de.bmw.infotainment.KombiIF", "statusBordcomputerAverage") => {
                self.live.units_bc = Some(v.clone());
                let mut changed = false;
                if let Some(c) = v
                    .field("consumptionAverage1BC1")
                    .and_then(SomeipValue::as_f64)
                {
                    if c > 0.0 && c < 4093.0 {
                        if let Some(l100) =
                            bc_to_l100(c * 0.1, v.field("statusUnitOfMeasurementConsumptionBC"))
                        {
                            self.live.bc_fuel_l100 = Some(l100);
                            changed = true;
                        }
                    } else if c >= 4093.0 {
                        self.live.bc_fuel_l100 = None;
                        changed = true;
                    }
                }
                if let Some(sp) = v.field("speedAverage1BC1").and_then(SomeipValue::as_f64) {
                    if sp > 0.0 && sp < 4093.0 {
                        let is_mph = v
                            .field("statusUnitOfMeasurementSpeedBC")
                            .and_then(|u| u.enum_name().or_else(|| u.as_str()))
                            .map(|s| s.to_ascii_uppercase().contains("MPH"))
                            .unwrap_or(false);
                        self.live.bc_avg_speed_kmh =
                            Some((sp * 0.1) * if is_mph { KM_PER_MI } else { 1.0 });
                    } else {
                        self.live.bc_avg_speed_kmh = None;
                    }
                }
                if changed {
                    self.reapply_reset_logic();
                }
            }
            ("de.bmw.infotainment.KombiIF", "statusBordcomputerTravelData") => {
                if let Some(wp) = v.field("wayPassed").and_then(SomeipValue::as_f64) {
                    if (0.0..65530.0).contains(&wp) {
                        self.live.raw_way_passed = Some(wp);
                        let in_miles = self.detected_units().dist_unit.as_deref() == Some("mi");
                        self.live.trip_dist_km = Some(if in_miles { wp * KM_PER_MI } else { wp });
                    } else {
                        self.live.raw_way_passed = None;
                        self.live.trip_dist_km = None;
                    }
                }
                if let (Some(h), Some(m)) = (
                    v.field("rideDurationHours").and_then(SomeipValue::as_f64),
                    v.field("rideDurationMinutes").and_then(SomeipValue::as_f64),
                ) {
                    if (0.0..4093.0).contains(&h) && (0.0..60.0).contains(&m) {
                        self.live.trip_minutes = Some(h * 60.0 + m);
                    } else {
                        self.live.trip_minutes = None;
                    }
                }
            }
            ("de.bmw.infotainment.KombiIF", "statusBordcomputerElectricData") => {
                if let Some(raw_ev) = v
                    .field("consumptionAverageElectricBC1")
                    .and_then(SomeipValue::as_f64)
                {
                    if raw_ev > 0.0 && raw_ev < 4093.0 {
                        if let Some(km_kwh) = bc_ev_to_km_per_kwh(
                            raw_ev,
                            v.field("statusUnitOfMeasurementConsumptionElectricBC"),
                            v.field("commaPositionValueBC"),
                            false,
                            "mi_kwh",
                        ) {
                            self.live.bc_ev_km_per_kwh = Some(km_kwh);
                            self.reapply_reset_logic();
                        }
                    } else if raw_ev >= 4093.0 {
                        self.live.bc_ev_km_per_kwh = None;
                        self.reapply_reset_logic();
                    }
                }
            }
            ("de.bmw.infotainment.KombiIF", "statusConsumptionAverageElectricVehicle") => {
                if let Some(raw_ev) = v
                    .field("consumptionAverageElectricVehicleBC1")
                    .and_then(SomeipValue::as_f64)
                {
                    if raw_ev > 0.0 && raw_ev < 4093.0 {
                        if let Some(km_kwh) = bc_ev_to_km_per_kwh(
                            raw_ev,
                            v.field("unitOfMeasurementConsumptionElectricVehicleBC"),
                            None,
                            false,
                            "mi_kwh",
                        ) {
                            self.live.bc_ev_km_per_kwh = Some(km_kwh);
                            self.reapply_reset_logic();
                        }
                    } else if raw_ev >= 4093.0 {
                        self.live.bc_ev_km_per_kwh = None;
                        self.reapply_reset_logic();
                    }
                }
            }
            ("de.bmw.infotainment.KombiIF", "statusKombiSelection") => {
                self.media.feed_kombi_selection(v, now_ms);
            }
            ("de.bmw.infotainment.KombiIF", "statusShowTimeDate") => {
                let wall_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if let Some(off) = calc_kombi_show_time_offset_min(v, wall_ms) {
                    self.live.car_clock_offset_min = Some(off);
                    self.live.car_clock_source = Some("kombi_clock".to_string());
                }
            }
            (
                "com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime",
                "current",
            ) => {
                if self.live.car_clock_source.as_deref() != Some("kombi_clock") {
                    let wall_ms = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    if let Some(off) = calc_auto_time_offset_min(v, wall_ms) {
                        self.live.car_clock_offset_min = Some(off);
                        self.live.car_clock_source = Some("autotime".to_string());
                    }
                }
            }
            ("de.bmw.infotainment.KombiIF", "timeDateUTC") => {
                if let Some(raw_tz) = v
                    .field("timeZonesOffsetAutomaticallyUTC")
                    .and_then(SomeipValue::as_i64)
                {
                    if raw_tz < 200
                        && !matches!(
                            self.live.car_clock_source.as_deref(),
                            Some("kombi_clock" | "autotime")
                        )
                    {
                        let dst = v
                            .field("offsetWintertimeSummertimeUTC")
                            .and_then(SomeipValue::as_i64)
                            .filter(|&d| (0..4).contains(&d))
                            .unwrap_or(0);
                        let off = ((raw_tz - 48) * 15 + dst * 60) as i32;
                        if (-720..=840).contains(&off) {
                            self.live.car_clock_offset_min = Some(off);
                            self.live.car_clock_source = Some("kombi_utc".to_string());
                        }
                    }
                }
            }

            // HMIContext / HMIContext2
            ("de.bmw.infotainment.hmi.hmicontext.HMIContext", "currentTimeZone") => {
                if !matches!(
                    self.live.car_clock_source.as_deref(),
                    Some("kombi_clock" | "autotime" | "kombi_utc")
                ) {
                    if let Some(off) = parse_hmi_timezone_offset_min(v) {
                        self.live.car_clock_offset_min = Some(off);
                        self.live.car_clock_source = Some("hmi_tz".to_string());
                    }
                }
            }
            ("de.bmw.infotainment.hmi.hmicontext.HMIContext", "currentDisplayLanguage") => {
                if let Some(lang) = parse_hmi_language(v, "HMIContext") {
                    self.live.lang_hmi1 = Some(lang);
                    self.recompute_display_language();
                }
            }
            ("de.bmw.infotainment.hmi.hmicontext2.HMIContext2", "currentDisplayLanguage") => {
                if let Some(lang) = parse_hmi_language(v, "HMIContext2") {
                    self.live.lang_hmi2 = Some(lang);
                    self.recompute_display_language();
                }
            }

            // Light (left-stalk BC + turn signals)
            ("de.bmw.body.Light", "StatusFunctionsIndicators") => {
                self.media.feed_turn_signal(v);
            }
            ("de.bmw.body.Light", "IndicatorSteeringColumn") => {
                self.media.feed_stalk(v, now_ms, "stalk");
            }
            ("de.bmw.body.Light", "IndicatorSteeringColumnComplete") => {
                self.media.feed_stalk(v, now_ms, "stalk_complete");
            }

            // ResetLogic3 / ResetLogic / ConsumptionHistory3
            ("de.bmw.infotainment.resetlogic.ResetLogic3", "bcDataAll") => {
                self.apply_reset_logic("rl3", v, now_ms);
            }
            ("de.bmw.infotainment.resetlogic.ResetLogic", "bcDataAll")
            | ("de.bmw.infotainment.resetlogic.ResetLogic", "averageConsumption") => {
                self.apply_reset_logic("rl1", v, now_ms);
            }
            ("de.bmw.infotainment.ConsumptionHistory3", "resetOption") => {
                if let Some(meta) = decode_reset_option(v.field("resetOption").unwrap_or(v)) {
                    self.live.ch3_reset_option = Some(meta.code);
                    if self.live.last_rl_raw.is_some() {
                        self.reapply_reset_logic();
                    } else {
                        self.live.bc_reset_label = Some(meta.label.to_string());
                        self.live.bc_raw_diag = Some(format!("CH3 opt={}", meta.code));
                    }
                    self.mark_real(now_ms);
                }
            }

            // GapVehicleAhead
            ("de.bmw.dass.GapVehicleAhead", "GapVehicleDrivingAhead") => {
                self.lead.feed_gap_ahead(v, now_ms);
                self.mark_real(now_ms);
            }
            ("de.bmw.dass.GapVehicleAhead", "DataFrontVehicle") => {
                self.lead.feed_data_front(v, now_ms);
                self.mark_real(now_ms);
            }
            ("de.bmw.dass.GapVehicleAhead", "DataFrontVehicleExtended") => {
                self.lead.feed_data_front_ext(v);
            }

            // Climate2 + ClimateMaster
            ("de.bmw.infotainment.climate.Climate2", "statusTemperatureInside") => {
                if let Some(tc) = decode_cabin_temp(v) {
                    self.live.cabin_temp_c = Some(tc);
                    self.mark_real(now_ms);
                }
            }
            ("de.bmw.infotainment.climate.Climate2", f) => {
                self.hvac.feed_climate2(f, v);
                self.mark_real(now_ms);
            }
            ("de.bmw.infotainment.climate.climatemaster.ClimateMaster", f) => {
                self.hvac.feed_climate_master(f, v);
                self.mark_real(now_ms);
            }

            // Telephony
            (
                "de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator",
                "aggregatedCallState",
            ) => {
                if let Some(st) = decode_call_state(v) {
                    if self.demand.hud_alerts {
                        self.hud_alerts.feed_call_state(v, now_ms);
                    }
                    let prev = self.call_state;
                    if st != prev {
                        self.call_state = st;
                        self.call_state_changed_at = now_ms;
                        if st == 0 && prev > 0 {
                            self.call_ended_at = now_ms;
                        } else if st > 0 {
                            self.call_ended_at = 0;
                        }
                    }
                }
            }

            // TPMS
            ("de.bmw.infotainment.vehicle.TPMS", "statusTyrePressure") => {
                self.update_tpms("pressure", v);
            }
            ("de.bmw.infotainment.vehicle.TPMS", "statusTyreTemperature") => {
                self.update_tpms("temp", v);
            }
            ("de.bmw.infotainment.vehicle.TPMS", "statusTargetTyrePressure") => {
                self.update_tpms("target", v);
            }

            // ADAS + HUD Left Yield + DisplayForesight
            ("de.bmw.dass.DisplayForesight", "displayForesight")
            | (
                "de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl",
                "displayForesight",
            ) => {
                if self.demand.hud_alerts {
                    self.hud_alerts.feed_display_foresight(v, now_ms);
                }
            }
            (
                "de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl",
                "displayDriverAssistanceLongitudinal",
            ) => {
                if self.demand.acc_cluster || self.demand.hud_yield {
                    self.hud_yield.feed_acc_longitudinal(v);
                    self.mark_real(now_ms);
                }
            }
            (
                "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
                "displaySteeringWheel",
            ) => {
                self.hud_yield.feed_steering_wheel(v);
                self.mark_real(now_ms);
            }
            (
                "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
                "displayLaneMarkings",
            ) => {
                self.hud_yield.feed_lane_markings(v);
            }
            (
                "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
                "displayHooSymbol",
            ) => {
                self.hud_yield.feed_hoo_symbol(v);
            }
            (
                "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
                "displayArrows",
            ) => {
                self.hud_yield.feed_arrows(v);
            }
            (
                "de.bmw.dass.driverassistanceapplications.StatusDisplayXADAndSpeed",
                "statusDisplayXAD",
            ) => {
                self.hud_yield.feed_xad(v);
                self.mark_real(now_ms);
            }

            // Navigation
            ("de.bmw.infotainment.navigation.guiding.Guidance", f) => {
                self.nav.feed_field("guidance", f, v, now_ms);
            }
            ("de.bmw.infotainment.navigation.navigationstatus.NavigationStatus", f) => {
                self.nav.feed_navigation_status(f, v, now_ms);
            }
            ("de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding", f) => {
                self.nav.feed_field("phone", f, v, now_ms);
            }
            ("de.bmw.infotainment.a4a.carplay.CarPlayManager", f) => {
                self.nav.feed_field("carplay", f, v, now_ms);
            }
            (
                "de.bmw.infotainment.sdi.aap.androidautoprojectedmanager.AndroidAutoProjectedManager",
                f,
            ) => {
                self.nav.feed_field("androidauto", f, v, now_ms);
            }
            ("de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent", "registeredViews") => {
                if let Some(arr) = v.as_array() {
                    for item in arr {
                        if let Some(vid) = item.as_str() {
                            if self.nav_grc_views_queried.insert(vid.to_string()) {
                                self.query_grc_view_config(vid);
                            }
                        }
                    }
                }
            }

            // HUD Alerts (DDS / TrafficWidget)
            ("de.bmw.infotainment.displaydata.DisplayDataServer2", "functionalLibraryData")
            | ("de.bmw.infotainment.displaydataserver.DisplayDataServer", "functionalLibraryData") => {
                self.hud_alerts.feed_wbk(v, now_ms);
            }
            (
                "de.bmw.infotainment.navigation.trafficwidget.TrafficWidget",
                "trafficLineForActiveGuidedRoute",
            ) => {
                self.hud_alerts.feed_traffic_line(v, now_ms);
            }
            ("de.bmw.infotainment.navigation.trafficwidget.TrafficWidget", "trafficWidgetPanel") => {
                self.hud_alerts.feed_traffic_widget_panel(v, now_ms);
            }

            // Media
            ("de.bmw.infotainment.hmi.hmimediastate.HmiMediaState", "menu") => {
                self.media.feed_hmi_menu(v);
            }
            ("de.bmw.infotainment.hmi.hmimediastate.HmiMediaState", "mainMenuMetadata") => {
                self.media.feed_hmi_main_menu_metadata(v);
            }
            ("de.bmw.infotainment.hmi.hmimediastate.HmiMediaState", "playerMetadata") => {
                self.media.feed_hmi_metadata(v, now_ms);
            }
            ("de.bmw.infotainment.hmi.hmimediastate.HmiMediaState", "trackProgress") => {
                self.media.feed_hmi_progress(v, now_ms);
            }
            ("de.bmw.infotainment.hmi.hmimediastate.HmiMediaState", "coverArt") => {
                self.media.feed_hmi_cover_art(v, now_ms, false);
            }
            ("de.bmw.infotainment.entertainment.mediasource.MediaSource", "sources") => {
                self.media.feed_media_sources(v);
            }
            ("de.bmw.infotainment.entertainment.mediasource.MediaSource", "activeSourceId") => {
                self.media.feed_active_source_id(v);
            }
            ("de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer", f) => {
                let inst_name = self
                    .active_mp_sub_inst
                    .clone()
                    .unwrap_or_else(|| format!("inst_{instance_id}"));
                match f {
                    "currentItemMetadata" => self.media.feed_mp_metadata(v, now_ms, &inst_name),
                    "currentItemTime" => self.media.feed_mp_time(v, now_ms),
                    "playerState" => self.media.feed_mp_state(v, now_ms, &inst_name),
                    _ => {}
                }
            }
            (
                "de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab",
                "currentStationFmDabAm" | "currentStationFmDab",
            ) => {
                self.media.feed_tuner_station(v, "FM", now_ms);
            }
            (
                "de.bmw.infotainment.tuner.sdars.tunersdars.TunerSdars",
                "currentStationSdars",
            ) => {
                self.media.feed_tuner_station(v, "SXM", now_ms);
            }
            _ => {}
        }
    }

    fn note_live_gear(&mut self, gr: i32, now_ms: u64) {
        let prev_g = self.live.gear;
        self.live.gear = Some(gr);
        if (1..=8).contains(&gr) {
            if let Some(ref mut hs) = self.live.gbx_hw_shift {
                if now_ms.saturating_sub(hs.at_ms) < 500 {
                    if (hs.to.is_none() || hs.to == hs.from) && hs.from != Some(gr) {
                        hs.to = Some(gr);
                    } else if hs.from.is_none() {
                        if let Some(pg) = prev_g.filter(|&x| (1..=8).contains(&x) && x != gr) {
                            hs.from = Some(pg);
                            hs.to = Some(gr);
                        }
                    }
                }
            }
        }
    }

    fn update_hud_hardware(&mut self) {
        let (has_hud, src) = decode_hud_hardware(
            self.live.hud_cfg_raw.as_ref(),
            self.live.hud_cfg2_raw.as_ref(),
            self.live.hud_status_raw.as_ref(),
        );
        let Some(h) = has_hud else {
            return;
        };
        if !h && self.live.hud_detected == Some(true) {
            return;
        }
        self.live.hud_detected = Some(h);
        self.live.hud_detect_source = src.map(ToOwned::to_owned);
    }

    fn recompute_display_language(&mut self) {
        let h1 = self.live.lang_hmi1.as_ref();
        let h2 = self.live.lang_hmi2.as_ref();
        self.live.display_language = h1
            .filter(|l| l.valid)
            .or_else(|| h2.filter(|l| l.valid))
            .or(h1)
            .or(h2)
            .cloned();
    }

    fn feed_charging_limit(&mut self, v: &SomeipValue, now_ms: u64) {
        let c = &mut self.charging_raw;
        c.rest_status = v
            .field("displayRestTimeEndOfChargingStatus")
            .and_then(|x| x.enum_value().or_else(|| x.as_i64()));
        c.hr_status = v
            .field("displayChargingTimeHrStatus")
            .and_then(|x| x.enum_value().or_else(|| x.as_i64()));
        c.mn_status = v
            .field("displayChargingTimeMnStatus")
            .and_then(|x| x.enum_value().or_else(|| x.as_i64()));
        c.eff_status = v
            .field("displayChargingCurrentEffStatus")
            .and_then(|x| x.enum_value().or_else(|| x.as_i64()));
        let ok_eff = c.eff_status.is_none() || c.eff_status == Some(1);
        if ok_eff {
            if let Some(a) = v
                .field("displayChargingCurrentEffect")
                .and_then(SomeipValue::as_f64)
            {
                if a > 0.0 && a < 250.0 {
                    c.max_amps = Some(a as f32);
                }
            }
        } else if c.max_amps.is_none() {
            if let Some(a) = v
                .field("displayChargingCurrentLimitMode2")
                .and_then(SomeipValue::as_f64)
            {
                if (4.0..250.0).contains(&a) {
                    c.max_amps = Some(a as f32);
                }
            }
        }
        self.mark_real(now_ms);
    }

    fn feed_charging_status2(&mut self, v: &SomeipValue, now_ms: u64) {
        let c = &mut self.charging_raw;
        let bad = |st: Option<i64>| matches!(st, Some(2 | 13 | 14 | 15));
        if let Some(rem) = v
            .field("displayResidualTimeEndOfCharging")
            .and_then(SomeipValue::as_u64)
        {
            if !bad(c.rest_status) && rem > 0 && rem < 65000 {
                c.residual_min = Some(rem as u32);
            } else if rem == 0 || bad(c.rest_status) {
                c.residual_min = None;
            }
        }
        let hr = v
            .field("displayChargingTimeHour")
            .and_then(SomeipValue::as_u64);
        let mn = v
            .field("displayChargingTimeMinute")
            .and_then(SomeipValue::as_u64);
        if !bad(c.hr_status) && !bad(c.mn_status) {
            if let (Some(h), Some(m)) = (hr, mn) {
                if h <= 23 && m <= 59 {
                    c.end_hour = Some(h as u8);
                    c.end_min = Some(m as u8);
                } else if h >= 24 {
                    c.end_hour = None;
                    c.end_min = None;
                }
            }
        } else {
            c.end_hour = None;
            c.end_min = None;
        }
        self.mark_real(now_ms);
    }

    fn feed_last_state_charging(&mut self, v: &SomeipValue, now_ms: u64) {
        let c = &mut self.charging_raw;
        if let Some(s) = v.field("chargingStatusLsc") {
            let n = s.enum_value().or_else(|| s.as_i64());
            let name = s.enum_name().or_else(|| s.as_str()).unwrap_or("");
            c.lsc_status = match (n, name) {
                (Some(2), _) | (_, "LADEN_AKTIV") => Some("active".to_string()),
                (Some(1), _) | (_, "INITIALISIERUNG") => Some("init".to_string()),
                (Some(3), _) | (_, "LADEPAUSE") => Some("paused".to_string()),
                (Some(4), _) | (_, "LADEN_BEENDET" | "LADEBEENDET") => Some("done".to_string()),
                (Some(5), _) | (_, "LADEFEHLER") => Some("error".to_string()),
                (Some(0), _) | (_, "KEIN_LADEN") => Some("none".to_string()),
                _ => c.lsc_status.clone(),
            };
        }
        if let Some(ph) = v.field("amountPhasesCharging") {
            let n = ph.enum_value().or_else(|| ph.as_i64());
            let name = ph.enum_name().or_else(|| ph.as_str()).unwrap_or("");
            match (n, name) {
                (Some(1), _) | (_, "EIN_PHASIG") => c.phases = Some(1),
                (Some(2), _) | (_, "ZWEI_PHASIG") => c.phases = Some(2),
                (Some(3), _) | (_, "DREI_PHASIG") => c.phases = Some(3),
                (Some(0), _) | (_, "KEIN_LADEN") => c.phases = None,
                _ => {}
            }
        }
        if let Some(pr) = v.field("statusPreConditioningReleaseAct") {
            let n = pr.enum_value().or_else(|| pr.as_i64());
            let name = pr.enum_name().or_else(|| pr.as_str()).unwrap_or("");
            if n == Some(1) || name == "VOKO_AKTIV" {
                c.precon_active = true;
            } else if n == Some(0) || name == "VOKO_NICHT_AKTIV" {
                c.precon_active = false;
            }
        }
        if let Some(pd) = v
            .field("predictionChargingDuration")
            .and_then(SomeipValue::as_u64)
        {
            if pd > 0 && pd < 65000 {
                c.pred_dur_min = Some(pd as u32);
            }
        }
        if let Some(soc) = v.field("displayActValueSoc").and_then(SomeipValue::as_f64) {
            if (0.0..=100.0).contains(&soc) && self.live.someip_soc_pct.is_none() {
                self.live.someip_soc_pct = Some(soc);
            }
        }
        self.mark_real(now_ms);
    }

    fn apply_reset_logic(&mut self, src_tag: &str, v: &SomeipValue, now_ms: u64) {
        if src_tag == "rl1" && self.live.rl3_seen {
            return;
        }
        let fb = resolve_units(&Settings::default(), &self.detected_units());
        let opts = ResetLogicOpts {
            preferred_reset_option: self.live.ch3_reset_option,
            kombi_fuel_l100: self.live.bc_fuel_l100,
            kombi_ev_km_per_kwh: self.live.bc_ev_km_per_kwh,
        };
        let Some(dec) = decode_reset_logic_data(v, &fb, &opts) else {
            return;
        };
        if src_tag == "rl3" {
            self.live.rl3_seen = true;
        }
        if v.field("bcData3").and_then(SomeipValue::as_array).is_some()
            || v.field("bcData").and_then(SomeipValue::as_array).is_some()
        {
            self.live.last_rl_raw = Some(v.clone());
            self.live.last_rl_tag = Some(src_tag.to_string());
        }
        self.live.bc_reset_label = (!dec.reset_label.is_empty()).then_some(dec.reset_label);
        self.live.rl_avg_fuel_l100 = dec.avg_fuel_l100;
        self.live.rl_avg_ev_km_per_kwh = dec.avg_ev_km_per_kwh;
        if dec.has_distance_counters {
            self.live.bc_edrive_km = dec.edrive_dist_km;
            self.live.bc_trip_dist_km = dec.trip_dist_km;
            self.live.bc_coasting_km = dec.coasting_dist_km;
        }
        if dec.has_bc_list {
            self.live.rl_avg_speed_kmh = dec.avg_speed_kmh;
            self.live.rl_trip_minutes = dec.trip_minutes;
        }
        self.live.bc_raw_diag = Some(format!("{} {}", src_tag.to_ascii_uppercase(), dec.raw_diag));
        self.mark_real(now_ms);
    }

    fn reapply_reset_logic(&mut self) {
        if let (Some(raw), Some(tag)) = (self.live.last_rl_raw.clone(), self.live.last_rl_tag.clone())
        {
            let t = self.last_real_signal_ms;
            self.apply_reset_logic(&tag, &raw, t);
        }
    }

    fn update_tpms(&mut self, kind: &str, v: &SomeipValue) {
        let fields = [
            (
                0,
                "actualValuePressureTyreFLH",
                "actualValueTemperatureTyreFLH",
                "targetPressureTyreFLH",
            ),
            (
                1,
                "actualValuePressureTyreFRH",
                "actualValueTemperatureTyreFRH",
                "targetPressureTyreFRH",
            ),
            (
                2,
                "actualValuePressureTyreRLH",
                "actualValueTemperatureTyreRLH",
                "targetPressureTyreRLH",
            ),
            (
                3,
                "actualValuePressureTyreRRH",
                "actualValueTemperatureTyreRRH",
                "targetPressureTyreRRH",
            ),
        ];
        for (idx, pf, tf, tgf) in fields {
            match kind {
                "pressure" => {
                    if let Some(val) = v.field(pf).and_then(SomeipValue::as_f64) {
                        self.live.tpms_raw_p[idx] = Some(val);
                    }
                }
                "target" => {
                    if let Some(val) = v.field(tgf).and_then(SomeipValue::as_f64) {
                        self.live.tpms_raw_target[idx] = Some(val);
                    }
                }
                "temp" => {
                    if let Some(val) = v.field(tf).and_then(SomeipValue::as_f64) {
                        self.live.tpms_raw_temp[idx] = Some(val);
                    }
                }
                _ => {}
            }
        }
        self.recompute_tpms();
    }

    fn tpms_raw_to_bar(&mut self, raw: f64, det: &DetectedCarUnits) -> Option<f32> {
        if !raw.is_finite() || raw <= 0.0 || raw >= 65532.0 {
            return None;
        }
        let v = raw * 0.1;
        if det.press_unit.as_deref() == Some("psi") && (6.5..80.0).contains(&v) {
            self.live.tpms_psi_seen = true;
            return Some((v / 14.5038) as f32);
        }
        if det.press_unit.as_deref() == Some("bar") && (0.4..=6.5).contains(&v) {
            return Some(v as f32);
        }
        if (0.5..=6.5).contains(&v) {
            return Some(v as f32);
        }
        if (7.0..65.0).contains(&v) {
            self.live.tpms_psi_seen = true;
            return Some((v / 14.5038) as f32);
        }
        if (65.0..=600.0).contains(&v) {
            return Some((v / 100.0) as f32);
        }
        None
    }

    fn tpms_raw_to_temp_c(&self, raw: f64, det: &DetectedCarUnits) -> Option<f32> {
        if !raw.is_finite() || raw >= 65532.0 {
            return None;
        }
        let v = raw - 40.0;
        let is_f = match det.temp_unit.as_deref() {
            Some("F") => true,
            Some("C") => false,
            _ => self.live.tpms_psi_seen,
        };
        let c = if is_f { (v - 32.0) * 5.0 / 9.0 } else { v };
        if (-45.0..=160.0).contains(&c) {
            Some(c as f32)
        } else {
            None
        }
    }

    fn recompute_tpms(&mut self) {
        let det = self.detected_units();
        let mut corners = [
            TireSnapshot::default(),
            TireSnapshot::default(),
            TireSnapshot::default(),
            TireSnapshot::default(),
        ];
        for (i, slot) in corners.iter_mut().enumerate() {
            if let Some(p) = self.live.tpms_raw_p[i] {
                slot.pressure_bar = self.tpms_raw_to_bar(p, &det);
            }
            if let Some(t) = self.live.tpms_raw_target[i] {
                slot.target_bar = self.tpms_raw_to_bar(t, &det);
            }
            if let Some(tc) = self.live.tpms_raw_temp[i] {
                slot.temp_c = self.tpms_raw_to_temp_c(tc, &det);
            }
        }
        self.live.tpms = TpmsSnapshot {
            fl: corners[0].clone(),
            fr: corners[1].clone(),
            rl: corners[2].clone(),
            rr: corners[3].clone(),
        };
    }

    // -----------------------------------------------------------------------
    // Nav RPC helpers (`GuidanceEventList.queryContent`, `GuidanceRenderedContent`)
    // -----------------------------------------------------------------------

    fn poll_nav_rpcs(&mut self, now_ms: u64) {
        if !self.demand.nav || !self.nav.routing() {
            return;
        }
        if let Some(at) = self.nav_query_inflight_at {
            if now_ms.saturating_sub(at) < 2_500 {
                return;
            }
            self.nav_query_inflight_at = None;
        }
        if now_ms.saturating_sub(self.last_nav_poll_ms) < 500 {
            return;
        }
        self.last_nav_poll_ms = now_ms;
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };
        let iface_name = "de.bmw.infotainment.navigation.guiding.GuidanceEventList";
        let (Ok(iface), Ok(inst_id), Ok(mdef)) = (
            cat.interface(iface_name),
            cat.instance_id(iface_name, "Main_Instance"),
            cat.method(iface_name, "queryContent"),
        ) else {
            return;
        };
        if !self.subs.available.contains(&(iface.service_id, inst_id)) {
            return;
        }
        let mut start_pt = BTreeMap::new();
        start_pt.insert(
            "anchorPoint".to_string(),
            SomeipValue::Union {
                tag: 1,
                member: Some("standardReferencePoint".to_string()),
                value: Box::new(SomeipValue::String("CCP".to_string())),
            },
        );
        start_pt.insert("offsets".to_string(), SomeipValue::Array(Vec::new()));

        let included = [
            "INCLUDE_ACTIVE_MANEUVERS",
            "INCLUDE_ALONG_MAIN_ROAD",
            "INCLUDE_DESTINATIONS",
            "INCLUDE_PASSIVE_MANEUVER_JCT",
            "INCLUDE_TRAFFIC_EVENTS",
            "INCLUDE_SPEED_CAMERA",
            "INCLUDE_DANGEROUS_CURVES",
            "INCLUDE_SCHOOL_ZONES",
            "INCLUDE_ALERTS",
            "INCLUDE_TRAFFIC_FLOW_ITEMS",
        ]
        .iter()
        .map(|&name| SomeipValue::String(name.to_string()))
        .collect();

        let mut viewport = BTreeMap::new();
        viewport.insert("startPoint".to_string(), SomeipValue::Struct(start_pt));
        viewport.insert("maxElementCount".to_string(), SomeipValue::U32(32));
        viewport.insert("endPoints".to_string(), SomeipValue::Array(Vec::new()));
        viewport.insert("includedTypes".to_string(), SomeipValue::Array(included));

        let mut cfg = BTreeMap::new();
        cfg.insert("viewport".to_string(), SomeipValue::Struct(viewport));
        cfg.insert(
            "options".to_string(),
            SomeipValue::Array(vec![SomeipValue::String(
                "ENABLE_PANEL_TRAFFIC_SEGMENTS_INFO".to_string(),
            )]),
        );
        cfg.insert(
            "minimumUpdateIntervalMs".to_string(),
            SomeipValue::U32(1000),
        );
        cfg.insert(
            "segmentItemRasterLength".to_string(),
            SomeipValue::F64(250.0),
        );

        let mut args = BTreeMap::new();
        args.insert(
            "viewConfigs".to_string(),
            SomeipValue::Array(vec![SomeipValue::Struct(cfg)]),
        );
        if let Ok(payload) = encode_method_inputs(&cat, mdef, &args) {
            if let Ok(sess) = tr.send_request(
                iface.service_id,
                inst_id,
                mdef.method_id,
                iface.major_version,
                mdef.reliable.unwrap_or(true),
                true,
                &payload,
            ) {
                self.pending_rpc.insert(sess, "gel_query".to_string());
                self.nav_query_inflight_at = Some(now_ms);
            }
        }
    }

    fn query_grc_view_config(&mut self, view_id: &str) {
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };
        let iface_name = "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent";
        let (Ok(iface), Ok(inst_id), Ok(mdef)) = (
            cat.interface(iface_name),
            cat.instance_id(iface_name, "Main_Instance"),
            cat.method(iface_name, "getViewConfig"),
        ) else {
            return;
        };
        let mut args = BTreeMap::new();
        args.insert(
            "viewId".to_string(),
            SomeipValue::String(view_id.to_string()),
        );
        if let Ok(payload) = encode_method_inputs(&cat, mdef, &args) {
            if let Ok(sess) = tr.send_request(
                iface.service_id,
                inst_id,
                mdef.method_id,
                iface.major_version,
                mdef.reliable.unwrap_or(true),
                true,
                &payload,
            ) {
                self.pending_rpc
                    .insert(sess, format!("grc_cfg:{view_id}"));
            }
        }
    }

    fn query_grc_view_content(&mut self, view_id: &str) {
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };
        let iface_name = "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent";
        let (Ok(iface), Ok(inst_id), Ok(mdef)) = (
            cat.interface(iface_name),
            cat.instance_id(iface_name, "Main_Instance"),
            cat.method(iface_name, "getViewContent"),
        ) else {
            return;
        };
        let mut args = BTreeMap::new();
        args.insert(
            "viewId".to_string(),
            SomeipValue::String(view_id.to_string()),
        );
        if let Ok(payload) = encode_method_inputs(&cat, mdef, &args) {
            if let Ok(sess) = tr.send_request(
                iface.service_id,
                inst_id,
                mdef.method_id,
                iface.major_version,
                mdef.reliable.unwrap_or(true),
                true,
                &payload,
            ) {
                self.pending_rpc
                    .insert(sess, format!("grc_cnt:{view_id}"));
            }
        }
    }

    // -----------------------------------------------------------------------
    // Cooperative /dev/shm/cluster-info + /tmp/mgu-edrive.json IPC scanner
    // -----------------------------------------------------------------------

    fn scan_peer_ipc(&mut self, now_ms: u64) {
        let interval = if self.ipc.active || self.diag_visible || now_ms < 10_000 {
            500
        } else {
            3_000
        };
        if self.ipc.last_scan_ms > 0 && now_ms.saturating_sub(self.ipc.last_scan_ms) < interval {
            return;
        }
        self.ipc.last_scan_ms = now_ms;

        let wall_now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let sleep_active = self.sleep_guard.sleep_active(now_ms);
        let wanted_iv = if self.ipc.active { 1_500 } else { 4_000 };
        if self.demand.hv_uds
            && !sleep_active
            && now_ms.saturating_sub(self.ipc.last_wanted_ms) >= wanted_iv
        {
            self.ipc.last_wanted_ms = now_ms;
            let _ = fs::write(
                &self.edrive_wanted_path,
                format!("{{\"t\":{wall_now_ms},\"power\":true,\"soc\":true}}"),
            );
        }

        let mut found = false;
        let mut kw: Option<f64> = None;
        let mut soc: Option<f64> = None;
        let mut erange: Option<f64> = None;
        let mut frange: Option<f64> = None;
        let mut batt: Option<f64> = None;
        let mut brake_bar: Option<f64> = None;

        if let Ok(entries) = fs::read_dir(&self.ipc_dir) {
            for ent in entries.flatten() {
                let name = ent.file_name().to_string_lossy().into_owned();
                if !name.ends_with(".json") || name.starts_with("wanted") {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(ent.path()) else {
                    continue;
                };
                let Ok(j) = serde_json::from_str::<JsonValue>(&raw) else {
                    continue;
                };
                let Some(ts) = j.get("t").and_then(JsonValue::as_u64) else {
                    continue;
                };
                if wall_now_ms.saturating_sub(ts) >= IPC_STALE_MS {
                    continue;
                }
                found = true;
                if kw.is_none() {
                    if let Some(p) = j.get("power") {
                        if p.get("old").and_then(JsonValue::as_bool) != Some(true) {
                            kw = p.get("kw").and_then(JsonValue::as_f64);
                        }
                    }
                }
                if let Some(vals) = j.get("values") {
                    if soc.is_none() {
                        soc = vals.get("soc").and_then(|v| v.get("pct")).and_then(JsonValue::as_f64);
                    }
                    if erange.is_none() {
                        erange = vals.get("erange").and_then(|v| v.get("km")).and_then(JsonValue::as_f64);
                    }
                    if frange.is_none() {
                        frange = vals.get("frange").and_then(|v| v.get("km")).and_then(JsonValue::as_f64);
                    }
                    if batt.is_none() {
                        batt = vals.get("battery").and_then(|v| v.get("c")).and_then(JsonValue::as_f64);
                    }
                }
                if brake_bar.is_none() {
                    brake_bar = j
                        .get("brake")
                        .and_then(|b| b.get("bar"))
                        .and_then(JsonValue::as_f64);
                }
            }
        }

        if kw.is_none() || soc.is_none() {
            if let Ok(raw) = fs::read_to_string(&self.edrive_shared_path) {
                if let Ok(ed) = serde_json::from_str::<JsonValue>(&raw) {
                    if let Some(ts) = ed.get("t").and_then(JsonValue::as_u64) {
                        if wall_now_ms.saturating_sub(ts) < IPC_STALE_MS {
                            let ed_kw = ed
                                .get("kwRead")
                                .and_then(JsonValue::as_f64)
                                .or_else(|| ed.get("kw").and_then(JsonValue::as_f64));
                            let ed_soc = ed.get("soc").and_then(JsonValue::as_f64);
                            if kw.is_none() {
                                kw = ed_kw;
                            }
                            if soc.is_none() {
                                soc = ed_soc;
                            }
                            if erange.is_none() {
                                erange = ed.get("rangeKm").and_then(JsonValue::as_f64);
                            }
                            if ed_kw.is_some() || ed_soc.is_some() {
                                found = true;
                            }
                        }
                    }
                }
            }
        }

        self.ipc.active = found;
        self.ipc.kw = kw;
        self.ipc.soc = soc;
        self.ipc.erange_km = erange;
        self.ipc.frange_km = frange;
        self.ipc.batt_c = batt;
        self.ipc.brake_bar = brake_bar;
        if let Some(k) = kw.filter(|k| k.is_finite()) {
            if self.live.rpm.unwrap_or(0.0) < 350.0 {
                self.fast_kw.reading(k, now_ms);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Strict Read-Only 0x22 UDS polling scheduler
    // -----------------------------------------------------------------------

    fn enqueue_uds(&mut self, req: ReadDidRequest, purpose: UdsPurpose, urgent: bool) {
        if self.uds_queue.len() >= 24 {
            return;
        }
        if urgent {
            self.uds_queue.push_front((req, purpose));
        } else {
            self.uds_queue.push_back((req, purpose));
        }
    }

    fn handle_tasu_response(&mut self, frame: TasuResponseFrame, now_ms: u64) {
        let TasuResponseFrame::UdsReply { ecu, uds } = frame else {
            return;
        };
        let inflight = match self.uds_inflight.take() {
            Some(inf) if inf.ecu == ecu => inf,
            other => {
                self.uds_inflight = other;
                return;
            }
        };
        match inflight.purpose {
            UdsPurpose::SmeHvV(idx) => {
                let tbl = StandardDidTables::sme_hv_voltage();
                if let Some(val) = tbl.get(idx).and_then(|c| c.decode_reply(&uds)) {
                    self.hv_v_pinned_idx = Some(idx);
                    self.live.uds_hv_v = Some(val);
                    self.live.uds_hv_v_t = now_ms;
                    self.sme_answered = true;
                    self.mark_real(now_ms);
                } else if self.hv_v_pinned_idx.is_none() && idx + 1 < tbl.len() {
                    if let Ok(req) = ReadDidRequest::single(ECU_SME, tbl[idx + 1].did) {
                        self.enqueue_uds(req, UdsPurpose::SmeHvV(idx + 1), true);
                    }
                }
            }
            UdsPurpose::SmeHvI => {
                if let Some(hv_i) = StandardDidTables::sme_hv_current()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    let hv_v = self
                        .live
                        .uds_hv_v
                        .filter(|_| now_ms.saturating_sub(self.live.uds_hv_v_t) < 35_000)
                        .or_else(|| {
                            self.live
                                .lsc_volts
                                .filter(|_| now_ms.saturating_sub(self.live.lsc_volts_t) < 60_000)
                        });
                    if let Some(v) = hv_v {
                        let kw = -(v * hv_i / 1000.0);
                        self.live.uds_kw = Some(kw);
                        self.live.uds_kw_t = now_ms;
                        if self.live.stage.as_deref() != Some("P")
                            && self.live.speed_kmh.unwrap_or(0.0) >= 1.5
                            && self.live.rpm.unwrap_or(0.0) < 350.0
                        {
                            self.fast_kw.reading(kw, now_ms);
                        }
                        self.sme_answered = true;
                        self.mark_real(now_ms);
                    }
                }
            }
            UdsPurpose::SmeSoc => {
                if let Some(soc) = StandardDidTables::sme_soc()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    self.live.uds_soc = Some(soc);
                    self.sme_answered = true;
                    self.mark_real(now_ms);
                }
            }
            UdsPurpose::SmeCellT => {
                if let Some(ct) = StandardDidTables::sme_cell_temp()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    self.live.uds_batt_c = Some(ct);
                    self.sme_answered = true;
                }
            }
            UdsPurpose::DmeFuel(idx) => {
                let tbl = StandardDidTables::dme_fuel_rate();
                if let Some(fr) = tbl.get(idx).and_then(|c| c.decode_reply(&uds)) {
                    self.dme_fuel_pinned_idx = Some(idx);
                    self.live.dme_fuel_lh = Some(fr);
                } else if self.dme_fuel_pinned_idx.is_none() && idx + 1 < tbl.len() {
                    if let Ok(req) = ReadDidRequest::single(ECU_DME, tbl[idx + 1].did) {
                        self.enqueue_uds(req, UdsPurpose::DmeFuel(idx + 1), false);
                    }
                }
            }
            UdsPurpose::DmeOil => {
                if let Some(oil) = StandardDidTables::dme_oil_temp()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    self.live.oil_temp_c = Some(oil);
                }
            }
            UdsPurpose::DmeV12(idx) => {
                let tbl = StandardDidTables::dme_v12();
                if let Some(v12) = tbl.get(idx).and_then(|c| c.decode_reply(&uds)) {
                    self.dme_v12_pinned_idx = Some(idx);
                    self.live.v12 = Some(v12);
                } else if self.dme_v12_pinned_idx.is_none() && idx + 1 < tbl.len() {
                    if let Ok(req) = ReadDidRequest::single(tbl[idx + 1].ecu, tbl[idx + 1].did) {
                        self.enqueue_uds(req, UdsPurpose::DmeV12(idx + 1), false);
                    }
                }
            }
            UdsPurpose::DmeIat => {
                if let Some(iat) = StandardDidTables::dme_iat()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    self.live.iat_c = Some(iat);
                }
            }
            UdsPurpose::EgsOil => {
                if let Some(gb) = StandardDidTables::egs_gearbox_oil()
                    .first()
                    .and_then(|c| c.decode_reply(&uds))
                {
                    self.live.gearbox_oil_egs_c = Some(gb);
                    self.live.gearbox_oil_egs_t = now_ms;
                    self.live.gearbox_oil_c = Some(gb);
                    self.live.egs_fails = 0;
                } else {
                    self.live.egs_fails = self.live.egs_fails.saturating_add(1);
                }
            }
            UdsPurpose::DscF150 => {
                if is_positive_did(&uds, 0xF150) && uds.len() >= 6 {
                    let sgbd = ((u32::from(uds[3]) << 16)
                        | (u32::from(uds[4]) << 8)
                        | u32::from(uds[5]))
                        & 0xFF_FFFF;
                    self.dsc.sgbd = Some(format!("{sgbd:06X}"));
                }
            }
            UdsPurpose::DscProbeE5 => {
                if let Some(p) = decode_dsc_pressure(0xDBE5, &uds) {
                    self.dsc.press_did = Some(0xDBE5);
                    self.dsc.probed = true;
                    self.dsc.nrc = None;
                    self.apply_dsc_pressure(&p, now_ms);
                } else {
                    if uds.first() == Some(&0x7F) {
                        self.dsc.nrc = Some(format!("DBE5:{}", hex_upper(&uds)));
                    }
                    if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDB29) {
                        self.enqueue_uds(req, UdsPurpose::DscProbe29, false);
                    }
                }
            }
            UdsPurpose::DscProbe29 => {
                self.dsc.probed = true;
                if let Some(p) = decode_dsc_pressure(0xDB29, &uds) {
                    self.dsc.press_did = Some(0xDB29);
                    self.dsc.nrc = None;
                    self.apply_dsc_pressure(&p, now_ms);
                } else {
                    if uds.first() == Some(&0x7F) {
                        let prev = self.dsc.nrc.take().unwrap_or_default();
                        let tag = format!("DB29:{}", hex_upper(&uds));
                        self.dsc.nrc = Some(if prev.is_empty() {
                            tag
                        } else {
                            format!("{prev} {tag}")
                        });
                    }
                    self.dsc.press_unsupported = true;
                }
            }
            UdsPurpose::DscPress(did) => {
                if let Some(p) = decode_dsc_pressure(did, &uds) {
                    self.apply_dsc_pressure(&p, now_ms);
                }
            }
            UdsPurpose::DscPedal => {
                if let Some(ped) = decode_dsc_pedal(&uds) {
                    self.dsc.weg_ist_mm = ped.weg_ist_mm;
                    self.dsc.weg_leer_mm = ped.weg_leer_mm;
                }
            }
            UdsPurpose::DscRegen => {
                if let Some(reg) = decode_dsc_regen(&uds) {
                    self.dsc.regen_soll_nm = reg.regen_soll_nm;
                    self.dsc.regen_ist_nm = reg.regen_ist_nm;
                }
            }
        }
        if self.uds_queue.is_empty() {
            self.reading_uds = false;
        }
    }

    fn apply_dsc_pressure(
        &mut self,
        p: &crate::someip::uds::DecodedDscPressure,
        now_ms: u64,
    ) {
        self.dsc.k1_bar = p.k1;
        self.dsc.k2_bar = p.k2;
        self.dsc.ch4_bar = p.ch4;
        self.dsc.ch8_bar = p.ch8;
        self.dsc.t_ms = now_ms;
        if p.wheel_max > 1.2 {
            self.dsc.wheel_sensor_seen = true;
        }
        let stopped = self.live.speed_kmh.map(|s| s < 2.0).unwrap_or(true);
        let recup_active = self.live.recup_needle_pct.unwrap_or(0.0) > 1.5
            || self.live.uds_kw.map(|k| k < -1.0).unwrap_or(false);
        self.dsc.caliper_bar = if p.did_hex == "DB29" {
            Some(p.wheel_max)
        } else if self.dsc.wheel_sensor_seen {
            Some(if p.wheel_max > 1.2 {
                p.wheel_max
            } else if stopped {
                p.master_max
            } else {
                p.wheel_max
            })
        } else if stopped || !recup_active {
            Some(p.wheel_max.max(p.master_max))
        } else {
            None
        };
        self.mark_real(now_ms);
    }

    pub fn trigger_uds_read(&mut self, now_ms: u64) -> bool {
        if self.sleep_guard.sleep_active(now_ms) {
            self.sleep_guard.note_uds_held();
            return false;
        }
        if let Some(ref mut uds) = self.uds {
            uds.wake(None);
        }
        self.sme_silent_since_ms = 0;
        self.dsc.silent_since_ms = 0;
        self.dsc.probed = false;
        self.dsc.press_unsupported = false;
        self.reading_uds = true;

        let hv_v_tbl = StandardDidTables::sme_hv_voltage();
        let hv_i_tbl = StandardDidTables::sme_hv_current();
        let soc_tbl = StandardDidTables::sme_soc();
        let v12_tbl = StandardDidTables::dme_v12();
        let egs_tbl = StandardDidTables::egs_gearbox_oil();
        let iat_tbl = StandardDidTables::dme_iat();

        if let Some(c) = soc_tbl.first() {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::SmeSoc, false);
            }
        }
        if let Some(c) = hv_v_tbl.get(self.hv_v_pinned_idx.unwrap_or(0)) {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::SmeHvV(self.hv_v_pinned_idx.unwrap_or(0)), false);
            }
        }
        if let Some(c) = hv_i_tbl.first() {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::SmeHvI, false);
            }
        }
        if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xF150) {
            self.enqueue_uds(req, UdsPurpose::DscF150, false);
        }
        if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDBE5) {
            self.enqueue_uds(req, UdsPurpose::DscProbeE5, false);
        }
        if let Some(c) = v12_tbl.get(self.dme_v12_pinned_idx.unwrap_or(0)) {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::DmeV12(self.dme_v12_pinned_idx.unwrap_or(0)), false);
            }
        }
        if let Some(c) = egs_tbl.first() {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::EgsOil, false);
            }
        }
        if let Some(c) = iat_tbl.first() {
            if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                self.enqueue_uds(req, UdsPurpose::DmeIat, false);
            }
        }
        self.pump_uds_queue(now_ms);
        true
    }

    pub fn start_probe(&mut self, duration_sec: u32, now_ms: u64) -> (u32, String) {
        let clamped = duration_sec.clamp(5, 120);
        self.probe_until_ms = now_ms.saturating_add(u64::from(clamped) * 1000);
        self.last_probe_step_ms = 0;
        self.last_probe_log_ms = 0;
        self.probe_lines = 0;
        self.probe_raw_events = 0;
        self.probe_last_raw.clear();
        self.dsc.probed = false;
        self.dsc.press_unsupported = false;
        if let Some(ref mut uds) = self.uds {
            uds.wake(None);
        }

        let perf = self.perf.sample(now_ms, true);
        let rss_s = perf
            .rss_kb
            .map(|v| v.to_string())
            .unwrap_or_else(|| "na".to_string());
        let hwm_s = perf
            .peak_rss_kb
            .map(|v| v.to_string())
            .unwrap_or_else(|| "na".to_string());
        let cpu_s = perf
            .cpu_pct
            .map(|v| format!("{v:.1}%"))
            .unwrap_or_else(|| "na".to_string());
        let thr_s = perf
            .threads
            .map(|v| v.to_string())
            .unwrap_or_else(|| "na".to_string());
        let header = format!(
            "# cluster-plusd brake+nav probe ({clamped}s) uptime_ms={now_ms} rss_kb={rss_s} hwm_kb={hwm_s} cpu={cpu_s} threads={thr_s} perf=\"{}\"",
            perf.summary
        );
        let _ = self.logger.reset_brake_probe(&header);
        let header_json = serde_json::json!({
            "kind": "probe_header",
            "tMs": now_ms,
            "uptimeSec": (now_ms as f64) / 1000.0,
            "durationSec": clamped,
            "rssKb": perf.rss_kb,
            "vmHwmKb": perf.peak_rss_kb,
            "cpuPct": perf.cpu_pct,
            "threads": perf.threads,
            "perfSummary": perf.summary,
        });
        let _ = self.logger.append_brake_probe(&header_json.to_string());

        // Immediately subscribe Section 5 probe-only & optional groups and query current values.
        self.activate_section5_probe_subscriptions();
        (clamped, self.probe_path.clone())
    }

    fn activate_section5_probe_subscriptions(&mut self) {
        let (Some(cat), Some(tr)) = (self.catalog.clone(), self.transport.clone()) else {
            return;
        };
        self.subs.set_group(
            "probe_pos_can",
            true,
            "de.bmw.infotainment.navigation.PositioningCAN",
            "1",
            &["statusGpsPositionExtension"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "probe_positioning",
            true,
            "de.bmw.infotainment.navigation.positioning.Positioning",
            "Main_Instance",
            &["rawPositionData"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "probe_lane_slope",
            true,
            "de.bmw.chassis.VehicleModel",
            "1",
            &["LaneSlope"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_nav_status",
            true,
            "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
            "1",
            &["guidingState", "nextDestinationInfo"],
            &[],
            &cat,
            tr.as_ref(),
        );
        self.subs.set_group(
            "dyn_efficiencytainment",
            true,
            "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
            "1",
            &[
                "statusReasonPowerUpCombustionEngine",
                "statusPowerTrainSailing",
                "statusPowerRelativRecuperation",
            ],
            &[],
            &cat,
            tr.as_ref(),
        );

        // Fire one-shot getters for already-available Section 5 fields so static values are captured.
        const SECTION5_GETTERS: &[(&str, &str, &str)] = &[
            ("de.bmw.infotainment.KombiIF", "1", "statusHUDSelection"),
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
                "1",
                "statusPowerRelativRecuperation",
            ),
            (
                "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
                "1",
                "statusPowerRelativHybrid",
            ),
            (
                "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
                "1",
                "guidingState",
            ),
            (
                "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
                "1",
                "nextDestinationInfo",
            ),
        ];
        for &(iface_name, inst_name, field_name) in SECTION5_GETTERS {
            let (Ok(iface), Ok(inst_id), Ok(fdef)) = (
                cat.interface(iface_name),
                cat.instance_id(iface_name, inst_name),
                cat.field(iface_name, field_name),
            ) else {
                continue;
            };
            if !self.subs.available.contains(&(iface.service_id, inst_id)) {
                continue;
            }
            if let Some(ref getter) = fdef.getter {
                let _ = tr.send_request(
                    iface.service_id,
                    inst_id,
                    getter.id,
                    iface.major_version,
                    getter.reliable.unwrap_or(false),
                    true,
                    &[],
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_probe_raw_field(
        &mut self,
        iface: &str,
        instance_id: u16,
        field: &str,
        msg_id: u16,
        raw_payload: &[u8],
        decoded: Result<&SomeipValue, &str>,
        now_ms: u64,
    ) {
        if self.probe_raw_events >= MAX_PROBE_RAW_EVENTS {
            return;
        }
        let key = (iface.to_string(), field.to_string());
        if let Some((prev_bytes, prev_ms)) = self.probe_last_raw.get(&key) {
            if prev_bytes.as_slice() == raw_payload
                && now_ms.saturating_sub(*prev_ms) < PROBE_DUP_THROTTLE_MS
            {
                return;
            }
        }
        self.probe_last_raw
            .insert(key, (raw_payload.to_vec(), now_ms));
        self.probe_raw_events = self.probe_raw_events.saturating_add(1);

        let cap = raw_payload.len().min(512);
        let rec = match decoded {
            Ok(val) => serde_json::json!({
                "kind": "sec5_signal",
                "tMs": now_ms,
                "iface": iface,
                "inst": instance_id,
                "field": field,
                "msgId": msg_id,
                "len": raw_payload.len(),
                "rawHex": hex_upper(&raw_payload[..cap]),
                "val": someip_value_to_json(val),
            }),
            Err(err) => serde_json::json!({
                "kind": "sec5_signal",
                "tMs": now_ms,
                "iface": iface,
                "inst": instance_id,
                "field": field,
                "msgId": msg_id,
                "len": raw_payload.len(),
                "rawHex": hex_upper(&raw_payload[..cap]),
                "decodeErr": err,
            }),
        };
        let _ = self.logger.append_brake_probe(&rec.to_string());
    }

    fn record_probe_sample(&mut self, telemetry: &TelemetrySnapshot, now_ms: u64) -> bool {
        if self.probe_until_ms == 0 {
            return false;
        }
        if now_ms >= self.probe_until_ms {
            self.probe_until_ms = 0;
            self.probe_last_raw.clear();
            let _ = self.logger.append_brake_probe(&format!(
                "# probe finished lines={} raw_events={}",
                self.probe_lines, self.probe_raw_events
            ));
            return true;
        }
        if self.last_probe_log_ms > 0 && now_ms.saturating_sub(self.last_probe_log_ms) < 350 {
            return false;
        }
        self.last_probe_log_ms = now_ms;
        self.probe_lines = self.probe_lines.saturating_add(1);
        let rec = serde_json::json!({
            "tMs": now_ms,
            "spdKmh": telemetry.speed_kmh,
            "stage": telemetry.stage,
            "gear": telemetry.gear,
            "gLong": telemetry.g_long,
            "pedalPct": telemetry.pedal_pct,
            "hvKw": telemetry.hv_kw,
            "recupPct": telemetry.recup_pct,
            "brkSw": telemetry.driver_braking,
            "brakeBar": telemetry.brake_bar,
            "lead": {
                "active": telemetry.headway.active,
                "gapM": telemetry.headway.gap_m,
                "hwSec": telemetry.headway.headway_sec,
                "vehType": self.lead.veh_type(),
            },
            "dsc": telemetry.dsc_brake,
            "nav": {
                "summary": telemetry.nav.summary,
                "miniMap": telemetry.nav.mini_map_active,
                "reason": telemetry.nav.mini_map_reason,
                "hudSlots": telemetry.nav.hud_slots,
            },
        });
        let _ = self.logger.append_brake_probe(&rec.to_string());
        false
    }

    fn poll_uds_tick(&mut self, settings: &Settings, now_ms: u64) {
        // Expire timed-out inflight UDS request
        if let Some(inf) = self.uds_inflight.as_ref() {
            if now_ms.saturating_sub(inf.sent_ms) >= UDS_INFLIGHT_TIMEOUT_MS {
                let timed = self.uds_inflight.take().unwrap();
                if let Some(ref mut uds) = self.uds {
                    uds.record_miss(timed.ecu);
                }
                if matches!(timed.purpose, UdsPurpose::EgsOil) {
                    self.live.egs_fails = self.live.egs_fails.saturating_add(1);
                }
            }
        }

        let sleeping = self.sleep_guard.sleep_active(now_ms) || self.sleep_guard.uds_parked(now_ms);
        if sleeping {
            if !self.uds_queue.is_empty() {
                self.uds_queue.clear();
                self.sleep_guard.note_uds_held();
            }
            self.reading_uds = false;
            return;
        }
        if self.is_demo_active(settings) || !self.demand.any_active || !self.demand.uds_any {
            return;
        }

        // Self-healing SME & DSC silence recovery
        if let Some(ref mut uds) = self.uds {
            if uds.is_silent(ECU_SME) {
                if self.sme_silent_since_ms == 0 {
                    self.sme_silent_since_ms = now_ms;
                }
                let cd = if self.sme_answered { 5_000 } else { 25_000 };
                if !self.sleep_guard.car_locked()
                    && now_ms.saturating_sub(self.sme_silent_since_ms) >= cd
                {
                    uds.wake(Some(ECU_SME));
                    self.sme_silent_since_ms = 0;
                }
            } else {
                self.sme_silent_since_ms = 0;
            }
            if uds.is_silent(ECU_DSC) {
                if self.dsc.silent_since_ms == 0 {
                    self.dsc.silent_since_ms = now_ms;
                }
                let cd = if self.dsc.press_did.is_some() { 5_000 } else { 25_000 };
                if !self.sleep_guard.car_locked()
                    && now_ms.saturating_sub(self.dsc.silent_since_ms) >= cd
                {
                    uds.wake(Some(ECU_DSC));
                    self.dsc.silent_since_ms = 0;
                }
            } else {
                self.dsc.silent_since_ms = 0;
            }
        }

        // Probe step (350ms)
        if self.probe_until_ms > now_ms && now_ms.saturating_sub(self.last_probe_step_ms) >= 350 {
            self.last_probe_step_ms = now_ms;
            if !self.dsc.probed {
                if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xF150) {
                    self.enqueue_uds(req, UdsPurpose::DscF150, false);
                }
                if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDBE5) {
                    self.enqueue_uds(req, UdsPurpose::DscProbeE5, false);
                }
            } else if let Some(did) = self.dsc.press_did {
                if let Ok(req) = ReadDidRequest::single(ECU_DSC, did) {
                    self.enqueue_uds(req, UdsPurpose::DscPress(did), false);
                }
            }
            if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDBF5) {
                self.enqueue_uds(req, UdsPurpose::DscPedal, false);
            }
            if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDBF6) {
                self.enqueue_uds(req, UdsPurpose::DscRegen, false);
            }
        } else if self.demand.brake_uds && now_ms.saturating_sub(self.last_dsc_poll_ms) >= 260 {
            self.last_dsc_poll_ms = now_ms;
            let in_park = self.live.stage.as_deref() == Some("P");
            let on_throttle =
                self.live.pedal_pct.map(|p| p >= 4.0).unwrap_or(false) && !self.live.abs_active;
            if in_park || on_throttle {
                if self.dsc.caliper_bar.is_some() && self.dsc.caliper_bar != Some(0.0) {
                    self.dsc.caliper_bar = Some(0.0);
                    self.dsc.t_ms = now_ms;
                }
            } else if !self.dsc.press_unsupported {
                if !self.dsc.probed {
                    if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xF150) {
                        self.enqueue_uds(req, UdsPurpose::DscF150, false);
                    }
                    if let Ok(req) = ReadDidRequest::single(ECU_DSC, 0xDBE5) {
                        self.enqueue_uds(req, UdsPurpose::DscProbeE5, true);
                    }
                } else if let Some(did) = self.dsc.press_did {
                    if let Ok(req) = ReadDidRequest::single(ECU_DSC, did) {
                        self.enqueue_uds(req, UdsPurpose::DscPress(did), true);
                    }
                }
            }
        }

        // Fast SME HV V/I (420ms) + fallback DME fuel rate
        if now_ms.saturating_sub(self.last_fast_uds_ms) >= 420 {
            self.last_fast_uds_ms = now_ms;
            self.fast_uds_tick = self.fast_uds_tick.wrapping_add(1);
            let rpm = self.live.rpm.unwrap_or(0.0);
            let parked_idle = self.live.stage.as_deref() == Some("P")
                && rpm < 350.0
                && self.charging_raw.wire_plugged != Some(true)
                && self.charging_raw.lsc_status.as_deref() != Some("active");
            let sme_due = !parked_idle
                || self.live.uds_kw.is_none()
                || now_ms.saturating_sub(self.live.uds_kw_t) >= 2_500
                || self.fast_uds_tick.is_multiple_of(6);
            if sme_due && self.demand.hv_uds && !(self.ipc.active && self.ipc.kw.is_some()) {
                let need_v = self.live.uds_hv_v.is_none()
                    || now_ms.saturating_sub(self.live.uds_hv_v_t) >= 10_000;
                if need_v {
                    let idx = self.hv_v_pinned_idx.unwrap_or(0);
                    if let Some(c) = StandardDidTables::sme_hv_voltage().get(idx) {
                        if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                            self.enqueue_uds(req, UdsPurpose::SmeHvV(idx), true);
                        }
                    }
                }
                if let Some(c) = StandardDidTables::sme_hv_current().first() {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::SmeHvI, true);
                    }
                }
            }
            let inj_live = self.live.inj_volume_t > 0
                && now_ms.saturating_sub(self.live.inj_volume_t) < 3_000;
            if self.demand.fuel_uds
                && self.fast_uds_tick.is_multiple_of(2)
                && rpm >= 350.0
                && !inj_live
            {
                let idx = self.dme_fuel_pinned_idx.unwrap_or(0);
                if let Some(c) = StandardDidTables::dme_fuel_rate().get(idx) {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::DmeFuel(idx), false);
                    }
                }
            }
        }

        // Slow round-robin UDS (2500ms)
        if now_ms.saturating_sub(self.last_slow_uds_ms) >= 2_500 {
            self.last_slow_uds_ms = now_ms;
            self.slow_uds_tick = self.slow_uds_tick.wrapping_add(1);
            if self.demand.hv_uds && !(self.ipc.active && self.ipc.soc.is_some()) {
                if let Some(c) = StandardDidTables::sme_soc().first() {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::SmeSoc, false);
                    }
                }
                if self.live.batt_temp_c.is_none()
                    && !(self.ipc.active && self.ipc.batt_c.is_some())
                {
                    if let Some(c) = StandardDidTables::sme_cell_temp().first() {
                        if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                            self.enqueue_uds(req, UdsPurpose::SmeCellT, false);
                        }
                    }
                }
            }
            let rpm = self.live.rpm.unwrap_or(0.0);
            if rpm < 250.0 && self.live.dme_fuel_lh.is_some() {
                self.live.dme_fuel_lh = Some(0.0);
            } else if rpm >= 350.0 {
                if self.demand.fuel_uds && self.slow_uds_tick.is_multiple_of(4) {
                    let idx = self.dme_fuel_pinned_idx.unwrap_or(0);
                    if let Some(c) = StandardDidTables::dme_fuel_rate().get(idx) {
                        if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                            self.enqueue_uds(req, UdsPurpose::DmeFuel(idx), false);
                        }
                    }
                }
                if self.demand.oil_uds && self.live.oil_temp_c.is_none() {
                    if let Some(c) = StandardDidTables::dme_oil_temp().first() {
                        if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                            self.enqueue_uds(req, UdsPurpose::DmeOil, false);
                        }
                    }
                }
            }
            if self.demand.v12_uds && self.slow_uds_tick % 8 == 1 {
                let idx = self.dme_v12_pinned_idx.unwrap_or(0);
                if let Some(c) = StandardDidTables::dme_v12().get(idx) {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::DmeV12(idx), false);
                    }
                }
            }
            if self.demand.gbx_uds && self.slow_uds_tick.is_multiple_of(2) {
                if let Some(c) = StandardDidTables::egs_gearbox_oil().first() {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::EgsOil, false);
                    }
                }
            }
            if self.demand.iat_uds && self.slow_uds_tick % 6 == 4 {
                if let Some(c) = StandardDidTables::dme_iat().first() {
                    if let Ok(req) = ReadDidRequest::single(c.ecu, c.did) {
                        self.enqueue_uds(req, UdsPurpose::DmeIat, false);
                    }
                }
            }
        }

        self.pump_uds_queue(now_ms);
    }

    fn pump_uds_queue(&mut self, now_ms: u64) {
        if self.uds_inflight.is_some() {
            return;
        }
        let (Some(cat), Some(tr), Some(uds)) = (
            self.catalog.as_ref(),
            self.transport.as_ref(),
            self.uds.as_mut(),
        ) else {
            return;
        };
        if !uds.is_available() || !uds.can_send_at(now_ms) {
            return;
        }
        let sleep_active = self.sleep_guard.sleep_active(now_ms) || self.sleep_guard.uds_parked(now_ms);
        while let Some((req, purpose)) = self.uds_queue.pop_front() {
            match uds.send_read(cat, tr.as_ref(), &req, sleep_active, now_ms) {
                Ok(_sess) => {
                    self.uds_inflight = Some(InflightUds {
                        ecu: req.target(),
                        purpose,
                        sent_ms: now_ms,
                    });
                    return;
                }
                Err(crate::someip::uds::UdsError::SleepGuardActive) => {
                    self.sleep_guard.note_uds_held();
                    self.uds_queue.clear();
                    self.reading_uds = false;
                    return;
                }
                Err(crate::someip::uds::UdsError::EcuSilent(_)) => {
                    // Skip silent ECU and try next queued request
                    continue;
                }
                Err(_) => return,
            }
        }
    }

    // -----------------------------------------------------------------------
    // Public query & snapshot generation
    // -----------------------------------------------------------------------

    pub fn poll_driver_profile_change(&mut self) -> Option<String> {
        self.pending_profile_id.take()
    }

    pub fn detected_units(&self) -> DetectedCarUnits {
        decode_car_units(
            self.live.units_ext.as_ref(),
            self.live.units_bn.as_ref(),
            self.live.units_bc.as_ref(),
        )
    }

    pub fn is_demo_active(&self, settings: &Settings) -> bool {
        match settings.demo.as_str() {
            "phev" | "ice" | "bev" | "charging" => true,
            "off" => false,
            _ => self.last_real_signal_ms == 0 && !self.ipc.active,
        }
    }

    pub fn effective_lang(&self, settings: &Settings) -> String {
        if settings.language != "auto" {
            return settings.language.clone();
        }
        self.live
            .display_language
            .as_ref()
            .filter(|l| l.valid && !l.app_lang.is_empty())
            .map(|l| l.app_lang.clone())
            .unwrap_or_else(|| "en".to_string())
    }

    /// Tick transport events, cooperative IPC, nav RPCs, read-only UDS, and emit a complete
    /// `RenderSnapshot` ready for Phase N3 (`render`) and IPC Diagnostics.
    pub fn build_snapshot(&mut self, settings: &Settings, now_ms: u64) -> RenderSnapshot {
        self.drain_events(now_ms);
        self.scan_peer_ipc(now_ms);
        self.poll_nav_rpcs(now_ms);
        self.poll_uds_tick(settings, now_ms);

        let units = resolve_units(settings, &self.detected_units());
        let lang = self.effective_lang(settings);
        let probe_rem = if self.probe_until_ms > now_ms {
            (self.probe_until_ms - now_ms).div_ceil(1000) as u32
        } else {
            0
        };

        let call_ring_stale = matches!(self.call_state, 1 | 3)
            && self.call_state_changed_at > 0
            && now_ms.saturating_sub(self.call_state_changed_at) > 120_000;
        let eff_call = if call_ring_stale { 0 } else { self.call_state };
        let call_active = eff_call > 0;
        let call_hold = call_active
            || (self.call_ended_at > 0 && now_ms.saturating_sub(self.call_ended_at) < 2_000);

        let is_demo = self.is_demo_active(settings);
        let (mut telemetry, demo_spec, demo_fuel_lh, demo_inj_raw, demo_veh_type) = if is_demo {
            let sim_kind = match settings.demo.as_str() {
                "charging" => "charging",
                "bev" => "bev",
                "ice" => "ice",
                "phev" => "phev",
                _ => match settings.vehicle.as_str() {
                    "bev" => "bev",
                    "ice" => "ice",
                    _ => "phev",
                },
            };
            let (mut tel, spec, flh, inj) =
                self.demo_gen
                    .sample(sim_kind, now_ms, &mut self.media, &mut self.gearbox);
            tel.probe_remaining_sec = probe_rem;
            tel.probe_saved_path = Some(self.probe_path.clone());
            tel.reading_uds = self.reading_uds;
            tel.display_language = self.live.display_language.clone();
            tel.call_active = call_active;
            tel.call_hold_active = call_hold;
            tel.mdrive_active = self.live.mdrive_active;
            tel.mdrive_raw = self.live.mdrive_raw.clone();
            let dvt = if sim_kind == "charging" {
                "phev"
            } else {
                sim_kind
            };
            (tel, Some(spec), flh, inj, Some(dvt))
        } else {
            let tel = self.build_live_telemetry(settings, &units, now_ms, probe_rem, call_active, call_hold);
            (tel, None, self.live.dme_fuel_lh, self.live.inj_volume_raw, None)
        };

        // Evaluate vehicle profile & Tier-1 alerts
        let spec_ref = demo_spec.as_ref().unwrap_or(&self.live.vehicle_spec);
        let hints = ProfileEvalHints {
            spec: Some(spec_ref),
            has_ev: is_demo && demo_veh_type != Some("ice") || self.live.has_ev,
            has_fuel_tank: if is_demo {
                Some(demo_veh_type != Some("bev"))
            } else {
                self.live.has_fuel_tank
            },
            sme_answered: self.sme_answered || (is_demo && demo_veh_type != Some("ice")),
            demo_vehicle_type: demo_veh_type,
            hud_detected: if is_demo {
                Some(true)
            } else {
                self.live.hud_detected
            },
            hud_detect_source: if is_demo {
                Some("demo")
            } else {
                self.live.hud_detect_source.as_deref()
            },
        };
        let profile = self
            .profile
            .evaluate(&telemetry, settings, &units, now_ms, &hints);

        // Compute contextual engine oil warm-up countdown & turbo cool-down timer (100% local)
        telemetry.warmup = self.warmup.update(
            &WarmupInput {
                oil_temp_c: telemetry.oil_temp_c,
                coolant_temp_c: telemetry.coolant_temp_c,
                gearbox_oil_c: telemetry.gearbox_oil_c,
                rpm: telemetry.rpm,
                torque_nm: telemetry.torque_nm,
                boost_bar: telemetry.boost_bar,
                speed_kmh: telemetry.speed_kmh,
                engine_on: profile.engine_on,
                vehicle_type: &profile.vehicle_type,
                cold_oil_c: settings.cold_oil_c as f32,
            },
            now_ms,
        );

        // Compute instantaneous efficiency (EV km/kWh & Fuel L/100km + DFCO)
        let eff_sample = EfficiencySample {
            speed_kmh: telemetry.speed_kmh.map(f64::from).unwrap_or(0.0),
            rpm: telemetry.rpm.map(f64::from).unwrap_or(0.0),
            engine_on: profile.engine_on,
            hv_kw: telemetry.hv_kw.map(f64::from),
            dme_fuel_lh: demo_fuel_lh,
            inj_volume_raw: demo_inj_raw,
            bc_fuel_l_per_100km: self.live.bc_fuel_l100,
        };
        let efficiency = self.efficiency.update(&eff_sample, now_ms);

        // Refine live power breakdown (ICE battery charging vs regen)
        if !is_demo {
            let ice_chg = compute_ice_battery_charge(
                &mut self.ice_charge_state,
                telemetry.charging.plug_connected,
                telemetry.charging.active,
                profile.engine_on,
                telemetry.rpm.map(f64::from).unwrap_or(0.0),
                telemetry.driver_braking,
                telemetry.abs_active,
                telemetry.friction_g,
                telemetry.brake_bar,
                efficiency.is_dfco,
                telemetry.pure_regen,
                telemetry.speed_kmh.map(f64::from),
                telemetry.torque_nm.map(f64::from),
                telemetry.pedal_pct.map(f64::from),
                telemetry.recup_pct.map(f64::from).unwrap_or(0.0),
                telemetry.g_long.map(f64::from),
                telemetry.hv_kw.map(f64::from),
                now_ms,
            );
            let plug_chg = telemetry.charging.charge_kw;
            let total_chg = plug_chg.or(ice_chg);
            telemetry.charge_kw = total_chg.or(Some(0.0));
            telemetry.regen_kw = if total_chg.is_some() {
                Some(0.0)
            } else {
                telemetry
                    .hv_kw
                    .map(|k| if k < -0.05 { -k } else { 0.0 })
            };
        }

        // Evaluate v9 HUD Left-Side Occupation with 1.5s hold hysteresis
        let hud_left_occupied = self.hud_yield.evaluate(
            &settings.hud_left_yield,
            &telemetry.drive_mode,
            telemetry.program.as_deref(),
            now_ms,
        );

        // Record 350ms JSONL brake/nav probe samples while active; on expiry release probe-only groups immediately
        if self.record_probe_sample(&telemetry, now_ms) {
            self.sync_demand(settings, self.diag_visible, now_ms);
        }

        let perf = self.perf.sample(now_ms, false);

        RenderSnapshot {
            telemetry,
            profile,
            efficiency,
            units,
            lang,
            hud_left_occupied,
            preview_alerts: Vec::new(),
            preview_hud_nav_alert: None,
            alert_preview_rem_sec: 0,
            backdrop_cal: Default::default(),
            position_guide: String::new(),
            perf,
        }
    }

    fn build_live_telemetry(
        &mut self,
        settings: &Settings,
        units: &ResolvedUnits,
        now_ms: u64,
        probe_rem: u32,
        call_active: bool,
        call_hold: bool,
    ) -> TelemetrySnapshot {
        let speed_kmh = self.live.speed_kmh;
        let rpm = self.live.rpm.unwrap_or(0.0);
        let is_moving_fast_kw = self.live.stage.as_deref() != Some("P")
            && speed_kmh.map(|s| s >= 1.5).unwrap_or(false)
            && rpm < 350.0;
        let fast_kw_val = if is_moving_fast_kw {
            self.fast_kw.now(now_ms)
        } else {
            None
        };
        let hv_kw = if self.ipc.active && self.ipc.kw.is_some() {
            self.ipc.kw
        } else if fast_kw_val.is_some() {
            fast_kw_val
        } else if self.live.uds_kw.is_some()
            && now_ms.saturating_sub(self.live.uds_kw_t) < UDS_KW_KEEP_MS
        {
            self.live.uds_kw
        } else {
            None
        };
        let soc = if self.ipc.active && self.ipc.soc.is_some() {
            self.ipc.soc
        } else {
            self.live.uds_soc.or(self.live.someip_soc_pct)
        };
        let batt_temp_c = self
            .live
            .batt_temp_c
            .or_else(|| self.ipc.active.then_some(self.ipc.batt_c).flatten())
            .or(self.live.uds_batt_c);
        let mdrive_p = self
            .live
            .mdrive_program
            .as_deref()
            .filter(|&p| p != "D");
        let secure_p = self
            .live
            .gbx_secure_program
            .as_deref()
            .filter(|&p| p != "D");
        let program = mdrive_p
            .or(secure_p)
            .or(self.live.program.as_deref())
            .or(self.live.mdrive_program.as_deref())
            .or(self.live.gbx_secure_program.as_deref())
            .unwrap_or("D")
            .to_string();
        let gear = self.live.gear.or(self.live.guessed_gear);

        let dsc_fresh = self.dsc.caliper_bar.is_some()
            && (now_ms.saturating_sub(self.dsc.t_ms) < 4_000 || self.dsc.caliper_bar == Some(0.0));
        let on_throttle = self.live.pedal_pct.map(|p| p >= 4.0).unwrap_or(false)
            && !self.live.abs_active
            && self.live.driver_braking != Some(true);
        let brake_bar: Option<f64> = if on_throttle {
            Some(0.0)
        } else if self.ipc.active && self.ipc.brake_bar.is_some() {
            self.ipc.brake_bar
        } else if dsc_fresh {
            self.dsc.caliper_bar.map(f64::from)
        } else {
            None
        };
        let recup_pct = if self.live.recup_needle_pct.is_some()
            && now_ms.saturating_sub(self.live.needle_t) < 2_500
        {
            self.live.recup_needle_pct.unwrap_or(0.0)
        } else {
            0.0
        };
        let fb = compute_friction_brake(&FrictionBrakeInput {
            speed_kmh,
            rpm,
            gear,
            hv_kw,
            recup_pct,
            g_long: self.live.g_long,
            pedal_pct: self.live.pedal_pct,
            driver_braking: self.live.driver_braking,
            abs_active: self.live.abs_active,
            torque_nm: self.live.torque_nm,
            mass_kg: self.live.mass_kg,
            brake_bar,
        });

        let (nav_snap, nav_bundle) = if self.demand.nav || self.demand.hud_alerts {
            self.nav.snapshot(now_ms)
        } else {
            (NavSnapshot::default(), Default::default())
        };
        let hazards = if self.demand.hud_alerts {
            self.hud_alerts.snapshot(
                now_ms,
                &settings.hud_nav_alerts,
                units,
                Some(&nav_bundle),
            )
        } else {
            HudAlertsSnapshot::default()
        };

        let charging = self.charging_raw.compute(
            speed_kmh.map(|v| v as f32),
            rpm as f32,
            hv_kw.map(|v| v as f32),
            soc.map(|v| v as f32),
            self.live.stage.as_deref(),
            self.live.car_clock_offset_min,
            now_ms,
        );

        let hv_volts = if self.live.uds_hv_v.is_some()
            && now_ms.saturating_sub(self.live.uds_hv_v_t) < 35_000
        {
            self.live.uds_hv_v
        } else if self.live.lsc_volts.is_some()
            && now_ms.saturating_sub(self.live.lsc_volts_t) < 120_000
        {
            self.live.lsc_volts
        } else {
            None
        };

        let sport_fresh =
            self.live.sport_pt_t > 0 && now_ms.saturating_sub(self.live.sport_pt_t) < 3_500;
        let bds_em_fresh =
            self.live.bds_emotor_t > 0 && now_ms.saturating_sub(self.live.bds_emotor_t) < 4_000;
        let eng_fresh =
            self.live.gbx_eng_t > 0 && now_ms.saturating_sub(self.live.gbx_eng_t) < 4_000;
        let live_em_rpm = if sport_fresh && self.live.sport_emotor_rpm.is_some() {
            self.live.sport_emotor_rpm
        } else if bds_em_fresh {
            self.live.bds_emotor_rpm
        } else {
            None
        };
        let (gbx_snap, peak_g) = self.gearbox.update(
            &GearboxInput {
                gear,
                stage: self.live.stage.as_deref(),
                speed_kmh: speed_kmh.unwrap_or(0.0),
                ice_rpm: rpm,
                emotor_rpm: live_em_rpm,
                torque_nm: self.live.torque_nm,
                emotor_torque_nm: bds_em_fresh.then_some(self.live.bds_emotor_torque_nm).flatten(),
                sport_torque_nm: sport_fresh.then_some(self.live.sport_torque_nm).flatten(),
                hv_kw,
                engagement: eng_fresh.then_some(self.live.gbx_engagement).flatten(),
                hw_shift: self.live.gbx_hw_shift.as_ref(),
                sailing: self.live.sailing,
                g_lat: self.live.g_lat.unwrap_or(0.0),
                g_long: self.live.g_long.unwrap_or(0.0),
            },
            now_ms,
        );
        let regen_recovery_pct = self.regen.update(
            hv_kw,
            f64::from(fb.friction_kw),
            speed_kmh,
            self.live.stage.as_deref(),
            now_ms,
        );

        let gearbox_oil_c = if self.live.gearbox_oil_egs_c.is_some()
            && now_ms.saturating_sub(self.live.gearbox_oil_egs_t) < 20_000
        {
            self.live.gearbox_oil_egs_c
        } else if self.live.gearbox_oil_bds_c.is_some()
            && (self.live.bds_gbx_moved
                || self.live.egs_fails >= 3
                || self.live.gearbox_oil_egs_c.is_none())
        {
            self.live.gearbox_oil_bds_c
        } else {
            self.live.gearbox_oil_egs_c.or(self.live.gearbox_oil_c)
        };

        let ev_power_kw = hv_kw.map(|k| if k > 0.05 { k as f32 } else { 0.0 });
        let ice_power_kw = if rpm >= 350.0 {
            if let Some(tq) = self.live.torque_nm.filter(|&t| t > 0.0) {
                Some(((tq * rpm) / 9549.3) as f32)
            } else if sport_fresh {
                self.live
                    .sport_power_kw
                    .map(|p| (p - hv_kw.unwrap_or(0.0).max(0.0)).max(0.0) as f32)
            } else {
                Some(0.0)
            }
        } else {
            Some(0.0)
        };

        let mut uds_stats = self
            .uds
            .as_ref()
            .map(ReadOnlyUdsClient::stats)
            .unwrap_or_default();
        uds_stats.ipc_active = self.ipc.active;

        let dsc_diag = Some(DscBrakeDiag {
            sgbd: self.dsc.sgbd.clone(),
            did: self.dsc.press_did.map(|d| format!("{d:04X}")),
            caliper_bar: self.dsc.caliper_bar,
            k1_bar: self.dsc.k1_bar,
            k2_bar: self.dsc.k2_bar,
            ch4_bar: self.dsc.ch4_bar,
            ch8_bar: self.dsc.ch8_bar,
            weg_ist_mm: self.dsc.weg_ist_mm,
            weg_leer_mm: self.dsc.weg_leer_mm,
            regen_ist_nm: self.dsc.regen_ist_nm,
            nrc: self.dsc.nrc.clone(),
        });

        let trip_dist_km = self.live.bc_trip_dist_km.or_else(|| {
            self.live.raw_way_passed.map(|wp| {
                let in_miles = self.detected_units().dist_unit.as_deref() == Some("mi")
                    || units.dist_unit == "mi";
                if in_miles { wp * KM_PER_MI } else { wp }
            })
        }).or(self.live.trip_dist_km);

        let acc_raw = self.hud_yield.acc_raw_summary();

        TelemetrySnapshot {
            speed_kmh: speed_kmh.map(|v| v as f32),
            rpm: self.live.rpm.map(|v| v as f32),
            hv_kw: hv_kw.map(|v| v as f32),
            ev_power_kw,
            ice_power_kw,
            regen_kw: hv_kw.map(|k| if k < -0.05 { (-k) as f32 } else { 0.0 }),
            charge_kw: charging.charge_kw,
            recuperation_48v_pct: (recup_pct > 0.0).then_some(recup_pct.min(100.0) as f32),
            recuperation_12v_pct: self.live.recup_12v_pct,
            soc: soc.map(|v| v as f32),
            soc_12v: self.live.soc_12v,
            v12: self.live.v12.map(|v| v as f32).or(self.live.ibs_v12),
            hv_volts: hv_volts.map(|v| v as f32),
            batt_temp_c: batt_temp_c.map(|v| v as f32),
            oil_temp_c: self.live.oil_temp_c.map(|v| v as f32),
            coolant_temp_c: self.live.coolant_temp_c.map(|v| v as f32),
            gearbox_oil_c: gearbox_oil_c.map(|v| v as f32),
            iat_c: self.live.iat_c.map(|v| v as f32),
            ambient_c: self.live.ambient_c.map(|v| v as f32),
            cabin_temp_c: self.live.cabin_temp_c,
            cabin_hvac_mode: self.hvac.resolve_mode(self.live.cabin_temp_c),
            boost_bar: self.live.boost_bar.map(|v| v as f32),
            torque_nm: self.live.torque_nm.map(|v| v as f32),
            pedal_pct: self.live.pedal_pct.map(|v| v as f32),
            stage: self.live.stage.clone(),
            program: Some(program),
            gear,
            bmw_showing_gear: self.live.bmw_showing_gear,
            drive_mode: self
                .live
                .drive_mode
                .clone()
                .unwrap_or_else(|| "comfort".to_string()),
            drive_mode_raw: self.live.drive_mode_raw.clone(),
            acc_display_active: self.hud_yield.cluster_acc_active(),
            acc_raw: (!acc_raw.is_empty()).then_some(acc_raw),
            mdrive_active: self.live.mdrive_active,
            mdrive_raw: self.live.mdrive_raw.clone(),
            friction_g: fb.friction_g,
            friction_kw: Some(fb.friction_kw),
            brake_bar: brake_bar.map(|v| v as f32),
            brake_hold: fb.brake_hold,
            pure_regen: fb.pure_regen,
            abs_active: fb.abs_active,
            driver_braking: self.live.driver_braking,
            recup_pct: (recup_pct > 0.0).then_some(recup_pct as f32),
            g_lat: self.live.g_lat.map(|v| v as f32),
            g_long: self.live.g_long.map(|v| v as f32),
            peak_g: Some(peak_g),
            road_grip_mu: self.live.road_grip_mu,
            xdrive_front_pct: self.live.xdrive_front_pct,
            sailing: self.live.sailing,
            ice_start_reason: self.live.ice_start_reason.clone(),
            op_mode_hybrid: self.live.op_mode_hybrid.clone(),
            regen_recovery_pct,
            avg_ev_km_per_kwh: self
                .live
                .rl_avg_ev_km_per_kwh
                .or(self.live.bc_ev_km_per_kwh)
                .map(|v| v as f32),
            avg_fuel_l100: self
                .live
                .rl_avg_fuel_l100
                .or(self.live.bc_fuel_l100)
                .map(|v| v as f32),
            erange_km: (self.ipc.active.then_some(self.ipc.erange_km).flatten())
                .or(self.live.erange_km)
                .map(|v| v as f32),
            frange_km: (self.ipc.active.then_some(self.ipc.frange_km).flatten())
                .or(self.live.frange_km)
                .map(|v| v as f32),
            trip_dist_km: trip_dist_km.map(|v| v as f32),
            trip_minutes: self
                .live
                .rl_trip_minutes
                .or(self.live.trip_minutes)
                .map(|v| v as f32),
            bc_avg_speed_kmh: self
                .live
                .rl_avg_speed_kmh
                .or(self.live.bc_avg_speed_kmh)
                .map(|v| v as f32),
            bc_coasting_km: self.live.bc_coasting_km.map(|v| v as f32),
            bc_edrive_km: self.live.bc_edrive_km.map(|v| v as f32),
            bc_reset_label: self.live.bc_reset_label.clone(),
            bc_raw_diag: self.live.bc_raw_diag.clone(),
            local_clock_offset_min: self.live.car_clock_offset_min,
            car_clock_source: self.live.car_clock_source.clone(),
            sleep_active: self.sleep_guard.sleep_active(now_ms),
            car_condition: self.sleep_guard.car_condition(),
            hu_off: self.sleep_guard.hu_off(),
            call_active,
            call_hold_active: call_hold,
            demo: false,
            reading_uds: self.reading_uds,
            probe_remaining_sec: probe_rem,
            probe_saved_path: Some(self.probe_path.clone()),
            display_language: self.live.display_language.clone(),
            gearbox: gbx_snap,
            tpms: self.live.tpms.clone(),
            charging,
            media: self.media.snapshot(now_ms, false),
            headway: self.lead.snapshot(speed_kmh.map(|v| v as f32), now_ms),
            nav: nav_snap,
            hazards,
            dsc_brake: dsc_diag,
            uds_stats,
            warmup: Default::default(),
        }
    }

    pub fn stop(&mut self) {
        if let Some(tr) = self.transport.clone() {
            if let Some(ref mut uds) = self.uds {
                let _ = uds.detach(tr.as_ref());
            }
            self.subs.release_all(tr.as_ref());
            tr.shutdown();
        }
        self.active_mp_sub_inst = None;
        self.uds_queue.clear();
        self.uds_inflight = None;
        self.reading_uds = false;
        self.probe_until_ms = 0;
        self.probe_last_raw.clear();
        let _ = &self.data_dir;
    }

    /// Expose whether a dynamic group key is currently subscribed (useful in demand tests).
    pub fn is_sub_group_active(&self, key: &str) -> bool {
        self.subs.is_group_active(key)
    }

    /// Expose the active TASU service ID for tests.
    pub fn tasu_interface_name() -> &'static str {
        TASU_INTERFACE
    }
}
