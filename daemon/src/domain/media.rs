//! Live head-unit media metadata, playback position, album art bytes (FNV-1a hashed, multi-chunk
//! reassembly + COVER_FILE + tuner logos), dynamic `MediaPlayer` routing, and left-stalk BC
//! button page cycling (`de.bmw.body.Light` + `KombiIF.statusKombiSelection`).
//!
//! 1:1 port of `apps/cluster_metrics/media_tracker.js`.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;

use crate::someip::codec::SomeipValue;
use crate::types::MediaSnapshot;

pub const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;
const COVER_CACHE_MAX: usize = 3;

pub fn fnv1a_hex(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "empty".to_string();
    }
    let mut h: u32 = 2_166_136_261;
    for &b in bytes {
        h ^= u32::from(b);
        h = h.wrapping_mul(16_777_619);
    }
    format!("b:{}:{h:x}", bytes.len())
}

fn is_renderable_media_cp(cp: u32) -> bool {
    (0x20..=0x7E).contains(&cp)
        || (0x00A1..=0x024F).contains(&cp)
        || (0x0370..=0x04FF).contains(&cp)
        || matches!(cp, 0x2014 | 0x2022 | 0x2026)
        || (0x1100..=0x11FF).contains(&cp)
        || (0x3000..=0x30FF).contains(&cp)
        || (0x3130..=0x318F).contains(&cp)
        || (0x31F0..=0x31FF).contains(&cp)
        || (0x3400..=0x4DBF).contains(&cp)
        || (0x4E00..=0x9FFF).contains(&cp)
        || (0xF900..=0xFAFF).contains(&cp)
        || (0xFF00..=0xFFEF).contains(&cp)
        || (0xAC00..=0xD7AF).contains(&cp)
}

pub fn clean_media_text(raw: &str, max_len: usize) -> String {
    let mut mapped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let cp = ch as u32;
        if cp <= 0x1F || cp == 0x7F {
            mapped.push(' ');
            continue;
        }
        match ch {
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => mapped.push('\''),
            '\u{201C}' | '\u{201D}' | '\u{201E}' => mapped.push('"'),
            '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2212}' => mapped.push('-'),
            '\u{2026}' => mapped.push_str("..."),
            '\u{00A0}' | '\u{3000}' => mapped.push(' '),
            '\u{FF08}' => mapped.push('('),
            '\u{FF09}' => mapped.push(')'),
            '\u{FF01}' => mapped.push('!'),
            '\u{FF1F}' => mapped.push('?'),
            '\u{FF1A}' => mapped.push(':'),
            '\u{FF5E}' => mapped.push('~'),
            other => {
                if is_renderable_media_cp(other as u32) {
                    mapped.push(other);
                }
            }
        }
    }
    let collapsed: String = mapped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        let had_text = raw.chars().any(|c| !c.is_control() && !c.is_whitespace());
        return if had_text {
            "[Track]".to_string()
        } else {
            String::new()
        };
    }
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() > max_len && max_len > 3 {
        let prefix: String = chars[..max_len - 3].iter().collect();
        format!("{}...", prefix.trim_end())
    } else {
        collapsed
    }
}

pub fn friendly_source_label(inst_id: &str, display_text: &str, player_type: &str) -> String {
    let low = inst_id.to_ascii_lowercase();
    if low.contains("carplay") {
        return "CarPlay".to_string();
    }
    if low.contains("androidauto") {
        return "Android Auto".to_string();
    }
    if low.contains("bluetooth") || low.ends_with("bta") || low.ends_with("btb") || low.ends_with("bt")
    {
        return "Bluetooth".to_string();
    }
    if low.contains("usb") {
        return "USB".to_string();
    }
    if low.contains("musiccollection") {
        return "Music".to_string();
    }
    if low.contains("onlineentertainment") {
        return "Online".to_string();
    }
    if low.contains("opticaldrive") {
        return "Disc".to_string();
    }
    if player_type.starts_with("TUNER_SXM") {
        return "SiriusXM".to_string();
    }
    if player_type.starts_with("TUNER_FM") {
        return "FM Radio".to_string();
    }
    if player_type.starts_with("TUNER_AM") {
        return "AM Radio".to_string();
    }
    if player_type.starts_with("TUNER_") {
        return "Radio".to_string();
    }
    clean_media_text(display_text, 24)
}

#[derive(Debug, Clone)]
struct MenuIconInfo {
    label: &'static str,
    instances: &'static [&'static str],
    is_player: Option<bool>,
}

fn lookup_menu_icon(v: &SomeipValue) -> Option<MenuIconInfo> {
    let n = v.enum_value();
    let s = v
        .enum_name()
        .or_else(|| v.as_str())
        .map(|x| x.trim().to_ascii_uppercase())
        .unwrap_or_default();
    let key = match (n, s.as_str()) {
        (Some(3), _) | (_, "PRESETS") => ("Radio", &[][..], Some(false)),
        (Some(4), _) | (_, "SDARS") => ("SiriusXM", &[][..], Some(false)),
        (Some(5), _) | (_, "FM") => ("FM Radio", &[][..], Some(false)),
        (Some(6), _) | (_, "AM") => ("AM Radio", &[][..], Some(false)),
        (Some(7), _) | (_, "TRF") => ("Radio", &[][..], Some(false)),
        (Some(8), _) | (_, "RADIO") => ("Radio", &[][..], Some(false)),
        (Some(9), _) | (_, "TV") => ("TV", &[][..], Some(false)),
        (Some(10), _) | (_, "ONLINE_ENTERTAINMENT") => (
            "Online",
            &["OnlineEntertainmentComponent_1"][..],
            Some(true),
        ),
        (Some(11), _) | (_, "MUSIC_COLLECTION") => (
            "Music",
            &["MusicCollectionInstanceFront"][..],
            Some(true),
        ),
        (Some(12), _) | (_, "USB") => (
            "USB",
            &["ExternalDeviceUsbFrontA", "ExternalDeviceUsbFrontB"][..],
            Some(true),
        ),
        (Some(13), _) | (_, "SMARTPHONE") => (
            "Android Auto",
            &["AndroidAutoProjected"][..],
            Some(true),
        ),
        (Some(14), _) | (_, "BLUETOOTH") => (
            "Bluetooth",
            &["ExternalDeviceBtA", "ExternalDeviceBtB"][..],
            Some(true),
        ),
        (Some(15), _) | (_, "MIRACAST") => (
            "Miracast",
            &["MiracastA", "MiracastB"][..],
            Some(true),
        ),
        (Some(16), _) | (_, "CARPLAY") => ("CarPlay", &["CarPlayMedia"][..], Some(true)),
        (Some(17), _) | (_, "DISC") => ("Disc", &["OpticalDriveFront"][..], Some(true)),
        (Some(18), _) | (_, "HDMI_MHL") => ("HDMI", &["HDMI"][..], Some(true)),
        _ => return None,
    };
    Some(MenuIconInfo {
        label: key.0,
        instances: key.1,
        is_player: key.2,
    })
}

#[derive(Debug, Clone)]
struct HmiMeta {
    title: String,
    artist: String,
    album: String,
    explicit_title: bool,
    first_type: String,
    second_type: String,
    menu_entry_id: String,
    shape: String,
}

#[derive(Debug, Clone)]
struct HmiMainMeta {
    l1: String,
    l2: String,
    l3: String,
}

#[derive(Debug, Clone)]
struct MpMeta {
    title: String,
    artist: String,
    album: String,
    cover_file: String,
    explicit_title: bool,
}

#[derive(Debug, Clone)]
struct MediaSourceItem {
    source_id: String,
    instance_id: String,
    is_media_player: bool,
    label: String,
}

#[derive(Debug, Clone)]
struct MenuEntry {
    name: String,
    sid: String,
    info: Option<MenuIconInfo>,
}

#[derive(Debug, Clone)]
struct TrackTime {
    elapsed_sec: f64,
    total_sec: f64,
    at_ms: u64,
}

#[derive(Debug, Clone)]
struct ChunkState {
    id: String,
    total_size: usize,
    buf: Vec<u8>,
    written: usize,
    started_at: u64,
}

fn norm_id(v: Option<&SomeipValue>) -> String {
    let Some(val) = v else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    if let Some(n) = val.as_i64() {
        return n.to_string();
    }
    if let Some(n) = val.as_u64() {
        return n.to_string();
    }
    if let Some(m) = val.as_struct() {
        if let Some(inner) = m.get("value") {
            return norm_id(Some(inner));
        }
    }
    String::new()
}

fn extract_meta_string(v: &SomeipValue, depth: usize) -> String {
    if depth > 3 {
        return String::new();
    }
    if let Some(s) = v.as_str() {
        return s.replace('\0', "").trim().to_string();
    }
    if let Some((_, inner)) = v.union_member() {
        let s = extract_meta_string(inner, depth + 1);
        if !s.is_empty() {
            return s;
        }
    }
    if let Some(m) = v.as_struct() {
        if let Some(sv) = m.get("stringValue").and_then(SomeipValue::as_str) {
            return sv.replace('\0', "").trim().to_string();
        }
        for val in m.values() {
            let s = extract_meta_string(val, depth + 1);
            if !s.is_empty() {
                return s;
            }
        }
    }
    String::new()
}

fn parse_mp_metadata(v: &SomeipValue) -> Option<MpMeta> {
    let list = v
        .as_array()
        .or_else(|| v.field("metadata").and_then(SomeipValue::as_array));
    if let Some(items) = list {
        let mut map: HashMap<String, String> = HashMap::new();
        for e in items {
            let Some(k_val) = e.field("key") else {
                continue;
            };
            let key_name = match k_val.enum_value() {
                Some(3) => "TITLE".to_string(),
                Some(5) => "ARTIST".to_string(),
                Some(7) => "ALBUM".to_string(),
                Some(9) => "ALBUM_ARTIST".to_string(),
                Some(17) => "COVER_FILE".to_string(),
                Some(32) => "PERFORMER".to_string(),
                Some(40) => "EPISODE".to_string(),
                Some(47) => "SERIES".to_string(),
                _ => k_val
                    .enum_name()
                    .or_else(|| k_val.as_str())
                    .map(|s| s.to_ascii_uppercase())
                    .unwrap_or_default(),
            };
            let val_str = e
                .field("value")
                .map(|x| extract_meta_string(x, 0))
                .unwrap_or_default();
            if !key_name.is_empty() && !val_str.is_empty() {
                map.entry(key_name).or_insert(val_str);
            }
        }
        let title_raw = map
            .get("TITLE")
            .or_else(|| map.get("EPISODE"))
            .map(String::as_str)
            .unwrap_or("");
        let artist_raw = map
            .get("ARTIST")
            .or_else(|| map.get("SERIES"))
            .or_else(|| map.get("ALBUM_ARTIST"))
            .or_else(|| map.get("PERFORMER"))
            .map(String::as_str)
            .unwrap_or("");
        let album_raw = map.get("ALBUM").map(String::as_str).unwrap_or("");
        let cover_file = map
            .get("COVER_FILE")
            .map(|s| s.replace('\0', "").trim().to_string())
            .unwrap_or_default();
        let title = clean_media_text(title_raw, 160);
        let artist = clean_media_text(artist_raw, 80);
        let album = clean_media_text(album_raw, 80);
        if title.is_empty() && artist.is_empty() {
            return None;
        }
        let explicit_title = !title.is_empty();
        return Some(MpMeta {
            title: if explicit_title {
                title
            } else {
                artist.clone()
            },
            artist: if explicit_title { artist } else { album.clone() },
            album,
            cover_file,
            explicit_title,
        });
    }
    None
}

fn item_type_name(v: Option<&SomeipValue>) -> String {
    let Some(val) = v else {
        return String::new();
    };
    match val.enum_value() {
        Some(1) => "ARTIST".to_string(),
        Some(2) => "ALBUM".to_string(),
        Some(3) => "TITLE".to_string(),
        Some(0) => "UNDEFINED".to_string(),
        _ => val
            .enum_name()
            .or_else(|| val.as_str())
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_default(),
    }
}

fn parse_hmi_player_metadata(v: &SomeipValue) -> Option<HmiMeta> {
    let clean_raw = |f: &str| -> String {
        v.field(f)
            .and_then(SomeipValue::as_str)
            .map(|s| s.replace(['\0', '\r'], "").trim().to_string())
            .unwrap_or_default()
    };
    let l1 = clean_raw("firstLineText");
    let l2 = clean_raw("secondLineText");
    let l3_raw = v
        .field("threeRowText")
        .and_then(SomeipValue::as_str)
        .map(|s| s.replace('\0', "").trim().to_string())
        .unwrap_or_default();
    let t1 = item_type_name(v.field("firstLineType"));
    let t2 = item_type_name(v.field("secondLineType"));
    let is_three_row = v
        .field("uiType")
        .map(|u| u.enum_value() == Some(2) || u.enum_name() == Some("THREE_ROWS_TEXT"))
        .unwrap_or(false)
        || !l3_raw.is_empty();

    let l3_parts: Vec<String> = l3_raw
        .split('\n')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut l3_unique = Vec::new();
    for s in &l3_parts {
        if s != &l1 && s != &l2 && !l3_unique.contains(s) {
            l3_unique.push(s.clone());
        }
    }

    let (raw_title, explicit_title) = if t1 == "TITLE" && !l1.is_empty() {
        (l1.clone(), true)
    } else if t2 == "TITLE" && !l2.is_empty() {
        (l2.clone(), true)
    } else if let Some(first) = l3_unique.first() {
        (first.clone(), true)
    } else if is_three_row && !l3_parts.is_empty() {
        let last = l3_parts.last().cloned().unwrap_or_default();
        let ex = !last.is_empty();
        (last, ex)
    } else if t1 == "ALBUM" && !l2.is_empty() && t2 != "ALBUM" {
        (l2.clone(), false)
    } else if !l1.is_empty() {
        (l1.clone(), false)
    } else {
        (l2.clone(), false)
    };

    let raw_artist = if t1 == "ARTIST" && !l1.is_empty() && l1 != raw_title {
        l1.clone()
    } else if t2 == "ARTIST" && !l2.is_empty() && l2 != raw_title {
        l2.clone()
    } else if !l1.is_empty() && l1 != raw_title && t1 != "ALBUM" {
        l1.clone()
    } else if !l2.is_empty() && l2 != raw_title && t2 != "ALBUM" {
        l2.clone()
    } else if !l1.is_empty() && l1 != raw_title {
        l1.clone()
    } else if !l2.is_empty() && l2 != raw_title {
        l2.clone()
    } else {
        String::new()
    };

    let raw_album = if t1 == "ALBUM" && !l1.is_empty() {
        l1
    } else if t2 == "ALBUM" && !l2.is_empty() {
        l2
    } else {
        String::new()
    };

    let title = clean_media_text(&raw_title, 160);
    let artist = clean_media_text(&raw_artist, 80);
    let album = clean_media_text(&raw_album, 80);
    if title.is_empty() && artist.is_empty() {
        return None;
    }
    let menu_entry_id = norm_id(v.field("menuEntry"));
    let shape = format!(
        "{}/{}{}",
        if t1.is_empty() { "?" } else { &t1 },
        if t2.is_empty() { "?" } else { &t2 },
        if !l3_raw.is_empty() {
            format!("/3R({})", l3_parts.len())
        } else {
            String::new()
        }
    );
    Some(HmiMeta {
        title: if title.is_empty() {
            artist.clone()
        } else {
            title.clone()
        },
        artist: if title.is_empty() {
            album.clone()
        } else {
            artist
        },
        album,
        explicit_title,
        first_type: t1,
        second_type: t2,
        menu_entry_id,
        shape,
    })
}

fn parse_time_struct(v: &SomeipValue) -> Option<(f64, f64)> {
    if v.field("hasProgress").and_then(SomeipValue::as_bool) == Some(false) {
        return None;
    }
    let e = v.field("elapsed").and_then(SomeipValue::as_f64)?;
    let t = v.field("total").and_then(SomeipValue::as_f64)?;
    if !e.is_finite() || !t.is_finite() || t <= 0.0 || e < 0.0 {
        return None;
    }
    if t >= (0xFFFF_FFF0u32 as f64) || e >= (0xFFFF_FFF0u32 as f64) {
        return None;
    }
    let scale = if t > 21_600.0 || e > 21_600.0 {
        1000.0
    } else {
        1.0
    };
    let total_sec = t / scale;
    let elapsed_sec = e / scale;
    if total_sec <= 0.0 || total_sec > 6.0 * 3600.0 || elapsed_sec > total_sec + 2.0 {
        return None;
    }
    Some((elapsed_sec.clamp(0.0, total_sec), total_sec))
}

fn norm_cover_path(raw: &str) -> String {
    let trimmed = raw.replace('\0', "");
    let s = trimmed.trim();
    s.strip_prefix("file://")
        .or_else(|| s.strip_prefix("FILE://"))
        .unwrap_or(s)
        .to_string()
}

/// Complete domain tracker for Media playback metadata, cover artwork bytes, and BC clicks.
#[derive(Debug, Clone)]
pub struct MediaTracker {
    hmi_meta: Option<HmiMeta>,
    hmi_main_meta: Option<HmiMainMeta>,
    hmi_main_third: String,
    mp_meta: Option<MpMeta>,
    mp_playing: Option<bool>,
    mp_updated_at: u64,
    time: Option<TrackTime>,
    playing: bool,
    source: String,
    active_source_id: String,
    active_mp_instance: String,
    desired_mp_instance: Option<String>,
    source_list: Vec<MediaSourceItem>,
    source_confirmed: bool,
    menu_by_id: HashMap<String, MenuEntry>,
    active_menu_entry_id: String,
    track_key: String,
    track_since_ms: u64,

    // Cover artwork raw bytes (JPEG/PNG) keyed by FNV-1a byte hash
    cover_bytes: Option<Vec<u8>>,
    cover_hash: String,
    cover_rev: u64,
    cover_cache: VecDeque<(String, Vec<u8>)>,
    cover_bytes_at: u64,
    cover_source: String,
    cover_file_loaded: String,
    cover_file_hash: String,
    stale_file_hash: String,
    cover_track_key: String,
    cover_album: String,
    cover_diag: String,
    cover_file_diag: String,
    mp_cover_file: String,
    hmi_cover_total: u64,
    hmi_cover_non_empty: u64,
    chunk_state: Option<ChunkState>,
    tuner_station_name: String,

    // Left-stalk BC button & KombiIF selection state
    pub bc_step: i64,
    pub bc_clicks: u64,
    last_bc_at: u64,
    last_bc_source: String,
    kombi_sel_base: Option<String>,
    kombi_bc_base: Option<i64>,
    kombi_bc_seen: bool,
    stalk_seen: bool,
    stalk_bc_down: bool,
    stalk_down_at: u64,
    primary_stalk_at: u64,
    turn_signal_active: bool,
    pub raw_stalk: Option<i32>,
    pub raw_kombi_sel: Option<String>,
}

impl Default for MediaTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl MediaTracker {
    pub fn new() -> Self {
        Self {
            hmi_meta: None,
            hmi_main_meta: None,
            hmi_main_third: String::new(),
            mp_meta: None,
            mp_playing: None,
            mp_updated_at: 0,
            time: None,
            playing: true,
            source: String::new(),
            active_source_id: String::new(),
            active_mp_instance: "CarPlayMedia".to_string(),
            desired_mp_instance: Some("CarPlayMedia".to_string()),
            source_list: Vec::new(),
            source_confirmed: false,
            menu_by_id: HashMap::new(),
            active_menu_entry_id: String::new(),
            track_key: String::new(),
            track_since_ms: 0,
            cover_bytes: None,
            cover_hash: String::new(),
            cover_rev: 0,
            cover_cache: VecDeque::new(),
            cover_bytes_at: 0,
            cover_source: String::new(),
            cover_file_loaded: String::new(),
            cover_file_hash: String::new(),
            stale_file_hash: String::new(),
            cover_track_key: String::new(),
            cover_album: String::new(),
            cover_diag: "idle".to_string(),
            cover_file_diag: String::new(),
            mp_cover_file: String::new(),
            hmi_cover_total: 0,
            hmi_cover_non_empty: 0,
            chunk_state: None,
            tuner_station_name: String::new(),
            bc_step: 0,
            bc_clicks: 0,
            last_bc_at: 0,
            last_bc_source: String::new(),
            kombi_sel_base: None,
            kombi_bc_base: None,
            kombi_bc_seen: false,
            stalk_seen: false,
            stalk_bc_down: false,
            stalk_down_at: 0,
            primary_stalk_at: 0,
            turn_signal_active: false,
            raw_stalk: None,
            raw_kombi_sel: None,
        }
    }

    pub fn active_mp_instance(&self) -> &str {
        &self.active_mp_instance
    }

    pub fn desired_mp_instance(&self) -> Option<&str> {
        self.desired_mp_instance.as_deref()
    }

    pub fn cover_hash(&self) -> &str {
        &self.cover_hash
    }

    fn active_track_key(&self) -> String {
        if let Some(ref h) = self.hmi_meta {
            if !h.title.is_empty() {
                return format!("{}|{}", h.title, h.artist);
            }
        }
        if let Some(ref m) = self.mp_meta {
            if !m.title.is_empty() {
                return format!("{}|{}", m.title, m.artist);
            }
        }
        String::new()
    }

    fn active_album(&self) -> String {
        if let Some(ref m) = self.mp_meta {
            if !m.album.is_empty() {
                return m.album.trim().to_ascii_lowercase();
            }
        }
        if let Some(ref h) = self.hmi_meta {
            if !h.album.is_empty() {
                return h.album.trim().to_ascii_lowercase();
            }
        }
        String::new()
    }

    fn is_same_non_empty_album(&self) -> bool {
        let cur = self.active_album();
        !cur.is_empty() && !self.cover_album.is_empty() && cur == self.cover_album
    }

    fn clear_active_cover(&mut self, diag_tag: &str) {
        self.chunk_state = None;
        if self.cover_bytes.is_some() {
            self.cover_bytes = None;
            self.cover_rev += 1;
        }
        self.cover_hash.clear();
        self.cover_bytes_at = 0;
        self.cover_source.clear();
        self.cover_file_loaded.clear();
        self.cover_file_hash.clear();
        self.cover_track_key.clear();
        self.cover_album.clear();
        if !diag_tag.is_empty() {
            self.cover_diag = diag_tag.to_string();
        }
    }

    fn apply_cover_bytes(
        &mut self,
        source_tag: &str,
        bytes: &[u8],
        now_ms: u64,
        file_path: &str,
    ) -> bool {
        if bytes.len() < 16 || bytes.len() > MAX_COVER_BYTES {
            return false;
        }
        let key = fnv1a_hex(bytes);
        let kb = (bytes.len() / 1024).max(1);
        let track_now = self.active_track_key();
        let src = match source_tag {
            "file" => "file",
            "tuner" => "tuner",
            _ => "hmi",
        };
        let cached_hit = self.cover_cache.iter().any(|(k, _)| k == &key);
        if !cached_hit {
            if self.cover_cache.len() >= COVER_CACHE_MAX {
                self.cover_cache.pop_back();
            }
            self.cover_cache.push_front((key.clone(), bytes.to_vec()));
        }
        let changed = self.cover_hash != key || self.cover_bytes.is_none();
        self.cover_bytes = Some(bytes.to_vec());
        self.cover_hash = key.clone();
        if changed {
            self.cover_rev += 1;
        }
        self.cover_bytes_at = now_ms;
        self.cover_source = src.to_string();
        self.cover_file_loaded = if src == "file" {
            file_path.to_string()
        } else {
            String::new()
        };
        self.cover_file_hash = if src == "file" { key } else { String::new() };
        self.stale_file_hash.clear();
        self.cover_track_key = track_now;
        self.cover_album = self.active_album();
        self.cover_diag = format!(
            "{src}:{}({kb}KB)",
            if cached_hit { "cache" } else { "ok" }
        );
        true
    }

    fn load_cover_file(&mut self, file_path: &str, now_ms: u64) -> bool {
        let clean = norm_cover_path(file_path);
        if clean.is_empty() || clean.len() > 360 {
            return false;
        }
        self.mp_cover_file = clean.clone();
        let meta = match fs::metadata(Path::new(&clean)) {
            Ok(m) if m.is_file() && (16..=MAX_COVER_BYTES as u64).contains(&m.len()) => m,
            Ok(_) => {
                self.cover_file_diag = "file:invalidSize".to_string();
                return false;
            }
            Err(_) => {
                self.cover_file_diag = "file:missing".to_string();
                return false;
            }
        };
        let _ = meta;
        let Ok(bytes) = fs::read(&clean) else {
            self.cover_file_diag = "file:readErr".to_string();
            return false;
        };
        let next_hash = fnv1a_hex(&bytes);
        if !self.stale_file_hash.is_empty()
            && next_hash == self.stale_file_hash
            && !self.is_same_non_empty_album()
        {
            self.cover_file_diag = "file:stale".to_string();
            return false;
        }
        self.cover_file_diag = format!("file:read({}KB)", (bytes.len() / 1024).max(1));
        self.apply_cover_bytes("file", &bytes, now_ms, &clean)
    }

    fn mp_matches_hmi(mp: &MpMeta, hmi: &HmiMeta) -> bool {
        (!mp.title.is_empty() && (mp.title == hmi.title || mp.title == hmi.artist))
            || (!mp.artist.is_empty() && (mp.artist == hmi.title || mp.artist == hmi.artist))
            || (!mp.album.is_empty()
                && (mp.album == hmi.title || mp.album == hmi.artist || mp.album == hmi.album))
    }

    pub fn feed_media_sources(&mut self, v: &SomeipValue) {
        let Some(list) = v
            .as_array()
            .or_else(|| v.field("sources").and_then(SomeipValue::as_array))
        else {
            return;
        };
        let mut parsed = Vec::new();
        for raw in list {
            let sid = raw
                .field("sourceId")
                .and_then(SomeipValue::as_str)
                .map(|s| s.replace('\0', "").trim().to_string())
                .unwrap_or_default();
            if sid.is_empty() {
                continue;
            }
            let display_text = raw
                .field("displayText")
                .and_then(SomeipValue::as_str)
                .map(|s| s.replace('\0', "").trim().to_string())
                .unwrap_or_default();
            let instance_id = raw
                .field("instanceId")
                .and_then(SomeipValue::as_str)
                .map(|s| s.replace('\0', "").trim().to_string())
                .unwrap_or_default();
            let player_type = raw
                .field("playerType")
                .map(|p| match p.enum_value() {
                    Some(0) => "TUNER_AM".to_string(),
                    Some(1) => "TUNER_FM".to_string(),
                    Some(2) => "TUNER_PRESETS".to_string(),
                    Some(3) => "TUNER_TRF".to_string(),
                    Some(4) => "TUNER_RADIO".to_string(),
                    Some(5) => "TUNER_SXM".to_string(),
                    Some(6) => "TUNER_TV".to_string(),
                    Some(7) => "TUNER_TV_PRESETS".to_string(),
                    Some(8) => "MEDIA_PLAYER".to_string(),
                    Some(9) => "DYNAMIC_MEDIA_PLAYER".to_string(),
                    _ => p
                        .enum_name()
                        .or_else(|| p.as_str())
                        .map(|s| s.to_ascii_uppercase())
                        .unwrap_or_default(),
                })
                .unwrap_or_default();
            let is_media_player = player_type == "MEDIA_PLAYER"
                || player_type == "DYNAMIC_MEDIA_PLAYER"
                || (player_type.is_empty() && !instance_id.is_empty());
            let label = friendly_source_label(&instance_id, &display_text, &player_type);
            parsed.push(MediaSourceItem {
                source_id: sid,
                instance_id,
                is_media_player,
                label,
            });
        }
        self.source_list = parsed;
        self.sync_active_media_source();
    }

    pub fn feed_active_source_id(&mut self, v: &SomeipValue) {
        let sid = v
            .as_str()
            .or_else(|| v.field("activeSourceId").and_then(SomeipValue::as_str))
            .or_else(|| v.field("value").and_then(SomeipValue::as_str))
            .map(|s| s.replace('\0', "").trim().to_string())
            .unwrap_or_default();
        if sid.is_empty() {
            return;
        }
        let changed = !self.active_source_id.is_empty() && self.active_source_id != sid;
        self.active_source_id = sid;
        self.source_confirmed = true;
        if changed {
            self.mp_meta = None;
            self.mp_playing = None;
            self.playing = true;
            self.mp_cover_file.clear();
            self.cover_file_diag.clear();
            self.time = None;
            self.clear_active_cover("src:switch");
        }
        self.sync_active_media_source();
    }

    fn sync_active_media_source(&mut self) {
        if self.active_source_id.is_empty() || self.source_list.is_empty() {
            return;
        }
        let Some(item) = self
            .source_list
            .iter()
            .find(|s| s.source_id == self.active_source_id)
            .cloned()
        else {
            return;
        };
        if !item.label.is_empty() {
            self.source = item.label;
        }
        if item.is_media_player && !item.instance_id.is_empty() {
            self.active_mp_instance = item.instance_id.clone();
            self.desired_mp_instance = Some(item.instance_id);
            if self.cover_source == "tuner" {
                self.clear_active_cover("src:switch");
            }
        } else {
            self.active_mp_instance.clear();
            self.desired_mp_instance = None;
        }
    }

    pub fn feed_hmi_menu(&mut self, v: &SomeipValue) {
        if let Some(sink) = v.field("sink") {
            if matches!(sink.enum_value(), Some(1 | 2))
                || matches!(sink.enum_name(), Some("FOND_LEFT" | "FOND_RIGHT"))
            {
                return;
            }
        }
        if let Some(entries) = v.field("menuEntries").and_then(SomeipValue::as_array) {
            let mut map = HashMap::new();
            for it in entries {
                let id = norm_id(it.field("id"));
                if id.is_empty() {
                    continue;
                }
                let name = it
                    .field("name")
                    .and_then(SomeipValue::as_str)
                    .map(|s| s.replace('\0', "").trim().to_string())
                    .unwrap_or_default();
                let sid = it
                    .field("sid")
                    .and_then(SomeipValue::as_str)
                    .map(|s| s.replace('\0', "").trim().to_string())
                    .unwrap_or_default();
                let info = it.field("iconKind").and_then(lookup_menu_icon);
                map.insert(id, MenuEntry { name, sid, info });
            }
            self.menu_by_id = map;
        }
        let sel = norm_id(v.field("selectedEntryId"));
        if !sel.is_empty() {
            self.on_menu_entry_change(&sel);
        }
    }

    fn on_menu_entry_change(&mut self, entry_id: &str) {
        let changed = !self.active_menu_entry_id.is_empty() && self.active_menu_entry_id != entry_id;
        self.active_menu_entry_id = entry_id.to_string();
        if changed {
            self.mp_meta = None;
            self.mp_playing = None;
            self.playing = true;
            self.mp_cover_file.clear();
            self.cover_file_diag.clear();
            self.time = None;
            self.source_confirmed = false;
            if self.cover_source == "file" {
                self.clear_active_cover("src:switch");
            }
        }
        let Some(entry) = self.menu_by_id.get(entry_id).cloned() else {
            return;
        };
        if !entry.sid.is_empty() && self.source_list.iter().any(|s| s.source_id == entry.sid) {
            self.active_source_id = entry.sid;
            self.source_confirmed = true;
            self.sync_active_media_source();
            return;
        }
        if let Some(info) = entry.info {
            if !info.label.is_empty() {
                self.source = info.label.to_string();
            } else if !entry.name.is_empty() {
                self.source = clean_media_text(&entry.name, 24);
            }
            match info.is_player {
                Some(false) => {
                    self.active_mp_instance.clear();
                    self.desired_mp_instance = None;
                }
                Some(true) => {
                    if self.cover_source == "tuner" {
                        self.clear_active_cover("src:switch");
                    }
                    if let Some(&first_inst) = info.instances.first() {
                        self.active_mp_instance = first_inst.to_string();
                        self.desired_mp_instance = Some(first_inst.to_string());
                    }
                }
                None => {}
            }
        }
    }

    pub fn feed_hmi_main_menu_metadata(&mut self, v: &SomeipValue) {
        let get = |k: &str| -> String {
            v.field(k)
                .and_then(SomeipValue::as_str)
                .map(|s| clean_media_text(&s.replace('\0', ""), 160))
                .unwrap_or_default()
        };
        let l1 = get("firstLineText");
        let l2 = get("secondLineText");
        let l3 = get("thirdLineText");
        if l1.is_empty() && l2.is_empty() && l3.is_empty() {
            self.hmi_main_meta = None;
            self.hmi_main_third.clear();
        } else {
            if !l3.is_empty() && l3 != l1 && l3 != l2 {
                self.hmi_main_third = l3.clone();
            } else if l3.is_empty() {
                self.hmi_main_third.clear();
            }
            self.hmi_main_meta = Some(HmiMainMeta { l1, l2, l3 });
        }
    }

    pub fn feed_hmi_metadata(&mut self, v: &SomeipValue, now_ms: u64) {
        let Some(parsed) = parse_hmi_player_metadata(v) else {
            self.hmi_meta = None;
            return;
        };
        if !parsed.menu_entry_id.is_empty() && parsed.menu_entry_id != self.active_menu_entry_id {
            let id = parsed.menu_entry_id.clone();
            self.on_menu_entry_change(&id);
        }
        let prev_key = self
            .hmi_meta
            .as_ref()
            .map(|h| format!("{}|{}", h.title, h.artist))
            .unwrap_or_default();
        let next_key = format!("{}|{}", parsed.title, parsed.artist);
        self.hmi_meta = Some(parsed);
        if self.source.is_empty() {
            self.source = "HMI".to_string();
        }
        let recent_bytes =
            self.cover_bytes_at > 0 && now_ms.saturating_sub(self.cover_bytes_at) < 1800;
        if recent_bytes && self.cover_bytes.is_some() {
            self.cover_track_key = next_key.clone();
            self.cover_album = self.active_album();
        }
        if !prev_key.is_empty() && prev_key != next_key {
            self.time = None;
            self.track_since_ms = now_ms;
            if !recent_bytes && !self.is_same_non_empty_album() && self.cover_track_key != next_key {
                if !self.cover_file_hash.is_empty() {
                    self.stale_file_hash = self.cover_file_hash.clone();
                }
                self.clear_active_cover("track:changed");
            }
        } else if self.track_since_ms == 0 {
            self.track_since_ms = now_ms;
        }
    }

    pub fn feed_hmi_progress(&mut self, v: &SomeipValue, now_ms: u64) {
        match parse_time_struct(v) {
            Some((elapsed_sec, total_sec)) => {
                self.time = Some(TrackTime {
                    elapsed_sec,
                    total_sec,
                    at_ms: now_ms,
                });
            }
            None => {
                if v.field("hasProgress").and_then(SomeipValue::as_bool) == Some(false) {
                    self.time = None;
                }
            }
        }
    }

    pub fn feed_hmi_cover_art(&mut self, v: &SomeipValue, now_ms: u64, from_poll: bool) -> bool {
        if let Some(sink) = v.field("sink") {
            if matches!(sink.enum_value(), Some(1 | 2))
                || matches!(sink.enum_name(), Some("FOND_LEFT" | "FOND_RIGHT"))
            {
                return false;
            }
        }
        self.hmi_cover_total += 1;
        let chunk = v
            .field("coverArt")
            .and_then(SomeipValue::as_bytes)
            .unwrap_or(&[]);
        let cid = format!("{}:{}", norm_id(v.field("coverArtId")), norm_id(v.field("trackId")));
        let raw_total = v.field("totalSize").and_then(SomeipValue::as_u64).unwrap_or(0) as usize;
        let total_size = if raw_total > 0 {
            raw_total
        } else if chunk.len() >= 16 {
            chunk.len()
        } else {
            0
        };
        let offset = v.field("offset").and_then(SomeipValue::as_u64).unwrap_or(0) as usize;

        if chunk.is_empty() || total_size == 0 {
            if from_poll {
                if self.cover_bytes.is_none() {
                    self.cover_diag = "poll:empty".to_string();
                }
                return false;
            }
            if raw_total == 0 {
                let cur = self.active_track_key();
                let cover_for_cur =
                    cur.is_empty() || self.cover_track_key.is_empty() || self.cover_track_key == cur;
                if let Some(ref st) = self.chunk_state {
                    if st.written > 0 && now_ms.saturating_sub(st.started_at) < 4000 {
                        return false;
                    }
                }
                if cover_for_cur
                    && self.cover_source == "file"
                    && self.cover_bytes.is_some()
                    && !self.mp_cover_file.is_empty()
                    && self.cover_file_loaded == self.mp_cover_file
                {
                    return false;
                }
                if cover_for_cur
                    && self.cover_bytes.is_some()
                    && self.cover_bytes_at > 0
                    && now_ms.saturating_sub(self.cover_bytes_at) < 2500
                {
                    return false;
                }
                if !cover_for_cur && !self.cover_file_hash.is_empty() {
                    self.stale_file_hash = self.cover_file_hash.clone();
                }
                self.clear_active_cover("hmi:empty");
                if !self.mp_cover_file.is_empty() {
                    let fp = self.mp_cover_file.clone();
                    self.load_cover_file(&fp, now_ms);
                }
            }
            return false;
        }
        if total_size > MAX_COVER_BYTES {
            self.cover_diag = format!("hmi:tooBig({}KB)", total_size / 1024);
            return false;
        }
        self.hmi_cover_non_empty += 1;

        if offset == 0 && chunk.len() >= total_size {
            self.chunk_state = None;
            return self.apply_cover_bytes("hmi", &chunk[..total_size], now_ms, "");
        }

        let need_new = offset == 0
            || self
                .chunk_state
                .as_ref()
                .map(|s| s.id != cid || s.total_size != total_size)
                .unwrap_or(true);
        if need_new {
            self.chunk_state = Some(ChunkState {
                id: cid,
                total_size,
                buf: vec![0u8; total_size],
                written: 0,
                started_at: now_ms,
            });
        }
        let done_buf = if let Some(ref mut st) = self.chunk_state {
            if offset < st.total_size {
                let copy_len = chunk.len().min(st.total_size - offset);
                st.buf[offset..offset + copy_len].copy_from_slice(&chunk[..copy_len]);
                st.written = st.written.max(offset + copy_len);
                self.cover_diag = format!(
                    "hmi:chunk({}/{}KB)",
                    st.written / 1024,
                    st.total_size / 1024
                );
            }
            if st.written >= st.total_size {
                Some(std::mem::take(&mut st.buf))
            } else {
                None
            }
        } else {
            None
        };
        if let Some(full) = done_buf {
            self.chunk_state = None;
            return self.apply_cover_bytes("hmi", &full, now_ms, "");
        }
        false
    }

    pub fn feed_mp_metadata(&mut self, v: &SomeipValue, now_ms: u64, inst_name: &str) {
        let Some(parsed) = parse_mp_metadata(v) else {
            return;
        };
        let prev_track = self
            .mp_meta
            .as_ref()
            .map(|m| format!("{}|{}", m.title, m.artist))
            .unwrap_or_default();
        let next_track = format!("{}|{}", parsed.title, parsed.artist);
        let cover_file = parsed.cover_file.clone();
        self.mp_meta = Some(parsed);
        self.mp_updated_at = now_ms;
        let lbl = friendly_source_label(inst_name, "", "MEDIA_PLAYER");
        if !lbl.is_empty() {
            self.source = lbl;
        } else if self.source.is_empty() {
            self.source = "CarPlay".to_string();
        }
        let changed = !prev_track.is_empty() && prev_track != next_track;
        if changed {
            self.time = None;
            self.track_since_ms = now_ms;
        } else if self.track_since_ms == 0 {
            self.track_since_ms = now_ms;
        }
        if !cover_file.is_empty() {
            self.load_cover_file(&cover_file, now_ms);
        } else if changed && !self.is_same_non_empty_album() {
            self.mp_cover_file.clear();
            if self.cover_source == "file" {
                self.clear_active_cover("file:none");
            }
        }
    }

    pub fn feed_mp_time(&mut self, v: &SomeipValue, now_ms: u64) {
        if let Some((elapsed_sec, total_sec)) = parse_time_struct(v) {
            self.time = Some(TrackTime {
                elapsed_sec,
                total_sec,
                at_ms: now_ms,
            });
        }
    }

    pub fn feed_mp_state(&mut self, v: &SomeipValue, now_ms: u64, inst_name: &str) {
        if !inst_name.is_empty()
            && !self.active_mp_instance.is_empty()
            && inst_name != self.active_mp_instance
        {
            return;
        }
        let playing = match v.enum_value() {
            Some(1 | 4 | 5) => Some(true),
            Some(2 | 3) => Some(false),
            _ => v.enum_name().or_else(|| v.as_str()).and_then(|s| {
                let u = s.to_ascii_uppercase();
                if u.ends_with("PLAY") || u.contains("FAST_FORWARD") || u.contains("FAST_BACKWARD")
                {
                    Some(true)
                } else if u.contains("PAUSE") || u.contains("STOP") {
                    Some(false)
                } else {
                    None
                }
            }),
        };
        let Some(playing) = playing else {
            return;
        };
        if !playing {
            if let (Some(ref h), Some(ref m)) = (&self.hmi_meta, &self.mp_meta) {
                if !Self::mp_matches_hmi(m, h) {
                    return;
                }
            }
        }
        self.mp_playing = Some(playing);
        if playing != self.playing {
            if let Some((el, tot)) = self.compute_progress(now_ms) {
                self.time = Some(TrackTime {
                    elapsed_sec: el,
                    total_sec: tot,
                    at_ms: now_ms,
                });
            }
            self.playing = playing;
        }
    }

    pub fn feed_tuner_station(&mut self, v: &SomeipValue, band: &str, now_ms: u64) -> bool {
        let entry = v.field("stationListEntry").unwrap_or(v);
        let st_name = ["stationLongName", "stationShortName", "stationName", "name"]
            .iter()
            .find_map(|k| entry.field(k).and_then(SomeipValue::as_str))
            .map(|s| s.replace('\0', "").trim().to_string())
            .unwrap_or_default();
        if !st_name.is_empty() {
            self.tuner_station_name = st_name.clone();
        }
        let candidates = [
            entry.field("albumCoverPicture"),
            v.field("albumCoverPicture"),
            v.field("pictureSlideShow"),
            entry.field("pictureSlideShow"),
            entry.field("stationIconPicture"),
            v.field("stationIconPicture"),
            entry.field("stationLogo"),
            v.field("stationLogo"),
        ];
        let mut found_bytes: Option<Vec<u8>> = None;
        let mut found_uri = String::new();
        for cand in candidates.into_iter().flatten() {
            if let Some(b) = cand.as_bytes().filter(|b| b.len() >= 16) {
                found_bytes = Some(b.to_vec());
                break;
            }
            for k in ["data", "bytes", "image", "imageData", "picture", "coverArt"] {
                if let Some(b) = cand.field(k).and_then(SomeipValue::as_bytes).filter(|b| b.len() >= 16) {
                    found_bytes = Some(b.to_vec());
                    break;
                }
            }
            if found_bytes.is_some() {
                break;
            }
            for k in ["filePath", "uri", "path", "url"] {
                if let Some(u) = cand.field(k).and_then(SomeipValue::as_str) {
                    let s = u.trim();
                    if s.starts_with('/') || s.starts_with("file://") {
                        found_uri = s.to_string();
                        break;
                    }
                }
            }
            if !found_uri.is_empty() {
                break;
            }
        }
        let can_apply = self.mp_playing != Some(true)
            && (self.active_mp_instance.is_empty() || self.cover_bytes.is_none());
        if let Some(buf) = found_bytes {
            if can_apply {
                if self.source.is_empty() || self.source == "HMI" {
                    self.source = if band.eq_ignore_ascii_case("sxm") {
                        "SiriusXM"
                    } else {
                        "FM Radio"
                    }
                    .to_string();
                }
                return self.apply_cover_bytes("tuner", &buf, now_ms, "");
            }
            return true;
        }
        if !found_uri.is_empty() {
            if can_apply {
                return self.load_cover_file(&found_uri, now_ms);
            }
            return true;
        }
        false
    }

    pub fn trigger_bc_click(&mut self, reason: &str, now_ms: u64) -> bool {
        let min_gap = if !self.last_bc_source.is_empty() && self.last_bc_source != reason {
            650
        } else {
            160
        };
        if self.last_bc_at > 0 && now_ms.saturating_sub(self.last_bc_at) < min_gap {
            return false;
        }
        self.last_bc_at = now_ms;
        self.bc_clicks += 1;
        self.bc_step += 1;
        self.last_bc_source = reason.to_string();
        true
    }

    pub fn feed_kombi_selection(&mut self, v: &SomeipValue, now_ms: u64) -> bool {
        let c1 = v
            .field("statusActivationInstrumentPackContent")
            .and_then(SomeipValue::as_i64)
            .filter(|&n| n < 65535);
        let c2 = v
            .field("statusActivationInstrumentPackBC")
            .and_then(SomeipValue::as_i64)
            .filter(|&n| n < 2_147_483_647);
        if c1.is_none() && c2.is_none() {
            return false;
        }
        self.raw_kombi_sel = Some(format!(
            "{}:{}",
            c1.map(|x| x.to_string()).unwrap_or_else(|| "null".into()),
            c2.map(|x| x.to_string()).unwrap_or_else(|| "null".into()),
        ));
        if let Some(bc) = c2 {
            self.kombi_bc_seen = true;
            if let Some(prev) = self.kombi_bc_base {
                if bc != prev {
                    self.kombi_bc_base = Some(bc);
                    return self.trigger_bc_click("kombi_sel", now_ms);
                }
            } else {
                self.kombi_bc_base = Some(bc);
            }
            return false;
        }
        if self.kombi_bc_seen {
            return false;
        }
        let sig = c1.map(|x| x.to_string()).unwrap_or_default();
        if let Some(ref prev) = self.kombi_sel_base {
            if prev != &sig {
                self.kombi_sel_base = Some(sig);
                return self.trigger_bc_click("kombi_sel", now_ms);
            }
        } else {
            self.kombi_sel_base = Some(sig);
        }
        false
    }

    pub fn feed_turn_signal(&mut self, v: &SomeipValue) -> bool {
        let ctrl = v.field("controlIndicateDirection");
        let act = v.field("activeFunctionIndicateDirection");
        let mut active = ctrl
            .and_then(SomeipValue::enum_value)
            .map(|n| (1..=4).contains(&n))
            .unwrap_or(false);
        if !active {
            active = act
                .and_then(SomeipValue::enum_value)
                .map(|n| (7..=10).contains(&n))
                .unwrap_or(false);
        }
        self.turn_signal_active = active;
        active
    }

    /// Hardware-verified BMW ID7 stalk bitmask (`0x40` = BC button; short tap <= 1200ms).
    pub fn feed_stalk(&mut self, v: &SomeipValue, now_ms: u64, source_tag: &str) -> bool {
        let raw = v
            .field("operationColumnStalks")
            .unwrap_or(v)
            .as_i64()
            .filter(|&n| (0..255).contains(&n));
        let Some(raw) = raw else {
            return false;
        };
        if source_tag == "stalk" {
            self.primary_stalk_at = now_ms;
        } else if source_tag == "stalk_complete"
            && self.primary_stalk_at > 0
            && now_ms.saturating_sub(self.primary_stalk_at) < 10_000
        {
            return false;
        }
        self.raw_stalk = Some(raw as i32);
        let bc_pressed = (raw & 0x40) != 0;
        if !self.stalk_seen {
            self.stalk_seen = true;
            self.stalk_bc_down = bc_pressed;
            self.stalk_down_at = if bc_pressed { now_ms } else { 0 };
            return false;
        }
        if let Some(hba) = v
            .field("statusPushButtonMainBeamAssistant")
            .and_then(|x| x.enum_name().or_else(|| x.as_str()))
        {
            let up = hba.to_ascii_uppercase();
            if (up.contains("GEDRUECKT") || up.contains("PRESSED") || up.contains("ACTIVE"))
                && !(up.contains("KEINE") || up.contains("NOT") || up.contains("INACTIVE"))
            {
                self.stalk_bc_down = false;
                return false;
            }
        }
        if bc_pressed {
            if !self.stalk_bc_down {
                self.stalk_bc_down = true;
                self.stalk_down_at = now_ms;
            }
            return false;
        }
        if self.stalk_bc_down {
            let held = now_ms.saturating_sub(self.stalk_down_at);
            self.stalk_bc_down = false;
            if held <= 1200 {
                return self.trigger_bc_click("stalk_bc", now_ms);
            }
        }
        false
    }

    fn compute_progress(&self, now_ms: u64) -> Option<(f64, f64)> {
        let t = self.time.as_ref()?;
        if t.total_sec <= 0.0 {
            return None;
        }
        let add = if self.playing {
            now_ms.saturating_sub(t.at_ms) as f64 / 1000.0
        } else {
            0.0
        };
        let el = (t.elapsed_sec + add).clamp(0.0, t.total_sec);
        Some((el, t.total_sec))
    }

    pub fn snapshot(&mut self, now_ms: u64, is_demo: bool) -> MediaSnapshot {
        if is_demo {
            let total_sec = 208.0_f32;
            let elapsed_sec = ((now_ms as f64 / 1000.0) % f64::from(total_sec)) as f32;
            return MediaSnapshot {
                active: true,
                playing: true,
                source: "CarPlay".to_string(),
                title: "Midnight City".to_string(),
                artist: "M83".to_string(),
                album: "Hurry Up, We're Dreaming".to_string(),
                elapsed_sec: Some(elapsed_sec),
                remain_sec: Some(total_sec - elapsed_sec),
                total_sec: Some(total_sec),
                frac: Some(elapsed_sec / total_sec),
                track_since_ms: 0,
                bc_step: self.bc_step,
                bc_clicks: self.bc_clicks,
                last_bc_source: (!self.last_bc_source.is_empty())
                    .then(|| self.last_bc_source.clone()),
                raw_shape: Some("DEMO".to_string()),
                raw_stalk: self.raw_stalk,
                raw_kombi_sel: self.raw_kombi_sel.clone(),
                cover_rev: 1,
                cover_art_bytes: None,
                cover_diag: Some("demo".to_string()),
                cover_source: Some("demo".to_string()),
                hmi_cover_frames: Some("1/1".to_string()),
                active_mp_instance: Some("CarPlayMedia".to_string()),
            };
        }

        let h = self.hmi_meta.as_ref();
        let m = self.mp_meta.as_ref();
        let mp_matches_hmi = match (h, m) {
            (Some(hm), Some(mp)) => {
                Self::mp_matches_hmi(mp, hm)
                    || (self.source_confirmed
                        && !self.active_mp_instance.is_empty()
                        && (self.mp_playing != Some(false)
                            || now_ms.saturating_sub(self.mp_updated_at) < 10_000))
                    || (self.mp_playing == Some(true)
                        && now_ms.saturating_sub(self.mp_updated_at) < 30_000)
            }
            _ => false,
        };
        let hmi_album_as_title = match (h, m) {
            (Some(hm), Some(mp)) => {
                mp.explicit_title && !mp.album.is_empty() && hm.title == mp.album && mp.title != mp.album
            }
            _ => false,
        };
        let main_l3_album = match (&self.hmi_main_meta, h) {
            (Some(mm), Some(hm)) => {
                (!mm.l1.is_empty() && mm.l1 == hm.title)
                    || (!hm.album.is_empty() && self.hmi_main_third == hm.album)
            }
            _ => false,
        };
        let main_l1_fixes = match (&self.hmi_main_meta, h) {
            (Some(mm), Some(hm)) => {
                !mm.l1.is_empty()
                    && !hm.explicit_title
                    && mm.l1 != hm.title
                    && mm.l1 != hm.artist
                    && (hm.first_type == "ALBUM" || (!mm.l3.is_empty() && hm.title == mm.l3))
            }
            _ => false,
        };
        let promote_main_third = match h {
            Some(hm) => {
                !self.hmi_main_third.is_empty()
                    && !hm.explicit_title
                    && !main_l3_album
                    && !main_l1_fixes
                    && (hm.first_type == "ARTIST"
                        || hm.first_type == "ALBUM"
                        || hm.second_type == "ALBUM")
                    && hm.first_type != "TITLE"
                    && hm.second_type != "TITLE"
            }
            None => false,
        };

        let (title, artist) = if let Some(mp) = m.filter(|mp| {
            mp.explicit_title
                && (h.map(|hm| !hm.explicit_title || hmi_album_as_title).unwrap_or(true))
                && (h.is_none() || mp_matches_hmi)
        }) {
            let art = if !mp.artist.is_empty() {
                mp.artist.clone()
            } else {
                h.filter(|hm| hm.artist != mp.title)
                    .map(|hm| hm.artist.clone())
                    .unwrap_or_default()
            };
            (mp.title.clone(), art)
        } else if let Some(hm) = h.filter(|hm| hm.explicit_title) {
            let art = if !hm.artist.is_empty() {
                hm.artist.clone()
            } else if mp_matches_hmi {
                m.map(|mp| mp.artist.clone()).unwrap_or_default()
            } else {
                String::new()
            };
            (hm.title.clone(), art)
        } else if let Some(mp) = m.filter(|mp| !mp.title.is_empty() && (h.is_none() || mp_matches_hmi))
        {
            let art = if !mp.artist.is_empty() {
                mp.artist.clone()
            } else {
                h.map(|hm| hm.title.clone()).unwrap_or_default()
            };
            (mp.title.clone(), art)
        } else if main_l1_fixes {
            let mm = self.hmi_main_meta.as_ref().unwrap();
            let hm = h.unwrap();
            (
                mm.l1.clone(),
                if !hm.artist.is_empty() {
                    hm.artist.clone()
                } else {
                    mm.l2.clone()
                },
            )
        } else if promote_main_third {
            let hm = h.unwrap();
            let art = if hm.first_type == "ARTIST" {
                hm.title.clone()
            } else if !hm.artist.is_empty() {
                hm.artist.clone()
            } else {
                hm.title.clone()
            };
            (self.hmi_main_third.clone(), art)
        } else if let Some(hm) = h {
            (hm.title.clone(), hm.artist.clone())
        } else if let Some(mp) = m {
            (
                mp.title.clone(),
                if !mp.artist.is_empty() {
                    mp.artist.clone()
                } else {
                    mp.album.clone()
                },
            )
        } else {
            (String::new(), String::new())
        };

        let mut album = if let Some(mp) = m.filter(|mp| !mp.album.is_empty() && (h.is_none() || mp_matches_hmi))
        {
            mp.album.clone()
        } else if let Some(hm) = h.filter(|hm| !hm.album.is_empty()) {
            hm.album.clone()
        } else if let Some(ref mm) = self.hmi_main_meta {
            mm.l3.clone()
        } else {
            String::new()
        };
        if !album.is_empty()
            && (album.eq_ignore_ascii_case(&title) || album.eq_ignore_ascii_case(&artist))
        {
            album.clear();
        }

        let key = format!("{title}|{artist}");
        if !title.is_empty() && key != self.track_key {
            self.track_key = key;
            self.track_since_ms = now_ms;
        } else if title.is_empty() {
            self.track_key.clear();
        }

        let active = !title.is_empty();
        let prog = if active {
            self.compute_progress(now_ms)
        } else {
            None
        };
        let diag = if self.cover_file_diag.is_empty() {
            self.cover_diag.clone()
        } else {
            format!("{} | {}", self.cover_diag, self.cover_file_diag)
        };

        MediaSnapshot {
            active,
            playing: self.playing,
            source: if !self.source.is_empty() {
                self.source.clone()
            } else if m.is_some() {
                "CarPlay".to_string()
            } else {
                String::new()
            },
            title,
            artist,
            album,
            elapsed_sec: prog.map(|(e, _)| e as f32),
            remain_sec: prog.map(|(e, tot)| (tot - e).max(0.0) as f32),
            total_sec: prog.map(|(_, tot)| tot as f32),
            frac: prog.map(|(e, tot)| if tot > 0.0 { (e / tot).clamp(0.0, 1.0) as f32 } else { 0.0 }),
            track_since_ms: if self.track_since_ms > 0 {
                self.track_since_ms
            } else {
                now_ms
            },
            bc_step: self.bc_step,
            bc_clicks: self.bc_clicks,
            last_bc_source: (!self.last_bc_source.is_empty()).then(|| self.last_bc_source.clone()),
            raw_shape: Some(
                h.map(|x| x.shape.clone())
                    .or_else(|| m.map(|_| "CarPlayMeta".to_string()))
                    .unwrap_or_else(|| "--".to_string()),
            ),
            raw_stalk: self.raw_stalk,
            raw_kombi_sel: self.raw_kombi_sel.clone(),
            cover_rev: self.cover_rev,
            cover_art_bytes: if active {
                self.cover_bytes.clone()
            } else {
                None
            },
            cover_diag: Some(diag),
            cover_source: if active && self.cover_bytes.is_some() {
                Some(self.cover_source.clone())
            } else {
                None
            },
            hmi_cover_frames: Some(format!(
                "{}/{}",
                self.hmi_cover_non_empty, self.hmi_cover_total
            )),
            active_mp_instance: (!self.active_mp_instance.is_empty())
                .then(|| self.active_mp_instance.clone()),
        }
    }
}
