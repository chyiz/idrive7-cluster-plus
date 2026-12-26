//! Phase N3 KOMBI4 `0x203` & `0x100` pixel-clearance keepout tests, slot-conflict guard,
//! bounded font/cover memory bounds, and visual showcase board exporter.

use std::path::PathBuf;
use std::sync::Arc;

use cluster_plusd::config::Settings;
use cluster_plusd::logger::DaemonLogger;
use cluster_plusd::render::canvas::{Canvas, Rgba, TextAlign};
use cluster_plusd::render::cluster::{
    hood_y, in_box, inspect_cluster_slot_config, AMBIENT_TEMP, AUTO_HOLD_PARK,
    BELOW_SPEED_SPORT_ACC_BASE, BLACK_BOX, BOTTOM_BRACKET_LINE, BRAKE_ABS_DSC, CENTER_MAP,
    DRIVE_MODE_STOCK_D, EV_RANGE, FUEL_GAUGE_LOWER_LEFT, FUEL_RANGE_CLOCK, GEAR_WIN,
    LANE_CENTERING, MAIN_SPEED_DIGITS, MASTER_WARN_TRIANGLE, MIDDLE_RIGHT_ICONS,
    SOC_GAUGE_LOWER_RIGHT, SPEED_NEEDLE_FAN, STEERING_FAULT, TRAFFIC_LIGHT_SIGN,
};
use cluster_plusd::render::font::{FontEngine, FontStyle, GLYPH_CACHE_MAX, OUTLINE_CACHE_MAX};
use cluster_plusd::render::image_decode::{
    decode_cover_thumb, decode_image_bounded, inspect_image_size, CoverBackdropCache, ImageKind,
    MAX_COVER_SIDE,
};
use cluster_plusd::render::NativeRenderer;
use cluster_plusd::types::{
    ChargingSnapshot, DomainAlert, GearboxSnapshot, MediaSnapshot, RenderSnapshot, ShiftInfo,
    TireSnapshot, TpmsSnapshot, WarmupCooldownSnapshot,
};

fn build_rich_phev_snapshot() -> RenderSnapshot {
    let mut snap = RenderSnapshot::default();
    let t = &mut snap.telemetry;
    t.speed_kmh = Some(98.0);
    t.hv_kw = Some(18.4);
    t.ev_power_kw = Some(18.4);
    t.soc = Some(74.0);
    t.soc_12v = Some(86.0);
    t.v12 = Some(14.3);
    t.hv_volts = Some(378.0);
    t.batt_temp_c = Some(26.0);
    t.oil_temp_c = Some(94.0);
    t.coolant_temp_c = Some(89.0);
    t.gearbox_oil_c = Some(78.0);
    t.iat_c = Some(28.0);
    t.ambient_c = Some(20.0);
    t.cabin_temp_c = Some(21.5);
    t.cabin_hvac_mode = Some("cooling".to_string());
    t.stage = Some("D".to_string());
    t.program = Some("D".to_string());
    t.gear = Some(6);
    t.drive_mode = "comfort".to_string();
    t.avg_ev_km_per_kwh = Some(5.8);
    t.avg_fuel_l100 = Some(6.8);
    t.erange_km = Some(34.0);
    t.frange_km = Some(480.0);
    t.trip_dist_km = Some(42.5);
    t.trip_minutes = Some(38.0);
    t.bc_avg_speed_kmh = Some(67.0);
    t.bc_edrive_km = Some(31.0);
    t.bc_coasting_km = Some(4.2);
    t.gearbox = GearboxSnapshot {
        clutch_state: Some("locked".to_string()),
        shaft_rpm: Some(1980.0),
        slip_rpm: Some(12.0),
        input_torque_nm: Some(245.0),
        last_shift: Some(ShiftInfo {
            from: 5,
            to: 6,
            duration_ms: Some(165),
        }),
    };
    t.tpms = TpmsSnapshot {
        fl: TireSnapshot {
            pressure_bar: Some(2.45),
            target_bar: Some(2.4),
            temp_c: Some(32.0),
        },
        fr: TireSnapshot {
            pressure_bar: Some(2.44),
            target_bar: Some(2.4),
            temp_c: Some(33.0),
        },
        rl: TireSnapshot {
            pressure_bar: Some(2.65),
            target_bar: Some(2.6),
            temp_c: Some(31.0),
        },
        rr: TireSnapshot {
            pressure_bar: Some(2.64),
            target_bar: Some(2.6),
            temp_c: Some(32.0),
        },
    };
    t.media = MediaSnapshot {
        active: true,
        playing: true,
        source: "Spotify".to_string(),
        title: "Midnight City".to_string(),
        artist: "M83".to_string(),
        album: "Hurry Up, We're Dreaming".to_string(),
        elapsed_sec: Some(112.0),
        remain_sec: Some(132.0),
        total_sec: Some(244.0),
        frac: Some(112.0 / 244.0),
        bc_step: 0,
        ..Default::default()
    };
    snap.efficiency.ev_km_per_kwh = Some(6.2);
    snap.profile.vehicle_type = "phev".to_string();
    snap.profile.is_ev = true;
    snap.profile.engine_on = false;
    snap.profile.has_hud = true;
    snap
}

fn assert_pixels_clear_of(
    label: &str,
    rect: cluster_plusd::render::cluster::LayerRect,
    cv: &Canvas,
    boxes: &[(&str, [i32; 4])],
    check_hood: bool,
) {
    for py in 0..cv.h {
        let wy = rect.y + py as i32;
        for px in 0..cv.w {
            let alpha = cv.pixel(px, py)[3];
            if alpha == 0 {
                continue;
            }
            let wx = rect.x + px as i32;
            assert!(
                (0..1920).contains(&wx) && (0..720).contains(&wy),
                "{label}: pixel ({wx},{wy}) out of 1920x720 panel bounds"
            );
            if check_hood {
                let hy = hood_y(wx as f32);
                assert!(
                    (wy as f32) >= hy - 1.5,
                    "{label}: painted pixel ({wx},{wy}) encroaches KOMBI4 HOOD_PROFILE (hood_y={hy:.1})"
                );
            }
            for &(bname, b) in boxes {
                assert!(
                    !in_box(wx, wy, b),
                    "{label}: painted pixel ({wx},{wy}, alpha={alpha}) encroaches keepout {bname} {b:?}"
                );
            }
        }
    }
}

#[test]
fn kombi4_panel_keepout_clearance_across_scenarios_and_all_widgets() {
    let logger = Arc::new(DaemonLogger::new(None, false));
    let tmp = std::env::temp_dir();
    let mut renderer = NativeRenderer::new_headless(&tmp, logger);
    let settings = Settings {
        gear_digit_x: 1461,
        ..Settings::default()
    };

    // 1. Standard EV Cruise + Blended Brake + All 4 Right-Wing Widgets
    let mut snap = build_rich_phev_snapshot();
    snap.telemetry.friction_g = 0.28;
    snap.telemetry.brake_bar = Some(24.0);

    let peripheral_keepouts: &[(&str, [i32; 4])] = &[
        ("LANE_CENTERING", LANE_CENTERING),
        ("BRAKE_ABS_DSC", BRAKE_ABS_DSC),
        ("AUTO_HOLD_PARK", AUTO_HOLD_PARK),
        ("STEERING_FAULT", STEERING_FAULT),
        ("MIDDLE_RIGHT_ICONS", MIDDLE_RIGHT_ICONS),
        ("SPEED_NEEDLE_FAN", SPEED_NEEDLE_FAN),
        ("MAIN_SPEED_DIGITS", MAIN_SPEED_DIGITS),
        ("TRAFFIC_LIGHT_SIGN", TRAFFIC_LIGHT_SIGN),
        ("CENTER_MAP", CENTER_MAP),
        ("BLACK_BOX", BLACK_BOX),
        ("MASTER_WARN_TRIANGLE", MASTER_WARN_TRIANGLE),
        ("BOTTOM_BRACKET_LINE", BOTTOM_BRACKET_LINE),
        ("FUEL_GAUGE_LOWER_LEFT", FUEL_GAUGE_LOWER_LEFT),
        ("FUEL_RANGE_CLOCK", FUEL_RANGE_CLOCK),
        ("DRIVE_MODE_STOCK_D", DRIVE_MODE_STOCK_D),
        ("GEAR_WIN", GEAR_WIN),
        ("AMBIENT_TEMP", AMBIENT_TEMP),
        ("EV_RANGE", EV_RANGE),
    ];

    // Step through all 4 BC widgets (media, efficiency, performance, health)
    for (step, expected_page) in [
        (0, "media"),
        (1, "efficiency"),
        (2, "performance"),
        (3, "health"),
    ] {
        snap.telemetry.media.bc_step = step;
        let sum = renderer.render(&snap, &settings, 1000 + step as u64 * 100);
        assert_eq!(sum.right_widget_page.as_deref(), Some(expected_page));

        // Verify peripheral overlays against ALL strict keepouts + HOOD
        for name in [
            "below_speed",
            "gear_d",
            "cabin_temp",
            "brake_rail",
            "corner_left",
            "corner_right",
        ] {
            let (rect, cv) = renderer
                .layer_snapshot(name)
                .unwrap_or_else(|| panic!("expected layer {name} visible in step {step}"));
            assert_pixels_clear_of(name, rect, cv, peripheral_keepouts, true);
        }

        // Verify corner_right upper half (py < 33) is 100% transparent (preserves stock READY badge)
        let (_, cr_cv) = renderer.layer_snapshot("corner_right").unwrap();
        for py in 0..33 {
            for px in 0..cr_cv.w {
                assert_eq!(
                    cr_cv.pixel(px, py)[3],
                    0,
                    "corner_right must keep upper half py<33 transparent (found alpha at {px},{py})"
                );
            }
        }

        // Verify gear_d stays strictly right of GEAR_WIN (x >= 1461)
        let (gd_rect, _) = renderer.layer_snapshot("gear_d").unwrap();
        assert!(gd_rect.x >= 1461, "gear_d.x={} must be >= 1461", gd_rect.x);

        // Verify right_widget stays below HOOD and never hits CENTER_MAP, GEAR_WIN, AMBIENT_TEMP,
        // EV_RANGE, BOTTOM_BRACKET_LINE, AUTO_HOLD_PARK, STEERING_FAULT, or MIDDLE_RIGHT_ICONS
        let (rw_rect, rw_cv) = renderer.layer_snapshot("right_widget").unwrap();
        assert_pixels_clear_of(
            &format!("right_widget:{expected_page}"),
            rw_rect,
            rw_cv,
            &[
                ("CENTER_MAP", CENTER_MAP),
                ("GEAR_WIN", GEAR_WIN),
                ("DRIVE_MODE_STOCK_D", DRIVE_MODE_STOCK_D),
                ("AMBIENT_TEMP", AMBIENT_TEMP),
                ("EV_RANGE", EV_RANGE),
                ("BOTTOM_BRACKET_LINE", BOTTOM_BRACKET_LINE),
                ("AUTO_HOLD_PARK", AUTO_HOLD_PARK),
                ("STEERING_FAULT", STEERING_FAULT),
                ("MIDDLE_RIGHT_ICONS", MIDDLE_RIGHT_ICONS),
                ("SOC_GAUGE_LOWER_RIGHT", SOC_GAUGE_LOWER_RIGHT),
            ],
            true,
        );
    }

    // 2. Sport + ACC relocation check
    let mut sport_snap = build_rich_phev_snapshot();
    sport_snap.telemetry.drive_mode = "sport".to_string();
    sport_snap.telemetry.acc_display_active = true;
    sport_snap.profile.engine_on = true;
    sport_snap.profile.is_ev = false;
    sport_snap.telemetry.rpm = Some(3250.0);
    sport_snap.telemetry.boost_bar = Some(0.95);
    sport_snap.efficiency.fuel_l_per_100km = Some(11.4);
    renderer.render(&sport_snap, &settings, 2000);
    let (bs_rect, bs_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_eq!(
        bs_rect, BELOW_SPEED_SPORT_ACC_BASE,
        "Sport + ACC must relocate below_speed above stock speed digits"
    );
    assert_pixels_clear_of("below_speed:sport_acc", bs_rect, bs_cv, peripheral_keepouts, true);

    // 3. Auto-Charging + Alert Pin page clearance
    let mut chg_snap = build_rich_phev_snapshot();
    chg_snap.telemetry.charging = ChargingSnapshot {
        active: true,
        plug_connected: true,
        plug_locked: true,
        precon_active: false,
        charge_kw: Some(3.7),
        max_amps: Some(16.0),
        finish_time_text: Some("07:15".to_string()),
        remain_text: Some("1h 45m".to_string()),
        lsc_status: Some("CHARGING".to_string()),
        source: Some("ac".to_string()),
    };
    let chg_sum = renderer.render(&chg_snap, &settings, 3000);
    assert_eq!(chg_sum.right_widget_page.as_deref(), Some("charging"));
    let (chg_rect, chg_cv) = renderer.layer_snapshot("right_widget").unwrap();
    assert_pixels_clear_of(
        "right_widget:charging",
        chg_rect,
        chg_cv,
        &[("CENTER_MAP", CENTER_MAP), ("GEAR_WIN", GEAR_WIN)],
        true,
    );

    // Trigger TPMS alert -> auto-jump to alert:tpms
    chg_snap.telemetry.charging.active = false;
    chg_snap.profile.alerts.push(DomainAlert {
        id: "tpms".to_string(),
        page: "tpms".to_string(),
        severity: "crit".to_string(),
        title: "LOW TIRE PRESSURE".to_string(),
        label: "FL 24 PSI".to_string(),
        hero_val: "24 PSI".to_string(),
        detail: "Front Left 11 psi below target".to_string(),
        advice: "Check front left tire soon".to_string(),
        hud_text: "FL 24 PSI".to_string(),
        corner: Some("fl".to_string()),
        ..Default::default()
    });
    let al_sum = renderer.render(&chg_snap, &settings, 3500);
    assert_eq!(al_sum.right_widget_page.as_deref(), Some("alert:tpms"));
    let (al_rect, al_cv) = renderer.layer_snapshot("right_widget").unwrap();
    assert_pixels_clear_of(
        "right_widget:alert:tpms",
        al_rect,
        al_cv,
        &[("CENTER_MAP", CENTER_MAP), ("GEAR_WIN", GEAR_WIN)],
        true,
    );
}

#[test]
fn map_only_0x100_preserves_310px_center_corridor() {
    let logger = Arc::new(DaemonLogger::new(None, false));
    let tmp = std::env::temp_dir();
    let mut renderer = NativeRenderer::new_headless(&tmp, logger);
    let settings = Settings {
        cluster_slot_mode: "map_only".to_string(),
        ..Settings::default()
    };

    let snap = build_rich_phev_snapshot();
    let sum = renderer.render(&snap, &settings, 1000);
    assert!(sum.show_map_overlay);

    let (ml_rect, _) = renderer.layer_snapshot("map_left").unwrap();
    let (mr_rect, _) = renderer.layer_snapshot("map_right").unwrap();
    let corridor = mr_rect.x - (ml_rect.x + ml_rect.w as i32);
    assert!(
        corridor >= 310,
        "0x100 Map-Only center corridor must be >= 310px, got {corridor}px"
    );
    // Panel layers and map_speed must stay hidden in map_only mode (0x100 shared with waze-on-cluster)
    assert!(renderer.layer_snapshot("map_speed").is_none());
    assert!(renderer.layer_snapshot("below_speed").is_none());
    assert!(renderer.layer_snapshot("right_widget").is_none());
}

#[test]
fn slot_0x202_conflict_blocks_panel_rendering() {
    let dir = std::env::temp_dir().join(format!("cp_slot_guard_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // Conflict config: panel_slot = 0x202
    std::fs::write(dir.join("cluster-render.conf"), "panel_slot=0x202\n").unwrap();
    let st = inspect_cluster_slot_config(&dir);
    assert!(st.conflict_slot);
    assert!(!st.safe);

    let logger = Arc::new(DaemonLogger::new(None, false));
    let mut renderer =
        NativeRenderer::with_options(&dir, &dir.join("none.sock"), &dir, None, logger, true);
    let snap = build_rich_phev_snapshot();
    let sum = renderer.render(&snap, &Settings::default(), 1000);
    assert!(!sum.panel_allowed);
    assert_eq!(sum.conflict_slot.as_deref(), Some("0x202"));
    assert!(renderer.layer_snapshot("below_speed").is_none());
    assert!(renderer.layer_snapshot("right_widget").is_none());

    // Safe default config (0x203)
    std::fs::write(dir.join("cluster-render.conf"), "panel_slot=0x203\n").unwrap();
    let st_ok = inspect_cluster_slot_config(&dir);
    assert!(!st_ok.conflict_slot);
    assert!(st_ok.safe);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn font_and_cover_art_memory_bounds_are_strictly_enforced() {
    // 1. FontEngine glyph & outline cache caps
    let mut fonts = FontEngine::new(None, None);
    let chars: Vec<char> = (33u32..126).filter_map(char::from_u32).collect();
    for size in [12.0, 16.0, 20.0, 24.0, 28.0, 32.0, 38.0, 44.0, 52.0] {
        for &ch in &chars {
            let _ = fonts.get_glyph(FontStyle::Bold, size, ch);
            let _ = fonts.get_outline_glyph(FontStyle::Num, size, 2, ch);
        }
    }
    assert!(
        fonts.glyph_cache_len() <= GLYPH_CACHE_MAX,
        "glyph cache {} exceeded cap {}",
        fonts.glyph_cache_len(),
        GLYPH_CACHE_MAX
    );
    assert!(
        fonts.outline_cache_len() <= OUTLINE_CACHE_MAX,
        "outline cache {} exceeded cap {}",
        fonts.outline_cache_len(),
        OUTLINE_CACHE_MAX
    );

    // 2. Reject 4096x4096 PNG header BEFORE decoding/allocating 64MB RGBA
    let mut huge_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    huge_png.extend_from_slice(&13u32.to_be_bytes());
    huge_png.extend_from_slice(b"IHDR");
    huge_png.extend_from_slice(&4096u32.to_be_bytes());
    huge_png.extend_from_slice(&4096u32.to_be_bytes());
    huge_png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    let (w, h, kind) = inspect_image_size(&huge_png).expect("parse huge PNG header");
    assert_eq!((w, h, kind), (4096, 4096, ImageKind::Png));
    assert!(w > MAX_COVER_SIDE);
    assert!(
        decode_image_bounded(&huge_png).is_none(),
        "must reject >1600px PNG before allocating RGBA"
    );

    // 3. Reject 4096x2160 JPEG SOF0 header BEFORE decoding
    let huge_jpeg: Vec<u8> = vec![
        0xFF, 0xD8, // SOI
        0xFF, 0xC0, // SOF0
        0x00, 0x11, // length 17
        0x08, // precision
        0x08, 0x70, // height = 2160
        0x10, 0x00, // width = 4096
        0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
        0xFF, 0xD9, // EOI
    ];
    let (jw, jh, jkind) = inspect_image_size(&huge_jpeg).expect("parse huge JPEG SOF0");
    assert_eq!((jw, jh, jkind), (4096, 2160, ImageKind::Jpeg));
    assert!(
        decode_image_bounded(&huge_jpeg).is_none(),
        "must reject 4K JPEG before decoding"
    );

    // 4. Valid 300x200 PNG cover decodes + center-crops to bounded 124px square thumb
    let mut sample = Canvas::new(300, 200);
    sample.fill_grad_h(0, 0, 300, 200, Rgba::rgb(24, 96, 210), Rgba::rgb(235, 72, 54));
    let png_bytes = sample.encode_png().expect("encode valid sample PNG");
    let thumb = decode_cover_thumb(&png_bytes, 124).expect("decode valid cover");
    assert_eq!((thumb.w, thumb.h), (124, 124));
    assert_eq!(thumb.rgba.len(), 124 * 124 * 4);

    let mut cache = CoverBackdropCache::new();
    for rev in 1..=5 {
        let _ = cache.get_or_decode(rev, Some(&png_bytes), 124);
    }
    assert!(
        cache.cached_bytes() < 512 * 1024,
        "single-slot cover cache must stay bounded (<512KB), got {}",
        cache.cached_bytes()
    );
}

#[test]
fn warmup_and_cooldown_badges_zero_footprint_when_off_and_clear_all_keepouts() {
    let logger = Arc::new(DaemonLogger::new(None, false));
    let tmp = std::env::temp_dir();
    let mut renderer = NativeRenderer::new_headless(&tmp, logger);
    let settings = Settings::default();

    let peripheral_keepouts: &[(&str, [i32; 4])] = &[
        ("LANE_CENTERING", LANE_CENTERING),
        ("BRAKE_ABS_DSC", BRAKE_ABS_DSC),
        ("AUTO_HOLD_PARK", AUTO_HOLD_PARK),
        ("STEERING_FAULT", STEERING_FAULT),
        ("MIDDLE_RIGHT_ICONS", MIDDLE_RIGHT_ICONS),
        ("SPEED_NEEDLE_FAN", SPEED_NEEDLE_FAN),
        ("MAIN_SPEED_DIGITS", MAIN_SPEED_DIGITS),
        ("TRAFFIC_LIGHT_SIGN", TRAFFIC_LIGHT_SIGN),
        ("CENTER_MAP", CENTER_MAP),
        ("BLACK_BOX", BLACK_BOX),
        ("MASTER_WARN_TRIANGLE", MASTER_WARN_TRIANGLE),
        ("BOTTOM_BRACKET_LINE", BOTTOM_BRACKET_LINE),
        ("FUEL_GAUGE_LOWER_LEFT", FUEL_GAUGE_LOWER_LEFT),
        ("FUEL_RANGE_CLOCK", FUEL_RANGE_CLOCK),
        ("DRIVE_MODE_STOCK_D", DRIVE_MODE_STOCK_D),
        ("GEAR_WIN", GEAR_WIN),
        ("AMBIENT_TEMP", AMBIENT_TEMP),
        ("EV_RANGE", EV_RANGE),
    ];

    // Baseline ICE cold snapshot with warmup OFF
    let mut snap = build_rich_phev_snapshot();
    snap.profile.vehicle_type = "ice".to_string();
    snap.profile.is_ev = false;
    snap.profile.engine_on = true;
    snap.profile.is_cold = true;
    snap.profile.cold_ceiling_rpm = Some(3500);
    snap.telemetry.rpm = Some(1850.0);
    snap.telemetry.oil_temp_c = Some(48.0);
    snap.efficiency.fuel_l_per_100km = Some(9.6);
    snap.telemetry.warmup = WarmupCooldownSnapshot::default();

    renderer.render(&snap, &settings, 1000);
    let (_, base_cv) = renderer.layer_snapshot("below_speed").unwrap();
    let baseline_pixels = base_cv.data.clone();

    // Non-empty label with phase == "off" must remain 100% invisible (zero footprint)
    snap.telemetry.warmup.label = "WARM ~4m".to_string();
    renderer.render(&snap, &settings, 1100);
    let (_, still_off_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_eq!(
        still_off_cv.data, baseline_pixels,
        "phase=='off' must render zero badge footprint"
    );

    // Active WARM ~4m in standard 0x203 below_speed position
    snap.telemetry.warmup = WarmupCooldownSnapshot {
        phase: "warming".to_string(),
        eta_sec: Some(240),
        label: "WARM ~4m".to_string(),
        oil_slope_c_per_min: Some(4.2),
        target_oil_c: 75.0,
        turbo_heat_pct: 5.0,
    };
    renderer.render(&snap, &settings, 1200);
    let (warm_rect, warm_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_ne!(
        warm_cv.data, baseline_pixels,
        "WARM ~4m must repaint below_speed with micro-badge"
    );
    assert_pixels_clear_of("below_speed:warm", warm_rect, warm_cv, peripheral_keepouts, true);

    // Active COOL 45s at idle
    snap.profile.is_cold = false;
    snap.profile.cold_ceiling_rpm = None;
    snap.telemetry.speed_kmh = Some(0.0);
    snap.telemetry.rpm = Some(750.0);
    snap.telemetry.oil_temp_c = Some(102.0);
    snap.telemetry.warmup = WarmupCooldownSnapshot {
        phase: "cooldown".to_string(),
        eta_sec: Some(45),
        label: "COOL 45s".to_string(),
        oil_slope_c_per_min: None,
        target_oil_c: 75.0,
        turbo_heat_pct: 68.0,
    };
    renderer.render(&snap, &settings, 1300);
    let (cool_rect, cool_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_pixels_clear_of("below_speed:cool", cool_rect, cool_cv, peripheral_keepouts, true);

    // Sport + ACC relocation with WARM <1m active
    snap.telemetry.drive_mode = "sport".to_string();
    snap.telemetry.acc_display_active = true;
    snap.telemetry.speed_kmh = Some(88.0);
    snap.telemetry.rpm = Some(2650.0);
    snap.telemetry.warmup = WarmupCooldownSnapshot {
        phase: "warming".to_string(),
        eta_sec: Some(40),
        label: "WARM <1m".to_string(),
        oil_slope_c_per_min: Some(5.0),
        target_oil_c: 75.0,
        turbo_heat_pct: 12.0,
    };
    renderer.render(&snap, &settings, 1400);
    let (sa_rect, sa_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_eq!(sa_rect, BELOW_SPEED_SPORT_ACC_BASE);
    assert_pixels_clear_of(
        "below_speed:sport_acc_warm",
        sa_rect,
        sa_cv,
        peripheral_keepouts,
        true,
    );

    // Return to baseline off state -> dirty key must repaint back to exact baseline
    snap.telemetry.drive_mode = "comfort".to_string();
    snap.telemetry.acc_display_active = false;
    snap.profile.is_cold = true;
    snap.profile.cold_ceiling_rpm = Some(3500);
    snap.telemetry.speed_kmh = Some(98.0);
    snap.telemetry.rpm = Some(1850.0);
    snap.telemetry.oil_temp_c = Some(48.0);
    snap.telemetry.warmup = WarmupCooldownSnapshot::default();
    renderer.render(&snap, &settings, 1500);
    let (_, restored_cv) = renderer.layer_snapshot("below_speed").unwrap();
    assert_eq!(
        restored_cv.data, baseline_pixels,
        "clearing warmup back to off must repaint exact baseline pixels"
    );
}

#[test]
fn dump_cluster_widgets_visual_board_if_requested() {
    let Ok(out_dir) = std::env::var("CLUSTER_RENDER_DUMP_DIR") else {
        return;
    };
    let out_path = PathBuf::from(out_dir).join("cluster_widgets_render.png");

    let logger = Arc::new(DaemonLogger::new(None, false));
    let tmp = std::env::temp_dir();
    let mut renderer = NativeRenderer::new_headless(&tmp, logger);
    let settings = Settings::default();

    // Prepare a crisp synthetic album cover PNG for Media widget
    let mut cover_cv = Canvas::new(240, 240);
    cover_cv.fill_grad_v(0, 0, 240, 240, Rgba::rgb(18, 36, 86), Rgba::rgb(220, 62, 118));
    cover_cv.circle(120.0, 108.0, 58.0, Rgba::rgb(252, 178, 68));
    cover_cv.fill_rect(0.0, 148.0, 240.0, 92.0, Rgba::rgb(16, 22, 46));
    let cover_png = cover_cv.encode_png().unwrap();

    let mut snap = build_rich_phev_snapshot();
    snap.telemetry.media.cover_rev = 7;
    snap.telemetry.media.cover_art_bytes = Some(cover_png);
    snap.profile.engine_on = true;
    snap.telemetry.rpm = Some(2650.0);
    snap.telemetry.boost_bar = Some(0.68);
    snap.telemetry.torque_nm = Some(310.0);

    // 2x2 showcase of all 4 Right-Wing BC widgets (Media, Efficiency, Performance, Health)
    let tile_w = 536u32;
    let tile_h = 520u32;
    let pad = 24u32;
    let hdr = 40u32;
    let mut board = Canvas::new(tile_w * 2 + pad * 3, (tile_h + hdr) * 2 + pad * 3);
    board.clear(Rgba::rgb(7, 10, 16));

    let pages = [
        (0, "1. MEDIA WIDGET (CALIBRATED WING + COVER)"),
        (1, "2. EFFICIENCY & TRIP (BOOMERANG GAUGE)"),
        (2, "3. PERFORMANCE & GEARBOX (ZF 8HP + THERMALS)"),
        (3, "4. VEHICLE HEALTH & TPMS (TOP-DOWN SCHEMATIC)"),
    ];
    for (i, (step, title)) in pages.iter().enumerate() {
        snap.telemetry.media.bc_step = *step;
        snap.profile.is_ev = *step != 2;
        snap.telemetry.pedal_pct = Some(48.0);
        snap.telemetry.g_lat = Some(0.32);
        snap.telemetry.g_long = Some(0.24);
        snap.telemetry.peak_g = Some(0.58);
        renderer.render(&snap, &settings, 1000 + (*step as u64) * 100);
        let (_, rw) = renderer.layer_snapshot("right_widget").unwrap();
        let col = (i % 2) as u32;
        let row = (i / 2) as u32;
        let ox = pad + col * (tile_w + pad);
        let oy = pad + row * (tile_h + hdr + pad);
        board.round_rect(
            ox as f32 - 4.0,
            oy as f32 - 4.0,
            tile_w as f32 + 8.0,
            (tile_h + hdr) as f32 + 8.0,
            10.0,
            Rgba::rgb(13, 18, 28),
        );
        board.stroke_round_rect(
            ox as f32 - 4.0,
            oy as f32 - 4.0,
            tile_w as f32 + 8.0,
            (tile_h + hdr) as f32 + 8.0,
            10.0,
            1.5,
            Rgba::new(92, 118, 152, 140),
        );
        // Copy widget into board
        board.blit_rgba(ox as i32, (oy + hdr) as i32, rw.w, rw.h, &rw.data);
        board.text(
            renderer.fonts_mut(),
            title,
            ox as f32 + 12.0,
            oy as f32 + 26.0,
            17.0,
            Rgba::rgb(168, 206, 245),
            FontStyle::Bold,
            TextAlign::Left,
        );
    }

    board.save_png(&out_path).expect("save cluster widgets PNG");
}
