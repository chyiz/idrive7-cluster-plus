use std::collections::BTreeSet;
use std::fmt;
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::logger::{apply_log_permissions, format_utc_now, lookup_group_gid, DaemonLogger};
use crate::types::{BackdropCalState, WingGeometry};

pub const SETTINGS_FILE_NAME: &str = "settings.json";
pub const BACKDROP_CAL_FILE_NAME: &str = "backdrop_calibration.json";
pub const BACKDROP_CAL_MIRROR_PATH: &str = "/tmp/cluster_metrics_backdrop.json";
pub const DEFAULT_WIDGET_ORDER: &str = "media,efficiency,performance,health";
pub const WIDGET_IDS: &[&str] = &["media", "efficiency", "performance", "health"];
pub const CAL_CURVES: &[&str] = &["outer", "inner", "top", "handleBottom", "bottom"];
pub const CAL_STEPS: &[i32] = &[1, 2, 5, 15];

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    UnknownSetting(String),
    InvalidValue { key: String, detail: String },
    Io(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::UnknownSetting(k) => write!(f, "unknown setting key: {k}"),
            ConfigError::InvalidValue { key, detail } => {
                write!(f, "invalid value for {key}: {detail}")
            }
            ConfigError::Io(msg) => write!(f, "io error: {msg}"),
        }
    }
}

impl std::error::Error for ConfigError {}

/// Complete 65-key Cluster+ settings schema (61 `app.json` + `widgetOrder` + 3 v9 HUD keys).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    // Core & System (7)
    pub language: String,
    pub cluster_slot_mode: String,
    pub hud_mode: String,
    pub force_hud: bool,
    pub driver_profile_own: bool,
    pub alerts_enabled: bool,
    pub vehicle: String,

    // Cluster Panel (24)
    pub cluster_layout: String,
    pub cluster_call_yield: bool,
    pub widget_media: bool,
    pub media_show_album: bool,
    pub widget_efficiency: bool,
    pub widget_performance: bool,
    pub widget_health: bool,
    pub widget_order: String,
    pub widget_startup_mode: String,
    pub last_right_widget: String,
    pub below_speed_line1: String,
    pub below_speed_line2: String,
    pub gear_display: String,
    pub cabin_temp_display: bool,
    pub hv_soc_gauge: bool,
    pub ice_charge_bar: bool,
    pub temp_gauge_overlay: String,
    pub brake_indicator: String,
    pub corner_left_display: String,
    pub corner_right_display: String,
    pub cluster_nudge_x: i32,
    pub cluster_nudge_y: i32,
    pub gear_digit_x: i32,
    pub gear_digit_warn_ack: bool,

    // Cluster Map-Only 0x100 (8)
    pub map_left_display: String,
    pub map_right_display: String,
    pub map_right_gear: bool,
    pub map_right_brake: String,
    pub map_left_x: i32,
    pub map_left_y: i32,
    pub map_right_x: i32,
    pub map_right_y: i32,

    // HUD (11 = 8 existing + 3 v9)
    pub hud_nav_mode: String,
    pub hud_nav_alerts: String,
    pub hud_headway: String,
    pub hud_right_slot: String,
    pub hud_color_theme: String,
    pub hud_left_yield: String,
    pub hud_line1: String,
    pub hud_line2: String,
    pub hud_line3: String,
    pub hud_nudge_x: i32,
    pub hud_nudge_y: i32,

    // Smart Alerts & Thresholds (9)
    pub alert_tires: bool,
    pub alert_thermals: bool,
    pub alert_electrical: bool,
    pub alert_brakes: bool,
    pub alert_cold_rpm: bool,
    #[serde(rename = "coldOilC")]
    pub cold_oil_c: i32,
    #[serde(rename = "oilWarnC")]
    pub oil_warn_c: i32,
    #[serde(rename = "coolantWarnC")]
    pub coolant_warn_c: i32,
    #[serde(rename = "gearboxWarnC")]
    pub gearbox_warn_c: i32,

    // Units & Demo (6)
    pub unit_system: String,
    pub temp_unit: String,
    pub ev_eff_unit: String,
    pub fuel_eff_unit: String,
    pub press_unit: String,
    pub demo: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: "auto".to_string(),
            cluster_slot_mode: "panel_only".to_string(),
            hud_mode: "on".to_string(),
            force_hud: false,
            driver_profile_own: false,
            alerts_enabled: true,
            vehicle: "auto".to_string(),

            cluster_layout: "auto".to_string(),
            cluster_call_yield: false,
            widget_media: true,
            media_show_album: false,
            widget_efficiency: true,
            widget_performance: true,
            widget_health: true,
            widget_order: DEFAULT_WIDGET_ORDER.to_string(),
            widget_startup_mode: "last_used".to_string(),
            last_right_widget: String::new(),
            below_speed_line1: "efficiency".to_string(),
            below_speed_line2: "power".to_string(),
            gear_display: "next_to_d".to_string(),
            cabin_temp_display: true,
            hv_soc_gauge: true,
            ice_charge_bar: true,
            temp_gauge_overlay: "auto".to_string(),
            brake_indicator: "auto".to_string(),
            corner_left_display: "auto".to_string(),
            corner_right_display: "auto".to_string(),
            cluster_nudge_x: 0,
            cluster_nudge_y: 0,
            gear_digit_x: 1461,
            gear_digit_warn_ack: false,

            map_left_display: "auto".to_string(),
            map_right_display: "auto".to_string(),
            map_right_gear: true,
            map_right_brake: "auto".to_string(),
            map_left_x: 0,
            map_left_y: 0,
            map_right_x: 0,
            map_right_y: 0,

            hud_nav_mode: "own_nav_minimap".to_string(),
            hud_nav_alerts: "show_and_yield".to_string(),
            hud_headway: "full".to_string(),
            hud_right_slot: "auto".to_string(),
            hud_color_theme: "auto".to_string(),
            hud_left_yield: "auto".to_string(),
            hud_line1: "efficiency_gear".to_string(),
            hud_line2: "power".to_string(),
            hud_line3: "auto".to_string(),
            hud_nudge_x: 0,
            hud_nudge_y: 0,

            alert_tires: true,
            alert_thermals: true,
            alert_electrical: true,
            alert_brakes: true,
            alert_cold_rpm: false,
            cold_oil_c: 75,
            oil_warn_c: 118,
            coolant_warn_c: 108,
            gearbox_warn_c: 105,

            unit_system: "auto".to_string(),
            temp_unit: "auto".to_string(),
            ev_eff_unit: "auto".to_string(),
            fuel_eff_unit: "auto".to_string(),
            press_unit: "auto".to_string(),
            demo: "auto".to_string(),
        }
    }
}

/// Normalize a comma-separated (or legacy-aliased) right-widget order into a canonical
/// 4-element permutation of `media,efficiency,performance,health`.
pub fn normalize_widget_order(raw: &str) -> String {
    let mut out = Vec::with_capacity(WIDGET_IDS.len());
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        let tok = part.trim().to_ascii_lowercase();
        let canonical = match tok.as_str() {
            "media" => Some("media"),
            "efficiency" | "consumption" | "trip" => Some("efficiency"),
            "performance" | "thermals" | "brakes" => Some("performance"),
            "health" | "tpms" | "electrical" => Some("health"),
            _ => None,
        };
        if let Some(id) = canonical {
            if seen.insert(id) {
                out.push(id);
            }
        }
    }
    for &id in WIDGET_IDS {
        if seen.insert(id) {
            out.push(id);
        }
    }
    out.join(",")
}

/// Return the position-guide target associated with a setting key, if any.
pub fn position_guide_for_setting(key: &str) -> Option<&'static str> {
    match key {
        "clusterNudgeX" | "clusterNudgeY" => Some("cluster"),
        "gearDigitX" => Some("gear_d"),
        "mapLeftX" | "mapLeftY" => Some("map_left"),
        "mapRightX" | "mapRightY" => Some("map_right"),
        "hudNudgeX" | "hudNudgeY" => Some("hud"),
        _ => None,
    }
}

impl Settings {
    /// Load settings from a raw JSON object, normalizing legacy keys & invalid values safely.
    pub fn from_json_with_legacy(raw: &Value) -> (Self, bool) {
        let mut settings = Self::default();
        let mut migrated = false;
        let Some(obj) = raw.as_object() else {
            return (settings, false);
        };

        // First apply legacy key mappings so explicit modern keys below take precedence.
        if let Some(Value::String(rwm)) = obj.get("rightWidgetMode") {
            migrated = true;
            match rwm.as_str() {
                "media" => {
                    settings.widget_media = true;
                    settings.widget_efficiency = false;
                }
                "trip" => {
                    settings.widget_media = false;
                    settings.widget_efficiency = true;
                }
                "off" => {
                    settings.widget_media = false;
                    settings.widget_efficiency = false;
                }
                _ => {
                    settings.widget_media = true;
                    settings.widget_efficiency = true;
                }
            }
        }
        if !obj.contains_key("widgetEfficiency") {
            if let Some(Value::Bool(b)) = obj.get("widgetTrip") {
                settings.widget_efficiency = *b;
                migrated = true;
            } else if let Some(Value::Bool(b)) = obj.get("widgetConsumption") {
                settings.widget_efficiency = *b;
                migrated = true;
            }
        }
        if !obj.contains_key("widgetHealth") {
            if let Some(Value::Bool(b)) = obj.get("widgetTpms") {
                settings.widget_health = *b;
                migrated = true;
            }
        }
        if obj.contains_key("enabled") || obj.contains_key("displayTarget") {
            migrated = true;
            let enabled = obj.get("enabled").and_then(Value::as_bool);
            let target = obj.get("displayTarget").and_then(Value::as_str);
            if enabled == Some(false) {
                settings.cluster_slot_mode = "off".to_string();
                settings.hud_mode = "off".to_string();
            } else if target == Some("cluster") {
                settings.hud_mode = "off".to_string();
            } else if target == Some("hud") {
                settings.cluster_slot_mode = "off".to_string();
            }
        }
        if let Some(Value::Bool(sa)) = obj.get("smartAlerts") {
            migrated = true;
            if !*sa && !obj.contains_key("alertsEnabled") {
                settings.alerts_enabled = false;
            }
        }

        // Apply modern keys with strict validation, ignoring unknown / `_reset_*` keys cleanly.
        for (k, v) in obj {
            if k.starts_with('_') {
                continue;
            }
            if k == "widgetOrder" {
                if let Some(s) = v.as_str() {
                    let norm = normalize_widget_order(s);
                    if norm != s {
                        migrated = true;
                    }
                    settings.widget_order = norm;
                } else if let Some(arr) = v.as_array() {
                    let joined: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
                    settings.widget_order = normalize_widget_order(&joined.join(","));
                    migrated = true;
                }
                continue;
            }
            if k == "hudNavAlerts" && v.as_str() == Some("off") {
                settings.hud_nav_alerts = "always_show".to_string();
                migrated = true;
                continue;
            }
            let _ = settings.set_value(k, v);
        }

        // Keep explicit legacy display override when modern keys were absent.
        if obj.get("enabled") == Some(&Value::Bool(false)) && !obj.contains_key("clusterSlotMode")
        {
            settings.cluster_slot_mode = "off".to_string();
        }
        if obj.get("enabled") == Some(&Value::Bool(false)) && !obj.contains_key("hudMode") {
            settings.hud_mode = "off".to_string();
        }

        (settings, migrated)
    }

    /// Serialize all 65 keys to a JSON object map.
    pub fn to_json_map(&self) -> Map<String, Value> {
        match serde_json::to_value(self) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        }
    }

    /// Serialize plain settings for driver profile storage (omits `driverProfileOwn`).
    pub fn to_profile_map(&self) -> Map<String, Value> {
        let mut map = self.to_json_map();
        map.remove("driverProfileOwn");
        map
    }

    /// Apply a stored driver-profile map onto settings and set `driver_profile_own`.
    pub fn apply_profile_map(&mut self, map: &Map<String, Value>, own_flag: bool) {
        let mut merged = Self::default();
        for (k, v) in map {
            if k == "driverProfileOwn" || k.starts_with('_') {
                continue;
            }
            let _ = merged.set_value(k, v);
        }
        merged.driver_profile_own = own_flag;
        *self = merged;
    }

    /// Read a setting by its camelCase IPC key.
    pub fn get_value(&self, key: &str) -> Option<Value> {
        self.to_json_map().remove(key)
    }

    /// Validate and mutate a single setting by its camelCase IPC key.
    /// Returns the normalized stored `Value` on success.
    pub fn set_value(&mut self, key: &str, value: &Value) -> Result<Value, ConfigError> {
        match key {
            // Core & System (7)
            "language" => {
                let v = expect_choice(key, value, &["auto", "en", "es", "zh-CN", "ru"])?;
                self.language = v.to_string();
                Ok(Value::String(self.language.clone()))
            }
            "clusterSlotMode" => {
                let v = expect_choice(key, value, &["panel_only", "map_only", "off"])?;
                self.cluster_slot_mode = v.to_string();
                Ok(Value::String(self.cluster_slot_mode.clone()))
            }
            "hudMode" => {
                let v = expect_choice(key, value, &["on", "off"])?;
                self.hud_mode = v.to_string();
                Ok(Value::String(self.hud_mode.clone()))
            }
            "forceHud" => {
                self.force_hud = expect_bool(key, value)?;
                Ok(Value::Bool(self.force_hud))
            }
            "driverProfileOwn" => {
                self.driver_profile_own = expect_bool(key, value)?;
                Ok(Value::Bool(self.driver_profile_own))
            }
            "alertsEnabled" => {
                self.alerts_enabled = expect_bool(key, value)?;
                Ok(Value::Bool(self.alerts_enabled))
            }
            "vehicle" => {
                let v = expect_choice(key, value, &["auto", "phev", "ice", "bev"])?;
                self.vehicle = v.to_string();
                Ok(Value::String(self.vehicle.clone()))
            }

            // Cluster Panel (24)
            "clusterLayout" => {
                let v = expect_choice(key, value, &["auto", "standard", "m_compat"])?;
                self.cluster_layout = v.to_string();
                Ok(Value::String(self.cluster_layout.clone()))
            }
            "clusterCallYield" => {
                self.cluster_call_yield = expect_bool(key, value)?;
                Ok(Value::Bool(self.cluster_call_yield))
            }
            "widgetMedia" => {
                self.widget_media = expect_bool(key, value)?;
                Ok(Value::Bool(self.widget_media))
            }
            "mediaShowAlbum" => {
                self.media_show_album = expect_bool(key, value)?;
                Ok(Value::Bool(self.media_show_album))
            }
            "widgetEfficiency" => {
                self.widget_efficiency = expect_bool(key, value)?;
                Ok(Value::Bool(self.widget_efficiency))
            }
            "widgetPerformance" => {
                self.widget_performance = expect_bool(key, value)?;
                Ok(Value::Bool(self.widget_performance))
            }
            "widgetHealth" => {
                self.widget_health = expect_bool(key, value)?;
                Ok(Value::Bool(self.widget_health))
            }
            "widgetOrder" => {
                let s = value.as_str().ok_or_else(|| ConfigError::InvalidValue {
                    key: key.to_string(),
                    detail: "expected string".to_string(),
                })?;
                self.widget_order = normalize_widget_order(s);
                Ok(Value::String(self.widget_order.clone()))
            }
            "widgetStartupMode" => {
                let v = expect_choice(key, value, &["last_used", "first"])?;
                self.widget_startup_mode = v.to_string();
                Ok(Value::String(self.widget_startup_mode.clone()))
            }
            "lastRightWidget" => {
                let v = expect_choice(
                    key,
                    value,
                    &["", "media", "efficiency", "performance", "health", "off"],
                )?;
                self.last_right_widget = v.to_string();
                Ok(Value::String(self.last_right_widget.clone()))
            }
            "belowSpeedLine1" => {
                let v = expect_choice(key, value, &["efficiency", "off"])?;
                self.below_speed_line1 = v.to_string();
                Ok(Value::String(self.below_speed_line1.clone()))
            }
            "belowSpeedLine2" => {
                let v = expect_choice(key, value, &["power", "off"])?;
                self.below_speed_line2 = v.to_string();
                Ok(Value::String(self.below_speed_line2.clone()))
            }
            "gearDisplay" => {
                let v = expect_choice(key, value, &["next_to_d", "below_speed", "off"])?;
                self.gear_display = v.to_string();
                Ok(Value::String(self.gear_display.clone()))
            }
            "cabinTempDisplay" => {
                self.cabin_temp_display = expect_bool(key, value)?;
                Ok(Value::Bool(self.cabin_temp_display))
            }
            "hvSocGauge" => {
                self.hv_soc_gauge = expect_bool(key, value)?;
                Ok(Value::Bool(self.hv_soc_gauge))
            }
            "iceChargeBar" => {
                self.ice_charge_bar = expect_bool(key, value)?;
                Ok(Value::Bool(self.ice_charge_bar))
            }
            "tempGaugeOverlay" => {
                let v = expect_choice(key, value, &["auto", "coolant", "oil", "batt", "off"])?;
                self.temp_gauge_overlay = v.to_string();
                Ok(Value::String(self.temp_gauge_overlay.clone()))
            }
            "brakeIndicator" => {
                let v = expect_choice(key, value, &["auto", "bar_num", "bar_only", "off"])?;
                self.brake_indicator = v.to_string();
                Ok(Value::String(self.brake_indicator.clone()))
            }
            "cornerLeftDisplay" => {
                let v = expect_choice(
                    key,
                    value,
                    &["auto", "oil_cool", "oil_gbx", "oil", "soc12", "off"],
                )?;
                self.corner_left_display = v.to_string();
                Ok(Value::String(self.corner_left_display.clone()))
            }
            "cornerRightDisplay" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "auto", "soc12", "batt", "hv_volts", "oil", "gbx", "v12", "iat", "soc",
                        "off",
                    ],
                )?;
                self.corner_right_display = v.to_string();
                Ok(Value::String(self.corner_right_display.clone()))
            }
            "clusterNudgeX" => {
                self.cluster_nudge_x = expect_int_step(key, value, -12, 12, 4)?;
                Ok(Value::from(self.cluster_nudge_x))
            }
            "clusterNudgeY" => {
                self.cluster_nudge_y = expect_int_step(key, value, -12, 12, 4)?;
                Ok(Value::from(self.cluster_nudge_y))
            }
            "gearDigitX" => {
                self.gear_digit_x = expect_int_step(key, value, 1429, 1463, 1)?;
                Ok(Value::from(self.gear_digit_x))
            }
            "gearDigitWarnAck" => {
                self.gear_digit_warn_ack = expect_bool(key, value)?;
                Ok(Value::Bool(self.gear_digit_warn_ack))
            }

            // Cluster Map-Only 0x100 (8)
            "mapLeftDisplay" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "auto",
                        "oil_cool",
                        "oil_gbx",
                        "oil",
                        "soc12",
                        "eff_power",
                        "hv_temp",
                        "off",
                    ],
                )?;
                self.map_left_display = v.to_string();
                Ok(Value::String(self.map_left_display.clone()))
            }
            "mapRightDisplay" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "auto", "soc12", "batt", "hv_volts", "oil", "gbx", "v12", "iat", "soc",
                        "cabin", "off",
                    ],
                )?;
                self.map_right_display = v.to_string();
                Ok(Value::String(self.map_right_display.clone()))
            }
            "mapRightGear" => {
                self.map_right_gear = expect_bool(key, value)?;
                Ok(Value::Bool(self.map_right_gear))
            }
            "mapRightBrake" => {
                let v = expect_choice(key, value, &["auto", "bar_num", "bar_only", "off"])?;
                self.map_right_brake = v.to_string();
                Ok(Value::String(self.map_right_brake.clone()))
            }
            "mapLeftX" => {
                self.map_left_x = expect_int_step(key, value, -48, 48, 4)?;
                Ok(Value::from(self.map_left_x))
            }
            "mapLeftY" => {
                self.map_left_y = expect_int_step(key, value, -48, 48, 4)?;
                Ok(Value::from(self.map_left_y))
            }
            "mapRightX" => {
                self.map_right_x = expect_int_step(key, value, -48, 48, 4)?;
                Ok(Value::from(self.map_right_x))
            }
            "mapRightY" => {
                self.map_right_y = expect_int_step(key, value, -48, 48, 4)?;
                Ok(Value::from(self.map_right_y))
            }

            // HUD (11)
            "hudNavMode" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "own_nav_keep",
                        "own_nav_minimap",
                        "yield_lanes",
                        "yield_route",
                    ],
                )?;
                self.hud_nav_mode = v.to_string();
                Ok(Value::String(self.hud_nav_mode.clone()))
            }
            "hudNavAlerts" => {
                let s = value.as_str().ok_or_else(|| ConfigError::InvalidValue {
                    key: key.to_string(),
                    detail: "expected string".to_string(),
                })?;
                let normalized = if s == "off" { "always_show" } else { s };
                if !matches!(normalized, "always_show" | "show_and_yield" | "yield_only") {
                    return Err(ConfigError::InvalidValue {
                        key: key.to_string(),
                        detail: format!("unsupported choice '{s}'"),
                    });
                }
                self.hud_nav_alerts = normalized.to_string();
                Ok(Value::String(self.hud_nav_alerts.clone()))
            }
            "hudHeadway" => {
                let v = expect_choice(key, value, &["full", "compact", "off"])?;
                self.hud_headway = v.to_string();
                Ok(Value::String(self.hud_headway.clone()))
            }
            "hudRightSlot" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "auto",
                        "power",
                        "rpm_boost",
                        "rpm_torque",
                        "hv_soc",
                        "oil_coolant",
                        "off",
                    ],
                )?;
                self.hud_right_slot = v.to_string();
                Ok(Value::String(self.hud_right_slot.clone()))
            }
            "hudColorTheme" => {
                let v = expect_choice(
                    key,
                    value,
                    &["auto", "platinum", "cyan", "amber", "crimson"],
                )?;
                self.hud_color_theme = v.to_string();
                Ok(Value::String(self.hud_color_theme.clone()))
            }
            "hudLeftYield" => {
                let v = expect_choice(key, value, &["auto", "always_yield", "always_full"])?;
                self.hud_left_yield = v.to_string();
                Ok(Value::String(self.hud_left_yield.clone()))
            }
            "hudLine1" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "efficiency_gear",
                        "efficiency",
                        "power_gear",
                        "gear",
                        "soc",
                        "soc12",
                        "headway",
                        "temps",
                        "off",
                    ],
                )?;
                self.hud_line1 = v.to_string();
                Ok(Value::String(self.hud_line1.clone()))
            }
            "hudLine2" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "power",
                        "power_gear",
                        "gear",
                        "soc",
                        "soc12",
                        "soc_oil",
                        "headway",
                        "temps",
                        "off",
                    ],
                )?;
                self.hud_line2 = v.to_string();
                Ok(Value::String(self.hud_line2.clone()))
            }
            "hudLine3" => {
                let v = expect_choice(
                    key,
                    value,
                    &[
                        "auto", "brake", "soc", "temps", "soc_oil", "soc12", "headway", "gear",
                        "off",
                    ],
                )?;
                self.hud_line3 = v.to_string();
                Ok(Value::String(self.hud_line3.clone()))
            }
            "hudNudgeX" => {
                self.hud_nudge_x = expect_int_step(key, value, -40, 40, 10)?;
                Ok(Value::from(self.hud_nudge_x))
            }
            "hudNudgeY" => {
                self.hud_nudge_y = expect_int_step(key, value, -40, 40, 10)?;
                Ok(Value::from(self.hud_nudge_y))
            }

            // Smart Alerts & Thresholds (9)
            "alertTires" => {
                self.alert_tires = expect_bool(key, value)?;
                Ok(Value::Bool(self.alert_tires))
            }
            "alertThermals" => {
                self.alert_thermals = expect_bool(key, value)?;
                Ok(Value::Bool(self.alert_thermals))
            }
            "alertElectrical" => {
                self.alert_electrical = expect_bool(key, value)?;
                Ok(Value::Bool(self.alert_electrical))
            }
            "alertBrakes" => {
                self.alert_brakes = expect_bool(key, value)?;
                Ok(Value::Bool(self.alert_brakes))
            }
            "alertColdRpm" => {
                self.alert_cold_rpm = expect_bool(key, value)?;
                Ok(Value::Bool(self.alert_cold_rpm))
            }
            "coldOilC" => {
                self.cold_oil_c = expect_int_range(key, value, 65, 85)?;
                Ok(Value::from(self.cold_oil_c))
            }
            "oilWarnC" => {
                self.oil_warn_c = expect_int_range(key, value, 105, 135)?;
                Ok(Value::from(self.oil_warn_c))
            }
            "coolantWarnC" => {
                self.coolant_warn_c = expect_int_range(key, value, 95, 120)?;
                Ok(Value::from(self.coolant_warn_c))
            }
            "gearboxWarnC" => {
                self.gearbox_warn_c = expect_int_range(key, value, 90, 125)?;
                Ok(Value::from(self.gearbox_warn_c))
            }

            // Units & Demo (6)
            "unitSystem" => {
                let v = expect_choice(key, value, &["auto", "us", "metric", "uk"])?;
                self.unit_system = v.to_string();
                Ok(Value::String(self.unit_system.clone()))
            }
            "tempUnit" => {
                let v = expect_choice(key, value, &["auto", "F", "C"])?;
                self.temp_unit = v.to_string();
                Ok(Value::String(self.temp_unit.clone()))
            }
            "evEffUnit" => {
                let v = expect_choice(key, value, &["auto", "mi_kwh", "kwh_100km", "wh_mi"])?;
                self.ev_eff_unit = v.to_string();
                Ok(Value::String(self.ev_eff_unit.clone()))
            }
            "fuelEffUnit" => {
                let v = expect_choice(
                    key,
                    value,
                    &["auto", "mpg_us", "mpg_uk", "l_100km", "km_l"],
                )?;
                self.fuel_eff_unit = v.to_string();
                Ok(Value::String(self.fuel_eff_unit.clone()))
            }
            "pressUnit" => {
                let v = expect_choice(key, value, &["auto", "psi", "bar"])?;
                self.press_unit = v.to_string();
                Ok(Value::String(self.press_unit.clone()))
            }
            "demo" => {
                let v = expect_choice(key, value, &["auto", "phev", "charging", "ice", "bev", "off"])?;
                self.demo = v.to_string();
                Ok(Value::String(self.demo.clone()))
            }
            _ => Err(ConfigError::UnknownSetting(key.to_string())),
        }
    }
}

fn expect_bool(key: &str, val: &Value) -> Result<bool, ConfigError> {
    val.as_bool().ok_or_else(|| ConfigError::InvalidValue {
        key: key.to_string(),
        detail: "expected boolean".to_string(),
    })
}

fn expect_choice<'a>(key: &str, val: &'a Value, choices: &[&str]) -> Result<&'a str, ConfigError> {
    let s = val.as_str().ok_or_else(|| ConfigError::InvalidValue {
        key: key.to_string(),
        detail: "expected string".to_string(),
    })?;
    if choices.contains(&s) {
        Ok(s)
    } else {
        Err(ConfigError::InvalidValue {
            key: key.to_string(),
            detail: format!("unsupported choice '{s}'"),
        })
    }
}

fn expect_int_range(key: &str, val: &Value, min: i32, max: i32) -> Result<i32, ConfigError> {
    let n = val
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
        .ok_or_else(|| ConfigError::InvalidValue {
            key: key.to_string(),
            detail: "expected integer".to_string(),
        })?;
    if n < min || n > max {
        return Err(ConfigError::InvalidValue {
            key: key.to_string(),
            detail: format!("value {n} outside allowed range {min}..={max}"),
        });
    }
    Ok(n)
}

fn expect_int_step(
    key: &str,
    val: &Value,
    min: i32,
    max: i32,
    step: i32,
) -> Result<i32, ConfigError> {
    let n = expect_int_range(key, val, min, max)?;
    if step > 1 && (n - min) % step != 0 {
        return Err(ConfigError::InvalidValue {
            key: key.to_string(),
            detail: format!("value {n} is not aligned to step {step}"),
        });
    }
    Ok(n)
}

/// Atomically write bytes to `path` via temp file + `0640` permissions + `sync_all` + `rename`.
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), ConfigError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| ConfigError::Io(e.to_string()))?;
    }
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cluster"),
        std::process::id(),
        seq
    );
    let tmp_path = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(ConfigError::Io(e.to_string()));
    }

    let group_gid = lookup_group_gid("tm_oap_app");
    let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o640));
    apply_log_permissions(&tmp_path, group_gid);

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(ConfigError::Io(e.to_string()));
    }
    if let Some(parent) = path.parent() {
        if let Ok(dir_f) = File::open(parent) {
            let _ = dir_f.sync_all();
        }
    }
    Ok(())
}

/// Persistent settings store backed by `<data_dir>/settings.json`.
pub struct SettingsStore {
    path: PathBuf,
    current: Settings,
}

impl SettingsStore {
    pub fn load(data_dir: &Path, logger: Option<&DaemonLogger>) -> Result<Self, ConfigError> {
        fs::create_dir_all(data_dir).map_err(|e| ConfigError::Io(e.to_string()))?;
        let path = data_dir.join(SETTINGS_FILE_NAME);
        let mut store = Self {
            path,
            current: Settings::default(),
        };

        match fs::read_to_string(&store.path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(parsed) => {
                    let (settings, migrated) = Settings::from_json_with_legacy(&parsed);
                    store.current = settings;
                    if migrated {
                        store.save()?;
                    }
                }
                Err(err) => {
                    let ts = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let backup = store
                        .path
                        .with_file_name(format!("{SETTINGS_FILE_NAME}.corrupt-{ts}"));
                    let _ = fs::rename(&store.path, &backup);
                    if let Some(log) = logger {
                        log.warn(&format!(
                            "settings.json corrupt ({err}); backed up to {} and reinitialized",
                            backup.display()
                        ));
                    }
                    store.save()?;
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                store.save()?;
            }
            Err(e) => return Err(ConfigError::Io(e.to_string())),
        }

        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn snapshot(&self) -> Settings {
        self.current.clone()
    }

    pub fn replace(&mut self, next: Settings) -> Result<(), ConfigError> {
        self.current = next;
        self.save()
    }

    pub fn set(&mut self, key: &str, value: &Value) -> Result<Value, ConfigError> {
        let mut candidate = self.current.clone();
        let normalized = candidate.set_value(key, value)?;
        self.current = candidate;
        self.save()?;
        Ok(normalized)
    }

    /// Atomic all-or-nothing multi-key settings mutation.
    pub fn set_many(&mut self, entries: &Map<String, Value>) -> Result<(), ConfigError> {
        let mut candidate = self.current.clone();
        for (k, v) in entries {
            candidate.set_value(k, v)?;
        }
        self.current = candidate;
        self.save()
    }

    pub fn reset_widget_order(&mut self) -> Result<String, ConfigError> {
        self.current.widget_order = DEFAULT_WIDGET_ORDER.to_string();
        self.save()?;
        Ok(self.current.widget_order.clone())
    }

    pub fn save(&self) -> Result<(), ConfigError> {
        let mut bytes = serde_json::to_vec_pretty(&self.current)
            .map_err(|e| ConfigError::Io(e.to_string()))?;
        bytes.push(b'\n');
        write_file_atomic(&self.path, &bytes)
    }
}

/// Interactive backdrop curve calibration store (`backdrop_calibration.json`).
pub struct BackdropCalibrationStore {
    file_path: PathBuf,
    mirror_path: Option<PathBuf>,
    state: BackdropCalState,
}

impl BackdropCalibrationStore {
    pub fn load(data_dir: &Path, mirror_path: Option<PathBuf>) -> Self {
        let file_path = data_dir.join(BACKDROP_CAL_FILE_NAME);
        let mut state = BackdropCalState {
            path: file_path.to_string_lossy().into_owned(),
            ..BackdropCalState::default()
        };
        if let Ok(raw) = fs::read_to_string(&file_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let geom = parse_wing_geometry_json(&val);
                state.geometry = geom;
                state.is_custom = true;
                state.saved = true;
            }
        }
        sync_cal_coords(&mut state);
        Self {
            file_path,
            mirror_path,
            state,
        }
    }

    pub fn state(&self) -> BackdropCalState {
        self.state.clone()
    }

    pub fn set_active(&mut self, active: bool) -> BackdropCalState {
        self.state.active = active;
        self.state()
    }

    pub fn set_curve(&mut self, curve: &str) -> Result<BackdropCalState, ConfigError> {
        if !CAL_CURVES.contains(&curve) {
            return Err(ConfigError::InvalidValue {
                key: "curve".to_string(),
                detail: format!("unsupported curve '{curve}'"),
            });
        }
        self.state.curve = curve.to_string();
        self.state.point_idx = 0;
        sync_cal_coords(&mut self.state);
        Ok(self.state())
    }

    pub fn set_step(&mut self, step: i32) -> Result<BackdropCalState, ConfigError> {
        if !CAL_STEPS.contains(&step) {
            return Err(ConfigError::InvalidValue {
                key: "step".to_string(),
                detail: format!("unsupported step {step}"),
            });
        }
        self.state.step = step;
        Ok(self.state())
    }

    pub fn prev_point(&mut self) -> BackdropCalState {
        let count = curve_len(&self.state.geometry, &self.state.curve);
        if count > 1 {
            self.state.point_idx = (self.state.point_idx + count - 1) % count;
        }
        sync_cal_coords(&mut self.state);
        self.state()
    }

    pub fn next_point(&mut self) -> BackdropCalState {
        let count = curve_len(&self.state.geometry, &self.state.curve);
        if count > 1 {
            self.state.point_idx = (self.state.point_idx + 1) % count;
        }
        sync_cal_coords(&mut self.state);
        self.state()
    }

    pub fn nudge(&mut self, dx: i32, dy: i32) -> BackdropCalState {
        let curve = self.state.curve.clone();
        match curve.as_str() {
            "bottom" => {
                self.state.geometry.bottom_y = (self.state.geometry.bottom_y + dy).clamp(520, 650);
            }
            "top" | "handleBottom" => {
                let (max_x, min_y, max_y) = if curve == "handleBottom" {
                    (1540, 80, 240)
                } else {
                    (1795, 76, 460)
                };
                let arr = if curve == "top" {
                    &mut self.state.geometry.top
                } else {
                    &mut self.state.geometry.handle_bottom
                };
                if !arr.is_empty() {
                    let i = self.state.point_idx.min(arr.len() - 1);
                    let next_x = (arr[i][0] + dx).clamp(1220, max_x);
                    let next_y = (arr[i][1] + dy).clamp(min_y, max_y);
                    arr[i] = [next_x, next_y];
                    sanitize_curve_inplace(arr, 1220, max_x, min_y, max_y);
                    if let Some(pos) = arr.iter().position(|p| p[0] == next_x && p[1] == next_y) {
                        self.state.point_idx = pos;
                    }
                }
            }
            "outer" | "inner" => {
                let (min_y, max_y, min_x, max_x) = if curve == "outer" {
                    (80, 650, 1240, 1795)
                } else {
                    (76, 650, 1220, 1760)
                };
                let arr = if curve == "outer" {
                    &mut self.state.geometry.outer
                } else {
                    &mut self.state.geometry.inner
                };
                if !arr.is_empty() {
                    let i = self.state.point_idx.min(arr.len() - 1);
                    let next_y = (arr[i][0] + dy).clamp(min_y, max_y);
                    let next_x = (arr[i][1] + dx).clamp(min_x, max_x);
                    arr[i] = [next_y, next_x];
                    sanitize_curve_inplace(arr, min_y, max_y, min_x, max_x);
                    if let Some(pos) = arr.iter().position(|p| p[0] == next_y && p[1] == next_x) {
                        self.state.point_idx = pos;
                    }
                }
            }
            _ => {}
        }
        self.state.geometry.rev = self.state.geometry.rev.saturating_add(1);
        self.state.geometry.is_custom = true;
        self.state.is_custom = true;
        self.state.saved = false;
        sync_cal_coords(&mut self.state);
        self.state()
    }

    pub fn add_point(&mut self) -> BackdropCalState {
        let curve = self.state.curve.clone();
        let arr_opt = match curve.as_str() {
            "top" => Some(&mut self.state.geometry.top),
            "handleBottom" => Some(&mut self.state.geometry.handle_bottom),
            "outer" => Some(&mut self.state.geometry.outer),
            "inner" => Some(&mut self.state.geometry.inner),
            _ => None,
        };
        if let Some(arr) = arr_opt {
            if arr.len() >= 2 && arr.len() < 40 {
                let i = self.state.point_idx.min(arr.len() - 1);
                let j = if i + 1 < arr.len() { i + 1 } else { i - 1 };
                let a = arr[i.min(j)];
                let b = arr[i.max(j)];
                let mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
                let ins = i.min(j) + 1;
                arr.insert(ins, mid);
                self.state.point_idx = ins;
                self.state.geometry.rev = self.state.geometry.rev.saturating_add(1);
                self.state.geometry.is_custom = true;
                self.state.is_custom = true;
                self.state.saved = false;
            }
        }
        sync_cal_coords(&mut self.state);
        self.state()
    }

    pub fn del_point(&mut self) -> BackdropCalState {
        let curve = self.state.curve.clone();
        let arr_opt = match curve.as_str() {
            "top" => Some(&mut self.state.geometry.top),
            "handleBottom" => Some(&mut self.state.geometry.handle_bottom),
            "outer" => Some(&mut self.state.geometry.outer),
            "inner" => Some(&mut self.state.geometry.inner),
            _ => None,
        };
        if let Some(arr) = arr_opt {
            if arr.len() > 2 {
                let i = self.state.point_idx.min(arr.len() - 1);
                arr.remove(i);
                self.state.point_idx = i.min(arr.len() - 1);
                self.state.geometry.rev = self.state.geometry.rev.saturating_add(1);
                self.state.geometry.is_custom = true;
                self.state.is_custom = true;
                self.state.saved = false;
            }
        }
        sync_cal_coords(&mut self.state);
        self.state()
    }

    pub fn save(&mut self) -> Result<BackdropCalState, ConfigError> {
        let doc = serde_json::json!({
            "version": 2,
            "savedAt": format_utc_now(),
            "WING_TOP_Y": self.state.geometry.top,
            "WING_HANDLE_BOTTOM_Y": self.state.geometry.handle_bottom,
            "WING_OUTER_X": self.state.geometry.outer,
            "WING_INNER_X": self.state.geometry.inner,
            "WING_BOTTOM_Y": self.state.geometry.bottom_y,
        });
        let mut bytes =
            serde_json::to_vec_pretty(&doc).map_err(|e| ConfigError::Io(e.to_string()))?;
        bytes.push(b'\n');

        write_file_atomic(&self.file_path, &bytes)?;
        if let Some(ref mirror) = self.mirror_path {
            let _ = write_file_atomic(mirror, &bytes);
        }
        self.state.saved = true;
        self.state.path = self.file_path.to_string_lossy().into_owned();
        Ok(self.state())
    }

    pub fn reset(&mut self) -> BackdropCalState {
        let rev = self.state.geometry.rev.saturating_add(1);
        self.state.geometry = WingGeometry {
            rev,
            ..WingGeometry::default()
        };
        self.state.point_idx = 0;
        self.state.is_custom = false;
        self.state.saved = false;
        sync_cal_coords(&mut self.state);
        self.state()
    }
}

fn curve_len(g: &WingGeometry, curve: &str) -> usize {
    match curve {
        "top" => g.top.len(),
        "handleBottom" => g.handle_bottom.len(),
        "outer" => g.outer.len(),
        "inner" => g.inner.len(),
        "bottom" => 1,
        _ => g.outer.len(),
    }
}

fn sync_cal_coords(st: &mut BackdropCalState) {
    st.bottom_y = st.geometry.bottom_y;
    match st.curve.as_str() {
        "top" => {
            st.count = st.geometry.top.len();
            if st.point_idx >= st.count {
                st.point_idx = st.count.saturating_sub(1);
            }
            let p = st
                .geometry
                .top
                .get(st.point_idx)
                .copied()
                .unwrap_or([1246, 92]);
            st.x = p[0];
            st.y = p[1];
        }
        "handleBottom" => {
            st.count = st.geometry.handle_bottom.len();
            if st.point_idx >= st.count {
                st.point_idx = st.count.saturating_sub(1);
            }
            let p = st
                .geometry
                .handle_bottom
                .get(st.point_idx)
                .copied()
                .unwrap_or([1246, 92]);
            st.x = p[0];
            st.y = p[1];
        }
        "inner" => {
            st.count = st.geometry.inner.len();
            if st.point_idx >= st.count {
                st.point_idx = st.count.saturating_sub(1);
            }
            let p = st
                .geometry
                .inner
                .get(st.point_idx)
                .copied()
                .unwrap_or([122, 1364]);
            st.x = p[1];
            st.y = p[0];
        }
        "bottom" => {
            st.count = 1;
            st.point_idx = 0;
            st.x = 1500;
            st.y = st.geometry.bottom_y;
        }
        _ => {
            st.curve = "outer".to_string();
            st.count = st.geometry.outer.len();
            if st.point_idx >= st.count {
                st.point_idx = st.count.saturating_sub(1);
            }
            let p = st
                .geometry
                .outer
                .get(st.point_idx)
                .copied()
                .unwrap_or([110, 1445]);
            st.x = p[1];
            st.y = p[0];
        }
    }
}

fn sanitize_curve_inplace(pts: &mut [[i32; 2]], min_a: i32, max_a: i32, min_b: i32, max_b: i32) {
    for p in pts.iter_mut() {
        p[0] = p[0].clamp(min_a, max_a);
        p[1] = p[1].clamp(min_b, max_b);
    }
    pts.sort_by_key(|p| p[0]);
    for i in 1..pts.len() {
        if pts[i][0] <= pts[i - 1][0] {
            pts[i][0] = (pts[i - 1][0] + 1).min(max_a);
        }
    }
}

fn parse_pts(val: Option<&Value>) -> Option<Vec<[i32; 2]>> {
    let arr = val?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let pair = item.as_array()?;
        if pair.len() < 2 {
            continue;
        }
        let a = pair[0].as_f64()?;
        let b = pair[1].as_f64()?;
        if a.is_finite() && b.is_finite() {
            out.push([a.round() as i32, b.round() as i32]);
        }
    }
    if out.len() >= 2 {
        Some(out)
    } else {
        None
    }
}

/// Parse `backdrop_calibration.json` accepting both canonical uppercase keys,
/// lowercase keys, and legacy v0.9.10 `WING_INNER_X` pan-handle split.
pub fn parse_wing_geometry_json(val: &Value) -> WingGeometry {
    let def = WingGeometry::default();
    let Some(obj) = val.as_object() else {
        return def;
    };

    let top_raw = parse_pts(obj.get("top").or_else(|| obj.get("WING_TOP_Y")));
    let mut handle_raw = parse_pts(
        obj.get("handleBottom")
            .or_else(|| obj.get("WING_HANDLE_BOTTOM_Y")),
    );
    let outer_raw = parse_pts(obj.get("outer").or_else(|| obj.get("WING_OUTER_X")));
    let mut inner_raw = parse_pts(obj.get("inner").or_else(|| obj.get("WING_INNER_X")));

    // Legacy v0.9.10 compatibility: split leading pan-handle points out of WING_INNER_X.
    if handle_raw.is_none() {
        if let Some(ref inner_pts) = inner_raw {
            if inner_pts.len() >= 4 {
                let mut lead_handle = Vec::new();
                let mut rest_inner = Vec::new();
                for &[py, px] in inner_pts {
                    if py <= 122 && px <= 1384 && rest_inner.is_empty() {
                        lead_handle.push([px, py]);
                        if py == 122 && px == 1384 {
                            rest_inner.push([py, px]);
                        }
                    } else {
                        rest_inner.push([py, px]);
                    }
                }
                if lead_handle.len() >= 2 && rest_inner.len() >= 2 {
                    let first_inner = rest_inner[0];
                    if lead_handle.last() != Some(&[first_inner[1], first_inner[0]]) {
                        lead_handle.push([first_inner[1], first_inner[0]]);
                    }
                    handle_raw = Some(lead_handle);
                    inner_raw = Some(rest_inner);
                }
            }
        }
    }

    let mut top = top_raw.unwrap_or(def.top);
    sanitize_curve_inplace(&mut top, 1220, 1795, 76, 460);
    let mut handle_bottom = handle_raw.unwrap_or(def.handle_bottom);
    sanitize_curve_inplace(&mut handle_bottom, 1220, 1540, 80, 240);
    let mut outer = outer_raw.unwrap_or(def.outer);
    sanitize_curve_inplace(&mut outer, 80, 650, 1240, 1795);
    let mut inner = inner_raw.unwrap_or(def.inner);
    sanitize_curve_inplace(&mut inner, 76, 650, 1220, 1760);

    let bottom_y = obj
        .get("bottomY")
        .or_else(|| obj.get("WING_BOTTOM_Y"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 520.0 && *n <= 650.0)
        .map(|n| n.round() as i32)
        .unwrap_or(def.bottom_y);

    WingGeometry {
        top,
        handle_bottom,
        outer,
        inner,
        bottom_y,
        rev: 2,
        is_custom: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_cfg_{}_{}_{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_has_exact_65_keys_and_validates_v9_hud_keys() {
        let mut s = Settings::default();
        let map = s.to_json_map();
        assert_eq!(map.len(), 65, "expected 65 setting keys, got {}", map.len());

        assert_eq!(s.hud_right_slot, "auto");
        assert_eq!(s.hud_color_theme, "auto");
        assert_eq!(s.hud_left_yield, "auto");

        s.set_value("hudRightSlot", &Value::from("rpm_boost"))
            .unwrap();
        s.set_value("hudColorTheme", &Value::from("cyan")).unwrap();
        s.set_value("hudLeftYield", &Value::from("always_yield"))
            .unwrap();
        assert_eq!(s.hud_right_slot, "rpm_boost");
        assert_eq!(s.hud_color_theme, "cyan");
        assert_eq!(s.hud_left_yield, "always_yield");

        // Reject invalid choices, wrong types, out-of-range ints, and unknown keys.
        assert!(matches!(
            s.set_value("hudColorTheme", &Value::from("neon_pink")),
            Err(ConfigError::InvalidValue { .. })
        ));
        assert!(matches!(
            s.set_value("clusterNudgeX", &Value::from(3)),
            Err(ConfigError::InvalidValue { .. })
        ));
        assert!(matches!(
            s.set_value("gearDigitX", &Value::from(1500)),
            Err(ConfigError::InvalidValue { .. })
        ));
        assert!(matches!(
            s.set_value("unknownKey", &Value::from(true)),
            Err(ConfigError::UnknownSetting(_))
        ));
    }

    #[test]
    fn legacy_keys_and_aliases_normalize_on_load() {
        let legacy = serde_json::json!({
            "enabled": false,
            "smartAlerts": false,
            "rightWidgetMode": "media",
            "hudNavAlerts": "off",
            "widgetOrder": "trip,tpms,media",
            "_reset_clusterSlotMode": 3
        });
        let (s, migrated) = Settings::from_json_with_legacy(&legacy);
        assert!(migrated);
        assert_eq!(s.cluster_slot_mode, "off");
        assert_eq!(s.hud_mode, "off");
        assert!(!s.alerts_enabled);
        assert!(s.widget_media);
        assert!(!s.widget_efficiency);
        assert_eq!(s.hud_nav_alerts, "always_show");
        assert_eq!(s.widget_order, "efficiency,health,media,performance");
    }

    #[test]
    fn settings_store_atomic_persistence_and_corrupt_recovery() {
        let dir = temp_dir("persist");
        {
            let mut store = SettingsStore::load(&dir, None).unwrap();
            store
                .set("hudColorTheme", &Value::from("crimson"))
                .unwrap();
            let mut batch = Map::new();
            batch.insert("hudNudgeX".to_string(), Value::from(20));
            batch.insert("hudNudgeY".to_string(), Value::from(-10));
            store.set_many(&batch).unwrap();

            // Atomic failure: one bad value must leave state untouched.
            let mut bad = Map::new();
            bad.insert("hudNudgeX".to_string(), Value::from(0));
            bad.insert("hudNudgeY".to_string(), Value::from(999));
            assert!(store.set_many(&bad).is_err());
            assert_eq!(store.snapshot().hud_nudge_x, 20);
        }

        // Reload persisted values.
        let reloaded = SettingsStore::load(&dir, None).unwrap();
        assert_eq!(reloaded.snapshot().hud_color_theme, "crimson");
        assert_eq!(reloaded.snapshot().hud_nudge_x, 20);
        assert_eq!(reloaded.snapshot().hud_nudge_y, -10);

        // Corrupt JSON triggers backup + clean defaults.
        fs::write(dir.join(SETTINGS_FILE_NAME), "{not valid json").unwrap();
        let recovered = SettingsStore::load(&dir, None).unwrap();
        assert_eq!(recovered.snapshot().hud_color_theme, "auto");
        let has_backup = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
        assert!(has_backup);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backdrop_calibration_edits_saves_reloads_and_parses_legacy() {
        let dir = temp_dir("cal");
        let mut cal = BackdropCalibrationStore::load(&dir, None);
        cal.set_active(true);
        cal.set_curve("top").unwrap();
        cal.set_step(5).unwrap();
        let before = cal.state();
        let after = cal.nudge(5, 2);
        assert_eq!(after.x, before.x + 5);
        assert_eq!(after.y, before.y + 2);
        assert!(after.is_custom);
        assert!(!after.saved);

        let added = cal.add_point();
        assert_eq!(added.count, before.count + 1);
        let saved = cal.save().unwrap();
        assert!(saved.saved);

        let reloaded = BackdropCalibrationStore::load(&dir, None);
        assert!(reloaded.state().is_custom);
        assert!(reloaded.state().saved);

        // Legacy v0.9.10 WING_INNER_X split compatibility.
        let legacy = serde_json::json!({
            "WING_INNER_X": [[92, 1246], [106, 1256], [122, 1384], [352, 1509], [600, 1416]],
            "WING_BOTTOM_Y": 602
        });
        let parsed = parse_wing_geometry_json(&legacy);
        assert_eq!(parsed.bottom_y, 602);
        assert!(parsed.handle_bottom.len() >= 3);
        assert!(parsed.inner.len() >= 3);

        let _ = fs::remove_dir_all(&dir);
    }
}
