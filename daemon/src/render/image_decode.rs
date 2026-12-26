//! Safe Rust JPEG (`zune-jpeg`) & PNG (`png`) cover-art decoder with strict dimension/byte caps,
//! aspect-preserving center-crop downscaling (no 4K RGBA spikes), calibrated right-wing artwork
//! backdrop generator, and stock BMW 6x6 equalizer default cover placeholder.

use std::io::Cursor;

use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;

use crate::render::canvas::{Canvas, Rgba};
use crate::types::WingGeometry;

/// Hard cap on raw compressed cover-art input size (2 MiB).
pub const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;
/// Hard cap on decoded source image edge (1600 px) — prevents 4K RGBA spikes before decoding.
pub const MAX_COVER_SIDE: u32 = 1600;
/// Default square thumbnail edge (124px target / up to 176px for Media widget).
pub const DEFAULT_THUMB_SIDE: u32 = 124;

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct CoverThumb {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
    pub bg_rgb: Option<Vec<u8>>,
    pub bg_w: u32,
    pub bg_h: u32,
    pub accent: [u8; 3],
    pub is_default: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Jpeg,
    Png,
}

/// Inspect JPEG SOF or PNG IHDR dimensions without allocating pixel buffers.
pub fn inspect_image_size(buf: &[u8]) -> Option<(u32, u32, ImageKind)> {
    if buf.len() < 16 {
        return None;
    }
    // PNG signature
    if buf.len() >= 24 && &buf[0..4] == b"\x89PNG" {
        let w = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let h = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
        if w > 0 && h > 0 {
            return Some((w, h, ImageKind::Png));
        }
        return None;
    }
    // JPEG SOI
    if buf[0] == 0xFF && buf[1] == 0xD8 {
        let mut i = 2usize;
        while i + 9 < buf.len() {
            if buf[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = buf[i + 1];
            if marker == 0xFF {
                i += 1;
                continue;
            }
            if marker == 0x00 || marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                i += 2;
                continue;
            }
            let len = u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize;
            if (0xC0..=0xCF).contains(&marker) && marker != 0xC4 && marker != 0xC8 && marker != 0xCC {
                let h = u32::from(u16::from_be_bytes([buf[i + 5], buf[i + 6]]));
                let w = u32::from(u16::from_be_bytes([buf[i + 7], buf[i + 8]]));
                if w > 0 && h > 0 {
                    return Some((w, h, ImageKind::Jpeg));
                }
                return None;
            }
            if marker == 0xDA || len < 2 {
                return None;
            }
            i = i.saturating_add(2 + len);
        }
    }
    None
}

pub fn decode_image_bounded(buf: &[u8]) -> Option<DecodedImage> {
    if buf.len() < 16 || buf.len() > MAX_COVER_BYTES {
        return None;
    }
    let (w, h, kind) = inspect_image_size(buf)?;
    if w == 0 || h == 0 || w > MAX_COVER_SIDE || h > MAX_COVER_SIDE {
        return None;
    }
    match kind {
        ImageKind::Jpeg => decode_jpeg(buf),
        ImageKind::Png => decode_png(buf),
    }
}

fn decode_jpeg(buf: &[u8]) -> Option<DecodedImage> {
    let opts = DecoderOptions::default()
        .jpeg_set_out_colorspace(ColorSpace::RGBA)
        .set_max_width(MAX_COVER_SIDE as usize)
        .set_max_height(MAX_COVER_SIDE as usize);
    let mut decoder = JpegDecoder::new_with_options(buf, opts);
    let pixels = decoder.decode().ok()?;
    let info = decoder.info()?;
    let w = u32::from(info.width);
    let h = u32::from(info.height);
    if w == 0 || h == 0 || w > MAX_COVER_SIDE || h > MAX_COVER_SIDE {
        return None;
    }
    let expected = (w as usize) * (h as usize) * 4;
    if pixels.len() < expected {
        return None;
    }
    Some(DecodedImage {
        w,
        h,
        rgba: pixels[..expected].to_vec(),
    })
}

fn decode_png(buf: &[u8]) -> Option<DecodedImage> {
    let mut decoder = png::Decoder::new(Cursor::new(buf));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let info = reader.info();
    if info.width == 0 || info.height == 0 || info.width > MAX_COVER_SIDE || info.height > MAX_COVER_SIDE {
        return None;
    }
    let mut raw = vec![0u8; reader.output_buffer_size()];
    let out_info = reader.next_frame(&mut raw).ok()?;
    let w = out_info.width;
    let h = out_info.height;
    let bytes = &raw[..out_info.buffer_size()];
    let npx = (w as usize) * (h as usize);
    let rgba = match out_info.color_type {
        png::ColorType::Rgba => bytes[..npx * 4].to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity(npx * 4);
            for px in bytes.as_chunks::<3>().0 {
                out.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity(npx * 4);
            for &g in bytes {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(npx * 4);
            for px in bytes.as_chunks::<2>().0 {
                out.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
            out
        }
        png::ColorType::Indexed => return None,
    };
    Some(DecodedImage { w, h, rgba })
}

/// Center-crop to square and box-average downsample to `side x side` RGBA8, extracting a
/// saturated accent RGB color for the right-wing ambient glow.
pub fn shrink_square(rgba: &[u8], sw: u32, sh: u32, side: u32) -> CoverThumb {
    let side = side.max(16);
    let s = sw.min(sh);
    let ox = (sw - s) / 2;
    let oy = (sh - s) / 2;
    let k = s as f32 / side as f32;
    let mut out = vec![0u8; (side as usize) * (side as usize) * 4];
    let mut sum_r = 0.0f64;
    let mut sum_g = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_w = 0.0f64;

    for y in 0..side {
        let y0 = (y as f32 * k).floor() as u32;
        let y1 = (((y + 1) as f32 * k).floor() as u32).min(s).max(y0 + 1);
        for x in 0..side {
            let x0 = (x as f32 * k).floor() as u32;
            let x1 = (((x + 1) as f32 * k).floor() as u32).min(s).max(x0 + 1);
            let mut r = 0u32;
            let mut g = 0u32;
            let mut b = 0u32;
            let mut c = 0u32;
            for yy in y0..y1 {
                let row = ((oy + yy) * sw + ox + x0) as usize * 4;
                for xx in 0..(x1 - x0) as usize {
                    let off = row + xx * 4;
                    r += u32::from(rgba[off]);
                    g += u32::from(rgba[off + 1]);
                    b += u32::from(rgba[off + 2]);
                    c += 1;
                }
            }
            let pr = r.checked_div(c).unwrap_or(0) as u8;
            let pg = g.checked_div(c).unwrap_or(0) as u8;
            let pb = b.checked_div(c).unwrap_or(0) as u8;
            let o = ((y * side + x) * 4) as usize;
            out[o] = pr;
            out[o + 1] = pg;
            out[o + 2] = pb;
            out[o + 3] = 255;

            let mx = pr.max(pg).max(pb);
            let mn = pr.min(pg).min(pb);
            let wt = 0.25 + f64::from(mx - mn) / 255.0;
            sum_r += f64::from(pr) * wt;
            sum_g += f64::from(pg) * wt;
            sum_b += f64::from(pb) * wt;
            sum_w += wt;
        }
    }

    let mut ar = if sum_w > 0.0 { (sum_r / sum_w).round() as f32 } else { 56.0 };
    let mut ag = if sum_w > 0.0 { (sum_g / sum_w).round() as f32 } else { 165.0 };
    let mut ab = if sum_w > 0.0 { (sum_b / sum_w).round() as f32 } else { 245.0 };
    let lum = ar.max(ag).max(ab);
    if lum < 75.0 {
        let boost = 75.0 / lum.max(12.0);
        ar = (ar * boost + 18.0).min(255.0);
        ag = (ag * boost + 28.0).min(255.0);
        ab = (ab * boost + 42.0).min(255.0);
    }

    CoverThumb {
        w: side,
        h: side,
        rgba: out,
        bg_rgb: None,
        bg_w: 0,
        bg_h: 0,
        accent: [ar as u8, ag as u8, ab as u8],
        is_default: false,
    }
}

fn shrink_square_rgb(rgba: &[u8], sw: u32, sh: u32, side: u32) -> Vec<u8> {
    let s = sw.min(sh);
    let ox = (sw - s) / 2;
    let oy = (sh - s) / 2;
    let k = s as f32 / side as f32;
    let mut rgb = vec![0u8; (side as usize) * (side as usize) * 3];
    for y in 0..side {
        let y0 = (y as f32 * k).floor() as u32;
        let y1 = (((y + 1) as f32 * k).floor() as u32).min(s).max(y0 + 1);
        for x in 0..side {
            let x0 = (x as f32 * k).floor() as u32;
            let x1 = (((x + 1) as f32 * k).floor() as u32).min(s).max(x0 + 1);
            let mut r = 0u32;
            let mut g = 0u32;
            let mut b = 0u32;
            let mut c = 0u32;
            for yy in y0..y1 {
                let row = ((oy + yy) * sw + ox + x0) as usize * 4;
                for xx in 0..(x1 - x0) as usize {
                    let off = row + xx * 4;
                    r += u32::from(rgba[off]);
                    g += u32::from(rgba[off + 1]);
                    b += u32::from(rgba[off + 2]);
                    c += 1;
                }
            }
            let o = ((y * side + x) * 3) as usize;
            if let (Some(pr), Some(pg), Some(pb)) =
                (r.checked_div(c), g.checked_div(c), b.checked_div(c))
            {
                rgb[o] = pr as u8;
                rgb[o + 1] = pg as u8;
                rgb[o + 2] = pb as u8;
            }
        }
    }
    rgb
}

/// Decode cover art bytes into a compact square thumbnail (default 124px, bounded RAM) plus an
/// optional 256px RGB backdrop buffer for the right-wing gauge face.
pub fn decode_cover_thumb(buf: &[u8], side: u32) -> Option<CoverThumb> {
    let fg_side = if side >= 32 { side.min(256) } else { DEFAULT_THUMB_SIDE };
    let img = decode_image_bounded(buf)?;
    let mut thumb = shrink_square(&img.rgba, img.w, img.h, fg_side);
    let min_src = img.w.min(img.h);
    if min_src > fg_side + 16 {
        let bg_side = min_src.min(256);
        thumb.bg_rgb = Some(shrink_square_rgb(&img.rgba, img.w, img.h, bg_side));
        thumb.bg_w = bg_side;
        thumb.bg_h = bg_side;
    }
    Some(thumb)
}

#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn pwl(pts: &[[i32; 2]], x: f32) -> f32 {
    if pts.is_empty() {
        return 0.0;
    }
    if x <= pts[0][0] as f32 {
        return pts[0][1] as f32;
    }
    let last = pts[pts.len() - 1];
    if x >= last[0] as f32 {
        return last[1] as f32;
    }
    for win in pts.windows(2) {
        let a = win[0];
        let b = win[1];
        if x <= b[0] as f32 {
            let denom = (b[0] - a[0]).max(1) as f32;
            return a[1] as f32 + (b[1] - a[1]) as f32 * ((x - a[0] as f32) / denom);
        }
    }
    last[1] as f32
}

struct WingMaskMeta {
    min_y: f32,
    bot_y: f32,
    top_end_x: f32,
    top_end_y: f32,
    outer_top_y: f32,
    outer_top_x: f32,
    hx0: f32,
    hx_e: f32,
    hy_e: f32,
    hy_max: f32,
    iy0: f32,
    ix0: f32,
    seam_x: f32,
}

fn build_wing_mask_meta(g: &WingGeometry) -> WingMaskMeta {
    let mut min_top_y = g.outer.first().map_or(90, |p| p[0]);
    for p in &g.top {
        min_top_y = min_top_y.min(p[1]);
    }
    let hx0 = g.handle_bottom.first().map_or(1246, |p| p[0]) as f32;
    let hx_e = g.handle_bottom.last().map_or(1364, |p| p[0]) as f32;
    let hy_e = g.handle_bottom.last().map_or(122, |p| p[1]) as f32;
    let mut hy_max = hy_e;
    for p in &g.handle_bottom {
        hy_max = hy_max.max(p[1] as f32);
    }
    let iy0 = g.inner.first().map_or(122, |p| p[0]) as f32;
    let ix0 = g.inner.first().map_or(1364, |p| p[1]) as f32;
    let top_last = g.top.last().copied().unwrap_or([1445, 110]);
    let outer_first = g.outer.first().copied().unwrap_or([110, 1445]);
    WingMaskMeta {
        min_y: min_top_y as f32,
        bot_y: g.bottom_y as f32,
        top_end_x: top_last[0] as f32,
        top_end_y: top_last[1] as f32,
        outer_top_y: outer_first[0] as f32,
        outer_top_x: outer_first[1] as f32,
        hx0,
        hx_e,
        hy_e,
        hy_max,
        iy0,
        ix0,
        seam_x: hx_e.max(ix0),
    }
}

fn eval_wing_top_y(g: &WingGeometry, m: &WingMaskMeta, wx: f32) -> f32 {
    if wx <= m.top_end_x {
        return pwl(&g.top, wx);
    }
    if m.outer_top_x > m.top_end_x && wx < m.outer_top_x {
        return m.top_end_y
            + (m.outer_top_y - m.top_end_y) * ((wx - m.top_end_x) / (m.outer_top_x - m.top_end_x));
    }
    m.outer_top_y
}

fn eval_wing_left_mask(g: &WingGeometry, m: &WingMaskMeta, wx: f32, wy: f32, inner_x: f32) -> f32 {
    if wx > m.seam_x + 2.0 {
        if wy < m.iy0 {
            return 1.0;
        }
        return smoothstep(inner_x - 1.5, inner_x + 2.0, wx);
    }
    let mut handle_val = 0.0f32;
    if wx >= m.hx0 - 1.5 && wy <= m.hy_max.max(m.iy0) + 2.5 {
        let tip_aa = smoothstep(m.hx0 - 1.5, m.hx0 + 2.0, wx);
        let h_bot_y = if wx <= m.hx_e {
            pwl(&g.handle_bottom, wx)
        } else if m.ix0 > m.hx_e {
            m.hy_e + (m.iy0 - m.hy_e) * ((wx - m.hx_e) / (m.ix0 - m.hx_e))
        } else {
            m.hy_e
        };
        handle_val = tip_aa * smoothstep(h_bot_y + 1.5, h_bot_y - 2.0, wy);
    }
    let t = smoothstep(m.seam_x - 1.5, m.seam_x + 2.0, wx);
    if wy < m.iy0 {
        (1.0 - t) * handle_val + t
    } else {
        let wing_left_val = smoothstep(inner_x - 1.5, inner_x + 2.0, wx);
        ((1.0 - t) * handle_val).max(wing_left_val)
    }
}

pub fn paint_wing_mask_preview(
    cv: &mut Canvas,
    geom: &WingGeometry,
    ox: i32,
    oy: i32,
    fill: Rgba,
) {
    let m = build_wing_mask_meta(geom);
    let peak_a = f32::from(fill.0[3]);
    for y in 0..cv.h {
        let wy = (oy + y as i32) as f32;
        if wy < m.min_y || wy > m.bot_y {
            continue;
        }
        let bot_aa = smoothstep(m.bot_y, m.bot_y - 3.0, wy);
        let inner_x = pwl(&geom.inner, wy);
        let outer_x = pwl(&geom.outer, wy);
        for x in 0..cv.w {
            let wx = (ox + x as i32) as f32;
            if wx > outer_x {
                continue;
            }
            let top_y = eval_wing_top_y(geom, &m, wx);
            if wy < top_y {
                continue;
            }
            let left_mask = eval_wing_left_mask(geom, &m, wx, wy, inner_x);
            if left_mask <= 0.005 {
                continue;
            }
            let top_aa = smoothstep(top_y, top_y + 3.0, wy);
            let right_aa = smoothstep(outer_x, outer_x - 3.0, wx);
            let mask = top_aa * bot_aa * right_aa * left_mask;
            if mask <= 0.005 {
                continue;
            }
            let a = (peak_a * mask).round().min(255.0) as u8;
            cv.set_pixel_raw(x as i32, y as i32, Rgba::new(fill.0[0], fill.0[1], fill.0[2], a));
        }
    }
}

const STOCK_EQ_CELLS: &[(i32, i32, f32, bool)] = &[
    (0, 1, 0.20, false),
    (0, 2, 0.28, false),
    (0, 3, 0.26, false),
    (0, 4, 0.16, false),
    (1, 0, 0.80, true),
    (1, 1, 1.00, true),
    (1, 2, 0.96, true),
    (1, 3, 0.88, true),
    (1, 4, 0.72, true),
    (1, 5, 0.42, true),
    (2, 2, 0.46, false),
    (2, 3, 0.42, false),
    (3, 1, 0.68, false),
    (3, 2, 0.56, false),
    (3, 3, 0.46, false),
    (3, 4, 0.30, false),
    (4, 1, 0.68, false),
    (4, 2, 0.56, false),
    (4, 3, 0.46, false),
    (4, 4, 0.30, false),
    (5, 2, 0.28, false),
    (5, 3, 0.22, false),
];

/// Generate stock BMW iDrive 7 default 6x6 equalizer album cover + zoomed neutral backdrop.
pub fn build_stock_default_cover(drive_mode: &str, active: bool, crimson_accent: bool) -> CoverThumb {
    let side = 176u32;
    let mut d = vec![0u8; (side * side * 4) as usize];
    for y in 0..side {
        let vf = y as f32 / (side - 1) as f32;
        let br = (26.0 + (1.0 - vf) * 6.0).round() as u8;
        let bg = (29.0 + (1.0 - vf) * 7.0).round() as u8;
        let bb = (34.0 + (1.0 - vf) * 8.0).round() as u8;
        for x in 0..side {
            let o = ((y * side + x) * 4) as usize;
            d[o] = br;
            d[o + 1] = bg;
            d[o + 2] = bb;
            d[o + 3] = 228;
        }
    }

    let hero_rgb: [f32; 3] = if drive_mode.eq_ignore_ascii_case("eco") {
        [82.0, 210.0, 255.0]
    } else if drive_mode.eq_ignore_ascii_case("sport") || crimson_accent {
        [232.0, 76.0, 70.0]
    } else {
        [214.0, 222.0, 232.0]
    };
    let grey_rgb: [f32; 3] = [174.0, 182.0, 192.0];
    let act_mul = if active { 1.0 } else { 0.78 };

    let cell = 18i32;
    let gap = 4i32;
    let margin = (side as i32 - (6 * cell + 5 * gap)) / 2;

    for &(col, row, alpha, is_hero) in STOCK_EQ_CELLS {
        let cx = margin + col * (cell + gap);
        let cy = margin + row * (cell + gap);
        let rgb = if is_hero { hero_rgb } else { grey_rgb };
        let a = (alpha * act_mul).clamp(0.0, 1.0);
        for dy in 0..cell {
            let py = cy + dy;
            if py < 0 || py >= side as i32 {
                continue;
            }
            let shade: f32 = if dy == 0 {
                18.0
            } else if dy == 1 {
                8.0
            } else if dy >= cell - 2 {
                -12.0
            } else {
                (0.4 - dy as f32 / cell as f32) * 14.0
            };
            for dx in 0..cell {
                let px = cx + dx;
                if px < 0 || px >= side as i32 {
                    continue;
                }
                let edge_fade = if dx == 0 || dx == cell - 1 { 0.94 } else { 1.0 };
                let pa = a * edge_fade;
                let sr = (rgb[0] + shade).clamp(0.0, 255.0);
                let sg = (rgb[1] + shade).clamp(0.0, 255.0);
                let sb = (rgb[2] + shade).clamp(0.0, 255.0);
                let o = ((py as u32 * side + px as u32) * 4) as usize;
                d[o] = (f32::from(d[o]) * (1.0 - pa) + sr * pa).round() as u8;
                d[o + 1] = (f32::from(d[o + 1]) * (1.0 - pa) + sg * pa).round() as u8;
                d[o + 2] = (f32::from(d[o + 2]) * (1.0 - pa) + sb * pa).round() as u8;
                d[o + 3] = d[o + 3].max((228.0 + 27.0 * pa).round() as u8);
            }
        }
    }

    let bg_side = 256u32;
    let mut bg = vec![0u8; (bg_side * bg_side * 3) as usize];
    for px in bg.as_chunks_mut::<3>().0 {
        px.copy_from_slice(&[16, 18, 22]);
    }
    let b_cell = 30i32;
    let b_gap = 7i32;
    let b_total = 6 * b_cell + 5 * b_gap;
    let b_ox = (bg_side as i32 - b_total) / 2 + 8;
    let b_oy = (bg_side as i32 - b_total) / 2 - 4;
    for &(col, row, alpha, is_hero) in STOCK_EQ_CELLS {
        let x0 = b_ox + col * (b_cell + b_gap);
        let y0 = b_oy + row * (b_cell + b_gap);
        let base_rgb = if is_hero {
            [
                grey_rgb[0] * 0.72 + hero_rgb[0] * 0.28,
                grey_rgb[1] * 0.72 + hero_rgb[1] * 0.28,
                grey_rgb[2] * 0.72 + hero_rgb[2] * 0.28,
            ]
        } else {
            grey_rgb
        };
        let pa = (alpha * 0.56 * act_mul).min(0.62);
        for dy in 0..b_cell {
            let py = y0 + dy;
            if py < 0 || py >= bg_side as i32 {
                continue;
            }
            for dx in 0..b_cell {
                let px = x0 + dx;
                if px < 0 || px >= bg_side as i32 {
                    continue;
                }
                let o = ((py as u32 * bg_side + px as u32) * 3) as usize;
                bg[o] = (f32::from(bg[o]) * (1.0 - pa) + base_rgb[0] * pa).round() as u8;
                bg[o + 1] = (f32::from(bg[o + 1]) * (1.0 - pa) + base_rgb[1] * pa).round() as u8;
                bg[o + 2] = (f32::from(bg[o + 2]) * (1.0 - pa) + base_rgb[2] * pa).round() as u8;
            }
        }
    }

    CoverThumb {
        w: side,
        h: side,
        rgba: d,
        bg_rgb: Some(bg),
        bg_w: bg_side,
        bg_h: bg_side,
        accent: [hero_rgb[0] as u8, hero_rgb[1] as u8, hero_rgb[2] as u8],
        is_default: true,
    }
}

/// Full-wing calibrated translucent album-art backdrop matching BMW iDrive 7's stock Media widget.
#[allow(clippy::too_many_arguments)]
pub fn build_stock_backdrop(
    cover: &CoverThumb,
    geom: &WingGeometry,
    cw: u32,
    ch: u32,
    ox: i32,
    oy: i32,
    vx: f32,
    vy: f32,
    peak_alpha: u8,
    no_vignette: bool,
) -> Vec<u8> {
    let mut out = vec![0u8; (cw as usize) * (ch as usize) * 4];
    let (s, sh, src_buf, stride): (u32, u32, &[u8], usize) =
        if let Some(ref bg) = cover.bg_rgb {
            if cover.bg_w > 0 && cover.bg_h > 0 {
                (cover.bg_w, cover.bg_h, bg.as_slice(), 3)
            } else {
                (cover.w, cover.h, cover.rgba.as_slice(), 4)
            }
        } else {
            (cover.w, cover.h, cover.rgba.as_slice(), 4)
        };
    if s == 0 || sh == 0 {
        return out;
    }

    let art_w = 524.0f32;
    let art_h = 524.0f32;
    let art_x0_world = 1552.0 - art_w * 0.5;
    let art_y0_world = 344.0 - art_h * 0.5;
    let src_span_x = (s - 1) as f32 / art_w;
    let src_span_y = (sh - 1) as f32 / art_h;
    let rx_vig = 126.0f32;
    let ry_vig = 148.0f32;
    let m = build_wing_mask_meta(geom);
    let desat = if cover.is_default { 0.0f32 } else { 0.14f32 };
    let peak_a = f32::from(peak_alpha.clamp(10, 255));

    for y in 0..ch {
        let wy = (oy + y as i32) as f32;
        let row_out = (y as usize) * (cw as usize);
        let vdy = (y as f32 - vy) / ry_vig;

        let in_y_band = wy >= m.min_y && wy <= m.bot_y;
        let bot_aa = if in_y_band {
            smoothstep(m.bot_y, m.bot_y - 3.0, wy)
        } else {
            0.0
        };
        let inner_x = if in_y_band { pwl(&geom.inner, wy) } else { 9999.0 };
        let outer_x = if in_y_band { pwl(&geom.outer, wy) } else { -1.0 };

        for x in 0..cw {
            let wx = (ox + x as i32) as f32;
            let mut art_r = 0.0f32;
            let mut art_g = 0.0f32;
            let mut art_b = 0.0f32;
            let mut art_a = 0.0f32;

            if in_y_band && wx <= outer_x {
                let top_y = eval_wing_top_y(geom, &m, wx);
                if wy >= top_y {
                    let left_mask = eval_wing_left_mask(geom, &m, wx, wy, inner_x);
                    if left_mask > 0.005 {
                        let top_aa = smoothstep(top_y, top_y + 3.0, wy);
                        let right_aa = smoothstep(outer_x, outer_x - 3.0, wx);
                        let mask = top_aa * bot_aa * right_aa * left_mask;
                        if mask > 0.005 {
                            let sx = ((wx - art_x0_world) * src_span_x).clamp(0.0, (s - 1) as f32);
                            let sy = ((wy - art_y0_world) * src_span_y).clamp(0.0, (sh - 1) as f32);
                            let ix0 = sx.floor() as u32;
                            let iy0 = sy.floor() as u32;
                            let ix1 = (ix0 + 1).min(s - 1);
                            let iy1 = (iy0 + 1).min(sh - 1);
                            let fx = sx - ix0 as f32;
                            let fy = sy - iy0 as f32;

                            let o00 = (iy0 * s + ix0) as usize * stride;
                            let o10 = (iy0 * s + ix1) as usize * stride;
                            let o01 = (iy1 * s + ix0) as usize * stride;
                            let o11 = (iy1 * s + ix1) as usize * stride;

                            let w00 = (1.0 - fx) * (1.0 - fy);
                            let w10 = fx * (1.0 - fy);
                            let w01 = (1.0 - fx) * fy;
                            let w11 = fx * fy;

                            let mut r = f32::from(src_buf[o00]) * w00
                                + f32::from(src_buf[o10]) * w10
                                + f32::from(src_buf[o01]) * w01
                                + f32::from(src_buf[o11]) * w11;
                            let mut gr = f32::from(src_buf[o00 + 1]) * w00
                                + f32::from(src_buf[o10 + 1]) * w10
                                + f32::from(src_buf[o01 + 1]) * w01
                                + f32::from(src_buf[o11 + 1]) * w11;
                            let mut b = f32::from(src_buf[o00 + 2]) * w00
                                + f32::from(src_buf[o10 + 2]) * w10
                                + f32::from(src_buf[o01 + 2]) * w01
                                + f32::from(src_buf[o11 + 2]) * w11;
                            if desat > 0.0 {
                                let luma = 0.299 * r + 0.587 * gr + 0.114 * b;
                                r += (luma - r) * desat;
                                gr += (luma - gr) * desat;
                                b += (luma - b) * desat;
                            }
                            art_r = r;
                            art_g = gr;
                            art_b = b;
                            art_a = peak_a * mask;
                        }
                    }
                }
            }

            let mut vig_fade = 0.0f32;
            if !no_vignette && wx >= 1276.0 {
                let vdx = (x as f32 - vx) / rx_vig;
                let v_dist = (vdx * vdx + vdy * vdy).sqrt();
                if v_dist < 1.0 {
                    vig_fade = smoothstep(1.0, 0.22, v_dist);
                }
            }

            if art_a <= 0.5 && vig_fade <= 0.005 {
                continue;
            }
            let art_dim = 1.0 - 0.52 * vig_fade;
            let d_art_a = (art_a / 255.0) * art_dim;
            let dark_a = 0.36 * vig_fade;
            let out_a = dark_a + d_art_a * (1.0 - dark_a);
            if out_a <= 0.002 {
                continue;
            }
            let sr = ((4.0 * dark_a + art_r * d_art_a * (1.0 - dark_a)) / out_a).round() as u8;
            let sg = ((7.0 * dark_a + art_g * d_art_a * (1.0 - dark_a)) / out_a).round() as u8;
            let sb = ((12.0 * dark_a + art_b * d_art_a * (1.0 - dark_a)) / out_a).round() as u8;
            let oo = (row_out + x as usize) * 4;
            out[oo] = sr;
            out[oo + 1] = sg;
            out[oo + 2] = sb;
            out[oo + 3] = (out_a * 255.0).round().min(255.0) as u8;
        }
    }

    out
}

/// Bounded cover-art + backdrop cache (holds at most 1 decoded real cover + 1 backdrop buffer
/// so RAM stays strictly flat across track changes).
pub struct CoverBackdropCache {
    last_cover_rev: u64,
    decoded_cover: Option<CoverThumb>,
    backdrop_key: String,
    backdrop_buf: Vec<u8>,
}

impl Default for CoverBackdropCache {
    fn default() -> Self {
        Self::new()
    }
}

impl CoverBackdropCache {
    pub fn new() -> Self {
        Self {
            last_cover_rev: 0,
            decoded_cover: None,
            backdrop_key: String::new(),
            backdrop_buf: Vec::new(),
        }
    }

    pub fn get_or_decode(
        &mut self,
        cover_rev: u64,
        bytes: Option<&[u8]>,
        thumb_side: u32,
    ) -> Option<&CoverThumb> {
        if cover_rev == 0 {
            self.last_cover_rev = 0;
            self.decoded_cover = None;
            return None;
        }
        if self.last_cover_rev != cover_rev {
            self.last_cover_rev = cover_rev;
            self.decoded_cover = bytes.and_then(|b| decode_cover_thumb(b, thumb_side));
            self.backdrop_key.clear();
        }
        self.decoded_cover.as_ref()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_or_build_backdrop(
        &mut self,
        cache_tag: &str,
        cover: &CoverThumb,
        geom: &WingGeometry,
        cw: u32,
        ch: u32,
        ox: i32,
        oy: i32,
        vx: f32,
        vy: f32,
        peak_alpha: u8,
        no_vignette: bool,
    ) -> &[u8] {
        let key = format!(
            "{cache_tag}|{cw}x{ch}|{ox},{oy}|{},{}|{peak_alpha}|{}|rev{}",
            vx as i32,
            vy as i32,
            u8::from(no_vignette),
            geom.rev
        );
        if self.backdrop_key != key || self.backdrop_buf.len() != (cw as usize) * (ch as usize) * 4 {
            self.backdrop_buf = build_stock_backdrop(
                cover, geom, cw, ch, ox, oy, vx, vy, peak_alpha, no_vignette,
            );
            self.backdrop_key = key;
        }
        &self.backdrop_buf
    }

    pub fn cached_bytes(&self) -> usize {
        let cover_b = self.decoded_cover.as_ref().map_or(0, |c| {
            c.rgba.len() + c.bg_rgb.as_ref().map_or(0, Vec::len)
        });
        cover_b + self.backdrop_buf.len()
    }
}
