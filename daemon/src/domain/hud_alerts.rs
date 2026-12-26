//! HUD road hazard recreation, active safety & phone-call auto-yield, Waze-style segmented
//! traffic ribbon enrichment, and bounded JSONL logging.
//!
//! 1:1 port of `apps/cluster_metrics/hud_alert_tracker.js`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use serde_json::json;

use crate::logger::DaemonLogger;
use crate::someip::codec::SomeipValue;
use crate::types::{
    HudAlertsSnapshot, HudAlertsStats, HudHazardAlert, ResolvedUnits, TrafficRibbon,
    TrafficSegment,
};

pub const HORIZON_ALERT_M: f32 = 1000.0;
pub const HORIZON_TRAFFIC_M: f32 = 1500.0;
pub const HORIZON_FORESIGHT_M: f32 = 1000.0;
pub const MAX_PLAUSIBLE_DELAY_SEC: u32 = 4 * 3600;

const POPUP_TTL_MS: u64 = 15_000;
const UNSEEN_YIELD_TTL_MS: u64 = 12_000;
const FORESIGHT_TTL_MS: u64 = 10_000;
const WBK_HOLD_MS: u64 = 1_500;
const WBK_STALE_MS: u64 = 15_000;
const CALL_GRACE_MS: u64 = 2_000;
const CALL_MAX_RING_MS: u64 = 90_000;
const SLOT_321_GRACE_MS: u64 = 1_500;
const LOG_DEDUPE_MS: u64 = 10_000;

pub fn safe_str(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{00A0}' | '\u{3000}' | '\u{2000}'..='\u{200B}') {
                ' '
            } else {
                c
            }
        })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn format_distance_from_metres(m: f32, units: &ResolvedUnits) -> (Option<String>, Option<String>) {
    if !m.is_finite() || m <= 0.0 {
        return (None, None);
    }
    if units.dist_unit == "mi" {
        let ft = m * 3.28084;
        if ft < 1000.0 {
            let rounded = ((ft / 50.0).round() * 50.0).max(50.0) as i32;
            return (Some(rounded.to_string()), Some("ft".to_string()));
        }
        let mi = m / 1609.344;
        if mi < 10.0 {
            return (Some(format!("{mi:.1}")), Some("mi".to_string()));
        }
        return (Some((mi.round() as i32).to_string()), Some("mi".to_string()));
    }
    if m < 1000.0 {
        let rounded = if m < 50.0 {
            ((m / 10.0).round() * 10.0).max(10.0) as i32
        } else {
            ((m / 50.0).round() * 50.0) as i32
        };
        return (Some(rounded.to_string()), Some("m".to_string()));
    }
    let km = m / 1000.0;
    if km < 10.0 {
        (Some(format!("{km:.1}")), Some("km".to_string()))
    } else {
        (Some((km.round() as i32).to_string()), Some("km".to_string()))
    }
}

pub fn decode_navi_delay_sec(v: Option<&SomeipValue>) -> u32 {
    let Some(val) = v else {
        return 0;
    };
    let reject = |n: f64| -> bool {
        !n.is_finite()
            || n <= 0.0
            || n >= (0xFFFF_0000u32 as f64)
            || n >= 2_147_483_640.0
            || (n - 16_777_215.0).abs() < 0.5
            || (65533.0..=65535.0).contains(&n)
    };
    if let Some(n) = val.as_f64() {
        if reject(n) {
            return 0;
        }
        let sec = if n > 21_600.0 && n <= 21_600_000.0 {
            n / 1000.0
        } else {
            n
        };
        return if sec >= 30.0 && sec <= f64::from(MAX_PLAUSIBLE_DELAY_SEC) {
            sec.round() as u32
        } else {
            0
        };
    }
    if val.field("valid").and_then(SomeipValue::as_bool) == Some(false) {
        return 0;
    }
    let Some(d) = val
        .field("duration")
        .or_else(|| val.field("value"))
        .and_then(SomeipValue::as_f64)
    else {
        return 0;
    };
    if reject(d) {
        return 0;
    }
    let tb = val.field("timebase");
    let tb_num = tb.and_then(SomeipValue::enum_value);
    let tb_str = tb
        .and_then(SomeipValue::enum_name)
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_default();
    let sec = if tb_num == Some(1) || tb_str == "MILLISECONDS" || tb_str == "MS" {
        d / 1000.0
    } else if tb_num == Some(3) || tb_str == "MINUTES" || tb_str == "MIN" {
        d * 60.0
    } else if tb_num == Some(4) || tb_str == "HOURS" || tb_str == "HR" {
        d * 3600.0
    } else if d > 21_600.0 && d <= 21_600_000.0 {
        d / 1000.0
    } else {
        d
    };
    if sec >= 30.0 && sec <= f64::from(MAX_PLAUSIBLE_DELAY_SEC) {
        sec.round() as u32
    } else {
        0
    }
}

pub fn format_delay_min(delay_sec: u32, compact: bool) -> String {
    if !(30..=MAX_PLAUSIBLE_DELAY_SEC).contains(&delay_sec) {
        return String::new();
    }
    let mins = ((f64::from(delay_sec) / 60.0).round() as u32).max(1);
    if mins >= 60 {
        let h = mins / 60;
        let m = mins % 60;
        if m > 0 {
            format!("+{h}h {m}m")
        } else {
            format!("+{h}h")
        }
    } else if compact {
        format!("+{mins}m")
    } else {
        format!("+{mins} min")
    }
}

pub fn normalize_flow_token(v: Option<&SomeipValue>) -> Option<&'static str> {
    let val = v?;
    if let Some(n) = val.enum_value() {
        return match n {
            6 | 7 => Some("dark_red"),
            5 => Some("red"),
            4 => Some("orange"),
            3 => Some("yellow"),
            2 => Some("green"),
            _ => None,
        };
    }
    let s = val.enum_name().or_else(|| val.as_str())?.trim().to_ascii_uppercase();
    match s.as_str() {
        "STATIONARY_TRAFFIC" | "NO_TRAFFIC_FLOW" | "DARK_RED" => Some("dark_red"),
        "RED" | "QUEUING_TRAFFIC" => Some("red"),
        "ORANGE" | "SLOW_TRAFFIC" => Some("orange"),
        "YELLOW" | "HEAVY_TRAFFIC" => Some("yellow"),
        "GREEN" | "FREE_TRAFFIC_FLOW" => Some("green"),
        _ => None,
    }
}

pub fn normalize_traffic_segments(segs: &[TrafficSegment]) -> Vec<TrafficSegment> {
    let mut out = Vec::new();
    let mut has_congestion = false;
    for s in segs {
        if matches!(
            s.flow.as_str(),
            "green" | "yellow" | "orange" | "red" | "dark_red"
        ) {
            if s.flow != "green" {
                has_congestion = true;
            }
            out.push(TrafficSegment {
                flow: s.flow.clone(),
                weight: if s.weight > 0.0 { s.weight } else { 1.0 },
            });
        }
    }
    if has_congestion {
        out.truncate(14);
        out
    } else {
        Vec::new()
    }
}

pub fn classify_traffic_severity(
    flow: Option<&str>,
    delay_sec: u32,
    length_m: Option<f32>,
    avg_speed_kmh: Option<f32>,
) -> String {
    if let Some(f) = flow {
        if matches!(f, "dark_red" | "red" | "orange" | "yellow") {
            return f.to_string();
        }
    }
    let len_m = length_m.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.0);
    let delay_per_km = if len_m >= 200.0 && delay_sec > 0 {
        (delay_sec as f32) / (len_m / 1000.0)
    } else {
        0.0
    };
    if avg_speed_kmh.map(|v| v <= 6.0).unwrap_or(false) || delay_per_km >= 300.0 {
        "dark_red".to_string()
    } else if avg_speed_kmh.map(|v| v <= 15.0).unwrap_or(false)
        || delay_per_km >= 180.0
        || delay_sec >= 600
    {
        "red".to_string()
    } else if avg_speed_kmh.map(|v| v <= 32.0).unwrap_or(false)
        || delay_per_km >= 90.0
        || delay_sec >= 180
    {
        "orange".to_string()
    } else {
        "yellow".to_string()
    }
}

pub fn classify_alert_presentation(icon: &str, severity: &str, title: &str) -> &'static str {
    let t = safe_str(title).to_ascii_lowercase();
    for kw in [
        "wrong way",
        "wrong-way",
        "ghost",
        "accident",
        "crash",
        "collision",
        "stopped vehicle",
        "stalled",
        "road closed",
        "blocked",
        "emergency",
        "fire",
    ] {
        if t.contains(kw) {
            return "flash_then_pill";
        }
    }
    match icon {
        "accident" | "hazard" | "stop" | "rail" | "camera" | "school" | "pedestrian"
        | "curve_left" | "curve_right" | "curve_s" => "flash_then_pill",
        "traffic" | "roadwork" | "slippery" | "bump" | "toll" | "yield" => "pill_only",
        _ => {
            if severity == "red" {
                "flash_then_pill"
            } else {
                "pill_only"
            }
        }
    }
}

pub fn infer_icon_from_text(text: &str) -> &'static str {
    let s = safe_str(text).to_ascii_lowercase();
    if s.is_empty() {
        return "traffic";
    }
    if s.contains("uneven")
        || s.contains("bump")
        || s.contains("pothole")
        || s.contains("rough")
        || s.contains("bad road")
        || s.contains("surface")
        || s.contains("hump")
    {
        return "bump";
    }
    if s.contains("slippery")
        || s.contains("ice")
        || s.contains("icy")
        || s.contains("snow")
        || s.contains("slush")
        || s.contains("aquaplan")
        || s.contains("wet road")
        || s.contains("frost")
    {
        return "slippery";
    }
    if s.contains("accident")
        || s.contains("crash")
        || s.contains("collision")
        || s.contains("breakdown")
        || s.contains("stopped vehicle")
        || s.contains("stalled")
    {
        return "accident";
    }
    if s.contains("roadwork")
        || s.contains("construction")
        || s.contains("lane clos")
        || s.contains("road clos")
        || s.contains("blocked")
        || s.contains("detour")
        || s.contains("maintenance")
    {
        return "roadwork";
    }
    if s.contains("camera") || s.contains("radar") || s.contains("speed trap") {
        return "camera";
    }
    if s.contains("school") || s.contains("children") || s.contains("pedestrian") || s.contains("crosswalk") {
        return "school";
    }
    if s.contains("curve") || s.contains("bend") || s.contains("winding") {
        return "curve_s";
    }
    if s.contains("rail") || s.contains("train") || s.contains("level crossing") {
        return "rail";
    }
    if s.contains("wrong")
        || s.contains("ghost")
        || s.contains("hazard")
        || s.contains("danger")
        || s.contains("debris")
        || s.contains("animal")
        || s.contains("fog")
        || s.contains("storm")
        || s.contains("flood")
        || s.contains("rock")
        || s.contains("fire")
        || s.contains("smoke")
    {
        return "hazard";
    }
    "traffic"
}

pub fn infer_severity_from_text(text: &str, icon: &str) -> &'static str {
    let s = safe_str(text).to_ascii_lowercase();
    if icon == "accident"
        || icon == "stop"
        || s.contains("wrong")
        || s.contains("ghost")
        || s.contains("collision")
        || s.contains("crash")
        || s.contains("accident")
        || s.contains("emergency")
        || s.contains("danger")
        || s.contains("stopped vehicle")
        || s.contains("road closed")
    {
        "red"
    } else {
        "amber"
    }
}

/// Decode `ConnectivityAggregator.aggregatedCallState`:
/// `0 = DISCONNECTED`, `1 = INCOMING`, `2 = ACTIVE`, `3 = DIALING`, `4 = HELD`.
pub fn decode_call_state(v: &SomeipValue) -> Option<u8> {
    if let Some(arr) = v.as_array() {
        return if arr.is_empty() {
            Some(0)
        } else {
            decode_call_state(&arr[0])
        };
    }
    if let Some(b) = v.as_bool() {
        return Some(if b { 1 } else { 0 });
    }
    if let Some(m) = v.as_struct() {
        for key in ["aggregatedCallState", "callState", "value", "state"] {
            if let Some(inner) = m.get(key) {
                return decode_call_state(inner);
            }
        }
        if m.is_empty() {
            return Some(0);
        }
        if m.len() == 1 {
            if let Some(only) = m.values().next() {
                return decode_call_state(only);
            }
        }
    }
    if let Some(n) = v.enum_value() {
        if n == 0 || n >= 5 {
            return Some(0);
        }
        if (1..=4).contains(&n) {
            return Some(n as u8);
        }
    }
    let s = v.enum_name().or_else(|| v.as_str())?.trim().to_ascii_uppercase();
    if s.is_empty() {
        return None;
    }
    match s.as_str() {
        "DISCONNECTED" => return Some(0),
        "INCOMING" => return Some(1),
        "ACTIVE" => return Some(2),
        "DIALING" => return Some(3),
        "HELD" => return Some(4),
        _ => {}
    }
    if let Ok(n) = s.parse::<u8>() {
        return if n == 0 || n >= 5 {
            Some(0)
        } else {
            Some(n)
        };
    }
    for neg in [
        "NO_CALL",
        "NOCALL",
        "NO_ACTIVE",
        "INACTIVE",
        "NOT_ACTIVE",
        "NOT_CONNECT",
        "DISCONNECT",
        "IDLE",
        "NONE",
        "ENDED",
        "TERMINAT",
        "RELEASED",
        "FINISHED",
        "CLEARED",
        "HANGUP",
        "OFF",
        "EMPTY",
        "UNKNOWN",
        "INVALID",
        "UNAVAIL",
    ] {
        if s.contains(neg) {
            return Some(0);
        }
    }
    if s.contains("INCOMING") || s.contains("RING") || s.contains("ALERT") {
        return Some(1);
    }
    if s.contains("DIAL") || s.contains("OUTGOING") || s.contains("CALLING") {
        return Some(3);
    }
    if s.contains("HOLD") || s.contains("HELD") {
        return Some(4);
    }
    if s.contains("ACTIVE")
        || s.contains("CONNECT")
        || s.contains("TALK")
        || s.contains("ESTABLISH")
        || s.contains("CONVERSATION")
    {
        return Some(2);
    }
    None
}

#[derive(Debug, Clone)]
pub struct TrafficLineSpan {
    pub flow: String,
    pub near_m: f32,
    pub far_m: f32,
    pub len: f32,
    pub delay_sec: u32,
}

#[derive(Debug, Clone)]
pub struct DecodedTrafficLine {
    pub spans: Vec<TrafficLineSpan>,
}

pub fn decode_traffic_line(v: &SomeipValue) -> Option<DecodedTrafficLine> {
    let src = if v.field("items").and_then(SomeipValue::as_array).is_some() {
        v
    } else if let Some(line) = v
        .field("activeGuidedRoute")
        .and_then(|r| r.field("trafficLine"))
    {
        line
    } else {
        v.field("trafficLine")?
    };
    let items = src.field("items")?.as_array()?;
    if items.is_empty() {
        return None;
    }
    let raw_ccp = src
        .field("ccpDistanceToHorizont")
        .or_else(|| src.field("ccpDistanceToHorizon"))
        .and_then(SomeipValue::as_f64);
    let total_len = src
        .field("length")
        .and_then(SomeipValue::as_f64)
        .filter(|&l| l > 0.0);

    struct RawFlow {
        flow: String,
        s0: f64,
        e0: f64,
        delay_sec: u32,
    }
    let mut raw_flows = Vec::new();
    let mut max_coord = raw_ccp.map(f64::abs).unwrap_or(0.0);
    for it in items {
        let tf = it
            .field("trafficFlow")
            .or_else(|| it.field("levelOfService").map(|_| it));
        let Some(tf) = tf else {
            continue;
        };
        let Some(flow) = normalize_flow_token(tf.field("levelOfService")) else {
            continue;
        };
        let Some(s0) = tf
            .field("startDistanceToHorizont")
            .or_else(|| tf.field("startDistanceToHorizon"))
            .and_then(SomeipValue::as_f64)
        else {
            continue;
        };
        let Some(e0) = tf
            .field("endDistanceToHorizont")
            .or_else(|| tf.field("endDistanceToHorizon"))
            .and_then(SomeipValue::as_f64)
        else {
            continue;
        };
        max_coord = max_coord.max(s0.abs()).max(e0.abs());
        raw_flows.push(RawFlow {
            flow: flow.to_string(),
            s0,
            e0,
            delay_sec: decode_navi_delay_sec(tf.field("delay")),
        });
    }
    if raw_flows.is_empty() {
        return None;
    }

    let scale = if max_coord <= 1.05 {
        total_len.filter(|&l| l > 10.0).unwrap_or(1.0)
    } else {
        1.0
    };
    let ccp = raw_ccp.map(|c| c * scale);

    let (mut below, mut above, mut desc, mut asc) = (0, 0, 0, 0);
    for rf in &raw_flows {
        let s = rf.s0 * scale;
        let e = rf.e0 * scale;
        if s > e + 0.5 {
            desc += 1;
        } else if e > s + 0.5 {
            asc += 1;
        }
        if let Some(c) = ccp {
            let mid = (s + e) * 0.5;
            if mid <= c + 1.0 {
                below += 1;
            }
            if mid >= c - 1.0 {
                above += 1;
            }
        }
    }
    let increasing_ahead = match ccp {
        Some(_) if above > below => true,
        Some(_) if below > above => false,
        Some(_) => asc > desc,
        None => true,
    };

    let mut spans = Vec::new();
    for rf in raw_flows {
        let s = rf.s0 * scale;
        let e = rf.e0 * scale;
        let (near_m, far_m) = match ccp {
            Some(c) if increasing_ahead => (s.min(e) - c, s.max(e) - c),
            Some(c) => (c - s.max(e), c - s.min(e)),
            None => (s.min(e), s.max(e)),
        };
        if far_m <= 0.0 {
            continue;
        }
        let clipped = near_m.max(0.0);
        let len = far_m - clipped;
        if len < 10.0 {
            continue;
        }
        spans.push(TrafficLineSpan {
            flow: rf.flow,
            near_m: clipped as f32,
            far_m: far_m as f32,
            len: len.round() as f32,
            delay_sec: rf.delay_sec,
        });
    }
    if spans.is_empty() {
        return None;
    }
    spans.sort_by(|a, b| {
        a.near_m
            .partial_cmp(&b.near_m)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Some(DecodedTrafficLine { spans })
}

pub fn match_traffic_line_details(
    line: &DecodedTrafficLine,
    alert_metres: Option<f32>,
    length_m: Option<f32>,
) -> Option<(Vec<TrafficSegment>, u32)> {
    if line.spans.is_empty() {
        return None;
    }
    let start_m = alert_metres.filter(|&v| v > 0.0).unwrap_or(0.0);
    let pad_m = 600.0;
    let win_start = (start_m - pad_m).max(0.0);
    let win_end = match length_m.filter(|&v| v > 0.0) {
        Some(l) => start_m + l + pad_m,
        None => start_m + 8000.0,
    };
    let mut matched: Vec<&TrafficLineSpan> = line
        .spans
        .iter()
        .filter(|sp| sp.far_m >= win_start && sp.near_m <= win_end)
        .collect();
    while matched.first().map(|s| s.flow == "green").unwrap_or(false) {
        matched.remove(0);
    }
    while matched.last().map(|s| s.flow == "green").unwrap_or(false) {
        matched.pop();
    }
    if matched.is_empty() {
        return None;
    }
    let delay_sum: u32 = matched.iter().map(|s| s.delay_sec).sum();
    let delay = if (30..=MAX_PLAUSIBLE_DELAY_SEC).contains(&delay_sum) {
        delay_sum
    } else {
        0
    };
    let segs = matched
        .into_iter()
        .take(12)
        .map(|s| TrafficSegment {
            flow: s.flow.clone(),
            weight: s.len.max(20.0),
        })
        .collect();
    Some((segs, delay))
}

#[derive(Debug, Clone, Default)]
pub struct NavAlertBundle {
    pub route_active: bool,
    pub hud_slots: String,
    pub slot321_active: bool,
    pub slot321_content: String,
    pub hud_list_slot: String,
    pub rendered_notify_active: bool,
    pub rendered_notify_type: String,
    pub rendered_notify_alert: Option<HudHazardAlert>,
    pub nav_alerts: Vec<(i32, HudHazardAlert)>,
    pub flow_items: Vec<(String, Option<f32>, f32)>,
    pub traffic_message_count: u32,
    pub route_traffic_delay_sec: u32,
    pub unknown_events: Vec<(String, bool)>,
}

#[derive(Debug, Clone)]
struct TimedAlert {
    priority: i32,
    alert: HudHazardAlert,
    until_ms: u64,
}

#[derive(Debug, Clone)]
struct TimedYield {
    reason: String,
    until_ms: u64,
}

/// Complete HUD road-hazard & active-safety auto-yield tracker.
pub struct HudAlertTracker {
    logger: Option<Arc<DaemonLogger>>,
    log_path: Option<String>,
    log_dedupe: HashMap<String, u64>,

    wbk_active: bool,
    wbk_mode: String,
    wbk_sym: String,
    wbk_cleared_at: Option<u64>,
    wbk_last_at: u64,

    takeover_active: bool,
    takeover_last_at: u64,

    call_state: Option<u8>,
    call_ring_at: u64,
    call_ended_at: Option<u64>,

    traffic_popup: Option<TimedAlert>,
    traffic_widget_hazard: Option<TimedAlert>,
    foresight: Option<TimedAlert>,
    road_condition: Option<TimedAlert>,
    its_alert: Option<TimedAlert>,
    traffic_spans: HashMap<String, f32>,
    yields: BTreeMap<String, TimedYield>,

    slot321_active: bool,
    slot321_content: String,
    slot321_ended_at: Option<u64>,

    traffic_line: Option<DecodedTrafficLine>,
    traffic_line_at: u64,
    last_cc_sig: String,

    stats: HudAlertsStats,
}

impl Default for HudAlertTracker {
    fn default() -> Self {
        Self::new(None, None)
    }
}

impl HudAlertTracker {
    pub fn new(logger: Option<Arc<DaemonLogger>>, log_path: Option<String>) -> Self {
        Self {
            logger,
            log_path,
            log_dedupe: HashMap::new(),
            wbk_active: false,
            wbk_mode: "NONE".to_string(),
            wbk_sym: "NONE".to_string(),
            wbk_cleared_at: None,
            wbk_last_at: 0,
            takeover_active: false,
            takeover_last_at: 0,
            call_state: None,
            call_ring_at: 0,
            call_ended_at: None,
            traffic_popup: None,
            traffic_widget_hazard: None,
            foresight: None,
            road_condition: None,
            its_alert: None,
            traffic_spans: HashMap::new(),
            yields: BTreeMap::new(),
            slot321_active: false,
            slot321_content: String::new(),
            slot321_ended_at: None,
            traffic_line: None,
            traffic_line_at: 0,
            last_cc_sig: String::new(),
            stats: HudAlertsStats::default(),
        }
    }

    pub fn set_watcher_count(&mut self, count: u32) {
        self.stats.watchers = count;
    }

    fn record_log(
        &mut self,
        action: &str,
        source: &str,
        reason: &str,
        unseen: bool,
        now_ms: u64,
    ) {
        let key = format!("{source}|{action}|{reason}");
        if let Some(&prev) = self.log_dedupe.get(&key) {
            if now_ms.saturating_sub(prev) < LOG_DEDUPE_MS {
                return;
            }
        }
        if self.log_dedupe.len() >= 256 {
            self.log_dedupe.clear();
        }
        self.log_dedupe.insert(key, now_ms);

        match action {
            "render" => self.stats.rendered += 1,
            "yield" => self.stats.yielded += 1,
            _ => {}
        }
        if unseen {
            self.stats.unseen_logged += 1;
        }
        self.stats.last_event = Some(format!("{action}:{reason}"));

        if let Some(ref logger) = self.logger {
            let line = json!({
                "ts_ms": now_ms,
                "action": action,
                "source": source,
                "reason": reason,
                "unseen": unseen,
            });
            logger.append_hud_alert_jsonl(&line.to_string());
        }
    }

    /// Feed `DisplayDataServer2` / `DisplayDataServer` `functionalLibraryData` (WBK collision warning).
    pub fn feed_wbk(&mut self, v: &SomeipValue, now_ms: u64) {
        let wbk = v.field("warnBrakeCoordinator").unwrap_or(v);
        let raw_mode = wbk.field("wbkMode").or_else(|| wbk.field("modeWBK"));
        let raw_sym = wbk.field("wbkSym").or_else(|| wbk.field("symbolWBK"));
        let mode_str = raw_mode
            .and_then(|x| {
                x.enum_name()
                    .map(ToOwned::to_owned)
                    .or_else(|| x.enum_value().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "0".to_string())
            .to_ascii_uppercase();
        let sym_str = raw_sym
            .and_then(|x| {
                x.enum_name()
                    .map(ToOwned::to_owned)
                    .or_else(|| x.enum_value().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "0".to_string())
            .to_ascii_uppercase();
        let mode_inactive = matches!(
            mode_str.as_str(),
            "0" | "NO_WARNING" | "LDM_WBK_MODE_OFF" | "OFF" | "INVALID" | "255"
        );
        let sym_inactive = matches!(
            sym_str.as_str(),
            "0" | "NO_WARNING" | "LDM_WBK_OFF" | "OFF" | "FLASH_OFF" | "19" | "INVALID" | "255"
        );
        let active = !mode_inactive || !sym_inactive;
        if active {
            let changed = !self.wbk_active || self.wbk_mode != mode_str || self.wbk_sym != sym_str;
            self.wbk_active = true;
            self.wbk_mode = mode_str.clone();
            self.wbk_sym = sym_str.clone();
            self.wbk_last_at = now_ms;
            self.wbk_cleared_at = None;
            if changed {
                let reason = format!(
                    "wbk_{}_{}",
                    sym_str.to_ascii_lowercase(),
                    mode_str.to_ascii_lowercase()
                );
                self.record_log("yield", "wbk_safety", &reason, false, now_ms);
            }
        } else if self.wbk_active {
            self.wbk_active = false;
            self.wbk_cleared_at = Some(now_ms);
        }
    }

    pub fn feed_call_state(&mut self, v: &SomeipValue, now_ms: u64) {
        let Some(st) = decode_call_state(v) else {
            return;
        };
        let prev = self.call_state;
        self.call_state = Some(st);
        if st == 1 && prev != Some(1) {
            self.call_ring_at = now_ms;
            self.call_ended_at = None;
            self.record_log("yield", "phone_call", "incoming_call", false, now_ms);
        } else if prev == Some(1) && st != 1 {
            self.call_ended_at = Some(now_ms);
        }
    }

    pub fn feed_display_foresight(&mut self, v: &SomeipValue, now_ms: u64) {
        // Takeover request ALWAYS yields HUD!
        let takeover = v.field("dispTakeOverRequestReason").map(|tor| {
            if let Some(n) = tor.enum_value() {
                (1..14).contains(&n)
            } else if let Some(s) = tor.enum_name().or_else(|| tor.as_str()) {
                let u = s.to_ascii_uppercase();
                !u.is_empty()
                    && u != "KEINE_ANZEIGE"
                    && u != "NO_REQUEST"
                    && u != "SIGNAL_UNBEFUELLT"
                    && u != "INVALID"
                    && !u.starts_with("KEIN")
            } else {
                false
            }
        });
        if takeover == Some(true) {
            if !self.takeover_active {
                self.record_log("yield", "display_foresight", "safety_takeover", false, now_ms);
            }
            self.takeover_active = true;
            self.takeover_last_at = now_ms;
        } else {
            self.takeover_active = false;
        }

        let Some(ev_val) = v.field("dispForesightEvent") else {
            self.foresight = None;
            return;
        };
        let ev_name = match ev_val.enum_value() {
            Some(0) => "KEINE_ANZEIGE".to_string(),
            Some(1) => "GESCHWINDIGKEITSBEGRENZUNG".to_string(),
            Some(2) => "STRASSENVERLAUF".to_string(),
            Some(3) => "AUFHEBUNG".to_string(),
            Some(9) => "STOPPSCHILD".to_string(),
            Some(20) => "VORFAHRT_GEWAEHREN".to_string(),
            Some(23) => "MAUTSTELLE".to_string(),
            Some(24) => "ANDREASKREUZ".to_string(),
            Some(25) => "ZEBRASTREIFEN".to_string(),
            Some(26) => "SPEED_BUMB".to_string(),
            Some(253..=255) => "SIGNAL_UNBEFUELLT".to_string(),
            Some(n) => ev_val
                .enum_name()
                .map(|s| s.to_ascii_uppercase())
                .unwrap_or_else(|| format!("NUM_{n}")),
            None => ev_val
                .enum_name()
                .or_else(|| ev_val.as_str())
                .map(|s| s.trim().to_ascii_uppercase())
                .unwrap_or_default(),
        };

        if ev_name.is_empty()
            || matches!(
                ev_name.as_str(),
                "KEINE_ANZEIGE"
                    | "RESERVIERT_NICHT_VERFUEGBAR"
                    | "RESERVIERT_FEHLER"
                    | "SIGNAL_UNBEFUELLT"
                    | "GESCHWINDIGKEITSBEGRENZUNG"
                    | "STRASSENVERLAUF"
                    | "AUFHEBUNG"
                    | "ABBIEGEMOEGLICHKEIT"
                    | "KREISVERKEHR_LINKSVERKEHR"
                    | "KREISVERKEHR_RECHTSVERKEHR"
                    | "SPURWECHSEL_LINKS"
                    | "SPURWECHSEL_RECHTS"
                    | "T_KREUZUNG"
                    | "AUSFAHRT_LINKS"
                    | "AUSFAHRT_RECHTS"
            )
            || ev_name.starts_with("AMPEL_")
        {
            self.foresight = None;
            return;
        }

        let dist_m = v
            .field("dispSpeedForesightDistance")
            .and_then(SomeipValue::as_f64)
            .filter(|&d| d > 0.0 && d < 65535.0)
            .map(|d| d as f32);
        if dist_m.map(|d| d > HORIZON_FORESIGHT_M).unwrap_or(false) {
            self.foresight = None;
            return;
        }

        let (icon, title, base_sev, prio, pres, unseen) = match ev_name.as_str() {
            "SPEED_BUMB" | "SPEED_BUMP" => ("bump", "SPEED BUMP", "amber", 84, "pill_only", false),
            "UNEVEN_ROAD" | "BUMP" | "DIP" => {
                ("bump", "UNEVEN SURFACE", "amber", 84, "pill_only", false)
            }
            "ROUGH_ROAD" | "BAD_ROAD" => ("bump", "ROUGH ROAD", "amber", 84, "pill_only", false),
            "SLIPPERY_ROAD" => ("slippery", "SLIPPERY ROAD", "amber", 84, "pill_only", false),
            "ICY_ROAD" => ("slippery", "ICY ROAD", "amber", 86, "pill_only", false),
            "ROAD_FLOODS" => ("slippery", "FLOODED ROAD", "amber", 84, "pill_only", false),
            "ROADWORKS" => ("roadwork", "ROADWORKS", "amber", 80, "pill_only", false),
            "ANDREASKREUZ" | "LEVEL_CROSSING" => {
                ("rail", "RAIL CROSSING", "amber", 85, "flash_then_pill", false)
            }
            "ZEBRASTREIFEN" | "CROSSWALK" => {
                ("pedestrian", "CROSSWALK", "amber", 82, "flash_then_pill", false)
            }
            "MAUTSTELLE" | "TOLLSTATION" => ("toll", "TOLL BOOTH", "amber", 75, "pill_only", false),
            "STOPPSCHILD" | "STOP" => ("stop", "STOP AHEAD", "red", 88, "flash_then_pill", false),
            "VORFAHRT_GEWAEHREN" | "RIGHT_OF_WAY" => {
                ("yield", "YIELD AHEAD", "amber", 80, "pill_only", false)
            }
            _ => ("hazard", "ROAD HAZARD", "amber", 82, "pill_only", true),
        };
        let severity = if !unseen && dist_m.map(|d| d <= 150.0).unwrap_or(false) {
            "red"
        } else {
            base_sev
        };
        let alert = HudHazardAlert {
            id: format!("foresight:{ev_name}"),
            source: "display_foresight".to_string(),
            icon: icon.to_string(),
            title: title.to_string(),
            subtitle: String::new(),
            dist: None,
            unit: None,
            metres: dist_m,
            length_m: None,
            length_dist: None,
            length_unit: None,
            severity: severity.to_string(),
            inside: dist_m.map(|d| d <= 25.0).unwrap_or(false),
            presentation: pres.to_string(),
            traffic: None,
            hud_text: title.to_string(),
            preview_key: None,
        };
        let prev_id = self
            .foresight
            .as_ref()
            .map(|t| t.alert.id.as_str())
            .unwrap_or("");
        if prev_id != alert.id {
            let reason = format!(
                "{}{}",
                if unseen {
                    "unseen_foresight_"
                } else {
                    "foresight_"
                },
                ev_name.to_ascii_lowercase()
            );
            self.record_log("render", "display_foresight", &reason, unseen, now_ms);
        }
        self.foresight = Some(TimedAlert {
            priority: prio,
            alert,
            until_ms: now_ms.saturating_add(FORESIGHT_TTL_MS),
        });
    }

    pub fn feed_traffic_popup(
        &mut self,
        source_name: &str,
        args: &BTreeMap<String, SomeipValue>,
        now_ms: u64,
    ) {
        let show = args
            .get("showPopup")
            .or_else(|| args.get("arg0"))
            .and_then(SomeipValue::as_bool)
            .unwrap_or(false);
        if !show {
            self.traffic_popup = None;
            self.yields.remove(source_name);
            return;
        }
        let pt = args
            .get("popupType")
            .or_else(|| args.get("interactionType"))
            .and_then(|x| {
                x.enum_name()
                    .map(|s| s.to_ascii_uppercase())
                    .or_else(|| x.enum_value().map(|n| n.to_string()))
            })
            .unwrap_or_default();
        if matches!(
            pt.as_str(),
            "DETOUR" | "1" | "IMPROVEMENT" | "3" | "ONLINE_ALTERNATIVE" | "4"
        ) {
            let reason = format!("{source_name}_{}", pt.to_ascii_lowercase());
            self.traffic_popup = None;
            self.yields.insert(
                source_name.to_string(),
                TimedYield {
                    reason: reason.clone(),
                    until_ms: now_ms.saturating_add(UNSEEN_YIELD_TTL_MS),
                },
            );
            self.record_log("yield", source_name, &reason, true, now_ms);
            return;
        }
        let msg = args
            .get("trafficMessage")
            .or_else(|| args.get("trafficMessageDetails"));
        let event_name = msg
            .and_then(|m| m.field("eventName"))
            .and_then(SomeipValue::as_str)
            .map(safe_str)
            .unwrap_or_default();
        let cause = msg
            .and_then(|m| m.field("eventTextCause"))
            .and_then(SomeipValue::as_str)
            .map(safe_str)
            .unwrap_or_default();
        let title = if !event_name.is_empty() {
            event_name.clone()
        } else {
            cause.clone()
        };
        if title.is_empty() {
            let reason = format!("{source_name}_no_text");
            self.traffic_popup = None;
            self.yields.insert(
                source_name.to_string(),
                TimedYield {
                    reason: reason.clone(),
                    until_ms: now_ms.saturating_add(UNSEEN_YIELD_TTL_MS),
                },
            );
            self.record_log("yield", source_name, &reason, true, now_ms);
            return;
        }
        let combined = format!("{title} {cause}");
        let icon = infer_icon_from_text(&combined);
        let severity = infer_severity_from_text(&combined, icon);
        let presentation = classify_alert_presentation(icon, severity, &combined);
        let delay_sec = decode_navi_delay_sec(msg.and_then(|m| m.field("eventDelay")));
        let delay_txt = format_delay_min(delay_sec, false);
        let dist_m = msg
            .and_then(|m| m.field("distanceToEvent"))
            .and_then(|d| {
                d.field("rawLengthMeter")
                    .or_else(|| d.field("rawDistance"))
                    .and_then(SomeipValue::as_f64)
            })
            .filter(|&x| (0.0..1e7).contains(&x))
            .map(|x| x as f32);
        let len_m = msg
            .and_then(|m| m.field("eventLength"))
            .and_then(|d| {
                d.field("rawLengthMeter")
                    .or_else(|| d.field("rawDistance"))
                    .and_then(SomeipValue::as_f64)
            })
            .filter(|&x| x > 0.0 && x < 1e7)
            .map(|x| x as f32);
        let inside = dist_m.map(|d| d <= 30.0).unwrap_or(false);
        let traffic = if icon == "traffic" {
            Some(TrafficRibbon {
                segments: Vec::new(),
                length_m: len_m.unwrap_or(0.0),
                length_dist: String::new(),
                length_unit: String::new(),
                delay_sec,
                delay_text: delay_txt.clone(),
                severity_level: classify_traffic_severity(None, delay_sec, len_m, None),
                progress_frac: if inside { 0.15 } else { 0.0 },
            })
        } else {
            None
        };
        let prio = if severity == "red" {
            98
        } else if icon == "traffic" {
            76
        } else {
            90
        };
        let alert = HudHazardAlert {
            id: format!("{source_name}:{icon}:{title}"),
            source: source_name.to_string(),
            icon: icon.to_string(),
            title: title.clone(),
            subtitle: delay_txt,
            dist: None,
            unit: None,
            metres: dist_m,
            length_m: len_m,
            length_dist: None,
            length_unit: None,
            severity: severity.to_string(),
            inside,
            presentation: presentation.to_string(),
            traffic,
            hud_text: title,
            preview_key: None,
        };
        self.yields.remove(source_name);
        self.record_log("render", source_name, &format!("traffic_popup_{icon}"), false, now_ms);
        self.traffic_popup = Some(TimedAlert {
            priority: prio,
            alert,
            until_ms: now_ms.saturating_add(POPUP_TTL_MS),
        });
    }

    pub fn feed_its_popup(&mut self, args: &BTreeMap<String, SomeipValue>, now_ms: u64) {
        let show = args
            .get("showPopup")
            .or_else(|| args.get("arg0"))
            .and_then(SomeipValue::as_bool)
            .unwrap_or(false);
        if !show {
            self.its_alert = None;
            return;
        }
        let msg = args.get("message").or_else(|| args.get("arg1"));
        let pt = msg.and_then(|m| m.field("popupType")).and_then(SomeipValue::enum_value);
        let (kind, icon, title, sev, pres, prio) = match pt {
            Some(1) => ("traffic", "traffic", "TRAFFIC", "amber", "pill_only", 76),
            Some(3) => ("emergency", "hazard", "ROAD HAZARD", "red", "flash_then_pill", 96),
            _ => ("safety", "hazard", "ROAD HAZARD", "amber", "pill_only", 84),
        };
        let alert = HudHazardAlert {
            id: format!("its_traffic:{kind}"),
            source: "its_traffic".to_string(),
            icon: icon.to_string(),
            title: title.to_string(),
            subtitle: String::new(),
            dist: None,
            unit: None,
            metres: None,
            length_m: None,
            length_dist: None,
            length_unit: None,
            severity: sev.to_string(),
            inside: false,
            presentation: pres.to_string(),
            traffic: None,
            hud_text: title.to_string(),
            preview_key: None,
        };
        self.record_log("render", "its_traffic", &format!("its_popup_{kind}"), false, now_ms);
        self.its_alert = Some(TimedAlert {
            priority: prio,
            alert,
            until_ms: now_ms.saturating_add(POPUP_TTL_MS),
        });
    }

    pub fn feed_connected_road_condition(
        &mut self,
        args: &BTreeMap<String, SomeipValue>,
        now_ms: u64,
    ) {
        let et = args
            .get("backendDataRoadConditionEventtype")
            .or_else(|| args.get("arg0"))
            .and_then(SomeipValue::as_i64);
        let dist = args
            .get("backendDataRoadConditionDistance")
            .or_else(|| args.get("arg4"))
            .and_then(SomeipValue::as_f64);
        let prob = args
            .get("backendDataRoadConditionOccurProbability")
            .or_else(|| args.get("arg3"))
            .and_then(SomeipValue::as_i64);
        let inactive = et.map(|v| matches!(v, 0 | 15 | 255)).unwrap_or(true);
        let invalid_dist = dist
            .map(|d| (d - 1023.0).abs() < 0.5 || d >= 65535.0)
            .unwrap_or(true);
        if inactive || prob == Some(0) || invalid_dist {
            self.road_condition = None;
            return;
        }
        let unit = args
            .get("backendDataRoadConditionUnit")
            .or_else(|| args.get("arg1"))
            .and_then(SomeipValue::as_i64)
            .unwrap_or(-1);
        let metres = dist.map(|d| {
            let m = match unit {
                2 | 5 => d * 0.9144,
                6 => d * 0.3048,
                _ => d,
            };
            m.round() as f32
        });
        let et_val = et.unwrap_or(0);
        let alert = HudHazardAlert {
            id: format!("road_cond:{et_val}"),
            source: "connected_road_condition".to_string(),
            icon: "hazard".to_string(),
            title: "ROAD HAZARD".to_string(),
            subtitle: String::new(),
            dist: None,
            unit: None,
            metres,
            length_m: None,
            length_dist: None,
            length_unit: None,
            severity: "amber".to_string(),
            inside: metres.map(|m| m <= 25.0).unwrap_or(false),
            presentation: "pill_only".to_string(),
            traffic: None,
            hud_text: "ROAD HAZARD".to_string(),
            preview_key: None,
        };
        self.record_log(
            "render",
            "connected_road_condition",
            &format!("road_condition_{et_val}"),
            true,
            now_ms,
        );
        self.road_condition = Some(TimedAlert {
            priority: 82,
            alert,
            until_ms: now_ms.saturating_add(POPUP_TTL_MS),
        });
    }

    pub fn feed_traffic_line(&mut self, v: &SomeipValue, now_ms: u64) {
        if let Some(dec) = decode_traffic_line(v) {
            self.traffic_line = Some(dec);
            self.traffic_line_at = now_ms;
        } else {
            self.traffic_line = None;
        }
        self.feed_traffic_widget_panel(v, now_ms);
    }

    pub fn feed_traffic_widget_panel(&mut self, v: &SomeipValue, now_ms: u64) {
        let mut raw_events: Vec<&SomeipValue> = Vec::new();
        if let Some(arr) = v
            .field("trafficSituationAroundPosition")
            .and_then(|p| p.field("trafficEvents"))
            .and_then(SomeipValue::as_array)
        {
            raw_events.extend(arr.iter());
        }
        if raw_events.is_empty() {
            if v.field("trafficSituationAroundPosition").is_some() {
                self.traffic_widget_hazard = None;
            }
            return;
        }
        let mut best: Option<(i32, HudHazardAlert)> = None;
        for te in raw_events {
            let cause = te
                .field("eventTextCause")
                .or_else(|| te.field("eventName"))
                .and_then(SomeipValue::as_str)
                .map(safe_str)
                .unwrap_or_default();
            if cause.is_empty() {
                continue;
            }
            let icon = infer_icon_from_text(&cause);
            let is_warn = te.field("isWarning").and_then(SomeipValue::as_bool).unwrap_or(false);
            if icon == "traffic" && !is_warn {
                continue;
            }
            let final_icon = if icon == "traffic" { "hazard" } else { icon };
            let metres = te
                .field("formattedDistance")
                .and_then(|d| {
                    d.field("rawLengthMeter")
                        .or_else(|| d.field("rawDistance"))
                        .and_then(SomeipValue::as_f64)
                })
                .filter(|&x| (0.0..1e7).contains(&x))
                .map(|x| x as f32);
            if metres.map(|m| m > HORIZON_ALERT_M).unwrap_or(false) {
                continue;
            }
            let severity = infer_severity_from_text(&cause, final_icon);
            let presentation = classify_alert_presentation(final_icon, severity, &cause);
            let prio = if severity == "red" { 94 } else { 84 };
            let alert = HudHazardAlert {
                id: format!("tw_hazard:{final_icon}:{}", cause.to_ascii_lowercase()),
                source: "traffic_widget_hazard".to_string(),
                icon: final_icon.to_string(),
                title: cause.clone(),
                subtitle: String::new(),
                dist: None,
                unit: None,
                metres,
                length_m: None,
                length_dist: None,
                length_unit: None,
                severity: severity.to_string(),
                inside: metres.map(|m| m <= 30.0).unwrap_or(false),
                presentation: presentation.to_string(),
                traffic: None,
                hud_text: cause,
                preview_key: None,
            };
            if best.as_ref().map(|(p, _)| prio > *p).unwrap_or(true) {
                best = Some((prio, alert));
            }
        }
        if let Some((prio, alert)) = best {
            self.record_log(
                "render",
                "traffic_widget_hazard",
                &format!("tw_hazard_{}", alert.icon),
                false,
                now_ms,
            );
            self.traffic_widget_hazard = Some(TimedAlert {
                priority: prio,
                alert,
                until_ms: now_ms.saturating_add(POPUP_TTL_MS),
            });
        }
    }

    pub fn feed_check_control(&mut self, v: &SomeipValue, now_ms: u64) {
        let num = v
            .field("numberDisplayControlCheckControlMessage")
            .and_then(SomeipValue::as_u64)
            .filter(|&n| n > 0 && n < 65535)
            .unwrap_or(0);
        let ctrl = v
            .field("displayControlCheckControlMessage")
            .and_then(SomeipValue::as_u64)
            .filter(|&n| n > 0 && n < 4095)
            .unwrap_or(0);
        if num == 0 && ctrl == 0 {
            self.last_cc_sig.clear();
            return;
        }
        let sig = format!("{num}:{ctrl}");
        if sig == self.last_cc_sig {
            return;
        }
        self.last_cc_sig = sig;
        self.record_log("observe", "check_control", &format!("cc_id_{num}"), false, now_ms);
    }

    pub fn snapshot(
        &mut self,
        now_ms: u64,
        mode_raw: &str,
        units: &ResolvedUnits,
        nav: Option<&NavAlertBundle>,
    ) -> HudAlertsSnapshot {
        let mode = match mode_raw {
            "yield_only" => "yield_only",
            "always_show" | "off" => "always_show",
            _ => "show_and_yield",
        };

        if let Some(n) = nav {
            if !n.route_active {
                self.traffic_line = None;
            }
            if n.slot321_active {
                let c = if n.slot321_content.is_empty() {
                    "popup".to_string()
                } else {
                    n.slot321_content.clone()
                };
                if !self.slot321_active || self.slot321_content != c {
                    self.record_log("yield", "dcsm_0x321", &format!("dcsm_0x321_{c}"), true, now_ms);
                }
                self.slot321_active = true;
                self.slot321_content = c;
                self.slot321_ended_at = None;
            } else if self.slot321_active {
                self.slot321_active = false;
                self.slot321_ended_at = Some(now_ms);
            }
        }

        // Expire stale timers
        if self.traffic_popup.as_ref().map(|t| now_ms > t.until_ms).unwrap_or(false) {
            self.traffic_popup = None;
        }
        if self
            .traffic_widget_hazard
            .as_ref()
            .map(|t| now_ms > t.until_ms)
            .unwrap_or(false)
        {
            self.traffic_widget_hazard = None;
        }
        if self.foresight.as_ref().map(|t| now_ms > t.until_ms).unwrap_or(false) {
            self.foresight = None;
        }
        if self.road_condition.as_ref().map(|t| now_ms > t.until_ms).unwrap_or(false) {
            self.road_condition = None;
        }
        if self.its_alert.as_ref().map(|t| now_ms > t.until_ms).unwrap_or(false) {
            self.its_alert = None;
        }
        if self.wbk_active && now_ms.saturating_sub(self.wbk_last_at) > WBK_STALE_MS {
            self.wbk_active = false;
            self.wbk_cleared_at = Some(now_ms);
        }
        if self.takeover_active && now_ms.saturating_sub(self.takeover_last_at) > WBK_STALE_MS {
            self.takeover_active = false;
        }
        self.yields.retain(|_, y| now_ms <= y.until_ms);

        let out = |yield_hud: bool,
                   safety_yield: bool,
                   reason: Option<String>,
                   active_alert: Option<HudHazardAlert>,
                   stats: &HudAlertsStats,
                   log_path: &Option<String>| {
            HudAlertsSnapshot {
                yield_hud,
                safety_yield,
                yield_reason: reason,
                active_alert,
                stats: stats.clone(),
                log_path: log_path.clone(),
            }
        };

        // 1. Active safety ALWAYS yields regardless of mode
        let wbk_hold = self
            .wbk_cleared_at
            .map(|c| now_ms.saturating_sub(c) < WBK_HOLD_MS)
            .unwrap_or(false);
        if self.wbk_active || wbk_hold {
            return out(
                true,
                true,
                Some("safety_wbk".to_string()),
                None,
                &self.stats,
                &self.log_path,
            );
        }
        if self.takeover_active {
            return out(
                true,
                true,
                Some("safety_takeover".to_string()),
                None,
                &self.stats,
                &self.log_path,
            );
        }

        // 2. Incoming phone call ALWAYS yields
        let call_ringing = (self.call_state == Some(1)
            && now_ms.saturating_sub(self.call_ring_at) <= CALL_MAX_RING_MS)
            || self
                .call_ended_at
                .map(|e| now_ms.saturating_sub(e) < CALL_GRACE_MS)
                .unwrap_or(false);
        if call_ringing {
            return out(
                true,
                false,
                Some("incoming_call".to_string()),
                None,
                &self.stats,
                &self.log_path,
            );
        }

        // 2a. Steering-wheel scroll lists ALWAYS yield
        if let Some(n) = nav {
            if !n.hud_list_slot.is_empty() {
                return out(
                    true,
                    false,
                    Some(format!("hud_list_{}", n.hud_list_slot)),
                    None,
                    &self.stats,
                    &self.log_path,
                );
            }
        }

        let best = self.pick_best_alert(nav, units, now_ms);

        if mode == "always_show" {
            return out(false, false, None, best, &self.stats, &self.log_path);
        }

        // Recreated road-hazard / foresight / popup alerts explain concurrent stock 0x321
        let explains_321 = best.as_ref().map(|a| {
            matches!(
                a.source.as_str(),
                "traffic_popup2"
                    | "traffic_popup"
                    | "traffic_widget_hazard"
                    | "display_foresight"
                    | "connected_road_condition"
                    | "its_traffic"
                    | "adas_hazard"
                    | "rendered_notify"
            ) || ((a.source == "guidance_event_list" || a.source == "guidance_traffic")
                && a.icon != "traffic")
        }).unwrap_or(false);
        if explains_321 {
            if mode == "yield_only" {
                let ic = best.as_ref().map(|a| a.icon.as_str()).unwrap_or("alert");
                return out(
                    true,
                    false,
                    Some(format!("yield_alert_{ic}")),
                    None,
                    &self.stats,
                    &self.log_path,
                );
            }
            return out(false, false, None, best, &self.stats, &self.log_path);
        }

        // 3. Unrelated DCSM 0x321 pop-up
        let s321 = self.slot321_active
            || self
                .slot321_ended_at
                .map(|e| now_ms.saturating_sub(e) < SLOT_321_GRACE_MS)
                .unwrap_or(false);
        if s321 {
            return out(
                true,
                false,
                Some("hud_popup_0x321".to_string()),
                None,
                &self.stats,
                &self.log_path,
            );
        }

        // 4. Explicit yield slots (e.g. interactive detour popup)
        if let Some(first_y) = self.yields.values().next() {
            return out(
                true,
                false,
                Some(first_y.reason.clone()),
                None,
                &self.stats,
                &self.log_path,
            );
        }

        // 5. Unhandled GuidanceRenderedContent NOTIFY
        if let Some(n) = nav {
            if n.rendered_notify_active && n.rendered_notify_alert.is_none() {
                return out(
                    true,
                    false,
                    Some(format!("bmw_{}", n.rendered_notify_type.to_ascii_lowercase())),
                    None,
                    &self.stats,
                    &self.log_path,
                );
            }
            for (kind, should_yield) in &n.unknown_events {
                if *should_yield {
                    return out(
                        true,
                        false,
                        Some(format!("unseen_{}", kind.to_ascii_lowercase())),
                        None,
                        &self.stats,
                        &self.log_path,
                    );
                }
            }
        }

        if let Some(a) = best {
            if mode == "yield_only" {
                return out(
                    true,
                    false,
                    Some(format!("yield_alert_{}", a.icon)),
                    None,
                    &self.stats,
                    &self.log_path,
                );
            }
            return out(false, false, None, Some(a), &self.stats, &self.log_path);
        }

        out(false, false, None, None, &self.stats, &self.log_path)
    }

    fn pick_best_alert(
        &mut self,
        nav: Option<&NavAlertBundle>,
        units: &ResolvedUnits,
        now_ms: u64,
    ) -> Option<HudHazardAlert> {
        let mut cands: Vec<(i32, HudHazardAlert)> = Vec::new();
        for slot in [
            &self.traffic_popup,
            &self.traffic_widget_hazard,
            &self.foresight,
            &self.road_condition,
            &self.its_alert,
        ]
        .into_iter()
        .flatten()
        {
            if now_ms <= slot.until_ms {
                cands.push((slot.priority, slot.alert.clone()));
            }
        }
        if let Some(n) = nav {
            if n.rendered_notify_active {
                if let Some(ref a) = n.rendered_notify_alert {
                    cands.push((88, a.clone()));
                }
            }
            for (prio, a) in &n.nav_alerts {
                let max_m = if a.icon == "traffic" {
                    HORIZON_TRAFFIC_M
                } else {
                    HORIZON_ALERT_M
                };
                if a.inside || a.metres.map(|m| m <= max_m).unwrap_or(true) {
                    cands.push((*prio, a.clone()));
                }
            }
        }
        if cands.is_empty() {
            return None;
        }
        cands.sort_by(|(pa, a), (pb, b)| {
            pb.cmp(pa).then_with(|| {
                let ma = a.metres.unwrap_or(99_999.0);
                let mb = b.metres.unwrap_or(99_999.0);
                ma.partial_cmp(&mb).unwrap_or(std::cmp::Ordering::Equal)
            })
        });

        let mut best = cands[0].1.clone();
        if best.dist.is_none() || best.unit.is_none() {
            if let Some(m) = best.metres {
                let (d, u) = format_distance_from_metres(m, units);
                best.dist = d;
                best.unit = u;
            }
        }
        if best.length_dist.is_none() || best.length_unit.is_none() {
            if let Some(lm) = best.length_m.filter(|&v| v > 0.0) {
                let (d, u) = format_distance_from_metres(lm, units);
                best.length_dist = d;
                best.length_unit = u;
            }
        }
        if best.icon == "traffic" {
            let mut tr = best.traffic.clone().unwrap_or_default();
            for (_, sib) in cands.iter().skip(1) {
                if sib.icon != "traffic" {
                    continue;
                }
                if let Some(ref st) = sib.traffic {
                    if tr.segments.is_empty() && !st.segments.is_empty() {
                        tr.segments = st.segments.clone();
                    }
                    if tr.delay_sec < 30 && st.delay_sec >= 30 {
                        tr.delay_sec = st.delay_sec;
                    }
                    if tr.length_m <= 0.0 && st.length_m > 0.0 {
                        tr.length_m = st.length_m;
                    }
                }
            }
            if tr.length_m > 0.0 {
                let (ld, lu) = format_distance_from_metres(tr.length_m, units);
                if tr.length_dist.is_empty() {
                    tr.length_dist = ld.unwrap_or_default();
                    tr.length_unit = lu.unwrap_or_default();
                }
                let prev_max = self.traffic_spans.get(&best.id).copied().unwrap_or(0.0);
                let max_len = prev_max.max(tr.length_m);
                self.traffic_spans.insert(best.id.clone(), max_len);
                tr.progress_frac = if best.inside && max_len > 0.0 {
                    (1.0 - (tr.length_m / max_len)).clamp(0.06, 0.96)
                } else {
                    0.0
                };
            }
            tr.segments = normalize_traffic_segments(&tr.segments);
            if tr.segments.is_empty() {
                if let Some(n) = nav {
                    if !n.flow_items.is_empty() {
                        let raw_segs: Vec<TrafficSegment> = n
                            .flow_items
                            .iter()
                            .take(12)
                            .map(|(f, _, len)| TrafficSegment {
                                flow: f.clone(),
                                weight: if *len > 0.0 { *len } else { 200.0 },
                            })
                            .collect();
                        tr.segments = normalize_traffic_segments(&raw_segs);
                    }
                }
            }
            if let Some(ref line) = self.traffic_line {
                if now_ms.saturating_sub(self.traffic_line_at) <= 900_000 {
                    let am = if best.inside { Some(0.0) } else { best.metres };
                    let lm = (tr.length_m > 0.0).then_some(tr.length_m);
                    if let Some((segs, delay)) = match_traffic_line_details(line, am, lm) {
                        if tr.segments.is_empty() {
                            tr.segments = normalize_traffic_segments(&segs);
                        }
                        if tr.delay_sec < 30 && delay >= 30 {
                            tr.delay_sec = delay;
                        }
                    }
                }
            }
            if tr.delay_sec < 30 {
                if let Some(n) = nav {
                    if n.traffic_message_count == 1 && n.route_traffic_delay_sec >= 30 {
                        tr.delay_sec = n.route_traffic_delay_sec;
                    }
                }
            }
            if tr.severity_level.is_empty() {
                tr.severity_level = classify_traffic_severity(
                    None,
                    tr.delay_sec,
                    (tr.length_m > 0.0).then_some(tr.length_m),
                    None,
                );
            }
            if tr.delay_text.is_empty() && tr.delay_sec >= 30 {
                tr.delay_text = format_delay_min(tr.delay_sec, false);
            }
            best.traffic = Some(tr);
        }
        Some(best)
    }
}
