//! Right-Wing BC Widgets (`536x520` at `1244,88` on `0x203` panel):
//! - Media (calibrated artwork wing backdrop + rounded cover + title/artist/album + slant bar)
//! - Efficiency & Trip (asymmetric BMW boomerang efficiency gauge + Ø avg + status + 3 trip cols)
//! - Performance & Gearbox (ICE/PHEV ZF 8HP & dedicated BEV electric performance)
//! - Vehicle Health & TPMS (abstract top-down car schematic + 4 wheels + 3 mechanical vitals)
//! - Auto-Charging ETA widget (`EST. FINISH` + remaining + HV pack V & batt temp)
//! - Per-domain Alert Pin pages (`alert:tpms`, `alert:thermals`, `alert:electrical`, `alert:brakes`)
//! - Live Backdrop Calibration overlay + GPU-faded Page Indicator Dots.

use std::collections::BTreeMap;

use crate::config::{normalize_widget_order, Settings};
use crate::render::canvas::{Canvas, Rgba, TextAlign};
use crate::render::car_schematic::get_car_top_schematic;
use crate::render::cluster::{col, ClusterThemePalette};
use crate::render::font::{FontEngine, FontStyle};
use crate::render::i18n::{tr, tr1};
use crate::render::image_decode::{
    build_stock_default_cover, paint_wing_mask_preview, CoverBackdropCache, CoverThumb,
};
use crate::render::units_fmt::{
    draw_lightning_bolt, format_comma_int, format_duration, format_ev_eff, format_fuel_eff,
    format_speed, format_temp, MI_PER_KM, PSI_PER_BAR, UK_MPG_FACTOR, US_MPG_FACTOR,
};
use crate::types::{
    BackdropCalState, ChargingSnapshot, DomainAlert, EfficiencySnapshot, MediaSnapshot,
    ResolvedUnits, TelemetrySnapshot, TireSnapshot, TpmsSnapshot, VehicleProfileSnapshot,
    WingGeometry,
};

pub const COVER_SIDE: u32 = 176;

pub fn domain_page_of_alert(alert: &DomainAlert) -> &'static str {
    match alert.page.as_str() {
        "tpms" => "tpms",
        "thermals" => "thermals",
        "electrical" => "electrical",
        "brakes" => "brakes",
        _ => match alert.id.as_str() {
            "tpms" | "tpms_temp" | "tpms_leak" | "tpms_imbalance" => "tpms",
            "v12" | "v12_chg" | "soc12" | "chg_fault" => "electrical",
            "brake_heat" | "brakes" => "brakes",
            _ => "thermals",
        },
    }
}

pub fn build_right_widget_cycle(
    settings: &Settings,
    is_charging: bool,
    alert_pages: &BTreeMap<String, bool>,
) -> Vec<String> {
    let mut enabled = Vec::new();
    if is_charging {
        enabled.push("charging".to_string());
    }
    for domain in ["tpms", "thermals", "electrical", "brakes"] {
        if alert_pages.get(domain).copied().unwrap_or(false) {
            enabled.push(format!("alert:{domain}"));
        }
    }
    let order = normalize_widget_order(&settings.widget_order);
    for id in order.split(',') {
        let on = match id {
            "media" => settings.widget_media,
            "efficiency" => settings.widget_efficiency,
            "performance" => settings.widget_performance,
            "health" => settings.widget_health,
            _ => false,
        };
        if on {
            enabled.push(id.to_string());
        }
    }
    enabled
}

pub fn resolve_right_widget_page(
    settings: &Settings,
    media: &MediaSnapshot,
    is_charging: bool,
    bc_base: i64,
    alert_pages: &BTreeMap<String, bool>,
) -> String {
    let enabled = build_right_widget_cycle(settings, is_charging, alert_pages);
    if enabled.is_empty() {
        return "off".to_string();
    }
    let mut cycle = enabled;
    cycle.push("off".to_string());
    let n = cycle.len() as i64;
    let delta = media.bc_step - bc_base;
    let idx = ((delta % n) + n) % n;
    cycle[idx as usize].clone()
}

/// Soft frameless contrast scrim + subtle radial glow strictly clipped within right-wing safe bounds.
pub fn paint_wing_contrast_backdrop(
    cv: &mut Canvas,
    cx: f32,
    cy: f32,
    glow_rgb: [u8; 3],
    glow_alpha: u8,
    max_y_opt: Option<u32>,
) {
    let rx = 204.0f32;
    let ry = 196.0f32;
    let scrim_max = 146.0f32;
    let glow_r = 192.0f32;
    let min_x = 6u32;
    let max_x = (cv.w.saturating_sub(1)).min(420);
    let min_y = 52u32;
    let max_y = max_y_opt.unwrap_or(454).min(cv.h.saturating_sub(1));

    let x0 = min_x.max(((cx - rx).min(cx - glow_r)).floor().max(0.0) as u32);
    let x1 = max_x.min(((cx + rx).max(cx + glow_r)).ceil().max(0.0) as u32);
    let y0 = min_y.max(((cy - ry).min(cy - glow_r)).floor().max(0.0) as u32);
    let y1 = max_y.min(((cy + ry).max(cy + glow_r)).ceil().max(0.0) as u32);

    let inv_rx = 1.0 / rx;
    let inv_ry = 1.0 / ry;
    let inv_gr = 1.0 / glow_r;
    let r0 = f32::from(glow_rgb[0]);
    let g0 = f32::from(glow_rgb[1]);
    let b0 = f32::from(glow_rgb[2]);
    let ga = f32::from(glow_alpha);

    for y in y0..=y1 {
        let sy = (y as f32 - cy) * inv_ry;
        let sy2 = sy * sy;
        let gy = (y as f32 - cy) * inv_gr;
        let gy2 = gy * gy;
        let bot_fade = if max_y.saturating_sub(y) < 14 {
            (max_y.saturating_sub(y) as f32 / 14.0).clamp(0.0, 1.0)
        } else {
            1.0
        };
        let row = (y as usize) * (cv.w as usize);
        for x in x0..=x1 {
            let sx = (x as f32 - cx) * inv_rx;
            let s2 = sx * sx + sy2;
            let da = if s2 < 1.0 {
                ((1.0 - s2) * (1.0 - s2) * scrim_max * bot_fade) / 255.0
            } else {
                0.0
            };
            let gx = (x as f32 - cx) * inv_gr;
            let g2 = gx * gx + gy2;
            let sa = if g2 < 1.0 {
                ((1.0 - g2) * (1.0 - g2) * ga * bot_fade) / 255.0
            } else {
                0.0
            };
            if da <= 0.004 && sa <= 0.004 {
                continue;
            }
            let oa = sa + da * (1.0 - sa);
            if oa <= 0.004 {
                continue;
            }
            let idx = (row + x as usize) * 4;
            cv.data[idx] = ((r0 * sa + 6.0 * da * (1.0 - sa)) / oa).round() as u8;
            cv.data[idx + 1] = ((g0 * sa + 11.0 * da * (1.0 - sa)) / oa).round() as u8;
            cv.data[idx + 2] = ((b0 * sa + 19.0 * da * (1.0 - sa)) / oa).round() as u8;
            cv.data[idx + 3] = (oa * 255.0).round() as u8;
        }
    }
}

fn fill_slant_bar(cv: &mut Canvas, x0: i32, y: i32, w: i32, h: i32, fill_w: i32, c: Rgba) {
    if fill_w <= 0 || w <= 0 || h <= 0 {
        return;
    }
    let max_w = fill_w.clamp(1, w);
    for row in 0..h {
        let py = y + row;
        if py < 0 || py >= cv.h as i32 {
            continue;
        }
        let row_end = (x0 + max_w - row).max(x0 + 1).min(x0 + w);
        for px in x0..row_end {
            if px >= 0 && px < cv.w as i32 {
                cv.set_pixel_raw(px, py, c);
            }
        }
        if row_end >= x0 && row_end < cv.w as i32 {
            let cur = cv.pixel(row_end as u32, py as u32);
            if cur[3] < 220 {
                cv.set_pixel_raw(row_end, py, Rgba::new(2, 6, 12, 220));
            }
        }
    }
}

fn blit_cover_art(cv: &mut Canvas, ox: i32, oy: i32, cover: &CoverThumb, radius: f32, target_side: u32) {
    let src_side = cover.w;
    if src_side == 0 || cover.rgba.len() < (src_side * src_side * 4) as usize {
        return;
    }
    let side = target_side.max(16);
    let scale = if side == src_side {
        1.0f32
    } else {
        (src_side - 1) as f32 / (side - 1).max(1) as f32
    };
    for y in 0..side {
        let py = oy + y as i32;
        if py < 0 || py >= cv.h as i32 {
            continue;
        }
        let dy = if (y as f32) < radius {
            radius - 0.5 - y as f32
        } else if (y as f32) >= side as f32 - radius {
            y as f32 - (side as f32 - radius - 0.5)
        } else {
            0.0
        };
        let sy = if scale == 1.0 { y as f32 } else { y as f32 * scale };
        let iy0 = sy.floor() as u32;
        let iy1 = (iy0 + 1).min(src_side - 1);
        let fy = sy - iy0 as f32;
        for x in 0..side {
            let px = ox + x as i32;
            if px < 0 || px >= cv.w as i32 {
                continue;
            }
            let dx = if (x as f32) < radius {
                radius - 0.5 - x as f32
            } else if (x as f32) >= side as f32 - radius {
                x as f32 - (side as f32 - radius - 0.5)
            } else {
                0.0
            };
            let mut cov = 1.0f32;
            if dx > 0.0 && dy > 0.0 {
                let dist = (dx * dx + dy * dy).sqrt();
                if dist >= radius + 0.5 {
                    continue;
                }
                if dist > radius - 0.5 {
                    cov = radius + 0.5 - dist;
                }
            }
            let (sr, sg, sb, sa) = if scale == 1.0 {
                let o = ((y * src_side + x) * 4) as usize;
                (cover.rgba[o], cover.rgba[o + 1], cover.rgba[o + 2], cover.rgba[o + 3])
            } else {
                let sx = x as f32 * scale;
                let ix0 = sx.floor() as u32;
                let ix1 = (ix0 + 1).min(src_side - 1);
                let fx = sx - ix0 as f32;
                let o00 = ((iy0 * src_side + ix0) * 4) as usize;
                let o10 = ((iy0 * src_side + ix1) * 4) as usize;
                let o01 = ((iy1 * src_side + ix0) * 4) as usize;
                let o11 = ((iy1 * src_side + ix1) * 4) as usize;
                let w00 = (1.0 - fx) * (1.0 - fy);
                let w10 = fx * (1.0 - fy);
                let w01 = (1.0 - fx) * fy;
                let w11 = fx * fy;
                let b = |ch: usize| {
                    (f32::from(cover.rgba[o00 + ch]) * w00
                        + f32::from(cover.rgba[o10 + ch]) * w10
                        + f32::from(cover.rgba[o01 + ch]) * w01
                        + f32::from(cover.rgba[o11 + ch]) * w11)
                        .round() as u8
                };
                (b(0), b(1), b(2), b(3))
            };
            cv.blend_px(px, py, Rgba::new(sr, sg, sb, sa), cov);
        }
    }
    cv.stroke_round_rect(
        ox as f32,
        oy as f32,
        side as f32,
        side as f32,
        radius,
        1.0,
        Rgba::new(255, 255, 255, 52),
    );
}

// ---------------------------------------------------------------------------
// 1. Right-Wing Media Widget
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn paint_right_media(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    cover_cache: &mut CoverBackdropCache,
    media: &MediaSnapshot,
    geom: &WingGeometry,
    ox: i32,
    oy: i32,
    show_album_opt: bool,
    lang: &str,
    drive_mode: &str,
    theme: ClusterThemePalette,
) {
    cv.clear(col::CLEAR);
    let has_media = media.active && !media.title.is_empty();
    let show_album = show_album_opt && has_media && !media.album.is_empty();
    let fg_cx = 220.0f32;
    let cover_side = if show_album { 156u32 } else { COVER_SIDE };
    let cover_x = 220 - (cover_side / 2) as i32;
    let cover_y = if show_album { 86 } else { 98 };
    let vy = if show_album { 270.0 } else { 274.0 };

    let real_cover = if has_media {
        cover_cache
            .get_or_decode(media.cover_rev, media.cover_art_bytes.as_deref(), 124)
            .cloned()
    } else {
        None
    };

    if let Some(ref cover) = real_cover {
        let tag = format!("real:{}", media.cover_rev);
        let bg = cover_cache.get_or_build_backdrop(
            &tag, cover, geom, cv.w, cv.h, ox, oy, fg_cx, vy, 96, false,
        );
        if bg.len() == cv.data.len() {
            cv.data.copy_from_slice(bg);
        }
        blit_cover_art(cv, cover_x, cover_y, cover, 4.0, cover_side);
    } else {
        let def_cover = build_stock_default_cover(drive_mode, has_media, theme.is_crimson);
        let tag = format!("def:{}:{}:{}", drive_mode, u8::from(has_media), u8::from(theme.is_crimson));
        let bg = cover_cache.get_or_build_backdrop(
            &tag,
            &def_cover,
            geom,
            cv.w,
            cv.h,
            ox,
            oy,
            fg_cx,
            vy,
            if has_media { 80 } else { 62 },
            false,
        );
        if bg.len() == cv.data.len() {
            cv.data.copy_from_slice(bg);
        }
        blit_cover_art(cv, cover_x, cover_y, &def_cover, 2.0, cover_side);
        cv.stroke_round_rect(
            cover_x as f32,
            cover_y as f32,
            cover_side as f32,
            cover_side as f32,
            2.0,
            1.5,
            Rgba::new(176, 186, 198, 128),
        );
    }

    if !has_media {
        let (fit, sz) = Canvas::fit_text_line(
            fonts,
            tr(lang, "ov.noMedia", "No Media Playing"),
            376.0,
            &[30.0, 27.0, 24.0],
            FontStyle::Bold,
        );
        cv.text_clean(fonts, &fit, fg_cx, 344.0, sz, col::MEDIA_SUB, FontStyle::Bold, TextAlign::Center);
        return;
    }

    let title_sizes: &[f32] = if show_album {
        &[36.0, 33.0, 30.0, 28.0]
    } else {
        &[42.0, 38.0, 35.0, 32.0]
    };
    let (t_fit, t_sz) = Canvas::fit_text_line(
        fonts,
        &media.title,
        if show_album { 390.0 } else { 392.0 },
        title_sizes,
        FontStyle::Bold,
    );
    cv.text_clean(
        fonts,
        &t_fit,
        fg_cx,
        if show_album { 296.0 } else { 338.0 },
        t_sz,
        col::WHITE,
        FontStyle::Bold,
        TextAlign::Center,
    );

    let src_disp = if media.source.is_empty() {
        String::new()
    } else {
        let key = format!("media.src.{}", media.source);
        tr(lang, &key, &media.source).to_string()
    };
    let sub_raw = if !media.artist.is_empty() {
        media.artist.as_str()
    } else {
        src_disp.as_str()
    };
    if !sub_raw.is_empty() {
        let a_sizes: &[f32] = if show_album {
            &[26.0, 24.0, 22.0]
        } else {
            &[31.0, 28.0, 25.0]
        };
        let (a_fit, a_sz) = Canvas::fit_text_line(fonts, sub_raw, if show_album { 384.0 } else { 388.0 }, a_sizes, FontStyle::Label);
        cv.text_clean(
            fonts,
            &a_fit,
            fg_cx,
            if show_album { 336.0 } else { 382.0 },
            a_sz,
            Rgba::rgb(221, 227, 236),
            FontStyle::Label,
            TextAlign::Center,
        );
    }

    if show_album {
        let (al_fit, al_sz) = Canvas::fit_text_line(fonts, &media.album, 376.0, &[22.0, 20.0, 18.0], FontStyle::Label);
        if !al_fit.is_empty() {
            cv.text_clean(fonts, &al_fit, fg_cx, 372.0, al_sz, col::TAG_GRAY, FontStyle::Label, TextAlign::Center);
        }
    }

    draw_media_progress_strip(cv, fonts, media, 220, show_album, &src_disp, lang, theme);
}

#[allow(clippy::too_many_arguments)]
fn draw_media_progress_strip(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    media: &MediaSnapshot,
    fg_cx: i32,
    show_album: bool,
    src_disp: &str,
    lang: &str,
    theme: ClusterThemePalette,
) {
    let bar_w = 356i32;
    let bar_x0 = fg_cx - bar_w / 2;
    let bar_x1 = bar_x0 + bar_w;
    let bar_y = 440i32;
    let bar_h = 12i32;

    if let (Some(total), Some(elapsed)) = (media.total_sec, media.elapsed_sec) {
        if total > 0.0 {
            let frac = media.frac.unwrap_or(elapsed / total).clamp(0.0, 1.0);
            let fill_w = ((bar_w as f32 * frac).round() as i32).max(bar_h + 2);
            let rem = media.remain_sec.unwrap_or((total - elapsed).max(0.0)).max(0.0);
            let rem_dur = format_duration(Some(rem));
            let rem_label = if !media.playing {
                format!("{}  -{rem_dur}", tr(lang, "ov.paused", "PAUSED"))
            } else {
                format!("-{rem_dur}")
            };
            cv.text_clean(
                fonts,
                &rem_label,
                bar_x1 as f32,
                if show_album { 424.0 } else { 426.0 },
                if show_album { 21.0 } else { 22.0 },
                if !media.playing { col::TAG_GRAY } else { Rgba::rgb(228, 234, 242) },
                FontStyle::Label,
                TextAlign::Right,
            );
            fill_slant_bar(cv, bar_x0, bar_y, bar_w, bar_h, bar_w, col::PROG_TRACK);
            fill_slant_bar(
                cv,
                bar_x0,
                bar_y,
                bar_w,
                bar_h,
                fill_w,
                if !media.playing {
                    Rgba::new(164, 170, 178, 230)
                } else {
                    theme.prog_fill
                },
            );
            return;
        }
    }

    let live_tag = if !media.playing {
        tr(lang, "ov.paused", "PAUSED")
    } else if !src_disp.is_empty() {
        src_disp
    } else {
        tr(lang, "ov.liveAudio", "LIVE AUDIO")
    };
    cv.text_clean(
        fonts,
        live_tag,
        bar_x1 as f32,
        428.0,
        20.0,
        if !media.playing { col::TAG_GRAY } else { col::MEDIA_TIME },
        FontStyle::Label,
        TextAlign::Right,
    );
}

// ---------------------------------------------------------------------------
// 2. Right-Wing Efficiency & Trip Widget (Asymmetric BMW Boomerang Gauge)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn paint_right_efficiency(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    eff: &EfficiencySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    lang: &str,
    theme: ClusterThemePalette,
) {
    cv.clear(col::CLEAR);
    let left_x = 26.0f32;
    let bot_left = 30.0f32;
    let bot_right = 396.0f32;
    let mid_x = 212.0f32;
    let bot_cx = 213.0f32;
    let is_ev = profile.is_ev;
    let is_phev = profile.vehicle_type == "phev";
    let ev_mode = units.ev_eff_unit.as_str();
    let fuel_mode = units.fuel_eff_unit.as_str();
    let is_mi = units.dist_unit == "mi";
    let d_scale = if is_mi { MI_PER_KM } else { 1.0 };
    let d_unit = if is_mi { " mi" } else { " km" };
    let is_dfco = !is_ev && eff.is_dfco;
    let hv_kw = t.hv_kw.filter(|v| v.is_finite());
    let is_regen = if is_ev {
        profile.mode == "ev_regen" || hv_kw.is_some_and(|kw| kw <= -0.5)
    } else {
        is_dfco || hv_kw.is_some_and(|kw| kw <= -1.0)
    };

    let (scale_max, scale_mid, scale_top, scale_unit, higher_better) = if is_ev {
        match ev_mode {
            "kwh_100km" => (40.0f32, "20", "40", "kWh/100km", false),
            "wh_mi" => (600.0, "300", "600", "Wh/mi", false),
            _ => (20.0, "10", "20", "mi/kWh", true),
        }
    } else {
        match fuel_mode {
            "l_100km" => (20.0f32, "10", "20", "l/100km", false),
            "km_l" => (30.0, "15", "30", "km/L", true),
            "mpg_uk" => (90.0, "45", "90", "MPG UK", true),
            _ => (90.0, "45", "90", "MPG", true),
        }
    };

    let (inst_num, inst_text) = if is_ev {
        let ef = format_ev_eff(eff.ev_km_per_kwh, units, eff.is_ev_regen);
        let zero_draw = eff.is_ev_regen || is_regen || eff.ev_km_per_kwh.is_some_and(|v| v >= 500.0);
        let num = eff.ev_km_per_kwh.filter(|v| v.is_finite() && *v > 0.0).map(|v| match ev_mode {
            "kwh_100km" => if zero_draw { 0.0 } else { 100.0 / v },
            "wh_mi" => if zero_draw { 0.0 } else { 1000.0 / (v * MI_PER_KM) },
            _ => if zero_draw { scale_max } else { v * MI_PER_KM },
        });
        (num, ef.value)
    } else {
        let ff = format_fuel_eff(eff.fuel_l_per_100km, is_dfco, units);
        let num = if is_dfco {
            Some(if higher_better { scale_max } else { 0.0 })
        } else {
            eff.fuel_l_per_100km.filter(|v| v.is_finite() && *v > 0.0).map(|v| match fuel_mode {
                "l_100km" => v,
                "km_l" => 100.0 / v,
                "mpg_uk" => UK_MPG_FACTOR / v,
                _ => US_MPG_FACTOR / v,
            })
        };
        (num, ff.value)
    };

    let (avg_num, avg_text) = if is_ev {
        if let Some(avg) = t.avg_ev_km_per_kwh.filter(|v| v.is_finite() && *v > 0.0) {
            match ev_mode {
                "kwh_100km" => (Some(100.0 / avg), format!("{:.1}", 100.0 / avg)),
                "wh_mi" => {
                    let v = 1000.0 / (avg * MI_PER_KM);
                    (Some(v), format!("{}", v.round() as i32))
                }
                _ => {
                    let v = avg * MI_PER_KM;
                    (Some(v), format!("{v:.1}"))
                }
            }
        } else {
            (None, String::new())
        }
    } else if let Some(avg) = t.avg_fuel_l100.filter(|v| v.is_finite() && *v > 0.0) {
        let v = match fuel_mode {
            "l_100km" => avg,
            "km_l" => 100.0 / avg,
            "mpg_uk" => UK_MPG_FACTOR / avg,
            _ => US_MPG_FACTOR / avg,
        };
        (Some(v), format!("{v:.1}"))
    } else {
        (None, String::new())
    };

    let glow_rgb = if is_ev {
        [56, 199, 255]
    } else if theme.is_crimson {
        theme.glow_rgb
    } else {
        [168, 176, 186]
    };
    paint_wing_contrast_backdrop(cv, 210.0, 260.0, glow_rgb, if is_ev { 26 } else if theme.is_crimson { 20 } else { 16 }, None);

    if let Some(ref raw_lbl) = t.bc_reset_label {
        let trimmed = raw_lbl.trim();
        if !trimmed.is_empty() {
            let key = format!("ov.reset.{}", trimmed.to_ascii_uppercase());
            let lbl = tr(lang, &key, trimmed);
            let (fit, sz) = Canvas::fit_text_line(fonts, lbl, 148.0, &[16.0, 15.0, 14.0], FontStyle::Bold);
            cv.text_outlined(fonts, &fit, left_x, 92.0, sz, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        }
    }

    // Asymmetric BMW Boomerang Efficiency Gauge (y = 98..324 main, y = 330..362 regen)
    let y_top = 98i32;
    let y_bot = 324i32;
    let y_mid = (y_top + y_bot) / 2;
    let y_reg_top = 330i32;
    let y_reg_bot = 362i32;
    let band_w = 32i32;
    let outer_x_at = |py: i32| -> i32 {
        let dy = (py - 220) as f32;
        let l_top = 342.0 + 0.84 * dy;
        let l_bot = 342.0 - 0.58 * dy;
        let dl = l_top - l_bot;
        (0.5 * (l_top + l_bot) - 0.5 * (dl * dl + 1600.0).sqrt()).round() as i32
    };

    let fill_frac = inst_num.map_or(0.0, |v| (v / scale_max).clamp(0.0, 1.0));
    let y_fill = if inst_num.is_some() {
        y_bot - (fill_frac * (y_bot - y_top) as f32).round() as i32
    } else {
        y_bot + 1
    };
    let regen_frac = if is_regen {
        hv_kw
            .filter(|kw| *kw < -0.3)
            .map_or(0.74, |kw| (kw.abs() / 35.0).clamp(0.35, 1.0))
    } else {
        0.0
    };
    let y_reg_fill = y_reg_top + (regen_frac * (y_reg_bot - y_reg_top) as f32).round() as i32;

    for py in y_top..=y_bot {
        let ox = outer_x_at(py);
        let ix = ox - band_w;
        let f_row = (y_bot - py) as f32 / (y_bot - y_top) as f32;
        let is_sub_tick = py > y_top + 4 && py < y_bot - 4 && ((f_row * 4.0) - (f_row * 4.0).round()).abs() < 0.014;
        let is_lit = inst_num.is_some() && py >= y_fill;
        let is_cap = inst_num.is_some() && fill_frac > 0.01 && (py == y_fill || py == y_fill + 1);
        for px in ix..=ox {
            let depth = (px - ix) as f32 / band_w as f32;
            let c = if px >= ox - 2 {
                if is_lit { Rgba::new(246, 248, 252, 252) } else { Rgba::new(216, 220, 226, 230) }
            } else if px == ix {
                Rgba::new(96, 102, 112, 145)
            } else if is_cap {
                if is_ev { Rgba::new(215, 250, 255, 255) } else { Rgba::new(252, 250, 248, 255) }
            } else if is_sub_tick && px >= ox - 9 {
                Rgba::new(232, 236, 242, 235)
            } else if is_lit {
                if is_ev {
                    Rgba::new((28.0 + depth * 42.0) as u8, (162.0 + depth * 62.0) as u8, (234.0 + depth * 21.0) as u8, 238)
                } else if theme.is_crimson {
                    Rgba::new((206.0 + depth * 49.0) as u8, (72.0 + depth * 46.0) as u8, (58.0 + depth * 36.0) as u8, 236)
                } else {
                    Rgba::new((162.0 + depth * 62.0) as u8, (172.0 + depth * 60.0) as u8, (186.0 + depth * 56.0) as u8, 232)
                }
            } else {
                Rgba::new((24.0 + depth * 16.0) as u8, (26.0 + depth * 16.0) as u8, (30.0 + depth * 18.0) as u8, 206)
            };
            cv.set_pixel_raw(px, py, c);
        }
    }

    let ox_top = outer_x_at(y_top);
    let ox_mid = outer_x_at(y_mid);
    let ox_bot = outer_x_at(y_bot);
    cv.fill_rect((ox_top - band_w - 14) as f32, y_top as f32, (band_w + 16) as f32, 2.0, Rgba::new(226, 236, 248, 242));
    cv.fill_rect((ox_mid - 12) as f32, (y_mid - 1) as f32, 13.0, 3.0, Rgba::new(236, 244, 255, 245));
    cv.fill_rect((ox_bot - band_w - 14) as f32, y_bot as f32, (band_w + 16) as f32, 2.0, Rgba::new(226, 236, 248, 242));

    // Below-zero regen pocket
    for py in y_reg_top..=y_reg_bot {
        let ox = outer_x_at(py);
        let ix = ox - band_w;
        let is_lit = is_regen && py <= y_reg_fill;
        for px in ix..=ox {
            let depth = (px - ix) as f32 / band_w as f32;
            let c = if px >= ox - 2 {
                if is_lit { Rgba::new(85, 218, 255, 248) } else { Rgba::new(118, 142, 170, 185) }
            } else if px == ix {
                Rgba::new(72, 96, 126, 145)
            } else if is_lit {
                Rgba::new((28.0 + depth * 40.0) as u8, (148.0 + depth * 68.0) as u8, 255, 240)
            } else {
                Rgba::new(14, 24, 38, 198)
            };
            cv.set_pixel_raw(px, py, c);
        }
    }
    let ox_reg_bot = outer_x_at(y_reg_bot);
    cv.fill_rect((ox_reg_bot - band_w) as f32, y_reg_bot as f32, (band_w + 1) as f32, 1.0, Rgba::new(118, 142, 170, 185));

    // Vector battery icon [- +]
    let bat_x = (ox_reg_bot + 26) as f32;
    let bat_y = 338.0f32;
    let bat_col = if is_regen { col::CYAN } else { Rgba::new(86, 124, 162, 195) };
    cv.stroke_round_rect(bat_x, bat_y + 4.0, 26.0, 15.0, 2.0, 1.8, bat_col);
    cv.fill_rect(bat_x + 5.0, bat_y, 4.0, 4.0, bat_col);
    cv.fill_rect(bat_x + 17.0, bat_y, 4.0, 4.0, bat_col);
    cv.fill_rect(bat_x + 5.0, bat_y + 10.0, 5.0, 2.0, bat_col);
    cv.fill_rect(bat_x + 15.0, bat_y + 10.0, 6.0, 2.0, bat_col);
    cv.fill_rect(bat_x + 17.0, bat_y + 8.0, 2.0, 6.0, bat_col);

    // Scale labels
    cv.text_outlined(fonts, scale_top, (ox_top - band_w - 19) as f32, (y_top + 7) as f32, 19.0, Rgba::rgb(208, 214, 222), FontStyle::Bold, TextAlign::Right);
    cv.text_outlined(fonts, scale_mid, (ox_mid - band_w - 11) as f32, (y_mid + 7) as f32, 19.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    cv.text_outlined(fonts, "0", (ox_bot - band_w - 19) as f32, (y_bot + 7) as f32, 19.0, Rgba::rgb(208, 214, 222), FontStyle::Bold, TextAlign::Right);

    // Ø Average pointer
    if let Some(av) = avg_num {
        let frac = (av / scale_max).clamp(0.0, 1.0);
        let y_avg = y_bot - (frac * (y_bot - y_top) as f32).round() as i32;
        let ox_a = outer_x_at(y_avg);
        let ix_a = ox_a - band_w;
        cv.fill_rect((ix_a - 7) as f32, (y_avg + 2) as f32, (band_w + 17) as f32, 2.0, Rgba::new(2, 6, 12, 225));
        cv.fill_rect((ix_a - 7) as f32, (y_avg - 2) as f32, (band_w + 17) as f32, 4.0, Rgba::new(248, 252, 255, 255));

        let lbl_y = (y_avg + 10).clamp(y_top + 26, y_bot + 4) as f32;
        let phi_cx = (ox_a + 17) as f32;
        let phi_cy = lbl_y - 9.0;
        cv.arc(phi_cx, phi_cy, 5.2, 7.1, 0.0, 360.0, Rgba::new(236, 244, 252, 250));
        cv.line(phi_cx - 6.5, phi_cy + 6.5, phi_cx + 6.5, phi_cy - 6.5, 1.8, Rgba::new(236, 244, 252, 250));
        let avg_max = (398.0 - (phi_cx + 11.0)).max(44.0);
        let (fit, sz) = Canvas::fit_text_line(fonts, &avg_text, avg_max, &[30.0, 26.0, 22.0], FontStyle::Num);
        cv.text_outlined(fonts, &fit, phi_cx + 11.0, lbl_y, sz, col::WHITE, FontStyle::Num, TextAlign::Left);
    }

    // Hero instantaneous readout
    let hero_x = 214.0f32;
    let hero_col = if is_regen { col::CYAN } else { col::WHITE };
    let h_sizes: &[f32] = if inst_text.len() >= 4 { &[62.0, 54.0, 46.0] } else { &[72.0, 62.0, 52.0] };
    let (h_fit, h_sz) = Canvas::fit_text_line(fonts, &inst_text, 188.0, h_sizes, FontStyle::Num);
    cv.text_outlined(fonts, &h_fit, hero_x, 214.0, h_sz, hero_col, FontStyle::Num, TextAlign::Right);
    let (u_fit, u_sz) = Canvas::fit_text_line(fonts, scale_unit, 188.0, &[23.0, 20.0, 18.0], FontStyle::Bold);
    cv.text_outlined(fonts, &u_fit, hero_x, 250.0, u_sz, col::NEUTRAL_VAL, FontStyle::Bold, TextAlign::Right);

    let pwr_tag = if is_ev {
        if is_regen { tr(lang, "ov.eff.evRegen", "EV REGEN") } else { tr(lang, "ov.eff.evDrive", "EV DRIVE") }
    } else if is_dfco {
        tr(lang, "ov.eff.coasting", "COASTING")
    } else {
        tr(lang, "ov.eff.gasEngine", "GAS ENGINE")
    };
    let (pt_fit, pt_sz) = Canvas::fit_text_line(fonts, pwr_tag, 188.0, &[17.0, 15.0, 14.0], FontStyle::Bold);
    cv.text_outlined(fonts, &pt_fit, hero_x, 280.0, pt_sz, if is_ev { col::CYAN } else { col::TAG_GRAY }, FontStyle::Bold, TextAlign::Right);

    // Hybrid / Powertrain status line
    let (st_text, st_col, st_dot) = format_efficiency_status(t, eff, profile, units, lang);
    let (st_fit, st_sz) = Canvas::fit_text_line(fonts, &st_text, 354.0, &[18.0, 17.0, 16.0, 15.0], FontStyle::Bold);
    let st_w = fonts.measure_text(&st_fit, FontStyle::Bold, st_sz, 0.0);
    let dot_x = (mid_x - (st_w + 16.0) * 0.5).max(left_x + 2.0) + 5.0;
    cv.circle(dot_x, 381.0, 4.6, st_dot);
    cv.text_outlined(fonts, &st_fit, dot_x + 12.0, 387.0, st_sz, st_col, FontStyle::Bold, TextAlign::Left);

    // 3 compact bottom trip columns
    cv.fill_rect(bot_left, 403.0, bot_right - bot_left, 1.0, col::DIVIDER);
    let fmt_dist = |km: Option<f32>| -> String {
        km.filter(|v| v.is_finite() && *v >= 0.0)
            .map_or_else(|| "--".to_string(), |v| format!("{:.1}{d_unit}", v * d_scale))
    };
    let fmt_time = |mins: Option<f32>| -> String {
        mins.filter(|v| v.is_finite() && *v >= 0.0).map_or_else(|| "--".to_string(), |m| {
            let mm = m.round() as u32;
            let h = mm / 60;
            if h > 0 { format!("{h}h {}m", mm % 60) } else { format!("{mm}m") }
        })
    };
    let avg_spd_str = t.bc_avg_speed_kmh.filter(|v| v.is_finite() && *v > 0.5).map_or_else(
        || "--".to_string(),
        |v| {
            let (s, u) = format_speed(Some(v), units);
            format!("{s} {u}")
        },
    );
    let has_coast = t.bc_coasting_km.is_some_and(|v| v.is_finite() && v >= 0.0);
    let trip_val = if t.trip_dist_km.is_some_and(|v| v.is_finite() && v >= 0.0) {
        fmt_dist(t.trip_dist_km)
    } else {
        fmt_time(t.trip_minutes)
    };

    let cols: [(&str, String, Rgba); 3] = if is_phev {
        [
            (tr(lang, "ov.eff.lblEdrive", "eDRIVE"), fmt_dist(t.bc_edrive_km), col::CYAN),
            if has_coast {
                (tr(lang, "ov.eff.lblCoast", "COAST"), fmt_dist(t.bc_coasting_km), col::WHITE)
            } else {
                (tr(lang, "ov.eff.lblAvgSpd", "AVG SPD"), avg_spd_str, col::WHITE)
            },
            (tr(lang, "ov.eff.lblTrip", "TRIP"), trip_val, col::WHITE),
        ]
    } else {
        [
            if has_coast {
                (tr(lang, "ov.eff.lblCoast", "COAST"), fmt_dist(t.bc_coasting_km), col::WHITE)
            } else {
                (tr(lang, "ov.eff.lblTime", "TIME"), fmt_time(t.trip_minutes), col::WHITE)
            },
            (tr(lang, "ov.eff.lblAvgSpd", "AVG SPD"), avg_spd_str, col::WHITE),
            (tr(lang, "ov.eff.lblTrip", "TRIP"), trip_val, col::WHITE),
        ]
    };
    let xs = [bot_left, bot_cx, bot_right];
    let aligns = [TextAlign::Left, TextAlign::Center, TextAlign::Right];
    for i in 0..3 {
        cv.text_outlined(fonts, cols[i].0, xs[i], 421.0, 14.0, col::TAG_GRAY, FontStyle::Bold, aligns[i]);
        let (vf, vsz) = Canvas::fit_text_line(fonts, &cols[i].1, 118.0, &[24.0, 22.0, 20.0], FontStyle::Num);
        cv.text_outlined(fonts, &vf, xs[i], 447.0, vsz, cols[i].2, FontStyle::Num, aligns[i]);
    }
}

fn format_efficiency_status(
    t: &TelemetrySnapshot,
    eff: &EfficiencySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    lang: &str,
) -> (String, Rgba, Rgba) {
    if t.sailing {
        return (
            tr(lang, "ov.effSt.sailing", "SAILING  -  COASTING FREE").to_string(),
            col::CYAN,
            col::CYAN,
        );
    }
    if profile.is_ev {
        if let Some(rp) = t.regen_recovery_pct.filter(|v| v.is_finite()) {
            return (
                tr1(lang, "ov.effSt.regenPct", "eDRIVE  -  {0}% REGEN RECOVERY", &format!("{}", rp.round() as i32)),
                col::CYAN,
                col::CYAN,
            );
        }
        let is_regen = profile.mode == "ev_regen" || t.hv_kw.is_some_and(|kw| kw <= -0.5);
        let txt = if is_regen {
            tr(lang, "ov.effSt.regenActive", "eDRIVE  -  REGEN ACTIVE")
        } else {
            tr(lang, "ov.effSt.edriveActive", "eDRIVE ACTIVE")
        };
        return (txt.to_string(), col::CYAN, col::CYAN);
    }
    if profile.vehicle_type != "ice" {
        if let Some(ref raw) = t.ice_start_reason {
            let up = raw.to_ascii_uppercase();
            let reason = match up.as_str() {
                "LOW_SOC" => Some(tr(lang, "ov.effSt.ice.LOW_SOC", "ENGINE ON  -  LOW BATTERY")),
                "COLD_ENG" => Some(tr(lang, "ov.effSt.ice.COLD_ENG", "ENGINE ON  -  WARM-UP")),
                "COLD_HV" => Some(tr(lang, "ov.effSt.ice.COLD_HV", "ENGINE ON  -  COLD BATTERY")),
                "HVAC" => Some(tr(lang, "ov.effSt.ice.HVAC", "ENGINE ON  -  CLIMATE CONTROL")),
                "DRIVER" => Some(tr(lang, "ov.effSt.ice.DRIVER", "ENGINE ON  -  POWER DEMAND")),
                "SYSTEM" => Some(tr(lang, "ov.effSt.ice.SYSTEM", "ENGINE ON  -  SYSTEM REQUEST")),
                _ => None,
            };
            if let Some(txt) = reason {
                return (txt.to_string(), col::AMBER, col::AMBER);
            }
        }
        if eff.is_dfco {
            return (tr(lang, "ov.effSt.coastingCut", "COASTING  -  FUEL CUT").to_string(), col::CYAN, col::CYAN);
        }
        if t.hv_kw.is_some_and(|kw| kw <= -1.0) {
            return (tr(lang, "ov.effSt.hybridChg", "HYBRID  -  BATTERY CHARGING").to_string(), col::CYAN, col::CYAN);
        }
        return (
            tr(lang, "ov.effSt.hybridDrive", "HYBRID DRIVE").to_string(),
            Rgba::rgb(203, 213, 225),
            Rgba::new(165, 185, 210, 235),
        );
    }
    if eff.is_dfco {
        return (tr(lang, "ov.effSt.coastingCut", "COASTING  -  FUEL CUT").to_string(), col::CYAN, col::CYAN);
    }
    if let Some(spd) = t.bc_avg_speed_kmh.filter(|v| v.is_finite() && *v > 1.0) {
        let (v, u) = format_speed(Some(spd), units);
        return (
            tr1(lang, "ov.effSt.avgSpeed", "AVG SPEED  {0}", &format!("{v} {u}")),
            Rgba::rgb(203, 213, 225),
            Rgba::new(148, 176, 206, 230),
        );
    }
    (
        tr(lang, "ov.effSt.fuelEff", "FUEL EFFICIENCY").to_string(),
        Rgba::rgb(203, 213, 225),
        Rgba::new(148, 176, 206, 230),
    )
}

// ---------------------------------------------------------------------------
// 3. Right-Wing Performance & Gearbox Widget (ICE/PHEV + BEV)
// ---------------------------------------------------------------------------

struct PerfPalette {
    glow_rgb: [u8; 3],
    accent: Rgba,
    gear_col: Rgba,
    reticle_ring: Rgba,
    reticle_inner: Rgba,
    nominal_bar: Rgba,
}

fn perf_palette(drive_mode: &str, is_ev: bool, is_cold: bool) -> PerfPalette {
    let dm = drive_mode.to_ascii_lowercase();
    if dm == "sport" {
        PerfPalette {
            glow_rgb: [235, 62, 48],
            accent: Rgba::new(255, 90, 60, 245),
            gear_col: Rgba::rgb(255, 107, 74),
            reticle_ring: Rgba::new(148, 86, 82, 165),
            reticle_inner: Rgba::new(108, 66, 64, 120),
            nominal_bar: Rgba::new(206, 218, 232, 225),
        }
    } else if dm == "eco" {
        PerfPalette {
            glow_rgb: [44, 178, 255],
            accent: Rgba::new(56, 199, 255, 245),
            gear_col: col::CYAN,
            reticle_ring: Rgba::new(78, 124, 162, 165),
            reticle_inner: Rgba::new(58, 92, 124, 120),
            nominal_bar: Rgba::new(56, 199, 255, 240),
        }
    } else if is_ev && !is_cold {
        PerfPalette {
            glow_rgb: [56, 188, 255],
            accent: Rgba::new(56, 199, 255, 245),
            gear_col: col::CYAN,
            reticle_ring: Rgba::new(84, 114, 148, 165),
            reticle_inner: Rgba::new(62, 86, 114, 120),
            nominal_bar: Rgba::new(56, 199, 255, 240),
        }
    } else {
        PerfPalette {
            glow_rgb: [232, 132, 52],
            accent: Rgba::new(245, 158, 66, 245),
            gear_col: Rgba::rgb(248, 250, 252),
            reticle_ring: Rgba::new(142, 118, 96, 160),
            reticle_inner: Rgba::new(104, 88, 72, 118),
            nominal_bar: Rgba::new(198, 212, 228, 230),
        }
    }
}

fn max_tpms_temp_c(tpms: &TpmsSnapshot) -> Option<f32> {
    [&tpms.fl, &tpms.fr, &tpms.rl, &tpms.rr]
        .iter()
        .filter_map(|c| c.temp_c.filter(|v| v.is_finite() && *v > -45.0 && *v < 160.0))
        .fold(None, |acc, v| Some(acc.map_or(v, |a: f32| a.max(v))))
}

#[allow(clippy::too_many_arguments)]
pub fn paint_right_performance(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    settings: &Settings,
    lang: &str,
    ev_peak_kw: f32,
    ev_peak_regen_kw: f32,
) {
    if profile.vehicle_type == "bev" {
        paint_right_performance_bev(cv, fonts, t, profile, units, lang, ev_peak_kw, ev_peak_regen_kw);
        return;
    }
    cv.clear(col::CLEAR);
    let is_ev = profile.is_ev;
    let is_phev = profile.vehicle_type != "ice";
    let pal = perf_palette(&t.drive_mode, is_ev, profile.is_cold);
    let left_x = 26.0f32;
    let right_x = 398.0f32;
    let span_w = right_x - left_x;
    let top_right_safe = 336.0f32;
    let b_heat = profile.brake_heat_pct.round().clamp(0.0, 100.0) as i32;
    let any_hot = t.oil_temp_c.is_some_and(|v| v >= settings.oil_warn_c as f32)
        || t.gearbox_oil_c.is_some_and(|v| v >= settings.gearbox_warn_c as f32)
        || (is_phev && t.batt_temp_c.is_some_and(|v| v >= 42.0))
        || b_heat >= 55;

    paint_wing_contrast_backdrop(
        cv,
        212.0,
        260.0,
        if any_hot && !t.drive_mode.eq_ignore_ascii_case("sport") { [255, 150, 56] } else { pal.glow_rgb },
        if any_hot { 26 } else { 22 },
        None,
    );

    // Zone 1A: Active gear + 1-8 gear ladder + clutch pill + shift ms / cold ceiling
    let gear_num = t.gear.filter(|&g| (1..=8).contains(&g));
    let stage = t.stage.as_deref().unwrap_or(if gear_num.is_some() { "D" } else { "P" });
    let prog = t.program.as_deref().unwrap_or("D");
    let prog_txt = if matches!(stage, "P" | "R" | "N") {
        stage.to_string()
    } else if let Some(g) = gear_num {
        format!("{prog}{g}")
    } else {
        prog.to_string()
    };
    cv.text_outlined(fonts, &prog_txt, left_x, 130.0, 56.0, pal.gear_col, FontStyle::Bold, TextAlign::Left);

    for g in 1..=8i32 {
        let gx = 138.0 + (g - 1) as f32 * 26.0;
        let is_cur = gear_num == Some(g) && stage == "D";
        let g_col = if is_cur { pal.gear_col } else { Rgba::rgb(98, 116, 139) };
        cv.text_outlined(fonts, &g.to_string(), gx, 100.0, if is_cur { 26.0 } else { 18.0 }, g_col, FontStyle::Bold, TextAlign::Center);
        if is_cur {
            cv.fill_rect(gx - 9.0, 107.0, 18.0, 3.0, pal.accent);
        }
    }

    let c_state = t.gearbox.clutch_state.as_deref().unwrap_or(if stage == "P" {
        "parked"
    } else if gear_num.is_some() {
        "locked"
    } else {
        "idle"
    });
    let (cl_lbl, cl_col, cl_bg, cl_rim) = match c_state {
        "locked" => (
            tr(lang, "ov.perf.clutch.locked", "DIRECT").to_string(),
            col::GREEN,
            Rgba::new(14, 52, 42, 234),
            Rgba::new(52, 211, 153, 215),
        ),
        "sailing" => (
            tr(lang, "ov.perf.clutch.sailing", "SAILING").to_string(),
            col::CYAN,
            Rgba::new(12, 42, 62, 234),
            Rgba::new(56, 199, 255, 215),
        ),
        "shifting" => (
            tr(lang, "ov.perf.clutch.shifting", "SHIFT").to_string(),
            col::AMBER,
            Rgba::new(64, 42, 12, 234),
            Rgba::new(255, 179, 71, 220),
        ),
        "slip" => {
            let sl = t.gearbox.slip_rpm.unwrap_or(0.0).round() as i32;
            let s = if sl >= 0 { format!("+{sl}") } else { format!("{sl}") };
            (
                tr1(lang, "ov.perf.clutch.slip", "SLIP {0}", &s),
                col::AMBER,
                Rgba::new(64, 42, 12, 234),
                Rgba::new(255, 179, 71, 220),
            )
        }
        "open" => (
            tr(lang, "ov.perf.clutch.open", "OPEN").to_string(),
            Rgba::rgb(203, 213, 225),
            Rgba::new(22, 34, 50, 228),
            Rgba::new(100, 128, 160, 185),
        ),
        "parked" => (
            tr(lang, "ov.perf.clutch.parked", "PARK").to_string(),
            Rgba::rgb(203, 213, 225),
            Rgba::new(22, 34, 50, 228),
            Rgba::new(100, 128, 160, 185),
        ),
        _ => (
            tr(lang, "ov.perf.clutch.idle", "IDLE").to_string(),
            Rgba::rgb(203, 213, 225),
            Rgba::new(22, 34, 50, 228),
            Rgba::new(100, 128, 160, 185),
        ),
    };
    cv.round_rect(128.0, 116.0, 92.0, 27.0, 13.0, cl_bg);
    cv.stroke_round_rect(128.0, 116.0, 92.0, 27.0, 13.0, 1.5, cl_rim);
    let (clf, clsz) = Canvas::fit_text_line(fonts, &cl_lbl, 80.0, &[16.0, 14.0, 13.0], FontStyle::Bold);
    cv.text_outlined(fonts, &clf, 174.0, 136.0, clsz, cl_col, FontStyle::Bold, TextAlign::Center);

    if profile.is_cold {
        if let Some(ceil) = profile.cold_ceiling_rpm {
            let txt = tr1(lang, "ov.perf.maxRpm", "MAX {0}", &ceil.to_string());
            let (fit, sz) = Canvas::fit_text_line(fonts, &txt, top_right_safe - 228.0, &[19.0, 17.0, 16.0], FontStyle::Bold);
            cv.text_outlined(fonts, &fit, top_right_safe, 137.0, sz, Rgba::rgb(147, 197, 253), FontStyle::Bold, TextAlign::Right);
        }
    } else if let Some(ref ls) = t.gearbox.last_shift {
        if ls.from != ls.to {
            if let Some(dur) = ls.duration_ms.filter(|&d| d > 0) {
                let txt = format!("{}->{} {}ms", ls.from, ls.to, dur);
                let (fit, sz) = Canvas::fit_text_line(fonts, &txt, top_right_safe - 228.0, &[19.0, 17.0, 16.0], FontStyle::Bold);
                cv.text_outlined(fonts, &fit, top_right_safe, 137.0, sz, Rgba::rgb(216, 226, 238), FontStyle::Bold, TextAlign::Right);
            }
        }
    }

    // Zone 1B: Shaft / E-motor RPM & Torque / Boost + Load Bar
    let shaft_rpm = t
        .gearbox
        .shaft_rpm
        .filter(|v| v.is_finite() && *v > 0.0)
        .or_else(|| t.rpm.filter(|v| v.is_finite() && *v > 0.0))
        .map_or(0, |v| v.round() as i64);
    let shaft_lbl = if is_ev {
        tr(lang, "ov.perf.emotor", "E-MOTOR")
    } else {
        tr(lang, "ov.perf.inShaft", "IN SHAFT")
    };
    let shaft_str = if shaft_rpm > 0 { format_comma_int(shaft_rpm) } else { "--".to_string() };
    cv.text_outlined(fonts, shaft_lbl, left_x, 176.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    let sh_w = cv.text_outlined(fonts, &shaft_str, left_x, 212.0, 34.0, col::WHITE, FontStyle::Num, TextAlign::Left);
    if shaft_rpm > 0 {
        cv.text_outlined(fonts, "rpm", left_x + sh_w + 5.0, 212.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    }

    let is_us = units.system == "us";
    let is_psi = units.press_unit == "psi";
    let (out_lbl, out_val, out_col, load_frac) = if !is_ev && t.boost_bar.is_some_and(|b| b >= 0.35) {
        let b = t.boost_bar.unwrap_or(0.0);
        let v = if is_psi {
            format!("{:.1} psi", b * PSI_PER_BAR)
        } else {
            format!("{b:.2} bar")
        };
        (
            tr(lang, "ov.perf.boost", "BOOST"),
            v,
            if b >= 1.1 { col::AMBER } else { pal.accent },
            (b / 1.5).clamp(0.06, 1.0),
        )
    } else if let Some(tq) = t.gearbox.input_torque_nm.or(t.torque_nm).filter(|v| v.is_finite()) {
        let v = if is_us {
            format!("{} lb-ft", (tq * 0.737_562).round() as i32)
        } else {
            format!("{} Nm", tq.round() as i32)
        };
        let abs_tq = tq.abs();
        (
            if is_ev { tr(lang, "ov.perf.etorque", "E-TORQUE") } else { tr(lang, "ov.perf.torque", "TORQUE") },
            v,
            if abs_tq >= 425.0 { col::AMBER } else if is_ev { pal.accent } else { col::WHITE },
            (abs_tq / 500.0).clamp(0.04, 1.0),
        )
    } else {
        (
            if is_ev { tr(lang, "ov.perf.etorque", "E-TORQUE") } else { tr(lang, "ov.perf.torque", "TORQUE") },
            "--".to_string(),
            col::WHITE,
            0.0,
        )
    };
    cv.text_outlined(fonts, out_lbl, right_x, 176.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    let (ofit, osz) = Canvas::fit_text_line(fonts, &out_val, 176.0, &[34.0, 30.0, 26.0], FontStyle::Num);
    cv.text_outlined(fonts, &ofit, right_x, 212.0, osz, out_col, FontStyle::Num, TextAlign::Right);

    cv.round_rect(left_x, 224.0, span_w, 9.0, 4.0, col::BAR_TRACK);
    if load_frac > 0.0 {
        let bc = if load_frac >= 0.85 {
            Rgba::new(255, 118, 52, 255)
        } else if profile.is_cold {
            Rgba::new(96, 165, 250, 245)
        } else {
            pal.accent
        };
        cv.round_rect(left_x, 224.0, (span_w * load_frac).max(10.0), 9.0, 4.0, bc);
    }

    cv.fill_rect(left_x, 245.0, span_w, 1.0, col::DIVIDER);

    // Zone 2: G-Force Reticle + Rotor/Caliper or xDrive/Grip/Throttle
    paint_perf_g_and_chassis(cv, fonts, t, b_heat, &pal, lang, false);

    cv.fill_rect(left_x, 362.0, span_w, 1.0, col::DIVIDER);

    // Zone 3: 4-Limiter Thermal Strip
    let max_tyre = max_tpms_temp_c(&t.tpms);
    type ThermalBarSpec<'a> = (&'a str, Option<f32>, f32, f32, f32, Option<f32>);
    let specs: [ThermalBarSpec<'_>; 4] = [
        (tr(lang, "ov.tag.oil", "OIL"), t.oil_temp_c, 20.0, settings.oil_warn_c as f32, (settings.oil_warn_c + 14) as f32, Some(settings.cold_oil_c as f32)),
        (tr(lang, "ov.tag.gbx", "GBX"), t.gearbox_oil_c, 20.0, settings.gearbox_warn_c as f32, (settings.gearbox_warn_c + 10) as f32, Some(40.0)),
        if is_phev {
            (tr(lang, "ov.tag.hv", "HV"), t.batt_temp_c, -10.0, 42.0, 48.0, Some(5.0))
        } else {
            (tr(lang, "ov.tag.iat", "IAT"), t.iat_c, 0.0, 55.0, 70.0, None)
        },
        (tr(lang, "ov.tag.tyr", "TYR"), max_tyre, 10.0, 75.0, 85.0, Some(15.0)),
    ];
    let step_x = span_w / 4.0;
    let bw = 76.0f32;
    for (i, &(lbl, val_c, lo, warn, crit, cold_lo)) in specs.iter().enumerate() {
        let cx = left_x + step_x * (i as f32 + 0.5);
        let (st_lbl_c, st_val_c, st_bar_c, val_txt, frac) = if let Some(v) = val_c.filter(|x| x.is_finite()) {
            let (lc, vc, bc) = if v >= crit {
                (col::RED, col::RED, col::RED)
            } else if v >= warn {
                (col::AMBER, col::AMBER, col::AMBER)
            } else if cold_lo.is_some_and(|cl| v < cl) {
                (col::TAG_GRAY, col::ICY_BLUE, Rgba::rgb(96, 165, 250))
            } else {
                (col::TAG_GRAY, col::WHITE, pal.nominal_bar)
            };
            let txt = format!("{}\u{00B0}", format_temp(Some(v), units).value);
            let f = ((v - lo) / (crit - lo).max(1.0)).clamp(0.08, 1.0);
            (lc, vc, bc, txt, f)
        } else {
            (col::TAG_GRAY, col::TAG_GRAY, pal.nominal_bar, "--".to_string(), 0.0)
        };
        cv.text_outlined(fonts, lbl, cx, 388.0, 17.0, st_lbl_c, FontStyle::Bold, TextAlign::Center);
        cv.text_outlined(fonts, &val_txt, cx, 428.0, 34.0, st_val_c, FontStyle::Num, TextAlign::Center);
        cv.round_rect(cx - bw * 0.5, 441.0, bw, 9.0, 4.0, col::BAR_TRACK);
        if frac > 0.0 {
            cv.round_rect(cx - bw * 0.5, 441.0, (bw * frac).max(8.0), 9.0, 4.0, st_bar_c);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_right_performance_bev(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    lang: &str,
    ev_peak_kw: f32,
    ev_peak_regen_kw: f32,
) {
    cv.clear(col::CLEAR);
    let pal = perf_palette(&t.drive_mode, true, false);
    let left_x = 26.0f32;
    let right_x = 398.0f32;
    let span_w = right_x - left_x;
    let top_right_safe = 336.0f32;
    let top_span = top_right_safe - left_x;
    let b_heat = profile.brake_heat_pct.round().clamp(0.0, 100.0) as i32;
    let any_hot = t.batt_temp_c.is_some_and(|v| v >= 42.0) || b_heat >= 55;

    paint_wing_contrast_backdrop(
        cv,
        212.0,
        260.0,
        if any_hot && !t.drive_mode.eq_ignore_ascii_case("sport") { [255, 150, 56] } else { pal.glow_rgb },
        if any_hot { 26 } else { 22 },
        None,
    );

    let hv_kw = t.hv_kw.filter(|v| v.is_finite());
    let is_regen = hv_kw.is_some_and(|kw| kw <= -0.5);
    let abs_kw = hv_kw.map_or(0.0, f32::abs);
    let kw_txt = if hv_kw.is_some() {
        let num = if abs_kw >= 10.0 { format!("{}", abs_kw.round() as i32) } else { format!("{abs_kw:.1}") };
        if is_regen { format!("+{num}") } else { num }
    } else {
        "--".to_string()
    };
    let hero_col = if is_regen { col::CYAN } else { pal.gear_col };
    let mut kw_x = left_x;
    if is_regen {
        kw_x += draw_lightning_bolt(cv, left_x, 88.0, col::CYAN, 28.0) + 6.0;
    }
    let (kw_fit, kw_sz) = Canvas::fit_text_line(fonts, &kw_txt, (224.0 - kw_x - 38.0).max(88.0), &[52.0, 46.0, 40.0, 34.0], FontStyle::Num);
    let kw_w = cv.text_outlined(fonts, &kw_fit, kw_x, 121.0, kw_sz, hero_col, FontStyle::Num, TextAlign::Left);
    cv.text_outlined(fonts, "kW", kw_x + kw_w + 5.0, 121.0, 21.0, if is_regen { Rgba::rgb(101, 183, 219) } else { col::TAG_GRAY }, FontStyle::Bold, TextAlign::Left);

    let peak_lbl = if is_regen { tr(lang, "ov.perf.regenPeak", "REGEN PEAK") } else { tr(lang, "ov.perf.peakKw", "PEAK") };
    let peak_num = if is_regen { ev_peak_regen_kw.max(abs_kw) } else { ev_peak_kw.max(hv_kw.unwrap_or(0.0).max(0.0)) };
    let peak_txt = if peak_num > 0.5 {
        format!("{}{} kW", if is_regen { "+" } else { "" }, peak_num.round() as i32)
    } else {
        "-- kW".to_string()
    };
    cv.text_outlined(fonts, peak_lbl, top_right_safe, 92.0, 14.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    cv.text_outlined(fonts, &peak_txt, top_right_safe, 118.0, 22.0, if is_regen { col::CYAN } else { Rgba::rgb(216, 226, 238) }, FontStyle::Num, TextAlign::Right);

    // Bi-directional Regen | Power bar
    let zero_x = left_x + (top_span * 0.34).round();
    cv.round_rect(left_x, 134.0, top_span, 9.0, 4.0, col::BAR_TRACK);
    if is_regen {
        let rw = ((zero_x - left_x) * (abs_kw / 100.0).clamp(0.06, 1.0)).max(8.0);
        cv.round_rect(zero_x - rw, 134.0, rw, 9.0, 4.0, col::CYAN);
    } else if abs_kw > 0.5 {
        let pw = (((left_x + top_span) - zero_x) * (abs_kw / 250.0).clamp(0.06, 1.0)).max(8.0);
        cv.round_rect(zero_x, 134.0, pw, 9.0, 4.0, pal.accent);
    }
    cv.fill_rect(zero_x - 1.0, 132.0, 2.0, 13.0, col::WHITE);

    // Zone 1B: E-Motor RPM & E-Torque
    let motor_rpm = t.gearbox.shaft_rpm.filter(|v| v.is_finite() && *v > 0.0).map_or(0, |v| v.round() as i64);
    cv.text_outlined(fonts, tr(lang, "ov.perf.emotor", "E-MOTOR"), left_x, 176.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    let m_str = if motor_rpm > 0 { format_comma_int(motor_rpm) } else { "--".to_string() };
    let mw = cv.text_outlined(fonts, &m_str, left_x, 212.0, 34.0, col::WHITE, FontStyle::Num, TextAlign::Left);
    if motor_rpm > 0 {
        cv.text_outlined(fonts, "rpm", left_x + mw + 5.0, 212.0, 18.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    }
    let tq_opt = t.gearbox.input_torque_nm.or(t.torque_nm).filter(|v| v.is_finite());
    let (tq_val, tq_col, load_frac) = if let Some(tq) = tq_opt {
        let v = if units.system == "us" {
            format!("{} lb-ft", (tq * 0.737_562).round() as i32)
        } else {
            format!("{} Nm", tq.round() as i32)
        };
        let c = if tq < -5.0 { col::CYAN } else { pal.accent };
        (v, c, (tq.abs() / 500.0).clamp(0.04, 1.0))
    } else {
        ("--".to_string(), col::WHITE, 0.0)
    };
    cv.text_outlined(fonts, tr(lang, "ov.perf.etorque", "E-TORQUE"), right_x, 176.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    let (tf, tsz) = Canvas::fit_text_line(fonts, &tq_val, 176.0, &[34.0, 30.0, 26.0], FontStyle::Num);
    cv.text_outlined(fonts, &tf, right_x, 212.0, tsz, tq_col, FontStyle::Num, TextAlign::Right);
    cv.round_rect(left_x, 224.0, span_w, 9.0, 4.0, col::BAR_TRACK);
    if load_frac > 0.0 {
        cv.round_rect(left_x, 224.0, (span_w * load_frac).max(10.0), 9.0, 4.0, pal.accent);
    }

    cv.fill_rect(left_x, 245.0, span_w, 1.0, col::DIVIDER);
    paint_perf_g_and_chassis(cv, fonts, t, b_heat, &pal, lang, true);
    cv.fill_rect(left_x, 362.0, span_w, 1.0, col::DIVIDER);

    let max_tyre = max_tpms_temp_c(&t.tpms);
    let cols_ev: [(&str, String, Rgba, f32); 4] = [
        (
            tr(lang, "ov.tag.hv", "HV"),
            t.batt_temp_c.map_or_else(|| "--".to_string(), |v| format!("{}\u{00B0}", format_temp(Some(v), units).value)),
            t.batt_temp_c.map_or(col::TAG_GRAY, |v| if v >= 48.0 { col::RED } else if v >= 42.0 { col::AMBER } else if v < 5.0 { col::ICY_BLUE } else { col::WHITE }),
            t.batt_temp_c.map_or(0.0, |v| ((v + 10.0) / 58.0).clamp(0.08, 1.0)),
        ),
        (
            tr(lang, "ov.tag.pack", "PACK"),
            t.hv_volts.map_or_else(|| "--".to_string(), |v| format!("{}V", v.round() as i32)),
            t.hv_volts.map_or(col::TAG_GRAY, |v| if v < 305.0 { col::RED } else if v < 315.0 { col::AMBER } else { col::WHITE }),
            t.hv_volts.map_or(0.0, |v| ((v - 280.0) / 140.0).clamp(0.08, 1.0)),
        ),
        (
            tr(lang, "ov.tag.tyr", "TYR"),
            max_tyre.map_or_else(|| "--".to_string(), |v| format!("{}\u{00B0}", format_temp(Some(v), units).value)),
            max_tyre.map_or(col::TAG_GRAY, |v| if v >= 85.0 { col::RED } else if v >= 75.0 { col::AMBER } else { col::WHITE }),
            max_tyre.map_or(0.0, |v| ((v - 10.0) / 75.0).clamp(0.08, 1.0)),
        ),
        (
            "12V",
            t.v12.map_or_else(|| t.soc_12v.map_or_else(|| "--".to_string(), |s| format!("{}%", s.round() as i32)), |v| format!("{v:.1}V")),
            t.v12.map_or(col::WHITE, |v| if v < 11.7 { col::RED } else if v < 12.1 { col::AMBER } else { col::WHITE }),
            t.v12.map_or(0.0, |v| ((v - 11.2) / 3.8).clamp(0.08, 1.0)),
        ),
    ];
    let step_x = span_w / 4.0;
    for (i, (lbl, val, vc, frac)) in cols_ev.iter().enumerate() {
        let cx = left_x + step_x * (i as f32 + 0.5);
        cv.text_outlined(fonts, lbl, cx, 388.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
        let (vf, vsz) = Canvas::fit_text_line(fonts, val, step_x - 6.0, &[32.0, 28.0, 24.0, 21.0], FontStyle::Num);
        cv.text_outlined(fonts, &vf, cx, 428.0, vsz, *vc, FontStyle::Num, TextAlign::Center);
        cv.round_rect(cx - 38.0, 441.0, 76.0, 9.0, 4.0, col::BAR_TRACK);
        if *frac > 0.0 {
            cv.round_rect(cx - 38.0, 441.0, (76.0 * *frac).max(8.0), 9.0, 4.0, pal.nominal_bar);
        }
    }
}

fn paint_perf_g_and_chassis(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    b_heat: i32,
    pal: &PerfPalette,
    lang: &str,
    is_bev: bool,
) {
    let g_lat = t.g_lat.filter(|v| v.is_finite()).unwrap_or(0.0);
    let g_long = t.g_long.filter(|v| v.is_finite()).unwrap_or(0.0);
    let peak_g = t.peak_g.filter(|v| v.is_finite()).unwrap_or_else(|| g_lat.hypot(g_long));
    let g_cx = 75.0f32;
    let g_cy = 304.0f32;
    let g_r = 47.0f32;
    cv.arc(g_cx, g_cy, g_r - 1.6, g_r, 0.0, 360.0, pal.reticle_ring);
    cv.arc(g_cx, g_cy, g_r * 0.5 - 1.0, g_r * 0.5, 0.0, 360.0, pal.reticle_inner);
    cv.fill_rect(g_cx - g_r, g_cy, g_r * 2.0, 1.0, pal.reticle_inner);
    cv.fill_rect(g_cx, g_cy - g_r, 1.0, g_r * 2.0, pal.reticle_inner);

    let gx = g_cx + g_lat.clamp(-1.0, 1.0) * g_r;
    let gy = g_cy + (-g_long).clamp(-1.0, 1.0) * g_r;
    cv.line(g_cx, g_cy, gx, gy, 2.5, Rgba::new(pal.accent.0[0], pal.accent.0[1], pal.accent.0[2], 165));
    let g_dot = if peak_g >= 0.75 { col::AMBER } else { pal.accent };
    cv.circle(gx, gy, 8.5, Rgba::new(g_dot.0[0], g_dot.0[1], g_dot.0[2], 95));
    cv.circle(gx, gy, 5.0, g_dot);

    let g_sub = if g_long <= -0.25 {
        tr(lang, "ov.perf.gBraking", "BRAKING")
    } else if g_long >= 0.25 {
        tr(lang, "ov.perf.gAccel", "ACCEL")
    } else if g_lat.abs() >= 0.25 {
        tr(lang, "ov.perf.gCorner", "CORNER")
    } else {
        tr(lang, "ov.perf.gSmooth", "SMOOTH")
    };
    cv.text_outlined(fonts, tr(lang, "ov.perf.peakG", "PEAK G"), 206.0, 276.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);
    cv.text_outlined(fonts, &format!("{peak_g:.2}g"), 206.0, 316.0, 34.0, if peak_g >= 0.75 { col::AMBER } else { col::WHITE }, FontStyle::Num, TextAlign::Right);
    cv.text_outlined(fonts, g_sub, 206.0, 344.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Right);

    cv.fill_rect(218.0, 258.0, 1.0, 92.0, col::SUB_DIVIDER);

    let rx0 = 230.0f32;
    let right_x = 398.0f32;
    let rw = right_x - rx0;
    let b_str = if b_heat < 10 { tr(lang, "ov.brk.cool", "COOL").to_string() } else { format!("{b_heat}%") };
    let b_val_col = if b_heat >= 85 { col::RED } else if b_heat >= 55 { col::AMBER } else { col::WHITE };
    let b_bar_col = if b_heat >= 85 { col::RED } else if b_heat >= 55 { col::AMBER } else { col::GREEN };
    cv.text_outlined(fonts, tr(lang, "ov.perf.rotor", "ROTOR"), rx0, 279.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
    cv.text_outlined(fonts, &b_str, right_x, 281.0, 26.0, b_val_col, FontStyle::Num, TextAlign::Right);
    cv.round_rect(rx0, 291.0, rw, 9.0, 4.0, col::BAR_TRACK);
    cv.round_rect(rx0, 291.0, (rw * (b_heat as f32 / 100.0).max(0.08)).max(10.0), 9.0, 4.0, b_bar_col);

    let active_brake = t.brake_bar.is_some_and(|b| b >= 4.0) || t.friction_g >= 0.12;
    if active_brake {
        let (val, frac) = if let Some(b) = t.brake_bar.filter(|&x| x >= 4.0) {
            (format!("{} bar", b.round() as i32), (b / 70.0).clamp(0.08, 1.0))
        } else {
            (format!("{:.2}g", t.friction_g), (t.friction_g / 0.85).clamp(0.08, 1.0))
        };
        cv.text_outlined(fonts, tr(lang, "ov.perf.caliper", "CALIPER"), rx0, 330.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        let (cf, csz) = Canvas::fit_text_line(fonts, &val, rw - 76.0, &[26.0, 23.0, 20.0], FontStyle::Num);
        cv.text_outlined(fonts, &cf, right_x, 332.0, csz, col::AMBER, FontStyle::Num, TextAlign::Right);
        cv.round_rect(rx0, 342.0, rw, 9.0, 4.0, col::BAR_TRACK);
        cv.round_rect(rx0, 342.0, (rw * frac).max(10.0), 9.0, 4.0, if frac >= 0.8 { col::RED } else { col::AMBER });
    } else if let Some(mu) = t.road_grip_mu.filter(|v| v.is_finite() && *v > 0.0) {
        let gt = if mu >= 0.80 { tr(lang, "ov.perf.gripHigh", "HIGH") } else if mu >= 0.55 { tr(lang, "ov.perf.gripMed", "MED") } else { tr(lang, "ov.perf.gripLow", "LOW") };
        let gcol = if mu < 0.55 { col::AMBER } else { pal.accent };
        cv.text_outlined(fonts, tr(lang, "ov.perf.grip", "GRIP"), rx0, 330.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        let (gf, gsz) = Canvas::fit_text_line(fonts, &format!("{gt} {mu:.2}"), rw - 60.0, &[26.0, 23.0, 21.0], FontStyle::Num);
        cv.text_outlined(fonts, &gf, right_x, 332.0, gsz, gcol, FontStyle::Num, TextAlign::Right);
        cv.round_rect(rx0, 342.0, rw, 9.0, 4.0, col::BAR_TRACK);
        cv.round_rect(rx0, 342.0, (rw * (mu / 1.15).clamp(0.08, 1.0)).max(10.0), 9.0, 4.0, if mu < 0.55 { col::AMBER } else { pal.accent });
    } else {
        let ped = t.pedal_pct.unwrap_or(0.0).round().clamp(0.0, 100.0) as i32;
        let lbl = if is_bev { tr(lang, "ov.perf.pedal", "PEDAL") } else { tr(lang, "ov.perf.throttle", "THROTTLE") };
        cv.text_outlined(fonts, lbl, rx0, 330.0, 17.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &format!("{ped}%"), right_x, 332.0, 26.0, if ped >= 80 { col::AMBER } else { pal.accent }, FontStyle::Num, TextAlign::Right);
        cv.round_rect(rx0, 342.0, rw, 9.0, 4.0, col::BAR_TRACK);
        if ped > 0 {
            cv.round_rect(rx0, 342.0, (rw * ped as f32 / 100.0).max(10.0), 9.0, 4.0, if ped >= 85 { Rgba::rgb(255, 118, 52) } else { pal.accent });
        }
    }
}

// ---------------------------------------------------------------------------
// 4. Right-Wing Vehicle Health & TPMS (Abstract Car Schematic)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TireSev {
    None,
    Ok,
    Amber,
    Red,
}

fn eval_tire_severity(item: &TireSnapshot, alert_override: Option<&str>) -> TireSev {
    if let Some(sev) = alert_override {
        return if sev == "red" { TireSev::Red } else { TireSev::Amber };
    }
    if let Some(p) = item.pressure_bar.filter(|v| v.is_finite() && *v > 0.2 && *v <= 6.5) {
        let def = if let Some(tgt) = item.target_bar.filter(|v| v.is_finite() && *v > 0.5 && *v <= 6.5) {
            tgt - p
        } else if p < 1.72 {
            1.72 - p
        } else {
            0.0
        };
        if def >= 0.50 || p < 1.50 {
            return TireSev::Red;
        }
        if def >= 0.28 {
            return TireSev::Amber;
        }
    }
    if let Some(tc) = item.temp_c.filter(|v| v.is_finite() && *v >= 85.0) {
        return if tc >= 98.0 { TireSev::Red } else { TireSev::Amber };
    }
    if item.pressure_bar.is_some_and(|v| v.is_finite() && v > 0.2) {
        TireSev::Ok
    } else {
        TireSev::None
    }
}

fn draw_top_down_car_tpms(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    mid_x: i32,
    top_car_y: i32,
    tpms: &TpmsSnapshot,
    units: &ResolvedUnits,
    alert: Option<&DomainAlert>,
) -> bool {
    let is_bar = units.press_unit == "bar";
    let unit_str = if is_bar { "bar" } else { "psi" };
    let sch = get_car_top_schematic();
    let car_w = sch.w as i32;
    let car_h = sch.h as i32;
    let car_x = mid_x - car_w / 2;
    let front_cy = top_car_y + sch.front_axle_y;
    let rear_cy = top_car_y + sch.rear_axle_y;
    let bar_w = 11i32;
    let bar_h = 34i32;
    let left_bar_x = car_x + 7;
    let right_bar_x = car_x + car_w - 7 - bar_w;
    let left_tick_x = left_bar_x - 18;
    let right_tick_x = right_bar_x + bar_w + 4;
    let left_text_x = (left_tick_x - 7) as f32;
    let right_text_x = (right_tick_x + 21) as f32;

    let corners: [(&str, &TireSnapshot, i32, i32, i32, f32, TextAlign); 4] = [
        ("FL", &tpms.fl, left_bar_x, front_cy, left_tick_x, left_text_x, TextAlign::Right),
        ("FR", &tpms.fr, right_bar_x, front_cy, right_tick_x, right_text_x, TextAlign::Left),
        ("RL", &tpms.rl, left_bar_x, rear_cy, left_tick_x, left_text_x, TextAlign::Right),
        ("RR", &tpms.rr, right_bar_x, rear_cy, right_tick_x, right_text_x, TextAlign::Left),
    ];

    let mut sevs = [TireSev::None; 4];
    let mut any_live = false;
    for (i, &(k, it, _, _, _, _, _)) in corners.iter().enumerate() {
        let ov = alert
            .filter(|a| a.corner.as_deref() == Some(k))
            .map(|a| a.severity.as_str());
        sevs[i] = eval_tire_severity(it, ov);
        if sevs[i] != TireSev::None {
            any_live = true;
        }
    }

    // 1. Studio shadow
    cv.paint_elliptical_glow(mid_x as f32, top_car_y as f32 + car_h as f32 * 0.52, 56.0, car_h as f32 * 0.54, [2, 5, 10], 145);

    // 2. Alerting wheel arch aura
    for (i, &(_, _, wx, cy, _, _, _)) in corners.iter().enumerate() {
        match sevs[i] {
            TireSev::Red => cv.paint_elliptical_glow((wx + bar_w / 2) as f32, cy as f32, 34.0, 42.0, [239, 68, 68], 105),
            TireSev::Amber => cv.paint_elliptical_glow((wx + bar_w / 2) as f32, cy as f32, 34.0, 42.0, [255, 179, 71], 88),
            _ => {}
        }
    }

    // 3. Integrated wheels
    for (i, &(_, _, wx, cy, _, _, _)) in corners.iter().enumerate() {
        let wy = (cy - bar_h / 2) as f32;
        match sevs[i] {
            TireSev::Red => {
                cv.round_rect((wx - 2) as f32, wy - 2.0, (bar_w + 4) as f32, (bar_h + 4) as f32, 6.0, Rgba::new(239, 68, 68, 110));
                cv.round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, col::RED);
            }
            TireSev::Amber => {
                cv.round_rect((wx - 2) as f32, wy - 2.0, (bar_w + 4) as f32, (bar_h + 4) as f32, 6.0, Rgba::new(255, 179, 71, 95));
                cv.round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, col::AMBER);
            }
            TireSev::Ok => {
                cv.round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, Rgba::new(38, 46, 58, 245));
                cv.stroke_round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, 1.5, Rgba::new(196, 210, 226, 225));
            }
            TireSev::None => {
                cv.round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, Rgba::new(16, 22, 32, 165));
                cv.stroke_round_rect(wx as f32, wy, bar_w as f32, bar_h as f32, 4.0, 1.2, Rgba::new(86, 102, 122, 140));
            }
        }
    }

    // 4. Car schematic sprite over inner wheel edges
    cv.blit_rgba(car_x, top_car_y, sch.w, sch.h, &sch.rgba);

    // 5. Hairline ticks & clean 2-line corner readouts
    for (i, &(_, it, _, cy, tick_x, tx, align)) in corners.iter().enumerate() {
        let sev = sevs[i];
        let tick_col = match sev {
            TireSev::Red => Rgba::new(239, 68, 68, 215),
            TireSev::Amber => Rgba::new(255, 179, 71, 205),
            TireSev::Ok => Rgba::new(142, 160, 182, 105),
            TireSev::None => Rgba::new(84, 100, 120, 75),
        };
        cv.fill_rect(tick_x as f32, (cy - 1) as f32, 14.0, 2.0, tick_col);

        let line1_y = (cy + 8) as f32;
        let line2_y = (cy + 32) as f32;
        if let Some(p) = it.pressure_bar.filter(|v| v.is_finite() && *v > 0.1 && *v <= 7.0) {
            let p_col = match sev {
                TireSev::Red => col::RED,
                TireSev::Amber => col::AMBER,
                _ => col::WHITE,
            };
            let u_col = match sev {
                TireSev::Red => Rgba::rgb(248, 113, 113),
                TireSev::Amber => Rgba::rgb(246, 186, 103),
                _ => Rgba::rgb(138, 163, 190),
            };
            let num_str = if is_bar { format!("{p:.1}") } else { format!("{}", (p * PSI_PER_BAR).round() as i32) };
            if align == TextAlign::Right {
                let uw = fonts.measure_text(unit_str, FontStyle::Bold, 16.0, 0.0);
                cv.text_outlined(fonts, unit_str, tx, line1_y - 1.0, 16.0, u_col, FontStyle::Bold, TextAlign::Right);
                cv.text_outlined(fonts, &num_str, tx - uw - 4.0, line1_y, 38.0, p_col, FontStyle::Num, TextAlign::Right);
            } else {
                let vw = fonts.measure_text(&num_str, FontStyle::Num, 38.0, 0.0);
                cv.text_outlined(fonts, &num_str, tx, line1_y, 38.0, p_col, FontStyle::Num, TextAlign::Left);
                cv.text_outlined(fonts, unit_str, tx + vw + 4.0, line1_y - 1.0, 16.0, u_col, FontStyle::Bold, TextAlign::Left);
            }
        } else {
            cv.text_outlined(fonts, "--", tx, line1_y - 2.0, 34.0, Rgba::rgb(110, 132, 156), FontStyle::Num, align);
        }

        if let Some(tc) = it.temp_c.filter(|v| v.is_finite() && *v >= -45.0 && *v <= 160.0) {
            let t_col = if tc >= 98.0 { col::RED } else if tc >= 85.0 { col::AMBER } else { Rgba::rgb(132, 169, 206) };
            cv.text_outlined(fonts, &format_temp(Some(tc), units).text, tx, line2_y, 20.0, t_col, FontStyle::Bold, align);
        }
    }
    any_live
}

pub fn paint_right_health(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    t: &TelemetrySnapshot,
    profile: &VehicleProfileSnapshot,
    units: &ResolvedUnits,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    let mid_x = 212;
    let is_bev = profile.vehicle_type == "bev";
    let is_phev = profile.vehicle_type != "ice";
    let any_crit = t.v12.is_some_and(|v| v < 11.7) || t.soc_12v.is_some_and(|s| s < 40.0);
    let any_warn = any_crit
        || t.v12.is_some_and(|v| v < 12.1)
        || t.soc_12v.is_some_and(|s| s < 55.0)
        || (!is_bev && t.gearbox_oil_c.is_some_and(|g| g >= 105.0));

    paint_wing_contrast_backdrop(
        cv,
        212.0,
        260.0,
        if any_crit { [239, 68, 68] } else if any_warn { [255, 179, 71] } else { [142, 150, 162] },
        if any_crit { 28 } else if any_warn { 24 } else { 16 },
        None,
    );

    if any_warn {
        let c = if any_crit { col::RED } else { col::AMBER };
        cv.circle(32.0, 86.0, 5.0, c);
        cv.text_outlined(fonts, tr(lang, "ov.hlth.check", "CHECK"), 44.0, 92.0, 17.0, c, FontStyle::Bold, TextAlign::Left);
    }

    let any_live = draw_top_down_car_tpms(cv, fonts, mid_x, 104, &t.tpms, units, None);
    if !any_live {
        cv.text_outlined(fonts, tr(lang, "ov.hlth.updatesDriving", "Updates when driving"), 212.0, 328.0, 14.0, col::TAG_GRAY, FontStyle::Label, TextAlign::Center);
    }

    cv.fill_rect(36.0, 338.0, 352.0, 1.0, col::DIVIDER);
    cv.fill_rect(152.0, 354.0, 1.0, 84.0, col::SUB_DIVIDER);
    cv.fill_rect(272.0, 354.0, 1.0, 84.0, col::SUB_DIVIDER);

    let v12_str = t.v12.map_or_else(
        || t.soc_12v.map_or_else(|| "--".to_string(), |s| format!("{}%", s.round() as i32)),
        |v| format!("{v:.1}V"),
    );
    let mid_lbl = if is_phev { tr(lang, "ov.tag.hv", "HV") } else { tr(lang, "ov.tag.oil", "OIL") };
    let mid_val = if is_phev {
        t.hv_volts.map_or_else(|| "--".to_string(), |v| format!("{}V", v.round() as i32))
    } else {
        format_temp(t.oil_temp_c, units).text
    };
    let right_lbl = if is_bev { tr(lang, "ov.tag.brk", "BRK") } else { tr(lang, "ov.tag.gbx", "GBX") };
    let right_val = if is_bev {
        let bh = profile.brake_heat_pct.round() as i32;
        if bh < 10 { tr(lang, "ov.brk.cool", "COOL").to_string() } else { format!("{bh}%") }
    } else {
        format_temp(t.gearbox_oil_c, units).text
    };

    let items: [(&str, String, Rgba, f32); 3] = [
        ("12V", v12_str, if any_crit { col::RED } else if any_warn { col::AMBER } else { col::WHITE }, 90.0),
        (mid_lbl, mid_val, if is_phev { col::CYAN } else { col::WHITE }, 212.0),
        (right_lbl, right_val, col::WHITE, 334.0),
    ];
    for (lbl, val, vc, cx) in items {
        cv.text_outlined(fonts, lbl, cx, 362.0, 15.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
        let (vf, vsz) = Canvas::fit_text_line(fonts, &val, 110.0, &[34.0, 30.0, 26.0], FontStyle::Num);
        cv.text_outlined(fonts, &vf, cx, 406.0, vsz, vc, FontStyle::Num, TextAlign::Center);
    }
}

// ---------------------------------------------------------------------------
// 5. Right-Wing Auto-Charging ETA Widget
// ---------------------------------------------------------------------------

pub fn paint_right_charging(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    chg: &ChargingSnapshot,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    let mid_x = 212.0f32;
    paint_wing_contrast_backdrop(cv, mid_x, 232.0, [56, 178, 246], 38, Some(424));

    let hdr = if chg.precon_active {
        tr(lang, "ov.chg.precon", "PRECOND")
    } else if chg.plug_locked {
        tr(lang, "ov.chg.locked", "CHARGING  -  LOCKED")
    } else {
        tr(lang, "ov.chg.active", "CHARGING")
    };
    cv.text_outlined(fonts, hdr, 26.0, 94.0, 18.0, col::CYAN, FontStyle::Bold, TextAlign::Left);

    let mut cards: Vec<(&str, String, Rgba)> = Vec::new();
    if let Some(v) = t.hv_volts.filter(|x| x.is_finite()) {
        cards.push((tr(lang, "ov.chg.hvPack", "HV PACK"), format!("{} V", v.round() as i32), col::WHITE));
    }
    if let Some(bt) = t.batt_temp_c.filter(|x| x.is_finite()) {
        let c = if bt < 10.0 { col::ICY_BLUE } else if bt >= 42.0 { col::AMBER } else { col::WHITE };
        cards.push((tr(lang, "ov.chg.battTemp", "BATT TEMP"), format_temp(Some(bt), units).text, c));
    }

    let fin_raw = chg.finish_time_text.as_deref().unwrap_or("--:--");
    let fin_str = if fin_raw == "FULL" {
        tr(lang, "ov.chg.full", "FULL").to_string()
    } else {
        fin_raw.to_string()
    };
    let rem_label = match chg.remain_text.as_deref().filter(|s| !s.is_empty()) {
        Some(r) => tr1(lang, "ov.chg.remaining", "{0} remaining", r),
        None => tr(lang, "ov.chg.pluggedIn", "Plugged in").to_string(),
    };
    let est_lbl = tr(lang, "ov.chg.estFinish", "EST. FINISH");

    if cards.is_empty() {
        cv.text_outlined(fonts, est_lbl, mid_x, 168.0, 20.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
        let (ff, fsz) = Canvas::fit_text_line(fonts, &fin_str, 360.0, &[112.0, 92.0, 74.0, 58.0], FontStyle::Num);
        cv.text_outlined(fonts, &ff, mid_x, 276.0, fsz, col::WHITE, FontStyle::Num, TextAlign::Center);
        let (rf, rsz) = Canvas::fit_text_line(fonts, &rem_label, 360.0, &[38.0, 32.0, 26.0], FontStyle::Bold);
        cv.text_outlined(fonts, &rf, mid_x, 332.0, rsz, col::ICY_BLUE, FontStyle::Bold, TextAlign::Center);
        return;
    }

    cv.text_outlined(fonts, est_lbl, mid_x, 146.0, 20.0, col::TAG_GRAY, FontStyle::Bold, TextAlign::Center);
    let (ff, fsz) = Canvas::fit_text_line(fonts, &fin_str, 360.0, &[102.0, 86.0, 70.0, 56.0], FontStyle::Num);
    cv.text_outlined(fonts, &ff, mid_x, 244.0, fsz, col::WHITE, FontStyle::Num, TextAlign::Center);
    let (rf, rsz) = Canvas::fit_text_line(fonts, &rem_label, 360.0, &[36.0, 30.0, 24.0], FontStyle::Bold);
    cv.text_outlined(fonts, &rf, mid_x, 294.0, rsz, col::ICY_BLUE, FontStyle::Bold, TextAlign::Center);

    cv.fill_rect(34.0, 322.0, 360.0, 1.0, col::DIVIDER);
    if cards.len() == 1 {
        cv.text_outlined(fonts, cards[0].0, mid_x, 362.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Center);
        cv.text_outlined(fonts, &cards[0].1, mid_x, 410.0, 38.0, cards[0].2, FontStyle::Num, TextAlign::Center);
    } else {
        cv.text_outlined(fonts, cards[0].0, 34.0, 362.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Left);
        cv.text_outlined(fonts, &cards[0].1, 34.0, 410.0, 38.0, cards[0].2, FontStyle::Num, TextAlign::Left);
        cv.text_outlined(fonts, cards[1].0, 394.0, 362.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Right);
        cv.text_outlined(fonts, &cards[1].1, 394.0, 410.0, 38.0, cards[1].2, FontStyle::Num, TextAlign::Right);
    }
}

// ---------------------------------------------------------------------------
// 6. Per-Domain Alert Pin Pages (`alert:tpms|thermals|electrical|brakes`)
// ---------------------------------------------------------------------------

fn paint_alert_banner(cv: &mut Canvas, fonts: &mut FontEngine, alert: &DomainAlert, baseline_y: f32, badge: &str, lang: &str) {
    let mid_x = 212.0f32;
    let bx0 = 26.0f32;
    let bw = 372.0f32;
    let is_red = alert.severity == "red";
    let fill = if is_red { Rgba::new(92, 16, 22, 232) } else { Rgba::new(80, 48, 10, 232) };
    let rim = if is_red { Rgba::new(239, 68, 68, 245) } else { Rgba::new(255, 179, 71, 245) };
    let tri_stroke = if is_red { Rgba::rgb(255, 118, 118) } else { Rgba::rgb(255, 206, 98) };
    let tri_fill = if is_red { Rgba::new(168, 24, 34, 250) } else { Rgba::new(148, 88, 12, 250) };
    let text_col = if is_red { Rgba::rgb(255, 214, 214) } else { Rgba::rgb(255, 239, 191) };

    cv.round_rect(bx0, baseline_y - 31.0, bw, 42.0, 9.0, fill);
    cv.stroke_round_rect(bx0, baseline_y - 31.0, bw, 42.0, 9.0, 1.8, rim);

    let raw_title = if !alert.title.is_empty() {
        alert.title.as_str()
    } else if !alert.hud_text.is_empty() {
        alert.hud_text.as_str()
    } else if !alert.label.is_empty() {
        alert.label.as_str()
    } else {
        tr(lang, "ov.alert.fallback", "VEHICLE ALERT")
    };
    let clean = raw_title.trim_start_matches('!').trim().to_ascii_uppercase();
    let title = if badge.is_empty() { clean } else { format!("{clean}  [{badge}]") };
    let icon_w = 26.0f32;
    let icon_gap = 10.0f32;
    let (fit, sz) = Canvas::fit_text_line(fonts, &title, bw - 24.0 - icon_w - icon_gap, &[25.0, 23.0, 21.0, 19.0], FontStyle::Bold);
    let tw = fonts.measure_text(&fit, FontStyle::Bold, sz, 0.0);
    let start_x = (mid_x - (icon_w + icon_gap + tw) * 0.5).max(bx0 + 12.0).round();

    let tri_cx = start_x + icon_w * 0.5;
    let tri_top = baseline_y - 22.0;
    let tri_bot = baseline_y + 2.0;
    let pts = [[tri_cx, tri_top], [tri_cx + 12.0, tri_bot], [tri_cx - 12.0, tri_bot]];
    cv.convex(&pts, tri_fill);
    cv.polyline(&[pts[0], pts[1], pts[2], pts[0]], 2.1, tri_stroke);
    cv.fill_rect(tri_cx - 1.0, tri_top + 7.0, 2.0, 9.0, Rgba::rgb(255, 245, 230));
    cv.fill_rect(tri_cx - 1.0, tri_bot - 5.0, 2.0, 2.0, Rgba::rgb(255, 245, 230));
    cv.text_outlined(fonts, &fit, start_x + icon_w + icon_gap, baseline_y - 2.0, sz, text_col, FontStyle::Bold, TextAlign::Left);
}

#[allow(clippy::too_many_arguments)]
pub fn paint_right_alert_page(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    domain: &str,
    alert: &DomainAlert,
    t: &TelemetrySnapshot,
    units: &ResolvedUnits,
    badge: &str,
    dismissed: bool,
    lang: &str,
) {
    cv.clear(col::CLEAR);
    let mid_x = 212.0f32;
    let is_red = alert.severity == "red";
    let a_col = if is_red { col::RED } else { col::AMBER };
    let glow_rgb = if is_red { [239, 68, 68] } else { [255, 179, 71] };

    if domain == "tpms" {
        paint_wing_contrast_backdrop(cv, mid_x, 250.0, glow_rgb, 38, None);
        let tpms = alert.preview_tpms.as_ref().unwrap_or(&t.tpms);
        draw_top_down_car_tpms(cv, fonts, 212, 104, tpms, units, Some(alert));
        paint_alert_banner(cv, fonts, alert, 366.0, badge, lang);
        if !alert.detail.is_empty() {
            let (df, dsz) = Canvas::fit_text_line(fonts, &alert.detail, 372.0, &[22.0, 20.0, 18.0], FontStyle::Bold);
            cv.text_outlined(fonts, &df, mid_x, 412.0, dsz, col::WHITE, FontStyle::Bold, TextAlign::Center);
        }
    } else {
        paint_wing_contrast_backdrop(cv, mid_x, 240.0, glow_rgb, 46, None);
        let hero_txt = if !alert.hero_val.is_empty() {
            alert.hero_val.as_str()
        } else if !alert.label.is_empty() {
            alert.label.as_str()
        } else {
            "--"
        };
        let (hf, hsz) = Canvas::fit_text_line(fonts, hero_txt, 308.0, &[94.0, 82.0, 70.0, 58.0], FontStyle::Num);
        let hw = fonts.measure_text(&hf, FontStyle::Num, hsz, 0.0);
        let hero_cx = mid_x.min((338.0 - hw * 0.5).max(182.0));
        cv.text_outlined(fonts, &hf, hero_cx, 182.0, hsz, a_col, FontStyle::Num, TextAlign::Center);

        paint_alert_banner(cv, fonts, alert, 242.0, badge, lang);
        if !alert.detail.is_empty() {
            let (df, dsz) = Canvas::fit_text_line(fonts, &alert.detail, 372.0, &[23.0, 21.0, 19.0], FontStyle::Bold);
            cv.text_outlined(fonts, &df, mid_x, 286.0, dsz, col::WHITE, FontStyle::Bold, TextAlign::Center);
        }
        if !alert.advice.is_empty() {
            let (af, asz) = Canvas::fit_text_line(fonts, &alert.advice, 372.0, &[20.0, 18.0, 17.0], FontStyle::Label);
            cv.text_outlined(fonts, &af, mid_x, 318.0, asz, col::SOFT_BLUE, FontStyle::Label, TextAlign::Center);
        }
        cv.fill_rect(30.0, 336.0, 366.0, 1.0, col::DIVIDER);
        if domain == "electrical" {
            let v_txt = t.v12.map_or_else(|| "-- V".to_string(), |v| format!("{v:.1} V"));
            let s_txt = t.soc_12v.map_or_else(|| "--%".to_string(), |s| format!("{}%", s.round() as i32));
            cv.text_outlined(fonts, tr(lang, "ov.elec.v12", "12V VOLTS"), 30.0, 366.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Left);
            cv.text_outlined(fonts, &v_txt, 30.0, 412.0, 36.0, col::WHITE, FontStyle::Num, TextAlign::Left);
            cv.text_outlined(fonts, tr(lang, "ov.elec.chg12", "12V CHARGE"), 396.0, 366.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Right);
            cv.text_outlined(fonts, &s_txt, 396.0, 412.0, 36.0, col::WHITE, FontStyle::Num, TextAlign::Right);
        } else if domain == "brakes" {
            let (sv, su) = format_speed(t.speed_kmh, units);
            let brk = t.brake_bar.map_or_else(|| format!("{:.2} g", t.friction_g), |b| format!("{} bar", b.round() as i32));
            cv.text_outlined(fonts, tr(lang, "ov.brk.speed", "SPEED"), 30.0, 366.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Left);
            cv.text_outlined(fonts, &format!("{sv} {su}"), 30.0, 412.0, 36.0, col::WHITE, FontStyle::Num, TextAlign::Left);
            cv.text_outlined(fonts, tr(lang, "ov.brk.force", "BRAKE FORCE"), 396.0, 366.0, 18.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Right);
            cv.text_outlined(fonts, &brk, 396.0, 412.0, 36.0, a_col, FontStyle::Num, TextAlign::Right);
        } else {
            cv.text_outlined(fonts, tr(lang, "ov.therm.engOil", "ENG OIL"), 30.0, 366.0, 17.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Left);
            cv.text_outlined(fonts, &format_temp(t.oil_temp_c, units).text, 30.0, 412.0, 32.0, col::WHITE, FontStyle::Num, TextAlign::Left);
            cv.text_outlined(fonts, tr(lang, "ov.therm.coolantShort", "COOLANT"), mid_x, 366.0, 17.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Center);
            cv.text_outlined(fonts, &format_temp(t.coolant_temp_c, units).text, mid_x, 412.0, 32.0, col::WHITE, FontStyle::Num, TextAlign::Center);
            cv.text_outlined(fonts, tr(lang, "ov.therm.gearbox", "GEARBOX"), 396.0, 366.0, 17.0, col::TAG_BLUE, FontStyle::Bold, TextAlign::Right);
            cv.text_outlined(fonts, &format_temp(t.gearbox_oil_c, units).text, 396.0, 412.0, 32.0, col::WHITE, FontStyle::Num, TextAlign::Right);
        }
    }

    let footer = if dismissed {
        tr(lang, "ov.alert.dismissed", "Monitoring - HUD dismissed")
    } else {
        tr(lang, "ov.alert.pressBc", "Press BC to dismiss")
    };
    cv.text_outlined(fonts, footer, mid_x, 447.0, 17.0, col::TAG_GRAY, FontStyle::Label, TextAlign::Center);
}

// ---------------------------------------------------------------------------
// 7. Live Backdrop Curve Calibration Overlay & Page Indicator Dots
// ---------------------------------------------------------------------------

pub fn paint_right_backdrop_cal(
    cv: &mut Canvas,
    fonts: &mut FontEngine,
    cal: &BackdropCalState,
    ox: i32,
    oy: i32,
) {
    cv.clear(col::CLEAR);
    let wg = &cal.geometry;
    paint_wing_mask_preview(cv, wg, ox, oy, Rgba::new(56, 189, 248, 44));

    let draw_curve = |cv: &mut Canvas, pts: &[[i32; 2]], swap_yx: bool, c: Rgba| {
        if pts.len() < 2 {
            return;
        }
        let local: Vec<[f32; 2]> = pts
            .iter()
            .map(|p| {
                if swap_yx {
                    [(p[1] - ox) as f32, (p[0] - oy) as f32]
                } else {
                    [(p[0] - ox) as f32, (p[1] - oy) as f32]
                }
            })
            .collect();
        cv.polyline(&local, 1.25, c);
    };
    draw_curve(cv, &wg.top, false, Rgba::new(56, 214, 255, 215));
    draw_curve(cv, &wg.handle_bottom, false, Rgba::new(251, 146, 60, 215));
    draw_curve(cv, &wg.outer, true, Rgba::new(255, 82, 218, 215));
    draw_curve(cv, &wg.inner, true, Rgba::new(255, 214, 68, 215));

    // Open-center hairline reticle at active control point
    let sx = (cal.x - ox) as f32;
    let sy = (cal.y - oy) as f32;
    cv.fill_rect(sx - 12.0, sy, 6.0, 1.0, col::WHITE);
    cv.fill_rect(sx + 7.0, sy, 6.0, 1.0, col::WHITE);
    cv.fill_rect(sx, sy - 12.0, 1.0, 6.0, col::WHITE);
    cv.fill_rect(sx, sy + 7.0, 1.0, 6.0, col::WHITE);
    cv.arc(sx + 0.5, sy + 0.5, 4.3, 5.5, 0.0, 360.0, Rgba::new(255, 232, 64, 245));

    // Coordinate badge in open left pocket
    let bx = (1254 - ox) as f32;
    let by = (300 - oy) as f32;
    cv.round_rect(bx, by, 176.0, 96.0, 10.0, Rgba::new(8, 14, 24, 180));
    cv.stroke_round_rect(bx, by, 176.0, 96.0, 10.0, 1.2, Rgba::new(120, 185, 235, 155));
    let bcx = bx + 88.0;
    cv.text_outlined(fonts, &cal.curve.to_ascii_uppercase(), bcx, by + 23.0, 15.0, col::CYAN, FontStyle::Bold, TextAlign::Center);
    cv.text_outlined(fonts, &format!("X {}  Y {}", cal.x, cal.y), bcx, by + 56.0, 22.0, col::WHITE, FontStyle::Num, TextAlign::Center);
    let st = if cal.saved { format!("STEP {}px  SAVED", cal.step) } else { format!("STEP {}px", cal.step) };
    cv.text_outlined(fonts, &st, bcx, by + 82.0, 14.0, if cal.saved { col::GREEN } else { col::TAG_GRAY }, FontStyle::Bold, TextAlign::Center);
}

pub fn paint_right_page_dots(
    cv: &mut Canvas,
    cycle: &[String],
    active_idx: usize,
    alpha: f32,
    alerts_by_page: &BTreeMap<String, DomainAlert>,
) {
    cv.clear(col::CLEAR);
    let n = cycle.len();
    let a = alpha.clamp(0.0, 1.0);
    if n <= 1 || a <= 0.02 {
        return;
    }
    let step = if n > 8 { 12.0f32 } else { 14.0f32 };
    let dots_span = (n - 1) as f32 * step;
    let pill_w = (dots_span + 24.0).min(cv.w as f32 - 4.0);
    let pill_h = 16.0f32;
    let pill_x = ((cv.w as f32 - pill_w) * 0.5).round();
    let pill_y = ((cv.h as f32 - pill_h) * 0.5).round();
    let cy = (cv.h as f32) * 0.5;
    let start_x = ((cv.w as f32) * 0.5 - dots_span * 0.5).round();

    cv.round_rect(pill_x, pill_y, pill_w, pill_h, 8.0, Rgba::new(18, 20, 24, (160.0 * a) as u8));
    cv.stroke_round_rect(pill_x, pill_y, pill_w, pill_h, 8.0, 1.0, Rgba::new(155, 162, 172, (75.0 * a) as u8));

    for (i, slot) in cycle.iter().enumerate() {
        let dx = start_x + i as f32 * step;
        let is_act = i == active_idx;
        if slot == "off" {
            let c = if is_act {
                Rgba::new(248, 250, 252, (250.0 * a) as u8)
            } else {
                Rgba::new(168, 174, 184, (125.0 * a) as u8)
            };
            cv.arc(dx, cy, if is_act { 2.1 } else { 1.7 }, if is_act { 3.5 } else { 2.8 }, 0.0, 360.0, c);
        } else if let Some(dom) = slot.strip_prefix("alert:") {
            let is_red = alerts_by_page.get(dom).is_some_and(|al| al.severity == "red");
            let peak = if is_act { 255.0 } else { 210.0 };
            let c = if is_red {
                Rgba::new(239, 68, 68, (peak * a) as u8)
            } else {
                Rgba::new(255, 179, 71, (peak * a) as u8)
            };
            cv.circle(dx, cy, if is_act { 3.8 } else { 2.8 }, c);
        } else if is_act {
            cv.circle(dx, cy, 3.6, Rgba::new(248, 250, 252, (255.0 * a) as u8));
        } else {
            cv.circle(dx, cy, 2.5, Rgba::new(168, 174, 184, (120.0 * a) as u8));
        }
    }
}
