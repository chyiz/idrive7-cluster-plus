//! High-speed pure-Rust RGBA8 software framebuffer with anti-aliased vector primitives,
//! BMW chamfered horizon blades, slanted telemetry segments, 2D multi-rect dirty diffing,
//! and lossless PNG export for offline visual verification.

use std::fs::File;
use std::io::BufWriter;
use std::path::Path;

use crate::render::font::{FontEngine, FontStyle};

pub const RAD: f32 = std::f32::consts::PI / 180.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgba(pub [u8; 4]);

impl Rgba {
    pub const CLEAR: Self = Self([0, 0, 0, 0]);
    pub const WHITE: Self = Self([242, 245, 250, 255]);
    pub const OUTLINE: Self = Self([2, 6, 12, 242]);

    pub const fn new(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self([r, g, b, a])
    }

    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self([r, g, b, 255])
    }

    pub fn from_hex(hex: &str) -> Self {
        let s = hex.trim().trim_start_matches('#');
        let bytes = s.as_bytes();
        let hex_nibble = |b: u8| -> u8 {
            match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => 0,
            }
        };
        let byte = |hi: u8, lo: u8| (hex_nibble(hi) << 4) | hex_nibble(lo);
        match bytes.len() {
            3 => Self([
                byte(bytes[0], bytes[0]),
                byte(bytes[1], bytes[1]),
                byte(bytes[2], bytes[2]),
                255,
            ]),
            6 => Self([
                byte(bytes[0], bytes[1]),
                byte(bytes[2], bytes[3]),
                byte(bytes[4], bytes[5]),
                255,
            ]),
            8 => Self([
                byte(bytes[0], bytes[1]),
                byte(bytes[2], bytes[3]),
                byte(bytes[4], bytes[5]),
                byte(bytes[6], bytes[7]),
            ]),
            _ => Self::WHITE,
        }
    }

    pub fn with_alpha(self, alpha_01: f32) -> Self {
        let a = (alpha_01.clamp(0.0, 1.0) * 255.0).round() as u8;
        Self([self.0[0], self.0[1], self.0[2], a])
    }

    pub fn scale_alpha(self, factor: f32) -> Self {
        let a = (f32::from(self.0[3]) * factor.clamp(0.0, 1.0)).round() as u8;
        Self([self.0[0], self.0[1], self.0[2], a])
    }

    pub fn mix(a: Self, b: Self, t: f32) -> Self {
        let k = t.clamp(0.0, 1.0);
        let lerp = |u: u8, v: u8| (f32::from(u) + (f32::from(v) - f32::from(u)) * k).round() as u8;
        Self([
            lerp(a.0[0], b.0[0]),
            lerp(a.0[1], b.0[1]),
            lerp(a.0[2], b.0[2]),
            lerp(a.0[3], b.0[3]),
        ])
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextAlign {
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipRect {
    pub x0: i32,
    pub y0: i32,
    pub x1: i32,
    pub y1: i32,
}

#[inline]
pub fn clamp01(x: f32) -> f32 {
    x.clamp(0.0, 1.0)
}

#[inline]
fn rr_dist(dx: f32, dy: f32, hw: f32, hh: f32, r: f32) -> f32 {
    let qx = dx.abs() - (hw - r);
    let qy = dy.abs() - (hh - r);
    let ox = qx.max(0.0);
    let oy = qy.max(0.0);
    (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - r
}

#[derive(Debug, Clone)]
pub struct Canvas {
    pub w: u32,
    pub h: u32,
    pub data: Vec<u8>,
    clip: Option<ClipRect>,
}

impl Canvas {
    pub fn new(w: u32, h: u32) -> Self {
        Self {
            w,
            h,
            data: vec![0u8; (w as usize) * (h as usize) * 4],
            clip: None,
        }
    }

    pub fn set_clip(&mut self, x: i32, y: i32, w: i32, h: i32) {
        let x0 = x.clamp(0, self.w as i32);
        let y0 = y.clamp(0, self.h as i32);
        let x1 = (x + w).clamp(0, self.w as i32);
        let y1 = (y + h).clamp(0, self.h as i32);
        self.clip = Some(ClipRect { x0, y0, x1, y1 });
    }

    pub fn clear_clip(&mut self) {
        self.clip = None;
    }

    fn clip_bounds(&self, mut x0: i32, mut y0: i32, mut x1: i32, mut y1: i32) -> (i32, i32, i32, i32) {
        x0 = x0.max(0);
        y0 = y0.max(0);
        x1 = x1.min(self.w as i32);
        y1 = y1.min(self.h as i32);
        if let Some(c) = self.clip {
            x0 = x0.max(c.x0);
            y0 = y0.max(c.y0);
            x1 = x1.min(c.x1);
            y1 = y1.min(c.y1);
        }
        (x0, y0, x1, y1)
    }

    pub fn clear(&mut self, col: Rgba) {
        if col.0 == [0, 0, 0, 0] {
            self.data.fill(0);
            return;
        }
        for px in self.data.as_chunks_mut::<4>().0 {
            px.copy_from_slice(&col.0);
        }
    }

    #[inline]
    pub fn pixel(&self, x: u32, y: u32) -> [u8; 4] {
        if x >= self.w || y >= self.h {
            return [0, 0, 0, 0];
        }
        let i = ((y * self.w + x) * 4) as usize;
        [
            self.data[i],
            self.data[i + 1],
            self.data[i + 2],
            self.data[i + 3],
        ]
    }

    #[inline]
    pub fn set_pixel_raw(&mut self, x: i32, y: i32, col: Rgba) {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 {
            return;
        }
        if let Some(c) = self.clip {
            if x < c.x0 || y < c.y0 || x >= c.x1 || y >= c.y1 {
                return;
            }
        }
        let i = ((y as u32 * self.w + x as u32) * 4) as usize;
        self.data[i..i + 4].copy_from_slice(&col.0);
    }

    #[inline]
    pub fn blend_px(&mut self, x: i32, y: i32, c: Rgba, cov: f32) {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 {
            return;
        }
        if let Some(clip) = self.clip {
            if x < clip.x0 || y < clip.y0 || x >= clip.x1 || y >= clip.y1 {
                return;
            }
        }
        let sa = (f32::from(c.0[3]) / 255.0) * cov;
        if sa <= 0.0005 {
            return;
        }
        let i = ((y as u32 * self.w + x as u32) * 4) as usize;
        if sa >= 0.999 {
            self.data[i] = c.0[0];
            self.data[i + 1] = c.0[1];
            self.data[i + 2] = c.0[2];
            self.data[i + 3] = 255;
            return;
        }
        let da_byte = self.data[i + 3];
        if da_byte == 0 {
            self.data[i] = c.0[0];
            self.data[i + 1] = c.0[1];
            self.data[i + 2] = c.0[2];
            self.data[i + 3] = (sa * 255.0).round() as u8;
            return;
        }
        let da = f32::from(da_byte) / 255.0;
        let k = da * (1.0 - sa);
        let oa = sa + k;
        if oa <= 0.0005 {
            return;
        }
        let inv_oa = 1.0 / oa;
        self.data[i] = ((f32::from(c.0[0]) * sa + f32::from(self.data[i]) * k) * inv_oa).round() as u8;
        self.data[i + 1] =
            ((f32::from(c.0[1]) * sa + f32::from(self.data[i + 1]) * k) * inv_oa).round() as u8;
        self.data[i + 2] =
            ((f32::from(c.0[2]) * sa + f32::from(self.data[i + 2]) * k) * inv_oa).round() as u8;
        self.data[i + 3] = (oa * 255.0).round() as u8;
    }

    pub fn fill_rect(&mut self, x: f32, y: f32, w: f32, h: f32, c: Rgba) {
        if c.0[3] == 0 || w <= 0.0 || h <= 0.0 {
            return;
        }
        let (x0, y0, x1, y1) = self.clip_bounds(
            x.floor() as i32,
            y.floor() as i32,
            (x + w).ceil() as i32,
            (y + h).ceil() as i32,
        );
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let int_aligned =
            x == x.floor() && y == y.floor() && w == w.floor() && h == h.floor() && c.0[3] == 255;
        if int_aligned {
            for py in y0..y1 {
                let row = ((py as u32 * self.w + x0 as u32) * 4) as usize;
                let n = (x1 - x0) as usize;
                for px in self.data[row..row + n * 4].as_chunks_mut::<4>().0 {
                    px.copy_from_slice(&c.0);
                }
            }
            return;
        }
        for py in y0..y1 {
            let cy = clamp01((py as f32 + 1.0).min(y + h) - (py as f32).max(y));
            for px in x0..x1 {
                let cx = if px == x0 || px == x1 - 1 {
                    clamp01((px as f32 + 1.0).min(x + w) - (px as f32).max(x))
                } else {
                    1.0
                };
                self.blend_px(px, py, c, cy * cx);
            }
        }
    }

    pub fn fill_grad_v(&mut self, x: i32, y: i32, w: i32, h: i32, top: Rgba, bot: Rgba) {
        if w <= 0 || h <= 0 {
            return;
        }
        let (x0, y0, x1, y1) = self.clip_bounds(x, y, x + w, y + h);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let span = (h - 1).max(1) as f32;
        for py in y0..y1 {
            let t = clamp01((py - y) as f32 / span);
            let col = Rgba::mix(top, bot, t);
            if col.0[3] == 0 {
                continue;
            }
            for px in x0..x1 {
                self.blend_px(px, py, col, 1.0);
            }
        }
    }

    pub fn fill_grad_h(&mut self, x: i32, y: i32, w: i32, h: i32, left: Rgba, right: Rgba) {
        if w <= 0 || h <= 0 {
            return;
        }
        let (x0, y0, x1, y1) = self.clip_bounds(x, y, x + w, y + h);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let span = (w - 1).max(1) as f32;
        for px in x0..x1 {
            let t = clamp01((px - x) as f32 / span);
            let col = Rgba::mix(left, right, t);
            if col.0[3] == 0 {
                continue;
            }
            for py in y0..y1 {
                self.blend_px(px, py, col, 1.0);
            }
        }
    }

    pub fn round_rect(&mut self, x: f32, y: f32, w: f32, h: f32, r: f32, c: Rgba) {
        if c.0[3] == 0 || w <= 0.0 || h <= 0.0 {
            return;
        }
        let rad = r.min(w * 0.5).min(h * 0.5).max(0.0);
        let (x0, y0, x1, y1) = self.clip_bounds(
            x.floor() as i32,
            y.floor() as i32,
            (x + w).ceil() as i32,
            (y + h).ceil() as i32,
        );
        let cx = x + w * 0.5;
        let cy = y + h * 0.5;
        let hw = w * 0.5;
        let hh = h * 0.5;
        for py in y0..y1 {
            let dy = py as f32 + 0.5 - cy;
            for px in x0..x1 {
                let dx = px as f32 + 0.5 - cx;
                let dist = rr_dist(dx, dy, hw, hh, rad);
                let cov = clamp01(0.5 - dist);
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn stroke_round_rect(&mut self, x: f32, y: f32, w: f32, h: f32, r: f32, width: f32, c: Rgba) {
        if c.0[3] == 0 || w <= 0.0 || h <= 0.0 || width <= 0.0 {
            return;
        }
        let rad = r.min(w * 0.5).min(h * 0.5).max(0.0);
        let (x0, y0, x1, y1) = self.clip_bounds(
            (x - 1.0).floor() as i32,
            (y - 1.0).floor() as i32,
            (x + w + 1.0).ceil() as i32,
            (y + h + 1.0).ceil() as i32,
        );
        let cx = x + w * 0.5;
        let cy = y + h * 0.5;
        let hw = w * 0.5;
        let hh = h * 0.5;
        for py in y0..y1 {
            let dy = py as f32 + 0.5 - cy;
            for px in x0..x1 {
                let dx = px as f32 + 0.5 - cx;
                let dist = rr_dist(dx, dy, hw, hh, rad);
                let cov = clamp01(0.5 - dist) * clamp01(dist + width + 0.5);
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    pub fn circle(&mut self, cx: f32, cy: f32, r: f32, c: Rgba) {
        self.arc(cx, cy, 0.0, r, 0.0, 360.0, c);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arc(&mut self, cx: f32, cy: f32, r0: f32, r1: f32, mut a0: f32, mut a1: f32, c: Rgba) {
        if c.0[3] == 0 || r1 <= 0.0 {
            return;
        }
        if a1 < a0 {
            std::mem::swap(&mut a0, &mut a1);
        }
        let full = a1 - a0 >= 360.0;
        let (x0, y0, x1, y1) = self.clip_bounds(
            (cx - r1 - 1.0).floor() as i32,
            (cy - r1 - 1.0).floor() as i32,
            (cx + r1 + 1.0).ceil() as i32,
            (cy + r1 + 1.0).ceil() as i32,
        );
        let mid = ((a0 + a1) * 0.5) * RAD;
        let half = ((a1 - a0) * 0.5) * RAD;
        for py in y0..y1 {
            let dy = py as f32 + 0.5 - cy;
            for px in x0..x1 {
                let dx = px as f32 + 0.5 - cx;
                let dd = (dx * dx + dy * dy).sqrt();
                if dd > r1 + 1.0 || (r0 > 0.0 && dd < r0 - 1.0) {
                    continue;
                }
                let mut cov = clamp01(r1 - dd + 0.5) * if r0 > 0.0 { clamp01(dd - r0 + 0.5) } else { 1.0 };
                if cov <= 0.0 {
                    continue;
                }
                if !full {
                    let mut ang = dx.atan2(-dy) - mid;
                    while ang > std::f32::consts::PI {
                        ang -= 2.0 * std::f32::consts::PI;
                    }
                    while ang < -std::f32::consts::PI {
                        ang += 2.0 * std::f32::consts::PI;
                    }
                    let outside = (ang.abs() - half) * dd.max(1.0);
                    cov *= clamp01(0.5 - outside);
                }
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    pub fn line(&mut self, xa: f32, ya: f32, xb: f32, yb: f32, width: f32, c: Rgba) {
        if c.0[3] == 0 || width <= 0.0 {
            return;
        }
        let hw = width * 0.5;
        let (x0, y0, x1, y1) = self.clip_bounds(
            (xa.min(xb) - hw - 1.0).floor() as i32,
            (ya.min(yb) - hw - 1.0).floor() as i32,
            (xa.max(xb) + hw + 1.0).ceil() as i32,
            (ya.max(yb) + hw + 1.0).ceil() as i32,
        );
        let vx = xb - xa;
        let vy = yb - ya;
        let len2 = (vx * vx + vy * vy).max(1e-6);
        for py in y0..y1 {
            let qy = py as f32 + 0.5 - ya;
            for px in x0..x1 {
                let qx = px as f32 + 0.5 - xa;
                let t = clamp01((qx * vx + qy * vy) / len2);
                let ex = qx - vx * t;
                let ey = qy - vy * t;
                let cov = clamp01(hw - (ex * ex + ey * ey).sqrt() + 0.5);
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    /// Single-pass polyline stroke with smooth rounded joins (zero double-blending at bends).
    pub fn stroke(&mut self, pts: &[[f32; 2]], width: f32, c: Rgba) {
        if pts.len() < 2 || c.0[3] == 0 || width <= 0.0 {
            return;
        }
        let hw = width * 0.5;
        let mut bx0 = f32::INFINITY;
        let mut by0 = f32::INFINITY;
        let mut bx1 = f32::NEG_INFINITY;
        let mut by1 = f32::NEG_INFINITY;
        for p in pts {
            bx0 = bx0.min(p[0]);
            by0 = by0.min(p[1]);
            bx1 = bx1.max(p[0]);
            by1 = by1.max(p[1]);
        }
        let (x0, y0, x1, y1) = self.clip_bounds(
            (bx0 - hw - 1.0).floor() as i32,
            (by0 - hw - 1.0).floor() as i32,
            (bx1 + hw + 1.0).ceil() as i32,
            (by1 + hw + 1.0).ceil() as i32,
        );
        for py in y0..y1 {
            let qy0 = py as f32 + 0.5;
            for px in x0..x1 {
                let qx0 = px as f32 + 0.5;
                let mut d2 = f32::INFINITY;
                for seg in pts.windows(2) {
                    let xa = seg[0][0];
                    let ya = seg[0][1];
                    let vx = seg[1][0] - xa;
                    let vy = seg[1][1] - ya;
                    let qx = qx0 - xa;
                    let qy = qy0 - ya;
                    let t = clamp01((qx * vx + qy * vy) / (vx * vx + vy * vy).max(1e-6));
                    let ex = qx - vx * t;
                    let ey = qy - vy * t;
                    let cur = ex * ex + ey * ey;
                    if cur < d2 {
                        d2 = cur;
                    }
                }
                let cov = clamp01(hw - d2.sqrt() + 0.5);
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    pub fn polyline(&mut self, pts: &[[f32; 2]], width: f32, c: Rgba) {
        self.stroke(pts, width, c);
    }

    pub fn convex(&mut self, pts: &[[f32; 2]], c: Rgba) {
        let n = pts.len();
        if n < 3 || c.0[3] == 0 {
            return;
        }
        let mut area = 0.0f32;
        for i in 0..n {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            area += a[0] * b[1] - b[0] * a[1];
        }
        if area.abs() < 1e-5 {
            return;
        }
        let s = if area > 0.0 { 1.0 } else { -1.0 };
        let mut edges = Vec::with_capacity(n);
        let mut bx0 = f32::INFINITY;
        let mut by0 = f32::INFINITY;
        let mut bx1 = f32::NEG_INFINITY;
        let mut by1 = f32::NEG_INFINITY;
        for i in 0..n {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            let ex = b[0] - a[0];
            let ey = b[1] - a[1];
            let len = (ex * ex + ey * ey).sqrt();
            if len > 1e-6 {
                let nx = -ey / len * s;
                let ny = ex / len * s;
                edges.push([nx, ny, -(nx * a[0] + ny * a[1])]);
            }
            bx0 = bx0.min(a[0]);
            by0 = by0.min(a[1]);
            bx1 = bx1.max(a[0]);
            by1 = by1.max(a[1]);
        }
        let (x0, y0, x1, y1) = self.clip_bounds(
            (bx0 - 1.0).floor() as i32,
            (by0 - 1.0).floor() as i32,
            (bx1 + 1.0).ceil() as i32,
            (by1 + 1.0).ceil() as i32,
        );
        for py in y0..y1 {
            let qy = py as f32 + 0.5;
            for px in x0..x1 {
                let qx = px as f32 + 0.5;
                let mut cov = 1.0f32;
                for e in &edges {
                    cov *= clamp01(e[0] * qx + e[1] * qy + e[2] + 0.5);
                    if cov <= 0.0 {
                        break;
                    }
                }
                if cov > 0.0 {
                    self.blend_px(px, py, c, cov);
                }
            }
        }
    }

    pub fn triangle(&mut self, pts: [[f32; 2]; 3], c: Rgba) {
        self.convex(&pts, c);
    }

    pub fn quad(&mut self, pts: [[f32; 2]; 4], c: Rgba) {
        self.convex(&pts, c);
    }

    /// Draw a slanted parallelogram segment (right-leaning top edge by `skew_px`), used by
    /// the Approved v9 HUD 3-zone bi-directional telemetry bar.
    pub fn slanted_segment(&mut self, x: f32, y: f32, w: f32, h: f32, skew_px: f32, c: Rgba) {
        self.quad(
            [
                [x + skew_px, y],
                [x + skew_px + w, y],
                [x + w, y + h],
                [x, y + h],
            ],
            c,
        );
    }

    /// Draw BMW's signature 45-degree chamfered horizon blade (v9 HUD Lower-Right Telemetry Blade):
    /// diagonal chamfer notch `/` from `(x0 - notch, y + notch)` up to `(x0, y)`, crisp bright
    /// top edge fading smoothly toward `x1`, plus soft mode-tinted downward optical bloom.
    #[allow(clippy::too_many_arguments)]
    pub fn chamfered_horizon_blade(
        &mut self,
        x0: f32,
        x1: f32,
        y: f32,
        notch: f32,
        accent: [u8; 3],
        bloom_h: i32,
    ) {
        let span = (x1 - x0).max(1.0);
        // 1. Soft downward optical bloom (mode-tinted glow under the horizon edge, fading down & right)
        let bx0 = x0.floor() as i32;
        let bx1 = x1.ceil() as i32;
        let by0 = y.round() as i32;
        for row in 0..bloom_h {
            let py = by0 + row;
            let vf = 1.0 - (row as f32 / bloom_h as f32);
            let v_alpha = vf * vf * 0.24;
            for px in bx0..bx1 {
                let hf = 1.0 - ((px as f32 - x0) / span).clamp(0.0, 1.0);
                let a = (v_alpha * (0.28 + 0.72 * hf) * 255.0).round() as u8;
                if a > 1 {
                    self.blend_px(px, py, Rgba::new(accent[0], accent[1], accent[2], a), 1.0);
                }
            }
        }
        // 2. 45-degree chamfered left notch `/` (bright luminous white-platinum edge)
        if notch > 0.5 {
            self.line(
                x0 - notch,
                y + notch,
                x0,
                y,
                2.0,
                Rgba::new(236, 244, 254, 240),
            );
            // Subtle accent under-glow along chamfer
            self.line(
                x0 - notch + 1.0,
                y + notch + 1.5,
                x0 + 1.0,
                y + 1.5,
                1.6,
                Rgba::new(accent[0], accent[1], accent[2], 145),
            );
        }
        // 3. Crisp top horizon hairline fading cleanly across `x0..x1`
        for px in bx0..bx1 {
            let hf = 1.0 - ((px as f32 - x0) / span).clamp(0.0, 1.0);
            let top_a = ((0.18 + 0.82 * hf.powf(0.65)) * 250.0).round() as u8;
            let r = (242.0 * (0.65 + 0.35 * hf) + f32::from(accent[0]) * 0.35 * (1.0 - hf)) as u8;
            let g = (248.0 * (0.65 + 0.35 * hf) + f32::from(accent[1]) * 0.35 * (1.0 - hf)) as u8;
            let b = (255.0 * (0.65 + 0.35 * hf) + f32::from(accent[2]) * 0.35 * (1.0 - hf)) as u8;
            self.blend_px(px, by0, Rgba::new(r, g, b, top_a), 1.0);
            self.blend_px(
                px,
                by0 + 1,
                Rgba::new(accent[0], accent[1], accent[2], (top_a as f32 * 0.55) as u8),
                1.0,
            );
        }
    }

    pub fn clear_circle_alpha(&mut self, cx: f32, cy: f32, r: f32) {
        let (x0, y0, x1, y1) = self.clip_bounds(
            (cx - r - 1.0).floor() as i32,
            (cy - r - 1.0).floor() as i32,
            (cx + r + 1.0).ceil() as i32,
            (cy + r + 1.0).ceil() as i32,
        );
        let r2 = r * r;
        for py in y0..y1 {
            let dy = py as f32 + 0.5 - cy;
            for px in x0..x1 {
                let dx = px as f32 + 0.5 - cx;
                if dx * dx + dy * dy <= r2 {
                    let i = ((py as u32 * self.w + px as u32) * 4) as usize;
                    self.data[i..i + 4].copy_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
    }

    pub fn blit_alpha_mask(&mut self, alpha: &[u8], gw: usize, gh: usize, dx: f32, dy: f32, c: Rgba) {
        if gw == 0 || gh == 0 || c.0[3] == 0 {
            return;
        }
        let ox = dx.round() as i32;
        let oy = dy.round() as i32;
        let (x0, y0, x1, y1) = self.clip_bounds(ox, oy, ox + gw as i32, oy + gh as i32);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let sr = f32::from(c.0[0]);
        let sg = f32::from(c.0[1]);
        let sb = f32::from(c.0[2]);
        let ca = f32::from(c.0[3]) / 65025.0;
        let w = self.w as usize;
        for py in y0..y1 {
            let sy = (py - oy) as usize;
            let srow = sy * gw;
            let drow = (py as usize) * w;
            for px in x0..x1 {
                let sx = (px - ox) as usize;
                let v = alpha[srow + sx];
                if v == 0 {
                    continue;
                }
                let sa = f32::from(v) * ca;
                let di = (drow + px as usize) * 4;
                let da_byte = self.data[di + 3];
                if da_byte == 0 {
                    self.data[di] = c.0[0];
                    self.data[di + 1] = c.0[1];
                    self.data[di + 2] = c.0[2];
                    self.data[di + 3] = (sa * 255.0 + 0.5) as u8;
                } else {
                    let da = f32::from(da_byte) / 255.0;
                    let dw = da * (1.0 - sa);
                    let oa = sa + dw;
                    let inv = 1.0 / oa;
                    self.data[di] = ((sr * sa + f32::from(self.data[di]) * dw) * inv + 0.5) as u8;
                    self.data[di + 1] =
                        ((sg * sa + f32::from(self.data[di + 1]) * dw) * inv + 0.5) as u8;
                    self.data[di + 2] =
                        ((sb * sa + f32::from(self.data[di + 2]) * dw) * inv + 0.5) as u8;
                    self.data[di + 3] = (oa * 255.0 + 0.5) as u8;
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn text(
        &mut self,
        fonts: &mut FontEngine,
        s: &str,
        x: f32,
        y: f32,
        size: f32,
        c: Rgba,
        style: FontStyle,
        align: TextAlign,
    ) -> f32 {
        if s.is_empty() {
            return 0.0;
        }
        let width = fonts.measure_text(s, style, size, 0.0);
        let mut pen = match align {
            TextAlign::Left => x,
            TextAlign::Center => x - width * 0.5,
            TextAlign::Right => x - width,
        };
        for ch in s.chars() {
            let g = fonts.get_glyph(style, size, ch);
            if g.w > 0 && g.h > 0 {
                self.blit_alpha_mask(
                    &g.alpha,
                    g.w,
                    g.h,
                    pen + g.xmin as f32,
                    y + g.top_offset as f32,
                    c,
                );
            }
            pen += g.advance;
        }
        width
    }

    /// Fast 2-pass outlined text matching `overlay_renderer.js` `drawTextOutline`.
    #[allow(clippy::too_many_arguments)]
    pub fn text_outlined(
        &mut self,
        fonts: &mut FontEngine,
        s: &str,
        x: f32,
        y: f32,
        size: f32,
        c: Rgba,
        style: FontStyle,
        align: TextAlign,
    ) -> f32 {
        if s.is_empty() {
            return 0.0;
        }
        let r: u8 = if size >= 26.0 { 2 } else { 1 };
        let oc = Rgba::new(2, 6, 12, 255);
        let width = fonts.measure_text(s, style, size, 0.0);
        let start_pen = match align {
            TextAlign::Left => x,
            TextAlign::Center => x - width * 0.5,
            TextAlign::Right => x - width,
        };
        let mut placed = Vec::with_capacity(s.len());
        let mut pen = start_pen;
        for ch in s.chars() {
            let g = fonts.get_glyph(style, size, ch);
            let adv = g.advance;
            if g.w > 0 && g.h > 0 {
                placed.push((ch, pen + g.xmin as f32, y + g.top_offset as f32, g));
            }
            pen += adv;
        }
        for (ch, dx, dy, _) in &placed {
            let og = fonts.get_outline_glyph(style, size, r, *ch);
            if og.w > 0 && og.h > 0 {
                self.blit_alpha_mask(&og.alpha, og.w, og.h, *dx - og.pad as f32, *dy - og.pad as f32, oc);
            }
        }
        for (_, dx, dy, g) in &placed {
            self.blit_alpha_mask(&g.alpha, g.w, g.h, *dx, *dy, c);
        }
        width
    }

    /// Razor-sharp OEM text with clean 1px drop shadow over darkened media artwork.
    #[allow(clippy::too_many_arguments)]
    pub fn text_clean(
        &mut self,
        fonts: &mut FontEngine,
        s: &str,
        x: f32,
        y: f32,
        size: f32,
        c: Rgba,
        style: FontStyle,
        align: TextAlign,
    ) -> f32 {
        self.text(fonts, s, x + 1.0, y + 2.0, size, Rgba::new(2, 5, 10, 185), style, align);
        self.text(fonts, s, x, y + 1.0, size, Rgba::new(2, 5, 10, 135), style, align);
        self.text(fonts, s, x, y, size, c, style, align)
    }

    pub fn fit_text_line(
        fonts: &mut FontEngine,
        raw: &str,
        max_w: f32,
        sizes: &[f32],
        style: FontStyle,
    ) -> (String, f32) {
        let clean: String = raw
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let first_sz = sizes.first().copied().unwrap_or(18.0);
        if clean.is_empty() {
            return (String::new(), first_sz);
        }
        for &sz in sizes {
            if fonts.measure_text(&clean, style, sz, 0.0) <= max_w {
                return (clean, sz);
            }
        }
        let min_sz = sizes.last().copied().unwrap_or(first_sz);
        let mut chars: Vec<char> = clean.chars().collect();
        while chars.len() > 2 {
            let cand = format!("{}...", chars.iter().collect::<String>().trim_end());
            if fonts.measure_text(&cand, style, min_sz, 0.0) <= max_w {
                return (cand, min_sz);
            }
            chars.pop();
        }
        (
            format!("{}...", chars.iter().collect::<String>().trim_end()),
            min_sz,
        )
    }

    pub fn blit_rgba(&mut self, ox: i32, oy: i32, sw: u32, sh: u32, src: &[u8]) {
        if sw == 0 || sh == 0 || src.len() < (sw as usize) * (sh as usize) * 4 {
            return;
        }
        let x_start = (-ox).max(0) as u32;
        let x_end = sw.min((self.w as i32 - ox).max(0) as u32);
        let y_start = (-oy).max(0) as u32;
        let y_end = sh.min((self.h as i32 - oy).max(0) as u32);
        for sy in y_start..y_end {
            let dy = (oy + sy as i32) as u32;
            for sx in x_start..x_end {
                let so = ((sy * sw + sx) * 4) as usize;
                let sa = src[so + 3];
                if sa == 0 {
                    continue;
                }
                let dx = ox + sx as i32;
                let col = Rgba::new(src[so], src[so + 1], src[so + 2], sa);
                self.blend_px(dx, dy as i32, col, 1.0);
            }
        }
    }

    pub fn paint_elliptical_glow(
        &mut self,
        cx: f32,
        cy: f32,
        rx: f32,
        ry: f32,
        rgb: [u8; 3],
        peak_alpha: u8,
    ) {
        if peak_alpha == 0 || rx <= 0.0 || ry <= 0.0 {
            return;
        }
        let (x0, y0, x1, y1) = self.clip_bounds(
            (cx - rx).floor() as i32,
            (cy - ry).floor() as i32,
            (cx + rx).ceil() as i32,
            (cy + ry).ceil() as i32,
        );
        let inv_rx = 1.0 / rx;
        let inv_ry = 1.0 / ry;
        for py in y0..y1 {
            let dy = (py as f32 - cy) * inv_ry;
            let dy2 = dy * dy;
            if dy2 >= 1.0 {
                continue;
            }
            for px in x0..x1 {
                let dx = (px as f32 - cx) * inv_rx;
                let d2 = dx * dx + dy2;
                if d2 >= 1.0 {
                    continue;
                }
                let fall = 1.0 - d2;
                let sa = (f32::from(peak_alpha) * fall * fall).round() as u8;
                if sa > 0 {
                    self.blend_px(px, py, Rgba::new(rgb[0], rgb[1], rgb[2], sa), 1.0);
                }
            }
        }
    }

    /// Encode this RGBA8 canvas to lossless PNG bytes.
    pub fn encode_png(&self) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, self.w, self.h);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
            writer
                .write_image_data(&self.data)
                .map_err(|e| e.to_string())?;
        }
        Ok(out)
    }

    /// Write this RGBA8 canvas directly to a PNG file on disk (creating parent dirs as needed).
    pub fn save_png(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let file = File::create(path).map_err(|e| e.to_string())?;
        let bw = BufWriter::new(file);
        let mut encoder = png::Encoder::new(bw, self.w, self.h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer
            .write_image_data(&self.data)
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Multi-rect 2D dirty region finder (up to `max_rects`, default 8) matching `overlay_renderer.js`.
/// Uses 16-px column buckets in horizontal bands + greedy merge to guarantee 100% coverage of
/// every changed pixel inside `[y_start, y_end)` while minimizing uploaded socket bytes.
pub fn diff_rects(
    was: Option<&[u8]>,
    now: &[u8],
    w: u32,
    h: u32,
    y_start: u32,
    y_end: u32,
    max_rects: usize,
) -> Vec<DirtyRect> {
    let lo_y = y_start.min(h) as usize;
    let hi_y = y_end.min(h) as usize;
    let wu = w as usize;
    if hi_y <= lo_y || wu == 0 {
        return Vec::new();
    }
    let Some(prev) = was else {
        return vec![DirtyRect {
            x: 0,
            y: lo_y as u16,
            w: w as u16,
            h: (hi_y - lo_y) as u16,
        }];
    };
    if prev.len() != now.len() || now.len() < wu * (h as usize) * 4 {
        return vec![DirtyRect {
            x: 0,
            y: lo_y as u16,
            w: w as u16,
            h: (hi_y - lo_y) as u16,
        }];
    }
    let row_bytes = wu * 4;
    if prev[lo_y * row_bytes..hi_y * row_bytes] == now[lo_y * row_bytes..hi_y * row_bytes] {
        return Vec::new();
    }

    let cap = max_rects.clamp(1, 16);
    let n_cols = wu.div_ceil(16);
    let band_h = ((hi_y - lo_y).div_ceil(12)).max(12);

    #[derive(Clone, Copy)]
    struct Box2 {
        x0: usize,
        y0: usize,
        x1: usize,
        y1: usize,
    }
    let mut rects: Vec<Box2> = Vec::new();
    let mut col_min_y = vec![0usize; n_cols];
    let mut col_max_y = vec![-1isize; n_cols];
    let mut col_min_x = vec![0usize; n_cols];
    let mut col_max_x = vec![-1isize; n_cols];

    let mut by = lo_y;
    while by < hi_y {
        let by1 = (by + band_h).min(hi_y);
        let mut band_dirty = false;
        for c in 0..n_cols {
            col_min_y[c] = by1;
            col_max_y[c] = -1;
            col_min_x[c] = wu;
            col_max_x[c] = -1;
        }
        for y in by..by1 {
            let row = y * row_bytes;
            if prev[row..row + row_bytes] == now[row..row + row_bytes] {
                continue;
            }
            for x in 0..wu {
                let off = row + x * 4;
                if prev[off..off + 4] != now[off..off + 4] {
                    band_dirty = true;
                    let c = x >> 4;
                    if y < col_min_y[c] {
                        col_min_y[c] = y;
                    }
                    if (y as isize) > col_max_y[c] {
                        col_max_y[c] = y as isize;
                    }
                    if x < col_min_x[c] {
                        col_min_x[c] = x;
                    }
                    if (x as isize) > col_max_x[c] {
                        col_max_x[c] = x as isize;
                    }
                }
            }
        }
        if band_dirty {
            let mut in_run = false;
            let mut rx0 = 0usize;
            let mut rx1 = 0usize;
            let mut ry0 = by1;
            let mut ry1 = 0usize;
            let mut empty_cols = 0usize;
            for c in 0..n_cols {
                if col_max_y[c] >= 0 {
                    if !in_run {
                        in_run = true;
                        rx0 = col_min_x[c];
                        rx1 = col_max_x[c] as usize;
                        ry0 = col_min_y[c];
                        ry1 = col_max_y[c] as usize;
                    } else {
                        rx1 = rx1.max(col_max_x[c] as usize);
                        ry0 = ry0.min(col_min_y[c]);
                        ry1 = ry1.max(col_max_y[c] as usize);
                    }
                    empty_cols = 0;
                } else if in_run {
                    empty_cols += 1;
                    if empty_cols >= 2 {
                        rects.push(Box2 {
                            x0: rx0,
                            y0: ry0,
                            x1: rx1,
                            y1: ry1,
                        });
                        in_run = false;
                        empty_cols = 0;
                    }
                }
            }
            if in_run {
                rects.push(Box2 {
                    x0: rx0,
                    y0: ry0,
                    x1: rx1,
                    y1: ry1,
                });
            }
        }
        by = by1;
    }

    if rects.is_empty() {
        return Vec::new();
    }

    while rects.len() > 1 {
        let mut best_i = 0usize;
        let mut best_j = 1usize;
        let mut best_cost = i64::MAX;
        for i in 0..rects.len() {
            let a = rects[i];
            let aa = ((a.x1 - a.x0 + 1) * (a.y1 - a.y0 + 1)) as i64;
            for (j, &b) in rects.iter().enumerate().skip(i + 1) {
                let ba = ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1)) as i64;
                let mx0 = a.x0.min(b.x0);
                let my0 = a.y0.min(b.y0);
                let mx1 = a.x1.max(b.x1);
                let my1 = a.y1.max(b.y1);
                let cost = ((mx1 - mx0 + 1) * (my1 - my0 + 1)) as i64 - aa - ba;
                if cost < best_cost {
                    best_cost = cost;
                    best_i = i;
                    best_j = j;
                }
            }
        }
        if rects.len() <= cap && best_cost > 48 {
            break;
        }
        let a = rects[best_i];
        let b = rects[best_j];
        rects[best_i] = Box2 {
            x0: a.x0.min(b.x0),
            y0: a.y0.min(b.y0),
            x1: a.x1.max(b.x1),
            y1: a.y1.max(b.y1),
        };
        rects.remove(best_j);
    }

    rects
        .into_iter()
        .map(|r| DirtyRect {
            x: r.x0 as u16,
            y: r.y0 as u16,
            w: (r.x1 - r.x0 + 1) as u16,
            h: (r.y1 - r.y0 + 1) as u16,
        })
        .collect()
}

/// Pack pixel rows for a list of dirty rects contiguously (RGBA8, 4 bpp) as expected by `PROTOCOL.md` `'F'`.
pub fn pack_rects(buf: &[u8], iw: u32, rects: &[DirtyRect]) -> Vec<u8> {
    let total: usize = rects
        .iter()
        .map(|r| usize::from(r.w) * usize::from(r.h) * 4)
        .sum();
    let mut out = Vec::with_capacity(total);
    let stride = (iw as usize) * 4;
    for r in rects {
        let rw = usize::from(r.w) * 4;
        for row in 0..usize::from(r.h) {
            let src_off = (usize::from(r.y) + row) * stride + usize::from(r.x) * 4;
            out.extend_from_slice(&buf[src_off..src_off + rw]);
        }
    }
    out
}
