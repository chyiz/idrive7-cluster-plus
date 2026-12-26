//! Read-only HUD navigation, 2-tier lane guidance + ego lane (`carPositionLaneIndex`),
//! `NavigationStatus` ETA, highway shields/exit badges, traffic flow items, and exact
//! intersection mini-map auto-yield detection (`GuidanceRenderedContent`, `GS31`/`GS32`, DCSM).
//!
//! 1:1 port of `apps/cluster_metrics/nav_tracker.js` + `redline_nav.js` + `NavigationStatus` ETA.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;

use crate::domain::hud_alerts::{
    classify_alert_presentation, classify_traffic_severity, decode_navi_delay_sec,
    format_delay_min, infer_icon_from_text, infer_severity_from_text, normalize_flow_token,
    safe_str, NavAlertBundle,
};
use crate::someip::codec::SomeipValue;
use crate::types::{
    HudHazardAlert, NavEta, NavLaneItem, NavLanes, NavManeuver, NavSnapshot, NavThenManeuver,
    TrafficRibbon, TrafficSegment,
};

pub const DEFAULT_CR_STATUS_PATH: &str = "/run/cluster-render/status.txt";
pub const DEFAULT_WAZE_STATUS_PATH: &str = "/run/waze-on-cluster/status.json";

const STALE_MS: u64 = 6_000;
const LANES_MINIMAP_MAX_MS: u64 = 18_000;
const NO_TURN_FALLBACK_MS: u64 = 5_000;
const LANE_PROMO_MS: u64 = 420;
const HUD_MINIMAP_EXIT_HOLD_MS: u64 = 1_200;
const THEN_MAX_GAP_M: f32 = 150.0;
const STRAIGHT_DEG: i32 = 30;

const TURN_DIRS: &[&str] = &[
    "NONE",
    "STRAIGHT_ON",
    "LEFT",
    "SLIGHT_LEFT",
    "HARD_LEFT",
    "RIGHT",
    "SLIGHT_RIGHT",
    "HARD_RIGHT",
    "UTURN_RIGHT",
    "UTURN_LEFT",
];
const BRANCH_TYPES: &[Option<&str>] = &[
    None,
    Some("BRANCH_LEFT"),
    Some("BRANCH_RIGHT"),
    Some("HIGHWAY_IN_LEFT"),
    Some("HIGHWAY_IN_RIGHT"),
    Some("HIGHWAY_IN_STRAIGHT"),
    Some("HIGHWAY_OUT_LEFT"),
    Some("HIGHWAY_OUT_RIGHT"),
    Some("HIGHWAY_OUT_STRAIGHT"),
    Some("FORK_LEFT"),
    Some("FORK_RIGHT"),
    Some("TRIPLE_FORK_LEFT"),
    Some("TRIPLE_FORK_RIGHT"),
    Some("TRIPLE_FORK_STRAIGHT"),
    Some("OVERPASS"),
    Some("UNDERPASS"),
];
const DIST_UNITS: &[&str] = &["NONE", "KM", "MILE_UK", "MILE_US", "METER", "YARD", "FEET"];
const LANE_INFOS: &[&str] = &[
    "NONE",
    "ELLIPSIS",
    "BUS",
    "HOV",
    "SCOOTER",
    "BIKE",
    "TOLL_ETC",
    "TOLL_CASH",
    "TOLL_ETC_CASH",
    "BLOCKED",
];
const LANE_MARKERS: &[Option<&str>] = &[None, Some("SOLID"), Some("DASHED")];
const PROVIDERS: &[&str] = &["NONE", "CAR_PLAY", "ANDROID_AUTO", "CAR_LIFE", "OTHER"];
const GUIDING_STEPS: &[&str] = &["GS0", "GS1", "GS2", "GS31", "GS32"];
const RENDERED_CONTENT_TYPES: &[&str] = &[
    "NONE",
    "HIGH_GUIDING",
    "JUNCTION_VIEW",
    "CITY_HIGHWAY_MAP",
    "SIGN_POST_INFO",
    "SAPA",
    "TUNNEL",
    "SCREENSHOT",
    "NOTIFY",
];
const DISPLAY_TYPES: &[&str] = &["NONE", "CID", "IC", "HUD"];

fn enum_from_list(list: &[&str], v: Option<&SomeipValue>) -> Option<String> {
    let val = v?;
    if let Some(s) = val.enum_name().or_else(|| val.as_str()) {
        if list.contains(&s) {
            return Some(s.to_string());
        }
    }
    if let Some(n) = val.enum_value() {
        if n >= 0 && (n as usize) < list.len() {
            return Some(list[n as usize].to_string());
        }
    }
    None
}

fn enum_from_opt_list(list: &[Option<&str>], v: Option<&SomeipValue>) -> Option<String> {
    let val = v?;
    if let Some(s) = val.enum_name().or_else(|| val.as_str()) {
        if list.iter().flatten().any(|&x| x == s) {
            return Some(s.to_string());
        }
    }
    if let Some(n) = val.enum_value() {
        if n >= 0 && (n as usize) < list.len() {
            return list[n as usize].map(ToOwned::to_owned);
        }
    }
    None
}

fn dist_unit_label(name: &str) -> Option<&'static str> {
    match name {
        "KM" => Some("km"),
        "METER" => Some("m"),
        "MILE_UK" | "MILE_US" => Some("mi"),
        "YARD" => Some("yd"),
        "FEET" => Some("ft"),
        _ => None,
    }
}

fn unit_metres_factor(unit: &str) -> Option<f32> {
    match unit {
        "km" => Some(1000.0),
        "m" => Some(1.0),
        "mi" => Some(1609.344),
        "yd" => Some(0.9144),
        "ft" => Some(0.3048),
        _ => None,
    }
}

pub fn metres_from_dist(dist: &str, unit: &str) -> Option<f32> {
    if dist.is_empty() || unit.is_empty() {
        return None;
    }
    let factor = unit_metres_factor(unit)?;
    let trimmed = dist.trim();
    let normalized = trimmed.replace(',', ".");
    let val: f32 = normalized.parse().ok()?;
    if val.is_finite() && val >= 0.0 {
        Some(val * factor)
    } else {
        None
    }
}

fn decode_formatted_distance(body: &SomeipValue) -> (String, String, bool, Option<f32>) {
    let Some(f) = body.field("formattedDistance") else {
        return (String::new(), String::new(), false, None);
    };
    let raw_dist = f
        .field("rawDistance")
        .and_then(SomeipValue::as_f64)
        .filter(|&d| d.is_finite() && (0.0..1e7).contains(&d))
        .map(|d| d as f32);
    let unit_name = enum_from_list(DIST_UNITS, f.field("unit"));
    let uk = matches!(unit_name.as_deref(), Some("MILE_UK" | "YARD"));
    let unit = unit_name
        .as_deref()
        .and_then(dist_unit_label)
        .unwrap_or("")
        .to_string();
    let mut dist = f
        .field("distance")
        .and_then(|d| {
            d.as_str()
                .map(ToOwned::to_owned)
                .or_else(|| d.as_f64().map(|n| n.to_string()))
        })
        .map(|s| safe_str(&s))
        .unwrap_or_default();
    dist = dist
        .replace('\u{00BD}', ".5")
        .replace('\u{00BC}', ".25")
        .replace('\u{00BE}', ".75");
    if !unit.is_empty() && dist.to_ascii_lowercase().ends_with(&unit) {
        let new_len = dist.len().saturating_sub(unit.len());
        dist = dist[..new_len].trim().to_string();
    }
    if dist.is_empty() || unit.is_empty() || !dist.chars().any(|c| c.is_ascii_digit()) {
        return (String::new(), String::new(), false, raw_dist);
    }
    let m = metres_from_dist(&dist, &unit).or(raw_dist);
    (dist, unit, uk, m)
}

fn decode_description(body: &SomeipValue, is_highway_exit: bool) -> (String, String, Vec<String>) {
    let Some(els) = body
        .field("description")
        .and_then(|d| d.field("elements"))
        .and_then(SomeipValue::as_array)
    else {
        return (String::new(), String::new(), Vec::new());
    };
    let mut exit_badge = String::new();
    let mut shields: Vec<String> = Vec::new();
    let mut parts: Vec<String> = Vec::new();

    for (idx, el) in els.iter().enumerate() {
        let (kind_opt, inner) = if let Some((k, v)) = el.union_member() {
            (Some(k), v)
        } else {
            (None, el)
        };
        if kind_opt == Some("icon") || inner.field("icon").is_some() {
            let ic_obj = if kind_opt == Some("icon") {
                inner
            } else {
                inner.field("icon").unwrap_or(inner)
            };
            if let Some(txt) = ic_obj.field("text").and_then(SomeipValue::as_str) {
                let ic = safe_str(txt);
                if ic.is_empty() {
                    continue;
                }
                let up = ic.to_ascii_uppercase();
                let explicit_exit = up.starts_with("EXIT ")
                    || up.starts_with("AUSFAHRT ")
                    || up.starts_with("SORTIE ");
                if exit_badge.is_empty() && explicit_exit {
                    exit_badge = up
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or(&up)
                        .to_string();
                } else if exit_badge.is_empty()
                    && idx == 0
                    && is_highway_exit
                    && up.len() <= 5
                    && up.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
                {
                    exit_badge = up;
                } else if (up.starts_with("I-")
                    || up.starts_with("US-")
                    || up.starts_with("CA-")
                    || up.starts_with("SR-")
                    || up.chars().all(|c| c.is_ascii_digit()))
                    && shields.len() < 2
                    && !shields.contains(&ic)
                {
                    shields.push(ic);
                } else if parts.last().map(String::as_str) != Some(ic.as_str()) {
                    parts.push(ic);
                }
            }
        } else if let Some(tx) = if kind_opt == Some("text") {
            inner.as_str()
        } else {
            inner.field("text").and_then(SomeipValue::as_str)
        } {
            let s = safe_str(tx);
            if !s.is_empty() && parts.last().map(String::as_str) != Some(s.as_str()) {
                parts.push(s);
            }
        }
    }

    let mut road = parts.join(" ");
    if exit_badge.is_empty() {
        let up = road.to_ascii_uppercase();
        for pfx in ["EXIT ", "AUSFAHRT ", "SORTIE "] {
            if let Some(rest) = up.strip_prefix(pfx) {
                if let Some(tok) = rest.split_whitespace().next() {
                    if tok.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                        exit_badge = tok.to_string();
                        let strip_len = pfx.len() + tok.len();
                        road = road
                            .get(strip_len..)
                            .unwrap_or("")
                            .trim_start_matches(|c: char| {
                                c.is_whitespace() || matches!(c, ':' | ',' | '-' | '/')
                            })
                            .to_string();
                    }
                }
                break;
            }
        }
    }
    (road, exit_badge, shields)
}

#[derive(Debug, Clone)]
struct InternalManeuver {
    m: NavManeuver,
    passive: bool,
    dtd: Option<f32>,
    guiding_step: Option<String>,
    uid: Option<i64>,
}

fn is_straight_on(m: &NavManeuver) -> bool {
    if m.kind == "turn" {
        return m.dir == "STRAIGHT_ON";
    }
    if m.kind == "roundabout" {
        if let Some(ang) = m.exit_angle {
            return ang.min(360 - ang) <= STRAIGHT_DEG;
        }
    }
    false
}

fn is_high_guiding_step(im: &InternalManeuver) -> bool {
    if im.passive || is_straight_on(&im.m) {
        return false;
    }
    matches!(im.guiding_step.as_deref(), Some("GS31" | "GS32"))
}

fn decode_maneuver_event(e: &SomeipValue) -> Option<InternalManeuver> {
    let (kind_name, body) = e.union_member()?;
    let (dist, unit, uk, metres) = decode_formatted_distance(body);
    let dtd = body
        .field("distanceToDestination")
        .and_then(SomeipValue::as_f64)
        .filter(|&d| d.is_finite() && d >= 0.0)
        .map(|d| d as f32);
    let uid = body.field("uid").and_then(SomeipValue::as_i64);
    let guiding_step = enum_from_list(GUIDING_STEPS, body.field("guidingStep"));

    if kind_name == "passiveManeuver" {
        if dist.is_empty() {
            return None;
        }
        let (road, exit_badge, shields) = decode_description(body, false);
        return Some(InternalManeuver {
            m: NavManeuver {
                kind: "turn".to_string(),
                dir: "STRAIGHT_ON".to_string(),
                geom: String::new(),
                exit: None,
                exit_angle: None,
                side: None,
                flag: None,
                stop: false,
                dist,
                unit,
                metres,
                countdown_frac: None,
                uk,
                road,
                exit_badge,
                shields,
                then: None,
            },
            passive: true,
            dtd,
            guiding_step: None,
            uid,
        });
    }

    let (kind, dir, geom, exit, exit_angle, side, flag, stop) = match kind_name {
        "intersection" => {
            let dir = enum_from_list(TURN_DIRS, body.field("direction"))
                .unwrap_or_else(|| "NONE".to_string());
            let geom = body
                .field("detailedGeometry")
                .and_then(SomeipValue::enum_name)
                .filter(|&g| g != "UNDEFINED" && g != "NONE")
                .unwrap_or("")
                .to_string();
            ("turn", dir, geom, None, None, None, None, false)
        }
        "branch" => {
            let dir = enum_from_opt_list(BRANCH_TYPES, body.field("branchType"))
                .unwrap_or_else(|| "NONE".to_string());
            let geom = body
                .field("detailedGeometry")
                .and_then(SomeipValue::enum_name)
                .filter(|&g| g != "UNDEFINED" && g != "NONE")
                .unwrap_or("")
                .to_string();
            ("branch", dir, geom, None, None, None, None, false)
        }
        "roundabout" => {
            let exit = body
                .field("exitNumber")
                .and_then(SomeipValue::as_u64)
                .filter(|&n| n > 0 && n < 100)
                .map(|n| n as u32);
            let exit_angle = body
                .field("exitAngle")
                .and_then(SomeipValue::as_i64)
                .filter(|&a| (-360..=720).contains(&a))
                .map(|a| a.rem_euclid(360) as i32);
            let side = if body
                .field("driveDirection")
                .map(|s| s.enum_value() == Some(1) || s.enum_name() == Some("LEFT"))
                .unwrap_or(false)
            {
                Some("left".to_string())
            } else {
                Some("right".to_string())
            };
            (
                "roundabout",
                String::new(),
                String::new(),
                exit,
                exit_angle,
                side,
                None,
                false,
            )
        }
        "alongMainRoad" => {
            let dir = body
                .field("mainRoadDirection")
                .and_then(SomeipValue::enum_name)
                .unwrap_or("NONE")
                .to_string();
            ("keep", dir, String::new(), None, None, None, None, false)
        }
        "laneChange" => {
            let dir = body
                .field("changeSide")
                .and_then(SomeipValue::enum_name)
                .unwrap_or("NONE")
                .to_string();
            ("lanechange", dir, String::new(), None, None, None, None, false)
        }
        "destinationManeuver" => {
            let dir = body
                .field("position")
                .and_then(SomeipValue::enum_name)
                .unwrap_or("CENTER")
                .to_string();
            let is_flag = body
                .field("isCheckeredFlag")
                .and_then(SomeipValue::as_bool)
                .unwrap_or(true);
            let stop_num = body
                .field("stopOverNumber")
                .and_then(SomeipValue::as_u64)
                .filter(|&n| n > 0);
            (
                "destination",
                dir,
                String::new(),
                None,
                None,
                None,
                Some(if is_flag { "checkered" } else { "stopover" }.to_string()),
                !is_flag && stop_num.is_some(),
            )
        }
        "vehicleTransportation" => {
            let dir = body
                .field("type")
                .and_then(SomeipValue::enum_name)
                .unwrap_or("FERRY")
                .to_string();
            ("transport", dir, String::new(), None, None, None, None, false)
        }
        _ => return None,
    };

    let is_hwy_exit = kind == "branch" || geom.starts_with("EXIT_");
    let (road, exit_badge, shields) = decode_description(body, is_hwy_exit);
    Some(InternalManeuver {
        m: NavManeuver {
            kind: kind.to_string(),
            dir,
            geom,
            exit,
            exit_angle,
            side,
            flag,
            stop,
            dist,
            unit,
            metres,
            countdown_frac: None,
            uk,
            road,
            exit_badge,
            shields,
            then: None,
        },
        passive: false,
        dtd,
        guiding_step,
        uid,
    })
}

fn decode_guidance_alert_event(
    e: &SomeipValue,
    source: &str,
) -> Option<(i32, HudHazardAlert)> {
    let (kind, body) = e.union_member()?;
    let (dist, unit, _, m_dist) = decode_formatted_distance(body);
    let inside = body
        .field("isInsideEvent")
        .and_then(SomeipValue::as_bool)
        .unwrap_or(false);
    let (road, _, _) = decode_description(body, false);
    let uid = body
        .field("uid")
        .and_then(SomeipValue::as_i64)
        .map(|u| u.to_string())
        .unwrap_or_default();
    let len_m = body
        .field("length")
        .and_then(SomeipValue::as_f64)
        .filter(|&l| l > 0.0 && l < 1e7)
        .map(|l| l as f32);

    match kind {
        "speedCamera" => {
            let title = if road.is_empty() {
                "SPEED CAMERA".to_string()
            } else {
                road.clone()
            };
            let near = inside || m_dist.map(|m| m <= 250.0).unwrap_or(false);
            let prio = if near { 94 } else { 84 };
            Some((
                prio,
                HudHazardAlert {
                    id: format!("{source}:cam:{}", if uid.is_empty() { &title } else { &uid }),
                    source: source.to_string(),
                    icon: "camera".to_string(),
                    title: title.clone(),
                    subtitle: if road.is_empty() {
                        String::new()
                    } else {
                        "SPEED CAMERA".to_string()
                    },
                    dist: (!dist.is_empty()).then_some(dist),
                    unit: (!unit.is_empty()).then_some(unit),
                    metres: m_dist,
                    length_m: None,
                    length_dist: None,
                    length_unit: None,
                    severity: if near { "red" } else { "amber" }.to_string(),
                    inside,
                    presentation: "flash_then_pill".to_string(),
                    traffic: None,
                    hud_text: title,
                    preview_key: None,
                },
            ))
        }
        "speedSectionCamera" => {
            let prio = if inside { 92 } else { 86 };
            Some((
                prio,
                HudHazardAlert {
                    id: format!("{source}:seccam:{uid}"),
                    source: source.to_string(),
                    icon: "camera".to_string(),
                    title: "AVG SPEED ZONE".to_string(),
                    subtitle: road,
                    dist: (!dist.is_empty()).then_some(dist),
                    unit: (!unit.is_empty()).then_some(unit),
                    metres: m_dist,
                    length_m: len_m,
                    length_dist: None,
                    length_unit: None,
                    severity: if inside { "red" } else { "amber" }.to_string(),
                    inside,
                    presentation: "flash_then_pill".to_string(),
                    traffic: None,
                    hud_text: "AVG SPEED ZONE".to_string(),
                    preview_key: None,
                },
            ))
        }
        "dangerousCurve" => {
            let dir = body
                .field("dangerousCurveDirection")
                .and_then(|d| {
                    d.enum_name()
                        .map(|s| s.to_ascii_uppercase())
                        .or_else(|| match d.enum_value() {
                            Some(0) => Some("LEFT".to_string()),
                            Some(1) => Some("RIGHT".to_string()),
                            Some(2 | 3) => Some("LEFT_RIGHT".to_string()),
                            _ => None,
                        })
                })
                .unwrap_or_default();
            let (icon, title) = match dir.as_str() {
                "LEFT" => ("curve_left", "SHARP LEFT"),
                "RIGHT" => ("curve_right", "SHARP RIGHT"),
                "LEFT_RIGHT" | "RIGHT_LEFT" => ("curve_s", "WINDING ROAD"),
                _ => ("curve_s", "SHARP CURVE"),
            };
            let near = inside || m_dist.map(|m| m <= 200.0).unwrap_or(false);
            let prio = if near { 91 } else { 84 };
            Some((
                prio,
                HudHazardAlert {
                    id: format!("{source}:curve:{}", if uid.is_empty() { &dir } else { &uid }),
                    source: source.to_string(),
                    icon: icon.to_string(),
                    title: title.to_string(),
                    subtitle: road,
                    dist: (!dist.is_empty()).then_some(dist),
                    unit: (!unit.is_empty()).then_some(unit),
                    metres: m_dist,
                    length_m: len_m,
                    length_dist: None,
                    length_unit: None,
                    severity: if near { "red" } else { "amber" }.to_string(),
                    inside,
                    presentation: "flash_then_pill".to_string(),
                    traffic: None,
                    hud_text: title.to_string(),
                    preview_key: None,
                },
            ))
        }
        "schoolZone" => {
            let prio = if inside { 90 } else { 85 };
            Some((
                prio,
                HudHazardAlert {
                    id: format!("{source}:school:{uid}"),
                    source: source.to_string(),
                    icon: "school".to_string(),
                    title: "SCHOOL ZONE".to_string(),
                    subtitle: road,
                    dist: (!dist.is_empty()).then_some(dist),
                    unit: (!unit.is_empty()).then_some(unit),
                    metres: m_dist,
                    length_m: len_m,
                    length_dist: None,
                    length_unit: None,
                    severity: if inside { "red" } else { "amber" }.to_string(),
                    inside,
                    presentation: "flash_then_pill".to_string(),
                    traffic: None,
                    hud_text: "SCHOOL ZONE".to_string(),
                    preview_key: None,
                },
            ))
        }
        "trafficEvent" => {
            let delay_sec = decode_navi_delay_sec(body.field("delay"))
                .max(decode_navi_delay_sec(body.field("travelTimeDelay")));
            if road.is_empty() && delay_sec == 0 {
                return None;
            }
            let title = if road.is_empty() {
                "TRAFFIC AHEAD".to_string()
            } else {
                road
            };
            let icon = infer_icon_from_text(&title);
            let severity = infer_severity_from_text(&title, icon);
            let pres = classify_alert_presentation(icon, severity, &title);
            let delay_txt = format_delay_min(delay_sec, false);
            let mut segs = Vec::new();
            if let Some(tsi) = body.field("trafficSegmentsInfo") {
                if let Some(arr) = tsi.field("segments").and_then(SomeipValue::as_array) {
                    for s in arr {
                        if let Some(tok) = normalize_flow_token(s.field("flow")) {
                            segs.push(TrafficSegment {
                                flow: tok.to_string(),
                                weight: 1.0,
                            });
                        }
                    }
                } else if let Some(arr) = tsi.field("overview").and_then(SomeipValue::as_array) {
                    for s in arr {
                        if let Some(tok) = normalize_flow_token(Some(s)) {
                            segs.push(TrafficSegment {
                                flow: tok.to_string(),
                                weight: 1.0,
                            });
                        }
                    }
                }
            }
            let traffic = if icon == "traffic" {
                Some(TrafficRibbon {
                    segments: segs,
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
                90
            } else if icon == "traffic" {
                76
            } else {
                82
            };
            Some((
                prio,
                HudHazardAlert {
                    id: format!(
                        "{source}:traffic:{}",
                        if uid.is_empty() { &title } else { &uid }
                    ),
                    source: source.to_string(),
                    icon: icon.to_string(),
                    title: title.clone(),
                    subtitle: delay_txt,
                    dist: (!dist.is_empty()).then_some(dist),
                    unit: (!unit.is_empty()).then_some(unit),
                    metres: m_dist.filter(|&m| m > 0.0),
                    length_m: len_m,
                    length_dist: None,
                    length_unit: None,
                    severity: severity.to_string(),
                    inside,
                    presentation: pres.to_string(),
                    traffic,
                    hud_text: title,
                    preview_key: None,
                },
            ))
        }
        _ => None,
    }
}

#[derive(Debug, Clone)]
struct DecodedLaneRow {
    uid: Option<String>,
    lanes: Vec<NavLaneItem>,
    rec: Vec<usize>,
    markers: Vec<String>,
    dtd: Option<f32>,
}

fn decode_lane_row(row: &SomeipValue) -> Option<DecodedLaneRow> {
    let raw_lanes = row.field("lanes")?.as_array()?;
    if raw_lanes.is_empty() {
        return None;
    }
    let mut lanes = Vec::with_capacity(raw_lanes.len().min(16));
    for l in raw_lanes.iter().take(16) {
        let mut follows: Vec<String> = l
            .field("directionsToFollow")
            .and_then(SomeipValue::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| enum_from_list(TURN_DIRS, Some(x)))
                    .filter(|s| s != "NONE")
                    .collect()
            })
            .unwrap_or_default();
        if let Some(one) = enum_from_list(TURN_DIRS, l.field("directionToFollow")) {
            if one != "NONE" && !follows.contains(&one) {
                follows.insert(0, one);
            }
        }
        let others: Vec<String> = l
            .field("otherDirections")
            .and_then(SomeipValue::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| enum_from_list(TURN_DIRS, Some(x)))
                    .filter(|s| s != "NONE" && !follows.contains(s))
                    .collect()
            })
            .unwrap_or_default();
        let raw_hi = l
            .field("isHighlighted")
            .or_else(|| l.field("highlight"))
            .and_then(SomeipValue::as_bool);
        let hi = match raw_hi {
            Some(true) => true,
            Some(false) => false,
            None => !follows.is_empty(),
        };
        let info = enum_from_list(LANE_INFOS, l.field("additionalLaneInfo"))
            .filter(|s| s != "NONE");
        lanes.push(NavLaneItem {
            follows,
            others,
            hi,
            info,
        });
    }
    let rec_idx = row
        .field("recommendedCarPositionLaneIndex")
        .or_else(|| row.field("recommendedLaneIndex"))
        .and_then(SomeipValue::as_u64)
        .map(|n| n as usize)
        .filter(|&n| n < lanes.len());
    let mut rec = Vec::new();
    if let Some(r) = rec_idx {
        if !lanes[r].hi && !lanes[r].follows.is_empty() {
            lanes[r].hi = true;
        }
        rec.push(r);
    }
    let markers = row
        .field("laneMarkers")
        .and_then(SomeipValue::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| enum_from_opt_list(LANE_MARKERS, Some(x)))
                .collect()
        })
        .unwrap_or_default();
    let dtd = row
        .field("distanceToDestination")
        .and_then(SomeipValue::as_f64)
        .filter(|&d| d.is_finite() && d >= 0.0)
        .map(|d| d as f32);
    let uid = row.field("uid").and_then(|u| {
        u.as_str()
            .map(ToOwned::to_owned)
            .or_else(|| u.as_i64().map(|n| n.to_string()))
    });
    Some(DecodedLaneRow {
        uid,
        lanes,
        rec,
        markers,
        dtd,
    })
}

pub fn decode_lanes(v: &SomeipValue) -> Option<(NavLanes, Option<String>, Option<f32>)> {
    let raw_rows = v.field("rows")?.as_array()?;
    let mut rows = Vec::new();
    for r in raw_rows.iter().take(2) {
        if let Some(dec) = decode_lane_row(r) {
            rows.push(dec);
        }
    }
    if rows.is_empty() {
        return None;
    }
    let mut primary = rows.remove(0);
    let mut next_row = rows.into_iter().next();
    if let Some(ref next) = next_row {
        if let (Some(p_dtd), Some(n_dtd)) = (primary.dtd, next.dtd) {
            if p_dtd > n_dtd {
                let old_p = primary;
                primary = next_row.unwrap();
                next_row = Some(old_p);
            }
        }
    }
    let ego_lane = v
        .field("carPositionLaneIndex")
        .and_then(SomeipValue::as_u64)
        .map(|n| n as usize)
        .filter(|&n| n < primary.lanes.len());
    let uid = primary.uid.clone();
    let dtd = primary.dtd;
    Some((
        NavLanes {
            lanes: primary.lanes,
            markers: primary.markers,
            rec: primary.rec,
            ego_lane,
            next: next_row.map(|n| n.lanes).unwrap_or_default(),
            anim: 0.0,
        },
        uid,
        dtd,
    ))
}

#[derive(Debug, Clone, Default)]
pub struct ParsedHudStatus {
    pub mini_map_scene: bool,
    pub slot321_active: bool,
    pub slot321_content: String,
    pub list_slot: String,
    pub list_content: String,
    pub hud_slots: String,
}

pub fn parse_hud_status_text(txt: &str) -> ParsedHudStatus {
    let mut out = ParsedHudStatus::default();
    let mut slots = Vec::new();
    for line in txt.lines() {
        let l = line.trim();
        let Some(rest) = l.strip_prefix("slot ") else {
            continue;
        };
        let Some((lhs, rhs)) = rest.split_once(':') else {
            continue;
        };
        let mut lhs_toks = lhs.split_whitespace();
        let Some(slot_hex_raw) = lhs_toks.next() else {
            continue;
        };
        let slot_hex = slot_hex_raw.to_ascii_lowercase();
        if !slot_hex.starts_with("0x3") {
            continue;
        }
        let slot_st: u32 = lhs_toks
            .filter_map(|t| t.parse::<u32>().ok())
            .next()
            .unwrap_or(0);
        let mut short_ents = Vec::new();
        for ent in rhs.split(',') {
            let toks: Vec<&str> = ent.split_whitespace().collect();
            let mut content_id = None;
            let mut map_st = None;
            for (i, &tok) in toks.iter().enumerate() {
                if tok.starts_with("0x") || tok.starts_with("0X") {
                    content_id = u32::from_str_radix(&tok[2..], 16).ok();
                } else if tok == "map" {
                    map_st = toks.get(i + 1).and_then(|v| v.parse::<u32>().ok());
                }
            }
            let (Some(cid), Some(mst)) = (content_id, map_st) else {
                continue;
            };
            let short_c = format!("{cid:x}");
            short_ents.push(format!("{short_c}@m{mst}"));
            let is_guidance = matches!(
                cid,
                0x0100_0200
                    | 0x0100_0201
                    | 0x0100_0210
                    | 0x0100_0211
                    | 0x0100_0300
                    | 0x0100_0301
                    | 0x0100_0310..=0x0100_0314
            );
            if matches!(cid, 0x0100_0200 | 0x0100_0201)
                && (1..=3).contains(&mst)
                && matches!(slot_st, 1 | 2)
            {
                out.mini_map_scene = true;
            }
            if cid != 0 && !is_guidance && matches!(mst, 1 | 2) {
                if slot_hex == "0x321" {
                    out.slot321_active = true;
                    out.slot321_content = format!("0x{short_c}");
                } else if matches!(slot_hex.as_str(), "0x322" | "0x371" | "0x372") {
                    out.list_slot = slot_hex.clone();
                    out.list_content = format!("0x{short_c}");
                }
            }
        }
        slots.push(format!(
            "{slot_hex} s{slot_st}:{}",
            if short_ents.is_empty() {
                "empty".to_string()
            } else {
                short_ents.join(",")
            }
        ));
    }
    out.hud_slots = slots.join(" | ");
    out
}

pub fn parse_waze_hud_showing(txt: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(txt) else {
        return false;
    };
    if v.get("hud_state").and_then(|x| x.as_str()) == Some("showing")
        || v.get("hudState").and_then(|x| x.as_str()) == Some("showing")
    {
        return true;
    }
    v.get("state").and_then(|x| x.as_str()) == Some("showing")
        && matches!(
            v.get("target").and_then(|x| x.as_str()),
            Some("hud" | "both")
        )
}

#[derive(Debug, Clone)]
struct RenderedViewState {
    content_type: String,
    scene_id: u32,
    is_map: bool,
    is_notify: bool,
    assoc_alert: Option<HudHazardAlert>,
}

/// Complete HUD navigation + ETA + mini-map state tracker.
pub struct NavTracker {
    cr_status_path: PathBuf,
    waze_status_path: PathBuf,
    mini_map_exit_hold_ms: u64,

    // Route presence flags
    guidance_state: Option<String>,
    nav_status_guiding: Option<bool>,
    provider: Option<String>,
    carplay_active: bool,
    aa_active: bool,
    sure_seen: bool,
    reset_at_ms: u64,

    // Maneuvers
    turn: Option<InternalManeuver>,
    turn_at: u64,
    events_ok_at: u64,
    dart: Option<InternalManeuver>,
    dart_at: u64,
    rendered_turn: Option<InternalManeuver>,
    rendered_turn_at: u64,
    next_int: Option<InternalManeuver>,
    next_int_at: u64,
    turn_key: String,
    turn_initial_metres: Option<f32>,

    // Lanes
    lanes: Option<NavLanes>,
    lanes_uid: Option<String>,
    lanes_dtd: Option<f32>,
    lanes_at: u64,
    lane_promo_start_ms: Option<u64>,
    lanes_seen_for_turn: bool,
    lanes_switched_to_minimap: bool,
    lanes_minimap_since: u64,

    // ETA (`NavigationStatus.nextDestinationInfo` & `Guidance.nextDestinationInfo`)
    eta: Option<NavEta>,
    dest_dist_m: Option<f32>,
    dest_dist_at: u64,
    route_traffic_delay_sec: u32,

    // Rendered content & GS31/GS32 mini-map detection
    view_targets: HashMap<String, String>,
    view_states: HashMap<String, RenderedViewState>,
    hud_view_seen: bool,
    hud_rendered_minimap: bool,
    hud_rendered_reason: String,
    hud_rendered_last_reason: String,
    hud_rendered_cleared_at: Option<u64>,
    hud_rendered_notify: Option<(String, Option<HudHazardAlert>)>,
    rc_event_count: u64,
    guiding_step: Option<String>,
    guiding_step_minimap: bool,
    guiding_step_last_reason: String,
    guiding_step_cleared_at: Option<u64>,

    // Horizon alerts & flow items
    nav_alerts: Vec<(i32, HudHazardAlert)>,
    nav_alerts_at: u64,
    flow_items: Vec<(String, Option<f32>, f32)>,
    flow_items_at: u64,
    unknown_events: Vec<(String, bool)>,
    unknown_events_at: u64,
    traffic_alert: Option<(i32, HudHazardAlert)>,
    traffic_alert_at: u64,
    traffic_message_count: u32,

    // External status files
    route_active_since: u64,
    last_valid_show_at: u64,
    last_status_poll: u64,
    last_waze_poll: u64,
    dcsm_minimap: bool,
    slot321_active: bool,
    slot321_content: String,
    list_slot: String,
    list_until: u64,
    hud_slots: String,
    woc_hud_showing: bool,
    last_err: Option<String>,
}

impl Default for NavTracker {
    fn default() -> Self {
        Self::new(
            PathBuf::from(DEFAULT_CR_STATUS_PATH),
            PathBuf::from(DEFAULT_WAZE_STATUS_PATH),
        )
    }
}

impl NavTracker {
    pub fn new(cr_status_path: PathBuf, waze_status_path: PathBuf) -> Self {
        Self {
            cr_status_path,
            waze_status_path,
            mini_map_exit_hold_ms: HUD_MINIMAP_EXIT_HOLD_MS,
            guidance_state: None,
            nav_status_guiding: None,
            provider: None,
            carplay_active: false,
            aa_active: false,
            sure_seen: false,
            reset_at_ms: 0,
            turn: None,
            turn_at: 0,
            events_ok_at: 0,
            dart: None,
            dart_at: 0,
            rendered_turn: None,
            rendered_turn_at: 0,
            next_int: None,
            next_int_at: 0,
            turn_key: String::new(),
            turn_initial_metres: None,
            lanes: None,
            lanes_uid: None,
            lanes_dtd: None,
            lanes_at: 0,
            lane_promo_start_ms: None,
            lanes_seen_for_turn: false,
            lanes_switched_to_minimap: false,
            lanes_minimap_since: 0,
            eta: None,
            dest_dist_m: None,
            dest_dist_at: 0,
            route_traffic_delay_sec: 0,
            view_targets: HashMap::new(),
            view_states: HashMap::new(),
            hud_view_seen: false,
            hud_rendered_minimap: false,
            hud_rendered_reason: String::new(),
            hud_rendered_last_reason: String::new(),
            hud_rendered_cleared_at: None,
            hud_rendered_notify: None,
            rc_event_count: 0,
            guiding_step: None,
            guiding_step_minimap: false,
            guiding_step_last_reason: String::new(),
            guiding_step_cleared_at: None,
            nav_alerts: Vec::new(),
            nav_alerts_at: 0,
            flow_items: Vec::new(),
            flow_items_at: 0,
            unknown_events: Vec::new(),
            unknown_events_at: 0,
            traffic_alert: None,
            traffic_alert_at: 0,
            traffic_message_count: 0,
            route_active_since: 0,
            last_valid_show_at: 0,
            last_status_poll: 0,
            last_waze_poll: 0,
            dcsm_minimap: false,
            slot321_active: false,
            slot321_content: String::new(),
            list_slot: String::new(),
            list_until: 0,
            hud_slots: String::new(),
            woc_hud_showing: false,
            last_err: None,
        }
    }

    pub fn route_sure(&self) -> bool {
        self.guidance_state.as_deref() == Some("ACTIVE")
            || self.nav_status_guiding == Some(true)
            || self.carplay_active
            || self.aa_active
    }

    pub fn routing(&self) -> bool {
        if self.sure_seen {
            self.route_sure()
        } else {
            self.route_sure()
                || self
                    .provider
                    .as_deref()
                    .map(|p| !p.is_empty() && p != "NONE")
                    .unwrap_or(false)
        }
    }

    pub fn phones_mismatch(&self) -> bool {
        if self.carplay_active && self.aa_active {
            return true;
        }
        (self.provider.as_deref() == Some("CAR_PLAY") && self.aa_active && !self.carplay_active)
            || (self.provider.as_deref() == Some("ANDROID_AUTO")
                && self.carplay_active
                && !self.aa_active)
    }

    pub fn guide_source(&self) -> &'static str {
        if self.carplay_active {
            return "CAR_PLAY";
        }
        if self.aa_active {
            return "ANDROID_AUTO";
        }
        match self.provider.as_deref() {
            Some("CAR_PLAY") if !self.sure_seen => "CAR_PLAY",
            Some("ANDROID_AUTO") if !self.sure_seen => "ANDROID_AUTO",
            Some("CAR_LIFE") => "CAR_LIFE",
            _ => "BMW",
        }
    }

    fn key_of(m: &NavManeuver) -> String {
        format!(
            "{}|{}|{}|{:?}|{:?}|{}",
            m.kind, m.dir, m.geom, m.exit, m.exit_angle, m.road
        )
    }

    fn note_maneuver(&mut self, m: &NavManeuver, now_ms: u64) {
        let k = Self::key_of(m);
        if k != self.turn_key {
            if !self.turn_key.is_empty() && self.lanes_at + 200 <= now_ms {
                self.lanes = None;
            }
            self.turn_key = k;
            self.turn_initial_metres = m.metres.filter(|&d| d > 20.0);
            self.lanes_seen_for_turn = self.lanes.is_some();
            self.lanes_switched_to_minimap = false;
        } else if let Some(cur_m) = m.metres {
            if self.turn_initial_metres.map(|init| cur_m > init).unwrap_or(true) && cur_m > 20.0 {
                self.turn_initial_metres = Some(cur_m);
            }
        }
    }

    fn reset(&mut self, now_ms: u64, keep_bmw_dart: bool) {
        self.turn = None;
        self.events_ok_at = 0;
        if !keep_bmw_dart {
            self.dart = None;
            self.rendered_turn = None;
            self.next_int = None;
            self.traffic_alert = None;
            self.traffic_message_count = 0;
            self.route_traffic_delay_sec = 0;
            self.dest_dist_m = None;
            self.eta = None;
        }
        self.lanes = None;
        self.lane_promo_start_ms = None;
        self.turn_key.clear();
        self.turn_initial_metres = None;
        self.lanes_seen_for_turn = false;
        self.lanes_switched_to_minimap = false;
        self.lanes_minimap_since = 0;
        self.hud_rendered_minimap = false;
        self.hud_rendered_reason.clear();
        self.hud_rendered_cleared_at = None;
        self.guiding_step = None;
        self.guiding_step_minimap = false;
        self.guiding_step_cleared_at = None;
        self.nav_alerts.clear();
        self.flow_items.clear();
        self.unknown_events.clear();
        self.reset_at_ms = now_ms;
    }

    /// Feed `NavigationStatus.guidingState` or `NavigationStatus.nextDestinationInfo` (v9 HUD ETA).
    pub fn feed_navigation_status(&mut self, field: &str, v: &SomeipValue, now_ms: u64) {
        if field == "guidingState" {
            let active = v.enum_value() == Some(2)
                || v.enum_name()
                    .map(|s| s.eq_ignore_ascii_case("ACTIVE") || s.eq_ignore_ascii_case("GUIDING"))
                    .unwrap_or(false);
            self.nav_status_guiding = Some(active);
            if !active && !self.routing() {
                self.eta = None;
            }
            return;
        }
        if field == "nextDestinationInfo" {
            self.parse_destination_eta(v, now_ms);
        }
    }

    fn parse_destination_eta(&mut self, v: &SomeipValue, now_ms: u64) {
        let delay = decode_navi_delay_sec(v.field("delayTime"));
        if delay > 0 {
            self.route_traffic_delay_sec = delay;
        }
        let travel_sec = v
            .field("travelTime")
            .and_then(SomeipValue::as_u64)
            .filter(|&s| s > 0 && s <= 4 * 86_400)
            .map(|s| s as u32);

        let arrival_text = v
            .field("estimatedArrivalTime")
            .and_then(|eat| {
                // Support both NavigationStatusTypes.ClockDateTime ({hour, minute, secound})
                // and GuidingTypes.ArrivalTime ({time: {invalid, hour, minute, ...}}).
                let tm = eat.field("time").unwrap_or(eat);
                if tm.field("invalid").and_then(SomeipValue::as_bool) == Some(true) {
                    return None;
                }
                let h = tm.field("hour").and_then(SomeipValue::as_u64)?;
                let m = tm.field("minute").and_then(SomeipValue::as_u64)?;
                if h <= 23 && m <= 59 {
                    Some(format!("{h:02}:{m:02}"))
                } else {
                    None
                }
            })
            .unwrap_or_default();

        let (dist_str, unit_str, _, raw_m) = decode_formatted_distance(v);
        let dist_from_cur = v
            .field("distanceFromCurrentToFinalDestination")
            .and_then(SomeipValue::as_f64)
            .filter(|&d| d.is_finite() && (0.0..1e7).contains(&d))
            .map(|d| d as f32)
            .or(raw_m);
        if let Some(dm) = dist_from_cur {
            self.dest_dist_m = Some(dm);
            self.dest_dist_at = now_ms;
        }
        let remaining_dist_text = if !dist_str.is_empty() && !unit_str.is_empty() {
            format!("{dist_str} {unit_str}")
        } else {
            String::new()
        };

        if !arrival_text.is_empty() || !remaining_dist_text.is_empty() || travel_sec.is_some() {
            self.eta = Some(NavEta {
                arrival_text,
                remaining_dist_text,
                travel_time_sec: travel_sec,
            });
        }
    }

    pub fn feed_field(&mut self, src: &str, name: &str, v: &SomeipValue, now_ms: u64) {
        let was = self.routing();
        let was_sure = self.route_sure();
        let old_guide = self.guide_source();

        match (src, name) {
            ("guidance", "guidanceState") => {
                self.guidance_state = match v.enum_value() {
                    Some(2) => Some("ACTIVE".to_string()),
                    Some(1) => Some("CALCULATING_ROUTE".to_string()),
                    Some(0) => Some("INACTIVE".to_string()),
                    _ => v.enum_name().map(ToOwned::to_owned),
                };
            }
            ("guidance", "guidingProvider") => {
                self.provider = enum_from_list(PROVIDERS, Some(v));
            }
            (_, "projectedGuidanceActive") => {
                let act = v
                    .field("projectedGuidanceActive")
                    .unwrap_or(v)
                    .as_bool()
                    .unwrap_or(false);
                if src == "carplay" {
                    self.carplay_active = act;
                    if !act && self.provider.as_deref() == Some("CAR_PLAY") {
                        self.sure_seen = true;
                    }
                } else if src == "androidauto" {
                    self.aa_active = act;
                    if !act && self.provider.as_deref() == Some("ANDROID_AUTO") {
                        self.sure_seen = true;
                    }
                }
            }
            ("guidance", "conclusiveDart") => {
                self.dart = v.field("maneuver").and_then(decode_maneuver_event);
                self.dart_at = now_ms;
                if let Some(ref d) = self.dart {
                    let m = d.m.clone();
                    self.note_maneuver(&m, now_ms);
                }
            }
            (_, "currentLaneGuiding") => {
                let g = self.guide_source();
                if src == "phone" && g == "BMW" {
                    return;
                }
                if let Some((decoded, uid, dtd)) = decode_lanes(v) {
                    if let Some(ref prev) = self.lanes {
                        if !prev.next.is_empty() && decoded.next.is_empty() {
                            self.lane_promo_start_ms = Some(now_ms);
                        }
                    }
                    self.lanes = Some(decoded);
                    self.lanes_uid = uid;
                    self.lanes_dtd = dtd;
                    self.lanes_at = now_ms;
                    if !self.turn_key.is_empty() {
                        self.lanes_seen_for_turn = true;
                    }
                    self.lanes_switched_to_minimap = false;
                    self.lanes_minimap_since = 0;
                } else {
                    if self.lanes.is_some()
                        && self.lanes_seen_for_turn
                        && !self.turn_key.is_empty()
                        && g == "BMW"
                        && self.routing()
                    {
                        self.lanes_switched_to_minimap = true;
                        self.lanes_minimap_since = now_ms;
                    }
                    self.lanes = None;
                    self.lane_promo_start_ms = None;
                    self.lanes_at = now_ms;
                }
            }
            ("guidance", "nextIntersection") => {
                let (dist, unit, uk, metres) = v
                    .field("distance")
                    .map(|d| {
                        let mut wrap = BTreeMap::new();
                        wrap.insert("formattedDistance".to_string(), d.clone());
                        decode_formatted_distance(&SomeipValue::Struct(wrap))
                    })
                    .unwrap_or_default();
                let (road, exit_badge, shields) = v
                    .field("intersection")
                    .map(|d| {
                        let mut wrap = BTreeMap::new();
                        wrap.insert("description".to_string(), d.clone());
                        decode_description(&SomeipValue::Struct(wrap), false)
                    })
                    .unwrap_or_default();
                if !dist.is_empty() || !road.is_empty() {
                    self.next_int = Some(InternalManeuver {
                        m: NavManeuver {
                            kind: "turn".to_string(),
                            dir: "STRAIGHT_ON".to_string(),
                            dist,
                            unit,
                            metres,
                            uk,
                            road,
                            exit_badge,
                            shields,
                            ..NavManeuver::default()
                        },
                        passive: false,
                        dtd: None,
                        guiding_step: None,
                        uid: None,
                    });
                    self.next_int_at = now_ms;
                }
            }
            ("guidance", "currentTrafficSituation") => {
                let is_proj = matches!(self.guide_source(), "CAR_PLAY" | "ANDROID_AUTO");
                let n_msg = v
                    .field("numberOfTrafficMessages")
                    .and_then(SomeipValue::as_u64)
                    .unwrap_or(0) as u32;
                self.traffic_message_count = if is_proj { 0 } else { n_msg };
                if !is_proj && n_msg > 0 {
                    if let Some(te) = v.field("trafficEvent") {
                        let wrapped = SomeipValue::Union {
                            tag: 9,
                            member: Some("trafficEvent".to_string()),
                            value: Box::new(te.clone()),
                        };
                        self.traffic_alert =
                            decode_guidance_alert_event(&wrapped, "guidance_traffic");
                        self.traffic_alert_at = now_ms;
                    }
                } else {
                    self.traffic_alert = None;
                }
            }
            ("guidance", "nextDestinationInfo") => {
                self.parse_destination_eta(v, now_ms);
            }
            _ => {}
        }

        if self.route_sure() {
            self.sure_seen = true;
        }
        let is = self.routing();
        if is && !was {
            self.route_active_since = now_ms;
        }
        let keep_bmw = is
            && self.guide_source() == "BMW"
            && self.guidance_state.as_deref() == Some("ACTIVE");
        if (was && !is) || (was_sure && !self.route_sure()) || self.guide_source() != old_guide {
            self.reset(now_ms, keep_bmw);
        }
    }

    pub fn has_view_state(&self, view_id: &str) -> bool {
        self.view_states.contains_key(view_id)
    }

    pub fn feed_rendered_config(&mut self, view_id: &str, reply: &SomeipValue) -> bool {
        let vc = reply.field("viewConfig").unwrap_or(reply);
        let mut tgt = enum_from_list(DISPLAY_TYPES, vc.field("targetUI"));
        if tgt.is_none() || tgt.as_deref() == Some("NONE") {
            if let Some(opts) = vc.field("options").and_then(SomeipValue::as_array) {
                for opt in opts {
                    if let Some(ids) = opt
                        .field("sceneConfig")
                        .and_then(|s| s.field("possibleSceneIds"))
                        .and_then(SomeipValue::as_array)
                    {
                        for id in ids {
                            if let Some(n) = id.as_u64() {
                                if (0x0100_0200..=0x0100_02FF).contains(&n) {
                                    tgt = Some("HUD".to_string());
                                    break;
                                }
                                if (0x0100_0300..=0x0100_03FF).contains(&n) {
                                    tgt = Some("IC".to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(t) = tgt.filter(|s| s != "NONE") {
            let is_hud = t == "HUD";
            self.view_targets.insert(view_id.to_string(), t);
            self.recompute_rendered_hud();
            return is_hud;
        }
        self.is_hud_view(view_id, None)
    }

    /// One-time initial seed from `getViewContent`: never overwrites an existing live
    /// `viewContentChanged` state with `NONE` / scene 0 (on G30 ID7 `getViewContent` can
    /// return `NONE` while live `HIGH_GUIDING` is active).
    pub fn feed_rendered_content_seed(
        &mut self,
        view_id: &str,
        raw: &SomeipValue,
        now_ms: u64,
    ) {
        if self.view_states.contains_key(view_id) {
            let vc = raw.field("viewContent").unwrap_or(raw);
            let scene_id = vc
                .field("ramsesSceneId")
                .and_then(SomeipValue::as_u64)
                .unwrap_or(0);
            let ct = enum_from_list(
                RENDERED_CONTENT_TYPES,
                vc.field("type")
                    .and_then(|t| t.field("contentType"))
                    .or_else(|| vc.field("contentType")),
            )
            .unwrap_or_else(|| "NONE".to_string());
            if ct == "NONE" && scene_id == 0 {
                return;
            }
        }
        self.feed_rendered_content(view_id, raw, now_ms);
    }

    pub fn feed_rendered_content(&mut self, view_id: &str, raw: &SomeipValue, now_ms: u64) {
        let vc = raw.field("viewContent").unwrap_or(raw);
        let scene_id = vc
            .field("ramsesSceneId")
            .and_then(SomeipValue::as_u64)
            .unwrap_or(0) as u32;
        let ct = enum_from_list(
            RENDERED_CONTENT_TYPES,
            vc.field("type")
                .and_then(|t| t.field("contentType"))
                .or_else(|| vc.field("contentType")),
        )
        .unwrap_or_else(|| "NONE".to_string());
        let is_map = matches!(
            ct.as_str(),
            "HIGH_GUIDING" | "JUNCTION_VIEW" | "CITY_HIGHWAY_MAP" | "TUNNEL"
        ) || (ct != "NONE" && matches!(scene_id, 0x0100_0200 | 0x0100_0201));
        let is_notify = ct != "NONE" && !is_map;
        let assoc_turn = vc.field("associatedEvent").and_then(decode_maneuver_event);
        let assoc_alert = vc
            .field("associatedEvent")
            .and_then(|e| decode_guidance_alert_event(e, "rendered_notify"))
            .map(|(_, a)| a);

        let was_map = self.hud_rendered_minimap;
        let prev_reason = self.hud_rendered_reason.clone();
        self.rc_event_count += 1;
        let st = RenderedViewState {
            content_type: ct.clone(),
            scene_id,
            is_map,
            is_notify,
            assoc_alert,
        };
        let is_hud = self.is_hud_view(view_id, Some(&st));
        self.view_states.insert(view_id.to_string(), st);
        if is_hud {
            if let Some(at) = assoc_turn {
                let m = at.m.clone();
                self.rendered_turn = Some(at);
                self.rendered_turn_at = now_ms;
                self.note_maneuver(&m, now_ms);
            } else if ct == "NONE" {
                self.rendered_turn = None;
            }
        }
        self.recompute_rendered_hud();
        if self.hud_rendered_minimap {
            self.hud_rendered_cleared_at = None;
            self.hud_rendered_last_reason = self.hud_rendered_reason.clone();
        } else if was_map {
            self.hud_rendered_cleared_at = Some(now_ms);
            self.hud_rendered_last_reason = if prev_reason.is_empty() {
                "bmw_minimap".to_string()
            } else {
                prev_reason
            };
        }
    }

    fn is_hud_view(&self, view_id: &str, st: Option<&RenderedViewState>) -> bool {
        if let Some(tgt) = self.view_targets.get(view_id) {
            return tgt == "HUD";
        }
        if let Some(s) = st {
            if (0x0100_0200..=0x0100_02FF).contains(&s.scene_id) {
                return true;
            }
            if (0x0100_0300..=0x0100_03FF).contains(&s.scene_id) {
                return false;
            }
        }
        let low = view_id.to_ascii_lowercase();
        if low.contains("cid") || low.contains("kombi") || low.contains("cluster") {
            return false;
        }
        low.contains("hud")
    }

    fn recompute_rendered_hud(&mut self) {
        let mut seen = self.view_targets.values().any(|t| t == "HUD");
        let mut map_on = false;
        let mut reason = String::new();
        let mut notify = None;
        for (vid, st) in &self.view_states {
            if !self.is_hud_view(vid, Some(st)) {
                continue;
            }
            seen = true;
            if st.is_map {
                map_on = true;
                reason = format!("bmw_{}", st.content_type.to_ascii_lowercase());
            } else if st.is_notify {
                notify = Some((st.content_type.clone(), st.assoc_alert.clone()));
            }
        }
        self.hud_view_seen = seen;
        self.hud_rendered_minimap = map_on;
        self.hud_rendered_reason = reason;
        self.hud_rendered_notify = notify;
    }

    /// Feed a `GuidanceEventList.queryContent` reply.
    pub fn feed_events_reply(&mut self, reply: &SomeipValue, now_ms: u64, asked_at: u64) -> bool {
        if asked_at > 0 && asked_at < self.reset_at_ms {
            return false;
        }
        if let Some(err) = reply.field("GuidanceEventListError") {
            if err.enum_value().unwrap_or(0) != 0 && err.enum_name() != Some("NO_ERROR") {
                self.last_err = err
                    .enum_name()
                    .map(ToOwned::to_owned)
                    .or_else(|| err.enum_value().map(|n| n.to_string()));
                return false;
            }
        }
        let Some(evs) = reply
            .field("viewContent")
            .and_then(SomeipValue::as_array)
            .and_then(|a| a.first())
            .and_then(|v| v.field("eventsInView"))
            .and_then(SomeipValue::as_array)
        else {
            self.last_err = Some("no view".to_string());
            return false;
        };

        self.last_err = None;
        self.events_ok_at = now_ms;

        let mut maneuvers: Vec<InternalManeuver> = Vec::new();
        let mut alerts: Vec<(i32, HudHazardAlert)> = Vec::new();
        let mut flows: Vec<(String, Option<f32>, f32)> = Vec::new();
        let mut unknowns: Vec<(String, bool)> = Vec::new();

        for item in evs {
            let body = item.field("maneuver").unwrap_or(item);
            let Some((kind, inner)) = body.union_member() else {
                continue;
            };
            if kind == "trafficFlowItem" {
                if let Some(tok) = normalize_flow_token(inner.field("flowStatus")) {
                    let dtd = inner
                        .field("distanceToDestination")
                        .and_then(SomeipValue::as_f64)
                        .map(|x| x as f32);
                    let len = inner
                        .field("length")
                        .and_then(SomeipValue::as_f64)
                        .filter(|&l| l > 0.0)
                        .unwrap_or(0.0) as f32;
                    flows.push((tok.to_string(), dtd, len));
                }
                continue;
            }
            if let Some(a) = decode_guidance_alert_event(body, "guidance_event_list") {
                alerts.push(a);
                continue;
            }
            if let Some(m) = decode_maneuver_event(body) {
                maneuvers.push(m);
                continue;
            }
            let known_skip = matches!(
                kind,
                "laneGuiding"
                    | "pointOfInterest"
                    | "tunnel"
                    | "placeholderElement"
                    | "routeSegmentItem"
                    | "tollgate"
                    | "border"
                    | "speedLimitAssist"
                    | "speedCamera"
                    | "speedSectionCamera"
                    | "dangerousCurve"
                    | "schoolZone"
                    | "trafficEvent"
            );
            if !known_skip {
                let (_, _, _, m_dist) = decode_formatted_distance(inner);
                unknowns.push((kind.to_string(), m_dist.map(|d| d <= 800.0).unwrap_or(true)));
            }
        }

        // Drop already-passed leading maneuvers (empty dist and rawDist <= 0)
        while maneuvers.len() >= 2
            && maneuvers[0].m.kind != "destination"
            && maneuvers[0].m.dist.is_empty()
            && maneuvers[0].m.metres.map(|d| d <= 0.0).unwrap_or(false)
        {
            maneuvers.remove(0);
        }
        // Promote real maneuver past passive straight-through within 300m
        if maneuvers.len() >= 2
            && maneuvers[0].passive
            && !maneuvers[1].passive
            && (maneuvers[1].m.metres.map(|d| d <= 300.0).unwrap_or(false)
                || maneuvers[1].m.kind == "destination")
        {
            maneuvers.remove(0);
        }

        if let Some(mut first) = maneuvers.first().cloned() {
            if let Some(second) = maneuvers.get(1) {
                let stale_uid = match (first.uid, second.uid) {
                    (Some(u0), Some(u1)) => u1 < u0,
                    _ => false,
                };
                if !stale_uid {
                    let gap = match (first.dtd, second.dtd) {
                        (Some(d0), Some(d1)) if d0 > d1 => Some(d0 - d1),
                        _ => match (first.m.metres, second.m.metres) {
                            (Some(m0), Some(m1)) if m1 >= m0 => Some(m1 - m0),
                            _ => None,
                        },
                    };
                    let allow_then = match gap {
                        Some(g) => g <= THEN_MAX_GAP_M,
                        None => second.m.dist.is_empty() && !is_straight_on(&first.m),
                    };
                    if allow_then && Self::key_of(&first.m) != Self::key_of(&second.m) {
                        first.m.then = Some(NavThenManeuver {
                            kind: second.m.kind.clone(),
                            dir: second.m.dir.clone(),
                            dist: second.m.dist.clone(),
                            unit: second.m.unit.clone(),
                            metres: gap.or(second.m.metres),
                        });
                    }
                }
            }
            let gs = first.guiding_step.clone();
            let high_gs = is_high_guiding_step(&first);
            self.note_maneuver(&first.m, now_ms);
            self.turn = Some(first);
            self.turn_at = now_ms;
            self.guiding_step = gs.clone();
            if high_gs {
                self.guiding_step_minimap = true;
                self.guiding_step_cleared_at = None;
                self.guiding_step_last_reason =
                    format!("bmw_{}", gs.unwrap_or_else(|| "gs31".into()).to_ascii_lowercase());
            } else if matches!(gs.as_deref(), Some("GS0" | "GS1" | "GS2")) {
                self.guiding_step_minimap = false;
                self.guiding_step_cleared_at = None;
                if !self.hud_rendered_minimap {
                    self.hud_rendered_cleared_at = None;
                }
            } else if self.guiding_step_minimap {
                self.guiding_step_minimap = false;
                self.guiding_step_cleared_at = Some(now_ms);
            }
        } else {
            self.turn = None;
            self.turn_at = now_ms;
            self.guiding_step = None;
            if self.guiding_step_minimap {
                self.guiding_step_minimap = false;
                self.guiding_step_cleared_at = Some(now_ms);
            }
        }

        self.nav_alerts = alerts;
        self.nav_alerts_at = now_ms;
        self.flow_items = flows;
        self.flow_items_at = now_ms;
        self.unknown_events = unknowns;
        self.unknown_events_at = now_ms;
        true
    }

    fn poll_status_files(&mut self, now_ms: u64, route_active: bool) {
        let cr_iv = if route_active
            || self.slot321_active
            || self.dcsm_minimap
            || now_ms < self.list_until
        {
            250
        } else {
            600
        };
        if self.last_status_poll == 0 || now_ms.saturating_sub(self.last_status_poll) >= cr_iv {
            self.last_status_poll = now_ms;
            if let Ok(txt) = fs::read_to_string(&self.cr_status_path) {
                let p = parse_hud_status_text(&txt);
                self.dcsm_minimap = p.mini_map_scene;
                self.slot321_active = p.slot321_active;
                self.slot321_content = p.slot321_content;
                if !p.list_slot.is_empty() {
                    self.list_slot = p.list_slot;
                    self.list_until = now_ms.saturating_add(600);
                }
                self.hud_slots = p.hud_slots;
            } else {
                self.dcsm_minimap = false;
                self.slot321_active = false;
                self.slot321_content.clear();
                self.list_slot.clear();
                self.hud_slots.clear();
            }
        }
        let waze_iv = if route_active { 500 } else { 2500 };
        if self.last_waze_poll == 0 || now_ms.saturating_sub(self.last_waze_poll) >= waze_iv {
            self.last_waze_poll = now_ms;
            self.woc_hud_showing = fs::read_to_string(&self.waze_status_path)
                .map(|t| parse_waze_hud_showing(&t))
                .unwrap_or(false);
        }
    }

    fn current_maneuver(&mut self, now_ms: u64) -> Option<NavManeuver> {
        let bmw_active = self.guidance_state.as_deref() == Some("ACTIVE");
        let events_fresh = self.events_ok_at > 0 && now_ms.saturating_sub(self.events_ok_at) <= STALE_MS;
        let pick = if self.turn.is_some() && now_ms.saturating_sub(self.turn_at) <= STALE_MS {
            self.turn.as_ref()
        } else if self.dart.is_some()
            && (!events_fresh || self.dart_at > self.events_ok_at)
            && (now_ms.saturating_sub(self.dart_at) <= STALE_MS || bmw_active)
        {
            self.dart.as_ref()
        } else if self.rendered_turn.is_some()
            && (!events_fresh || self.rendered_turn_at > self.events_ok_at)
            && (now_ms.saturating_sub(self.rendered_turn_at) <= STALE_MS || bmw_active)
        {
            self.rendered_turn.as_ref()
        } else if self.next_int.is_some()
            && bmw_active
            && now_ms.saturating_sub(self.next_int_at) <= 30_000
        {
            self.next_int.as_ref()
        } else {
            None
        }?;

        let mut m = pick.m.clone();
        if let Some(cur_m) = m.metres {
            let max_m = self.turn_initial_metres.unwrap_or(800.0).max(200.0);
            m.countdown_frac = Some((cur_m / max_m).clamp(0.0, 1.0));
        }
        Some(m)
    }

    pub fn snapshot(&mut self, now_ms: u64) -> (NavSnapshot, NavAlertBundle) {
        let route_active = self.routing() && !self.phones_mismatch();
        self.poll_status_files(now_ms, route_active);
        let maneuver = if route_active {
            self.current_maneuver(now_ms)
        } else {
            None
        };
        if maneuver.is_some() {
            self.last_valid_show_at = now_ms;
        }
        if self.lanes_switched_to_minimap
            && self.lanes_minimap_since > 0
            && now_ms.saturating_sub(self.lanes_minimap_since) > LANES_MINIMAP_MAX_MS
        {
            self.lanes_switched_to_minimap = false;
            self.lanes_minimap_since = 0;
        }

        let mut lanes_out = if route_active {
            self.lanes.clone()
        } else {
            None
        };
        let mut lane_animating = false;
        if let (Some(ref mut l), Some(start)) = (&mut lanes_out, self.lane_promo_start_ms) {
            let el = now_ms.saturating_sub(start);
            if el < LANE_PROMO_MS {
                l.anim = (el as f32) / (LANE_PROMO_MS as f32);
                lane_animating = true;
            } else {
                self.lane_promo_start_ms = None;
            }
        }
        let has_lanes = lanes_out
            .as_ref()
            .map(|l| !l.lanes.is_empty())
            .unwrap_or(false);
        let guide = if route_active {
            Some(self.guide_source().to_string())
        } else {
            None
        };

        let hold_rendered = self
            .hud_rendered_cleared_at
            .map(|c| now_ms.saturating_sub(c) < self.mini_map_exit_hold_ms)
            .unwrap_or(false);
        let gs_fresh = self.turn_at > 0 && now_ms.saturating_sub(self.turn_at) <= STALE_MS;
        let gs_active = guide.as_deref() == Some("BMW") && gs_fresh && self.guiding_step_minimap;
        let hold_gs = guide.as_deref() == Some("BMW")
            && !gs_active
            && self
                .guiding_step_cleared_at
                .map(|c| now_ms.saturating_sub(c) < self.mini_map_exit_hold_ms)
                .unwrap_or(false);

        let (mini_map_active, mini_map_reason) = if !self.woc_hud_showing && route_active {
            if self.hud_rendered_minimap || hold_rendered {
                let r = if self.hud_rendered_minimap {
                    self.hud_rendered_reason.clone()
                } else {
                    self.hud_rendered_last_reason.clone()
                };
                (true, Some(if r.is_empty() { "bmw_minimap".into() } else { r }))
            } else if gs_active || hold_gs {
                (
                    true,
                    Some(if self.guiding_step_last_reason.is_empty() {
                        "bmw_gs31".into()
                    } else {
                        self.guiding_step_last_reason.clone()
                    }),
                )
            } else if self.dcsm_minimap {
                (true, Some("dcsm_0x1000200".to_string()))
            } else if guide.as_deref() == Some("BMW")
                && !self.hud_view_seen
                && self.lanes_switched_to_minimap
            {
                (true, Some("lanes_to_minimap".to_string()))
            } else {
                (false, None)
            }
        } else {
            (false, None)
        };

        let no_turn_fallback = !self.woc_hud_showing
            && route_active
            && maneuver.is_none()
            && !mini_map_active
            && guide.as_deref() == Some("BMW")
            && self.route_active_since > 0
            && now_ms.saturating_sub(self.route_active_since.max(self.last_valid_show_at))
                >= NO_TURN_FALLBACK_MS;

        let summary = if self.woc_hud_showing {
            "Waze HUD map (overlaying metrics)".to_string()
        } else if route_active {
            let g = guide.as_deref().unwrap_or("BMW");
            let mut s = if let Some(ref m) = maneuver {
                format!("{g}: {} {} {}", m.kind, m.dir, m.dist)
                    .trim()
                    .to_string()
            } else {
                format!(
                    "{g}: route active ({})",
                    self.last_err.as_deref().unwrap_or("waiting for turn")
                )
            };
            if mini_map_active {
                s.push_str(&format!(
                    " -> MINI-MAP ({})",
                    mini_map_reason.as_deref().unwrap_or("minimap")
                ));
            } else if no_turn_fallback {
                s.push_str(" -> YIELD (bmw_nav_fallback)");
            }
            s
        } else {
            "No active route".to_string()
        };

        let mut fresh_alerts = if self.nav_alerts_at > 0
            && now_ms.saturating_sub(self.nav_alerts_at) <= STALE_MS
        {
            self.nav_alerts.clone()
        } else {
            Vec::new()
        };
        let is_proj = matches!(guide.as_deref(), Some("CAR_PLAY" | "ANDROID_AUTO"));
        if !is_proj {
            if let Some(ref ta) = self.traffic_alert {
                if now_ms.saturating_sub(self.traffic_alert_at) <= 15_000
                    || (route_active && now_ms.saturating_sub(self.traffic_alert_at) <= 300_000)
                {
                    fresh_alerts.push(ta.clone());
                }
            }
        }
        let fresh_flows = if self.flow_items_at > 0
            && now_ms.saturating_sub(self.flow_items_at) <= 15_000
        {
            self.flow_items.clone()
        } else {
            Vec::new()
        };
        let fresh_unknowns = if self.unknown_events_at > 0
            && now_ms.saturating_sub(self.unknown_events_at) <= STALE_MS
        {
            self.unknown_events.clone()
        } else {
            Vec::new()
        };

        let grc_diag = self
            .guiding_step
            .as_ref()
            .map(|gs| format!("ev={} GS={gs}", self.rc_event_count))
            .or_else(|| (self.rc_event_count > 0).then(|| format!("ev={}", self.rc_event_count)));

        let snap = NavSnapshot {
            route_active,
            has_lanes,
            woc_hud_showing: self.woc_hud_showing,
            mini_map_active,
            mini_map_reason,
            no_turn_fallback,
            guide,
            maneuver,
            lanes: lanes_out,
            eta: if route_active { self.eta.clone() } else { None },
            summary: Some(summary),
            grc_diag,
            hud_slots: (!self.hud_slots.is_empty()).then(|| self.hud_slots.clone()),
            lane_animating,
        };

        let bundle = NavAlertBundle {
            route_active,
            hud_slots: self.hud_slots.clone(),
            slot321_active: self.slot321_active,
            slot321_content: self.slot321_content.clone(),
            hud_list_slot: if now_ms < self.list_until {
                self.list_slot.clone()
            } else {
                String::new()
            },
            rendered_notify_active: self.hud_rendered_notify.is_some(),
            rendered_notify_type: self
                .hud_rendered_notify
                .as_ref()
                .map(|(t, _)| t.clone())
                .unwrap_or_default(),
            rendered_notify_alert: self
                .hud_rendered_notify
                .as_ref()
                .and_then(|(_, a)| a.clone()),
            nav_alerts: fresh_alerts,
            flow_items: fresh_flows,
            traffic_message_count: if is_proj { 0 } else { self.traffic_message_count },
            route_traffic_delay_sec: if is_proj { 0 } else { self.route_traffic_delay_sec },
            unknown_events: fresh_unknowns,
        };

        (snap, bundle)
    }
}
