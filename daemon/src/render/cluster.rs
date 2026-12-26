//! Cluster `0x203` panel overlays, `0x100` Map-Only overlays, KOMBI4 keepout geometry,
//! and slot conflict inspection (100% pixel/keepout parity with Cluster+ v0.10.9).

use std::fs;
use std::path::Path;

use crate::config::Settings;
use crate::render::canvas::{Canvas, Rgba, TextAlign};
use crate::render::font::{FontEngine, FontStyle};
use crate::render::i18n::{tr, tr1};
use crate::render::units_fmt::{
    bolt_width, draw_lightning_bolt, format_ev_eff, format_fuel_eff, format_power_kw, format_press,
    format_temp, FormattedEff,
};
use crate::types::{
    DomainAlert, EfficiencySnapshot, ResolvedUnits, TelemetrySnapshot, VehicleProfileSnapshot,
    WarmupCooldownSnapshot,
};

pub const DEFAULT_CONF_DIR: &str = "/var/opt/cluster-render";
pub const ICE_CHARGE_MAX_KW: f32 = 15.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

// ---------------------------------------------------------------------------
// Calibrated 1920x720 G30 KOMBI4 & 800x480 HUD keep-out geometry (shared/visible.js)
// ---------------------------------------------------------------------------

pub const HOOD_PROFILE: &[(i32, i32)] = &[
    (0, 273),
    (100, 138),
    (200, 85),
    (300, 57),
    (400, 36),
    (500, 21),
    (600, 18),
    (700, 12),
    (800, 3),
    (900, 2),
    (1000, 1),
    (1100, 2),
    (1200, 5),
    (1300, 10),
    (1400, 19),
    (1500, 37),
    (1600, 67),
    (1700, 84),
    (1800, 128),
    (1900, 196),
    (1920, 240),
];

pub const LANE_CENTERING: [i32; 4] = [108, 120, 190, 220];
pub const BRAKE_ABS_DSC: [i32; 4] = [10, 220, 195, 405];
pub const AUTO_HOLD_PARK: [i32; 4] = [1748, 144, 1916, 265];
pub const STEERING_FAULT: [i32; 4] = [1810, 260, 1910, 340];
pub const MIDDLE_RIGHT_ICONS: [i32; 4] = [1805, 340, 1920, 425];
pub const SPEED_NEEDLE_FAN: [i32; 4] = [180, 120, 386, 636];
pub const MAIN_SPEED_DIGITS: [i32; 4] = [420, 340, 620, 428];
pub const TRAFFIC_LIGHT_SIGN: [i32; 4] = [495, 536, 580, 672];
pub const CENTER_MAP: [i32; 4] = [660, 120, 1200, 585];
pub const MEDIA_WIDGET: [i32; 4] = [1180, 170, 1685, 582];
pub const BLACK_BOX: [i32; 4] = [1406, 342, 1597, 419];
pub const MASTER_WARN_TRIANGLE: [i32; 4] = [1228, 586, 1274, 634];
pub const POWER_PCT_LABEL: [i32; 4] = [1462, 604, 1578, 627];
pub const BOTTOM_BRACKET_LINE: [i32; 4] = [1210, 640, 1605, 648];
pub const FUEL_GAUGE_LOWER_LEFT: [i32; 4] = [6, 418, 210, 642];
pub const FUEL_RANGE_CLOCK: [i32; 4] = [126, 650, 480, 716];
pub const BELT: [i32; 4] = [587, 663, 626, 700];
pub const REAR_BELTS_AIRBAG: [i32; 4] = [505, 648, 760, 716];
pub const GEAR_WIN: [i32; 4] = [1380, 656, 1460, 720];
pub const DRIVE_MODE_STOCK_D: [i32; 4] = [1230, 652, 1460, 714];
pub const AMBIENT_TEMP: [i32; 4] = [1540, 652, 1668, 712];
pub const SOC_GAUGE_LOWER_RIGHT: [i32; 4] = [1782, 415, 1916, 642];
pub const EV_RANGE: [i32; 4] = [1680, 650, 1814, 714];

pub const ALL_PANEL_KEEPOUTS: &[(&str, [i32; 4])] = &[
    ("LANE_CENTERING", LANE_CENTERING),
    ("BRAKE_ABS_DSC", BRAKE_ABS_DSC),
    ("AUTO_HOLD_PARK", AUTO_HOLD_PARK),
    ("STEERING_FAULT", STEERING_FAULT),
    ("MIDDLE_RIGHT_ICONS", MIDDLE_RIGHT_ICONS),
    ("SPEED_NEEDLE_FAN", SPEED_NEEDLE_FAN),
    ("MAIN_SPEED_DIGITS", MAIN_SPEED_DIGITS),
    ("TRAFFIC_LIGHT_SIGN", TRAFFIC_LIGHT_SIGN),
    ("CENTER_MAP", CENTER_MAP),
    ("MEDIA_WIDGET", MEDIA_WIDGET),
    ("BLACK_BOX", BLACK_BOX),
    ("MASTER_WARN_TRIANGLE", MASTER_WARN_TRIANGLE),
    ("POWER_PCT_LABEL", POWER_PCT_LABEL),
    ("BOTTOM_BRACKET_LINE", BOTTOM_BRACKET_LINE),
    ("FUEL_GAUGE_LOWER_LEFT", FUEL_GAUGE_LOWER_LEFT),
    ("FUEL_RANGE_CLOCK", FUEL_RANGE_CLOCK),
    ("BELT", BELT),
    ("REAR_BELTS_AIRBAG", REAR_BELTS_AIRBAG),
    ("DRIVE_MODE_STOCK_D", DRIVE_MODE_STOCK_D),
    ("GEAR_WIN", GEAR_WIN),
    ("AMBIENT_TEMP", AMBIENT_TEMP),
    ("SOC_GAUGE_LOWER_RIGHT", SOC_GAUGE_LOWER_RIGHT),
    ("EV_RANGE", EV_RANGE),
];

pub fn hood_y(x: f32) -> f32 {
    for win in HOOD_PROFILE.windows(2) {
        let (x0, y0) = (win[0].0 as f32, win[0].1 as f32);
        let (x1, y1) = (win[1].0 as f32, win[1].1 as f32);
        if x <= x0 {
            return y0;
        }
        if x <= x1 {
            let frac = (x - x0) / (x1 - x0);
            return y0 + (y1 - y0) * frac;
        }
    }
    HOOD_PROFILE.last().map_or(240.0, |p| p.1 as f32)
}

#[inline]
pub fn in_box(x: i32, y: i32, b: [i32; 4]) -> bool {
    x >= b[0] && x < b[2] && y >= b[1] && y < b[3]
}

// ---------------------------------------------------------------------------
// Cluster Panel Layer Base Rectangles
// ---------------------------------------------------------------------------

pub const BELOW_SPEED_BASE: LayerRect = LayerRect { x: 392, y: 445, w: 214, h: 84 };
pub const BELOW_SPEED_SPORT_ACC_BASE: LayerRect = LayerRect { x: 408, y: 236, w: 214, h: 84 };
pub const GEAR_D_BASE: LayerRect = LayerRect { x: 1461, y: 650, w: 26, h: 56 };
pub const CABIN_TEMP_BASE: LayerRect = LayerRect { x: 1488, y: 654, w: 51, h: 50 };
pub const CABIN_TEMP_X_METRIC_PHEV: i32 = 1170;
pub const CABIN_TEMP_X_ICE: i32 = 1712;
pub const BRAKE_RAIL_BASE: LayerRect = LayerRect { x: 1280, y: 609, w: 296, h: 31 };
pub const BRAKE_RAIL_ICE_BASE: LayerRect = LayerRect { x: 1226, y: 607, w: 296, h: 31 };
pub const BRAKE_RAIL_ICE_ACTIVE_W: u32 = 174;
pub const CORNER_LEFT_BASE: LayerRect = LayerRect { x: 8, y: 643, w: 116, h: 66 };
pub const CORNER_RIGHT_BASE: LayerRect = LayerRect { x: 1816, y: 646, w: 98, h: 66 };
pub const HV_SOC_GAUGE_BASE: LayerRect = LayerRect { x: 1796, y: 452, w: 92, h: 56 };
pub const HV_SOC_GAUGE_BEV_BASE: LayerRect = LayerRect { x: 48, y: 452, w: 92, h: 56 };
pub const TEMP_GAUGE_BASE: LayerRect = LayerRect { x: 1788, y: 456, w: 104, h: 60 };
pub const RIGHT_WIDGET_BASE: LayerRect = LayerRect { x: 1244, y: 88, w: 536, h: 520 };

// Slot 0x100 Map-Only Overlays (1088x480)
pub const MAP_SPEED_RECT: LayerRect = LayerRect { x: 16, y: 325, w: 204, h: 84 };
pub const MAP_LEFT_RECT: LayerRect = LayerRect { x: 186, y: 380, w: 182, h: 68 };
pub const MAP_RIGHT_RECT: LayerRect = LayerRect { x: 680, y: 374, w: 228, h: 74 };

// ---------------------------------------------------------------------------
// Shared Colors & Theme Palette
// ---------------------------------------------------------------------------

pub mod col {
    use crate::render::canvas::Rgba;

    pub const CLEAR: Rgba = Rgba::new(0, 0, 0, 0);
    pub const OUTLINE: Rgba = Rgba::new(2, 6, 12, 242);
    pub const WHITE: Rgba = Rgba::rgb(242, 245, 250);
    pub const CYAN: Rgba = Rgba::rgb(56, 199, 255);
    pub const ICY_BLUE: Rgba = Rgba::rgb(91, 200, 255);
    pub const SOFT_BLUE: Rgba = Rgba::rgb(158, 197, 235);
    pub const TAG_BLUE: Rgba = Rgba::rgb(127, 184, 240);
    pub const TAG_GRAY: Rgba = Rgba::rgb(180, 188, 198);
    pub const NEUTRAL_VAL: Rgba = Rgba::rgb(212, 220, 228);
    pub const MEDIA_SUB: Rgba = Rgba::rgb(203, 210, 220);
    pub const MEDIA_TIME: Rgba = Rgba::rgb(212, 219, 228);
    pub const AMBER: Rgba = Rgba::rgb(255, 179, 71);
    pub const ORANGE: Rgba = Rgba::rgb(249, 115, 22);
    pub const RED: Rgba = Rgba::rgb(239, 68, 68);
    pub const GREEN: Rgba = Rgba::rgb(52, 211, 153);
    pub const DIM: Rgba = Rgba::rgb(158, 197, 235);
    pub const RAIL_DIM: Rgba = Rgba::new(58, 62, 70, 125);
    pub const MAP_RAIL_DIM: Rgba = Rgba::new(48, 52, 60, 185);
    pub const PROG_TRACK: Rgba = Rgba::new(50, 54, 62, 180);
    pub const DIVIDER: Rgba = Rgba::new(112, 118, 128, 105);
    pub const SUB_DIVIDER: Rgba = Rgba::new(92, 98, 108, 75);
    pub const CARD_BG: Rgba = Rgba::new(20, 23, 28, 224);
    pub const CARD_RIM: Rgba = Rgba::new(98, 106, 116, 155);
    pub const BAR_TRACK: Rgba = Rgba::new(28, 32, 38, 225);
    pub const POS_GUIDE_DASH: Rgba = Rgba::new(62, 192, 255, 235);
}

#[derive(Debug, Clone, Copy)]
pub struct ClusterThemePalette {
    pub is_crimson: bool,
    pub prog_fill: Rgba,
    pub glow_rgb: [u8; 3],
    pub ev_power_accent: Rgba,
    pub sport_accent: Rgba,
}

pub fn cluster_theme_palette(drive_mode: &str, vehicle_type: &str) -> ClusterThemePalette {
    let dm = drive_mode.to_ascii_lowercase();
    let vt = vehicle_type.to_ascii_lowercase();
    let is_crimson = if dm == "sport" {
        true
    } else if dm == "eco" {
        false
    } else {
        vt == "ice"
    };
    if is_crimson {
        ClusterThemePalette {
            is_crimson: true,
            prog_fill: Rgba::new(238, 74, 58, 255),
            glow_rgb: [235, 62, 48],
            ev_power_accent: Rgba::rgb(255, 107, 74),
            sport_accent: Rgba::rgb(255, 90, 60),
        }
    } else {
        ClusterThemePalette {
            is_crimson: false,
            prog_fill: Rgba::new(69, 214, 255, 255),
            glow_rgb: [56, 178, 246],
            ev_power_accent: col::CYAN,
            sport_accent: col::AMBER,
        }
    }
}

pub fn cabin_hvac_palette(hvac_mode: Option<&str>) -> (Rgba, Rgba) {
    match hvac_mode.unwrap_or("") {
        "cooling" => (Rgba::rgb(91, 200, 255), Rgba::rgb(127, 184, 230)),
        "heating" => (Rgba::rgb(255, 159, 67), Rgba::rgb(217, 146, 78)),
        _ => (col::WHITE, Rgba::rgb(154, 166, 182)),
    }
}

pub fn resolve_cabin_temp_x(
    vehicle_type: &str,
    car_temp_unit: &str,
    temp_unit: &str,
    m_cluster_safe: bool,
) -> i32 {
    let stock_unit = if car_temp_unit == "C" || car_temp_unit == "F" {
        car_temp_unit
    } else {
        temp_unit
    };
    let is_metric = stock_unit == "C";
    if vehicle_type == "bev" {
        if m_cluster_safe {
            CABIN_TEMP_X_METRIC_PHEV
        } else {
            CABIN_TEMP_X_ICE
        }
    } else if vehicle_type == "phev" {
        if is_metric || m_cluster_safe {
            CABIN_TEMP_X_METRIC_PHEV
        } else {
            CABIN_TEMP_BASE.x
        }
    } else {
        CABIN_TEMP_X_ICE
    }
}

#[derive(Debug, Clone)]
pub struct SlotConfigStatus {
    pub safe: bool,
    pub conflict_slot: bool,
    pub panel_slot: String,
    pub scene_id: String,
}

pub fn inspect_cluster_slot_config(conf_dir: &Path) -> SlotConfigStatus {
    let mut panel_slot: Option<String> = None;
    let mut scene_id: Option<String> = None;
    for name in ["cluster-render.conf", "cluster-render.local.conf"] {
        let p = conf_dir.join(name);
        let Ok(txt) = fs::read_to_string(&p) else {
            continue;
        };
        for raw_line in txt.lines() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if let Some((k, v)) = line.split_once('=') {
                let key = k.trim();
                let val = v.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
                if key == "panel_slot" && !val.is_empty() {
                    panel_slot = Some(val);
                } else if key == "panel_scene_id" && !val.is_empty() {
                    scene_id = Some(val);
                }
            }
        }
    }
    let resolved = panel_slot.clone().unwrap_or_else(|| "0x203".to_string());
    let conflict = resolved == "0x202" || resolved == "0x201";
    let safe = resolved == "0x203" && !conflict;
    SlotConfigStatus {
        safe,
        conflict_slot: conflict,
        panel_slot: panel_slot.unwrap_or_else(|| "0x203 (default)".to_string()),
        scene_id: scene_id.unwrap_or_else(|| "0x010004f8".to_string()),
    }
}

pub fn resolve_temp_gauge_mode<'a>(setting: &'a str, vehicle_type: &str) -> &'a str {
    if setting == "off" || vehicle_type == "phev" {
        return "off";
    }
    if setting == "auto" {
        return if vehicle_type == "bev" { "batt" } else { "coolant" };
    }
    if vehicle_type == "bev" {
        if setting == "batt" { "batt" } else { "off" }
    } else if setting == "oil" || setting == "coolant" {
        setting
    } else {
        "off"
    }
}

pub fn resolve_corner_left_mode<'a>(
    setting: &'a str,
    profile: &VehicleProfileSnapshot,
    t: &TelemetrySnapshot,
    temp_gauge_mode: &str,
) -> &'a str {
    if setting == "off" {
        return "off";
    }
    let vt = profile.vehicle_type.as_str();
    if setting != "auto" {
        if vt == "bev" && setting != "soc12" {
            return "soc12";
        }
        return setting;
    }
    if vt == "bev" {
        if t.soc_12v.is_some() {
            "soc12"
        } else if t.v12.is_some() {
            "v12"
        } else {
            "soc12"
        }
    } else if vt == "ice" {
        if temp_gauge_mode == "coolant" {
            if !profile.manual_gearbox && t.gearbox_oil_c.is_some() {
                "oil_gbx"
            } else {
                "oil"
            }
        } else {
            "oil_cool"
        }
    } else {
        "oil_cool"
    }
}

pub fn resolve_corner_right_mode<'a>(
    setting: &'a str,
    profile: &VehicleProfileSnapshot,
    t: &TelemetrySnapshot,
    hv_soc_gauge_on: bool,
) -> &'a str {
    if setting == "off" {
        return "off";
    }
    let vt = profile.vehicle_type.as_str();
    if setting != "auto" {
        return setting;
    }
    if vt == "bev" {
        return if t.hv_volts.is_some() { "hv_volts" } else { "off" };
    }
    if t.soc_12v.is_some() {
        "soc12"
    } else if t.v12.is_some() {
        "v12"
    } else if vt == "phev" {
        if !hv_soc_gauge_on {
            "soc"
        } else if t.batt_temp_c.is_some() {
            "batt"
        } else {
            "soc12"
        }
    } else {
        "iat"
    }
}

pub fn resolve_brake_indicator_mode<'a>(setting: &'a str, vehicle_type: &str) -> &'a str {
    match setting {
        "off" | "bar_num" | "bar_only" => setting,
        _ => {
            if vehicle_type == "ice" {
                "off"
            } else {
                "bar_num"
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct HeroBundle {
    pub hero: FormattedEff,
    pub hero_col: Rgba,
    pub hero_unit_col: Rgba,
    pub sub_text: String,
    pub sub_col: Rgba,
    pub sub_bolt: bool,
}

pub fn build_hero_bundle(
    t: &TelemetrySnapshot,
    eff: &EfficiencySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    lang: &str,
    theme: ClusterThemePalette,
) -> HeroBundle {
    if t.charging.active {
        let has_kw = t.charging.charge_kw.filter(|v| v.is_finite());
        let hero = FormattedEff {
            value: has_kw.map_or_else(|| "--".to_string(), |kw| format!("+{kw:.1}")),
            unit: "kW".to_string(),
            bolt: has_kw.is_some(),
        };
        let sub_text = if let Some(amps) = t.charging.max_amps.filter(|v| v.is_finite() && *v > 0.0) {
            tr1(lang, "ov.chargingAmps", "CHARGING {0}A", &format!("{}", amps.round() as i32))
        } else {
            tr(lang, "ov.charging", "CHARGING").to_string()
        };
        return HeroBundle {
            hero,
            hero_col: col::CYAN,
            hero_unit_col: col::TAG_GRAY,
            sub_text,
            sub_col: col::TAG_GRAY,
            sub_bolt: false,
        };
    }

    let hero = if profile.is_ev {
        format_ev_eff(eff.ev_km_per_kwh, units, eff.is_ev_regen)
    } else {
        format_fuel_eff(eff.fuel_l_per_100km, eff.is_dfco, units)
    };
    let hero_col = if profile.mode == "ev_regen" {
        col::CYAN
    } else {
        col::WHITE
    };
    let hero_unit_col = if profile.is_ev {
        col::TAG_GRAY
    } else {
        col::WHITE
    };

    if profile.is_ev {
        let pf = format_power_kw(t.hv_kw);
        let is_regen = t.hv_kw.is_some_and(|kw| kw < -0.5);
        let sub_col = if t.hv_kw.is_some_and(|kw| kw > 55.0) {
            col::AMBER
        } else if is_regen {
            col::CYAN
        } else {
            theme.ev_power_accent
        };
        HeroBundle {
            hero,
            hero_col,
            hero_unit_col,
            sub_text: pf.text,
            sub_col,
            sub_bolt: pf.charging,
        }
    } else {
        let rpm_live = t.rpm.filter(|v| v.is_finite() && *v > 0.0).map(|v| v.round() as i32);
        let rpm_str = rpm_live.map_or_else(|| "--".to_string(), |r| r.to_string());
        let is_sport = t.drive_mode.eq_ignore_ascii_case("sport");
        let boost_str = t.boost_bar.filter(|v| v.is_finite()).map(|b| {
            let fp = format_press(Some(b), true, units);
            format!("{} {}", fp.value, fp.unit.to_ascii_uppercase())
        });
        let tq_str = t.torque_nm.filter(|v| v.is_finite()).map(|nm| {
            if units.system == "us" {
                format!("{} LB-FT", (nm * 0.737_562).round() as i32)
            } else {
                format!("{} NM", nm.round() as i32)
            }
        });
        let (sub_text, sub_col) = if profile.is_cold {
            if let Some(ceil) = profile.cold_ceiling_rpm {
                let col = if rpm_live.is_some_and(|r| r >= ceil as i32) {
                    col::AMBER
                } else {
                    col::WHITE
                };
                (format!("{rpm_str} / {ceil} RPM"), col)
            } else {
                (format!("{rpm_str} RPM"), col::WHITE)
            }
        } else if is_sport && (boost_str.is_some() || tq_str.is_some()) {
            let hot = t.boost_bar.is_some_and(|b| b >= 0.8)
                || t.torque_nm.is_some_and(|nm| nm.abs() >= 380.0);
            let c = if hot { theme.sport_accent } else { col::WHITE };
            match (boost_str, tq_str) {
                (Some(bs), Some(ts)) => (format!("{bs}  {ts}"), c),
                (Some(bs), None) => (format!("{} {bs}", tr(lang, "ov.perf.boost", "BOOST")), c),
                (None, Some(ts)) => (ts, c),
                (None, None) => (format!("{rpm_str} RPM"), col::WHITE),
            }
        } else if let Some(bs) = boost_str {
            (format!("{rpm_str} RPM  {bs}"), col::WHITE)
        } else if let Some(ts) = tq_str {
            (format!("{rpm_str} RPM  {ts}"), col::WHITE)
        } else {
            (format!("{rpm_str} RPM"), col::WHITE)
        };
        HeroBundle {
            hero,
            hero_col,
            hero_unit_col,
            sub_text,
            sub_col,
            sub_bolt: false,
        }
    }
}

pub fn format_corner_right_metric(
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    lang: &str,
    settings: &Settings,
) -> (String, String, Rgba) {
    match mode {
        "soc12" => {
            if let Some(s) = t.soc_12v.filter(|v| v.is_finite()) {
                let pct = s.round().clamp(0.0, 100.0) as i32;
                let c = if pct < 40 {
                    col::RED
                } else if pct < 55 {
                    col::AMBER
                } else {
                    col::WHITE
                };
                ("12V".to_string(), format!("{pct}%"), c)
            } else {
                ("12V".to_string(), "--%".to_string(), col::DIM)
            }
        }
        "hv_volts" => {
            let tag = tr(lang, "ov.tag.hv", "HV").to_string();
            if let Some(v) = t.hv_volts.filter(|x| x.is_finite()) {
                let c = if v < 315.0 { col::AMBER } else { col::WHITE };
                (tag, format!("{}V", v.round() as i32), c)
            } else {
                (tag, "--V".to_string(), col::DIM)
            }
        }
        "oil" => {
            let tag = tr(lang, "ov.tag.oil", "OIL").to_string();
            let ft = format_temp(t.oil_temp_c, units);
            let c = match t.oil_temp_c.filter(|x| x.is_finite()) {
                Some(v) if v < settings.cold_oil_c as f32 => col::ICY_BLUE,
                Some(v) if v >= (settings.oil_warn_c + 14) as f32 => col::RED,
                Some(v) if v >= settings.oil_warn_c as f32 => col::AMBER,
                Some(_) => col::WHITE,
                None => col::DIM,
            };
            (tag, ft.text, c)
        }
        "soc" => {
            let tag = tr(lang, "ov.soc", "SOC").to_string();
            if let Some(s) = t.soc.filter(|v| v.is_finite()) {
                let pct = s.round().clamp(0.0, 100.0) as i32;
                let c = if pct <= 10 {
                    col::RED
                } else if pct <= 20 {
                    col::AMBER
                } else {
                    col::WHITE
                };
                (tag, format!("{pct}%"), c)
            } else {
                (tag, "--%".to_string(), col::DIM)
            }
        }
        "batt" => {
            let tag = tr(lang, "ov.tag.batt", "BAT").to_string();
            let ft = format_temp(t.batt_temp_c, units);
            let c = match t.batt_temp_c.filter(|x| x.is_finite()) {
                Some(v) if v < 18.0 => col::ICY_BLUE,
                Some(v) if v >= 40.0 => col::RED,
                Some(v) if v > 32.0 => col::AMBER,
                Some(_) => col::WHITE,
                None => col::DIM,
            };
            (tag, ft.text, c)
        }
        "gbx" => {
            let tag = tr(lang, "ov.tag.gbx", "GBX").to_string();
            let ft = format_temp(t.gearbox_oil_c, units);
            let c = match t.gearbox_oil_c.filter(|x| x.is_finite()) {
                Some(v) if v >= (settings.gearbox_warn_c + 10) as f32 => col::RED,
                Some(v) if v >= settings.gearbox_warn_c as f32 => col::AMBER,
                Some(_) => col::WHITE,
                None => col::DIM,
            };
            (tag, ft.text, c)
        }
        "v12" => {
            if let Some(v) = t.v12.filter(|x| x.is_finite()) {
                let c = if v < 12.1 { col::AMBER } else { col::WHITE };
                ("12V".to_string(), format!("{v:.1}V"), c)
            } else {
                ("12V".to_string(), "--".to_string(), col::DIM)
            }
        }
        "cabin" => {
            let tag = tr(lang, "ov.tag.cabin", "CAB").to_string();
            let ft = format_temp(t.cabin_temp_c, units);
            let (val_c, _) = cabin_hvac_palette(t.cabin_hvac_mode.as_deref());
            (tag, ft.text, val_c)
        }
        _ => {
            let tag = tr(lang, "ov.tag.iat", "IAT").to_string();
            let ft = format_temp(t.iat_c, units);
            (tag, ft.text, col::WHITE)
        }
    }
}

// ---------------------------------------------------------------------------
// Cluster Zone Painters (0x203 Panel)
// ---------------------------------------------------------------------------

/// Return `Some((phase, label))` only when warm-up or turbo cool-down is actively displaying.
pub fn active_warmup_badge(w: &WarmupCooldownSnapshot) -> Option<(&str, &str)> {
    let label = w.label.trim();
    if matches!(w.phase.as_str(), "warming" | "cooldown") && !label.is_empty() {
        Some((w.phase.as_str(), label))
    } else {
        None
    }
}

fn draw_cluster_warmup_badge(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    phase: &str,
    label: &str,
    cx: f32,
    y0: f32,
    max_w: f32,
) {
    let is_cool = phase == "cooldown";
    let (bg, rim, dot, txt) = if is_cool {
        (
            Rgba::new(34, 20, 10, 224),
            Rgba::new(255, 179, 71, 232),
            col::AMBER,
            Rgba::rgb(255, 214, 148),
        )
    } else {
        (
            Rgba::new(12, 24, 38, 224),
            Rgba::new(91, 200, 255, 226),
            col::ICY_BLUE,
            Rgba::rgb(190, 232, 255),
        )
    };
    let h = 19.0f32;
    let dot_pad = 15.0f32;
    let right_pad = 8.0f32;
    let (fit, sz) = Canvas::fit_text_line(
        fonts,
        label,
        (max_w - dot_pad - right_pad).max(36.0),
        &[12.5, 11.5, 10.5],
        FontStyle::Bold,
    );
    let tw = fonts.measure_text(&fit, FontStyle::Bold, sz, 0.0);
    let bw = (dot_pad + tw + right_pad).ceil().min(max_w);
    let x0 = (cx - bw * 0.5).clamp(2.0, (cv.w as f32 - bw - 2.0).max(2.0)).round();
    cv.round_rect(x0 - 1.0, y0 - 1.0, bw + 2.0, h + 2.0, 7.0, col::OUTLINE);
    cv.round_rect(x0, y0, bw, h, 6.0, bg);
    cv.stroke_round_rect(x0 + 0.5, y0 + 0.5, bw - 1.0, h - 1.0, 5.5, 1.2, rim);
    cv.circle(x0 + 8.0, y0 + h * 0.5, 2.6, dot);
    cv.text(
        fonts,
        &fit,
        x0 + dot_pad,
        y0 + h - 5.0,
        sz,
        txt,
        FontStyle::Bold,
        TextAlign::Left,
    );
}

#[allow(clippy::too_many_arguments)]
pub fn paint_below_speed(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    hb: &HeroBundle,
    gear_str: &str,
    reserve_gear_slot: bool,
    hero_right_x: f32,
    show_line1: bool,
    show_line2: bool,
    warmup: Option<&WarmupCooldownSnapshot>,
) {
    cv.clear(col::CLEAR);
    let badge = warmup.and_then(active_warmup_badge);
    let compact_for_badge = badge.is_some() && show_line1 && show_line2;

    let hero_sz = if compact_for_badge { 37.0 } else { 44.0 };
    let hero_y = if compact_for_badge { 34.0 } else { 43.0 };
    let val_w = fonts.measure_text(&hb.hero.value, FontStyle::Num, hero_sz, 0.0);
    let bolt_h = if compact_for_badge { 23.0 } else { 28.0 };
    let bolt_w = if hb.hero.bolt { bolt_width(bolt_h) + 5.0 } else { 0.0 };
    let unit_sz = if compact_for_badge {
        if hb.hero.unit.len() > 6 { 15.0 } else { 18.0 }
    } else if hb.hero.unit.len() > 6 {
        17.0
    } else {
        21.0
    };
    let unit_w = if hb.hero.unit.is_empty() {
        0.0
    } else {
        fonts.measure_text(&hb.hero.unit, FontStyle::Bold, unit_sz, 0.0)
    };
    let unit_gap = if hb.hero.unit.is_empty() { 0.0 } else { 6.0 };
    let max_rx = (cv.w as f32 - 6.0 - unit_gap - unit_w).max(6.0 + bolt_w + val_w.ceil());
    let rx = if show_line1 {
        if !reserve_gear_slot {
            // Center the full `[bolt][value] [unit]` hero group inside `below_speed`
            // so wide units (`MPG`, `mi/kWh`, `L/100km`) never clip at the right edge.
            let total_w = bolt_w + val_w + unit_gap + unit_w;
            let centered_rx = ((cv.w as f32 - total_w) * 0.5 + bolt_w + val_w).round();
            centered_rx.min(max_rx).max(6.0 + bolt_w + val_w.ceil())
        } else {
            hero_right_x.min(max_rx).max(6.0 + bolt_w + val_w.ceil())
        }
    } else {
        hero_right_x.min(max_rx)
    };
    if show_line1 {
        if hb.hero.bolt {
            let bx = (rx - val_w - bolt_w).max(4.0).round();
            let by = if compact_for_badge { 10.0 } else { 13.0 };
            draw_lightning_bolt(cv, bx, by, hb.hero_col, bolt_h);
        }
        cv.text_outlined(fonts, &hb.hero.value, rx, hero_y, hero_sz, hb.hero_col, FontStyle::Num, TextAlign::Right);
        let unit_y = if compact_for_badge { 31.0 } else { 39.0 };
        if !hb.hero.unit.is_empty() {
            cv.text_outlined(fonts, &hb.hero.unit, rx + unit_gap, unit_y, unit_sz, hb.hero_unit_col, FontStyle::Bold, TextAlign::Left);
        }
    }

    let line2_y = if compact_for_badge {
        56.0
    } else if show_line1 {
        75.0
    } else if badge.is_some() {
        36.0
    } else {
        44.0
    };
    let sub_sizes: &[f32] = if compact_for_badge {
        &[17.5, 16.0, 14.5, 13.5]
    } else if reserve_gear_slot {
        &[21.0, 19.0, 17.0, 15.0]
    } else {
        &[22.0, 20.0, 18.0, 16.0]
    };
    if show_line2 {
        let sub_bolt_h = if compact_for_badge { 14.0 } else { 17.0 };
        let sub_bolt_pad = if hb.sub_bolt { bolt_width(sub_bolt_h) + 4.0 } else { 0.0 };
        if reserve_gear_slot {
            let max_w = (rx + 16.0 - sub_bolt_pad).max(40.0);
            let (fit, sz) = Canvas::fit_text_line(fonts, &hb.sub_text, max_w, sub_sizes, FontStyle::Bold);
            let sw = cv.text_outlined(fonts, &fit, rx + 22.0, line2_y, sz, hb.sub_col, FontStyle::Bold, TextAlign::Right);
            if hb.sub_bolt {
                let bx = (rx + 22.0 - sw - sub_bolt_pad).max(2.0).round();
                draw_lightning_bolt(cv, bx, line2_y - sub_bolt_h + 1.0, hb.sub_col, sub_bolt_h);
            }
            if !gear_str.is_empty() {
                let g_sz = if compact_for_badge { 18.5 } else { 22.0 };
                cv.text_outlined(fonts, gear_str, rx + 32.0, line2_y, g_sz, col::WHITE, FontStyle::Bold, TextAlign::Left);
            }
        } else {
            let max_w = (cv.w as f32 - 12.0 - sub_bolt_pad).max(40.0);
            let (fit, sz) = Canvas::fit_text_line(fonts, &hb.sub_text, max_w, sub_sizes, FontStyle::Bold);
            if hb.sub_bolt {
                let tw = fonts.measure_text(&fit, FontStyle::Bold, sz, 0.0);
                let total_w = sub_bolt_pad + tw;
                let x0 = ((cv.w as f32 - total_w) * 0.5).max(4.0).round();
                draw_lightning_bolt(cv, x0, line2_y - sub_bolt_h + 1.0, hb.sub_col, sub_bolt_h);
                cv.text_outlined(fonts, &fit, x0 + sub_bolt_pad, line2_y, sz, hb.sub_col, FontStyle::Bold, TextAlign::Left);
            } else {
                cv.text_outlined(fonts, &fit, (cv.w / 2) as f32, line2_y, sz, hb.sub_col, FontStyle::Bold, TextAlign::Center);
            }
        }
    } else if !gear_str.is_empty() {
        let g_y = if badge.is_some() && !show_line1 { 36.0 } else { line2_y };
        cv.text_outlined(fonts, gear_str, (cv.w / 2) as f32, g_y, 24.0, col::WHITE, FontStyle::Bold, TextAlign::Center);
    }

    if let Some((phase, label)) = badge {
        let pill_y = if compact_for_badge {
            63.0
        } else if show_line1 {
            56.0
        } else if show_line2 || !gear_str.is_empty() {
            49.0
        } else {
            32.0
        };
        draw_cluster_warmup_badge(
            cv,
            fonts,
            phase,
            label,
            (cv.w / 2) as f32,
            pill_y,
            (cv.w as f32 - 8.0).max(60.0),
        );
    }
}

/// Paint shift digit `1..8` and trim left glyph side-bearing so first inked pixel sits flush at
/// `x=0` (world `x=1461`, strictly clear of KOMBI4 `GEAR_WIN 1380..1460`).
pub fn paint_gear_next_to_d(cv: &mut Canvas, fonts: &mut FontEngine, digit: &str) {
    cv.clear(col::CLEAR);
    if digit.is_empty() {
        return;
    }
    cv.text_outlined(fonts, digit, 0.0, 46.0, 38.0, col::WHITE, FontStyle::Bold, TextAlign::Left);
    let w = cv.w as usize;
    let h = cv.h as usize;
    let mut min_x = w;
    for y in 0..h {
        let row = y * w * 4;
        for x in 0..min_x {
            if cv.data[row + x * 4 + 3] > 0 {
                min_x = x;
                break;
            }
        }
    }
    if min_x > 0 && min_x < w {
        for y in 0..h {
            let row = y * w * 4;
            for x in 0..w {
                let dst = row + x * 4;
                if x + min_x < w {
                    let src = row + (x + min_x) * 4;
                    let px = [
                        cv.data[src],
                        cv.data[src + 1],
                        cv.data[src + 2],
                        cv.data[src + 3],
                    ];
                    cv.data[dst..dst + 4].copy_from_slice(&px);
                } else {
                    cv.data[dst..dst + 4].copy_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
    }
}

pub fn paint_cabin_temp(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    cabin_temp_c: f32,
    units: &ResolvedUnits,
    hvac_mode: Option<&str>,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    let tf = format_temp(Some(cabin_temp_c), units);
    let (val_col, unit_col) = cabin_hvac_palette(hvac_mode);
    let cx = (cv.w / 2) as f32;
    cv.text_outlined(fonts, tr(lang, "ov.cabin", "CABIN"), cx, 17.0, 11.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);

    let mut num_sz = 20.0f32;
    let mut unit_sz = 14.0f32;
    let mut nw = fonts.measure_text(&tf.value, FontStyle::Bold, num_sz, 0.0);
    let mut uw = fonts.measure_text(&tf.unit, FontStyle::Bold, unit_sz, 0.0);
    if nw + uw + 1.0 > cv.w as f32 - 3.0 {
        num_sz = 18.0;
        unit_sz = 13.0;
        nw = fonts.measure_text(&tf.value, FontStyle::Bold, num_sz, 0.0);
        uw = fonts.measure_text(&tf.unit, FontStyle::Bold, unit_sz, 0.0);
    }
    let total = nw + uw + 1.0;
    let x0 = (cx - total * 0.5).max(1.0).round();
    cv.text_outlined(fonts, &tf.value, x0, 42.0, num_sz, val_col, FontStyle::Bold, TextAlign::Left);
    cv.text_outlined(fonts, &tf.unit, x0 + nw + 1.0, 42.0, unit_sz, unit_col, FontStyle::Bold, TextAlign::Left);
}

pub fn paint_hv_soc_gauge(cv: &mut Canvas, fonts: &mut FontEngine, soc: f32, lang: &str) {
    cv.clear(col::CLEAR);
    let pct = soc.round().clamp(0.0, 100.0) as i32;
    let c = if pct <= 10 {
        col::RED
    } else if pct <= 20 {
        col::AMBER
    } else {
        col::WHITE
    };
    cv.text_outlined(fonts, tr(lang, "ov.soc", "SOC"), 46.0, 20.0, 13.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
    cv.text_outlined(fonts, &format!("{pct}%"), 46.0, 47.0, 29.0, c, FontStyle::Num, TextAlign::Center);
}

pub fn paint_temp_gauge(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    settings: &Settings,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    let (tag, val_c, val_col) = match mode {
        "batt" => {
            let v = t.batt_temp_c;
            let c = match v.filter(|x| x.is_finite()) {
                Some(x) if x < 18.0 => col::ICY_BLUE,
                Some(x) if x >= 40.0 => col::RED,
                Some(x) if x > 32.0 => col::AMBER,
                _ => col::WHITE,
            };
            (tr(lang, "ov.tag.batt", "BAT"), v, c)
        }
        "oil" => {
            let v = t.oil_temp_c;
            let c = match v.filter(|x| x.is_finite()) {
                Some(x) if x < settings.cold_oil_c as f32 => col::ICY_BLUE,
                Some(x) if x >= (settings.oil_warn_c + 14) as f32 => col::RED,
                Some(x) if x >= settings.oil_warn_c as f32 => col::AMBER,
                _ => col::WHITE,
            };
            (tr(lang, "ov.tag.oil", "OIL"), v, c)
        }
        _ => {
            let v = t.coolant_temp_c;
            let c = match v.filter(|x| x.is_finite()) {
                Some(x) if x < 70.0 => col::ICY_BLUE,
                Some(x) if x >= settings.coolant_warn_c as f32 => col::RED,
                Some(x) if x >= (settings.coolant_warn_c - 3) as f32 => col::AMBER,
                _ => col::WHITE,
            };
            (tr(lang, "ov.tag.cl", "CL"), v, c)
        }
    };
    let cx = (cv.w / 2) as f32;
    let txt = format_temp(val_c, units).text;
    let (fit, sz) = Canvas::fit_text_line(fonts, &txt, cv.w as f32 - 6.0, &[28.0, 25.0, 22.0, 19.0], FontStyle::Num);
    cv.text_outlined(fonts, tag, cx, 20.0, 13.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
    cv.text_outlined(fonts, &fit, cx, 49.0, sz, val_col, FontStyle::Num, TextAlign::Center);
}

#[allow(clippy::too_many_arguments)]
pub fn paint_brake_rail(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    fg: f32,
    lit_count: u32,
    abs_active: bool,
    show_num: bool,
    brake_bar: Option<f32>,
    ice_charge_kw: f32,
    ice_charge_lit: u32,
    active_width_px: u32,
) {
    cv.clear(col::CLEAR);
    let span_w = if active_width_px > 40 && active_width_px < cv.w {
        active_width_px
    } else {
        cv.w
    };
    let compact = span_w < 220;
    let seg_n: u32 = if compact { 12 } else { 20 };
    let bar_x0 = 2.0f32;
    let bar_x1 = span_w as f32 - 2.0;
    let seg_w = (bar_x1 - bar_x0) / seg_n as f32;
    let eff_lit = if compact && lit_count > 0 {
        if lit_count == 1 && fg <= 0.02 {
            1
        } else {
            ((fg / 0.55) * seg_n as f32).round().clamp(1.0, seg_n as f32) as u32
        }
    } else {
        lit_count
    };
    let chg_lit = if !compact && eff_lit == 0 && ice_charge_lit > 0 {
        ice_charge_lit
    } else {
        0
    };
    let red_at = if compact { 8 } else { 13 };
    let org_at = if compact { 4 } else { 6 };

    for i in 0..seg_n {
        let sx1 = (bar_x1 - i as f32 * seg_w).round() - 1.0;
        let sx0 = (bar_x1 - (i + 1) as f32 * seg_w).round() + 2.0;
        let c = if eff_lit > 0 && i < eff_lit {
            if i >= red_at {
                col::RED
            } else if i >= org_at {
                col::ORANGE
            } else {
                col::AMBER
            }
        } else if chg_lit > 0 && (seg_n - 1 - i) < chg_lit {
            col::CYAN
        } else {
            col::RAIL_DIM
        };
        cv.fill_rect(sx0, 21.0, (sx1 - sx0).max(2.0), 7.0, c);
    }

    if show_num {
        paint_brake_rail_label_inner(cv, fonts, fg, eff_lit, abs_active, brake_bar, ice_charge_kw, chg_lit);
    }
}

#[allow(clippy::too_many_arguments)]
pub fn paint_brake_rail_label(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    fg: f32,
    eff_lit: u32,
    abs_active: bool,
    brake_bar: Option<f32>,
    ice_charge_kw: f32,
    chg_lit: u32,
) {
    cv.clear(col::CLEAR);
    paint_brake_rail_label_inner(cv, fonts, fg, eff_lit, abs_active, brake_bar, ice_charge_kw, chg_lit);
}

#[allow(clippy::too_many_arguments)]
fn paint_brake_rail_label_inner(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    fg: f32,
    eff_lit: u32,
    abs_active: bool,
    brake_bar: Option<f32>,
    ice_charge_kw: f32,
    chg_lit: u32,
) {
    if eff_lit > 0 {
        let val_str = if let Some(bar) = brake_bar.filter(|b| b.is_finite() && *b >= 1.5) {
            format!("{} bar", bar.round() as i32)
        } else {
            format!("{fg:.2}g")
        };
        let lbl = if abs_active {
            format!("ABS {val_str}")
        } else {
            val_str
        };
        let c = if fg >= 0.36 || abs_active { col::RED } else { col::AMBER };
        cv.text_outlined(fonts, &lbl, 3.0, 15.0, 15.0, c, FontStyle::Bold, TextAlign::Left);
    } else if chg_lit > 0 && ice_charge_kw.is_finite() && ice_charge_kw > 0.0 {
        draw_lightning_bolt(cv, 3.0, 2.0, col::CYAN, 13.0);
        cv.text_outlined(
            fonts,
            &format!("CHG +{ice_charge_kw:.1} kW"),
            14.0,
            15.0,
            15.0,
            col::CYAN,
            FontStyle::Bold,
            TextAlign::Left,
        );
    }
}

pub fn paint_corner_left(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    settings: &Settings,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    if mode == "soc12" || mode == "v12" {
        let (tag, val, val_col) = format_corner_right_metric(t, units, mode, lang, settings);
        let tag_w = fonts.measure_text(&tag, FontStyle::Bold, 14.0, 0.0);
        let max_w = (cv.w as f32 - 6.0 - tag_w - 5.0).max(34.0);
        let (fit, sz) = Canvas::fit_text_line(fonts, &val, max_w, &[22.0, 20.0, 18.0, 16.0], FontStyle::Num);
        cv.text_outlined(fonts, &tag, 3.0, 55.0, 14.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &fit, 3.0 + tag_w + 5.0, 56.0, sz, val_col, FontStyle::Num, TextAlign::Left);
        return;
    }

    let oil = format_temp(t.oil_temp_c, units);
    let col_oil = match t.oil_temp_c.filter(|x| x.is_finite()) {
        Some(v) if v < settings.cold_oil_c as f32 => col::ICY_BLUE,
        Some(v) if v >= (settings.oil_warn_c + 14) as f32 => col::RED,
        Some(v) if v >= settings.oil_warn_c as f32 => col::AMBER,
        _ => col::WHITE,
    };
    let oil_str = format!("{} {}", tr(lang, "ov.tag.oil", "OIL"), oil.text);
    if mode == "oil" {
        let (fit, sz) = Canvas::fit_text_line(fonts, &oil_str, cv.w as f32 - 8.0, &[20.0, 18.0, 16.0, 15.0], FontStyle::Bold);
        cv.text_outlined(fonts, &fit, 3.0, 55.0, sz, col_oil, FontStyle::Bold, TextAlign::Left);
        return;
    }

    let (oil_fit, oil_sz) = Canvas::fit_text_line(fonts, &oil_str, cv.w as f32 - 14.0, &[18.0, 17.0, 16.0, 15.0], FontStyle::Bold);
    cv.text_outlined(fonts, &oil_fit, 3.0, 26.0, oil_sz, col_oil, FontStyle::Bold, TextAlign::Left);

    if mode == "oil_gbx" {
        let gbx = format_temp(t.gearbox_oil_c, units);
        let col_gbx = match t.gearbox_oil_c.filter(|x| x.is_finite()) {
            Some(v) if v >= (settings.gearbox_warn_c + 10) as f32 => col::RED,
            Some(v) if v >= settings.gearbox_warn_c as f32 => col::AMBER,
            _ => col::NEUTRAL_VAL,
        };
        let s = format!("{} {}", tr(lang, "ov.tag.gbx", "GBX"), gbx.text);
        let (fit, sz) = Canvas::fit_text_line(fonts, &s, cv.w as f32 - 10.0, &[18.0, 17.0, 16.0, 15.0], FontStyle::Bold);
        cv.text_outlined(fonts, &fit, 3.0, 51.0, sz, col_gbx, FontStyle::Bold, TextAlign::Left);
    } else {
        let cool = format_temp(t.coolant_temp_c, units);
        let col_cool = if t.coolant_temp_c.is_some_and(|v| v >= settings.coolant_warn_c as f32) {
            col::RED
        } else {
            col::NEUTRAL_VAL
        };
        let s = format!("{} {}", tr(lang, "ov.tag.cl", "CL"), cool.text);
        let (fit, sz) = Canvas::fit_text_line(fonts, &s, cv.w as f32 - 10.0, &[18.0, 17.0, 16.0, 15.0], FontStyle::Bold);
        cv.text_outlined(fonts, &fit, 3.0, 51.0, sz, col_cool, FontStyle::Bold, TextAlign::Left);
    }
}

/// Bottom-right vital strictly bottom-aligned (`py >= 33`, upper half 100% transparent to clear
/// BMW ICE cold-start coolant indicator).
pub fn paint_corner_right(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    lang: &str,
    settings: &Settings,
) {
    cv.clear(col::CLEAR);
    let (tag, val, val_col) = format_corner_right_metric(t, units, mode, lang, settings);
    let right_x = cv.w as f32 - 3.0;
    let gap = 4.0;
    let mut tag_sz = 14.0f32;
    let mut tag_w = fonts.measure_text(&tag, FontStyle::Bold, tag_sz, 0.0);
    let max_val_w = (right_x - 2.0 - tag_w - gap).max(34.0);
    let (val_fit, val_sz) = Canvas::fit_text_line(fonts, &val, max_val_w, &[22.0, 20.0, 18.0, 16.0, 14.0], FontStyle::Num);
    let val_w = fonts.measure_text(&val_fit, FontStyle::Num, val_sz, 0.0);
    if right_x - val_w - gap - tag_w < 2.0 {
        tag_sz = 12.0;
        tag_w = fonts.measure_text(&tag, FontStyle::Bold, tag_sz, 0.0);
        let _ = tag_w;
    }
    cv.text_outlined(fonts, &val_fit, right_x, 56.0, val_sz, val_col, FontStyle::Num, TextAlign::Right);
    cv.text_outlined(fonts, &tag, right_x - val_w - gap, 55.0, tag_sz, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
}

// ---------------------------------------------------------------------------
// Slot 0x100 Map-Only Overlays
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn paint_map_left(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    settings: &Settings,
    lang: &str,
    hb: &HeroBundle,
) {
    cv.clear(col::CLEAR);
    if mode == "eff_power" {
        let u_sz = if hb.hero.unit.len() >= 8 {
            11.0
        } else if hb.hero.unit.len() >= 6 {
            13.0
        } else {
            15.0
        };
        let mut x_off = 4.0f32;
        if hb.hero.bolt {
            x_off += draw_lightning_bolt(cv, 4.0, 10.0, hb.hero_col, 16.0) + 4.0;
        }
        let vw = cv.text_outlined(fonts, &hb.hero.value, x_off, 28.0, 25.0, hb.hero_col, FontStyle::Num, TextAlign::Left);
        if !hb.hero.unit.is_empty() {
            cv.text_outlined(fonts, &hb.hero.unit, x_off + vw + 5.0, 27.0, u_sz, hb.hero_unit_col, FontStyle::Bold, TextAlign::Left);
        }
        let b_pad = if hb.sub_bolt { bolt_width(14.0) + 4.0 } else { 0.0 };
        let (fit, sz) = Canvas::fit_text_line(fonts, &hb.sub_text, cv.w as f32 - 8.0 - b_pad, &[18.0, 16.0, 14.0, 13.0], FontStyle::Bold);
        if hb.sub_bolt {
            draw_lightning_bolt(cv, 4.0, 46.0, hb.sub_col, 14.0);
            cv.text_outlined(fonts, &fit, 4.0 + b_pad, 59.0, sz, hb.sub_col, FontStyle::Bold, TextAlign::Left);
        } else {
            cv.text_outlined(fonts, &fit, 4.0, 59.0, sz, hb.sub_col, FontStyle::Bold, TextAlign::Left);
        }
        return;
    }

    if mode == "hv_temp" {
        let soc_pct = t.soc.filter(|v| v.is_finite()).map(|v| v.round().clamp(0.0, 100.0) as i32);
        let col_soc = match soc_pct {
            Some(p) if p <= 10 => col::RED,
            Some(p) if p <= 20 => col::AMBER,
            Some(_) => col::WHITE,
            None => col::TAG_GRAY,
        };
        cv.text_outlined(fonts, tr(lang, "ov.soc", "SOC"), 4.0, 27.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        let s_str = soc_pct.map_or_else(|| "--%".to_string(), |p| format!("{p}%"));
        cv.text_outlined(fonts, &s_str, 54.0, 28.0, 24.0, col_soc, FontStyle::Num, TextAlign::Left);

        let (tag, tmp, col_tmp) = if let Some(bt) = t.batt_temp_c.filter(|v| v.is_finite()) {
            let c = if bt < 18.0 {
                col::ICY_BLUE
            } else if bt >= 40.0 {
                col::RED
            } else if bt > 32.0 {
                col::AMBER
            } else {
                col::WHITE
            };
            (tr(lang, "ov.tag.batt", "BAT"), format_temp(Some(bt), units).text, c)
        } else {
            let c = if t.oil_temp_c.is_some_and(|v| v >= settings.oil_warn_c as f32) {
                col::AMBER
            } else {
                col::WHITE
            };
            (tr(lang, "ov.tag.oil", "OIL"), format_temp(t.oil_temp_c, units).text, c)
        };
        cv.text_outlined(fonts, tag, 4.0, 58.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &tmp, 54.0, 59.0, 24.0, col_tmp, FontStyle::Bold, TextAlign::Left);
        return;
    }

    if mode == "soc12" || mode == "v12" {
        let (tag, val, val_col) = format_corner_right_metric(t, units, mode, lang, settings);
        cv.text_outlined(fonts, &tag, 4.0, 46.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &val, 50.0, 47.0, 25.0, val_col, FontStyle::Num, TextAlign::Left);
        return;
    }

    let oil = format_temp(t.oil_temp_c, units);
    let col_oil = match t.oil_temp_c.filter(|x| x.is_finite()) {
        Some(v) if v < settings.cold_oil_c as f32 => col::ICY_BLUE,
        Some(v) if v >= (settings.oil_warn_c + 14) as f32 => col::RED,
        Some(v) if v >= settings.oil_warn_c as f32 => col::AMBER,
        _ => col::WHITE,
    };
    if mode == "oil" {
        cv.text_outlined(fonts, tr(lang, "ov.tag.oil", "OIL"), 4.0, 46.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &oil.text, 50.0, 47.0, 25.0, col_oil, FontStyle::Bold, TextAlign::Left);
        return;
    }
    cv.text_outlined(fonts, tr(lang, "ov.tag.oil", "OIL"), 4.0, 27.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    cv.text_outlined(fonts, &oil.text, 50.0, 28.0, 24.0, col_oil, FontStyle::Bold, TextAlign::Left);

    if mode == "oil_gbx" {
        let gbx = format_temp(t.gearbox_oil_c, units);
        let col_gbx = match t.gearbox_oil_c.filter(|x| x.is_finite()) {
            Some(v) if v >= (settings.gearbox_warn_c + 10) as f32 => col::RED,
            Some(v) if v >= settings.gearbox_warn_c as f32 => col::AMBER,
            _ => col::WHITE,
        };
        cv.text_outlined(fonts, tr(lang, "ov.tag.gbx", "GBX"), 4.0, 58.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &gbx.text, 50.0, 59.0, 24.0, col_gbx, FontStyle::Bold, TextAlign::Left);
    } else {
        let cool = format_temp(t.coolant_temp_c, units);
        let col_cool = if t.coolant_temp_c.is_some_and(|v| v >= settings.coolant_warn_c as f32) {
            col::RED
        } else {
            col::WHITE
        };
        cv.text_outlined(fonts, tr(lang, "ov.tag.cl", "CL"), 4.0, 58.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &cool.text, 50.0, 59.0, 24.0, col_cool, FontStyle::Bold, TextAlign::Left);
    }
}

#[allow(clippy::too_many_arguments)]
pub fn paint_map_right(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    gear_str: &str,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    corner_right_mode: &str,
    show_brake_rail: bool,
    show_brake_num: bool,
    fg: f32,
    lit_count: u32,
    abs_active: bool,
    active_alert: Option<&DomainAlert>,
    ice_charge_kw: f32,
    lang: &str,
    settings: &Settings,
    alert_badge: &str,
) {
    cv.clear(col::CLEAR);
    let alert_txt = active_alert.map(|a| {
        let base = if !a.hud_text.is_empty() {
            &a.hud_text
        } else {
            &a.label
        };
        if alert_badge.is_empty() {
            base.clone()
        } else {
            format!("{alert_badge} {base}")
        }
    });

    if let Some(ref txt) = alert_txt {
        let brake_active = show_brake_rail && lit_count > 0;
        if !brake_active && !txt.is_empty() {
            let a_col = if active_alert.is_some_and(|a| a.severity == "red") {
                col::RED
            } else {
                col::AMBER
            };
            let (fit, sz) = Canvas::fit_text_line(fonts, txt, cv.w as f32 - 10.0, &[18.0, 16.0, 14.0], FontStyle::Bold);
            cv.text_outlined(fonts, &fit, cv.w as f32 - 6.0, 21.0, sz, a_col, FontStyle::Bold, TextAlign::Right);
        }
    } else if show_brake_rail {
        let seg_n = 14u32;
        let m_lit = if lit_count > 0 {
            if lit_count == 1 && fg <= 0.02 {
                1
            } else {
                ((fg / 0.55) * seg_n as f32).round().clamp(1.0, seg_n as f32) as u32
            }
        } else {
            0
        };
        let m_chg = if m_lit == 0 && ice_charge_kw > 0.0 {
            ((ice_charge_kw / ICE_CHARGE_MAX_KW) * seg_n as f32).round().clamp(1.0, seg_n as f32) as u32
        } else {
            0
        };
        let right_x = cv.w as f32 - 6.0;
        for i in 0..seg_n {
            let sx = right_x - (i + 1) as f32 * 10.0 + 3.0;
            let sc = if i < m_lit {
                if i >= 9 {
                    col::RED
                } else if i >= 4 {
                    col::ORANGE
                } else {
                    col::AMBER
                }
            } else if m_chg > 0 && (seg_n - 1 - i) < m_chg {
                col::CYAN
            } else {
                col::MAP_RAIL_DIM
            };
            cv.fill_rect(sx - 1.0, 9.0, 9.0, 10.0, col::OUTLINE);
            cv.fill_rect(sx, 10.0, 7.0, 8.0, sc);
        }
        if lit_count > 0 && show_brake_num {
            let val_str = if let Some(b) = t.brake_bar.filter(|x| x.is_finite() && *x >= 1.5) {
                format!("{} bar", b.round() as i32)
            } else {
                format!("{fg:.2}g")
            };
            let lbl = if abs_active {
                format!("ABS {val_str}")
            } else {
                val_str
            };
            let b_col = if fg >= 0.36 || abs_active { col::RED } else { col::AMBER };
            cv.text_outlined(fonts, &lbl, right_x - (seg_n * 10) as f32 - 6.0, 20.0, 16.0, b_col, FontStyle::Bold, TextAlign::Right);
        } else if m_chg > 0 && show_brake_num {
            let chg_str = format!("+{ice_charge_kw:.1} kW");
            let tx_right = right_x - (seg_n * 10) as f32 - 6.0;
            let tw = cv.text_outlined(fonts, &chg_str, tx_right, 20.0, 15.0, col::CYAN, FontStyle::Bold, TextAlign::Right);
            draw_lightning_bolt(cv, (tx_right - tw - 11.0).max(2.0).round(), 8.0, col::CYAN, 13.0);
        }
    }

    if !gear_str.is_empty() {
        cv.text_outlined(fonts, gear_str, 84.0, 60.0, 28.0, col::WHITE, FontStyle::Bold, TextAlign::Right);
    }

    if corner_right_mode != "off" {
        let (tag, val, val_col) = format_corner_right_metric(t, units, corner_right_mode, lang, settings);
        let val_x = cv.w as f32 - 6.0;
        let vw = cv.text_outlined(fonts, &val, val_x, 60.0, 28.0, val_col, FontStyle::Num, TextAlign::Right);
        cv.text_outlined(fonts, &tag, val_x - vw - 6.0, 58.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    }
}

/// Stationary dashed position guide outline matching `overlay_renderer.js` `drawDashedOutline`.
pub fn draw_dashed_outline(cv: &mut Canvas, c: Rgba) {
    let dash = 6u32;
    let step = 10u32;
    let t = 2.0f32;
    let mut x = 0u32;
    while x < cv.w {
        let w = dash.min(cv.w - x) as f32;
        cv.fill_rect(x as f32, 0.0, w, t, c);
        cv.fill_rect(x as f32, (cv.h as f32 - t).max(0.0), w, t, c);
        x += step;
    }
    let mut y = 0u32;
    while y < cv.h {
        let h = dash.min(cv.h - y) as f32;
        cv.fill_rect(0.0, y as f32, t, h, c);
        cv.fill_rect((cv.w as f32 - t).max(0.0), y as f32, t, h, c);
        y += step;
    }
}
