//! v9 HUD Left-Side Occupation Detector (`hudLeftOccupied`) with 1.5s hold hysteresis
//! (Section 3.4 of `design/FEATURE_ROADMAP.md`).
//!
//! Combines passive SOME/IP signals (zero UDS cost):
//! 1. ADAS / Assisted Driving:
//!    - `TrafficSignDisplayControl.displayDriverAssistanceLongitudinal`
//!    - `DisplayDriverAssistanceLateralCoordinated` (`displaySteeringWheel`, `displayLaneMarkings`,
//!      `displayHooSymbol`, `displayArrows`)
//!    - `StatusDisplayXADAndSpeed.statusDisplayXAD`
//! 2. M View / Sport HUD / xOffroad (`KombiIF.statusHUDSelection`):
//!    - `statusSelectionRadiobuttonHUD`: `3` / `BEDIENUNG_RADIOBUTTON_M_ANSICHT`
//!    - `statusAdditionalDisplayHUD`: `3` (`FAS_ANZEIGE`), `4` (`SPORT_ANZEIGE`), `5` (`XOFFROAD_ANZEIGE`)
//!    - `statusSportDisplayHUD`: `5` (`PERMANENT`), `2` (`SPORT_MODUS` when `drive_mode == "sport"`),
//!      `3` (`S_GASSE` when `program` in `S`/`M`), `4` (`SPORT_S_GASSE` when `sport` or `S`/`M`)
//! 3. Hysteresis:
//!    - Immediate transition `false -> true` (never overlaps BMW's ADAS green car or M-Sport rev bar).
//!    - `1500ms` monotonic hold before collapsing `true -> false` so brief flickers never jump.
//! 4. Setting override `hudLeftYield`: `"auto"` | `"always_yield"` | `"always_full"`.

use crate::someip::codec::SomeipValue;

pub const HUD_LEFT_HOLD_MS: u64 = 1_500;

fn enum_num_and_upper(v: &SomeipValue) -> (Option<i64>, String) {
    let n = v.enum_value().or_else(|| v.as_i64());
    let s = v
        .enum_name()
        .or_else(|| v.as_str())
        .map(|x| x.trim().to_ascii_uppercase())
        .unwrap_or_default();
    (n, s)
}

/// Decode `TrafficSignDisplayControl.displayDriverAssistanceLongitudinal`.
pub fn decode_acc_longitudinal(v: &SomeipValue) -> (bool, String) {
    let xcc = v.field("dispXCC");
    let (xcc_n, xcc_s) = xcc
        .and_then(|o| o.field("dispXCCStatus"))
        .map(enum_num_and_upper)
        .unwrap_or((None, String::new()));
    let fn_active = xcc
        .and_then(|o| o.field("functionActive"))
        .and_then(SomeipValue::as_bool)
        .unwrap_or(false);
    let (long_n, long_s) = v
        .field("activeFuncLongitudinal")
        .map(enum_num_and_upper)
        .unwrap_or((None, String::new()));
    let (req_n, req_s) = v
        .field("dispRequestedSpeed")
        .and_then(|o| o.field("dispRequestedSpeedStatus"))
        .map(enum_num_and_upper)
        .unwrap_or((None, String::new()));
    let (sld_n, sld_s) = v
        .field("dispSLD")
        .and_then(|o| o.field("dispSLDStatus"))
        .map(enum_num_and_upper)
        .unwrap_or((None, String::new()));

    let xcc_on = matches!(xcc_n, Some(1 | 2)) || matches!(xcc_s.as_str(), "DISP_ACC" | "DISP_XCC");
    let long_on = matches!(long_n, Some(1 | 3)) || matches!(long_s.as_str(), "XCC_AKTIV" | "SLD_AKTIV");
    let req_on = matches!(req_n, Some(1 | 2))
        || matches!(
            req_s.as_str(),
            "DISP_OF_REQUESTED_SPEED_STANDBY" | "DISP_OF_REQUESTED_SPEED_ACTIVE"
        );
    let sld_on =
        matches!(sld_n, Some(1 | 2)) || matches!(sld_s.as_str(), "SLD_STANDBY" | "SLD_ACTIVE");

    let active = xcc_on || fn_active || long_on || req_on || sld_on;
    let raw = format!(
        "xcc={},act={},fn={},spd={}",
        if !xcc_s.is_empty() {
            xcc_s
        } else {
            xcc_n.map(|x| x.to_string()).unwrap_or_else(|| "-".into())
        },
        u8::from(fn_active),
        if !long_s.is_empty() {
            long_s
        } else {
            long_n.map(|x| x.to_string()).unwrap_or_else(|| "-".into())
        },
        if !req_s.is_empty() {
            req_s
        } else {
            req_n.map(|x| x.to_string()).unwrap_or_else(|| "-".into())
        },
    );
    (active, raw)
}

/// Decode `DisplayDriverAssistanceLateralCoordinated.displaySteeringWheel`.
pub fn decode_lateral_steering_wheel(v: &SomeipValue) -> (bool, String) {
    let field = v.field("steeringWheelDisplay").unwrap_or(v);
    let (n, s) = enum_num_and_upper(field);
    let active = n == Some(1) || s == "DISPLAY";
    let raw = format!(
        "sw={}",
        if !s.is_empty() {
            s
        } else {
            n.map(|x| x.to_string()).unwrap_or_else(|| "-".into())
        }
    );
    (active, raw)
}

/// Generic active check for lateral ADAS visual indicators (`displayLaneMarkings`,
/// `displayHooSymbol`, `displayArrows`).
pub fn decode_lateral_indicator_active(v: &SomeipValue) -> bool {
    if let Some(map) = v.as_struct() {
        for val in map.values() {
            if decode_lateral_indicator_active(val) {
                return true;
            }
        }
        return false;
    }
    if let Some(b) = v.as_bool() {
        return b;
    }
    let (n, s) = enum_num_and_upper(v);
    if !s.is_empty() {
        if s.contains("NO_")
            || s.contains("OFF")
            || s.contains("KEIN")
            || s.contains("INACTIVE")
            || s.contains("INVALID")
            || s.contains("UNBEFUELLT")
            || s.contains("UNGUELTIG")
            || s.contains("NONE")
            || s.contains("DUNKEL")
        {
            return false;
        }
        return true;
    }
    matches!(n, Some(x) if x > 0 && x < 14)
}

/// Decode `StatusDisplayXADAndSpeed.statusDisplayXAD`.
pub fn decode_xad_gap_active(v: &SomeipValue) -> (bool, String) {
    let field = v.field("statusDisplayGapInformation").unwrap_or(v);
    let (n, s) = enum_num_and_upper(field);
    let active = n == Some(2) || s == "GAP_ACTIVE";
    let raw = format!(
        "xad={}",
        if !s.is_empty() {
            s
        } else {
            n.map(|x| x.to_string()).unwrap_or_else(|| "-".into())
        }
    );
    (active, raw)
}

#[derive(Debug, Clone, Default)]
pub struct HudSelectionState {
    pub radio_button: Option<i64>,
    pub radio_button_name: String,
    pub additional_display: Option<i64>,
    pub additional_display_name: String,
    pub sport_display: Option<i64>,
    pub sport_display_name: String,
}

impl HudSelectionState {
    pub fn from_value(v: &SomeipValue) -> Self {
        let (rb_n, rb_s) = v
            .field("statusSelectionRadiobuttonHUD")
            .map(enum_num_and_upper)
            .unwrap_or((None, String::new()));
        let (ad_n, ad_s) = v
            .field("statusAdditionalDisplayHUD")
            .map(enum_num_and_upper)
            .unwrap_or((None, String::new()));
        let (sp_n, sp_s) = v
            .field("statusSportDisplayHUD")
            .map(enum_num_and_upper)
            .unwrap_or((None, String::new()));
        Self {
            radio_button: rb_n,
            radio_button_name: rb_s,
            additional_display: ad_n,
            additional_display_name: ad_s,
            sport_display: sp_n,
            sport_display_name: sp_s,
        }
    }

    pub fn is_left_occupied(&self, drive_mode: &str, program: Option<&str>) -> bool {
        let m_view = self.radio_button == Some(3)
            || self.radio_button_name == "BEDIENUNG_RADIOBUTTON_M_ANSICHT";
        if m_view {
            return true;
        }
        let addl = matches!(self.additional_display, Some(3..=5))
            || matches!(
                self.additional_display_name.as_str(),
                "FAS_ANZEIGE" | "SPORT_ANZEIGE" | "XOFFROAD_ANZEIGE"
            );
        if addl {
            return true;
        }
        let is_sport_mode = drive_mode.eq_ignore_ascii_case("sport");
        let is_s_or_m = matches!(program, Some("S" | "M"));
        let permanent =
            self.sport_display == Some(5) || self.sport_display_name == "PERMANENT";
        let sport_modus =
            self.sport_display == Some(2) || self.sport_display_name == "SPORT_MODUS";
        let s_gasse = self.sport_display == Some(3) || self.sport_display_name == "S_GASSE";
        let sport_s_gasse =
            self.sport_display == Some(4) || self.sport_display_name == "SPORT_S_GASSE";

        permanent
            || (sport_modus && is_sport_mode)
            || (s_gasse && is_s_or_m)
            || (sport_s_gasse && (is_sport_mode || is_s_or_m))
    }
}

#[derive(Debug, Clone)]
pub struct HudLeftYieldTracker {
    pub acc_long_active: bool,
    pub acc_long_raw: String,
    pub acc_steer_active: bool,
    pub acc_steer_raw: String,
    pub lateral_lanes_active: bool,
    pub lateral_hoo_active: bool,
    pub lateral_arrows_active: bool,
    pub xad_active: bool,
    pub xad_raw: String,
    pub hud_selection: HudSelectionState,

    hold_ms: u64,
    occupied: bool,
    cleared_since_ms: Option<u64>,
}

impl Default for HudLeftYieldTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl HudLeftYieldTracker {
    pub fn new() -> Self {
        Self {
            acc_long_active: false,
            acc_long_raw: String::new(),
            acc_steer_active: false,
            acc_steer_raw: String::new(),
            lateral_lanes_active: false,
            lateral_hoo_active: false,
            lateral_arrows_active: false,
            xad_active: false,
            xad_raw: String::new(),
            hud_selection: HudSelectionState::default(),
            hold_ms: HUD_LEFT_HOLD_MS,
            occupied: false,
            cleared_since_ms: None,
        }
    }

    pub fn feed_acc_longitudinal(&mut self, v: &SomeipValue) {
        let (act, raw) = decode_acc_longitudinal(v);
        self.acc_long_active = act;
        self.acc_long_raw = raw;
    }

    pub fn feed_steering_wheel(&mut self, v: &SomeipValue) {
        let (act, raw) = decode_lateral_steering_wheel(v);
        self.acc_steer_active = act;
        self.acc_steer_raw = raw;
    }

    pub fn feed_lane_markings(&mut self, v: &SomeipValue) {
        self.lateral_lanes_active = decode_lateral_indicator_active(v);
    }

    pub fn feed_hoo_symbol(&mut self, v: &SomeipValue) {
        self.lateral_hoo_active = decode_lateral_indicator_active(v);
    }

    pub fn feed_arrows(&mut self, v: &SomeipValue) {
        self.lateral_arrows_active = decode_lateral_indicator_active(v);
    }

    pub fn feed_xad(&mut self, v: &SomeipValue) {
        let (act, raw) = decode_xad_gap_active(v);
        self.xad_active = act;
        self.xad_raw = raw;
    }

    pub fn feed_hud_selection(&mut self, v: &SomeipValue) {
        self.hud_selection = HudSelectionState::from_value(v);
    }

    pub fn clear_adas(&mut self) {
        self.acc_long_active = false;
        self.acc_long_raw.clear();
        self.acc_steer_active = false;
        self.acc_steer_raw.clear();
        self.lateral_lanes_active = false;
        self.lateral_hoo_active = false;
        self.lateral_arrows_active = false;
        self.xad_active = false;
        self.xad_raw.clear();
    }

    /// True if cluster ACC indicator is active (for Sport+ACC `below_speed` relocation).
    pub fn cluster_acc_active(&self) -> bool {
        self.acc_long_active || self.acc_steer_active || self.xad_active
    }

    pub fn acc_raw_summary(&self) -> String {
        [
            self.acc_long_raw.as_str(),
            self.acc_steer_raw.as_str(),
            self.xad_raw.as_str(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
    }

    /// Raw instantaneous occupation before 1.5s hold hysteresis.
    pub fn raw_occupied(&self, drive_mode: &str, program: Option<&str>) -> bool {
        self.acc_long_active
            || self.acc_steer_active
            || self.lateral_lanes_active
            || self.lateral_hoo_active
            || self.lateral_arrows_active
            || self.xad_active
            || self.hud_selection.is_left_occupied(drive_mode, program)
    }

    /// Evaluate `hud_left_occupied` applying 1.5s hysteresis and `hudLeftYield` setting override.
    pub fn evaluate(
        &mut self,
        hud_left_yield_setting: &str,
        drive_mode: &str,
        program: Option<&str>,
        now_ms: u64,
    ) -> bool {
        match hud_left_yield_setting {
            "always_yield" => {
                self.occupied = true;
                self.cleared_since_ms = None;
                return true;
            }
            "always_full" => {
                self.occupied = false;
                self.cleared_since_ms = None;
                return false;
            }
            _ => {}
        }

        let raw = self.raw_occupied(drive_mode, program);
        if raw {
            self.occupied = true;
            self.cleared_since_ms = None;
        } else if self.occupied {
            match self.cleared_since_ms {
                None => self.cleared_since_ms = Some(now_ms),
                Some(since) if now_ms.saturating_sub(since) >= self.hold_ms => {
                    self.occupied = false;
                    self.cleared_since_ms = None;
                }
                _ => {}
            }
        }
        self.occupied
    }
}
