//! Native **Approved v9 Adaptive HUD** renderer (Section 3 of `FEATURE_ROADMAP.md`,
//! visually verified against `design/hud_blueprint_states.png` and `design/hud_blueprint_modes.png`).
//!
//! Coordinate system:
//! - G30 `0x323` target: `800x480`, safe projection window `x=120..680 (560px), y=100..380 (280px)`.
//! - Responsive F-Series `0x373` target (`480x240`): crisp bilinear downsample of the safe window.
//! - Stock BMW bottom-left speed/SLI zone (`x=120..402, y=290..380`) is ALWAYS 100% transparent.
//! - When `left_yielded` is active (ADAS / M-Sport HUD), `x=128..402, y=202..286` is 100% transparent.

use crate::config::Settings;
use crate::render::canvas::{Canvas, Rgba, TextAlign};
use crate::render::cluster::active_warmup_badge;
use crate::render::font::{FontEngine, FontStyle};
use crate::render::i18n::tr;
use crate::render::units_fmt::{
    bolt_width, draw_lightning_bolt, format_charge_kw, format_comma_int, format_ev_eff,
    format_fuel_eff, format_power_kw, format_press, format_temp, MI_PER_KM,
};
use crate::types::{
    HeadwaySnapshot, HudHazardAlert, NavLaneItem, NavManeuver, NavSnapshot,
    ResolvedUnits, TelemetrySnapshot, VehicleProfileSnapshot,
};

pub const HUD_SAFE_X: i32 = 120;
pub const HUD_SAFE_Y: i32 = 100;
pub const HUD_SAFE_W: u32 = 560;
pub const HUD_SAFE_H: u32 = 280;

/// Left-yield keepout in world `800x480` coordinates (BMW ADAS green car/lanes & M-Sport rev bar).
pub const HUD_LEFT_YIELD_WORLD: [i32; 4] = [128, 202, 402, 286];
/// Stock BMW bottom-left speed & Speed Limit Info keepout in world `800x480` coordinates.
pub const HUD_STOCK_SPEED_WORLD: [i32; 4] = [120, 290, 402, 380];

// ---------------------------------------------------------------------------
// Layer 1 (Immutable Semantic) & Layer 2 (Driving-Mode Accent) Color System
// ---------------------------------------------------------------------------

pub mod hud_col {
    use crate::render::canvas::Rgba;

    // Layer 1 — Immutable Semantic Colors (NEVER tinted by driving mode)
    pub const LUMINOUS_WHITE: Rgba = Rgba::rgb(245, 248, 252);
    pub const MUTED_SLATE: Rgba = Rgba::rgb(138, 154, 174);
    pub const DIM_ARROW: Rgba = Rgba::rgb(96, 114, 136);
    pub const DIM_LANE: Rgba = Rgba::new(112, 130, 152, 178);
    pub const OUTLINE: Rgba = Rgba::new(2, 6, 12, 238);
    pub const GLASS_BG: Rgba = Rgba::new(10, 15, 23, 212);
    pub const GLASS_RIM: Rgba = Rgba::new(124, 142, 166, 95);

    // Semantic Regen, HV Charge, Friction Brake, Headway, Shields
    pub const REGEN_EMERALD: Rgba = Rgba::rgb(42, 224, 208);
    pub const REGEN_TEXT: Rgba = Rgba::rgb(72, 240, 184);
    pub const HV_CHARGE_CYAN: Rgba = Rgba::rgb(56, 216, 255);
    pub const BRAKE_AMBER: Rgba = Rgba::rgb(255, 179, 71);
    pub const BRAKE_ORANGE: Rgba = Rgba::rgb(249, 115, 22);
    pub const BRAKE_CRIMSON: Rgba = Rgba::rgb(239, 68, 68);
    pub const HEADWAY_SAFE: Rgba = Rgba::rgb(68, 206, 252);
    pub const HEADWAY_WARN: Rgba = Rgba::rgb(255, 184, 68);
    pub const HEADWAY_DANGER: Rgba = Rgba::rgb(242, 74, 74);
    pub const ETA_MINT: Rgba = Rgba::rgb(142, 220, 178);

    pub const EXIT_GREEN: Rgba = Rgba::rgb(21, 128, 61);
    pub const EXIT_BORDER: Rgba = Rgba::new(220, 252, 231, 245);
    pub const SHIELD_RED: Rgba = Rgba::rgb(214, 40, 40);
    pub const SHIELD_BLUE: Rgba = Rgba::rgb(29, 78, 216);
    pub const SHIELD_WHITE: Rgba = Rgba::rgb(244, 247, 251);
    pub const SHIELD_INK: Rgba = Rgba::rgb(15, 23, 42);

    pub const TRAFFIC_GREEN: Rgba = Rgba::rgb(52, 211, 153);
    pub const TRAFFIC_YELLOW: Rgba = Rgba::rgb(251, 191, 36);
    pub const TRAFFIC_ORANGE: Rgba = Rgba::rgb(251, 146, 60);
    pub const TRAFFIC_RED: Rgba = Rgba::rgb(239, 68, 68);
    pub const TRAFFIC_DARK_RED: Rgba = Rgba::rgb(198, 28, 52);
    pub const TRAFFIC_PASSED: Rgba = Rgba::new(86, 102, 122, 175);

    pub const TRACK_INACTIVE: Rgba = Rgba::new(112, 126, 144, 66);
    pub const HAIRLINE_FADE: Rgba = Rgba::new(168, 186, 208, 115);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HudAccentTheme {
    Platinum,
    Cyan,
    Crimson,
    Amber,
}

#[derive(Debug, Clone, Copy)]
pub struct HudPalette {
    pub theme: HudAccentTheme,
    /// Primary driving-mode accent (bar, countdown, ego chevron, gear underscore).
    pub primary: Rgba,
    /// Secondary highlight accent (bloom, peak right-slot metric).
    pub secondary: Rgba,
    /// Bloom RGB triplet for horizon blade.
    pub bloom_rgb: [u8; 3],
    /// Bright power bar end color.
    pub bar_high: Rgba,
}

pub fn resolve_hud_palette(hud_color_theme: &str, drive_mode: &str) -> HudPalette {
    let theme = match hud_color_theme {
        "platinum" => HudAccentTheme::Platinum,
        "cyan" => HudAccentTheme::Cyan,
        "crimson" => HudAccentTheme::Crimson,
        "amber" => HudAccentTheme::Amber,
        _ => match drive_mode.to_ascii_lowercase().as_str() {
            "eco" | "electric" => HudAccentTheme::Cyan,
            "sport" | "sport_plus" | "m" => HudAccentTheme::Crimson,
            _ => HudAccentTheme::Platinum,
        },
    };
    match theme {
        HudAccentTheme::Platinum => HudPalette {
            theme,
            primary: Rgba::rgb(138, 206, 255),
            secondary: Rgba::rgb(184, 220, 250),
            bloom_rgb: [130, 198, 250],
            bar_high: Rgba::rgb(184, 224, 255),
        },
        HudAccentTheme::Cyan => HudPalette {
            theme,
            primary: Rgba::rgb(56, 212, 255),
            secondary: Rgba::rgb(72, 240, 184),
            bloom_rgb: [56, 212, 255],
            bar_high: Rgba::rgb(72, 240, 184),
        },
        HudAccentTheme::Crimson => HudPalette {
            theme,
            primary: Rgba::rgb(255, 76, 62),
            secondary: Rgba::rgb(255, 154, 82),
            bloom_rgb: [255, 76, 62],
            bar_high: Rgba::rgb(255, 138, 66),
        },
        HudAccentTheme::Amber => HudPalette {
            theme,
            primary: Rgba::rgb(255, 154, 66),
            secondary: Rgba::rgb(245, 183, 98),
            bloom_rgb: [255, 154, 66],
            bar_high: Rgba::rgb(255, 192, 102),
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HudLayoutState {
    Cruising,
    FullWidthNav,
    YieldedNav,
}

pub fn resolve_left_yielded(hud_left_yield_setting: &str, hud_left_occupied: bool) -> bool {
    match hud_left_yield_setting {
        "always_yield" => true,
        "always_full" => false,
        _ => hud_left_occupied,
    }
}

/// Complete rendering inputs for one frame of the Approved v9 Adaptive HUD.
pub struct HudRenderInput<'a> {
    pub telemetry: &'a TelemetrySnapshot,
    pub profile: &'a VehicleProfileSnapshot,
    pub eff_ev_km_per_kwh: Option<f32>,
    pub eff_fuel_l_per_100km: Option<f32>,
    pub is_dfco: bool,
    pub is_ev_regen: bool,
    pub units: &'a ResolvedUnits,
    pub settings: &'a Settings,
    pub lang: &'a str,
    pub hud_left_occupied: bool,
    pub show_nav: bool,
    pub active_alert: Option<&'a HudHazardAlert>,
    pub ice_charge_kw: f32,
}

#[derive(Debug, Clone)]
pub struct HudRenderOutcome {
    pub state: HudLayoutState,
    pub left_yielded: bool,
    pub theme: HudAccentTheme,
    pub right_slot_lines: Vec<String>,
    pub right_slot_has_bolt: bool,
    pub left_bar_regen_segs: usize,
    pub left_bar_friction_segs: usize,
    pub left_bar_charge_segs: usize,
    pub right_bar_drive_segs: usize,
    pub warmup_badge_drawn: bool,
}

/// Paint the Approved v9 Adaptive HUD onto a `560x280` canvas representing the G30 safe
/// projection window (`world x=120..680, y=100..380`).
/// Coordinate helper `lx(wx) = wx - 120`, `ly(wy) = wy - 100`.
pub fn paint_v9_hud(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    inp: &HudRenderInput<'_>,
) -> HudRenderOutcome {
    cv.clear(Rgba::CLEAR);
    let ox = HUD_SAFE_X as f32;
    let oy = HUD_SAFE_Y as f32;

    let pal = resolve_hud_palette(&inp.settings.hud_color_theme, &inp.telemetry.drive_mode);
    let left_yielded = resolve_left_yielded(&inp.settings.hud_left_yield, inp.hud_left_occupied);
    let nav = &inp.telemetry.nav;
    let has_nav = inp.show_nav && nav.maneuver.is_some();
    let active_warmup = active_warmup_badge(&inp.telemetry.warmup);

    let state = if !has_nav {
        HudLayoutState::Cruising
    } else if left_yielded {
        HudLayoutState::YieldedNav
    } else {
        HudLayoutState::FullWidthNav
    };

    // 1. CONTEXTUAL WARM-UP / COOL-DOWN MICRO-PILL + TOP ROAD BANNER
    //    - Navigating (States 2/3/4): tucks cleanly into top-left banner pocket (`x=128, y=107..128`),
    //      strictly above the `y=138` hairline and clear of right-aligned road banner & left-yield zone.
    //    - Cruising (State 1): floats right-aligned directly above the lower-right telemetry blade
    //      (`right=674, y=262..283`), keeping forward sightline & left keepouts 100% untouched.
    let mut banner_min_left_world = 132.0f32;
    let mut warmup_badge_drawn = false;
    if let Some((phase, label)) = active_warmup {
        if has_nav {
            let pw = draw_v9_warmup_pill(cv, fonts, phase, label, 128.0 - ox, 107.0 - oy, false);
            banner_min_left_world = (128.0 + pw + 10.0).min(360.0);
        } else {
            let _ = draw_v9_warmup_pill(cv, fonts, phase, label, 674.0 - ox, 262.0 - oy, true);
        }
        warmup_badge_drawn = true;
    }

    if let Some(ref man) = nav.maneuver {
        if has_nav {
            draw_v9_road_banner(cv, fonts, man, ox, oy, banner_min_left_world);
        }
    }

    // 2. ZERO-JUMP RIGHT NAV COLUMN (x=410..678, y=141..286)
    if has_nav {
        draw_v9_right_nav_column(cv, fonts, nav, inp.active_alert, pal, inp.lang, ox, oy);
    } else if let Some(alert) = inp.active_alert {
        // Standalone hazard or traffic pill in right column while cruising
        draw_v9_alert_or_traffic_pill(cv, fonts, alert, 410.0 - ox, 142.0 - oy, 266.0, inp.lang);
    }

    // 3. ADAPTIVE LEFT ZONE + DECOUPLED OPTICAL HEADWAY
    let show_headway = inp.settings.hud_headway != "off" && inp.telemetry.headway.active;
    match state {
        HudLayoutState::Cruising => {
            if show_headway && !left_yielded {
                // Floats gracefully above BMW's 58 mph (cx=260, y=232..276)
                draw_v9_headway_block(
                    cv,
                    fonts,
                    &inp.telemetry.headway,
                    inp.units,
                    &inp.settings.hud_headway,
                    260.0 - ox,
                    232.0 - oy,
                    false,
                    true,
                    pal,
                );
            } else if show_headway && left_yielded {
                // Keep yielded ADAS/M-Sport box (y=202..286) 100% transparent!
                draw_v9_headway_block(
                    cv,
                    fonts,
                    &inp.telemetry.headway,
                    inp.units,
                    &inp.settings.hud_headway,
                    348.0 - ox,
                    152.0 - oy,
                    true,
                    false,
                    pal,
                );
            }
        }
        HudLayoutState::FullWidthNav => {
            if let Some(ref man) = nav.maneuver {
                draw_v9_left_nav_full(cv, fonts, man, nav, pal, ox, oy);
            }
            if show_headway {
                // Lower-left right-side beside ETA (cx=336, y=244..280)
                draw_v9_headway_block(
                    cv,
                    fonts,
                    &inp.telemetry.headway,
                    inp.units,
                    &inp.settings.hud_headway,
                    336.0 - ox,
                    244.0 - oy,
                    true,
                    false,
                    pal,
                );
            }
        }
        HudLayoutState::YieldedNav => {
            // Strictly inside y=144..198 so x=128..402, y=202..286 stays 100% TRANSPARENT!
            if let Some(ref man) = nav.maneuver {
                draw_v9_left_nav_compact(cv, fonts, man, pal, ox, oy);
            }
            if show_headway {
                // Vertical hairline divider at x=288 + compact headway centered over ADAS car (cx=348, y=150..194)
                cv.fill_grad_v(
                    (288.0 - ox) as i32,
                    (150.0 - oy) as i32,
                    1,
                    42,
                    Rgba::new(168, 188, 212, 24),
                    Rgba::new(168, 188, 212, 95),
                );
                draw_v9_headway_block(
                    cv,
                    fonts,
                    &inp.telemetry.headway,
                    inp.units,
                    &inp.settings.hud_headway,
                    348.0 - ox,
                    151.0 - oy,
                    true,
                    false,
                    pal,
                );
            }
        }
    }

    // 4. PERMANENT LOWER-RIGHT TELEMETRY BLADE (x=406..676, y=290..366) — ZERO JUMP ACROSS ALL STATES!
    let (slot_lines, slot_bolt, bar_counts) = draw_v9_telemetry_blade(cv, fonts, inp, pal, ox, oy);

    // Safety invariant: enforce zero-leak pixel clip on stock BMW bottom-left speed zone
    // and (when yielded) the ADAS/M-Sport left yield zone.
    clear_world_rect(cv, HUD_STOCK_SPEED_WORLD, HUD_SAFE_X, HUD_SAFE_Y);
    if left_yielded {
        clear_world_rect(cv, HUD_LEFT_YIELD_WORLD, HUD_SAFE_X, HUD_SAFE_Y);
    }

    HudRenderOutcome {
        state,
        left_yielded,
        theme: pal.theme,
        right_slot_lines: slot_lines,
        right_slot_has_bolt: slot_bolt,
        left_bar_regen_segs: bar_counts.0,
        left_bar_friction_segs: bar_counts.1,
        left_bar_charge_segs: bar_counts.2,
        right_bar_drive_segs: bar_counts.3,
        warmup_badge_drawn,
    }
}

fn clear_world_rect(cv: &mut Canvas, world_box: [i32; 4], safe_x: i32, safe_y: i32) {
    let x0 = (world_box[0] - safe_x).clamp(0, cv.w as i32) as usize;
    let y0 = (world_box[1] - safe_y).clamp(0, cv.h as i32) as usize;
    let x1 = (world_box[2] - safe_x).clamp(0, cv.w as i32) as usize;
    let y1 = (world_box[3] - safe_y).clamp(0, cv.h as i32) as usize;
    let w = cv.w as usize;
    for y in y0..y1 {
        let row = y * w * 4;
        cv.data[row + x0 * 4..row + x1 * 4].fill(0);
    }
}

/// Bilinearly scale a rendered `560x280` v9 HUD safe-window canvas to fit F-Series `0x373` (`480x240`,
/// safe window `420x210` at `(30, 15)`).
pub fn scale_hud_canvas(src: &Canvas, dst_w: u32, dst_h: u32) -> Canvas {
    let mut dst = Canvas::new(dst_w, dst_h);
    if src.w == 0 || src.h == 0 || dst_w == 0 || dst_h == 0 {
        return dst;
    }
    let sx_ratio = src.w as f32 / dst_w as f32;
    let sy_ratio = src.h as f32 / dst_h as f32;
    for y in 0..dst_h {
        let sy = ((y as f32 + 0.5) * sy_ratio - 0.5).clamp(0.0, (src.h - 1) as f32);
        let iy0 = sy.floor() as u32;
        let iy1 = (iy0 + 1).min(src.h - 1);
        let fy = sy - iy0 as f32;
        for x in 0..dst_w {
            let sx = ((x as f32 + 0.5) * sx_ratio - 0.5).clamp(0.0, (src.w - 1) as f32);
            let ix0 = sx.floor() as u32;
            let ix1 = (ix0 + 1).min(src.w - 1);
            let fx = sx - ix0 as f32;
            let p00 = src.pixel(ix0, iy0);
            let p10 = src.pixel(ix1, iy0);
            let p01 = src.pixel(ix0, iy1);
            let p11 = src.pixel(ix1, iy1);
            let w00 = (1.0 - fx) * (1.0 - fy);
            let w10 = fx * (1.0 - fy);
            let w01 = (1.0 - fx) * fy;
            let w11 = fx * fy;
            // Premultiplied-alpha bilinear filter avoids dark halos on transparent edges
            let a00 = f32::from(p00[3]) * w00;
            let a10 = f32::from(p10[3]) * w10;
            let a01 = f32::from(p01[3]) * w01;
            let a11 = f32::from(p11[3]) * w11;
            let a_sum = a00 + a10 + a01 + a11;
            if a_sum <= 0.5 {
                continue;
            }
            let r = (f32::from(p00[0]) * a00 + f32::from(p10[0]) * a10 + f32::from(p01[0]) * a01 + f32::from(p11[0]) * a11) / a_sum;
            let g = (f32::from(p00[1]) * a00 + f32::from(p10[1]) * a10 + f32::from(p01[1]) * a01 + f32::from(p11[1]) * a11) / a_sum;
            let b = (f32::from(p00[2]) * a00 + f32::from(p10[2]) * a10 + f32::from(p01[2]) * a01 + f32::from(p11[2]) * a11) / a_sum;
            dst.set_pixel_raw(x as i32, y as i32, Rgba::new(r.round() as u8, g.round() as u8, b.round() as u8, a_sum.round().min(255.0) as u8));
        }
    }
    dst
}

// ---------------------------------------------------------------------------
// Component 1: Top Road Banner (Exit Badge + Highway Shields + Street + Hairline)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ParsedShield {
    kind: &'static str,
    num: String,
}

fn parse_shield_token(raw: &str) -> Option<ParsedShield> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some((k, n)) = s.split_once(':') {
        let kind = match k.to_ascii_lowercase().as_str() {
            "interstate" | "i" => "interstate",
            "state" | "ca" | "sr" => "state",
            "eu_green" | "e" => "eu_green",
            "eu_blue" | "a" => "eu_blue",
            _ => "us",
        };
        if !n.trim().is_empty() {
            return Some(ParsedShield {
                kind,
                num: n.trim().to_ascii_uppercase(),
            });
        }
    }
    let up = s.to_ascii_uppercase();
    if let Some(rest) = up.strip_prefix("I-").or_else(|| up.strip_prefix("I ")) {
        return Some(ParsedShield {
            kind: "interstate",
            num: rest.trim().to_string(),
        });
    }
    if let Some(rest) = up.strip_prefix("US-").or_else(|| up.strip_prefix("US ")) {
        return Some(ParsedShield {
            kind: "us",
            num: rest.trim().to_string(),
        });
    }
    if let Some(rest) = up.strip_prefix("CA-").or_else(|| up.strip_prefix("SR-")) {
        return Some(ParsedShield {
            kind: "state",
            num: rest.trim().to_string(),
        });
    }
    if up.starts_with('E') && up.len() >= 2 && up[1..].chars().all(|c| c.is_ascii_digit()) {
        return Some(ParsedShield {
            kind: "eu_green",
            num: up,
        });
    }
    if up.starts_with('A') && up.len() >= 2 && up[1..].chars().all(|c| c.is_ascii_digit()) {
        return Some(ParsedShield {
            kind: "eu_blue",
            num: up,
        });
    }
    Some(ParsedShield {
        kind: "state",
        num: up,
    })
}

fn measure_exit_badge(fonts: &mut FontEngine, badge: &str, sz: f32) -> f32 {
    (fonts.measure_text(badge, FontStyle::Bold, sz, 0.0) + 16.0)
        .round()
        .max(34.0)
}

fn draw_exit_badge(cv: &mut Canvas, fonts: &mut FontEngine, badge: &str, x: f32, y: f32, h: f32, sz: f32) -> f32 {
    let bw = measure_exit_badge(fonts, badge, sz);
    cv.round_rect(x - 1.0, y - 1.0, bw + 2.0, h + 2.0, 7.0, hud_col::OUTLINE);
    cv.round_rect(x, y, bw, h, 6.0, hud_col::EXIT_GREEN);
    cv.stroke_round_rect(x + 1.0, y + 1.0, bw - 2.0, h - 2.0, 5.0, 1.5, hud_col::EXIT_BORDER);
    cv.text(fonts, badge, x + bw * 0.5, y + h - 7.0, sz, Rgba::rgb(248, 252, 250), FontStyle::Bold, TextAlign::Center);
    bw
}

fn measure_shield(fonts: &mut FontEngine, sh: &ParsedShield, _h: f32) -> f32 {
    let sz = if sh.num.len() >= 3 { 16.0 } else { 18.0 };
    let pad = if sh.kind == "state" { 20.0 } else { 16.0 };
    let min_w = if sh.kind == "state" { 42.0 } else { 38.0 };
    (fonts.measure_text(&sh.num, FontStyle::Bold, sz, 0.0) + pad).round().max(min_w)
}

fn draw_road_shield(cv: &mut Canvas, fonts: &mut FontEngine, sh: &ParsedShield, x: f32, y: f32, h: f32) -> f32 {
    let bw = measure_shield(fonts, sh, h);
    let sz = if sh.num.len() >= 3 { 16.0 } else { 18.0 };
    if sh.kind == "state" {
        let ph = h - 4.0;
        let py = y + 2.0;
        let rad = (ph * 0.5).floor();
        cv.round_rect(x - 1.0, py - 1.0, bw + 2.0, ph + 2.0, rad + 1.0, hud_col::OUTLINE);
        cv.round_rect(x, py, bw, ph, rad, hud_col::SHIELD_WHITE);
        cv.stroke_round_rect(x + 1.0, py + 1.0, bw - 2.0, ph - 2.0, (rad - 1.0).max(2.0), 1.5, hud_col::SHIELD_INK);
        cv.text(fonts, &sh.num, x + bw * 0.5, py + ph - 6.0, sz, hud_col::SHIELD_INK, FontStyle::Bold, TextAlign::Center);
        return bw;
    }
    if sh.kind == "eu_blue" || sh.kind == "eu_green" {
        let fill = if sh.kind == "eu_green" { hud_col::EXIT_GREEN } else { hud_col::SHIELD_BLUE };
        cv.round_rect(x - 1.0, y - 1.0, bw + 2.0, h + 2.0, 7.0, hud_col::OUTLINE);
        cv.round_rect(x, y, bw, h, 6.0, fill);
        cv.stroke_round_rect(x + 1.0, y + 1.0, bw - 2.0, h - 2.0, 5.0, 1.5, hud_col::SHIELD_WHITE);
        cv.text(fonts, &sh.num, x + bw * 0.5, y + h - 7.0, sz, hud_col::SHIELD_WHITE, FontStyle::Bold, TextAlign::Center);
        return bw;
    }
    // Scanline-filled Interstate (red crown + blue body) or US white shield
    let cx = x + bw * 0.5;
    let hw_max = bw * 0.5;
    let hi = h.round() as i32;
    let crown_h = (h * 0.27).round().max(6.0) as i32;
    let xi = x.round() as i32;
    let yi = y.round() as i32;
    let _ = xi;
    for row in -1..=hi {
        let py = yi + row;
        let t = ((row as f32 + 0.5) / h).clamp(0.0, 1.0);
        let hw = if sh.kind == "interstate" {
            if t < 0.14 {
                hw_max * (0.86 + 0.14 * (t / 0.14))
            } else if t < 0.56 {
                hw_max
            } else {
                let u = (t - 0.56) / 0.44;
                hw_max * (1.0 - u * u).max(0.0).powf(0.72).max(0.08)
            }
        } else if t < 0.60 {
            hw_max
        } else {
            let u = (t - 0.60) / 0.40;
            hw_max * (1.0 - u * u).max(0.0).powf(0.75).max(0.08)
        };
        let xl = (cx - hw).round() as i32;
        let xr = (cx + hw).round() as i32;
        if row == -1 || row == hi {
            for px in xl..=xr {
                cv.set_pixel_raw(px, py, hud_col::OUTLINE);
            }
            continue;
        }
        cv.set_pixel_raw(xl - 1, py, hud_col::OUTLINE);
        cv.set_pixel_raw(xr + 1, py, hud_col::OUTLINE);
        let top_bot = row <= 1 || row >= hi - 2;
        let bcol = if sh.kind == "us" { hud_col::SHIELD_INK } else { hud_col::SHIELD_WHITE };
        for px in xl..=xr {
            let c = if top_bot || px <= xl + 1 || px >= xr - 1 {
                bcol
            } else if sh.kind == "interstate" {
                if row == crown_h {
                    hud_col::SHIELD_WHITE
                } else if row < crown_h {
                    hud_col::SHIELD_RED
                } else {
                    hud_col::SHIELD_BLUE
                }
            } else {
                hud_col::SHIELD_WHITE
            };
            cv.set_pixel_raw(px, py, c);
        }
    }
    let tc = if sh.kind == "us" { hud_col::SHIELD_INK } else { hud_col::SHIELD_WHITE };
    cv.text(fonts, &sh.num, cx, y + h - 5.5, sz, tc, FontStyle::Bold, TextAlign::Center);
    bw
}

/// Contextual Warm-Up (`WARM ~4m`) / Turbo Cool-Down (`COOL 45s`) semantic micro-pill.
/// Returns the rendered pill width so adjacent HUD elements (road banner) keep clean separation.
fn draw_v9_warmup_pill(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    phase: &str,
    label: &str,
    anchor_x: f32,
    y0: f32,
    right_align: bool,
) -> f32 {
    let is_cool = phase == "cooldown";
    let (bg, rim, dot, txt) = if is_cool {
        (
            Rgba::new(34, 19, 8, 220),
            Rgba::new(255, 179, 71, 232),
            hud_col::BRAKE_AMBER,
            Rgba::rgb(255, 218, 156),
        )
    } else {
        (
            Rgba::new(10, 22, 36, 218),
            Rgba::new(91, 200, 255, 225),
            Rgba::rgb(91, 200, 255),
            Rgba::rgb(198, 236, 255),
        )
    };
    let h = 21.0f32;
    let dot_pad = 16.0f32;
    let right_pad = 9.0f32;
    let max_w = 128.0f32;
    let (fit, sz) = Canvas::fit_text_line(
        fonts,
        label,
        (max_w - dot_pad - right_pad).max(40.0),
        &[12.5, 11.5, 10.5],
        FontStyle::Bold,
    );
    let tw = fonts.measure_text(&fit, FontStyle::Bold, sz, 0.0);
    let bw = (dot_pad + tw + right_pad).ceil().clamp(64.0, max_w);
    let x0 = if right_align {
        (anchor_x - bw).round()
    } else {
        anchor_x.round()
    };
    cv.round_rect(x0 - 1.0, y0 - 1.0, bw + 2.0, h + 2.0, 7.0, hud_col::OUTLINE);
    cv.round_rect(x0, y0, bw, h, 6.0, bg);
    cv.stroke_round_rect(x0 + 0.5, y0 + 0.5, bw - 1.0, h - 1.0, 5.5, 1.2, rim);
    cv.circle(x0 + 8.5, y0 + h * 0.5, 2.7, dot);
    cv.text(
        fonts,
        &fit,
        x0 + dot_pad,
        y0 + h - 5.5,
        sz,
        txt,
        FontStyle::Bold,
        TextAlign::Left,
    );
    bw
}

fn draw_v9_road_banner(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    man: &NavManeuver,
    ox: f32,
    oy: f32,
    min_left_world_x: f32,
) {
    let badge = man.exit_badge.trim();
    let shields: Vec<ParsedShield> = man
        .shields
        .iter()
        .filter_map(|s| parse_shield_token(s))
        .take(2)
        .collect();
    let road = man.road.trim();
    if badge.is_empty() && shields.is_empty() && road.is_empty() {
        return;
    }

    let gap = 8.0f32;
    let badge_w = if !badge.is_empty() {
        measure_exit_badge(fonts, badge, 18.0)
    } else {
        0.0
    };
    let shield_ws: Vec<f32> = shields.iter().map(|s| measure_shield(fonts, s, 30.0)).collect();
    let mut prefix_w = 0.0f32;
    if badge_w > 0.0 {
        prefix_w += badge_w;
    }
    for &sw in &shield_ws {
        if prefix_w > 0.0 {
            prefix_w += gap;
        }
        prefix_w += sw;
    }
    let text_gap = if prefix_w > 0.0 && !road.is_empty() { 10.0 } else { 0.0 };
    let avail_w = (674.0 - min_left_world_x).max(120.0);
    let max_text_w = (avail_w - prefix_w - text_gap).max(70.0);
    let (r_fit, r_sz) = if !road.is_empty() {
        Canvas::fit_text_line(fonts, road, max_text_w, &[23.0, 21.0, 19.0], FontStyle::Bold)
    } else {
        (String::new(), 23.0)
    };
    let text_w = if !r_fit.is_empty() {
        fonts.measure_text(&r_fit, FontStyle::Bold, r_sz, 0.0)
    } else {
        0.0
    };
    let tot_w = prefix_w + if !r_fit.is_empty() { text_gap + text_w } else { 0.0 };
    // Right-balanced across the available HUD banner width matching hud_blueprint_states.png
    let right_anchor = 674.0 - ox;
    let mut cur_x = (right_anchor - tot_w).max(min_left_world_x - ox);
    let row_y = 104.0 - oy;

    if badge_w > 0.0 {
        draw_exit_badge(cv, fonts, badge, cur_x, row_y + 1.0, 28.0, 18.0);
        cur_x += badge_w + if !shields.is_empty() || !r_fit.is_empty() { gap } else { 0.0 };
    }
    for (i, sh) in shields.iter().enumerate() {
        draw_road_shield(cv, fonts, sh, cur_x, row_y, 30.0);
        cur_x += shield_ws[i]
            + if i + 1 < shields.len() {
                gap
            } else if !r_fit.is_empty() {
                text_gap
            } else {
                0.0
            };
    }
    if !r_fit.is_empty() {
        cv.text_outlined(fonts, &r_fit, cur_x, row_y + 23.0, r_sz, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Left);
    }

    // Tapered horizon hairline below road banner (`y=138`)
    let ly = (138.0 - oy) as i32;
    let lx0 = (132.0 - ox) as i32;
    let lx1 = (676.0 - ox) as i32;
    let mid = (lx0 + lx1) as f32 * 0.5;
    let half = ((lx1 - lx0) as f32 * 0.5).max(1.0);
    for px in lx0..lx1 {
        let edge = 1.0 - ((px as f32 - mid).abs() / half).clamp(0.0, 1.0);
        let a = (edge.powf(0.55) * 95.0) as u8;
        cv.blend_px(px, ly, Rgba::new(178, 198, 222, a), 1.0);
    }
}

// ---------------------------------------------------------------------------
// Component 2: Permanent Lower-Right Telemetry Blade (x=406..676, y=290..366)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RightSlotContent {
    lines: Vec<(String, Rgba, bool)>, // (text, color, has_bolt)
}

fn build_right_slot_content(inp: &HudRenderInput<'_>, pal: HudPalette) -> RightSlotContent {
    let t = inp.telemetry;
    let p = inp.profile;
    let units = inp.units;
    let mode = inp.settings.hud_right_slot.as_str();
    if mode == "off" {
        return RightSlotContent { lines: Vec::new() };
    }

    let is_sport = t.drive_mode.eq_ignore_ascii_case("sport");
    let is_phev = p.vehicle_type == "phev";
    let is_ice = p.vehicle_type == "ice";
    let is_us = units.system == "us";

    // Explicit user overrides
    if mode == "hv_soc" {
        let txt = t.soc.map_or_else(|| "--%".to_string(), |s| format!("SOC {}%", s.round() as i32));
        let c = if t.soc.is_some_and(|s| s <= 15.0) { hud_col::BRAKE_AMBER } else { hud_col::LUMINOUS_WHITE };
        return RightSlotContent { lines: vec![(txt, c, false)] };
    }
    if mode == "oil_coolant" {
        let l1 = format!("OIL {}", format_temp(t.oil_temp_c, units).text);
        let l2 = format!("CL {}", format_temp(t.coolant_temp_c, units).text);
        return RightSlotContent {
            lines: vec![(l1, hud_col::LUMINOUS_WHITE, false), (l2, hud_col::MUTED_SLATE, false)],
        };
    }
    if mode == "power" {
        let kw = t.ev_power_kw.or(t.hv_kw);
        let pf = format_power_kw(kw);
        let c = if pf.charging { hud_col::REGEN_TEXT } else { pal.primary };
        return RightSlotContent { lines: vec![(pf.text, c, pf.charging)] };
    }
    if mode == "rpm_boost" {
        let rpm_s = t.rpm.filter(|v| *v > 0.0).map_or_else(|| "-- RPM".to_string(), |r| format!("{} RPM", format_comma_int(r.round() as i64)));
        let boost_s = format_press(t.boost_bar, false, units).text;
        return RightSlotContent {
            lines: vec![(rpm_s, hud_col::LUMINOUS_WHITE, false), (boost_s, pal.secondary, false)],
        };
    }
    if mode == "rpm_torque" {
        let rpm_s = t.rpm.filter(|v| *v > 0.0).map_or_else(|| "-- RPM".to_string(), |r| format!("{} RPM", format_comma_int(r.round() as i64)));
        let tq_s = t.torque_nm.map_or_else(|| "--".to_string(), |nm| {
            if is_us { format!("{} lb-ft", (nm * 0.737_562).round() as i32) } else { format!("{} Nm", nm.round() as i32) }
        });
        return RightSlotContent {
            lines: vec![(rpm_s, hud_col::LUMINOUS_WHITE, false), (tq_s, pal.secondary, false)],
        };
    }

    // AUTO ADAPTIVE (Telemetry Priority Rule: NEVER displace RPM/PSI/kW with numeric brake bar!)
    let regen_kw = t.regen_kw.filter(|v| v.is_finite() && *v > 0.4)
        .or_else(|| t.hv_kw.filter(|v| v.is_finite() && *v < -0.4 && !p.engine_on).map(f32::abs));
    let chg_kw = t.charge_kw.filter(|v| v.is_finite() && *v > 0.4)
        .or((inp.ice_charge_kw > 0.4).then_some(inp.ice_charge_kw))
        .or_else(|| if is_phev && p.engine_on { t.hv_kw.filter(|v| v.is_finite() && *v < -0.4).map(f32::abs) } else { None });

    // 1. EV / PHEV Electric Mode (engine off)
    if p.is_ev && !p.engine_on {
        if let Some(rk) = regen_kw {
            // Pure regen or blended braking: ALWAYS keep high-value ⚡ +kW in right slot!
            return RightSlotContent {
                lines: vec![(format_charge_kw(rk), hud_col::REGEN_TEXT, true)],
            };
        }
        let kw = t.ev_power_kw.or(t.hv_kw);
        let pf = format_power_kw(kw);
        let c = if pf.charging { hud_col::REGEN_TEXT } else { pal.primary };
        return RightSlotContent {
            lines: vec![(pf.text, c, pf.charging)],
        };
    }

    // 2. PHEV Simultaneous ICE Output + HV Charging (Dual-Stack!)
    if is_phev && p.engine_on {
        if let Some(ck) = chg_kw {
            let top_line = if is_sport && t.boost_bar.is_some_and(|b| b.is_finite() && b > 0.05) {
                (format_press(t.boost_bar, false, units).text, pal.secondary, false)
            } else if let Some(rpm) = t.rpm.filter(|v| v.is_finite() && *v > 0.0) {
                (format!("{} RPM", format_comma_int(rpm.round() as i64)), hud_col::LUMINOUS_WHITE, false)
            } else {
                ("ICE".to_string(), hud_col::LUMINOUS_WHITE, false)
            };
            let bot_line = (format_charge_kw(ck), hud_col::HV_CHARGE_CYAN, true);
            return RightSlotContent {
                lines: vec![top_line, bot_line],
            };
        }
    }

    // 3. ICE / PHEV-Gas Sport Mode: Dual-Stack Boost + Torque (or RPM + Boost if torque absent)
    if is_sport && (t.boost_bar.is_some() || t.torque_nm.is_some()) {
        let mut lines = Vec::new();
        let has_b = t.boost_bar.is_some_and(f32::is_finite);
        let has_t = t.torque_nm.is_some_and(f32::is_finite);
        if has_b && has_t {
            if let Some(b) = t.boost_bar.filter(|v| v.is_finite()) {
                lines.push((format_press(Some(b), false, units).text, pal.secondary, false));
            }
            if let Some(nm) = t.torque_nm.filter(|v| v.is_finite()) {
                let s = if is_us {
                    format!("{} lb-ft", (nm * 0.737_562).round() as i32)
                } else {
                    format!("{} Nm", nm.round() as i32)
                };
                lines.push((s, hud_col::LUMINOUS_WHITE, false));
            }
        } else {
            if let Some(rpm) = t.rpm.filter(|v| v.is_finite() && *v > 0.0) {
                lines.push((
                    format!("{} RPM", format_comma_int(rpm.round() as i64)),
                    hud_col::LUMINOUS_WHITE,
                    false,
                ));
            }
            if let Some(b) = t.boost_bar.filter(|v| v.is_finite()) {
                lines.push((format_press(Some(b), false, units).text, pal.secondary, false));
            } else if let Some(nm) = t.torque_nm.filter(|v| v.is_finite()) {
                let s = if is_us {
                    format!("{} lb-ft", (nm * 0.737_562).round() as i32)
                } else {
                    format!("{} Nm", nm.round() as i32)
                };
                lines.push((s, pal.secondary, false));
            }
        }
        if !lines.is_empty() {
            return RightSlotContent { lines };
        }
    }

    // 4. Cold Engine Ceiling
    if p.is_cold {
        if let Some(ceil) = p.cold_ceiling_rpm {
            let rpm_s = t.rpm.filter(|v| *v > 0.0).map_or_else(|| "-- RPM".to_string(), |r| format!("{} RPM", format_comma_int(r.round() as i64)));
            return RightSlotContent {
                lines: vec![
                    (rpm_s, hud_col::LUMINOUS_WHITE, false),
                    (format!("MAX {}", format_comma_int(i64::from(ceil))), Rgba::rgb(122, 206, 255), false),
                ],
            };
        }
    }

    // 5. ICE / PHEV-Gas Comfort or Classic: Dual-Stack RPM + Boost (or Torque)
    if is_ice || p.engine_on {
        let rpm_s = t.rpm.filter(|v| v.is_finite() && *v > 0.0)
            .map(|r| format!("{} RPM", format_comma_int(r.round() as i64)));
        let boost_s = t.boost_bar.filter(|v| v.is_finite() && *v > 0.02)
            .map(|b| format_press(Some(b), false, units).text);
        let tq_s = t.torque_nm.filter(|v| v.is_finite()).map(|nm| {
            if is_us { format!("{} lb-ft", (nm * 0.737_562).round() as i32) } else { format!("{} Nm", nm.round() as i32) }
        });
        let mut lines = Vec::new();
        if let Some(rs) = rpm_s {
            lines.push((rs, hud_col::LUMINOUS_WHITE, false));
        }
        if let Some(bs) = boost_s {
            lines.push((bs, pal.secondary, false));
        } else if let Some(ts) = tq_s {
            lines.push((ts, pal.secondary, false));
        }
        if !lines.is_empty() {
            return RightSlotContent { lines };
        }
    }

    // Fallback: power kW
    let pf = format_power_kw(t.hv_kw.or(t.ice_power_kw));
    RightSlotContent {
        lines: vec![(pf.text, if pf.charging { hud_col::REGEN_TEXT } else { pal.primary }, pf.charging)],
    }
}

/// Returns `(slot_lines, slot_has_bolt, (regen_segs, friction_segs, charge_segs, drive_segs))`.
fn draw_v9_telemetry_blade(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    inp: &HudRenderInput<'_>,
    pal: HudPalette,
    ox: f32,
    oy: f32,
) -> (Vec<String>, bool, (usize, usize, usize, usize)) {
    let t = inp.telemetry;
    let p = inp.profile;

    // 1. Signature BMW Horizon Blade (`y=290`, 45° chamfer notch at `x=406..412`, fades to `x=676`)
    cv.chamfered_horizon_blade(412.0 - ox, 676.0 - ox, 290.0 - oy, 6.0, pal.bloom_rgb, 16);

    // 2. Row 1 (`y=302..338`) — 3 Columns:
    //    Col 1: Efficiency (`x=414..508`)
    let eff_fmt = if p.is_ev && !p.engine_on {
        format_ev_eff(inp.eff_ev_km_per_kwh, inp.units, inp.is_ev_regen)
    } else {
        format_fuel_eff(inp.eff_fuel_l_per_100km, inp.is_dfco, inp.units)
    };
    let is_pure_regen_eff = p.is_ev
        && !p.engine_on
        && (t.pure_regen || t.regen_kw.is_some_and(|r| r > 0.5) || t.hv_kw.is_some_and(|kw| kw < -0.5))
        && t.friction_g <= 0.02;
    let eff_val_col = if is_pure_regen_eff && pal.theme == HudAccentTheme::Cyan {
        hud_col::HV_CHARGE_CYAN
    } else {
        hud_col::LUMINOUS_WHITE
    };
    let eff_x = 414.0 - ox;
    let eff_y = 330.0 - oy;
    let unit_str = if eff_fmt.unit.eq_ignore_ascii_case("mi/kWh") {
        "mi/kWh".to_string()
    } else if eff_fmt.unit.eq_ignore_ascii_case("kWh/100km") {
        "kWh/100".to_string()
    } else if eff_fmt.unit.eq_ignore_ascii_case("Wh/mi") {
        "Wh/mi".to_string()
    } else {
        eff_fmt.unit.to_ascii_lowercase()
    };
    let mut val_sz = if eff_fmt.value.len() >= 4 { 25.0 } else { 28.0 };
    let mut u_sz = if unit_str.len() >= 6 { 11.0 } else { 12.5 };
    let max_col1_w = 99.0f32;
    let mut vw = fonts.measure_text(&eff_fmt.value, FontStyle::Num, val_sz, 0.0);
    let mut uw = fonts.measure_text(&unit_str, FontStyle::Label, u_sz, 0.0);
    if vw + 3.0 + uw > max_col1_w {
        val_sz = 22.0;
        u_sz = 10.5;
        vw = fonts.measure_text(&eff_fmt.value, FontStyle::Num, val_sz, 0.0);
        uw = fonts.measure_text(&unit_str, FontStyle::Label, u_sz, 0.0);
    }
    if vw + 2.5 + uw > max_col1_w {
        val_sz = 20.0;
        u_sz = 10.0;
    }
    let drawn_vw = cv.text_outlined(fonts, &eff_fmt.value, eff_x, eff_y, val_sz, eff_val_col, FontStyle::Num, TextAlign::Left);
    cv.text_outlined(fonts, &unit_str, eff_x + drawn_vw + 2.5, eff_y - 1.0, u_sz, hud_col::MUTED_SLATE, FontStyle::Label, TextAlign::Left);

    //    Col 2: Frameless Floating Gear (`cx=540`) + delicate tapered hairlines (`x=519`, `x=561`)
    //           + subtle 24px mode-tinted luminous underscore (`y=337`) — ZERO box/pill!
    let gear_txt = format_hud_gear(t, p);
    if !gear_txt.is_empty() {
        let g_cx = 540.0 - ox;
        // Delicate vertical tapered hairlines
        for &hx in &[519.0 - ox, 561.0 - ox] {
            let xi = hx.round() as i32;
            let hy0 = (306.0 - oy) as i32;
            let hy1 = (336.0 - oy) as i32;
            let mid = (hy0 + hy1) as f32 * 0.5;
            let half = ((hy1 - hy0) as f32 * 0.5).max(1.0);
            for py in hy0..=hy1 {
                let f = 1.0 - ((py as f32 - mid).abs() / half).clamp(0.0, 1.0);
                cv.blend_px(xi, py, Rgba::new(178, 194, 214, (f * 92.0) as u8), 1.0);
            }
        }
        cv.text_outlined(fonts, &gear_txt, g_cx, 330.0 - oy, 23.0, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Center);
        // Subtle 24px mode-tinted luminous underscore beneath gear (`y=337`)
        let ux0 = (528.0 - ox) as i32;
        let ux1 = (552.0 - ox) as i32;
        let uy = (337.0 - oy) as i32;
        let umid = (ux0 + ux1) as f32 * 0.5;
        let uhalf = ((ux1 - ux0) as f32 * 0.5).max(1.0);
        for px in ux0..=ux1 {
            let f = 1.0 - ((px as f32 - umid).abs() / uhalf).clamp(0.0, 1.0);
            let a = ((0.35 + 0.65 * f) * 235.0) as u8;
            cv.blend_px(px, uy, Rgba::new(pal.primary.0[0], pal.primary.0[1], pal.primary.0[2], a), 1.0);
            cv.blend_px(px, uy + 1, Rgba::new(pal.primary.0[0], pal.primary.0[1], pal.primary.0[2], (a as f32 * 0.6) as u8), 1.0);
        }
    }

    //    Col 3: Adaptive Single or Dual-Stack Right Slot (`x=568..674`, ZERO 3rd line!)
    let slot = build_right_slot_content(inp, pal);
    let slot_rx = 674.0 - ox;
    let slot_max_w = 108.0;
    let mut slot_texts = Vec::new();
    let mut slot_any_bolt = false;

    if slot.lines.len() == 1 {
        let (ref txt, col, has_bolt) = slot.lines[0];
        slot_texts.push(txt.clone());
        slot_any_bolt = has_bolt;
        let b_pad = if has_bolt { bolt_width(14.0) + 4.0 } else { 0.0 };
        let (fit, sz) = Canvas::fit_text_line(fonts, txt, (slot_max_w - b_pad).max(40.0), &[19.0, 17.5, 16.0], FontStyle::Bold);
        let tw = cv.text_outlined(fonts, &fit, slot_rx, 330.0 - oy, sz, col, FontStyle::Bold, TextAlign::Right);
        if has_bolt {
            let bx = (slot_rx - tw - b_pad).max(566.0 - ox).round();
            draw_lightning_bolt(cv, bx, 317.0 - oy, col, 13.5);
        }
    } else if slot.lines.len() >= 2 {
        let ys = [316.0 - oy, 335.0 - oy];
        for (i, (txt, col, has_bolt)) in slot.lines.iter().take(2).enumerate() {
            slot_texts.push(txt.clone());
            if *has_bolt {
                slot_any_bolt = true;
            }
            let b_pad = if *has_bolt { bolt_width(12.0) + 3.0 } else { 0.0 };
            let (fit, sz) = Canvas::fit_text_line(fonts, txt, (slot_max_w - b_pad).max(40.0), &[14.5, 13.5, 12.5], FontStyle::Bold);
            let tw = cv.text_outlined(fonts, &fit, slot_rx, ys[i], sz, *col, FontStyle::Bold, TextAlign::Right);
            if *has_bolt {
                let bx = (slot_rx - tw - b_pad).max(566.0 - ox).round();
                draw_lightning_bolt(cv, bx, ys[i] - 12.0, *col, 12.0);
            }
        }
    }

    // 3. Row 2 (`y=349..362`) — Uncluttered 3-Zone Bi-Directional Slanted Bar (ZERO captions underneath!)
    let bar_counts = draw_v9_bidirectional_bar(cv, inp, pal, ox, oy);
    (slot_texts, slot_any_bolt, bar_counts)
}

fn format_hud_gear(t: &TelemetrySnapshot, p: &VehicleProfileSnapshot) -> String {
    if p.vehicle_type == "bev" {
        return t.stage.clone().unwrap_or_else(|| "D".to_string());
    }
    let stage = t.stage.as_deref().unwrap_or("");
    if matches!(stage, "P" | "R" | "N") {
        return stage.to_string();
    }
    let prog = t.program.as_deref().unwrap_or("D");
    if let Some(g) = t.gear.filter(|&g| (1..=8).contains(&g)) {
        format!("{prog}{g}")
    } else if !stage.is_empty() {
        stage.to_string()
    } else {
        String::new()
    }
}

/// Draw the 3-zone bi-directional slanted bar (`10` left | `0` pillar | `14` right) with zero text underneath.
/// Returns `(regen_segs, friction_segs, charge_segs, drive_segs)`.
fn draw_v9_bidirectional_bar(
    cv: &mut Canvas,
    inp: &HudRenderInput<'_>,
    pal: HudPalette,
    ox: f32,
    oy: f32,
) -> (usize, usize, usize, usize) {
    let t = inp.telemetry;
    let p = inp.profile;
    let left_n = 10usize;
    let right_n = 14usize;
    let seg_w = 7.6f32;
    let seg_h = 12.0f32;
    let gap = 2.1f32;
    let step = seg_w + gap;
    let skew = 2.4f32;
    let bar_y = 349.0 - oy;
    let zero_x = 516.0 - ox;

    // Determine powertrain bar activations
    let is_phev = p.vehicle_type == "phev";
    let is_ice = p.vehicle_type == "ice";
    let fg = t.friction_g.max(0.0);
    let brake_bar = t.brake_bar.filter(|v| v.is_finite() && *v > 1.0).unwrap_or(0.0);
    let has_friction = fg > 0.02 || brake_bar >= 2.0;
    let friction_frac = if brake_bar >= 2.0 {
        (brake_bar / 55.0).clamp(0.10, 1.0)
    } else if fg > 0.02 {
        (fg / 0.55).clamp(0.10, 1.0)
    } else {
        0.0
    };

    let regen_kw = t.regen_kw.filter(|v| v.is_finite() && *v > 0.3)
        .or_else(|| if !p.engine_on { t.hv_kw.filter(|v| v.is_finite() && *v < -0.3).map(f32::abs) } else { None })
        .unwrap_or(0.0);
    let ice_chg_kw = t.charge_kw.filter(|v| v.is_finite() && *v > 0.3)
        .or((inp.ice_charge_kw > 0.3).then_some(inp.ice_charge_kw))
        .or_else(|| if is_phev && p.engine_on { t.hv_kw.filter(|v| v.is_finite() && *v < -0.3).map(f32::abs) } else { None })
        .unwrap_or(0.0);
    let mhev48_pct = t.recuperation_48v_pct.filter(|v| v.is_finite() && *v > 1.0).unwrap_or(0.0);
    let ber12_pct = t.recuperation_12v_pct.filter(|v| v.is_finite() && *v > 1.0).unwrap_or(0.0);

    let mut regen_segs = 0usize;
    let mut friction_segs = 0usize;
    let mut charge_segs = 0usize;

    if is_phev && p.engine_on && ice_chg_kw > 0.3 && !has_friction {
        // Simultaneous PHEV ICE Output + HV Charging -> vivid Electric Cyan left of 0!
        charge_segs = ((ice_chg_kw / 18.0) * left_n as f32).round().clamp(1.0, left_n as f32) as usize;
    } else if is_ice {
        // ICE 48V MHEV or 12V Gas
        let recup_segs = if mhev48_pct > 1.0 {
            ((mhev48_pct / 100.0) * 6.0).round().clamp(1.0, 6.0) as usize
        } else if ber12_pct > 1.0 {
            if ber12_pct >= 50.0 { 2 } else { 1 }
        } else {
            0
        };
        regen_segs = recup_segs;
        if has_friction {
            let avail = left_n.saturating_sub(regen_segs);
            friction_segs = ((friction_frac * left_n as f32).round() as usize).clamp(1, avail.max(1));
            if regen_segs + friction_segs > left_n {
                regen_segs = left_n.saturating_sub(friction_segs);
            }
        }
    } else {
        // EV or PHEV Electric
        if regen_kw > 0.3 {
            let max_r = if has_friction { 6 } else { left_n };
            regen_segs = ((regen_kw / 42.0) * left_n as f32).round().clamp(1.0, max_r as f32) as usize;
        }
        if has_friction {
            let avail = left_n.saturating_sub(regen_segs);
            friction_segs = ((friction_frac * left_n as f32).round() as usize).clamp(1, avail.max(1));
            if regen_segs + friction_segs > left_n {
                regen_segs = left_n.saturating_sub(friction_segs);
            }
        }
    }

    // Right of `0` (Propulsion) — CAN light simultaneously with left HV charging on PHEV,
    // but NEVER lights during pure EV regen when the engine is off!
    let drive_frac = if (!has_friction && (regen_segs == 0 || p.engine_on)) || (is_phev && p.engine_on) {
        if p.is_ev && !p.engine_on {
            let kw = t.ev_power_kw.or(t.hv_kw).filter(|v| v.is_finite() && *v > 0.4).unwrap_or(0.0);
            if kw > 0.4 { (kw / 85.0).clamp(0.08, 1.0) } else { 0.0 }
        } else if let Some(kw) = t.ice_power_kw.filter(|v| v.is_finite() && *v > 1.0) {
            (kw / 180.0).clamp(0.08, 1.0)
        } else if let Some(b) = t.boost_bar.filter(|v| v.is_finite() && *v > 0.1) {
            (b / 1.4).clamp(0.12, 1.0)
        } else if let Some(ped) = t.pedal_pct.filter(|v| v.is_finite() && *v > 2.0) {
            (ped / 100.0).clamp(0.08, 1.0)
        } else if let Some(rpm) = t.rpm.filter(|v| v.is_finite() && *v > 900.0) {
            ((rpm - 800.0) / 5200.0).clamp(0.10, 1.0)
        } else {
            0.0
        }
    } else {
        0.0
    };
    let drive_segs = if drive_frac > 0.01 {
        (drive_frac * right_n as f32).round().clamp(1.0, right_n as f32) as usize
    } else {
        0
    };

    // Paint 10 LEFT segments (idx 0 is closest to `0` pillar, growing leftward to idx 9)
    let blended_brake = regen_segs > 0 && friction_segs > 0;
    for i in 0..left_n {
        let sx = zero_x - 6.0 - (i as f32 + 1.0) * step + gap;
        let col = if charge_segs > 0 && i < charge_segs {
            hud_col::HV_CHARGE_CYAN
        } else if i < regen_segs {
            if is_ice && mhev48_pct <= 1.0 {
                hud_col::HV_CHARGE_CYAN
            } else {
                hud_col::REGEN_EMERALD
            }
        } else if friction_segs > 0 && i < regen_segs + friction_segs {
            let fi = i - regen_segs;
            let frac = (fi as f32 + 1.0) / friction_segs.max(1) as f32;
            if frac > 0.68 || fi >= 4 {
                hud_col::BRAKE_CRIMSON
            } else if frac > 0.34 || fi >= 2 {
                hud_col::BRAKE_ORANGE
            } else {
                hud_col::BRAKE_AMBER
            }
        } else {
            hud_col::TRACK_INACTIVE
        };
        cv.slanted_segment(sx, bar_y, seg_w, seg_h, skew, col);
    }

    // Crisp pure-white mechanical blend tick between emerald-cyan regen and amber/crimson pads!
    if blended_brake {
        let tick_x = zero_x - 6.0 - (regen_segs as f32) * step + gap * 0.5;
        cv.quad(
            [
                [tick_x + skew, bar_y - 1.5],
                [tick_x + skew + 2.0, bar_y - 1.5],
                [tick_x + 2.0, bar_y + seg_h + 1.5],
                [tick_x, bar_y + seg_h + 1.5],
            ],
            hud_col::LUMINOUS_WHITE,
        );
    }

    // Crisp luminous vertical `0` pillar (`x=516`, height 16px)
    cv.fill_rect(zero_x - 1.0, bar_y - 2.0, 2.2, seg_h + 4.0, hud_col::LUMINOUS_WHITE);

    // Paint 14 RIGHT segments (idx 0 closest to `0`, growing rightward to idx 13)
    for i in 0..right_n {
        let sx = zero_x + 5.0 + (i as f32) * step;
        let col = if i < drive_segs {
            let f = i as f32 / (right_n - 1) as f32;
            Rgba::mix(pal.primary, pal.bar_high, f)
        } else {
            hud_col::TRACK_INACTIVE
        };
        cv.slanted_segment(sx, bar_y, seg_w, seg_h, skew, col);
    }

    (regen_segs, friction_segs, charge_segs, drive_segs)
}

// ---------------------------------------------------------------------------
// Component 3: Seamless Hero Turn Arrow + Top-Anchored Countdown Bar + Left Nav
// ---------------------------------------------------------------------------

/// Top-anchored vertical countdown bar: hangs from TOP (`y0`) and shrinks UPWARD toward the
/// turn as `frac` goes `1.0 -> 0.0`, with 25/50/75% micro-ticks and crisp bright white bottom tip.
fn draw_top_countdown_bar(cv: &mut Canvas, x: f32, y0: f32, h: f32, frac: f32, pal: HudPalette) {
    let f = frac.clamp(0.06, 1.0);
    // Subtle dark track
    cv.round_rect(x, y0, 4.0, h, 2.0, Rgba::new(112, 130, 152, 72));
    // 25 / 50 / 75% micro-ticks on right edge
    for q in 1..=3 {
        let ty = y0 + h * (q as f32 * 0.25);
        cv.fill_rect(x + 5.0, ty, 3.0, 1.0, Rgba::new(142, 160, 182, 120));
    }
    // Active bar anchored at TOP (y0) growing down by fill_h
    let fill_h = (h * f).max(6.0);
    cv.round_rect(x, y0, 4.0, fill_h, 2.0, pal.primary);
    // Crisp bright white top cap & gliding bottom tip
    cv.fill_rect(x - 1.5, y0, 7.0, 2.0, hud_col::LUMINOUS_WHITE);
    cv.fill_rect(x - 1.0, (y0 + fill_h - 2.0).max(y0), 6.0, 2.0, hud_col::LUMINOUS_WHITE);
}

fn round_polyline(pts: &[[f32; 2]], radius: f32, head_run: f32) -> Vec<[f32; 2]> {
    if radius <= 0.5 || pts.len() < 3 {
        return pts.to_vec();
    }
    let dist = |a: [f32; 2], b: [f32; 2]| (b[0] - a[0]).hypot(b[1] - a[1]);
    let mut out = vec![pts[0]];
    for i in 1..(pts.len() - 1) {
        let a = pts[i - 1];
        let b = pts[i];
        let c = pts[i + 1];
        let la = dist(a, b);
        let lc = dist(b, c);
        let max_end = if i == pts.len() - 2 {
            (lc - head_run).max(0.0)
        } else {
            lc * 0.5
        };
        let rr = radius.min(la * 0.5).min(max_end).max(0.0);
        if rr < 1.0 {
            out.push(b);
            continue;
        }
        let p = [b[0] + (a[0] - b[0]) * rr / la, b[1] + (a[1] - b[1]) * rr / la];
        let q = [b[0] + (c[0] - b[0]) * rr / lc, b[1] + (c[1] - b[1]) * rr / lc];
        for k in 0..=8 {
            let t = k as f32 / 8.0;
            let u = 1.0 - t;
            out.push([
                u * u * p[0] + 2.0 * u * t * b[0] + t * t * q[0],
                u * u * p[1] + 2.0 * u * t * b[1] + t * t * q[1],
            ]);
        }
    }
    out.push(pts[pts.len() - 1]);
    out
}

/// Seamless arrow stroke + flat-back triangle arrowhead (stem extends cleanly inside arrowhead base — ZERO gap!).
#[allow(clippy::too_many_arguments)]
fn draw_seamless_arrow_path(
    cv: &mut Canvas,
    pts: &[[f32; 2]],
    cx: f32,
    cy: f32,
    mir: f32,
    s: f32,
    width: f32,
    head_scale: f32,
    col: Rgba,
) {
    if pts.len() < 2 {
        return;
    }
    let tx = |p: [f32; 2]| cx + p[0] * mir * s;
    let ty = |p: [f32; 2]| cy + p[1] * s;
    let mut screen: Vec<[f32; 2]> = pts.iter().map(|&p| [tx(p), ty(p)]).collect();
    let a = screen[screen.len() - 2];
    let b = screen[screen.len() - 1];
    let len = (b[0] - a[0]).hypot(b[1] - a[1]).max(1e-4);
    let ux = (b[0] - a[0]) / len;
    let uy = (b[1] - a[1]) / len;
    let hl = 20.0 * s * head_scale;
    let hw = 15.0 * s * head_scale;
    // Extend shaft INTO the flat-back arrowhead base (0.58 * hl back from tip) so zero gap ever appears!
    let back = (hl * 0.58).min(len * 0.85);
    let last_idx = screen.len() - 1;
    screen[last_idx] = [b[0] - ux * back, b[1] - uy * back];
    cv.stroke(&screen, width, col);
    let qx = b[0] - ux * hl;
    let qy = b[1] - uy * hl;
    cv.triangle(
        [b, [qx - uy * hw, qy + ux * hw], [qx + uy * hw, qy - ux * hw]],
        col,
    );
}

/// Seamless v9 Hero Maneuver Arrow matching `hud_blueprint_states.png` & `hud_blueprint_modes.png`:
/// - Tall-Stem Keep-Right / Highway Exit Fork (`keep` / `branch` / `SLIGHT_RIGHT` exit):
///   longer straight vertical stem rising past vertical midpoint (`y=+2`), dimmed straight
///   continuation with small arrowhead above, active bright-white branch splitting cleanly at
///   midpoint (~42°) with a crisp **dark cast shadow** where the white branch crosses the grey stem!
/// - Plain 90° Right / Left Turn: distinct rounded 90° horizontal arm.
/// - Roundabout, U-Turn, Straight, Destination Flag supported cleanly.
#[allow(clippy::too_many_arguments)]
pub fn draw_v9_hero_arrow(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    kind: &str,
    dir: &str,
    exit_num: Option<u32>,
    side: Option<&str>,
    cx: f32,
    cy: f32,
    s: f32,
) {
    let col = hud_col::LUMINOUS_WHITE;
    let dim = hud_col::DIM_ARROW;
    let w = (11.5 * s).max(2.6);
    let d_up = dir.to_ascii_uppercase();
    let mir = if d_up.contains("LEFT") { -1.0f32 } else { 1.0f32 };

    if kind == "roundabout" {
        let r = 17.0 * s;
        cv.arc(cx, cy + 2.0 * s, r - 4.0 * s, r + 4.0 * s, 0.0, 360.0, dim);
        let dir_sign = if side == Some("left") { -1.0f32 } else { 1.0f32 };
        let mut pts = vec![[0.0, 36.0], [0.0, 19.0]];
        let exit_idx = exit_num.unwrap_or(2).clamp(1, 4);
        let steps = (exit_idx * 4) as usize;
        for i in 1..=steps {
            let a = (i as f32 / 16.0) * std::f32::consts::TAU * dir_sign;
            pts.push([17.0 * a.sin(), 2.0 + 17.0 * a.cos()]);
        }
        let last = *pts.last().unwrap_or(&[0.0, -15.0]);
        let rad = (last[0].hypot(last[1] - 2.0)).max(1.0);
        pts.push([last[0] / rad * 36.0, 2.0 + (last[1] - 2.0) / rad * 36.0]);
        draw_seamless_arrow_path(cv, &pts, cx, cy, 1.0, s, 8.5 * s, 0.65, col);
        if let Some(ex) = exit_num {
            if s >= 0.55 {
                cv.text_outlined(fonts, &ex.to_string(), cx, cy + 7.5 * s, 16.0 * s, col, FontStyle::Bold, TextAlign::Center);
            }
        }
        return;
    }

    if kind == "destination" {
        let px = cx - 10.0 * s;
        cv.line(px, cy + 26.0 * s, px, cy - 30.0 * s, 5.5 * s, col);
        let fw = 30.0 * s;
        let fh = 22.0 * s;
        for i in 0..4 {
            for j in 0..2 {
                let c = if (i + j) % 2 == 0 { col } else { dim };
                cv.fill_rect(px + i as f32 * fw / 4.0, cy - 30.0 * s + j as f32 * fh / 2.0, fw / 4.0, fh / 2.0, c);
            }
        }
        return;
    }

    let is_fork = kind == "keep"
        || kind == "branch"
        || d_up.contains("SLIGHT")
        || d_up.contains("FORK")
        || d_up.contains("HIGHWAY_OUT");

    if is_fork {
        // Approved v9 Tall-Stem Keep-Right / Highway Exit Fork (matches Lane 4 geometry!):
        // 1. Dimmed straight continuation rising from vertical stem (`x=-11`) with crisp dim arrowhead
        let dim_pts = [[-11.0, 34.0], [-11.0, -34.0]];
        draw_seamless_arrow_path(cv, &dim_pts, cx, cy, mir, s, w * 0.72, 0.72, dim);

        // 2. Active bright-white tall-stem branch splitting at midpoint (`y=+2`) at ~42°
        let raw_branch = [[-11.0, 34.0], [-11.0, 2.0], [23.0, -28.0]];
        let branch_pts = round_polyline(&raw_branch, 13.0, 14.0);

        // Crisp dark separation cast shadow where white branch peels away in front of grey stem
        let shadow_screen: Vec<[f32; 2]> = branch_pts
            .iter()
            .map(|&p| [cx + p[0] * mir * s, cy + p[1] * s])
            .collect();
        cv.stroke(&shadow_screen, w + 4.2 * s, Rgba::new(2, 6, 12, 232));

        // Foreground luminous white branch + flat-back arrowhead (zero gap!)
        draw_seamless_arrow_path(cv, &branch_pts, cx, cy, mir, s, w, 1.0, col);
        return;
    }

    if d_up.contains("UTURN") || d_up.contains("U_TURN") {
        let mut pts = vec![[13.0, 34.0], [13.0, -8.0]];
        for i in 1..=10 {
            let a = i as f32 * std::f32::consts::PI / 10.0;
            pts.push([13.0 * a.cos(), -8.0 - 13.0 * a.sin()]);
        }
        pts.push([-13.0, 24.0]);
        draw_seamless_arrow_path(cv, &pts, cx, cy, -mir, s, w, 0.90, col);
        return;
    }

    if d_up.contains("HARD") || d_up.contains("SHARP") {
        let pts = round_polyline(&[[-14.0, 34.0], [-14.0, -20.0], [20.0, 14.0]], 11.0, 14.0);
        draw_seamless_arrow_path(cv, &pts, cx, cy, mir, s, w, 0.95, col);
        return;
    }

    if d_up.contains("LEFT") || d_up.contains("RIGHT") {
        // Distinct 90-degree Turn (clearly distinct from Keep-Right fork!)
        let pts = round_polyline(&[[-13.0, 34.0], [-13.0, -8.0], [32.0, -8.0]], 12.0, 14.0);
        draw_seamless_arrow_path(cv, &pts, cx, cy, mir, s, w, 1.0, col);
        return;
    }

    // Straight on
    draw_seamless_arrow_path(cv, &[[0.0, 34.0], [0.0, -34.0]], cx, cy, 1.0, s, w, 1.0, col);
}

fn draw_v9_left_nav_full(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    man: &NavManeuver,
    nav: &NavSnapshot,
    pal: HudPalette,
    ox: f32,
    oy: f32,
) {
    // 1. Top-Anchored Vertical Countdown Bar (`x=130, y=150..236`)
    let frac = man.countdown_frac.unwrap_or_else(|| {
        man.metres.map_or(0.62, |m| (m / 1200.0).clamp(0.08, 1.0))
    });
    draw_top_countdown_bar(cv, 130.0 - ox, 150.0 - oy, 84.0, frac, pal);

    // 2. Seamless Hero Turn Arrow (`cx=178, cy=192`)
    draw_v9_hero_arrow(
        cv,
        fonts,
        &man.kind,
        &man.dir,
        man.exit,
        man.side.as_deref(),
        178.0 - ox,
        192.0 - oy,
        0.96,
    );

    // 3. Large Distance (`0.4 mi`, `500 ft`) at `x=226, y=190`
    let dx = 226.0 - ox;
    if !man.dist.is_empty() {
        let d_sz = if man.dist.len() >= 4 { 34.0 } else { 40.0 };
        let dw = cv.text_outlined(fonts, &man.dist, dx, 192.0 - oy, d_sz, hud_col::LUMINOUS_WHITE, FontStyle::Num, TextAlign::Left);
        if !man.unit.is_empty() {
            cv.text_outlined(fonts, &man.unit, dx + dw + 6.0, 190.0 - oy, 19.0, hud_col::MUTED_SLATE, FontStyle::Bold, TextAlign::Left);
        }
    }

    // 4. `then` pill (`[then ↱ 300 ft]`) at `x=226, y=204..228`
    if let Some(ref th) = man.then {
        let py = 204.0 - oy;
        let ph = 24.0;
        let gap_txt = if !th.dist.is_empty() {
            format!("{} {}", th.dist, th.unit).trim().to_string()
        } else {
            String::new()
        };
        let then_w = fonts.measure_text("then", FontStyle::Label, 13.5, 0.0);
        let gap_w = if !gap_txt.is_empty() {
            fonts.measure_text(&gap_txt, FontStyle::Bold, 13.5, 0.0)
        } else {
            0.0
        };
        let pw = (10.0 + then_w + 26.0 + gap_w + 10.0).min(168.0);
        cv.round_rect(dx, py, pw, ph, 6.0, hud_col::GLASS_BG);
        cv.stroke_round_rect(dx, py, pw, ph, 6.0, 1.0, hud_col::GLASS_RIM);
        cv.text(fonts, "then", dx + 7.0, py + 16.5, 13.5, hud_col::MUTED_SLATE, FontStyle::Label, TextAlign::Left);
        let ax = dx + 7.0 + then_w + 13.0;
        draw_v9_hero_arrow(cv, fonts, &th.kind, &th.dir, None, None, ax, py + 12.0, 0.24);
        if !gap_txt.is_empty() {
            cv.text(fonts, &gap_txt, ax + 13.0, py + 16.5, 13.5, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Left);
        }
    }

    // 5. ETA footer (`x=140, y=258..276`)
    if let Some(ref eta) = nav.eta {
        if !eta.arrival_text.is_empty() {
            let line1 = format!("ETA {}", eta.arrival_text);
            cv.text_outlined(fonts, &line1, 140.0 - ox, 260.0 - oy, 15.0, hud_col::ETA_MINT, FontStyle::Bold, TextAlign::Left);
        }
        if !eta.remaining_dist_text.is_empty() {
            cv.text_outlined(fonts, &eta.remaining_dist_text, 140.0 - ox, 276.0 - oy, 12.0, hud_col::MUTED_SLATE, FontStyle::Label, TextAlign::Left);
        }
    }
}

/// Compact Top-Left Nav Strip (`x=128..286, y=144..198`) used when BMW ADAS or M-Sport occupies
/// `x=128..402, y=202..286`. Strictly stays above `y = 199`!
fn draw_v9_left_nav_compact(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    man: &NavManeuver,
    pal: HudPalette,
    ox: f32,
    oy: f32,
) {
    let frac = man.countdown_frac.unwrap_or_else(|| {
        man.metres.map_or(0.45, |m| (m / 1200.0).clamp(0.08, 1.0))
    });
    // Compact top-anchored countdown bar (`x=130, y=147..193`)
    draw_top_countdown_bar(cv, 130.0 - ox, 147.0 - oy, 46.0, frac, pal);

    // Compact seamless hero arrow (`cx=158, cy=171`, scale 0.56)
    draw_v9_hero_arrow(
        cv,
        fonts,
        &man.kind,
        &man.dir,
        man.exit,
        man.side.as_deref(),
        158.0 - ox,
        171.0 - oy,
        0.56,
    );

    // Distance (`600 ft` or `0.4 mi`) at `x=186, y=172`
    let dx = 186.0 - ox;
    if !man.dist.is_empty() {
        let dw = cv.text_outlined(fonts, &man.dist, dx, 173.0 - oy, 23.0, hud_col::LUMINOUS_WHITE, FontStyle::Num, TextAlign::Left);
        if !man.unit.is_empty() {
            cv.text_outlined(fonts, &man.unit, dx + dw + 4.0, 172.0 - oy, 13.0, hud_col::MUTED_SLATE, FontStyle::Bold, TextAlign::Left);
        }
    }

    // Compact `then ↱ 300 ft` at `y=191` (strictly <= 198!)
    if let Some(ref th) = man.then {
        let ty = 192.0 - oy;
        let tw = cv.text_outlined(fonts, "then", dx, ty, 12.5, hud_col::MUTED_SLATE, FontStyle::Label, TextAlign::Left);
        let ax = dx + tw + 11.0;
        draw_v9_hero_arrow(cv, fonts, &th.kind, &th.dir, None, None, ax, ty - 4.0, 0.19);
        let gap_txt = format!("{} {}", th.dist, th.unit).trim().to_string();
        if !gap_txt.is_empty() {
            let (fit, _) = Canvas::fit_text_line(fonts, &gap_txt, (284.0 - ox - (ax + 10.0)).max(24.0), &[12.5], FontStyle::Bold);
            cv.text_outlined(fonts, &fit, ax + 10.0, ty, 12.5, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Left);
        }
    }
}

// ---------------------------------------------------------------------------
// Component 4: Decoupled Optical Radar Lead-Car Headway
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn draw_v9_headway_block(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    hw: &HeadwaySnapshot,
    units: &ResolvedUnits,
    mode: &str,
    cx: f32,
    top_y: f32,
    compact: bool,
    with_horizon_flourish: bool,
    pal: HudPalette,
) {
    let Some(gap_m) = hw.gap_m.filter(|v| v.is_finite()) else {
        return;
    };
    let is_mi = units.dist_unit == "mi";
    let is_mph = units.speed_unit == "mph";
    let dist_str = if is_mi {
        let ft = (gap_m * 3.280_84).round() as i32;
        if ft >= 528 {
            format!("{:.1} mi", gap_m * 0.000_621_371)
        } else {
            format!("{ft} ft")
        }
    } else if gap_m < 10.0 {
        format!("{gap_m:.1} m")
    } else {
        format!("{} m", gap_m.round() as i32)
    };

    // Immutable Layer-1 safety colors: > 1.4s cyan, 0.9..1.4s amber, < 0.9s red
    let (primary_str, primary_col, has_sec) = if let Some(sec) = hw.headway_sec.filter(|v| v.is_finite()) {
        let c = if sec < 0.9 {
            hud_col::HEADWAY_DANGER
        } else if sec <= 1.4 {
            hud_col::HEADWAY_WARN
        } else {
            hud_col::HEADWAY_SAFE
        };
        (format!("{sec:.1}s"), c, true)
    } else {
        let c = if gap_m < 3.0 { hud_col::HEADWAY_WARN } else { hud_col::HEADWAY_SAFE };
        (dist_str.clone(), c, false)
    };

    let mut delta_str = String::new();
    let mut delta_col = hud_col::MUTED_SLATE;
    if mode != "compact" {
        if let Some(rel) = hw.rel_speed_kmh.filter(|v| v.is_finite()) {
            let rv = (if is_mph { rel * MI_PER_KM } else { rel }).round() as i32;
            let dead = if is_mph { 2 } else { 3 };
            if rv.abs() >= dead {
                delta_str = format!("{}{} {}", if rv > 0 { "+" } else { "" }, rv, if is_mph { "mph" } else { "km/h" });
                delta_col = if rv <= if is_mph { -10 } else { -16 } {
                    hud_col::HEADWAY_DANGER
                } else if rv < 0 {
                    hud_col::HEADWAY_WARN
                } else {
                    hud_col::REGEN_TEXT
                };
            }
        }
    }

    let main_sz = if compact { 18.0 } else { 22.0 };
    let icon_w = if compact { 22.0 } else { 26.0 };
    let main_w = fonts.measure_text(&primary_str, FontStyle::Num, main_sz, 0.0);
    let row1_w = icon_w + 5.0 + main_w;
    let x0 = (cx - row1_w * 0.5).round();

    // Crisp rear-car optical icon + perspective headway range bars
    let ic_x = x0;
    let ic_y = top_y + 2.0;
    let roof = [
        [ic_x + 4.0, ic_y],
        [ic_x + 15.0, ic_y],
        [ic_x + 18.0, ic_y + 5.0],
        [ic_x + 1.0, ic_y + 5.0],
        [ic_x + 4.0, ic_y],
    ];
    cv.polyline(&roof, 2.5, hud_col::OUTLINE);
    cv.fill_rect(ic_x, ic_y + 4.0, 19.0, 6.0, hud_col::OUTLINE);
    cv.polyline(&roof, 1.4, primary_col);
    cv.fill_rect(ic_x + 1.0, ic_y + 5.0, 17.0, 4.0, primary_col);
    cv.fill_rect(ic_x + 2.0, ic_y + 9.0, 3.0, 2.0, primary_col);
    cv.fill_rect(ic_x + 14.0, ic_y + 9.0, 3.0, 2.0, primary_col);
    // Perspective range arcs/bars
    cv.fill_rect(ic_x + 2.0, ic_y + 13.0, 15.0, 1.5, primary_col.scale_alpha(0.85));
    cv.fill_rect(ic_x, ic_y + 16.5, 19.0, 1.5, primary_col.scale_alpha(0.65));

    cv.text_outlined(fonts, &primary_str, x0 + icon_w + 5.0, top_y + main_sz - 2.0, main_sz, primary_col, FontStyle::Num, TextAlign::Left);

    // Row 2: physical distance + relative speed delta
    if mode != "compact" && (has_sec || !delta_str.is_empty()) {
        let sub_y = top_y + if compact { 32.0 } else { 37.0 };
        let sub_sz = if compact { 11.5 } else { 13.0 };
        if has_sec && !delta_str.is_empty() {
            let dw = fonts.measure_text(&dist_str, FontStyle::Bold, sub_sz, 0.0);
            let vw = fonts.measure_text(&delta_str, FontStyle::Bold, sub_sz, 0.0);
            let tot = dw + 10.0 + vw;
            let sx = (cx - tot * 0.5).round();
            cv.text_outlined(fonts, &dist_str, sx, sub_y, sub_sz, hud_col::MUTED_SLATE, FontStyle::Bold, TextAlign::Left);
            cv.circle(sx + dw + 5.0, sub_y - 4.0, 1.5, hud_col::MUTED_SLATE);
            cv.text_outlined(fonts, &delta_str, sx + dw + 10.0, sub_y, sub_sz, delta_col, FontStyle::Bold, TextAlign::Left);
        } else if has_sec {
            cv.text_outlined(fonts, &dist_str, cx, sub_y, sub_sz, hud_col::MUTED_SLATE, FontStyle::Bold, TextAlign::Center);
        } else if !delta_str.is_empty() {
            cv.text_outlined(fonts, &delta_str, cx, sub_y, sub_sz, delta_col, FontStyle::Bold, TextAlign::Center);
        }
    }

    if with_horizon_flourish {
        let fy = (top_y + 44.0).round() as i32;
        let fx0 = (cx - 56.0) as i32;
        let fx1 = (cx + 56.0) as i32;
        let half = 56.0f32;
        for px in fx0..=fx1 {
            let f = 1.0 - ((px as f32 - cx).abs() / half).clamp(0.0, 1.0);
            cv.blend_px(px, fy, Rgba::new(pal.primary.0[0], pal.primary.0[1], pal.primary.0[2], (f * 135.0) as u8), 1.0);
        }
    }
}

// ---------------------------------------------------------------------------
// Component 5: Zero-Jump Right Nav Column (Traffic/Hazard Pill + 2-Tier Lanes + Ego ▲)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn draw_v9_right_nav_column(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    nav: &NavSnapshot,
    alert: Option<&HudHazardAlert>,
    pal: HudPalette,
    lang: &str,
    ox: f32,
    oy: f32,
) {
    let col_x = 410.0 - ox;
    let col_w = 266.0f32;
    let col_cx = col_x + col_w * 0.5;

    // 1. Traffic Progress Pill or Road Hazard Pill (`y=141..195`)
    if let Some(al) = alert {
        draw_v9_alert_or_traffic_pill(cv, fonts, al, col_x, 141.0 - oy, col_w, lang);
    }

    // 2. Standard Flat Upright 2-Tier Lane Guidance (`y=197..289`)
    if let Some(ref lanes) = nav.lanes {
        if !lanes.lanes.is_empty() {
            // Optional Tucked Rear "Next" Lane Row (`y=197..223`)
            if !lanes.next.is_empty() {
                draw_v9_lane_row(
                    cv,
                    &lanes.next,
                    &[],
                    None,
                    col_cx,
                    210.0 - oy,
                    210.0,
                    30.0,
                    24.0,
                    0.68,
                    true,
                    pal,
                );
                // Crisp horizon divider between tucked Next row and active row (`y=226`)
                cv.fill_rect(col_x + 16.0, 226.0 - oy, col_w - 32.0, 1.0, Rgba::new(146, 170, 198, 120));
            }
            // Active Upright Primary Lane Row (`y=231..277`) + single Ego-Lane Chevron (`▲` at `y=280..289`)
            draw_v9_lane_row(
                cv,
                &lanes.lanes,
                &lanes.markers,
                lanes.ego_lane,
                col_cx,
                254.0 - oy,
                col_w - 8.0,
                42.0,
                44.0,
                1.0,
                false,
                pal,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_v9_lane_row(
    cv: &mut Canvas,
    lanes: &[NavLaneItem],
    markers: &[String],
    ego_lane: Option<usize>,
    cx: f32,
    cy: f32,
    max_w: f32,
    cell_max_w: f32,
    h: f32,
    alpha: f32,
    is_back: bool,
    pal: HudPalette,
) {
    let max_lanes = 6usize;
    let (slice, ego_shifted) = if lanes.len() <= max_lanes {
        (lanes, ego_lane)
    } else {
        let from = ego_lane
            .map(|e| e.saturating_sub(max_lanes / 2))
            .unwrap_or(0)
            .min(lanes.len() - max_lanes);
        let shifted = ego_lane
            .filter(|&e| e >= from && e < from + max_lanes)
            .map(|e| e - from);
        (&lanes[from..from + max_lanes], shifted)
    };
    let n = slice.len();
    if n == 0 {
        return;
    }
    let w = (max_w / n as f32).min(cell_max_w);
    let total_w = w * n as f32;
    let x0 = (cx - total_w * 0.5).round();
    let y0 = cy - h * 0.5;
    let col = hud_col::LUMINOUS_WHITE.scale_alpha(alpha);
    let dim = hud_col::DIM_LANE.scale_alpha(alpha * if is_back { 0.80 } else { 1.0 });
    let line_w = if is_back { 1.4 } else { 1.8 };

    if is_back {
        cv.fill_rect(x0 + 2.0, y0 - 2.0, (total_w - 4.0).max(4.0), 1.0, dim.scale_alpha(0.45));
    }

    // Solid outer borders + dashed inner dividers (honoring explicit markers when provided)
    for i in 0..=n {
        let lx = x0 + i as f32 * w;
        let is_solid = markers
            .get(i)
            .map(|m| m.eq_ignore_ascii_case("SOLID"))
            .unwrap_or(i == 0 || i == n);
        if is_solid {
            cv.line(lx, y0, lx, y0 + h, line_w, dim);
        } else {
            let segs = if h < 34.0 { 2 } else { 3 };
            for j in 0..segs {
                let st = y0 + (j as f32 * h) / segs as f32 + 2.0;
                let sb = (st + h / (segs as f32 * 2.0)).min(y0 + h);
                cv.line(lx, st, lx, sb, line_w, dim);
            }
        }
    }

    for (i, lane) in slice.iter().enumerate() {
        let lcx = x0 + (i as f32 + 0.5) * w;
        draw_flat_upright_lane_arrows(cv, lane, lcx, cy, w, h, col, dim);
    }

    // Single BMW Ego-Lane Upward Chevron (`▲`) ONLY under the lane currently occupied by the car
    if !is_back {
        if let Some(ego_idx) = ego_shifted.filter(|&idx| idx < n) {
            let ego_cx = x0 + (ego_idx as f32 + 0.5) * w;
            let top_y = (y0 + h + 3.0).round();
            let hw = (w * 0.25).clamp(5.5, 9.0);
            let ch = 8.0;
            let notch_y = top_y + ch - 2.4;
            let bot_y = top_y + ch;
            cv.triangle([[ego_cx, top_y - 1.5], [ego_cx + hw + 1.5, bot_y + 1.0], [ego_cx, notch_y + 1.2]], hud_col::OUTLINE);
            cv.triangle([[ego_cx, top_y - 1.5], [ego_cx, notch_y + 1.2], [ego_cx - hw - 1.5, bot_y + 1.0]], hud_col::OUTLINE);
            cv.triangle([[ego_cx, top_y], [ego_cx + hw, bot_y], [ego_cx, notch_y]], pal.primary);
            cv.triangle([[ego_cx, top_y], [ego_cx, notch_y], [ego_cx - hw, bot_y]], pal.primary);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_flat_upright_lane_arrows(
    cv: &mut Canvas,
    lane: &NavLaneItem,
    cx: f32,
    cy: f32,
    cell_w: f32,
    cell_h: f32,
    col: Rgba,
    dim: Rgba,
) {
    let s = (cell_h / 78.0).min(cell_w / 58.0);
    let w = (12.2 * s).max(2.4);
    let info = lane.info.as_deref().unwrap_or("");
    if info.eq_ignore_ascii_case("ELLIPSIS") {
        for dx in [-12.0, 0.0, 12.0] {
            cv.circle(cx + dx * s, cy, (3.0 * s).max(1.6), dim);
        }
        return;
    }
    let blocked = info.eq_ignore_ascii_case("BLOCKED");
    let has_badge = matches!(
        info.to_ascii_uppercase().as_str(),
        "HOV" | "BUS" | "BIKE" | "SCOOTER" | "TOLL_ETC" | "TOLL_CASH" | "TOLL_ETC_CASH"
    );
    let all_dirs: Vec<&str> = lane
        .others
        .iter()
        .chain(lane.follows.iter())
        .map(String::as_str)
        .filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case("NONE"))
        .collect();
    let is_multi = all_dirs.len() > 1;
    let has_straight = all_dirs.iter().any(|d| d.eq_ignore_ascii_case("STRAIGHT_ON"));
    let has_left = all_dirs.iter().any(|d| d.to_ascii_uppercase().contains("LEFT"));
    let has_right = all_dirs.iter().any(|d| d.to_ascii_uppercase().contains("RIGHT"));
    let stem_x = if has_straight {
        if has_right && !has_left { -8.0 } else if has_left && !has_right { 8.0 } else { 0.0 }
    } else {
        0.0
    };

    let draw_one = |cv: &mut Canvas, dir: &str, c: Rgba| {
        let up = dir.to_ascii_uppercase();
        if up.is_empty() || up == "NONE" {
            return;
        }
        let mir = if up.contains("LEFT") { -1.0f32 } else { 1.0f32 };
        if up.contains("UTURN") || up.contains("U_TURN") {
            let mut p = vec![[10.0, 34.0], [10.0, -12.0]];
            for i in 1..=8 {
                let a = i as f32 * std::f32::consts::PI / 8.0;
                p.push([10.0 * a.cos(), -12.0 - 10.0 * a.sin()]);
            }
            p.push([-10.0, 14.0]);
            draw_seamless_arrow_path(cv, &p, cx, cy, -mir, s, w * 0.84, 0.78, c);
            return;
        }
        let deg = if up.contains("SLIGHT") {
            45
        } else if up.contains("HARD") || up.contains("SHARP") {
            135
        } else if up.contains("LEFT") || up.contains("RIGHT") {
            90
        } else {
            0
        };
        if deg == 0 {
            let bot = if has_badge && !is_multi { 0.0 } else { 34.0 };
            draw_seamless_arrow_path(cv, &[[stem_x, bot], [stem_x, -36.0]], cx, cy, 1.0, s, w * if is_multi { 0.84 } else { 1.0 }, if is_multi { 0.90 } else { 1.0 }, c);
            return;
        }
        let local_sx = stem_x * mir;
        let pts = if !is_multi {
            match deg {
                90 => round_polyline(&[[-8.0, 34.0], [-8.0, -14.0], [24.0, -14.0]], 8.0, 12.0),
                45 => round_polyline(&[[-4.0, 34.0], [-4.0, -1.0], [23.0, -30.0]], 8.0, 12.0),
                _ => round_polyline(&[[-10.0, 34.0], [-10.0, -14.0], [22.0, 16.0]], 8.0, 12.0),
            }
        } else {
            match deg {
                90 => round_polyline(&[[local_sx, 34.0], [local_sx, 2.0], [25.0, 2.0]], 6.0, 10.0),
                45 => round_polyline(&[[local_sx, 34.0], [local_sx, 6.0], [25.0, -20.0]], 6.0, 10.0),
                _ => round_polyline(&[[local_sx, 34.0], [local_sx, -2.0], [23.0, 20.0]], 6.0, 10.0),
            }
        };
        draw_seamless_arrow_path(cv, &pts, cx, cy, mir, s, w * if is_multi { 0.80 } else { 0.96 }, if is_multi { 0.78 } else { 0.94 }, c);
    };

    for d in &lane.others {
        draw_one(cv, d, dim);
    }
    let follow_col = if lane.hi && !blocked { col } else { dim };
    for d in &lane.follows {
        draw_one(cv, d, follow_col);
    }

    // Special lane badges (HOV diamond, Bus, Bike, Toll)
    if has_badge && !blocked {
        let bcol = if lane.hi { col } else { dim };
        let by = cy + 20.0 * s;
        if info.eq_ignore_ascii_case("HOV") {
            let rx = (8.8 * s).max(3.2);
            let ry = (13.0 * s).max(4.6);
            let pts = [[cx, by - ry], [cx + rx, by], [cx, by + ry], [cx - rx, by], [cx, by - ry]];
            cv.stroke(&pts, (2.8 * s).max(1.5), bcol);
        } else {
            cv.stroke_round_rect(cx - 7.5 * s, by - 7.5 * s, 15.0 * s, 15.0 * s, 3.0 * s, (2.0 * s).max(1.4), bcol);
        }
    }

    if blocked {
        let r = 12.0 * s;
        let xw = (4.0 * s).max(2.2);
        cv.line(cx - r, cy - r, cx + r, cy + r, xw, dim);
        cv.line(cx - r, cy + r, cx + r, cy - r, xw, dim);
    }
}

// ---------------------------------------------------------------------------
// Component 6: Traffic Progress Pill & Road Hazard Pills
// ---------------------------------------------------------------------------

fn draw_v9_alert_or_traffic_pill(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    alert: &HudHazardAlert,
    x: f32,
    y: f32,
    max_w: f32,
    lang: &str,
) {
    if alert.icon == "traffic" {
        draw_v9_traffic_pill(cv, fonts, alert, x, y, max_w, lang);
    } else {
        draw_v9_hazard_pill(cv, fonts, alert, x, y, max_w, lang);
    }
}

fn draw_v9_traffic_pill(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    alert: &HudHazardAlert,
    x: f32,
    y: f32,
    max_w: f32,
    lang: &str,
) {
    let pw = max_w.min(266.0);
    let tr_rib = alert.traffic.as_ref();
    let has_segs = tr_rib.is_some_and(|r| !r.segments.is_empty());
    let h = if has_segs { 52.0 } else { 38.0 };
    let cx = x + pw * 0.5;

    // Neutral dark glass backdrop — purely informational, zero colored alarm rim
    cv.round_rect(x, y, pw, h, 9.0, Rgba::new(12, 16, 24, 204));
    cv.stroke_round_rect(x, y, pw, h, 9.0, 1.0, Rgba::new(112, 130, 154, 68));

    let lbl_col = Rgba::rgb(174, 194, 218);
    let time_col = Rgba::rgb(246, 196, 108);

    // Header: "Traffic in 0.6 mi" or "In traffic"
    let hdr_txt = if alert.inside {
        tr(lang, "hud.traffic.inTraffic", "In traffic").to_string()
    } else if let Some(ref d) = alert.dist {
        let u = alert.unit.as_deref().unwrap_or("");
        format!(
            "{} {}{d}{}",
            tr(lang, "hud.traffic.word", "Traffic"),
            tr(lang, "hud.traffic.inPrefix", "in "),
            if u.is_empty() { String::new() } else { format!(" {u}") }
        )
    } else {
        format!("{} {}", tr(lang, "hud.traffic.word", "Traffic"), tr(lang, "hud.traffic.aheadWord", "ahead"))
    };
    cv.text_outlined(fonts, &hdr_txt, cx, y + 16.0, 14.0, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Center);

    if let Some(rib) = tr_rib.filter(|r| !r.segments.is_empty()) {
        let pad_x = 12.0;
        let bar_x = x + pad_x;
        let bar_y = y + 23.0;
        let bar_w = pw - pad_x * 2.0;
        let bar_h = 7.0;
        cv.round_rect(bar_x - 1.0, bar_y - 1.0, bar_w + 2.0, bar_h + 2.0, 4.5, hud_col::OUTLINE);
        cv.round_rect(bar_x, bar_y, bar_w, bar_h, 3.5, Rgba::new(24, 30, 40, 230));

        let inner_x = bar_x + 1.0;
        let inner_w = bar_w - 2.0;
        let has_adv = !alert.inside && (alert.metres.is_some_and(|m| m > 30.0) || alert.dist.is_some());
        let green_w = if has_adv {
            let dm = alert.metres.unwrap_or(400.0).max(50.0);
            let lm = rib.length_m.max(200.0);
            inner_w * (dm / (dm + lm)).clamp(0.18, 0.36)
        } else {
            0.0
        };
        if green_w > 1.0 {
            cv.fill_rect(inner_x, bar_y + 1.0, green_w, bar_h - 2.0, hud_col::TRAFFIC_GREEN);
        }

        let jam_x = inner_x + green_w;
        let jam_w = (inner_w - green_w).max(20.0);
        let total_w: f32 = rib.segments.iter().map(|s| s.weight.max(0.1)).sum::<f32>().max(1.0);
        let mut acc = 0.0f32;
        for seg in &rib.segments {
            let sx0 = jam_x + (acc / total_w) * jam_w;
            acc += seg.weight.max(0.1);
            let sx1 = jam_x + (acc / total_w) * jam_w;
            let sc = match seg.flow.to_ascii_lowercase().as_str() {
                "green" => hud_col::TRAFFIC_GREEN,
                "yellow" => hud_col::TRAFFIC_YELLOW,
                "red" => hud_col::TRAFFIC_RED,
                "dark_red" => hud_col::TRAFFIC_DARK_RED,
                "passed" => hud_col::TRAFFIC_PASSED,
                _ => hud_col::TRAFFIC_ORANGE,
            };
            cv.fill_rect(sx0, bar_y + 1.0, (sx1 - sx0).max(1.0), bar_h - 2.0, sc);
        }

        // Live white car-position dart (➤)
        let mx = if alert.inside {
            jam_x + jam_w * rib.progress_frac.clamp(0.05, 0.95)
        } else {
            inner_x + 2.0
        };
        let my = bar_y + bar_h * 0.5;
        cv.triangle([[mx + 5.2, my], [mx - 4.0, my - 4.8], [mx - 1.8, my]], hud_col::LUMINOUS_WHITE);
        cv.triangle([[mx + 5.2, my], [mx - 1.8, my], [mx - 4.0, my + 4.8]], hud_col::LUMINOUS_WHITE);

        // Footer: "1.4 mi · 6 min"
        let len_full = format!("{} {}", rib.length_dist, rib.length_unit).trim().to_string();
        let delay = rib.delay_text.trim().trim_start_matches('+').to_string();
        let bot_y = y + 46.0;
        if !len_full.is_empty() && !delay.is_empty() {
            let w1 = fonts.measure_text(&len_full, FontStyle::Bold, 13.0, 0.0);
            let w2 = fonts.measure_text(&delay, FontStyle::Bold, 13.0, 0.0);
            let tot = w1 + 12.0 + w2;
            let sx = cx - tot * 0.5;
            cv.text_outlined(fonts, &len_full, sx, bot_y, 13.0, Rgba::rgb(232, 238, 248), FontStyle::Bold, TextAlign::Left);
            cv.circle(sx + w1 + 6.0, bot_y - 4.0, 1.6, lbl_col);
            cv.text_outlined(fonts, &delay, sx + w1 + 12.0, bot_y, 13.0, time_col, FontStyle::Bold, TextAlign::Left);
        } else if !delay.is_empty() {
            cv.text_outlined(fonts, &delay, cx, bot_y, 13.0, time_col, FontStyle::Bold, TextAlign::Center);
        } else if !len_full.is_empty() {
            cv.text_outlined(fonts, &len_full, cx, bot_y, 13.0, lbl_col, FontStyle::Bold, TextAlign::Center);
        }
    } else if !alert.subtitle.is_empty() {
        cv.text_outlined(fonts, &alert.subtitle, cx, y + 32.0, 13.0, time_col, FontStyle::Bold, TextAlign::Center);
    }
}

fn draw_v9_hazard_pill(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    alert: &HudHazardAlert,
    x: f32,
    y: f32,
    max_w: f32,
    lang: &str,
) {
    let is_red = alert.severity == "red";
    let accent = if is_red { hud_col::BRAKE_CRIMSON } else { hud_col::BRAKE_AMBER };
    let fill = if is_red { Rgba::new(62, 14, 18, 224) } else { Rgba::new(58, 42, 12, 224) };
    let h = 32.0f32;
    let label = if !alert.title.is_empty() {
        alert.title.to_ascii_uppercase()
    } else {
        tr(lang, "hud.pill.ALERT", "ALERT").to_string()
    };
    let is_len = alert.inside && alert.length_dist.is_some();
    let dist_str = if is_len {
        format!(
            "{} {}",
            alert.length_dist.as_deref().unwrap_or(""),
            alert.length_unit.as_deref().unwrap_or("")
        )
        .trim()
        .to_string()
    } else if let Some(ref d) = alert.dist {
        format!("{d} {}", alert.unit.as_deref().unwrap_or("")).trim().to_string()
    } else if alert.inside {
        tr(lang, "hud.now", "NOW").to_string()
    } else {
        String::new()
    };

    let icon_slot = 30.0;
    let len_icon_w = if is_len { 18.0 } else { 0.0 };
    let dist_w = if !dist_str.is_empty() {
        len_icon_w + fonts.measure_text(&dist_str, FontStyle::Bold, 15.0, 0.0)
    } else {
        0.0
    };
    let mid_gap = if !dist_str.is_empty() { 8.0 } else { 0.0 };
    let max_lbl_w = (max_w - icon_slot - 14.0 - dist_w - mid_gap).max(40.0);
    let (lbl_fit, _) = Canvas::fit_text_line(fonts, &label, max_lbl_w, &[15.0], FontStyle::Bold);
    let lbl_w = fonts.measure_text(&lbl_fit, FontStyle::Bold, 15.0, 0.0);
    let pw = (icon_slot + lbl_w + mid_gap + dist_w + 14.0).min(max_w);
    let px = (x + (max_w - pw) * 0.5).max(x);

    cv.round_rect(px - 1.0, y - 1.0, pw + 2.0, h + 2.0, 9.0, hud_col::OUTLINE);
    cv.round_rect(px, y, pw, h, 8.0, fill);
    cv.stroke_round_rect(px + 1.0, y + 1.0, pw - 2.0, h - 2.0, 7.0, 1.8, accent);

    // Compact warning triangle icon
    let tcx = px + 16.0;
    let tcy = y + 16.0;
    cv.triangle([[tcx, tcy - 9.0], [tcx + 10.0, tcy + 8.0], [tcx - 10.0, tcy + 8.0]], accent);
    cv.triangle([[tcx, tcy - 5.5], [tcx + 6.5, tcy + 5.5], [tcx - 6.5, tcy + 5.5]], fill);
    cv.fill_rect(tcx - 1.0, tcy - 2.5, 2.0, 5.0, hud_col::LUMINOUS_WHITE);
    cv.fill_rect(tcx - 1.0, tcy + 3.5, 2.0, 1.8, hud_col::LUMINOUS_WHITE);

    let mut tx = px + icon_slot + 2.0;
    let dw = cv.text_outlined(fonts, &lbl_fit, tx, y + 21.5, 15.0, accent, FontStyle::Bold, TextAlign::Left);
    tx += dw + mid_gap;
    if !dist_str.is_empty() {
        if is_len {
            // Double-headed length arrow (↔)
            let ly = y + 16.0;
            cv.fill_rect(tx + 4.0, ly - 1.0, 7.0, 2.0, hud_col::LUMINOUS_WHITE);
            cv.triangle([[tx, ly], [tx + 5.0, ly - 4.0], [tx + 5.0, ly + 4.0]], hud_col::LUMINOUS_WHITE);
            cv.triangle([[tx + 15.0, ly], [tx + 10.0, ly - 4.0], [tx + 10.0, ly + 4.0]], hud_col::LUMINOUS_WHITE);
            tx += 18.0;
        }
        cv.text_outlined(fonts, &dist_str, tx, y + 21.5, 15.0, hud_col::LUMINOUS_WHITE, FontStyle::Bold, TextAlign::Left);
    }
}

/// Helper to compose a full `800x480` HUD frame with our `560x280` safe window placed at `(120, 100)`.
/// Useful for both standalone PNG export and pixel keepout auditing.
pub fn render_v9_hud_800x480(
    fonts: &mut FontEngine,
    inp: &HudRenderInput<'_>,
) -> (Canvas, HudRenderOutcome) {
    let mut safe = Canvas::new(HUD_SAFE_W, HUD_SAFE_H);
    let outcome = paint_v9_hud(&mut safe, fonts, inp);
    let mut full = Canvas::new(800, 480);
    full.blit_rgba(HUD_SAFE_X, HUD_SAFE_Y, safe.w, safe.h, &safe.data);
    (full, outcome)
}
