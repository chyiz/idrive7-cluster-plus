//! Phase N3 Pure-Rust `cluster-render` client, software/GPU rendering pipeline,
//! KOMBI4 `0x203`/`0x100` overlays, 4 Right-Wing BC widgets + Charging + Alerts,
//! and Approved v9 Adaptive HUD for `cluster-plusd`.

pub mod canvas;
pub mod car_schematic;
pub mod client;
pub mod cluster;
pub mod font;
pub mod gpu_effects;
pub mod hud;
pub mod i18n;
pub mod image_decode;
pub mod units_fmt;
pub mod widgets;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::config::Settings;
use crate::logger::DaemonLogger;
use crate::render::canvas::{diff_rects, pack_rects, Canvas, DirtyRect};
use crate::render::client::{
    AssetOpts, ClusterRenderClient, EffectLayerOpts, FontOpts, ImageLayerOpts, LayerPatch,
    RenderEvent,
};
use crate::render::cluster::{
    build_hero_bundle, cluster_theme_palette, col, draw_dashed_outline, inspect_cluster_slot_config,
    paint_below_speed, paint_brake_rail, paint_brake_rail_label, paint_cabin_temp,
    paint_corner_left, paint_corner_right, paint_gear_next_to_d, paint_hv_soc_gauge,
    paint_map_left, paint_map_right, paint_temp_gauge, resolve_brake_indicator_mode,
    resolve_cabin_temp_x, resolve_corner_left_mode, resolve_corner_right_mode,
    resolve_temp_gauge_mode, LayerRect, SlotConfigStatus, BELOW_SPEED_BASE,
    BELOW_SPEED_SPORT_ACC_BASE, BRAKE_RAIL_BASE, BRAKE_RAIL_ICE_ACTIVE_W, BRAKE_RAIL_ICE_BASE,
    CABIN_TEMP_BASE, CORNER_LEFT_BASE, CORNER_RIGHT_BASE, DEFAULT_CONF_DIR, GEAR_D_BASE,
    HV_SOC_GAUGE_BASE, HV_SOC_GAUGE_BEV_BASE, ICE_CHARGE_MAX_KW, MAP_LEFT_RECT, MAP_RIGHT_RECT,
    MAP_SPEED_RECT, RIGHT_WIDGET_BASE, TEMP_GAUGE_BASE,
};
use crate::render::font::{FontEngine, FontStyle};
use crate::render::gpu_effects::{
    brake_rail_uniforms, BRAKE_RAIL_FS, BRAKE_RAIL_LBL_H, BRAKE_RAIL_LBL_W, DOTS_FADE_FS,
    RIGHT_DOTS_H, RIGHT_DOTS_W,
};
use crate::render::hud::{
    paint_v9_hud, scale_hud_canvas, HudRenderInput, HudRenderOutcome, HUD_SAFE_H, HUD_SAFE_W,
    HUD_SAFE_X, HUD_SAFE_Y,
};
use crate::render::image_decode::CoverBackdropCache;
use crate::render::widgets::{
    build_right_widget_cycle, domain_page_of_alert, paint_right_alert_page,
    paint_right_backdrop_cal, paint_right_charging, paint_right_efficiency, paint_right_health,
    paint_right_media, paint_right_page_dots, paint_right_performance,
};
use crate::types::{DomainAlert, HeroValue, HudHazardAlert, RenderSnapshot, RenderSummary};

const HIDDEN_RECLAIM_MS: u64 = 10_000;
const DOTS_SHOW_MS: u64 = 5_000;
const DOTS_FADE_START_MS: u64 = 4_000;

/// Keep Phase N3 renderer crates linked and verified by `cargo check`/`clippy`.
pub fn renderer_crate_probe() -> bool {
    let _font_cfg = fontdue::FontSettings::default();
    let _jpeg_opts = zune_jpeg::zune_core::options::DecoderOptions::default();
    let _png_ct = png::ColorType::Rgba;
    let _deflate = flate2::Compression::default();
    true
}

/// Managed RGBA software layer paired with a `ClusterRenderClient` image layer handle.
struct ManagedLayer {
    name: &'static str,
    target: &'static str,
    klass: &'static str,
    z: i32,
    preload: bool,
    preload_active: bool,
    last_contend: bool,
    rect: LayerRect,
    visible: bool,
    ref_id: Option<u32>,
    canvas: Option<Canvas>,
    prev_buf: Option<Vec<u8>>,
    last_key: String,
    hidden_since_ms: Option<u64>,
    has_uploaded: bool,
}

impl ManagedLayer {
    fn new(
        name: &'static str,
        target: &'static str,
        klass: &'static str,
        z: i32,
        rect: LayerRect,
        preload: bool,
    ) -> Self {
        Self {
            name,
            target,
            klass,
            z,
            preload,
            preload_active: preload,
            last_contend: false,
            rect,
            visible: false,
            ref_id: None,
            canvas: None,
            prev_buf: None,
            last_key: String::new(),
            hidden_since_ms: None,
            has_uploaded: false,
        }
    }

    fn ensure_canvas(&mut self, w: u32, h: u32) -> &mut Canvas {
        let recreate = self
            .canvas
            .as_ref()
            .is_none_or(|c| c.w != w || c.h != h);
        if recreate {
            self.canvas = Some(Canvas::new(w, h));
            self.prev_buf = None;
            self.has_uploaded = false;
        }
        self.canvas.as_mut().unwrap()
    }

    fn hide(
        &mut self,
        client: &mut ClusterRenderClient,
        headless: bool,
        now_ms: u64,
        keep_preload: bool,
    ) {
        let want_preload = self.preload && keep_preload;
        let preload_changed = self.preload && (self.preload_active != want_preload);
        if self.visible || preload_changed {
            let was_visible = self.visible;
            self.visible = false;
            self.preload_active = want_preload;
            if was_visible {
                self.hidden_since_ms = Some(now_ms);
            }
            if !headless {
                if let Some(id) = self.ref_id {
                    let patch = LayerPatch {
                        visible: Some(false),
                        preload: if self.preload {
                            Some(want_preload)
                        } else {
                            None
                        },
                        ..Default::default()
                    };
                    client.set_layer(id, &patch);
                }
            }
        }
        if !headless {
            if let Some(since) = self.hidden_since_ms {
                if now_ms.saturating_sub(since) >= HIDDEN_RECLAIM_MS {
                    self.canvas = None;
                    self.prev_buf = None;
                    self.last_key.clear();
                    self.has_uploaded = false;
                }
            }
        }
    }

    fn show_and_upload(
        &mut self,
        client: &mut ClusterRenderClient,
        headless: bool,
        rect: LayerRect,
        contend: bool,
        dirty_key: &str,
        paint_fn: impl FnOnce(&mut Canvas),
    ) {
        let size_changed = self.rect.w != rect.w || self.rect.h != rect.h;
        let pos_changed = self.rect.x != rect.x || self.rect.y != rect.y;
        let contend_changed = self.last_contend != contend;
        let preload_restore = self.preload && !self.preload_active;
        self.rect = rect;
        self.hidden_since_ms = None;

        if !headless && size_changed {
            if let Some(old_id) = self.ref_id.take() {
                client.drop_ref(old_id);
            }
            self.prev_buf = None;
            self.has_uploaded = false;
        }

        let need_repaint =
            self.canvas.is_none() || size_changed || self.last_key != dirty_key || !self.has_uploaded;

        if !headless && self.ref_id.is_none() {
            let id = client.image(ImageLayerOpts {
                target: self.target.to_string(),
                klass: self.klass.to_string(),
                z: self.z,
                x: rect.x,
                y: rect.y,
                w: rect.w,
                h: rect.h,
                iw: rect.w,
                ih: rect.h,
                visible: true,
                contend,
                preload: self.preload,
                yield_slot: None,
            });
            self.ref_id = Some(id);
            self.visible = true;
            self.last_contend = contend;
            self.preload_active = self.preload;
        } else if !headless {
            if let Some(id) = self.ref_id {
                if !self.visible || pos_changed || contend_changed || preload_restore {
                    let patch = LayerPatch {
                        x: if pos_changed { Some(rect.x) } else { None },
                        y: if pos_changed { Some(rect.y) } else { None },
                        visible: if !self.visible { Some(true) } else { None },
                        contend: if !self.visible || contend_changed {
                            Some(contend)
                        } else {
                            None
                        },
                        preload: if preload_restore { Some(true) } else { None },
                        ..Default::default()
                    };
                    client.set_layer(id, &patch);
                    self.visible = true;
                    self.last_contend = contend;
                    if preload_restore {
                        self.preload_active = true;
                    }
                }
            }
        } else {
            self.visible = true;
            self.last_contend = contend;
            self.preload_active = self.preload;
        }

        if need_repaint {
            let cv = self.ensure_canvas(rect.w, rect.h);
            paint_fn(cv);
            self.last_key.clear();
            self.last_key.push_str(dirty_key);

            if !headless {
                if let (Some(id), Some(cv)) = (self.ref_id, self.canvas.as_ref()) {
                    let full_rect = DirtyRect {
                        x: 0,
                        y: 0,
                        w: rect.w as u16,
                        h: rect.h as u16,
                    };
                    let upload_rects = if self.has_uploaded {
                        if let Some(prev) = self.prev_buf.as_ref() {
                            if prev.len() == cv.data.len() {
                                let rects =
                                    diff_rects(Some(prev), &cv.data, rect.w, rect.h, 0, rect.h, 8);
                                let total_area = (rect.w as u64) * (rect.h as u64);
                                let dirty_area: u64 = rects
                                    .iter()
                                    .map(|r| (r.w as u64) * (r.h as u64))
                                    .sum();
                                if rects.is_empty() {
                                    Vec::new()
                                } else if dirty_area * 100 > total_area * 72 {
                                    vec![full_rect]
                                } else {
                                    rects
                                }
                            } else {
                                vec![full_rect]
                            }
                        } else {
                            vec![full_rect]
                        }
                    } else {
                        vec![full_rect]
                    };

                    if !upload_rects.is_empty() {
                        if upload_rects.len() == 1 && upload_rects[0] == full_rect {
                            client.pixels(id, &upload_rects, &cv.data);
                        } else {
                            let packed = pack_rects(&cv.data, rect.w, &upload_rects);
                            client.pixels(id, &upload_rects, &packed);
                        }
                    }
                    match self.prev_buf.as_mut() {
                        Some(prev) if prev.len() == cv.data.len() => {
                            prev.copy_from_slice(&cv.data);
                        }
                        _ => {
                            self.prev_buf = Some(cv.data.clone());
                        }
                    }
                    self.has_uploaded = true;
                }
            } else {
                self.has_uploaded = true;
            }
        }
    }
}

/// GPU-accelerated shader layer for `brake_rail` (plus CPU mirror canvas for headless tests).
struct BrakeRailGpu {
    effect_ref: Option<u32>,
    rect: LayerRect,
    visible: bool,
    last_bar: [f32; 4],
    last_thresh: [f32; 2],
    cpu_mirror: Option<Canvas>,
}

impl BrakeRailGpu {
    fn new() -> Self {
        Self {
            effect_ref: None,
            rect: BRAKE_RAIL_BASE,
            visible: false,
            last_bar: [-1.0; 4],
            last_thresh: [-1.0; 2],
            cpu_mirror: None,
        }
    }

    fn hide(&mut self, client: &mut ClusterRenderClient, headless: bool) {
        if self.visible {
            self.visible = false;
            if !headless {
                if let Some(id) = self.effect_ref {
                    client.set_layer(
                        id,
                        &LayerPatch {
                            visible: Some(false),
                            ..Default::default()
                        },
                    );
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn update(
        &mut self,
        client: &mut ClusterRenderClient,
        fonts: &mut FontEngine,
        headless: bool,
        rect: LayerRect,
        span_w: u32,
        fg: f32,
        brake_lit: u32,
        ice_charge_lit: u32,
        abs_active: bool,
        show_num: bool,
        brake_bar: Option<f32>,
        ice_charge_kw: f32,
    ) -> (u32, u32) {
        let (u_bar, u_thresh, eff_lit, chg_lit) =
            brake_rail_uniforms(span_w, fg, brake_lit, ice_charge_lit);
        let pos_changed = self.rect.x != rect.x || self.rect.y != rect.y;
        self.rect = rect;

        if !headless {
            if self.effect_ref.is_none() {
                let id = client.effect(EffectLayerOpts {
                    target: "panel".to_string(),
                    klass: "overlay".to_string(),
                    z: 20,
                    x: rect.x,
                    y: rect.y,
                    w: rect.w,
                    h: rect.h,
                    visible: true,
                    contend: true,
                    preload: false,
                    fs: BRAKE_RAIL_FS.to_string(),
                    vs: None,
                });
                self.effect_ref = Some(id);
                self.visible = true;
                self.last_bar = [-1.0; 4];
                self.last_thresh = [-1.0; 2];
            } else if let Some(id) = self.effect_ref {
                if !self.visible || pos_changed {
                    client.set_layer(
                        id,
                        &LayerPatch {
                            x: if pos_changed { Some(rect.x) } else { None },
                            y: if pos_changed { Some(rect.y) } else { None },
                            visible: if !self.visible { Some(true) } else { None },
                            ..Default::default()
                        },
                    );
                    self.visible = true;
                }
            }
            if let Some(id) = self.effect_ref {
                if self.last_bar != u_bar {
                    client.uniform(id, "u_bar", &u_bar);
                    self.last_bar = u_bar;
                }
                if self.last_thresh != u_thresh {
                    client.uniform(id, "u_thresh", &u_thresh);
                    self.last_thresh = u_thresh;
                }
            }
        } else {
            self.visible = true;
            let cv = self
                .cpu_mirror
                .get_or_insert_with(|| Canvas::new(rect.w, rect.h));
            if cv.w != rect.w || cv.h != rect.h {
                *cv = Canvas::new(rect.w, rect.h);
            }
            paint_brake_rail(
                cv,
                fonts,
                fg,
                eff_lit,
                abs_active,
                show_num,
                brake_bar,
                ice_charge_kw,
                chg_lit,
                span_w,
            );
        }

        (eff_lit, chg_lit)
    }
}

/// GPU alpha-fade shader layer for Right-Wing BC page dots (plus CPU mirror for headless tests).
struct RightDotsGpu {
    asset_ref: Option<u32>,
    effect_ref: Option<u32>,
    anim_id: Option<u32>,
    rect: LayerRect,
    visible: bool,
    last_key: String,
    cpu_mirror: Option<Canvas>,
}

impl RightDotsGpu {
    fn new() -> Self {
        Self {
            asset_ref: None,
            effect_ref: None,
            anim_id: None,
            rect: LayerRect {
                x: RIGHT_WIDGET_BASE.x + 112,
                y: RIGHT_WIDGET_BASE.y + 494,
                w: RIGHT_DOTS_W,
                h: RIGHT_DOTS_H,
            },
            visible: false,
            last_key: String::new(),
            cpu_mirror: None,
        }
    }

    fn hide(&mut self, client: &mut ClusterRenderClient, headless: bool) {
        if self.visible {
            self.visible = false;
            if !headless {
                if let (Some(eff), Some(aid)) = (self.effect_ref, self.anim_id.take()) {
                    client.stop_anim(eff, aid);
                }
                if let Some(eff) = self.effect_ref {
                    client.set_layer(
                        eff,
                        &LayerPatch {
                            visible: Some(false),
                            ..Default::default()
                        },
                    );
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn update(
        &mut self,
        client: &mut ClusterRenderClient,
        headless: bool,
        rect: LayerRect,
        cycle: &[String],
        active_idx: usize,
        alerts_by_page: &BTreeMap<String, DomainAlert>,
        page_changed: bool,
        elapsed_since_change_ms: u64,
    ) {
        if cycle.len() <= 1 || elapsed_since_change_ms >= DOTS_SHOW_MS {
            self.hide(client, headless);
            return;
        }
        let alpha = if elapsed_since_change_ms <= DOTS_FADE_START_MS {
            1.0
        } else {
            1.0 - ((elapsed_since_change_ms - DOTS_FADE_START_MS) as f32
                / (DOTS_SHOW_MS - DOTS_FADE_START_MS) as f32)
        }
        .clamp(0.0, 1.0);

        let pos_changed = self.rect.x != rect.x || self.rect.y != rect.y;
        self.rect = rect;
        let key = format!(
            "{}|{}|{}",
            cycle.join(","),
            active_idx,
            alerts_by_page
                .iter()
                .map(|(k, a)| format!("{k}:{}", a.severity))
                .collect::<Vec<_>>()
                .join(",")
        );

        let cv = self
            .cpu_mirror
            .get_or_insert_with(|| Canvas::new(RIGHT_DOTS_W, RIGHT_DOTS_H));
        if self.last_key != key || headless {
            let paint_alpha = if headless { alpha } else { 1.0 };
            paint_right_page_dots(cv, cycle, active_idx, paint_alpha, alerts_by_page);
        }

        if !headless {
            if self.asset_ref.is_none() {
                let aid = client.asset(AssetOpts {
                    target: "panel".to_string(),
                    format: "rgba8".to_string(),
                    w: RIGHT_DOTS_W,
                    h: RIGHT_DOTS_H,
                    sampling: "nearest".to_string(),
                    wrap: "clamp".to_string(),
                    is_font_atlas: false,
                });
                let eid = client.effect(EffectLayerOpts {
                    target: "panel".to_string(),
                    klass: "overlay".to_string(),
                    z: 26,
                    x: rect.x,
                    y: rect.y,
                    w: RIGHT_DOTS_W,
                    h: RIGHT_DOTS_H,
                    visible: true,
                    contend: true,
                    preload: false,
                    fs: DOTS_FADE_FS.to_string(),
                    vs: None,
                });
                client.bind(eid, "u_tex", aid);
                client.uniform(eid, "u_alpha", &[1.0]);
                self.asset_ref = Some(aid);
                self.effect_ref = Some(eid);
                self.visible = true;
            } else if let Some(eid) = self.effect_ref {
                if !self.visible || pos_changed {
                    client.set_layer(
                        eid,
                        &LayerPatch {
                            x: if pos_changed { Some(rect.x) } else { None },
                            y: if pos_changed { Some(rect.y) } else { None },
                            visible: if !self.visible { Some(true) } else { None },
                            ..Default::default()
                        },
                    );
                    self.visible = true;
                }
            }

            if self.last_key != key {
                if let Some(aid) = self.asset_ref {
                    let full = [DirtyRect {
                        x: 0,
                        y: 0,
                        w: RIGHT_DOTS_W as u16,
                        h: RIGHT_DOTS_H as u16,
                    }];
                    client.pixels(aid, &full, &cv.data);
                }
            }
            if page_changed || self.last_key != key {
                if let Some(eid) = self.effect_ref {
                    if let Some(prev_anim) = self.anim_id.take() {
                        client.stop_anim(eid, prev_anim);
                    }
                    self.anim_id = Some(client.animate(
                        eid,
                        None,
                        "uniform",
                        Some("u_alpha"),
                        "0:1 4000:1 5000:0",
                        false,
                        "ease_out",
                    ));
                }
            }
        } else {
            self.visible = true;
        }
        self.last_key = key;
    }
}

/// Optional GPU text font atlas registered on `cluster-render` when `hello` advertises `text=1`.
struct GpuFontHandle {
    _atlas_ref: u32,
    font_ref: u32,
}

/// Native renderer façade consumed by `main.rs` and Phase N3 integration tests.
pub struct NativeRenderer {
    data_dir: PathBuf,
    conf_dir: PathBuf,
    logger: Arc<DaemonLogger>,
    headless: bool,
    explicitly_closed: bool,
    client: ClusterRenderClient,
    fonts: FontEngine,
    cover_cache: CoverBackdropCache,
    slot_status: SlotConfigStatus,
    gpu_font: Option<GpuFontHandle>,

    // Panel 0x203 software layers
    below_speed: ManagedLayer,
    gear_d: ManagedLayer,
    cabin_temp: ManagedLayer,
    brake_rail_lbl: ManagedLayer,
    corner_left: ManagedLayer,
    corner_right: ManagedLayer,
    hv_soc_gauge: ManagedLayer,
    temp_gauge: ManagedLayer,
    right_widget: ManagedLayer,

    // Panel 0x203 GPU shader layers
    brake_rail: BrakeRailGpu,
    right_dots: RightDotsGpu,

    // Map-Only 0x100 software layers
    map_speed: ManagedLayer,
    map_left: ManagedLayer,
    map_right: ManagedLayer,

    // Approved v9 Adaptive HUD layer
    hud_v9: ManagedLayer,
    last_hud_outcome: Option<HudRenderOutcome>,

    // Right-wing BC cycle & alert-pin state
    bc_initialized: bool,
    bc_base: i64,
    last_bc_step: i64,
    last_right_page: String,
    last_right_page_change_ms: u64,
    last_right_widget_paint_ms: u64,
    prev_was_charging: bool,
    prev_alert_ids_by_page: BTreeMap<String, String>,
    alert_dismissed_by_page: BTreeMap<String, String>,

    // BEV session peak tracking
    ev_peak_kw: f32,
    ev_peak_regen_kw: f32,

    last_summary: RenderSummary,
}

impl NativeRenderer {
    /// Production constructor used by `main.rs`.
    pub fn new(data_dir: &Path, render_sock: &Path, logger: Arc<DaemonLogger>) -> Self {
        Self::with_options(
            data_dir,
            render_sock,
            Path::new(DEFAULT_CONF_DIR),
            None,
            logger,
            false,
        )
    }

    /// Headless constructor for deterministic offline golden pixel/keepout tests
    /// (renders into in-memory `Canvas` buffers with zero socket I/O).
    pub fn new_headless(data_dir: &Path, logger: Arc<DaemonLogger>) -> Self {
        Self::with_options(
            data_dir,
            Path::new("/dev/null"),
            Path::new("/nonexistent-conf-dir"),
            None,
            logger,
            true,
        )
    }

    /// Configurable constructor for mock Unix socket tests and custom config directories.
    pub fn with_options(
        data_dir: &Path,
        render_sock: &Path,
        conf_dir: &Path,
        explicit_font_dir: Option<&Path>,
        logger: Arc<DaemonLogger>,
        headless: bool,
    ) -> Self {
        let fonts = FontEngine::new(Some(data_dir), explicit_font_dir);
        let slot_status = inspect_cluster_slot_config(conf_dir);
        let client = ClusterRenderClient::new("cluster_plusd", render_sock);
        let font_tag = fonts.source_tag().to_string();

        let summary = RenderSummary {
            ready: headless,
            connected: headless,
            conflict_slot: if slot_status.conflict_slot {
                Some(slot_status.panel_slot.clone())
            } else {
                None
            },
            panel_slot: Some(slot_status.panel_slot.clone()),
            font_tag,
            panel_allowed: slot_status.safe,
            ..Default::default()
        };

        Self {
            data_dir: data_dir.to_path_buf(),
            conf_dir: conf_dir.to_path_buf(),
            logger,
            headless,
            explicitly_closed: false,
            client,
            fonts,
            cover_cache: CoverBackdropCache::new(),
            slot_status,
            gpu_font: None,

            below_speed: ManagedLayer::new(
                "below_speed",
                "panel",
                "overlay",
                22,
                BELOW_SPEED_BASE,
                true,
            ),
            gear_d: ManagedLayer::new("gear_d", "panel", "overlay", 24, GEAR_D_BASE, false),
            cabin_temp: ManagedLayer::new(
                "cabin_temp",
                "panel",
                "overlay",
                24,
                CABIN_TEMP_BASE,
                false,
            ),
            brake_rail_lbl: ManagedLayer::new(
                "brake_rail_lbl",
                "panel",
                "overlay",
                21,
                LayerRect {
                    x: BRAKE_RAIL_BASE.x + 122,
                    y: BRAKE_RAIL_BASE.y,
                    w: BRAKE_RAIL_LBL_W,
                    h: BRAKE_RAIL_LBL_H,
                },
                false,
            ),
            corner_left: ManagedLayer::new(
                "corner_left",
                "panel",
                "overlay",
                22,
                CORNER_LEFT_BASE,
                false,
            ),
            corner_right: ManagedLayer::new(
                "corner_right",
                "panel",
                "overlay",
                22,
                CORNER_RIGHT_BASE,
                false,
            ),
            hv_soc_gauge: ManagedLayer::new(
                "hv_soc_gauge",
                "panel",
                "overlay",
                22,
                HV_SOC_GAUGE_BASE,
                false,
            ),
            temp_gauge: ManagedLayer::new(
                "temp_gauge",
                "panel",
                "overlay",
                22,
                TEMP_GAUGE_BASE,
                false,
            ),
            right_widget: ManagedLayer::new(
                "right_widget",
                "panel",
                "overlay",
                25,
                RIGHT_WIDGET_BASE,
                false,
            ),

            brake_rail: BrakeRailGpu::new(),
            right_dots: RightDotsGpu::new(),

            map_speed: ManagedLayer::new("map_speed", "map", "overlay", 22, MAP_SPEED_RECT, false),
            map_left: ManagedLayer::new("map_left", "map", "overlay", 22, MAP_LEFT_RECT, false),
            map_right: ManagedLayer::new("map_right", "map", "overlay", 22, MAP_RIGHT_RECT, false),

            hud_v9: ManagedLayer::new(
                "hud_v9",
                "hud",
                "overlay",
                30,
                LayerRect {
                    x: HUD_SAFE_X,
                    y: HUD_SAFE_Y,
                    w: HUD_SAFE_W,
                    h: HUD_SAFE_H,
                },
                true,
            ),
            last_hud_outcome: None,

            bc_initialized: false,
            bc_base: 0,
            last_bc_step: 0,
            last_right_page: String::new(),
            last_right_page_change_ms: 0,
            last_right_widget_paint_ms: 0,
            prev_was_charging: false,
            prev_alert_ids_by_page: BTreeMap::new(),
            alert_dismissed_by_page: BTreeMap::new(),

            ev_peak_kw: 0.0,
            ev_peak_regen_kw: 0.0,

            last_summary: summary,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn conf_dir(&self) -> &Path {
        &self.conf_dir
    }

    pub fn client(&self) -> &ClusterRenderClient {
        &self.client
    }

    pub fn client_mut(&mut self) -> &mut ClusterRenderClient {
        &mut self.client
    }

    pub fn fonts_mut(&mut self) -> &mut FontEngine {
        &mut self.fonts
    }

    pub fn cover_cache(&self) -> &CoverBackdropCache {
        &self.cover_cache
    }

    pub fn last_hud_outcome(&self) -> Option<&HudRenderOutcome> {
        self.last_hud_outcome.as_ref()
    }

    /// Inspect a visible layer's rectangle and rendered RGBA canvas (used by golden pixel tests).
    pub fn layer_snapshot(&self, name: &str) -> Option<(LayerRect, &Canvas)> {
        let managed = [
            &self.below_speed,
            &self.gear_d,
            &self.cabin_temp,
            &self.brake_rail_lbl,
            &self.corner_left,
            &self.corner_right,
            &self.hv_soc_gauge,
            &self.temp_gauge,
            &self.right_widget,
            &self.map_speed,
            &self.map_left,
            &self.map_right,
            &self.hud_v9,
        ];
        for l in managed {
            if l.name == name {
                if l.visible {
                    return l.canvas.as_ref().map(|c| (l.rect, c));
                }
                return None;
            }
        }
        if name == "brake_rail" && self.brake_rail.visible {
            return self
                .brake_rail
                .cpu_mirror
                .as_ref()
                .map(|c| (self.brake_rail.rect, c));
        }
        if name == "right_dots" && self.right_dots.visible {
            return self
                .right_dots
                .cpu_mirror
                .as_ref()
                .map(|c| (self.right_dots.rect, c));
        }
        None
    }

    /// Return the names of all currently visible layers.
    pub fn visible_layer_names(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        for l in [
            &self.below_speed,
            &self.gear_d,
            &self.cabin_temp,
            &self.brake_rail_lbl,
            &self.corner_left,
            &self.corner_right,
            &self.hv_soc_gauge,
            &self.temp_gauge,
            &self.right_widget,
            &self.map_speed,
            &self.map_left,
            &self.map_right,
            &self.hud_v9,
        ] {
            if l.visible {
                out.push(l.name);
            }
        }
        if self.brake_rail.visible {
            out.push("brake_rail");
        }
        if self.right_dots.visible {
            out.push("right_dots");
        }
        out
    }

    /// Ensure an R8 font atlas + GPU `font` handle is registered on `cluster-render`
    /// (held until `hello` reports `text == 1`).
    pub fn ensure_gpu_font(&mut self) -> Option<u32> {
        if self.headless {
            return None;
        }
        if let Some(ref h) = self.gpu_font {
            return Some(h.font_ref);
        }
        const GPU_FONT_CHARSET: &str =
            " 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.%+-/:°'";
        let atlas = self
            .fonts
            .build_r8_atlas(FontStyle::Bold, 24, GPU_FONT_CHARSET);
        let atlas_ref = self.client.asset(AssetOpts {
            target: "panel".to_string(),
            format: "r8".to_string(),
            w: u32::from(atlas.w),
            h: u32::from(atlas.h),
            sampling: "bilinear".to_string(),
            wrap: "clamp".to_string(),
            is_font_atlas: true,
        });
        let full = [DirtyRect {
            x: 0,
            y: 0,
            w: atlas.w,
            h: atlas.h,
        }];
        self.client.pixels(atlas_ref, &full, &atlas.pixels);
        let font_ref = self.client.font(FontOpts {
            target: "panel".to_string(),
            asset_ref: atlas_ref,
            line: atlas.line_height,
            glyphs: atlas.glyphs_spec,
            kerning: None,
            sdf: 0,
        });
        self.gpu_font = Some(GpuFontHandle {
            _atlas_ref: atlas_ref,
            font_ref,
        });
        Some(font_ref)
    }

    /// Render one tick of cluster overlays, right-wing widgets, map overlays, and v9 Adaptive HUD.
    pub fn render(
        &mut self,
        snapshot: &RenderSnapshot,
        settings: &Settings,
        now_ms: u64,
    ) -> RenderSummary {
        // 1. Poll socket & ingest cluster-render events
        if !self.headless {
            if !self.explicitly_closed && !self.client.is_connected() {
                let _ = self.client.connect(now_ms);
            }
            self.client.poll(now_ms);
            let events = self.client.take_events();
            for ev in events {
                match ev {
                    RenderEvent::Ready(caps) => {
                        self.logger.info(&format!(
                            "cluster-render ready: backend={} targets={} preload={} text={}",
                            caps.backend, caps.targets_raw, caps.preload, caps.text
                        ));
                        if caps.text && self.gpu_font.is_none() {
                            let _ = self.ensure_gpu_font();
                        }
                    }
                    RenderEvent::Quarantine(reason) => {
                        self.logger
                            .warn(&format!("cluster-render quarantine: {reason}"));
                    }
                    RenderEvent::Refused { op, ref_id, reason } => {
                        self.logger.warn(&format!(
                            "cluster-render refused op={op} ref={ref_id}: {reason}"
                        ));
                    }
                    RenderEvent::Disconnected => {
                        self.logger.warn("cluster-render disconnected; will auto-replay");
                    }
                    _ => {}
                }
            }
        }

        let t = &snapshot.telemetry;
        let p = &snapshot.profile;
        let eff = &snapshot.efficiency;
        let u = &snapshot.units;
        let lang = snapshot.lang.as_str();
        let vt = p.vehicle_type.as_str();

        // Update BEV session peaks
        if let Some(kw) = t.hv_kw.filter(|v| v.is_finite()) {
            if kw > self.ev_peak_kw {
                self.ev_peak_kw = kw;
            }
            if -kw > self.ev_peak_regen_kw {
                self.ev_peak_regen_kw = -kw;
            }
        }

        let theme = cluster_theme_palette(&t.drive_mode, vt);
        let hb = build_hero_bundle(t, eff, p, u, lang, theme);

        let in_normal_d = t.stage.as_deref() == Some("D")
            && t.program.as_deref().unwrap_or("D") == "D"
            && t.gear.is_some();
        let gear_digit = t.gear.map(|g| g.to_string()).unwrap_or_default();
        let gear_str = match (t.stage.as_deref(), t.program.as_deref(), t.gear) {
            (Some("D"), Some("S"), Some(g)) => format!("S{g}"),
            (Some("D"), Some("M"), Some(g)) => format!("M{g}"),
            (Some("D"), _, Some(g)) => format!("D{g}"),
            (Some(s), _, _) => s.to_string(),
            _ => String::new(),
        };

        let is_charging = t.charging.active;
        let sleep_yield = t.sleep_active;
        let phone_call_yield =
            settings.cluster_call_yield && (t.call_active || t.call_hold_active);
        let show_panel = settings.cluster_slot_mode == "panel_only"
            && self.slot_status.safe
            && !sleep_yield;
        let show_map = settings.cluster_slot_mode == "map_only" && !sleep_yield;

        // On live sockets, wait for the server's `hello` capability reply before creating
        // layers so `preload`, `text`, and target dimensions (e.g. F-Series 480x240 HUD)
        // are known on the very first create message without spurious drops.
        if !self.headless && !self.client.is_ready() {
            let summary = RenderSummary {
                ready: false,
                connected: self.client.is_connected(),
                conflict_slot: if self.slot_status.conflict_slot {
                    Some(self.slot_status.panel_slot.clone())
                } else {
                    None
                },
                panel_slot: Some(self.slot_status.panel_slot.clone()),
                hero: HeroValue {
                    value: hb.hero.value,
                    unit: hb.hero.unit,
                },
                sub_text: hb.sub_text,
                in_normal_d,
                is_charging,
                show_map_overlay: show_map,
                font_tag: self.fonts.source_tag().to_string(),
                sleep_yield,
                phone_call_yield,
                panel_allowed: self.slot_status.safe,
                ..Default::default()
            };
            self.last_summary = summary.clone();
            return summary;
        }

        let m_cluster_safe = match settings.cluster_layout.as_str() {
            "m_compat" => true,
            "standard" => false,
            _ => t.mdrive_active,
        };

        // Brake / ICE-charge rail quantities
        let fg = t.friction_g.max(0.0);
        let brake_lit = if fg > 0.02 {
            ((fg / 0.55) * 20.0).round().clamp(1.0, 20.0) as u32
        } else if t.brake_hold {
            1
        } else {
            0
        };
        let ice_charge_kw = if p.engine_on && vt == "phev" {
            t.charge_kw
                .filter(|v| v.is_finite() && *v > 0.3)
                .or_else(|| {
                    t.hv_kw
                        .filter(|v| v.is_finite() && *v < -0.5)
                        .map(|v| -v)
                })
                .unwrap_or(0.0)
        } else {
            0.0
        };
        let ice_charge_lit = if settings.ice_charge_bar && ice_charge_kw >= 0.5 {
            ((ice_charge_kw / ICE_CHARGE_MAX_KW) * 20.0)
                .round()
                .clamp(1.0, 20.0) as u32
        } else {
            0
        };

        // Merge live + preview domain alerts by page
        let mut active_alerts_by_page: BTreeMap<String, DomainAlert> = BTreeMap::new();
        if settings.alerts_enabled {
            for (k, a) in &p.alerts_by_page {
                active_alerts_by_page.insert(k.clone(), a.clone());
            }
            for a in &p.alerts {
                let dom = domain_page_of_alert(a).to_string();
                active_alerts_by_page.entry(dom).or_insert_with(|| a.clone());
            }
        }
        for pa in &snapshot.preview_alerts {
            let dom = domain_page_of_alert(pa).to_string();
            active_alerts_by_page.insert(dom, pa.clone());
        }

        // Track stationary position guide
        let guide_active =
            !snapshot.position_guide.is_empty() && t.speed_kmh.unwrap_or(0.0) <= 1.0;
        let guide = if guide_active {
            snapshot.position_guide.as_str()
        } else {
            ""
        };

        // 2. Render 0x203 Panel Overlays (or hide all when map_only / off / sleeping / blocked)
        let mut right_widget_page_out: Option<String> = None;
        let mut alert_dismissed_out = false;

        if show_panel {
            let nx = settings.cluster_nudge_x;
            let ny = settings.cluster_nudge_y;

            // 2a. Below-Speed (with Sport+ACC relocation)
            let sport_acc = t.drive_mode.eq_ignore_ascii_case("sport") && t.acc_display_active;
            let show_l1 = settings.below_speed_line1 != "off";
            let show_l2 = settings.below_speed_line2 != "off";
            let show_gear_below = settings.gear_display == "below_speed" && !gear_str.is_empty();
            if show_l1 || show_l2 || show_gear_below || guide == "cluster" {
                let base = if sport_acc {
                    BELOW_SPEED_SPORT_ACC_BASE
                } else {
                    BELOW_SPEED_BASE
                };
                let rect = LayerRect {
                    x: base.x + nx,
                    y: base.y + ny,
                    w: base.w,
                    h: base.h,
                };
                let reserve_gear = settings.gear_display == "below_speed";
                let hero_rx = if reserve_gear { 154.0 } else { 196.0 };
                let key = format!(
                    "bs|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
                    hb.hero.value,
                    hb.hero.unit,
                    hb.hero.bolt,
                    hb.sub_text,
                    hb.sub_bolt,
                    gear_str,
                    reserve_gear,
                    show_l1,
                    show_l2,
                    theme.is_crimson,
                    t.warmup.phase,
                    t.warmup.label,
                    guide == "cluster"
                );
                let g_draw = if show_gear_below {
                    gear_str.as_str()
                } else {
                    ""
                };
                self.below_speed.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_below_speed(
                            cv,
                            &mut self.fonts,
                            &hb,
                            g_draw,
                            reserve_gear,
                            hero_rx,
                            show_l1,
                            show_l2,
                            Some(&t.warmup),
                        );
                        if guide == "cluster" {
                            draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                        }
                    },
                );
            } else {
                self.below_speed
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2b. Gear next to stock D (strictly respecting gear_digit_x calibration & phone yield)
            let show_gear_d = !phone_call_yield
                && settings.gear_display == "next_to_d"
                && !t.bmw_showing_gear
                && (in_normal_d || guide == "gear_d");
            if show_gear_d {
                let digit = if in_normal_d {
                    gear_digit.as_str()
                } else {
                    "4"
                };
                let gx = settings.gear_digit_x.clamp(1429, 1463) + nx;
                let rect = LayerRect {
                    x: gx,
                    y: GEAR_D_BASE.y + ny,
                    w: GEAR_D_BASE.w,
                    h: GEAR_D_BASE.h,
                };
                let key = format!("gd|{digit}|{}", guide == "gear_d");
                self.gear_d.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_gear_next_to_d(cv, &mut self.fonts, digit);
                        if guide == "gear_d" {
                            draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                        }
                    },
                );
            } else {
                self.gear_d
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2c. Cabin Temp (3-pocket adaptive X)
            if !phone_call_yield
                && settings.cabin_temp_display
                && t.cabin_temp_c.is_some_and(f32::is_finite)
            {
                let cabin_c = t.cabin_temp_c.unwrap_or(21.0);
                let cx = resolve_cabin_temp_x(vt, &u.car_temp_unit, &u.temp_unit, m_cluster_safe);
                let rect = LayerRect {
                    x: cx + nx,
                    y: CABIN_TEMP_BASE.y + ny,
                    w: CABIN_TEMP_BASE.w,
                    h: CABIN_TEMP_BASE.h,
                };
                let key = format!(
                    "ct|{:.1}|{}|{}|{}|{}",
                    cabin_c,
                    t.cabin_hvac_mode.as_deref().unwrap_or(""),
                    u.temp_unit,
                    lang,
                    guide == "cluster"
                );
                self.cabin_temp.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_cabin_temp(
                            cv,
                            &mut self.fonts,
                            cabin_c,
                            u,
                            t.cabin_hvac_mode.as_deref(),
                            lang,
                        );
                        if guide == "cluster" {
                            draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                        }
                    },
                );
            } else {
                self.cabin_temp
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2d. Brake / ICE-Charge Rail (GPU shader + label image layer)
            let brake_mode = resolve_brake_indicator_mode(&settings.brake_indicator, vt);
            let brake_enabled = brake_mode != "off" && !phone_call_yield;
            let show_brake_num = brake_mode == "bar_num";
            let rail_has_activity = brake_enabled
                && (brake_lit > 0 || t.abs_active || ice_charge_lit > 0 || guide == "cluster");
            if rail_has_activity {
                let is_ice_rail = vt == "ice" || m_cluster_safe;
                let base = if is_ice_rail {
                    BRAKE_RAIL_ICE_BASE
                } else {
                    BRAKE_RAIL_BASE
                };
                let span_w = if is_ice_rail {
                    BRAKE_RAIL_ICE_ACTIVE_W
                } else {
                    BRAKE_RAIL_BASE.w
                };
                let rect = LayerRect {
                    x: base.x + nx,
                    y: base.y + ny,
                    w: base.w,
                    h: base.h,
                };
                let (eff_lit, chg_lit) = self.brake_rail.update(
                    &mut self.client,
                    &mut self.fonts,
                    self.headless,
                    rect,
                    span_w,
                    fg,
                    brake_lit,
                    ice_charge_lit,
                    t.abs_active,
                    show_brake_num,
                    t.brake_bar,
                    ice_charge_kw,
                );
                if show_brake_num && !self.headless && (eff_lit > 0 || t.abs_active || chg_lit > 0)
                {
                    let lbl_rect = LayerRect {
                        x: rect.x + (span_w as i32 - BRAKE_RAIL_LBL_W as i32).max(0),
                        y: rect.y,
                        w: BRAKE_RAIL_LBL_W,
                        h: BRAKE_RAIL_LBL_H,
                    };
                    let key = format!(
                        "brl|{:.2}|{}|{}|{:.1}|{:.1}|{}",
                        fg,
                        eff_lit,
                        t.abs_active,
                        t.brake_bar.unwrap_or(-1.0),
                        ice_charge_kw,
                        chg_lit
                    );
                    self.brake_rail_lbl.show_and_upload(
                        &mut self.client,
                        self.headless,
                        lbl_rect,
                        true,
                        &key,
                        |cv| {
                            paint_brake_rail_label(
                                cv,
                                &mut self.fonts,
                                fg,
                                eff_lit,
                                t.abs_active,
                                t.brake_bar,
                                ice_charge_kw,
                                chg_lit,
                            );
                        },
                    );
                } else {
                    self.brake_rail_lbl
                        .hide(&mut self.client, self.headless, now_ms, false);
                }
            } else {
                self.brake_rail.hide(&mut self.client, self.headless);
                self.brake_rail_lbl
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2e. Temp Gauge Overlay
            let temp_gauge_mode = resolve_temp_gauge_mode(&settings.temp_gauge_overlay, vt);
            let show_temp_gauge = temp_gauge_mode != "off"
                && !m_cluster_safe
                && ((temp_gauge_mode == "batt" && t.batt_temp_c.is_some())
                    || (temp_gauge_mode == "oil" && t.oil_temp_c.is_some())
                    || (temp_gauge_mode == "coolant" && t.coolant_temp_c.is_some()));
            if show_temp_gauge {
                let rect = LayerRect {
                    x: TEMP_GAUGE_BASE.x + nx,
                    y: TEMP_GAUGE_BASE.y + ny,
                    w: TEMP_GAUGE_BASE.w,
                    h: TEMP_GAUGE_BASE.h,
                };
                let key = format!(
                    "tg|{temp_gauge_mode}|{:.1}|{:.1}|{:.1}|{}|{}",
                    t.batt_temp_c.unwrap_or(-99.0),
                    t.oil_temp_c.unwrap_or(-99.0),
                    t.coolant_temp_c.unwrap_or(-99.0),
                    u.temp_unit,
                    lang
                );
                self.temp_gauge.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_temp_gauge(
                            cv,
                            &mut self.fonts,
                            t,
                            u,
                            temp_gauge_mode,
                            settings,
                            lang,
                        );
                    },
                );
            } else {
                self.temp_gauge
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2f. HV SOC Gauge Overlay
            let show_hv_soc = settings.hv_soc_gauge
                && vt != "ice"
                && !m_cluster_safe
                && !show_temp_gauge
                && t.soc.is_some_and(f32::is_finite);
            if show_hv_soc {
                let soc = t.soc.unwrap_or(0.0);
                let base = if vt == "bev" {
                    HV_SOC_GAUGE_BEV_BASE
                } else {
                    HV_SOC_GAUGE_BASE
                };
                let rect = LayerRect {
                    x: base.x + nx,
                    y: base.y + ny,
                    w: base.w,
                    h: base.h,
                };
                let key = format!("soc|{:.0}|{lang}", soc.round());
                self.hv_soc_gauge.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_hv_soc_gauge(cv, &mut self.fonts, soc, lang);
                    },
                );
            } else {
                self.hv_soc_gauge
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2g. Corner Left
            let cl_mode =
                resolve_corner_left_mode(&settings.corner_left_display, p, t, temp_gauge_mode);
            if cl_mode != "off" {
                let rect = LayerRect {
                    x: CORNER_LEFT_BASE.x + nx,
                    y: CORNER_LEFT_BASE.y + ny,
                    w: CORNER_LEFT_BASE.w,
                    h: CORNER_LEFT_BASE.h,
                };
                let key = format!(
                    "cl|{cl_mode}|{:.0}|{:.0}|{:.0}|{:.0}|{:.1}|{}|{}",
                    t.oil_temp_c.unwrap_or(-99.0),
                    t.coolant_temp_c.unwrap_or(-99.0),
                    t.gearbox_oil_c.unwrap_or(-99.0),
                    t.soc_12v.unwrap_or(-99.0),
                    t.v12.unwrap_or(-99.0),
                    u.temp_unit,
                    lang
                );
                self.corner_left.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_corner_left(cv, &mut self.fonts, t, u, cl_mode, settings, lang);
                    },
                );
            } else {
                self.corner_left
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2h. Corner Right (upper half py < 33 stays transparent!)
            let cr_mode =
                resolve_corner_right_mode(&settings.corner_right_display, p, t, show_hv_soc);
            if cr_mode != "off" {
                let rect = LayerRect {
                    x: CORNER_RIGHT_BASE.x + nx,
                    y: CORNER_RIGHT_BASE.y + ny,
                    w: CORNER_RIGHT_BASE.w,
                    h: CORNER_RIGHT_BASE.h,
                };
                let key = format!(
                    "cr|{cr_mode}|{:.0}|{:.0}|{:.0}|{:.0}|{:.0}|{:.1}|{:.0}|{:.0}|{}|{}",
                    t.soc_12v.unwrap_or(-99.0),
                    t.batt_temp_c.unwrap_or(-99.0),
                    t.hv_volts.unwrap_or(-99.0),
                    t.oil_temp_c.unwrap_or(-99.0),
                    t.gearbox_oil_c.unwrap_or(-99.0),
                    t.v12.unwrap_or(-99.0),
                    t.iat_c.unwrap_or(-99.0),
                    t.soc.unwrap_or(-99.0),
                    u.temp_unit,
                    lang
                );
                self.corner_right.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    true,
                    &key,
                    |cv| {
                        paint_corner_right(cv, &mut self.fonts, t, u, cr_mode, lang, settings);
                    },
                );
            } else {
                self.corner_right
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            // 2i. Right-Wing BC Widget + Charging + Per-Domain Alert Pins + Backdrop Cal + Dots
            let (rw_page, rw_dismissed) = self.render_right_wing(
                snapshot,
                settings,
                &active_alerts_by_page,
                theme,
                phone_call_yield,
                nx,
                ny,
                now_ms,
            );
            right_widget_page_out = rw_page;
            alert_dismissed_out = rw_dismissed;
        } else {
            // Clear `preload: 0` when sleeping or panel disabled so RAMSES unloads the scene.
            self.below_speed
                .hide(&mut self.client, self.headless, now_ms, false);
            self.gear_d
                .hide(&mut self.client, self.headless, now_ms, false);
            self.cabin_temp
                .hide(&mut self.client, self.headless, now_ms, false);
            self.brake_rail.hide(&mut self.client, self.headless);
            self.brake_rail_lbl
                .hide(&mut self.client, self.headless, now_ms, false);
            self.corner_left
                .hide(&mut self.client, self.headless, now_ms, false);
            self.corner_right
                .hide(&mut self.client, self.headless, now_ms, false);
            self.hv_soc_gauge
                .hide(&mut self.client, self.headless, now_ms, false);
            self.temp_gauge
                .hide(&mut self.client, self.headless, now_ms, false);
            self.right_widget
                .hide(&mut self.client, self.headless, now_ms, false);
            self.right_dots.hide(&mut self.client, self.headless);
        }

        // 3. Render 0x100 Map-Only Overlays (strict >= 310px center corridor; map_speed stays
        //    hidden on 0x100 since x=16 sits behind BMW's left speed bezel and 0x100 is shared
        //    with waze-on-cluster, matching overlay_renderer.js:3149-3151).
        self.map_speed
            .hide(&mut self.client, self.headless, now_ms, false);
        if show_map {
            let ml_mode = if settings.map_left_display == "auto" {
                resolve_corner_left_mode("auto", p, t, "off")
            } else {
                settings.map_left_display.as_str()
            };
            if ml_mode != "off" || guide == "map_left" {
                let rect = LayerRect {
                    x: (MAP_LEFT_RECT.x + settings.map_left_x).clamp(0, 1088 - MAP_LEFT_RECT.w as i32),
                    y: (MAP_LEFT_RECT.y + settings.map_left_y).clamp(0, 480 - MAP_LEFT_RECT.h as i32),
                    w: MAP_LEFT_RECT.w,
                    h: MAP_LEFT_RECT.h,
                };
                let key = format!(
                    "ml|{ml_mode}|{:.0}|{:.0}|{:.0}|{:.0}|{}|{}|{}",
                    t.oil_temp_c.unwrap_or(-99.0),
                    t.coolant_temp_c.unwrap_or(-99.0),
                    t.gearbox_oil_c.unwrap_or(-99.0),
                    t.soc.unwrap_or(-99.0),
                    hb.hero.value,
                    lang,
                    guide == "map_left"
                );
                self.map_left.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    false,
                    &key,
                    |cv| {
                        paint_map_left(cv, &mut self.fonts, t, u, ml_mode, settings, lang, &hb);
                        if guide == "map_left" {
                            draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                        }
                    },
                );
            } else {
                self.map_left
                    .hide(&mut self.client, self.headless, now_ms, false);
            }

            let mr_mode = if settings.map_right_display == "auto" {
                resolve_corner_right_mode("auto", p, t, false)
            } else {
                settings.map_right_display.as_str()
            };
            let mr_brake = resolve_brake_indicator_mode(&settings.map_right_brake, vt);
            let show_mr_brake = mr_brake != "off";
            let show_mr_brake_num = mr_brake == "bar_num";
            let map_alert = active_alerts_by_page.values().next();
            let mr_gear = if settings.map_right_gear {
                gear_str.as_str()
            } else {
                ""
            };
            if mr_mode != "off" || !mr_gear.is_empty() || show_mr_brake || guide == "map_right" {
                let rect = LayerRect {
                    x: (MAP_RIGHT_RECT.x + settings.map_right_x)
                        .clamp(0, 1088 - MAP_RIGHT_RECT.w as i32),
                    y: (MAP_RIGHT_RECT.y + settings.map_right_y)
                        .clamp(0, 480 - MAP_RIGHT_RECT.h as i32),
                    w: MAP_RIGHT_RECT.w,
                    h: MAP_RIGHT_RECT.h,
                };
                let key = format!(
                    "mr|{mr_gear}|{mr_mode}|{show_mr_brake}|{show_mr_brake_num}|{:.2}|{brake_lit}|{}|{:.1}|{}|{}|{}",
                    fg,
                    t.abs_active,
                    ice_charge_kw,
                    map_alert.map_or("", |a| a.id.as_str()),
                    lang,
                    guide == "map_right"
                );
                self.map_right.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rect,
                    false,
                    &key,
                    |cv| {
                        paint_map_right(
                            cv,
                            &mut self.fonts,
                            mr_gear,
                            t,
                            u,
                            mr_mode,
                            show_mr_brake,
                            show_mr_brake_num,
                            fg,
                            brake_lit,
                            t.abs_active,
                            map_alert,
                            ice_charge_kw,
                            lang,
                            settings,
                            if snapshot.alert_preview_rem_sec > 0 {
                                "PREVIEW"
                            } else {
                                ""
                            },
                        );
                        if guide == "map_right" {
                            draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                        }
                    },
                );
            } else {
                self.map_right
                    .hide(&mut self.client, self.headless, now_ms, false);
            }
        } else {
            self.map_left
                .hide(&mut self.client, self.headless, now_ms, false);
            self.map_right
                .hide(&mut self.client, self.headless, now_ms, false);
        }

        // 4. Render Approved v9 Adaptive HUD (G30 800x480 or F-Series 480x240)
        let (hud_yielded_to_nav, hud_yield_reason, show_own_hud_nav, show_hud_alert, hud_alert_title) =
            self.render_hud_v9(snapshot, settings, ice_charge_kw, guide == "hud", now_ms);

        // 5. Build RenderSummary
        let visible_count = self.visible_layer_names().len() as u32;
        let ready = self.headless || self.client.is_ready();
        let connected = self.headless || self.client.is_connected();

        let cap_note = if self.client.budget.cap_kb_per_s > 0 {
            Some(format!(
                "{}KB/s ({})",
                self.client.budget.cap_kb_per_s, self.client.budget.reason
            ))
        } else {
            None
        };
        let image_stats_note = Some(format!(
            "full={} part={} kb={} cache_kb={}",
            self.client.stats.full_frames,
            self.client.stats.partial_frames,
            self.client.stats.bytes_sent / 1024,
            self.cover_cache.cached_bytes() / 1024
        ));

        let summary = RenderSummary {
            ready,
            connected,
            conflict_slot: if self.slot_status.conflict_slot {
                Some(self.slot_status.panel_slot.clone())
            } else {
                None
            },
            panel_slot: Some(self.slot_status.panel_slot.clone()),
            hero: HeroValue {
                value: hb.hero.value,
                unit: hb.hero.unit,
            },
            sub_text: hb.sub_text,
            in_normal_d,
            is_charging,
            show_map_overlay: show_map,
            hud_yielded_to_nav,
            hud_yield_reason,
            woc_hud_overlay: t.nav.woc_hud_showing,
            show_hud_alert_card: show_hud_alert,
            hud_nav_alert_title: hud_alert_title,
            show_own_hud_nav,
            right_widget_page: right_widget_page_out,
            alert_dismissed: alert_dismissed_out,
            layer_count: visible_count,
            pixel_bytes_total: self.client.stats.bytes_sent,
            font_tag: self.fonts.source_tag().to_string(),
            refused: self.client.refused.last().cloned(),
            quarantine: if self.client.quarantine.is_empty() {
                None
            } else {
                Some(self.client.quarantine.clone())
            },
            cap_note,
            image_stats_note,
            sleep_yield,
            phone_call_yield,
            panel_allowed: self.slot_status.safe,
        };
        self.last_summary = summary.clone();
        summary
    }

    #[allow(clippy::too_many_arguments)]
    fn render_right_wing(
        &mut self,
        snapshot: &RenderSnapshot,
        settings: &Settings,
        active_alerts_by_page: &BTreeMap<String, DomainAlert>,
        theme: cluster::ClusterThemePalette,
        phone_call_yield: bool,
        nx: i32,
        ny: i32,
        now_ms: u64,
    ) -> (Option<String>, bool) {
        let t = &snapshot.telemetry;
        let p = &snapshot.profile;
        let eff = &snapshot.efficiency;
        let u = &snapshot.units;
        let lang = snapshot.lang.as_str();
        let rw_rect = LayerRect {
            x: RIGHT_WIDGET_BASE.x + nx,
            y: RIGHT_WIDGET_BASE.y + ny,
            w: RIGHT_WIDGET_BASE.w,
            h: RIGHT_WIDGET_BASE.h,
        };
        let dots_rect = LayerRect {
            x: rw_rect.x + 112,
            y: rw_rect.y + 494,
            w: RIGHT_DOTS_W,
            h: RIGHT_DOTS_H,
        };

        // Backdrop Calibrator takes over the right wing immediately when active.
        if snapshot.backdrop_cal.active {
            let cal = &snapshot.backdrop_cal;
            let key = format!(
                "cal|{}|{}|{}|{}|{}|{}",
                cal.curve, cal.point_idx, cal.x, cal.y, cal.step, cal.geometry.rev
            );
            self.right_widget.show_and_upload(
                &mut self.client,
                self.headless,
                rw_rect,
                true,
                &key,
                |cv| {
                    paint_right_backdrop_cal(cv, &mut self.fonts, cal, rw_rect.x, rw_rect.y);
                },
            );
            self.right_dots.hide(&mut self.client, self.headless);
            return (Some("backdrop_cal".to_string()), false);
        }

        if phone_call_yield {
            self.right_widget
                .hide(&mut self.client, self.headless, now_ms, false);
            self.right_dots.hide(&mut self.client, self.headless);
            return (None, false);
        }

        // Prune dismissed alert markers when an alert clears or changes id
        let mut active_alert_flags: BTreeMap<String, bool> = BTreeMap::new();
        for domain in ["tpms", "thermals", "electrical", "brakes"] {
            if let Some(alert) = active_alerts_by_page.get(domain) {
                active_alert_flags.insert(domain.to_string(), true);
                let prev_id = self.prev_alert_ids_by_page.get(domain);
                if prev_id.map(String::as_str) != Some(alert.id.as_str()) {
                    self.alert_dismissed_by_page.remove(domain);
                }
            } else {
                self.alert_dismissed_by_page.remove(domain);
            }
        }

        let enabled = build_right_widget_cycle(settings, t.charging.active, &active_alert_flags);
        if enabled.is_empty() {
            self.right_widget
                .hide(&mut self.client, self.headless, now_ms, false);
            self.right_dots.hide(&mut self.client, self.headless);
            return (Some("off".to_string()), false);
        }

        let mut cycle = enabled;
        cycle.push("off".to_string());
        let bc_step = t.media.bc_step;

        // Initialize BC base to honour startup mode (`last_used` vs `first`)
        if !self.bc_initialized {
            self.bc_initialized = true;
            self.last_bc_step = bc_step;
            let want = if settings.widget_startup_mode == "last_used"
                && !settings.last_right_widget.is_empty()
            {
                settings.last_right_widget.as_str()
            } else {
                cycle[0].as_str()
            };
            let idx = cycle.iter().position(|s| s == want).unwrap_or(0) as i64;
            self.bc_base = bc_step - idx;
        }

        // Detect new BC click while viewing an alert page -> mark that alert dismissed
        let bc_clicked = bc_step != self.last_bc_step;
        if bc_clicked {
            if let Some(dom) = self.last_right_page.strip_prefix("alert:") {
                if let Some(alert) = active_alerts_by_page.get(dom) {
                    self.alert_dismissed_by_page
                        .insert(dom.to_string(), alert.id.clone());
                }
            }
            self.last_bc_step = bc_step;
        }

        // Auto-jump to newly plugged-in Charging page
        if t.charging.active && !self.prev_was_charging {
            if let Some(idx) = cycle.iter().position(|s| s == "charging") {
                self.bc_base = bc_step - idx as i64;
            }
        }
        self.prev_was_charging = t.charging.active;

        // Auto-jump to newly triggered undismissed Alert Pin page
        for domain in ["tpms", "thermals", "electrical", "brakes"] {
            if let Some(alert) = active_alerts_by_page.get(domain) {
                let is_new = self
                    .prev_alert_ids_by_page
                    .get(domain)
                    .map(String::as_str)
                    != Some(alert.id.as_str());
                let dismissed = self
                    .alert_dismissed_by_page
                    .get(domain)
                    .map(String::as_str)
                    == Some(alert.id.as_str());
                if is_new && !dismissed {
                    let target = format!("alert:{domain}");
                    if let Some(idx) = cycle.iter().position(|s| s == &target) {
                        self.bc_base = bc_step - idx as i64;
                    }
                    break;
                }
            }
        }
        self.prev_alert_ids_by_page.clear();
        for (dom, alert) in active_alerts_by_page {
            self.prev_alert_ids_by_page
                .insert(dom.clone(), alert.id.clone());
        }

        let n = cycle.len() as i64;
        let delta = bc_step - self.bc_base;
        let active_idx = (((delta % n) + n) % n) as usize;
        let page = cycle[active_idx].clone();

        let page_changed = page != self.last_right_page;
        if page_changed {
            self.last_right_page = page.clone();
            self.last_right_page_change_ms = now_ms;
        }

        let alert_dismissed = page
            .strip_prefix("alert:")
            .and_then(|dom| self.alert_dismissed_by_page.get(dom))
            .is_some();

        // Update GPU-faded page indicator dots
        let elapsed_dots = now_ms.saturating_sub(self.last_right_page_change_ms);
        self.right_dots.update(
            &mut self.client,
            self.headless,
            dots_rect,
            &cycle,
            active_idx,
            active_alerts_by_page,
            page_changed,
            elapsed_dots,
        );

        if page == "off" {
            self.right_widget
                .hide(&mut self.client, self.headless, now_ms, false);
            return (Some(page), alert_dismissed);
        }

        // Budget congestion throttle when cluster-render caps bandwidth tightly
        let congested = !self.headless
            && self.client.budget.cap_kb_per_s > 0
            && self.client.budget.cap_kb_per_s < 400;
        if congested
            && !page_changed
            && now_ms.saturating_sub(self.last_right_widget_paint_ms) < 500
        {
            return (Some(page), alert_dismissed);
        }
        self.last_right_widget_paint_ms = now_ms;

        if let Some(domain) = page.strip_prefix("alert:") {
            if let Some(alert) = active_alerts_by_page.get(domain) {
                let badge = if snapshot.alert_preview_rem_sec > 0 && alert.preview_key.is_some() {
                    format!("PREVIEW {}s", snapshot.alert_preview_rem_sec)
                } else {
                    String::new()
                };
                let key = format!(
                    "rw:alert:{domain}|{}|{}|{}|{}|{badge}|{alert_dismissed}|{lang}",
                    alert.id, alert.severity, alert.hero_val, alert.detail
                );
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_alert_page(
                            cv,
                            &mut self.fonts,
                            domain,
                            alert,
                            t,
                            u,
                            &badge,
                            alert_dismissed,
                            lang,
                        );
                    },
                );
                return (Some(page), alert_dismissed);
            }
        }

        match page.as_str() {
            "charging" => {
                let key = format!(
                    "rw:chg|{:.1}|{:.0}|{}|{}|{}|{}|{lang}",
                    t.charging.charge_kw.unwrap_or(-1.0),
                    t.soc.unwrap_or(-1.0),
                    t.charging.finish_time_text.as_deref().unwrap_or(""),
                    t.charging.remain_text.as_deref().unwrap_or(""),
                    t.charging.precon_active,
                    t.charging.lsc_status.as_deref().unwrap_or("")
                );
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_charging(cv, &mut self.fonts, &t.charging, t, u, lang);
                    },
                );
            }
            "media" => {
                let key = format!(
                    "rw:media|{}|{}|{}|{}|{}|{}|{:.0}|{:.0}|{}|{}|{}|{}|{lang}",
                    t.media.active,
                    t.media.playing,
                    t.media.title,
                    t.media.artist,
                    t.media.album,
                    t.media.cover_rev,
                    t.media.elapsed_sec.unwrap_or(-1.0),
                    t.media.total_sec.unwrap_or(-1.0),
                    settings.media_show_album,
                    t.drive_mode,
                    theme.is_crimson,
                    snapshot.backdrop_cal.geometry.rev
                );
                let geom = &snapshot.backdrop_cal.geometry;
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_media(
                            cv,
                            &mut self.fonts,
                            &mut self.cover_cache,
                            &t.media,
                            geom,
                            rw_rect.x,
                            rw_rect.y,
                            settings.media_show_album,
                            lang,
                            &t.drive_mode,
                            theme,
                        );
                    },
                );
            }
            "efficiency" => {
                let key = format!(
                    "rw:eff|{:.2}|{:.2}|{}|{}|{:.1}|{:.1}|{:.1}|{:.0}|{:.1}|{}|{}|{}|{lang}",
                    eff.ev_km_per_kwh.unwrap_or(-1.0),
                    eff.fuel_l_per_100km.unwrap_or(-1.0),
                    eff.is_dfco,
                    eff.is_ev_regen,
                    t.avg_ev_km_per_kwh.unwrap_or(-1.0),
                    t.avg_fuel_l100.unwrap_or(-1.0),
                    t.trip_dist_km.unwrap_or(-1.0),
                    t.trip_minutes.unwrap_or(-1.0),
                    t.bc_avg_speed_kmh.unwrap_or(-1.0),
                    p.is_ev,
                    t.sailing,
                    theme.is_crimson
                );
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_efficiency(cv, &mut self.fonts, t, eff, p, u, lang, theme);
                    },
                );
            }
            "performance" => {
                let key = format!(
                    "rw:perf|{}|{:.0}|{:.2}|{:.0}|{:.0}|{:.0}|{:.0}|{:.1}|{:.1}|{:.1}|{:.2}|{:.2}|{lang}",
                    p.vehicle_type,
                    t.rpm.unwrap_or(-1.0),
                    t.boost_bar.unwrap_or(-9.0),
                    t.torque_nm.unwrap_or(-1.0),
                    t.oil_temp_c.unwrap_or(-99.0),
                    t.coolant_temp_c.unwrap_or(-99.0),
                    t.gearbox_oil_c.unwrap_or(-99.0),
                    t.hv_kw.unwrap_or(0.0),
                    self.ev_peak_kw,
                    self.ev_peak_regen_kw,
                    t.g_lat.unwrap_or(0.0),
                    t.g_long.unwrap_or(0.0)
                );
                let pk_drive = self.ev_peak_kw;
                let pk_regen = self.ev_peak_regen_kw;
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_performance(
                            cv,
                            &mut self.fonts,
                            t,
                            p,
                            u,
                            settings,
                            lang,
                            pk_drive,
                            pk_regen,
                        );
                    },
                );
            }
            "health" => {
                let key = format!(
                    "rw:health|{}|{:.2}|{:.2}|{:.2}|{:.2}|{:.1}|{:.0}|{:.0}|{:.0}|{lang}",
                    p.vehicle_type,
                    t.tpms.fl.pressure_bar.unwrap_or(-1.0),
                    t.tpms.fr.pressure_bar.unwrap_or(-1.0),
                    t.tpms.rl.pressure_bar.unwrap_or(-1.0),
                    t.tpms.rr.pressure_bar.unwrap_or(-1.0),
                    t.v12.unwrap_or(-1.0),
                    t.soc_12v.unwrap_or(-1.0),
                    t.batt_temp_c.unwrap_or(-99.0),
                    t.hv_volts.unwrap_or(-1.0)
                );
                self.right_widget.show_and_upload(
                    &mut self.client,
                    self.headless,
                    rw_rect,
                    true,
                    &key,
                    |cv| {
                        paint_right_health(cv, &mut self.fonts, t, p, u, lang);
                    },
                );
            }
            _ => {
                self.right_widget
                    .hide(&mut self.client, self.headless, now_ms, false);
            }
        }

        (Some(page), alert_dismissed)
    }

    fn render_hud_v9(
        &mut self,
        snapshot: &RenderSnapshot,
        settings: &Settings,
        ice_charge_kw: f32,
        show_guide: bool,
        now_ms: u64,
    ) -> (bool, Option<String>, bool, bool, Option<String>) {
        let t = &snapshot.telemetry;
        let p = &snapshot.profile;
        let eff = &snapshot.efficiency;

        // Clear `preload: 0` when sleeping or HUD disabled so RAMSES unloads the HUD scene.
        if t.sleep_active || settings.hud_mode == "off" || (!p.has_hud && !settings.force_hud) {
            self.hud_v9
                .hide(&mut self.client, self.headless, now_ms, false);
            self.last_hud_outcome = None;
            return (false, None, false, false, None);
        }

        // Check safety/navigation yield rules (temporary yield -> keep `preload: 1`!)
        let mut yielded = false;
        let mut yield_reason: Option<String> = None;

        if t.hazards.yield_hud && settings.hud_nav_alerts != "always_show" {
            yielded = true;
            yield_reason = t
                .hazards
                .yield_reason
                .clone()
                .or_else(|| Some("hud_alert_yield".to_string()));
        } else if t.nav.woc_hud_showing {
            yielded = true;
            yield_reason = Some("woc_hud_overlay".to_string());
        } else {
            match settings.hud_nav_mode.as_str() {
                "yield_route" if t.nav.route_active => {
                    yielded = true;
                    yield_reason = Some("route_active".to_string());
                }
                "yield_lanes" if t.nav.has_lanes => {
                    yielded = true;
                    yield_reason = Some("lanes_active".to_string());
                }
                "own_nav_minimap" if t.nav.mini_map_active => {
                    yielded = true;
                    yield_reason = t
                        .nav
                        .mini_map_reason
                        .clone()
                        .or_else(|| Some("mini_map".to_string()));
                }
                _ => {}
            }
        }

        if yielded {
            self.hud_v9
                .hide(&mut self.client, self.headless, now_ms, true);
            self.last_hud_outcome = None;
            return (true, yield_reason, false, false, None);
        }

        let show_nav = matches!(
            settings.hud_nav_mode.as_str(),
            "own_nav_keep" | "own_nav_minimap"
        ) && t.nav.maneuver.is_some();

        let hud_contend = !t.nav.woc_hud_showing
            && t.nav.route_active
            && matches!(t.nav.guide.as_deref(), Some("CAR_PLAY" | "ANDROID_AUTO"))
            && settings.hud_nav_mode != "yield_route";

        let active_alert: Option<&HudHazardAlert> = snapshot
            .preview_hud_nav_alert
            .as_ref()
            .or_else(|| {
                if settings.hud_nav_alerts == "yield_only" {
                    None
                } else {
                    t.hazards.active_alert.as_ref()
                }
            });

        // Determine target resolution (G30 800x480 vs F-Series 480x240)
        let hud_target_size = self.client.caps.target_size("hud").unwrap_or((800, 480));
        let is_f_series = hud_target_size.0 <= 480 || hud_target_size.1 <= 240;

        let rect = if is_f_series {
            let w = 420u32.min(hud_target_size.0);
            let h = 210u32.min(hud_target_size.1);
            let max_x = hud_target_size.0.saturating_sub(w) as i32;
            let max_y = hud_target_size.1.saturating_sub(h) as i32;
            LayerRect {
                x: (30 + settings.hud_nudge_x / 2).clamp(0, max_x),
                y: (15 + settings.hud_nudge_y / 2).clamp(0, max_y),
                w,
                h,
            }
        } else {
            let max_x = hud_target_size.0.saturating_sub(HUD_SAFE_W) as i32;
            let max_y = hud_target_size.1.saturating_sub(HUD_SAFE_H) as i32;
            LayerRect {
                x: (HUD_SAFE_X + settings.hud_nudge_x).clamp(0, max_x),
                y: (HUD_SAFE_Y + settings.hud_nudge_y).clamp(0, max_y),
                w: HUD_SAFE_W,
                h: HUD_SAFE_H,
            }
        };

        let inp = HudRenderInput {
            telemetry: t,
            profile: p,
            eff_ev_km_per_kwh: eff.ev_km_per_kwh,
            eff_fuel_l_per_100km: eff.fuel_l_per_100km,
            is_dfco: eff.is_dfco,
            is_ev_regen: eff.is_ev_regen,
            units: &snapshot.units,
            settings,
            lang: &snapshot.lang,
            hud_left_occupied: snapshot.hud_left_occupied,
            show_nav,
            active_alert,
            ice_charge_kw,
        };

        // Compose comprehensive deterministic dirty key across ALL rendered HUD inputs
        let man_key = t.nav.maneuver.as_ref().map_or_else(String::new, |m| {
            let then_k = m.then.as_ref().map_or_else(String::new, |th| {
                format!("{}|{}|{}|{}", th.kind, th.dir, th.dist, th.unit)
            });
            format!(
                "{}|{}|{}|{:?}|{:?}|{:?}|{:?}|{}|{}|{}|{}|{:.2}|{}|{}|{}|{then_k}",
                m.kind,
                m.dir,
                m.geom,
                m.exit,
                m.exit_angle,
                m.side,
                m.flag,
                m.stop,
                m.uk,
                m.dist,
                m.unit,
                m.countdown_frac.unwrap_or(-1.0),
                m.road,
                m.exit_badge,
                m.shields.join(",")
            )
        });
        let lane_key = t.nav.lanes.as_ref().map_or_else(String::new, |l| {
            let cur: Vec<String> = l
                .lanes
                .iter()
                .map(|x| format!("{}:{}:{}", x.follows.join("+"), x.others.join("+"), x.hi))
                .collect();
            let nxt: Vec<String> = l
                .next
                .iter()
                .map(|x| format!("{}:{}:{}", x.follows.join("+"), x.others.join("+"), x.hi))
                .collect();
            format!(
                "{}|{:?}|{:?}|{}|{:.2}",
                cur.join(";"),
                l.rec,
                l.ego_lane,
                nxt.join(";"),
                l.anim
            )
        });
        let eta_key = t.nav.eta.as_ref().map_or_else(String::new, |e| {
            format!("{}|{}|{:?}", e.arrival_text, e.remaining_dist_text, e.travel_time_sec)
        });
        let alert_key = active_alert.map_or_else(String::new, |a| {
            let traf = a.traffic.as_ref().map_or_else(String::new, |tr| {
                format!(
                    "{:.2}|{}|{}|{}|{}",
                    tr.progress_frac,
                    tr.delay_text,
                    tr.length_dist,
                    tr.length_unit,
                    tr.segments.len()
                )
            });
            format!(
                "{}|{}|{}|{}|{}|{}|{}|{}|{}|{traf}",
                a.id,
                a.icon,
                a.title,
                a.subtitle,
                a.dist.as_deref().unwrap_or(""),
                a.unit.as_deref().unwrap_or(""),
                a.severity,
                a.inside,
                a.presentation
            )
        });
        let u = &snapshot.units;
        let key = format!(
            "hud|{is_f_series}|{show_nav}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{:?}|{:?}|{:?}|{:.2}|{:.2}|{}|{}|{:.1}|{:.1}|{:.1}|{:.1}|{:.1}|{:.1}|{:.0}|{:.0}|{:.0}|{:.2}|{:.0}|{:.2}|{:.1}|{:.0}|{:.0}|{:.0}|{}|{}|{}|{:.2}|{:.1}|{:.1}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{man_key}|{lane_key}|{eta_key}|{alert_key}|{}|{}",
            snapshot.hud_left_occupied,
            settings.hud_left_yield,
            settings.hud_color_theme,
            settings.hud_right_slot,
            settings.hud_headway,
            t.drive_mode,
            p.vehicle_type,
            p.is_ev,
            p.engine_on,
            t.stage,
            t.program,
            t.gear,
            eff.ev_km_per_kwh.unwrap_or(-1.0),
            eff.fuel_l_per_100km.unwrap_or(-1.0),
            eff.is_dfco,
            eff.is_ev_regen,
            t.hv_kw.unwrap_or(0.0),
            t.ev_power_kw.unwrap_or(-999.0),
            t.ice_power_kw.unwrap_or(-999.0),
            t.regen_kw.unwrap_or(-1.0),
            t.charge_kw.unwrap_or(-1.0),
            ice_charge_kw,
            t.recuperation_48v_pct.unwrap_or(-1.0),
            t.recuperation_12v_pct.unwrap_or(-1.0),
            t.rpm.unwrap_or(-1.0),
            t.boost_bar.unwrap_or(-9.0),
            t.torque_nm.unwrap_or(-1.0),
            t.friction_g,
            t.brake_bar.unwrap_or(-1.0),
            t.pedal_pct.unwrap_or(-1.0),
            t.oil_temp_c.unwrap_or(-99.0),
            t.coolant_temp_c.unwrap_or(-99.0),
            t.pure_regen,
            p.is_cold,
            p.cold_ceiling_rpm.unwrap_or(0),
            t.headway.headway_sec.unwrap_or(-1.0),
            t.headway.gap_m.unwrap_or(-1.0),
            t.headway.rel_speed_kmh.unwrap_or(-999.0),
            t.headway.active,
            t.soc.unwrap_or(-1.0),
            u.system,
            u.temp_unit,
            u.dist_unit,
            u.ev_eff_unit,
            u.fuel_eff_unit,
            u.press_unit,
            t.warmup.phase,
            t.warmup.label,
            snapshot.lang,
            show_guide
        );

        let mut outcome_slot: Option<HudRenderOutcome> = None;
        self.hud_v9.show_and_upload(
            &mut self.client,
            self.headless,
            rect,
            hud_contend,
            &key,
            |cv| {
                if is_f_series {
                    let mut hi_res = Canvas::new(HUD_SAFE_W, HUD_SAFE_H);
                    let out = paint_v9_hud(&mut hi_res, &mut self.fonts, &inp);
                    if show_guide {
                        draw_dashed_outline(&mut hi_res, col::POS_GUIDE_DASH);
                    }
                    let scaled = scale_hud_canvas(&hi_res, rect.w, rect.h);
                    cv.data.copy_from_slice(&scaled.data);
                    outcome_slot = Some(out);
                } else {
                    let out = paint_v9_hud(cv, &mut self.fonts, &inp);
                    if show_guide {
                        draw_dashed_outline(cv, col::POS_GUIDE_DASH);
                    }
                    outcome_slot = Some(out);
                }
            },
        );
        if outcome_slot.is_some() {
            self.last_hud_outcome = outcome_slot;
        }

        let alert_title = active_alert.map(|a| a.title.clone());
        (
            false,
            None,
            show_nav,
            active_alert.is_some(),
            alert_title,
        )
    }

    pub fn last_summary(&self) -> RenderSummary {
        self.last_summary.clone()
    }

    pub fn close(&mut self) {
        self.explicitly_closed = true;
        self.client.close();
        self.last_summary.ready = false;
        self.last_summary.connected = false;
    }
}
