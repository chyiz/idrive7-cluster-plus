//! Phase N3 integration tests for the pure-Rust `cluster-render` Unix socket client (`PROTOCOL.md`):
//! - `u32 LE len | 'J' / 'F'` wire framing & `hello` capability negotiation
//! - Multi-rect 2D dirty-rect `'F'` frame uploads & bit-exact framebuffer reconstruction
//! - `preload: 1` scene retention across sleep/yield transitions
//! - GPU `effect` shaders (`brake_rail`, `right_dots`) + uniforms + asset binding + GPU animations
//! - GPU `font` & `text` layer capability gating (`text=0` held vs `text=1` sent)
//! - Disconnect + auto-reconnect full state replay (assets, fonts, effects, images, uniforms, pixels)
//! - F-Series `480x240` responsive HUD target capability negotiation

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cluster_plusd::config::Settings;
use cluster_plusd::logger::DaemonLogger;
use cluster_plusd::render::canvas::{diff_rects, pack_rects, Canvas, DirtyRect, Rgba};
use cluster_plusd::render::client::{
    AssetOpts, ClusterRenderClient, FontOpts, ImageLayerOpts, LayerPatch, TextLayerOpts, MSG_FRAME,
    MSG_JSON,
};
use cluster_plusd::render::NativeRenderer;
use cluster_plusd::types::{NavManeuver, RenderSnapshot};
use serde_json::{json, Value};

static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_sock_dir(tag: &str) -> PathBuf {
    let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!(
        "cp_render_proto_{tag}_{}_{}",
        std::process::id(),
        n
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[derive(Debug, Clone)]
struct RecordedFrame {
    ref_id: u32,
    frame_id: u64,
    rects: Vec<DirtyRect>,
    packed: Vec<u8>,
}

#[derive(Default)]
struct MockServerState {
    connections: u32,
    json_msgs: Vec<Value>,
    frames: Vec<RecordedFrame>,
    /// Reconstructed framebuffers per ref_id (w, h, bpp, bytes).
    buffers: HashMap<u32, (u32, u32, usize, Vec<u8>)>,
}

struct MockRenderServer {
    sock_path: PathBuf,
    state: Arc<Mutex<MockServerState>>,
    stop: Arc<AtomicBool>,
    drop_conn: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

#[derive(Clone)]
struct MockCapsConfig {
    targets: String,
    preload: u32,
    text: u32,
}

impl Default for MockCapsConfig {
    fn default() -> Self {
        Self {
            targets: "panel:1920x720,hud:800x480,map:1088x480".to_string(),
            preload: 1,
            text: 1,
        }
    }
}

fn write_json_msg(stream: &mut UnixStream, v: &Value) -> std::io::Result<()> {
    let body = serde_json::to_vec(v).unwrap();
    let len = (1 + body.len()) as u32;
    stream.write_all(&len.to_le_bytes())?;
    stream.write_all(&[MSG_JSON])?;
    stream.write_all(&body)?;
    stream.flush()
}

impl MockRenderServer {
    fn start(sock_path: PathBuf, caps: MockCapsConfig) -> Self {
        let _ = std::fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path).expect("bind mock render.sock");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking listener");

        let state = Arc::new(Mutex::new(MockServerState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let drop_conn = Arc::new(AtomicBool::new(false));

        let st_bg = Arc::clone(&state);
        let stop_bg = Arc::clone(&stop);
        let drop_bg = Arc::clone(&drop_conn);

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(20)));
                        {
                            let mut g = st_bg.lock().unwrap();
                            g.connections += 1;
                        }
                        let mut rx = Vec::<u8>::new();
                        let mut tmp = [0u8; 65536];
                        while !stop_bg.load(Ordering::SeqCst) {
                            if drop_bg.swap(false, Ordering::SeqCst) {
                                break;
                            }
                            match stream.read(&mut tmp) {
                                Ok(0) => break,
                                Ok(n) => {
                                    rx.extend_from_slice(&tmp[..n]);
                                    loop {
                                        if rx.len() < 4 {
                                            break;
                                        }
                                        let len = u32::from_le_bytes([rx[0], rx[1], rx[2], rx[3]])
                                            as usize;
                                        if rx.len() < 4 + len {
                                            break;
                                        }
                                        let kind = rx[4];
                                        let body = rx[5..4 + len].to_vec();
                                        rx.drain(..4 + len);
                                        if kind == MSG_JSON {
                                            if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                                                let op = val
                                                    .get("op")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or("");
                                                {
                                                    let mut g = st_bg.lock().unwrap();
                                                    if op == "layer"
                                                        && val["kind"].as_str() == Some("image")
                                                    {
                                                        let r = val["ref"].as_u64().unwrap_or(0)
                                                            as u32;
                                                        let iw = val["iw"].as_u64().unwrap_or(0)
                                                            as u32;
                                                        let ih = val["ih"].as_u64().unwrap_or(0)
                                                            as u32;
                                                        g.buffers.insert(
                                                            r,
                                                            (
                                                                iw,
                                                                ih,
                                                                4,
                                                                vec![0u8; (iw * ih * 4) as usize],
                                                            ),
                                                        );
                                                    } else if op == "asset" {
                                                        let r = val["ref"].as_u64().unwrap_or(0)
                                                            as u32;
                                                        let w =
                                                            val["w"].as_u64().unwrap_or(0) as u32;
                                                        let h =
                                                            val["h"].as_u64().unwrap_or(0) as u32;
                                                        let bpp = if val["format"].as_str()
                                                            == Some("r8")
                                                        {
                                                            1
                                                        } else {
                                                            4
                                                        };
                                                        g.buffers.insert(
                                                            r,
                                                            (
                                                                w,
                                                                h,
                                                                bpp,
                                                                vec![0u8; (w * h) as usize * bpp],
                                                            ),
                                                        );
                                                    }
                                                    g.json_msgs.push(val.clone());
                                                }
                                                if op == "hello" {
                                                    let reply = json!({
                                                        "ev": "hello",
                                                        "proto": 1,
                                                        "backend": "mock-gl",
                                                        "targets": caps.targets,
                                                        "preload": caps.preload,
                                                        "text": caps.text,
                                                        "curves": 1,
                                                        "render_state": 1,
                                                        "samplers": 1,
                                                        "repeat": 1
                                                    });
                                                    let _ = write_json_msg(&mut stream, &reply);
                                                }
                                            }
                                        } else if kind == MSG_FRAME && body.len() >= 14 {
                                            let ref_id = u32::from_le_bytes([
                                                body[0], body[1], body[2], body[3],
                                            ]);
                                            let frame_id = u64::from_le_bytes([
                                                body[4], body[5], body[6], body[7], body[8],
                                                body[9], body[10], body[11],
                                            ]);
                                            let count =
                                                u16::from_le_bytes([body[12], body[13]]) as usize;
                                            let mut off = 14usize;
                                            let mut rects = Vec::with_capacity(count);
                                            for _ in 0..count {
                                                if off + 8 > body.len() {
                                                    break;
                                                }
                                                rects.push(DirtyRect {
                                                    x: u16::from_le_bytes([
                                                        body[off],
                                                        body[off + 1],
                                                    ]),
                                                    y: u16::from_le_bytes([
                                                        body[off + 2],
                                                        body[off + 3],
                                                    ]),
                                                    w: u16::from_le_bytes([
                                                        body[off + 4],
                                                        body[off + 5],
                                                    ]),
                                                    h: u16::from_le_bytes([
                                                        body[off + 6],
                                                        body[off + 7],
                                                    ]),
                                                });
                                                off += 8;
                                            }
                                            let packed = body[off..].to_vec();
                                            let mut g = st_bg.lock().unwrap();
                                            if let Some((bw, bh, bpp, buf)) =
                                                g.buffers.get_mut(&ref_id)
                                            {
                                                if rects.is_empty() {
                                                    if packed.len() == buf.len() {
                                                        buf.copy_from_slice(&packed);
                                                    }
                                                } else {
                                                    let mut poff = 0usize;
                                                    for r in &rects {
                                                        let rw = usize::from(r.w);
                                                        let rh = usize::from(r.h);
                                                        let row_bytes = rw * *bpp;
                                                        for dy in 0..rh {
                                                            let y = usize::from(r.y) + dy;
                                                            let x = usize::from(r.x);
                                                            if y < *bh as usize
                                                                && x + rw <= *bw as usize
                                                                && poff + row_bytes <= packed.len()
                                                            {
                                                                let dst = (y * (*bw as usize) + x)
                                                                    * *bpp;
                                                                buf[dst..dst + row_bytes]
                                                                    .copy_from_slice(
                                                                        &packed[poff
                                                                            ..poff + row_bytes],
                                                                    );
                                                                poff += row_bytes;
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                            g.frames.push(RecordedFrame {
                                                ref_id,
                                                frame_id,
                                                rects,
                                                packed,
                                            });
                                        }
                                    }
                                }
                                Err(e)
                                    if e.kind() == std::io::ErrorKind::WouldBlock
                                        || e.kind() == std::io::ErrorKind::TimedOut =>
                                {
                                    continue;
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            sock_path,
            state,
            stop,
            drop_conn,
            handle: Some(handle),
        }
    }

    fn force_disconnect(&self) {
        self.drop_conn.store(true, Ordering::SeqCst);
    }

    fn wait_for(&self, timeout: Duration, pred: impl Fn(&MockServerState) -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            {
                let g = self.state.lock().unwrap();
                if pred(&g) {
                    return true;
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
        false
    }
}

impl Drop for MockRenderServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        let _ = std::fs::remove_file(&self.sock_path);
    }
}

fn pump_client_until_ready(client: &mut ClusterRenderClient, now_ms: &mut u64) {
    let _ = client.connect(*now_ms);
    for _ in 0..80 {
        client.poll(*now_ms);
        if client.is_ready() {
            return;
        }
        *now_ms += 10;
        thread::sleep(Duration::from_millis(5));
    }
    panic!("ClusterRenderClient did not become ready against mock server");
}

fn pump_and_wait_for(
    client: &mut ClusterRenderClient,
    server: &MockRenderServer,
    now_ms: &mut u64,
    timeout: Duration,
    pred: impl Fn(&MockServerState) -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        client.poll(*now_ms);
        *now_ms += 5;
        if server.wait_for(Duration::from_millis(10), &pred) {
            return true;
        }
    }
    false
}

#[test]
fn protocol_dirty_rects_and_reconnect_replay() {
    let dir = temp_sock_dir("dirty_replay");
    let sock = dir.join("render.sock");
    let server = MockRenderServer::start(sock.clone(), MockCapsConfig::default());

    let mut client = ClusterRenderClient::new("test_app", &sock);
    let mut now = 1000u64;
    pump_client_until_ready(&mut client, &mut now);

    assert_eq!(client.caps.backend, "mock-gl");
    assert!(client.caps.preload);
    assert!(client.caps.text);
    assert_eq!(client.caps.target_size("hud"), Some((800, 480)));
    assert_eq!(client.caps.target_size("panel"), Some((1920, 720)));

    // Create image layer with preload: true
    let w = 200u32;
    let h = 100u32;
    let layer_ref = client.image(ImageLayerOpts {
        target: "panel".to_string(),
        klass: "overlay".to_string(),
        z: 22,
        x: 392,
        y: 445,
        w,
        h,
        iw: w,
        ih: h,
        visible: true,
        contend: false,
        preload: true,
        yield_slot: None,
    });

    // Frame 1: full frame upload
    let mut cv = Canvas::new(w, h);
    cv.fill_rect(10.0, 10.0, 40.0, 20.0, Rgba::rgb(56, 199, 255));
    let full_rect = [DirtyRect {
        x: 0,
        y: 0,
        w: w as u16,
        h: h as u16,
    }];
    assert!(client.pixels(layer_ref, &full_rect, &cv.data));
    let prev = cv.data.clone();

    // Frame 2: modify two disjoint small patches -> 2D multi-rect dirty diff!
    cv.fill_rect(14.0, 14.0, 12.0, 10.0, Rgba::rgb(255, 179, 71));
    cv.fill_rect(160.0, 72.0, 24.0, 16.0, Rgba::rgb(52, 211, 153));
    let dirty = diff_rects(Some(&prev), &cv.data, w, h, 0, h, 8);
    assert!(
        dirty.len() >= 2,
        "expected >= 2 disjoint dirty rects, got {:?}",
        dirty
    );
    let packed = pack_rects(&cv.data, w, &dirty);
    assert!(
        packed.len() < cv.data.len() / 4,
        "dirty upload {} should be << full frame {}",
        packed.len(),
        cv.data.len()
    );
    assert!(client.pixels(layer_ref, &dirty, &packed));

    // Flush and verify server reconstructed the framebuffer bit-for-bit
    assert!(
        pump_and_wait_for(
            &mut client,
            &server,
            &mut now,
            Duration::from_secs(2),
            |st| st.frames.len() >= 2
        ),
        "initial full + dirty-rect frames must flush and arrive at mock server"
    );
    {
        let st = server.state.lock().unwrap();
        assert_eq!(st.frames.len(), 2);
        assert_eq!(st.frames[1].ref_id, layer_ref);
        assert!(st.frames[1].rects.len() >= 2);
        assert_eq!(st.frames[1].packed.len(), packed.len());
        assert!(st.frames[1].frame_id > st.frames[0].frame_id);
        let (_, _, _, ref reconstructed) = st.buffers[&layer_ref];
        assert_eq!(
            reconstructed, &cv.data,
            "server framebuffer reconstructed from multi-rect dirty upload must match canvas bit-for-bit"
        );
        // Verify preload: 1 on image layer op (negotiated from hello before replay)
        let img_msg = st
            .json_msgs
            .iter()
            .find(|m| m["op"] == "layer" && m["kind"] == "image")
            .expect("image layer op");
        assert_eq!(img_msg["preload"], json!(1));
    }

    // Now force disconnect from server side and verify client auto-reconnects, negotiates
    // `hello` FIRST, and ONLY THEN replays layer + preload:1 + pixels!
    server.force_disconnect();
    let mut saw_disconnect = false;
    for _ in 0..40 {
        client.poll(now);
        now += 50;
        if !client.is_connected() {
            saw_disconnect = true;
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    assert!(saw_disconnect, "client must observe server disconnect");
    assert!(
        !client.caps.preload && !client.caps.text,
        "disconnect must reset negotiated caps before reconnect"
    );

    // Advance past reconnect backoff (250ms+) and pump until ready again,
    // then keep pumping `client.poll()` so the full ~80 KB replayed `'F'` frame drains
    // cleanly across macOS's 8 KB Unix domain socket send buffer.
    now += 400;
    pump_client_until_ready(&mut client, &mut now);
    assert!(
        pump_and_wait_for(
            &mut client,
            &server,
            &mut now,
            Duration::from_secs(2),
            |st| {
                st.connections >= 2
                    && st
                        .json_msgs
                        .iter()
                        .filter(|m| m["op"] == "layer" && m["kind"] == "image")
                        .count()
                        >= 2
                    && st.frames.len() >= 3
            }
        ),
        "reconnect must replay image layer and full pixel contents"
    );

    let st = server.state.lock().unwrap();
    let replayed_img = st
        .json_msgs
        .iter()
        .filter(|m| m["op"] == "layer" && m["kind"] == "image")
        .nth(1)
        .expect("replayed image layer op");
    assert_eq!(
        replayed_img["preload"],
        json!(1),
        "replayed image layer must run AFTER hello caps negotiation so preload:1 is preserved"
    );
    let (_, _, _, ref replayed_buf) = st.buffers[&layer_ref];
    assert_eq!(
        replayed_buf, &cv.data,
        "replayed pixel buffer after reconnect must match last frame bit-for-bit"
    );

    client.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn protocol_text_capability_gating_held_when_zero_and_sent_when_one() {
    // Part A: server reports text=0 -> font & text ops MUST NOT be sent on wire
    let dir0 = temp_sock_dir("text_off");
    let sock0 = dir0.join("render.sock");
    let srv0 = MockRenderServer::start(
        sock0.clone(),
        MockCapsConfig {
            text: 0,
            ..Default::default()
        },
    );
    let mut c0 = ClusterRenderClient::new("test_text0", &sock0);
    let mut now = 1000u64;
    pump_client_until_ready(&mut c0, &mut now);
    assert!(!c0.caps.text);

    let atlas_ref = c0.asset(AssetOpts {
        target: "panel".to_string(),
        format: "r8".to_string(),
        w: 32,
        h: 32,
        sampling: "bilinear".to_string(),
        wrap: "clamp".to_string(),
        is_font_atlas: true,
    });
    let font_ref = c0.font(FontOpts {
        target: "panel".to_string(),
        asset_ref: atlas_ref,
        line: 24,
        glyphs: "65:0,0,10,16,0,0,11".to_string(),
        kerning: None,
        sdf: 0,
    });
    let txt_ref = c0.text_layer(TextLayerOpts {
        target: "panel".to_string(),
        klass: "overlay".to_string(),
        z: 25,
        x: 100,
        y: 100,
        w: 120,
        h: 30,
        visible: true,
        contend: false,
        preload: false,
        font_ref,
        max_glyphs: 16,
        text: "A".to_string(),
        align: "left".to_string(),
        spacing: 0.0,
        size: 24.0,
        color: [1.0, 1.0, 1.0, 1.0],
    });
    c0.set_text(txt_ref, "AA");
    for _ in 0..10 {
        c0.poll(now);
        now += 10;
        thread::sleep(Duration::from_millis(5));
    }
    {
        let st = srv0.state.lock().unwrap();
        assert!(
            !st.json_msgs.iter().any(|m| {
                matches!(m["op"].as_str(), Some("font" | "text"))
                    || (m["op"] == "layer" && m["kind"] == "text")
            }),
            "font/text commands must be held when hello reports text=0"
        );
    }
    c0.close();
    drop(srv0);
    let _ = std::fs::remove_dir_all(&dir0);

    // Part B: server reports text=1 -> atlas + font + text + set_text are all sent
    let dir1 = temp_sock_dir("text_on");
    let sock1 = dir1.join("render.sock");
    let srv1 = MockRenderServer::start(
        sock1.clone(),
        MockCapsConfig {
            text: 1,
            ..Default::default()
        },
    );
    let mut c1 = ClusterRenderClient::new("test_text1", &sock1);
    now = 1000;
    pump_client_until_ready(&mut c1, &mut now);
    assert!(c1.caps.text);

    let atlas_ref = c1.asset(AssetOpts {
        target: "panel".to_string(),
        format: "r8".to_string(),
        w: 32,
        h: 32,
        sampling: "bilinear".to_string(),
        wrap: "clamp".to_string(),
        is_font_atlas: true,
    });
    let atlas_bytes = vec![255u8; 32 * 32];
    c1.pixels(
        atlas_ref,
        &[DirtyRect {
            x: 0,
            y: 0,
            w: 32,
            h: 32,
        }],
        &atlas_bytes,
    );
    let font_ref = c1.font(FontOpts {
        target: "panel".to_string(),
        asset_ref: atlas_ref,
        line: 24,
        glyphs: "65:0,0,10,16,0,0,11".to_string(),
        kerning: None,
        sdf: 0,
    });
    let txt_ref = c1.text_layer(TextLayerOpts {
        target: "panel".to_string(),
        klass: "overlay".to_string(),
        z: 25,
        x: 100,
        y: 100,
        w: 120,
        h: 30,
        visible: true,
        contend: false,
        preload: false,
        font_ref,
        max_glyphs: 16,
        text: "A".to_string(),
        align: "left".to_string(),
        spacing: 0.0,
        size: 24.0,
        color: [1.0, 1.0, 1.0, 1.0],
    });
    c1.set_text(txt_ref, "AA");

    assert!(pump_and_wait_for(
        &mut c1,
        &srv1,
        &mut now,
        Duration::from_secs(2),
        |st| {
            st.json_msgs.iter().any(|m| m["op"] == "font")
                && st
                    .json_msgs
                    .iter()
                    .any(|m| m["op"] == "layer" && m["kind"] == "text")
                && st
                    .json_msgs
                    .iter()
                    .any(|m| m["op"] == "text" && m["text"] == "AA")
        }
    ));
    c1.close();
    let _ = std::fs::remove_dir_all(&dir1);
}

#[test]
fn native_renderer_end_to_end_gpu_effects_preload_and_f_series_hud() {
    let dir = temp_sock_dir("native_e2e");
    let sock = dir.join("render.sock");
    let conf_dir = dir.join("conf");
    std::fs::create_dir_all(&conf_dir).unwrap();

    // Advertise F-Series 480x240 HUD target to verify responsive HUD sizing over wire!
    let srv = MockRenderServer::start(
        sock.clone(),
        MockCapsConfig {
            targets: "panel:1920x720,hud:480x240,map:1088x480".to_string(),
            preload: 1,
            text: 1,
        },
    );

    let logger = Arc::new(DaemonLogger::new(None, false));
    let mut renderer =
        NativeRenderer::with_options(&dir, &sock, &conf_dir, None, logger, false);

    let mut snap = RenderSnapshot::default();
    snap.telemetry.speed_kmh = Some(92.0);
    snap.telemetry.hv_kw = Some(18.5);
    snap.telemetry.soc = Some(72.0);
    snap.telemetry.stage = Some("D".to_string());
    snap.telemetry.program = Some("D".to_string());
    snap.telemetry.gear = Some(5);
    snap.telemetry.cabin_temp_c = Some(21.5);
    snap.telemetry.friction_g = 0.24;
    snap.telemetry.brake_bar = Some(22.0);
    snap.telemetry.drive_mode = "comfort".to_string();
    snap.telemetry.nav.route_active = true;
    snap.telemetry.nav.maneuver = Some(NavManeuver {
        kind: "keep".to_string(),
        dir: "right".to_string(),
        dist: "0.8".to_string(),
        unit: "mi".to_string(),
        metres: Some(1280.0),
        countdown_frac: Some(0.6),
        road: "I-280 South".to_string(),
        exit_badge: "EXIT 12B".to_string(),
        shields: vec!["I-280".to_string()],
        ..Default::default()
    });
    snap.profile.has_hud = true;
    snap.efficiency.ev_km_per_kwh = Some(6.1);

    let settings = Settings::default();
    let mut now = 1000u64;

    // Pump until connected + ready + rendered
    for _ in 0..80 {
        let sum = renderer.render(&snap, &settings, now);
        if sum.ready {
            break;
        }
        now += 15;
        thread::sleep(Duration::from_millis(5));
    }
    // One more render once ready + BC click to trigger right_dots GPU fade animation
    snap.telemetry.media.bc_step = 1;
    let sum = renderer.render(&snap, &settings, now + 50);
    assert!(sum.ready && sum.connected);
    assert!(sum.layer_count >= 4);

    // Pump non-blocking socket flush while the mock server drains the initial multi-layer burst
    // (panel layers + right_widget 536x520 + GPU effects + F-Series 420x210 HUD).
    let mut e2e_ok = false;
    for _ in 0..80 {
        renderer.client_mut().poll(now + 60);
        if srv.wait_for(Duration::from_millis(10), |st| {
            let effects = st
                .json_msgs
                .iter()
                .filter(|m| m["op"] == "layer" && m["kind"] == "effect" && m["contend"] == 1)
                .count();
            let has_u_bar = st
                .json_msgs
                .iter()
                .any(|m| m["op"] == "uniform" && m["name"] == "u_bar");
            let has_bind = st
                .json_msgs
                .iter()
                .any(|m| m["op"] == "bind" && m["sampler"] == "u_tex");
            let has_anim = st.json_msgs.iter().any(|m| {
                m["op"] == "animate"
                    && m["name"] == "u_alpha"
                    && m["keys"] == "0:1 4000:1 5000:0"
                    && m["interp"] == "ease_out"
            });
            let has_panel_contend = st.json_msgs.iter().any(|m| {
                m["op"] == "layer"
                    && m["kind"] == "image"
                    && m["target"] == "panel"
                    && m["contend"] == 1
            });
            let has_f_series_hud = st.json_msgs.iter().any(|m| {
                m["op"] == "layer"
                    && m["kind"] == "image"
                    && m["target"] == "hud"
                    && m["w"] == 420
                    && m["h"] == 210
                    && m["contend"] == 0
            });
            let has_preload_anchor = st.json_msgs.iter().any(|m| {
                m["op"] == "layer"
                    && m["kind"] == "image"
                    && m["target"] == "hud"
                    && m["preload"] == 1
            });
            effects >= 2
                && has_u_bar
                && has_bind
                && has_anim
                && has_panel_contend
                && has_f_series_hud
                && has_preload_anchor
        }) {
            e2e_ok = true;
            break;
        }
    }
    assert!(
        e2e_ok,
        "expected GPU effects (contend:1), u_bar, u_tex bind, space-separated ease_out u_alpha anim, panel contend:1, F-Series 420x210 HUD, and preload:1"
    );

    let (hud_ref, panel_preload_ref, hud_frames_before) = {
        let st = srv.state.lock().unwrap();
        let hr = st
            .json_msgs
            .iter()
            .find(|m| m["op"] == "layer" && m["kind"] == "image" && m["target"] == "hud")
            .unwrap()["ref"]
            .as_u64()
            .unwrap() as u32;
        let pr = st
            .json_msgs
            .iter()
            .find(|m| {
                m["op"] == "layer"
                    && m["kind"] == "image"
                    && m["target"] == "panel"
                    && m["preload"] == 1
            })
            .unwrap()["ref"]
            .as_u64()
            .unwrap() as u32;
        let hf = st.frames.iter().filter(|f| f.ref_id == hr).count();
        (hr, pr, hf)
    };

    // Dynamic `contend` toggle + dirty-key check: switch to CarPlay guide + S-program while HUD already visible!
    snap.telemetry.nav.guide = Some("CAR_PLAY".to_string());
    snap.telemetry.program = Some("S".to_string());
    let _ = renderer.render(&snap, &settings, now + 80);
    let mut contend_and_dirty_ok = false;
    for _ in 0..40 {
        renderer.client_mut().poll(now + 85);
        if srv.wait_for(Duration::from_millis(10), |st| {
            let toggled_contend = st.json_msgs.iter().any(|m| {
                m["op"] == "set" && m["ref"] == json!(hud_ref) && m["contend"] == 1
            });
            let repainted_hud = st.frames.iter().filter(|f| f.ref_id == hud_ref).count()
                > hud_frames_before;
            toggled_contend && repainted_hud
        }) {
            contend_and_dirty_ok = true;
            break;
        }
    }
    assert!(
        contend_and_dirty_ok,
        "switching to CAR_PLAY guide + S program while visible must emit set(contend:1) and repaint hud_v9"
    );

    // 1) Temporary HUD yield (mini-map): hides HUD with visible:0 while KEEPING preload:1!
    snap.telemetry.nav.mini_map_active = true;
    let yield_sum = renderer.render(&snap, &settings, now + 100);
    assert!(yield_sum.hud_yielded_to_nav);
    let mut yield_ok = false;
    for _ in 0..40 {
        renderer.client_mut().poll(now + 105);
        if srv.wait_for(Duration::from_millis(10), |st| {
            let hid_with_preload = st.json_msgs.iter().any(|m| {
                m["op"] == "set"
                    && m["ref"] == json!(hud_ref)
                    && m["visible"] == 0
                    && m["preload"] == 1
            });
            let no_preload_zero_yet = !st.json_msgs.iter().any(|m| {
                m["op"] == "set" && m["ref"] == json!(hud_ref) && m["preload"] == 0
            });
            hid_with_preload && no_preload_zero_yet && !st.json_msgs.iter().any(|m| m["op"] == "drop")
        }) {
            yield_ok = true;
            break;
        }
    }
    assert!(
        yield_ok,
        "temporary mini-map yield must keep preload:1 alongside visible:0"
    );

    // 2) Deep sleep (`sleep_active = true`): MUST clear `preload: 0` on both HUD and panel anchors so RAMSES unloads scenes!
    snap.telemetry.sleep_active = true;
    let sleep_sum = renderer.render(&snap, &settings, now + 130);
    assert!(sleep_sum.sleep_yield);
    assert_eq!(sleep_sum.layer_count, 0);

    let mut sleep_ok = false;
    for _ in 0..40 {
        renderer.client_mut().poll(now + 140);
        if srv.wait_for(Duration::from_millis(10), |st| {
            let hud_unloaded = st.json_msgs.iter().any(|m| {
                m["op"] == "set"
                    && m["ref"] == json!(hud_ref)
                    && m["visible"] == 0
                    && m["preload"] == 0
            });
            let panel_unloaded = st.json_msgs.iter().any(|m| {
                m["op"] == "set"
                    && m["ref"] == json!(panel_preload_ref)
                    && m["visible"] == 0
                    && m["preload"] == 0
            });
            hud_unloaded && panel_unloaded && !st.json_msgs.iter().any(|m| m["op"] == "drop")
        }) {
            sleep_ok = true;
            break;
        }
    }
    assert!(
        sleep_ok,
        "sleep_active must emit set(visible:0, preload:0) on both HUD and panel preload anchors"
    );

    // Also ensure LayerPatch compiles with opacity/yield_slot fields cleanly
    let _patch = LayerPatch {
        opacity: Some(0.9),
        yield_slot: Some(true),
        ..Default::default()
    };

    renderer.close();
    let _ = std::fs::remove_dir_all(&dir);
}
