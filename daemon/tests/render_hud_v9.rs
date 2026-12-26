//! Phase N3 Golden Pixel/Keepout & Behavioral Tests for the **Approved v9 Adaptive HUD**
//! (Section 3 of `FEATURE_ROADMAP.md`, visually matched to `design/hud_blueprint_states.png`
//! and `design/hud_blueprint_modes.png`).

use std::path::PathBuf;

use cluster_plusd::config::Settings;
use cluster_plusd::render::canvas::{Canvas, Rgba, TextAlign};
use cluster_plusd::render::font::{FontEngine, FontStyle};
use cluster_plusd::render::hud::{
    paint_v9_hud, render_v9_hud_800x480, scale_hud_canvas, HudAccentTheme, HudLayoutState,
    HudRenderInput, HUD_LEFT_YIELD_WORLD, HUD_SAFE_H, HUD_SAFE_W, HUD_SAFE_X, HUD_SAFE_Y,
    HUD_STOCK_SPEED_WORLD,
};
use cluster_plusd::types::{
    HeadwaySnapshot, HudHazardAlert, NavEta, NavLaneItem, NavLanes, NavManeuver, NavSnapshot,
    NavThenManeuver, ResolvedUnits, TelemetrySnapshot, TrafficRibbon, TrafficSegment,
    VehicleProfileSnapshot,
};

fn count_opaque_in_world_box(cv800: &Canvas, box_xy: [i32; 4]) -> usize {
    let mut n = 0usize;
    for y in box_xy[1].max(0)..box_xy[3].min(cv800.h as i32) {
        for x in box_xy[0].max(0)..box_xy[2].min(cv800.w as i32) {
            if cv800.pixel(x as u32, y as u32)[3] > 0 {
                n += 1;
            }
        }
    }
    n
}

fn assert_hud_safe_window_invariants(label: &str, cv800: &Canvas, left_yielded: bool) {
    // 1. ZERO painted pixels outside G30 safe window (x=120..680, y=100..380)
    for y in 0..cv800.h {
        for x in 0..cv800.w {
            let inside_safe = (HUD_SAFE_X..HUD_SAFE_X + HUD_SAFE_W as i32).contains(&(x as i32))
                && (HUD_SAFE_Y..HUD_SAFE_Y + HUD_SAFE_H as i32).contains(&(y as i32));
            if !inside_safe {
                let a = cv800.pixel(x, y)[3];
                assert_eq!(
                    a, 0,
                    "{label}: painted pixel ({x},{y}, a={a}) escaped HUD safe window 120..680 x 100..380"
                );
            }
        }
    }

    // 2. Stock BMW bottom-left speed/SLI zone (x=120..402, y=290..380) ALWAYS 100% transparent
    let speed_leak = count_opaque_in_world_box(cv800, HUD_STOCK_SPEED_WORLD);
    assert_eq!(
        speed_leak, 0,
        "{label}: {speed_leak} pixels leaked into stock BMW speed/SLI keepout {HUD_STOCK_SPEED_WORLD:?}"
    );

    // 3. When left_yielded (ADAS / M-Sport HUD), x=128..402, y=202..286 MUST be 100% transparent!
    if left_yielded {
        let yield_leak = count_opaque_in_world_box(cv800, HUD_LEFT_YIELD_WORLD);
        assert_eq!(
            yield_leak, 0,
            "{label}: {yield_leak} pixels leaked into yielded ADAS/M-Sport zone {HUD_LEFT_YIELD_WORLD:?}"
        );
    }

    // 4. Permanent lower-right telemetry blade (x=406..676, y=290..366) MUST ALWAYS be painted!
    let blade_px = count_opaque_in_world_box(cv800, [406, 290, 676, 366]);
    assert!(
        blade_px > 500,
        "{label}: lower-right telemetry blade appears empty ({blade_px} px)"
    );
}

fn make_keep_right_nav() -> NavSnapshot {
    NavSnapshot {
        route_active: true,
        has_lanes: true,
        maneuver: Some(NavManeuver {
            kind: "keep".to_string(),
            dir: "right".to_string(),
            dist: "0.8".to_string(),
            unit: "mi".to_string(),
            metres: Some(1287.0),
            countdown_frac: Some(0.62),
            road: "I-280 South — San Jose".to_string(),
            exit_badge: "EXIT 12B".to_string(),
            shields: vec!["I-280".to_string()],
            then: Some(NavThenManeuver {
                kind: "turn".to_string(),
                dir: "left".to_string(),
                dist: "400".to_string(),
                unit: "ft".to_string(),
                metres: Some(122.0),
            }),
            ..Default::default()
        }),
        lanes: Some(NavLanes {
            lanes: vec![
                NavLaneItem {
                    follows: vec![],
                    others: vec!["straight".to_string()],
                    hi: false,
                    info: None,
                },
                NavLaneItem {
                    follows: vec![],
                    others: vec!["straight".to_string()],
                    hi: false,
                    info: None,
                },
                NavLaneItem {
                    follows: vec!["slight_right".to_string()],
                    others: vec!["straight".to_string()],
                    hi: true,
                    info: None,
                },
                NavLaneItem {
                    follows: vec!["slight_right".to_string()],
                    others: vec![],
                    hi: true,
                    info: None,
                },
            ],
            markers: vec![],
            rec: vec![2, 3],
            ego_lane: Some(2),
            next: vec![
                NavLaneItem {
                    follows: vec![],
                    others: vec!["straight".to_string()],
                    hi: false,
                    info: None,
                },
                NavLaneItem {
                    follows: vec!["left".to_string()],
                    others: vec![],
                    hi: true,
                    info: None,
                },
            ],
            anim: 0.0,
        }),
        eta: Some(NavEta {
            arrival_text: "10:42".to_string(),
            remaining_dist_text: "14.2 mi".to_string(),
            travel_time_sec: Some(960),
        }),
        ..Default::default()
    }
}

fn make_turn_right_nav() -> NavSnapshot {
    NavSnapshot {
        route_active: true,
        has_lanes: true,
        maneuver: Some(NavManeuver {
            kind: "turn".to_string(),
            dir: "right".to_string(),
            dist: "350".to_string(),
            unit: "ft".to_string(),
            metres: Some(107.0),
            countdown_frac: Some(0.28),
            road: "Castro St".to_string(),
            exit_badge: String::new(),
            shields: vec!["CA-82".to_string()],
            then: Some(NavThenManeuver {
                kind: "turn".to_string(),
                dir: "left".to_string(),
                dist: "0.2".to_string(),
                unit: "mi".to_string(),
                metres: Some(320.0),
            }),
            ..Default::default()
        }),
        lanes: Some(NavLanes {
            lanes: vec![
                NavLaneItem {
                    follows: vec![],
                    others: vec!["straight".to_string()],
                    hi: false,
                    info: None,
                },
                NavLaneItem {
                    follows: vec![],
                    others: vec!["straight".to_string()],
                    hi: false,
                    info: None,
                },
                NavLaneItem {
                    follows: vec!["right".to_string()],
                    others: vec![],
                    hi: true,
                    info: None,
                },
            ],
            markers: vec![],
            rec: vec![2],
            ego_lane: Some(2),
            next: vec![],
            anim: 0.0,
        }),
        eta: Some(NavEta {
            arrival_text: "10:46".to_string(),
            remaining_dist_text: "3.1 mi".to_string(),
            travel_time_sec: Some(420),
        }),
        ..Default::default()
    }
}

fn make_traffic_alert() -> HudHazardAlert {
    HudHazardAlert {
        id: "traffic_jam".to_string(),
        source: "nav".to_string(),
        icon: "traffic".to_string(),
        title: "Heavy Traffic".to_string(),
        subtitle: "+6 min".to_string(),
        dist: Some("0.5".to_string()),
        unit: Some("mi".to_string()),
        severity: "warn".to_string(),
        inside: true,
        presentation: "traffic".to_string(),
        traffic: Some(TrafficRibbon {
            segments: vec![
                TrafficSegment {
                    flow: "yellow".to_string(),
                    weight: 0.28,
                },
                TrafficSegment {
                    flow: "orange".to_string(),
                    weight: 0.27,
                },
                TrafficSegment {
                    flow: "red".to_string(),
                    weight: 0.25,
                },
                TrafficSegment {
                    flow: "green".to_string(),
                    weight: 0.20,
                },
            ],
            length_m: 1400.0,
            length_dist: "0.9".to_string(),
            length_unit: "mi".to_string(),
            delay_sec: 360,
            delay_text: "+6m".to_string(),
            severity_level: "heavy".to_string(),
            progress_frac: 0.36,
        }),
        ..Default::default()
    }
}

fn make_hazard_camera_alert() -> HudHazardAlert {
    HudHazardAlert {
        id: "speed_cam".to_string(),
        source: "hazard".to_string(),
        icon: "camera".to_string(),
        title: "Speed Camera".to_string(),
        subtitle: "65 mph".to_string(),
        dist: Some("600".to_string()),
        unit: Some("ft".to_string()),
        severity: "warn".to_string(),
        presentation: "hazard".to_string(),
        ..Default::default()
    }
}

#[test]
fn hud_v9_four_states_keepouts_and_yield_invariants() {
    let mut fonts = FontEngine::new(None, None);
    let units = ResolvedUnits::default();
    let settings = Settings::default();
    let traffic = make_traffic_alert();

    // State 1: Cruising (no nav, EV drive 18.5 kW — NO '+' sign!)
    let mut t1 = TelemetrySnapshot {
        speed_kmh: Some(93.0),
        hv_kw: Some(18.5),
        ev_power_kw: Some(18.5),
        soc: Some(72.0),
        stage: Some("D".to_string()),
        program: Some("D".to_string()),
        gear: Some(5),
        drive_mode: "comfort".to_string(),
        headway: HeadwaySnapshot {
            active: true,
            gap_m: Some(38.0),
            headway_sec: Some(1.4),
            ..Default::default()
        },
        ..Default::default()
    };
    let p1 = VehicleProfileSnapshot {
        vehicle_type: "phev".to_string(),
        is_ev: true,
        engine_on: false,
        has_hud: true,
        ..Default::default()
    };
    let (cv1, out1) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t1,
            profile: &p1,
            eff_ev_km_per_kwh: Some(6.1),
            eff_fuel_l_per_100km: None,
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: false,
            show_nav: false,
            active_alert: None,
            ice_charge_kw: 0.0,
        },
    );
    assert_eq!(out1.state, HudLayoutState::Cruising);
    assert!(!out1.left_yielded);
    assert!(!out1.right_slot_has_bolt);
    assert_eq!(out1.right_slot_lines, vec!["18.5 kW"]);
    assert!(out1.right_bar_drive_segs >= 2);
    assert_eq!(out1.left_bar_regen_segs, 0);
    assert_hud_safe_window_invariants("State 1 Cruising", &cv1, false);

    // State 2: Full-Width Nav + Blended Braking (telemetry priority keeps ⚡ +32.0 kW, NEVER brake bar!)
    t1.nav = make_keep_right_nav();
    t1.hv_kw = Some(-32.0);
    t1.regen_kw = Some(32.0);
    t1.friction_g = 0.22;
    t1.brake_bar = Some(28.0);
    let (cv2, out2) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t1,
            profile: &p1,
            eff_ev_km_per_kwh: Some(12.0),
            eff_fuel_l_per_100km: None,
            is_dfco: false,
            is_ev_regen: true,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 0.0,
        },
    );
    assert_eq!(out2.state, HudLayoutState::FullWidthNav);
    assert!(out2.right_slot_has_bolt, "regen kW must display lightning bolt");
    assert!(
        out2.right_slot_lines[0].starts_with('+'),
        "regen kW must start with '+', got {:?}",
        out2.right_slot_lines
    );
    assert!(
        !out2.right_slot_lines.iter().any(|s| s.contains("bar")),
        "telemetry priority must never displace regen kW with numeric brake bar"
    );
    assert!(out2.left_bar_regen_segs > 0 && out2.left_bar_friction_segs > 0);
    assert_hud_safe_window_invariants("State 2 Full-Width Nav", &cv2, false);

    // State 3: ADAS Active + Nav (hud_left_occupied=true -> x=128..402, y=202..286 100% transparent!)
    // + Simultaneous PHEV ICE Drive + HV Charging (dual-line right slot + dual-sided bar!)
    let mut t3 = t1.clone();
    t3.rpm = Some(2450.0);
    t3.hv_kw = Some(-8.4);
    t3.charge_kw = Some(8.4);
    t3.ice_power_kw = Some(55.0);
    t3.friction_g = 0.0;
    t3.brake_bar = None;
    t3.regen_kw = None;
    let p3 = VehicleProfileSnapshot {
        vehicle_type: "phev".to_string(),
        is_ev: false,
        engine_on: true,
        has_hud: true,
        ..Default::default()
    };
    let (cv3, out3) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t3,
            profile: &p3,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(8.4),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: true,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 8.4,
        },
    );
    assert_eq!(out3.state, HudLayoutState::YieldedNav);
    assert!(out3.left_yielded);
    assert!(out3.right_slot_has_bolt);
    assert_eq!(out3.right_slot_lines.len(), 2);
    assert!(out3.right_slot_lines[0].contains("RPM"));
    assert!(out3.right_slot_lines[1].starts_with('+'));
    assert!(out3.left_bar_charge_segs > 0 && out3.right_bar_drive_segs > 0);
    // Compact top-left nav strip y=144..198 MUST have painted pixels while y=202..286 has ZERO!
    assert!(
        count_opaque_in_world_box(&cv3, [128, 144, 402, 198]) > 150,
        "compact top-left nav strip must be painted when yielded"
    );
    assert_hud_safe_window_invariants("State 3 ADAS Yielded", &cv3, true);

    // State 4: M-Sport HUD + Nav + Pure ICE Dual Telemetry (RPM + Boost psi even while braking!)
    let mut t4 = t3.clone();
    t4.drive_mode = "sport".to_string();
    t4.rpm = Some(4180.0);
    t4.boost_bar = Some(0.98);
    t4.hv_kw = None;
    t4.charge_kw = None;
    t4.friction_g = 0.30;
    t4.brake_bar = Some(35.0);
    t4.program = Some("S".to_string());
    t4.gear = Some(4);
    let p4 = VehicleProfileSnapshot {
        vehicle_type: "ice".to_string(),
        is_ev: false,
        engine_on: true,
        has_hud: true,
        ..Default::default()
    };
    let (cv4, out4) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t4,
            profile: &p4,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(13.2),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: true,
            show_nav: true,
            active_alert: Some(&make_hazard_camera_alert()),
            ice_charge_kw: 0.0,
        },
    );
    assert_eq!(out4.state, HudLayoutState::YieldedNav);
    assert_eq!(out4.theme, HudAccentTheme::Crimson);
    assert_eq!(out4.right_slot_lines.len(), 2);
    assert!(out4.right_slot_lines[0].contains("RPM"));
    assert!(
        out4.right_slot_lines[1].contains("psi") || out4.right_slot_lines[1].contains("bar"),
        "ICE sport mode must display boost instead of numeric brake bar, got {:?}",
        out4.right_slot_lines
    );
    assert!(out4.left_bar_friction_segs > 0);
    assert_hud_safe_window_invariants("State 4 M-Sport Yielded", &cv4, true);
}

#[test]
fn hud_v9_all_powertrain_bar_states_and_f_series_scaling() {
    let mut fonts = FontEngine::new(None, None);
    let units = ResolvedUnits::default();
    let mut settings = Settings::default();

    // 48V MHEV coasting recuperation
    let mut t_mhev = TelemetrySnapshot {
        speed_kmh: Some(80.0),
        rpm: Some(1250.0),
        recuperation_48v_pct: Some(68.0),
        stage: Some("D".to_string()),
        gear: Some(7),
        drive_mode: "eco".to_string(),
        ..Default::default()
    };
    let p_ice = VehicleProfileSnapshot {
        vehicle_type: "ice".to_string(),
        is_ev: false,
        engine_on: true,
        has_hud: true,
        ..Default::default()
    };
    let mut cv = Canvas::new(HUD_SAFE_W, HUD_SAFE_H);
    let out_mhev = paint_v9_hud(
        &mut cv,
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_mhev,
            profile: &p_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(0.0),
            is_dfco: true,
            is_ev_regen: false,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: false,
            show_nav: false,
            active_alert: None,
            ice_charge_kw: 0.0,
        },
    );
    assert_eq!(out_mhev.theme, HudAccentTheme::Cyan);
    assert!(out_mhev.left_bar_regen_segs >= 4);

    // 12V ICE with alternator BER pulse + Classic Amber theme override
    settings.hud_color_theme = "amber".to_string();
    t_mhev.recuperation_48v_pct = None;
    t_mhev.recuperation_12v_pct = Some(80.0);
    let out_12v = paint_v9_hud(
        &mut cv,
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_mhev,
            profile: &p_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(7.5),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings,
            lang: "en",
            hud_left_occupied: false,
            show_nav: false,
            active_alert: None,
            ice_charge_kw: 0.0,
        },
    );
    assert_eq!(out_12v.theme, HudAccentTheme::Amber);
    assert!(
        (1..=2).contains(&out_12v.left_bar_regen_segs),
        "12V BER pulse should light 1..=2 subtle emerald segments, got {}",
        out_12v.left_bar_regen_segs
    );

    // F-Series 480x240 bilinear scaling (560x280 -> 420x210)
    let scaled = scale_hud_canvas(&cv, 420, 210);
    assert_eq!((scaled.w, scaled.h), (420, 210));
    let mut non_zero = 0usize;
    for y in 0..scaled.h {
        for x in 0..scaled.w {
            if scaled.pixel(x, y)[3] > 0 {
                non_zero += 1;
            }
        }
    }
    assert!(non_zero > 200, "scaled F-Series HUD must preserve crisp telemetry");
}

/// Draw a subtle realistic windshield backdrop + stock BMW bottom-left speed/SLI + optional
/// BMW ADAS or M-Sport left graphic into an 800x480 composite tile, then alpha-blend our real
/// rendered v9 HUD canvas on top so visual inspection matches `design/hud_blueprint_*.png`!
fn build_hud_preview_tile(
    fonts: &mut FontEngine,
    title: &str,
    hud800: &Canvas,
    speed_text: &str,
    adas_mockup: Option<&str>,
) -> Canvas {
    let mut tile = Canvas::new(800, 480);
    // Dark tinted automotive windshield night sky + horizon road gradient
    tile.fill_grad_v(0, 0, 800, 280, Rgba::rgb(12, 18, 30), Rgba::rgb(20, 28, 42));
    tile.fill_grad_v(0, 280, 800, 200, Rgba::rgb(18, 24, 34), Rgba::rgb(8, 12, 18));

    // Subtle safe-window boundary guide (x=120..680, y=100..380)
    tile.stroke_round_rect(
        HUD_SAFE_X as f32,
        HUD_SAFE_Y as f32,
        HUD_SAFE_W as f32,
        HUD_SAFE_H as f32,
        8.0,
        1.0,
        Rgba::new(110, 140, 180, 52),
    );

    // Header label above safe window
    tile.text(
        fonts,
        title,
        24.0,
        36.0,
        19.0,
        Rgba::rgb(192, 216, 244),
        FontStyle::Bold,
        TextAlign::Left,
    );

    // Stock BMW bottom-left Speed + SLI placeholder strictly inside x=120..402, y=290..380
    // (proves zero overlap with our rendered HUD!)
    tile.text(
        fonts,
        speed_text,
        248.0,
        348.0,
        52.0,
        Rgba::new(230, 236, 244, 175),
        FontStyle::Num,
        TextAlign::Right,
    );
    tile.text(
        fonts,
        "mph",
        256.0,
        348.0,
        16.0,
        Rgba::new(172, 186, 204, 155),
        FontStyle::Label,
        TextAlign::Left,
    );
    // Stock BMW Speed Limit Info badge (65)
    tile.round_rect(316.0, 306.0, 46.0, 54.0, 6.0, Rgba::new(236, 240, 246, 170));
    tile.stroke_round_rect(318.0, 308.0, 42.0, 50.0, 5.0, 2.0, Rgba::new(22, 26, 34, 180));
    tile.text(
        fonts,
        "65",
        339.0,
        348.0,
        24.0,
        Rgba::new(16, 20, 28, 210),
        FontStyle::Bold,
        TextAlign::Center,
    );

    // Optional stock BMW ADAS or M-Sport rev bar strictly inside yielded rect x=128..402, y=202..286
    if let Some(kind) = adas_mockup {
        tile.stroke_round_rect(128.0, 202.0, 274.0, 84.0, 6.0, 1.0, Rgba::new(72, 224, 152, 85));
        if kind == "adas" {
            // Subtle stock BMW green lane lines + lead car box
            tile.line(180.0, 280.0, 224.0, 214.0, 3.0, Rgba::new(62, 222, 138, 145));
            tile.line(350.0, 280.0, 306.0, 214.0, 3.0, Rgba::new(62, 222, 138, 145));
            tile.round_rect(246.0, 222.0, 38.0, 22.0, 5.0, Rgba::new(196, 212, 228, 150));
            tile.text(
                fonts,
                "BMW ADAS (YIELDED ZONE)",
                265.0,
                274.0,
                11.0,
                Rgba::new(112, 228, 168, 150),
                FontStyle::Bold,
                TextAlign::Center,
            );
        } else {
            // Subtle stock BMW M-Sport horizontal shift lights / rev strip
            for i in 0..14 {
                let c = if i >= 11 {
                    Rgba::new(238, 68, 68, 165)
                } else if i >= 8 {
                    Rgba::new(248, 178, 52, 160)
                } else {
                    Rgba::new(228, 236, 246, 140)
                };
                tile.slanted_segment(146.0 + i as f32 * 17.0, 226.0, 12.0, 16.0, 3.0, c);
            }
            tile.text(
                fonts,
                "BMW M-SPORT REV BAR (YIELDED ZONE)",
                265.0,
                268.0,
                11.0,
                Rgba::new(245, 134, 118, 155),
                FontStyle::Bold,
                TextAlign::Center,
            );
        }
    }

    // Alpha-blend our real rendered 800x480 HUD canvas directly on top!
    tile.blit_rgba(0, 0, hud800.w, hud800.h, &hud800.data);
    tile
}

#[test]
fn dump_hud_v9_visual_verification_boards_if_requested() {
    let Ok(out_dir) = std::env::var("CLUSTER_RENDER_DUMP_DIR") else {
        return;
    };
    let dir = PathBuf::from(out_dir);
    let mut fonts = FontEngine::new(None, None);
    let units = ResolvedUnits::default();
    let traffic = make_traffic_alert();
    let cam_alert = make_hazard_camera_alert();

    // =========================================================================
    // BOARD 1: 4 Adaptive States (matching design/hud_blueprint_states.png)
    // =========================================================================
    let settings_auto = Settings::default();

    // S1: Cruising (EV Comfort, 18.5 kW, optical headway above speed)
    let t_s1 = TelemetrySnapshot {
        speed_kmh: Some(93.0),
        hv_kw: Some(18.5),
        ev_power_kw: Some(18.5),
        soc: Some(74.0),
        stage: Some("D".to_string()),
        program: Some("D".to_string()),
        gear: Some(5),
        drive_mode: "comfort".to_string(),
        headway: HeadwaySnapshot {
            active: true,
            gap_m: Some(38.0),
            headway_sec: Some(1.4),
            ..Default::default()
        },
        ..Default::default()
    };
    let p_ev = VehicleProfileSnapshot {
        vehicle_type: "phev".to_string(),
        is_ev: true,
        engine_on: false,
        has_hud: true,
        ..Default::default()
    };
    let (h1, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_s1,
            profile: &p_ev,
            eff_ev_km_per_kwh: Some(6.1),
            eff_fuel_l_per_100km: None,
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: false,
            show_nav: false,
            active_alert: None,
            ice_charge_kw: 0.0,
        },
    );

    // S2: Full-Width Nav + Blended Braking (Keep-Right fork + Traffic ribbon + 2-tier lanes + ⚡ +32.0 kW)
    let mut t_s2 = t_s1.clone();
    t_s2.nav = make_keep_right_nav();
    t_s2.hv_kw = Some(-32.0);
    t_s2.regen_kw = Some(32.0);
    t_s2.friction_g = 0.24;
    t_s2.brake_bar = Some(26.0);
    t_s2.headway.headway_sec = Some(1.2);
    let (h2, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_s2,
            profile: &p_ev,
            eff_ev_km_per_kwh: Some(9.8),
            eff_fuel_l_per_100km: None,
            is_dfco: false,
            is_ev_regen: true,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 0.0,
        },
    );

    // S3: ADAS Active + Nav Yielded + Simultaneous PHEV ICE Drive + HV Charging
    let mut t_s3 = t_s2.clone();
    t_s3.rpm = Some(2450.0);
    t_s3.hv_kw = Some(-8.4);
    t_s3.charge_kw = Some(8.4);
    t_s3.ice_power_kw = Some(58.0);
    t_s3.friction_g = 0.0;
    t_s3.brake_bar = None;
    t_s3.regen_kw = None;
    let p_phev_ice = VehicleProfileSnapshot {
        vehicle_type: "phev".to_string(),
        is_ev: false,
        engine_on: true,
        has_hud: true,
        ..Default::default()
    };
    let (h3, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_s3,
            profile: &p_phev_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(8.2),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: true,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 8.4,
        },
    );

    // S4: M-Sport HUD + Nav Yielded + ICE Sport Crimson Dual Telemetry (RPM + Boost)
    let mut t_s4 = t_s3.clone();
    t_s4.drive_mode = "sport".to_string();
    t_s4.rpm = Some(4380.0);
    t_s4.boost_bar = Some(1.04);
    t_s4.hv_kw = None;
    t_s4.charge_kw = None;
    t_s4.program = Some("S".to_string());
    t_s4.gear = Some(4);
    t_s4.headway.headway_sec = Some(0.9);
    let p_ice = VehicleProfileSnapshot {
        vehicle_type: "ice".to_string(),
        is_ev: false,
        engine_on: true,
        has_hud: true,
        ..Default::default()
    };
    let (h4, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_s4,
            profile: &p_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(13.8),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: true,
            show_nav: true,
            active_alert: Some(&cam_alert),
            ice_charge_kw: 0.0,
        },
    );

    let tiles_states = [
        build_hud_preview_tile(&mut fonts, "STATE 1: CRUISING (EV DRIVE + HEADWAY)", &h1, "58", None),
        build_hud_preview_tile(&mut fonts, "STATE 2: FULL-WIDTH NAV + BLENDED BRAKING", &h2, "54", None),
        build_hud_preview_tile(&mut fonts, "STATE 3: ADAS ACTIVE + PHEV DUAL ICE/CHARGE", &h3, "62", Some("adas")),
        build_hud_preview_tile(&mut fonts, "STATE 4: M-SPORT HUD + ICE SPORT TELEMETRY", &h4, "68", Some("msport")),
    ];
    let mut board_states = Canvas::new(800 * 2 + 24, 480 * 2 + 24);
    board_states.clear(Rgba::rgb(4, 7, 12));
    for (i, tile) in tiles_states.iter().enumerate() {
        let ox = (i % 2) as i32 * 808 + 8;
        let oy = (i / 2) as i32 * 488 + 8;
        board_states.blit_rgba(ox, oy, tile.w, tile.h, &tile.data);
    }
    board_states
        .save_png(&dir.join("hud_v9_states_render.png"))
        .expect("save hud_v9_states_render.png");

    // =========================================================================
    // BOARD 2: 4 Driving-Mode Themes (matching design/hud_blueprint_modes.png)
    // =========================================================================
    // M1: Comfort Platinum — PHEV ICE + HV Charge
    let (m1, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_s3,
            profile: &p_phev_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(8.4),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 8.4,
        },
    );

    // M2: Eco Cyan — Pure Regen + 90° Right Turn
    let mut t_m2 = t_s1.clone();
    t_m2.drive_mode = "eco".to_string();
    t_m2.nav = make_turn_right_nav();
    t_m2.ev_power_kw = None;
    t_m2.hv_kw = Some(-24.6);
    t_m2.regen_kw = Some(24.6);
    t_m2.gear = Some(4);
    t_m2.headway.headway_sec = Some(1.7);
    let (m2, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_m2,
            profile: &p_ev,
            eff_ev_km_per_kwh: Some(8.6),
            eff_fuel_l_per_100km: None,
            is_dfco: false,
            is_ev_regen: true,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: None,
            ice_charge_kw: 0.0,
        },
    );

    // M3: Sport Crimson — PHEV Boost + HV Charge
    let mut t_m3 = t_s3.clone();
    t_m3.drive_mode = "sport".to_string();
    t_m3.rpm = Some(4620.0);
    t_m3.boost_bar = Some(1.12);
    t_m3.program = Some("S".to_string());
    t_m3.gear = Some(3);
    t_m3.charge_kw = Some(11.2);
    t_m3.ice_power_kw = Some(145.0);
    let (m3, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_m3,
            profile: &p_phev_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(14.5),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_auto,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: Some(&cam_alert),
            ice_charge_kw: 11.2,
        },
    );

    // M4: Classic Amber — 12V ICE Braking + BER pulse (RPM + Boost kept!)
    let settings_amber = Settings {
        hud_color_theme: "amber".to_string(),
        ..Settings::default()
    };
    let mut t_m4 = t_s4.clone();
    t_m4.drive_mode = "comfort".to_string();
    t_m4.rpm = Some(2180.0);
    t_m4.boost_bar = Some(0.44);
    t_m4.friction_g = 0.26;
    t_m4.brake_bar = Some(28.0);
    t_m4.recuperation_12v_pct = Some(75.0);
    t_m4.program = Some("D".to_string());
    t_m4.gear = Some(5);
    let (m4, _) = render_v9_hud_800x480(
        &mut fonts,
        &HudRenderInput {
            telemetry: &t_m4,
            profile: &p_ice,
            eff_ev_km_per_kwh: None,
            eff_fuel_l_per_100km: Some(9.2),
            is_dfco: false,
            is_ev_regen: false,
            units: &units,
            settings: &settings_amber,
            lang: "en",
            hud_left_occupied: false,
            show_nav: true,
            active_alert: Some(&traffic),
            ice_charge_kw: 0.0,
        },
    );

    let tiles_modes = [
        build_hud_preview_tile(&mut fonts, "COMFORT PLATINUM — PHEV ICE + HV CHARGE", &m1, "62", None),
        build_hud_preview_tile(&mut fonts, "ECO CYAN — EV PURE REGEN + 90 DEG TURN", &m2, "34", None),
        build_hud_preview_tile(&mut fonts, "SPORT CRIMSON — PHEV HARD DRIVE + CHARGE", &m3, "71", None),
        build_hud_preview_tile(&mut fonts, "CLASSIC AMBER — 12V ICE BRAKING + BER", &m4, "52", None),
    ];
    let mut board_modes = Canvas::new(800 * 2 + 24, 480 * 2 + 24);
    board_modes.clear(Rgba::rgb(4, 7, 12));
    for (i, tile) in tiles_modes.iter().enumerate() {
        let ox = (i % 2) as i32 * 808 + 8;
        let oy = (i / 2) as i32 * 488 + 8;
        board_modes.blit_rgba(ox, oy, tile.w, tile.h, &tile.data);
    }
    board_modes
        .save_png(&dir.join("hud_v9_modes_render.png"))
        .expect("save hud_v9_modes_render.png");
}
