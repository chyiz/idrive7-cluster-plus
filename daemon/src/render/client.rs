//! Pure-Rust `/dev/shm/cluster-render/render.sock` client implementing `PROTOCOL.md` v1:
//! - Framing: `u32 LE length | u8 type ('J' = 0x4A, 'F' = 0x46, 'M' = 0x4D) | body`
//! - Full capability negotiation (`hello`: targets, `preload`, `text`, `curves`, `render_state`, ...)
//! - Multi-rect 2D dirty-rect `'F'` frame uploads
//! - `preload` scene retention across yields
//! - GPU `effect` shaders (`brake_rail`, `right_dots`), `asset`, `bind`, `uniform`, `animate`, `stop`
//! - GPU `font` & `text` layers (held until `hello` reports `text == 1`)
//! - Automatic exponential-backoff reconnect & full asset/font/layer/uniform/bind/anim/pixel replay

use std::collections::{BTreeMap, HashMap};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::render::canvas::DirtyRect;

pub const DEFAULT_SOCKET_PATH: &str = "/dev/shm/cluster-render/render.sock";
pub const PROTO_VERSION: u32 = 1;
pub const MSG_JSON: u8 = 0x4A; // 'J'
pub const MSG_FRAME: u8 = 0x46; // 'F'
pub const MSG_MESH: u8 = 0x4D; // 'M'
pub const MAX_WIRE_MESSAGE: usize = 5_529_664;
const BACKOFF_MS: &[u64] = &[250, 500, 1000, 2000];

#[derive(Debug, Clone, Default)]
pub struct ServiceCaps {
    pub backend: String,
    pub targets_raw: String,
    pub target_sizes: HashMap<String, (u32, u32)>,
    pub preload: bool,
    pub text: bool,
    pub curves: bool,
    pub render_state: bool,
    pub samplers: bool,
    pub repeat: bool,
    pub cutout: bool,
}

impl ServiceCaps {
    pub fn target_size(&self, name: &str) -> Option<(u32, u32)> {
        self.target_sizes.get(name).copied()
    }
}

#[derive(Debug, Clone, Default)]
pub struct BudgetInfo {
    pub cap_kb_per_s: u32,
    pub max_kb_per_s: u32,
    pub floor_kb_per_s: u32,
    pub reason: String,
}

#[derive(Debug, Clone, Default)]
pub struct ImageUploadStats {
    pub full_frames: u64,
    pub partial_frames: u64,
    pub bytes_sent: u64,
    pub max_packet: usize,
}

#[derive(Debug, Clone)]
pub enum RenderEvent {
    Ready(ServiceCaps),
    Disconnected,
    Layer {
        ref_id: u32,
        state: String,
        reason: String,
    },
    Target {
        target: String,
        state: String,
        holder: String,
        reason: String,
    },
    Budget(BudgetInfo),
    Quarantine(String),
    Refused {
        op: String,
        ref_id: u32,
        reason: String,
    },
    Status(String),
}

#[derive(Debug, Clone)]
pub struct ImageLayerOpts {
    pub target: String,
    pub klass: String,
    pub z: i32,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub iw: u32,
    pub ih: u32,
    pub visible: bool,
    pub contend: bool,
    pub preload: bool,
    pub yield_slot: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct AssetOpts {
    pub target: String,
    pub format: String, // "rgba8" | "r8"
    pub w: u32,
    pub h: u32,
    pub sampling: String, // "nearest" | "bilinear"
    pub wrap: String,     // "clamp" | "repeat"
    pub is_font_atlas: bool,
}

#[derive(Debug, Clone)]
pub struct EffectLayerOpts {
    pub target: String,
    pub klass: String,
    pub z: i32,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub visible: bool,
    pub contend: bool,
    pub preload: bool,
    pub fs: String,
    pub vs: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FontOpts {
    pub target: String,
    pub asset_ref: u32,
    pub line: u16,
    pub glyphs: String,
    pub kerning: Option<String>,
    pub sdf: u16,
}

#[derive(Debug, Clone)]
pub struct TextLayerOpts {
    pub target: String,
    pub klass: String,
    pub z: i32,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub visible: bool,
    pub contend: bool,
    pub preload: bool,
    pub font_ref: u32,
    pub max_glyphs: u16,
    pub text: String,
    pub align: String,
    pub spacing: f32,
    pub size: f32,
    pub color: [f32; 4],
}

#[derive(Debug, Clone, Default)]
pub struct LayerPatch {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub w: Option<u32>,
    pub h: Option<u32>,
    pub visible: Option<bool>,
    pub contend: Option<bool>,
    pub preload: Option<bool>,
    pub yield_slot: Option<bool>,
    pub opacity: Option<f32>,
}

#[derive(Debug, Clone)]
struct AnimationSpec {
    anim_id: u32,
    property: String,
    name: Option<String>,
    keys: String,
    loop_anim: bool,
    interp: String,
}

#[derive(Debug, Clone)]
enum StoredKind {
    Image(ImageLayerOpts),
    Asset(AssetOpts),
    Effect(EffectLayerOpts),
    Font(FontOpts),
    Text(TextLayerOpts),
}

#[derive(Debug, Clone)]
struct StoredItem {
    kind: StoredKind,
    bpp: usize,
    iw: u32,
    ih: u32,
    pixels: Vec<u8>,
    has_pixels: bool,
    uniforms: BTreeMap<String, Value>,
    binds: BTreeMap<String, u32>,
    anims: BTreeMap<u32, AnimationSpec>,
    next_anim_id: u32,
}

impl StoredItem {
    fn is_text_feature(&self) -> bool {
        match &self.kind {
            StoredKind::Font(_) | StoredKind::Text(_) => true,
            StoredKind::Asset(a) => a.is_font_atlas,
            _ => false,
        }
    }

    fn replay_pass(&self) -> u8 {
        match &self.kind {
            StoredKind::Asset(_) => 0,
            StoredKind::Font(_) => 1,
            StoredKind::Image(_) | StoredKind::Effect(_) | StoredKind::Text(_) => 2,
        }
    }
}

pub struct ClusterRenderClient {
    app: String,
    sock_path: PathBuf,
    stream: Option<UnixStream>,
    connected: bool,
    ready: bool,
    closed: bool,
    backoff_idx: usize,
    next_reconnect_ms: u64,
    next_ref: u32,
    frame_seq: u64,
    items: BTreeMap<u32, StoredItem>,
    inbuf: Vec<u8>,
    outbuf: Vec<u8>,
    pub caps: ServiceCaps,
    pub budget: BudgetInfo,
    pub quarantine: String,
    pub stats: ImageUploadStats,
    pub refused: Vec<String>,
    events: Vec<RenderEvent>,
}

impl ClusterRenderClient {
    pub fn new(app: impl Into<String>, sock_path: impl AsRef<Path>) -> Self {
        Self {
            app: app.into(),
            sock_path: sock_path.as_ref().to_path_buf(),
            stream: None,
            connected: false,
            ready: false,
            closed: true,
            backoff_idx: 0,
            next_reconnect_ms: 0,
            next_ref: 1,
            frame_seq: 1,
            items: BTreeMap::new(),
            inbuf: Vec::new(),
            outbuf: Vec::new(),
            caps: ServiceCaps::default(),
            budget: BudgetInfo::default(),
            quarantine: String::new(),
            stats: ImageUploadStats::default(),
            refused: Vec::new(),
            events: Vec::new(),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn is_ready(&self) -> bool {
        self.ready
    }

    pub fn connect(&mut self, now_ms: u64) -> bool {
        self.closed = false;
        self.try_open(now_ms)
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.stream = None;
        self.connected = false;
        self.ready = false;
        self.caps = ServiceCaps::default();
        self.inbuf.clear();
        self.outbuf.clear();
        self.quarantine.clear();
    }

    pub fn take_events(&mut self) -> Vec<RenderEvent> {
        std::mem::take(&mut self.events)
    }

    /// Drive non-blocking socket reconnect, outgoing flush, and incoming event parsing.
    pub fn poll(&mut self, now_ms: u64) {
        if self.closed {
            return;
        }
        if self.stream.is_none() {
            if now_ms >= self.next_reconnect_ms {
                let _ = self.try_open(now_ms);
            }
            return;
        }
        self.flush_out();
        self.read_in(now_ms);
        self.flush_out();
    }

    fn try_open(&mut self, now_ms: u64) -> bool {
        if self.closed || self.stream.is_some() {
            return self.connected;
        }
        match UnixStream::connect(&self.sock_path) {
            Ok(sock) => {
                let _ = sock.set_nonblocking(true);
                self.stream = Some(sock);
                self.connected = true;
                self.ready = false;
                self.caps = ServiceCaps::default();
                self.inbuf.clear();
                self.outbuf.clear();
                self.quarantine.clear();
                self.send_json(&json!({
                    "op": "hello",
                    "app": self.app,
                    "proto": PROTO_VERSION
                }));
                self.flush_out();
                true
            }
            Err(_) => {
                let delay = BACKOFF_MS[self.backoff_idx.min(BACKOFF_MS.len() - 1)];
                self.backoff_idx = (self.backoff_idx + 1).min(BACKOFF_MS.len() - 1);
                self.next_reconnect_ms = now_ms.saturating_add(delay);
                false
            }
        }
    }

    fn handle_disconnect(&mut self, now_ms: u64) {
        let was_ready = self.ready;
        self.stream = None;
        self.connected = false;
        self.ready = false;
        self.caps = ServiceCaps::default();
        self.inbuf.clear();
        self.outbuf.clear();
        self.quarantine.clear();
        self.budget = BudgetInfo::default();
        if was_ready {
            self.events.push(RenderEvent::Disconnected);
        }
        if !self.closed {
            let delay = BACKOFF_MS[self.backoff_idx.min(BACKOFF_MS.len() - 1)];
            self.backoff_idx = (self.backoff_idx + 1).min(BACKOFF_MS.len() - 1);
            self.next_reconnect_ms = now_ms.saturating_add(delay);
        }
    }

    fn read_in(&mut self, now_ms: u64) {
        let mut disconnected = false;
        if let Some(ref mut sock) = self.stream {
            let mut tmp = [0u8; 8192];
            loop {
                match sock.read(&mut tmp) {
                    Ok(0) => {
                        disconnected = true;
                        break;
                    }
                    Ok(n) => {
                        self.inbuf.extend_from_slice(&tmp[..n]);
                        if self.inbuf.len() > 2 * 1024 * 1024 {
                            disconnected = true;
                            break;
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => {
                        disconnected = true;
                        break;
                    }
                }
            }
        }
        if disconnected {
            self.handle_disconnect(now_ms);
            return;
        }
        self.drain_frames(now_ms);
    }

    fn drain_frames(&mut self, now_ms: u64) {
        let mut off = 0usize;
        let mut parsed = Vec::new();
        while self.inbuf.len() - off >= 5 {
            let len = u32::from_le_bytes([
                self.inbuf[off],
                self.inbuf[off + 1],
                self.inbuf[off + 2],
                self.inbuf[off + 3],
            ]) as usize;
            if !(1..=MAX_WIRE_MESSAGE).contains(&len) {
                self.handle_disconnect(now_ms);
                return;
            }
            if self.inbuf.len() - off < 4 + len {
                break;
            }
            let ty = self.inbuf[off + 4];
            let body = &self.inbuf[off + 5..off + 4 + len];
            off += 4 + len;
            if ty == MSG_JSON {
                if let Ok(val) = serde_json::from_slice::<Value>(body) {
                    parsed.push(val);
                }
            }
        }
        if off > 0 {
            self.inbuf.drain(..off);
        }
        for ev in parsed {
            self.handle_event(&ev);
        }
    }

    fn handle_event(&mut self, ev: &Value) {
        let Some(kind) = ev.get("ev").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "hello" => {
                let targets_raw = ev
                    .get("targets")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let target_sizes = parse_targets_str(&targets_raw);
                self.caps = ServiceCaps {
                    backend: ev
                        .get("backend")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    targets_raw,
                    target_sizes,
                    preload: ev.get("preload").and_then(Value::as_i64) == Some(1),
                    text: ev.get("text").and_then(Value::as_i64) == Some(1),
                    curves: ev.get("curves").and_then(Value::as_i64) == Some(1),
                    render_state: ev.get("render_state").and_then(Value::as_i64) == Some(1),
                    samplers: ev.get("samplers").and_then(Value::as_i64) == Some(1),
                    repeat: ev.get("repeat").and_then(Value::as_i64) == Some(1),
                    cutout: ev.get("cutout").and_then(Value::as_i64) == Some(1),
                };
                self.ready = true;
                self.backoff_idx = 0;
                self.replay_all();
                self.flush_out();
                self.events.push(RenderEvent::Ready(self.caps.clone()));
            }
            "layer" => {
                let ref_id = ev.get("ref").and_then(Value::as_u64).unwrap_or(0) as u32;
                let state = ev
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let reason = ev
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                self.events.push(RenderEvent::Layer {
                    ref_id,
                    state,
                    reason,
                });
            }
            "target" => {
                let target = ev
                    .get("target")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let state = ev
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let holder = ev
                    .get("holder")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let reason = ev
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                self.events.push(RenderEvent::Target {
                    target,
                    state,
                    holder,
                    reason,
                });
            }
            "budget" => {
                let info = BudgetInfo {
                    cap_kb_per_s: ev.get("cap_kb_per_s").and_then(Value::as_u64).unwrap_or(0) as u32,
                    max_kb_per_s: ev.get("max_kb_per_s").and_then(Value::as_u64).unwrap_or(0) as u32,
                    floor_kb_per_s: ev
                        .get("floor_kb_per_s")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                    reason: ev
                        .get("reason")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                };
                self.budget = info.clone();
                self.events.push(RenderEvent::Budget(info));
            }
            "quarantine" => {
                let reason = ev
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("quarantined")
                    .to_string();
                self.quarantine = reason.clone();
                self.events.push(RenderEvent::Quarantine(reason));
            }
            "error" => {
                let op = ev
                    .get("op")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ref_id = ev.get("ref").and_then(Value::as_u64).unwrap_or(0) as u32;
                let reason = ev
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let line = format!("{op} ref={ref_id}: {reason}");
                if self.refused.len() < 16 {
                    self.refused.push(line);
                }
                self.events.push(RenderEvent::Refused { op, ref_id, reason });
            }
            "status" => {
                let txt = ev
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                self.events.push(RenderEvent::Status(txt));
            }
            _ => {}
        }
    }

    fn item_held(&self, item: &StoredItem) -> bool {
        if !self.ready {
            return true;
        }
        item.is_text_feature() && !self.caps.text
    }

    fn replay_all(&mut self) {
        // Order after `hello` capabilities are negotiated:
        // 0) Assets (rgba8 & r8 font atlases if `caps.text`)
        // 1) Fonts (if `caps.text`)
        // 2) Layers (image, effect, and text if `caps.text`)
        // Followed by uniforms, binds, animations (with fresh `caps.curves`), and retained pixels.
        let mut msgs_json: Vec<Value> = Vec::new();
        let mut pixel_replays: Vec<(u32, Vec<u8>)> = Vec::new();

        for pass in 0u8..=2 {
            for (&ref_id, item) in &self.items {
                if self.item_held(item) || item.replay_pass() != pass {
                    continue;
                }
                msgs_json.push(build_create_msg(ref_id, item, self.caps.preload));
                if item.has_pixels && !item.pixels.is_empty() {
                    pixel_replays.push((ref_id, item.pixels.clone()));
                }
                for u in item.uniforms.values() {
                    msgs_json.push(u.clone());
                }
            }
        }
        for (&ref_id, item) in &self.items {
            if self.item_held(item) {
                continue;
            }
            for (sampler, &asset_ref) in &item.binds {
                msgs_json.push(json!({
                    "op": "bind",
                    "ref": ref_id,
                    "sampler": sampler,
                    "asset": asset_ref,
                }));
            }
            for anim in item.anims.values() {
                msgs_json.push(build_anim_msg(ref_id, anim, self.caps.curves));
            }
        }

        for m in msgs_json {
            self.send_json(&m);
        }
        for (ref_id, pix) in pixel_replays {
            self.frame_seq = self.frame_seq.wrapping_add(1);
            let pkt = encode_frame_message(ref_id, self.frame_seq, &[], &pix);
            self.enqueue_raw(&pkt);
        }
    }

    fn send_json(&mut self, obj: &Value) {
        if !self.connected || !self.quarantine.is_empty() {
            return;
        }
        if let Ok(body) = serde_json::to_vec(obj) {
            let pkt = encode_json_bytes(&body);
            self.enqueue_raw(&pkt);
        }
    }

    fn enqueue_raw(&mut self, pkt: &[u8]) {
        if !self.connected || !self.quarantine.is_empty() || pkt.len() > MAX_WIRE_MESSAGE + 4 {
            return;
        }
        self.outbuf.extend_from_slice(pkt);
        self.flush_out();
    }

    fn flush_out(&mut self) {
        if self.outbuf.is_empty() {
            return;
        }
        let mut written = 0usize;
        if let Some(ref mut sock) = self.stream {
            while written < self.outbuf.len() {
                match sock.write(&self.outbuf[written..]) {
                    Ok(0) => break,
                    Ok(n) => written += n,
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        }
        if written > 0 {
            self.outbuf.drain(..written);
        }
    }

    fn alloc_ref(&mut self) -> u32 {
        let r = self.next_ref;
        self.next_ref = self.next_ref.saturating_add(1);
        r
    }

    pub fn image(&mut self, opts: ImageLayerOpts) -> u32 {
        if opts.iw == 0 || opts.ih == 0 || opts.iw > 1920 || opts.ih > 720 {
            return 0;
        }
        let ref_id = self.alloc_ref();
        let bytes = (opts.iw as usize) * (opts.ih as usize) * 4;
        let item = StoredItem {
            iw: opts.iw,
            ih: opts.ih,
            bpp: 4,
            pixels: vec![0u8; bytes],
            has_pixels: false,
            kind: StoredKind::Image(opts),
            uniforms: BTreeMap::new(),
            binds: BTreeMap::new(),
            anims: BTreeMap::new(),
            next_anim_id: 1,
        };
        let held = self.item_held(&item);
        let msg = build_create_msg(ref_id, &item, self.caps.preload);
        self.items.insert(ref_id, item);
        if !held {
            self.send_json(&msg);
        }
        ref_id
    }

    pub fn asset(&mut self, opts: AssetOpts) -> u32 {
        if opts.w == 0 || opts.h == 0 || opts.w > 2048 || opts.h > 2048 {
            return 0;
        }
        let bpp = if opts.format == "r8" { 1 } else { 4 };
        let bytes = (opts.w as usize) * (opts.h as usize) * bpp;
        if bytes > 1920 * 720 * 4 {
            return 0;
        }
        let ref_id = self.alloc_ref();
        let item = StoredItem {
            iw: opts.w,
            ih: opts.h,
            bpp,
            pixels: vec![0u8; bytes],
            has_pixels: false,
            kind: StoredKind::Asset(opts),
            uniforms: BTreeMap::new(),
            binds: BTreeMap::new(),
            anims: BTreeMap::new(),
            next_anim_id: 1,
        };
        let held = self.item_held(&item);
        let msg = build_create_msg(ref_id, &item, self.caps.preload);
        self.items.insert(ref_id, item);
        if !held {
            self.send_json(&msg);
        }
        ref_id
    }

    pub fn effect(&mut self, opts: EffectLayerOpts) -> u32 {
        if opts.fs.len() > 65_536 {
            return 0;
        }
        let ref_id = self.alloc_ref();
        let item = StoredItem {
            iw: opts.w,
            ih: opts.h,
            bpp: 0,
            pixels: Vec::new(),
            has_pixels: false,
            kind: StoredKind::Effect(opts),
            uniforms: BTreeMap::new(),
            binds: BTreeMap::new(),
            anims: BTreeMap::new(),
            next_anim_id: 1,
        };
        let held = self.item_held(&item);
        let msg = build_create_msg(ref_id, &item, self.caps.preload);
        self.items.insert(ref_id, item);
        if !held {
            self.send_json(&msg);
        }
        ref_id
    }

    pub fn font(&mut self, opts: FontOpts) -> u32 {
        if opts.line == 0 || opts.glyphs.is_empty() {
            return 0;
        }
        let valid_asset = matches!(
            self.items.get(&opts.asset_ref).map(|i| &i.kind),
            Some(StoredKind::Asset(a)) if a.format == "r8"
        );
        if !valid_asset {
            return 0;
        }
        let ref_id = self.alloc_ref();
        let item = StoredItem {
            iw: 0,
            ih: 0,
            bpp: 0,
            pixels: Vec::new(),
            has_pixels: false,
            kind: StoredKind::Font(opts),
            uniforms: BTreeMap::new(),
            binds: BTreeMap::new(),
            anims: BTreeMap::new(),
            next_anim_id: 1,
        };
        let held = self.item_held(&item);
        let msg = build_create_msg(ref_id, &item, self.caps.preload);
        self.items.insert(ref_id, item);
        if !held {
            self.send_json(&msg);
        }
        ref_id
    }

    pub fn text_layer(&mut self, opts: TextLayerOpts) -> u32 {
        if opts.text.len() > 1024 || opts.max_glyphs == 0 || opts.max_glyphs > 256 {
            return 0;
        }
        let valid_font = matches!(
            self.items.get(&opts.font_ref).map(|i| &i.kind),
            Some(StoredKind::Font(_))
        );
        if !valid_font {
            return 0;
        }
        let ref_id = self.alloc_ref();
        let item = StoredItem {
            iw: opts.w,
            ih: opts.h,
            bpp: 0,
            pixels: Vec::new(),
            has_pixels: false,
            kind: StoredKind::Text(opts),
            uniforms: BTreeMap::new(),
            binds: BTreeMap::new(),
            anims: BTreeMap::new(),
            next_anim_id: 1,
        };
        let held = self.item_held(&item);
        let msg = build_create_msg(ref_id, &item, self.caps.preload);
        self.items.insert(ref_id, item);
        if !held {
            self.send_json(&msg);
        }
        ref_id
    }

    pub fn set_text(&mut self, ref_id: u32, text: &str) -> bool {
        if text.len() > 1024 {
            return false;
        }
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return false;
            };
            let StoredKind::Text(ref mut t) = item.kind else {
                return false;
            };
            if t.text == text {
                return true;
            }
            t.text = text.to_string();
            !self.ready || (item.is_text_feature() && !self.caps.text)
        };
        if !held {
            self.send_json(&json!({ "op": "text", "ref": ref_id, "text": text }));
        }
        true
    }

    pub fn set_layer(&mut self, ref_id: u32, patch: &LayerPatch) -> bool {
        let mut obj = Map::new();
        obj.insert("op".into(), json!("set"));
        obj.insert("ref".into(), json!(ref_id));
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return false;
            };
            let is_held = !self.ready || (item.is_text_feature() && !self.caps.text);
            match &mut item.kind {
                StoredKind::Image(o) => {
                    if let Some(x) = patch.x {
                        o.x = x;
                        obj.insert("x".into(), json!(x));
                    }
                    if let Some(y) = patch.y {
                        o.y = y;
                        obj.insert("y".into(), json!(y));
                    }
                    if let Some(w) = patch.w {
                        o.w = w;
                        obj.insert("w".into(), json!(w));
                    }
                    if let Some(h) = patch.h {
                        o.h = h;
                        obj.insert("h".into(), json!(h));
                    }
                    if let Some(v) = patch.visible {
                        o.visible = v;
                        obj.insert("visible".into(), json!(i32::from(v)));
                    }
                    if let Some(c) = patch.contend {
                        o.contend = c;
                        obj.insert("contend".into(), json!(i32::from(c)));
                    }
                    if let Some(p) = patch.preload {
                        o.preload = p;
                        if self.caps.preload {
                            obj.insert("preload".into(), json!(i32::from(p)));
                        }
                    }
                    if let Some(ys) = patch.yield_slot {
                        o.yield_slot = Some(ys);
                        obj.insert("yield".into(), json!(i32::from(ys)));
                    }
                    if let Some(op) = patch.opacity {
                        obj.insert("opacity".into(), json!(op));
                    }
                }
                StoredKind::Effect(o) => {
                    if let Some(x) = patch.x {
                        o.x = x;
                        obj.insert("x".into(), json!(x));
                    }
                    if let Some(y) = patch.y {
                        o.y = y;
                        obj.insert("y".into(), json!(y));
                    }
                    if let Some(v) = patch.visible {
                        o.visible = v;
                        obj.insert("visible".into(), json!(i32::from(v)));
                    }
                    if let Some(c) = patch.contend {
                        o.contend = c;
                        obj.insert("contend".into(), json!(i32::from(c)));
                    }
                    if let Some(p) = patch.preload {
                        o.preload = p;
                        if self.caps.preload {
                            obj.insert("preload".into(), json!(i32::from(p)));
                        }
                    }
                }
                StoredKind::Text(o) => {
                    if let Some(x) = patch.x {
                        o.x = x;
                        obj.insert("x".into(), json!(x));
                    }
                    if let Some(y) = patch.y {
                        o.y = y;
                        obj.insert("y".into(), json!(y));
                    }
                    if let Some(v) = patch.visible {
                        o.visible = v;
                        obj.insert("visible".into(), json!(i32::from(v)));
                    }
                    if let Some(c) = patch.contend {
                        o.contend = c;
                        obj.insert("contend".into(), json!(i32::from(c)));
                    }
                    if let Some(p) = patch.preload {
                        o.preload = p;
                        if self.caps.preload {
                            obj.insert("preload".into(), json!(i32::from(p)));
                        }
                    }
                }
                StoredKind::Asset(_) | StoredKind::Font(_) => return false,
            }
            is_held
        };
        if !held && obj.len() > 2 {
            self.send_json(&Value::Object(obj));
        }
        true
    }

    pub fn bind(&mut self, ref_id: u32, sampler: &str, asset_ref: u32) -> bool {
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return false;
            };
            item.binds.insert(sampler.to_string(), asset_ref);
            !self.ready || (item.is_text_feature() && !self.caps.text)
        };
        if !held {
            self.send_json(&json!({
                "op": "bind",
                "ref": ref_id,
                "sampler": sampler,
                "asset": asset_ref,
            }));
        }
        true
    }

    pub fn uniform(&mut self, ref_id: u32, name: &str, values: &[f32]) -> bool {
        if values.is_empty() || values.len() > 4 {
            return false;
        }
        let v_str = values
            .iter()
            .map(|v| format_f32_compact(*v))
            .collect::<Vec<_>>()
            .join(" ");
        let msg = json!({
            "op": "uniform",
            "ref": ref_id,
            "name": name,
            "v": v_str,
        });
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return false;
            };
            item.uniforms.insert(name.to_string(), msg.clone());
            !self.ready || (item.is_text_feature() && !self.caps.text)
        };
        if !held {
            self.send_json(&msg);
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub fn animate(
        &mut self,
        ref_id: u32,
        existing_anim: Option<u32>,
        property: &str,
        name: Option<&str>,
        keys: &str,
        loop_anim: bool,
        interp: &str,
    ) -> u32 {
        let (anim_id, msg, held) = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return 0;
            };
            let id = existing_anim.filter(|&x| x > 0).unwrap_or_else(|| {
                let n = item.next_anim_id;
                item.next_anim_id = item.next_anim_id.saturating_add(1);
                n
            });
            let spec = AnimationSpec {
                anim_id: id,
                property: property.to_string(),
                name: name.map(ToString::to_string),
                keys: keys.to_string(),
                loop_anim,
                interp: interp.to_string(),
            };
            let msg = build_anim_msg(ref_id, &spec, self.caps.curves);
            item.anims.insert(id, spec);
            let is_held = !self.ready || (item.is_text_feature() && !self.caps.text);
            (id, msg, is_held)
        };
        if !held {
            self.send_json(&msg);
        }
        anim_id
    }

    pub fn stop_anim(&mut self, ref_id: u32, anim_id: u32) {
        if anim_id == 0 {
            return;
        }
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return;
            };
            item.anims.remove(&anim_id);
            !self.ready || (item.is_text_feature() && !self.caps.text)
        };
        if !held {
            self.send_json(&json!({ "op": "stop", "ref": ref_id, "anim": anim_id }));
        }
    }

    pub fn drop_ref(&mut self, ref_id: u32) {
        if let Some(item) = self.items.remove(&ref_id) {
            if !self.item_held(&item) {
                self.send_json(&json!({ "op": "drop", "ref": ref_id }));
            }
        }
    }

    /// Upload whole image/asset (`rects` empty) or packed 2D dirty-rect pixels (`rects` non-empty)
    /// into our retained mirror buffer AND over the wire as an `'F'` message.
    pub fn pixels(&mut self, ref_id: u32, rects: &[DirtyRect], packed: &[u8]) -> bool {
        let held = {
            let Some(item) = self.items.get_mut(&ref_id) else {
                return false;
            };
            if item.bpp == 0 {
                return false;
            }
            if rects.is_empty() {
                if packed.len() != item.pixels.len() {
                    return false;
                }
                item.pixels.copy_from_slice(packed);
            } else {
                let stride = (item.iw as usize) * item.bpp;
                let mut src_off = 0usize;
                for r in rects {
                    if u32::from(r.x) + u32::from(r.w) > item.iw
                        || u32::from(r.y) + u32::from(r.h) > item.ih
                    {
                        return false;
                    }
                    let rw = usize::from(r.w) * item.bpp;
                    for row in 0..usize::from(r.h) {
                        if src_off + rw > packed.len() {
                            return false;
                        }
                        let dst_off =
                            (usize::from(r.y) + row) * stride + usize::from(r.x) * item.bpp;
                        item.pixels[dst_off..dst_off + rw]
                            .copy_from_slice(&packed[src_off..src_off + rw]);
                        src_off += rw;
                    }
                }
            }
            item.has_pixels = true;
            !self.ready || (item.is_text_feature() && !self.caps.text)
        };

        if !held && self.connected && self.quarantine.is_empty() {
            self.frame_seq = self.frame_seq.wrapping_add(1);
            let pkt = encode_frame_message(ref_id, self.frame_seq, rects, packed);
            if rects.is_empty() {
                self.stats.full_frames += 1;
            } else {
                self.stats.partial_frames += 1;
            }
            self.stats.bytes_sent += pkt.len() as u64;
            self.stats.max_packet = self.stats.max_packet.max(pkt.len());
            self.enqueue_raw(&pkt);
        }
        true
    }

    pub fn request_status(&mut self) {
        self.send_json(&json!({ "op": "status" }));
    }
}

pub fn encode_json_bytes(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + body.len());
    out.extend_from_slice(&((body.len() + 1) as u32).to_le_bytes());
    out.push(MSG_JSON);
    out.extend_from_slice(body);
    out
}

pub fn encode_frame_message(ref_id: u32, frame_id: u64, rects: &[DirtyRect], packed: &[u8]) -> Vec<u8> {
    let head_len = 14 + rects.len() * 8;
    let body_len = head_len + packed.len();
    let mut out = Vec::with_capacity(5 + body_len);
    out.extend_from_slice(&((body_len + 1) as u32).to_le_bytes());
    out.push(MSG_FRAME);
    out.extend_from_slice(&ref_id.to_le_bytes());
    out.extend_from_slice(&frame_id.to_le_bytes());
    out.extend_from_slice(&(rects.len() as u16).to_le_bytes());
    for r in rects {
        out.extend_from_slice(&r.x.to_le_bytes());
        out.extend_from_slice(&r.y.to_le_bytes());
        out.extend_from_slice(&r.w.to_le_bytes());
        out.extend_from_slice(&r.h.to_le_bytes());
    }
    out.extend_from_slice(packed);
    out
}

fn parse_targets_str(raw: &str) -> HashMap<String, (u32, u32)> {
    let mut out = HashMap::new();
    for tok in raw.split(|c: char| c == ',' || c.is_whitespace()) {
        let tok = tok.trim();
        if tok.is_empty() {
            continue;
        }
        if let Some((name, dims)) = tok.split_once(':') {
            if let Some((ws, hs)) = dims.split_once('x') {
                if let (Ok(w), Ok(h)) = (ws.parse::<u32>(), hs.parse::<u32>()) {
                    out.insert(name.to_string(), (w, h));
                }
            }
        }
    }
    out
}

fn format_f32_compact(v: f32) -> String {
    if (v - v.round()).abs() < 1e-5 {
        format!("{}", v.round() as i64)
    } else {
        let s = format!("{v:.4}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn build_create_msg(ref_id: u32, item: &StoredItem, supports_preload: bool) -> Value {
    match &item.kind {
        StoredKind::Image(o) => {
            let mut m = Map::new();
            m.insert("op".into(), json!("layer"));
            m.insert("ref".into(), json!(ref_id));
            m.insert("target".into(), json!(o.target));
            m.insert("kind".into(), json!("image"));
            m.insert("class".into(), json!(o.klass));
            m.insert("z".into(), json!(o.z));
            m.insert("x".into(), json!(o.x));
            m.insert("y".into(), json!(o.y));
            m.insert("w".into(), json!(o.w));
            m.insert("h".into(), json!(o.h));
            m.insert("iw".into(), json!(o.iw));
            m.insert("ih".into(), json!(o.ih));
            m.insert("visible".into(), json!(i32::from(o.visible)));
            m.insert("contend".into(), json!(i32::from(o.contend)));
            if supports_preload && o.preload {
                m.insert("preload".into(), json!(1));
            }
            if let Some(ys) = o.yield_slot {
                m.insert("yield".into(), json!(i32::from(ys)));
            }
            Value::Object(m)
        }
        StoredKind::Asset(o) => json!({
            "op": "asset",
            "ref": ref_id,
            "target": o.target,
            "format": o.format,
            "w": o.w,
            "h": o.h,
            "sampling": o.sampling,
            "wrap": o.wrap,
        }),
        StoredKind::Effect(o) => {
            let mut m = Map::new();
            m.insert("op".into(), json!("layer"));
            m.insert("ref".into(), json!(ref_id));
            m.insert("target".into(), json!(o.target));
            m.insert("kind".into(), json!("effect"));
            m.insert("class".into(), json!(o.klass));
            m.insert("z".into(), json!(o.z));
            m.insert("x".into(), json!(o.x));
            m.insert("y".into(), json!(o.y));
            m.insert("w".into(), json!(o.w));
            m.insert("h".into(), json!(o.h));
            m.insert("visible".into(), json!(i32::from(o.visible)));
            m.insert("contend".into(), json!(i32::from(o.contend)));
            if supports_preload && o.preload {
                m.insert("preload".into(), json!(1));
            }
            m.insert("fs".into(), json!(o.fs));
            if let Some(ref vs) = o.vs {
                m.insert("vs".into(), json!(vs));
            }
            Value::Object(m)
        }
        StoredKind::Font(o) => {
            let mut m = Map::new();
            m.insert("op".into(), json!("font"));
            m.insert("ref".into(), json!(ref_id));
            m.insert("asset".into(), json!(o.asset_ref));
            m.insert("line".into(), json!(o.line));
            m.insert("glyphs".into(), json!(o.glyphs));
            if let Some(ref k) = o.kerning {
                m.insert("kerning".into(), json!(k));
            }
            if o.sdf > 0 {
                m.insert("sdf".into(), json!(o.sdf));
            }
            Value::Object(m)
        }
        StoredKind::Text(o) => {
            let mut m = Map::new();
            m.insert("op".into(), json!("layer"));
            m.insert("ref".into(), json!(ref_id));
            m.insert("target".into(), json!(o.target));
            m.insert("kind".into(), json!("text"));
            m.insert("class".into(), json!(o.klass));
            m.insert("z".into(), json!(o.z));
            m.insert("x".into(), json!(o.x));
            m.insert("y".into(), json!(o.y));
            m.insert("w".into(), json!(o.w));
            m.insert("h".into(), json!(o.h));
            m.insert("visible".into(), json!(i32::from(o.visible)));
            m.insert("contend".into(), json!(i32::from(o.contend)));
            if supports_preload && o.preload {
                m.insert("preload".into(), json!(1));
            }
            m.insert("font".into(), json!(o.font_ref));
            m.insert("max".into(), json!(o.max_glyphs));
            m.insert("text".into(), json!(o.text));
            m.insert("align".into(), json!(o.align));
            m.insert("spacing".into(), json!(o.spacing));
            m.insert("size".into(), json!(o.size));
            m.insert(
                "color".into(),
                json!(format!(
                    "{} {} {} {}",
                    format_f32_compact(o.color[0]),
                    format_f32_compact(o.color[1]),
                    format_f32_compact(o.color[2]),
                    format_f32_compact(o.color[3])
                )),
            );
            Value::Object(m)
        }
    }
}

fn build_anim_msg(ref_id: u32, a: &AnimationSpec, supports_curves: bool) -> Value {
    let eff_interp = if a.interp != "linear" && a.interp != "step" && !supports_curves {
        "linear"
    } else {
        a.interp.as_str()
    };
    let mut m = Map::new();
    m.insert("op".into(), json!("animate"));
    m.insert("ref".into(), json!(ref_id));
    m.insert("anim".into(), json!(a.anim_id));
    m.insert("property".into(), json!(a.property));
    if let Some(ref name) = a.name {
        m.insert("name".into(), json!(name));
    }
    m.insert("keys".into(), json!(a.keys));
    m.insert("loop".into(), json!(i32::from(a.loop_anim)));
    m.insert("interp".into(), json!(eff_interp));
    Value::Object(m)
}
