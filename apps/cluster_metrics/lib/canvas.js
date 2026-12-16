'use strict';
/**
 * lib/canvas.js - Lean anti-aliased RGBA 2D pixel canvas + PNG encoder for Cluster+.
 *
 * Uses lib/fonts.js (backed directly by bmw_font.js vector TTF rasterizer) with zero
 * pre-baked kit/fonts/*.json bitmap atlases or kit/i18n coupling.
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */
const zlib = require('zlib');
const fonts = require('./fonts');

const colorCache = Object.create(null);
function rgba(c) {
    if (Array.isArray(c)) return c.length === 4 ? c : [c[0], c[1], c[2], 255];
    if (colorCache[c]) return colorCache[c];
    let s = String(c).replace('#', '');
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    const v = [
        parseInt(s.slice(0, 2), 16),
        parseInt(s.slice(2, 4), 16),
        parseInt(s.slice(4, 6), 16),
        s.length >= 8 ? parseInt(s.slice(6, 8), 16) : 255,
    ];
    colorCache[c] = v;
    return v;
}

function mix(a, b, t) {
    a = rgba(a);
    b = rgba(b);
    return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
        Math.round(a[3] + (b[3] - a[3]) * t),
    ];
}

function withAlpha(c, a) {
    const v = rgba(c);
    return [v[0], v[1], v[2], Math.round(a * 255)];
}

function clamp01(x) {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

function rrDist(dx, dy, hw, hh, r) {
    const qx = Math.abs(dx) - (hw - r);
    const qy = Math.abs(dy) - (hh - r);
    const ox = Math.max(qx, 0);
    const oy = Math.max(qy, 0);
    return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function ramp(stops, f) {
    if (stops.length === 1) return rgba(stops[0]);
    const x = clamp01(f) * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(x));
    return mix(stops[i], stops[i + 1], x - i);
}

const RAD = Math.PI / 180;
const EMPTY_TEXT_OPTS = Object.freeze({});
const CLEAR_RGBA = [0, 0, 0, 0];
const OUTLINE_CACHE_MAX = 256;
const outlineGlyphCache = new Map();

function getDilatedOutlineGlyph(rf, cp, gx, gy, gw, gh, r) {
    const fId = rf._vec || rf.family || 'f';
    const key = fId + ':' + rf.size + ':' + r + ':' + cp;
    let entry = outlineGlyphCache.get(key);
    if (entry) {
        // LRU refresh
        outlineGlyphCache.delete(key);
        outlineGlyphCache.set(key, entry);
        return entry;
    }
    const pad = r;
    const ow = gw + pad * 2;
    const oh = gh + pad * 2;
    const out = new Uint8Array(ow * oh);
    const A = rf.alpha;
    const AW = rf.atlasW;
    // Exact 8 offsets previously painted as 8 separate cv.text() calls
    const ox0 = -r + pad, ox1 = r + pad, oy0 = -r + pad, oy1 = r + pad;
    const d1m = -1 + pad, d1p = 1 + pad;
    const offs = [
        ox0, pad, ox1, pad, pad, oy0, pad, oy1,
        d1m, d1m, d1p, d1m, d1m, d1p, d1p, d1p,
    ];
    for (let k = 0; k < 16; k += 2) {
        const odx = offs[k];
        const ody = offs[k + 1];
        for (let sy = 0; sy < gh; sy++) {
            const srcRow = (gy + sy) * AW + gx;
            const dstRow = (sy + ody) * ow + odx;
            for (let sx = 0; sx < gw; sx++) {
                const v = A[srcRow + sx];
                if (v > out[dstRow + sx]) out[dstRow + sx] = v;
            }
        }
    }
    entry = { w: ow, h: oh, pad, alpha: out };
    if (outlineGlyphCache.size >= OUTLINE_CACHE_MAX) {
        const oldest = outlineGlyphCache.keys().next().value;
        if (oldest !== undefined) outlineGlyphCache.delete(oldest);
    }
    outlineGlyphCache.set(key, entry);
    return entry;
}

class Canvas {
    constructor(w, h) {
        this.w = w | 0;
        this.h = h | 0;
        this.d = new Uint8Array(this.w * this.h * 4);
        this.clip = null;
    }

    setClip(x, y, w, h) {
        const x0 = Math.max(0, Math.floor(x));
        const y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w));
        const y1 = Math.min(this.h, Math.ceil(y + h));
        this.clip = { x0, y0, x1, y1 };
        return this;
    }

    clearClip() {
        this.clip = null;
        return this;
    }

    _clipBounds(x0, y0, x1, y1) {
        if (this.clip) {
            if (x0 < this.clip.x0) x0 = this.clip.x0;
            if (y0 < this.clip.y0) y0 = this.clip.y0;
            if (x1 > this.clip.x1) x1 = this.clip.x1;
            if (y1 > this.clip.y1) y1 = this.clip.y1;
        }
        return [x0, y0, x1, y1];
    }

    clear(c) {
        const v = c ? rgba(c) : CLEAR_RGBA;
        const d = this.d;
        const n = d.length;
        if (!n) return this;
        if (v[0] === 0 && v[1] === 0 && v[2] === 0 && v[3] === 0) {
            d.fill(0);
            return this;
        }
        d[0] = v[0];
        d[1] = v[1];
        d[2] = v[2];
        d[3] = v[3];
        for (let len = 4; len < n; len *= 2) {
            d.copyWithin(len, 0, Math.min(len, n - len));
        }
        return this;
    }

    _blend(x, y, c, cov) {
        if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
        if (this.clip && (x < this.clip.x0 || y < this.clip.y0 || x >= this.clip.x1 || y >= this.clip.y1)) return;
        const sa = (c[3] / 255) * cov;
        if (sa <= 0) return;
        const i = (y * this.w + x) * 4;
        const d = this.d;
        if (sa >= 1) {
            d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
            return;
        }
        const da = d[i + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa <= 0) return;
        const k = da * (1 - sa);
        d[i] = (c[0] * sa + d[i] * k) / oa;
        d[i + 1] = (c[1] * sa + d[i + 1] * k) / oa;
        d[i + 2] = (c[2] * sa + d[i + 2] * k) / oa;
        d[i + 3] = oa * 255;
    }

    fillRect(x, y, w, h, c) {
        c = rgba(c);
        let x0 = Math.max(0, Math.floor(x));
        let y0 = Math.max(0, Math.floor(y));
        let x1 = Math.min(this.w, Math.ceil(x + w));
        let y1 = Math.min(this.h, Math.ceil(y + h));
        if (this.clip) {
            if (x0 < this.clip.x0) x0 = this.clip.x0;
            if (y0 < this.clip.y0) y0 = this.clip.y0;
            if (x1 > this.clip.x1) x1 = this.clip.x1;
            if (y1 > this.clip.y1) y1 = this.clip.y1;
        }
        if (x1 <= x0 || y1 <= y0 || c[3] === 0) return this;
        const d = this.d;
        const W4 = this.w * 4;
        const r = c[0], g = c[1], bCol = c[2], ca = c[3] / 255;
        // Fast path for integer-aligned opaque rectangles (common in CID UI)
        if (c[3] === 255 && x === Math.floor(x) && y === Math.floor(y) && w === Math.floor(w) && h === Math.floor(h)) {
            const rowBytes = (x1 - x0) * 4;
            const first = y0 * W4 + x0 * 4;
            d[first] = r; d[first + 1] = g; d[first + 2] = bCol; d[first + 3] = 255;
            for (let len = 4; len < rowBytes; len *= 2) {
                d.copyWithin(first + len, first, first + Math.min(len, rowBytes - len));
            }
            for (let py = y0 + 1; py < y1; py++) {
                d.copyWithin(py * W4 + x0 * 4, first, first + rowBytes);
            }
            return this;
        }
        for (let py = y0; py < y1; py++) {
            const cy = clamp01(Math.min(py + 1, y + h) - Math.max(py, y));
            let i = py * W4 + x0 * 4;
            for (let px = x0; px < x1; px++, i += 4) {
                const cov = (px === x0 || px === x1 - 1)
                    ? cy * clamp01(Math.min(px + 1, x + w) - Math.max(px, x))
                    : cy;
                const sa = ca * cov;
                if (sa >= 1) {
                    d[i] = r; d[i + 1] = g; d[i + 2] = bCol; d[i + 3] = 255;
                    continue;
                }
                if (sa <= 0) continue;
                const da = d[i + 3] / 255;
                const oa = sa + da * (1 - sa);
                const k = da * (1 - sa);
                d[i] = (r * sa + d[i] * k) / oa;
                d[i + 1] = (g * sa + d[i + 1] * k) / oa;
                d[i + 2] = (bCol * sa + d[i + 2] * k) / oa;
                d[i + 3] = oa * 255;
            }
        }
        return this;
    }

    fillGradV(x, y, w, h, topCol, botCol) {
        const c0 = rgba(topCol), c1 = rgba(botCol);
        const ix = Math.round(x), iy = Math.round(y), iw = Math.round(w), ih = Math.round(h);
        const b = this._clipBounds(
            Math.max(0, ix), Math.max(0, iy),
            Math.min(this.w, ix + iw), Math.min(this.h, iy + ih)
        );
        const x0 = b[0], y0 = b[1], x1 = b[2], y1 = b[3];
        if (x1 <= x0 || y1 <= y0 || ih <= 0) return this;
        const d = this.d;
        const W4 = this.w * 4;
        const opaque = c0[3] === 255 && c1[3] === 255;
        const span = Math.max(1, ih - 1);
        const rowBytes = (x1 - x0) * 4;
        for (let py = y0; py < y1; py++) {
            const t = clamp01((py - iy) / span);
            const r = Math.round(c0[0] + (c1[0] - c0[0]) * t);
            const g = Math.round(c0[1] + (c1[1] - c0[1]) * t);
            const bl = Math.round(c0[2] + (c1[2] - c0[2]) * t);
            const a = Math.round(c0[3] + (c1[3] - c0[3]) * t);
            if (opaque) {
                const start = py * W4 + x0 * 4;
                d[start] = r; d[start + 1] = g; d[start + 2] = bl; d[start + 3] = 255;
                for (let len = 4; len < rowBytes; len *= 2) {
                    d.copyWithin(start + len, start, start + Math.min(len, rowBytes - len));
                }
            } else if (a > 0) {
                const sa = a / 255;
                let i = py * W4 + x0 * 4;
                for (let px = x0; px < x1; px++, i += 4) {
                    const da = d[i + 3] / 255;
                    const oa = sa + da * (1 - sa);
                    const k = da * (1 - sa);
                    d[i] = (r * sa + d[i] * k) / oa;
                    d[i + 1] = (g * sa + d[i + 1] * k) / oa;
                    d[i + 2] = (bl * sa + d[i + 2] * k) / oa;
                    d[i + 3] = oa * 255;
                }
            }
        }
        return this;
    }

    fillGradH(x, y, w, h, leftCol, rightCol) {
        const c0 = rgba(leftCol), c1 = rgba(rightCol);
        const ix = Math.round(x), iy = Math.round(y), iw = Math.round(w), ih = Math.round(h);
        const b = this._clipBounds(
            Math.max(0, ix), Math.max(0, iy),
            Math.min(this.w, ix + iw), Math.min(this.h, iy + ih)
        );
        const x0 = b[0], y0 = b[1], x1 = b[2], y1 = b[3];
        if (x1 <= x0 || y1 <= y0 || iw <= 0) return this;
        const d = this.d;
        const W4 = this.w * 4;
        const span = Math.max(1, iw - 1);
        for (let px = x0; px < x1; px++) {
            const t = clamp01((px - ix) / span);
            const r = Math.round(c0[0] + (c1[0] - c0[0]) * t);
            const g = Math.round(c0[1] + (c1[1] - c0[1]) * t);
            const bl = Math.round(c0[2] + (c1[2] - c0[2]) * t);
            const a = Math.round(c0[3] + (c1[3] - c0[3]) * t);
            if (a <= 0) continue;
            const sa = a / 255;
            for (let py = y0; py < y1; py++) {
                const i = py * W4 + px * 4;
                if (sa >= 1) {
                    d[i] = r; d[i + 1] = g; d[i + 2] = bl; d[i + 3] = 255;
                } else {
                    const da = d[i + 3] / 255;
                    const oa = sa + da * (1 - sa);
                    const k = da * (1 - sa);
                    d[i] = (r * sa + d[i] * k) / oa;
                    d[i + 1] = (g * sa + d[i + 1] * k) / oa;
                    d[i + 2] = (bl * sa + d[i + 2] * k) / oa;
                    d[i + 3] = oa * 255;
                }
            }
        }
        return this;
    }

    strokeRect(x, y, w, h, lw, c) {
        const t = Math.max(1, Math.round(lw || 1));
        this.fillRect(x, y, w, t, c);
        this.fillRect(x, y + h - t, w, t, c);
        this.fillRect(x, y + t, t, Math.max(0, h - 2 * t), c);
        this.fillRect(x + w - t, y + t, t, Math.max(0, h - 2 * t), c);
        return this;
    }

    roundRect(x, y, w, h, r, c) {
        c = rgba(c);
        r = Math.min(r, w / 2, h / 2);
        const x0 = Math.max(0, Math.floor(x));
        const y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w));
        const y1 = Math.min(this.h, Math.ceil(y + h));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const dist = rrDist(px + 0.5 - (x + w / 2), py + 0.5 - (y + h / 2), w / 2, h / 2, r);
                const cov = clamp01(0.5 - dist);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    strokeRoundRect(x, y, w, h, r, width, c) {
        c = rgba(c);
        r = Math.min(r, w / 2, h / 2);
        const x0 = Math.max(0, Math.floor(x - 1));
        const y0 = Math.max(0, Math.floor(y - 1));
        const x1 = Math.min(this.w, Math.ceil(x + w + 1));
        const y1 = Math.min(this.h, Math.ceil(y + h + 1));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const dist = rrDist(px + 0.5 - (x + w / 2), py + 0.5 - (y + h / 2), w / 2, h / 2, r);
                const cov = clamp01(0.5 - dist) * clamp01(dist + width + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    circle(cx, cy, r, c) {
        return this.arc(cx, cy, 0, r, 0, 360, c);
    }

    arc(cx, cy, r0, r1, a0, a1, c, opts) {
        c = rgba(c);
        let lut = null, rf = 0, rs = 1;
        if (opts && opts.ramp) {
            rf = opts.rampFrom == null ? Math.min(a0, a1) : opts.rampFrom;
            rs = (opts.rampTo == null ? Math.max(a0, a1) : opts.rampTo) - rf;
            if (Math.abs(rs) < 1e-6) rs = 1e-6;
            lut = [];
            for (let i = 0; i <= 64; i++) lut.push(ramp(opts.ramp, i / 64));
        }
        if (a1 < a0) {
            const tmp = a0; a0 = a1; a1 = tmp;
        }
        const full = a1 - a0 >= 360;
        const round = Boolean(opts && opts.round && !full);
        const rm = (r0 + r1) / 2;
        const hw = (r1 - r0) / 2;
        const caps = round
            ? [[cx + Math.sin(a0 * RAD) * rm, cy - Math.cos(a0 * RAD) * rm],
               [cx + Math.sin(a1 * RAD) * rm, cy - Math.cos(a1 * RAD) * rm]]
            : null;
        let bx0 = cx - r1, bx1 = cx + r1, by0 = cy - r1, by1 = cy + r1;
        if (!full) {
            const pts = [];
            const ends = [a0, a1];
            for (let i = 0; i < ends.length; i++) {
                const t = ends[i] * RAD;
                pts.push([cx + Math.sin(t) * r0, cy - Math.cos(t) * r0]);
                pts.push([cx + Math.sin(t) * r1, cy - Math.cos(t) * r1]);
            }
            for (let k = Math.ceil(a0 / 90) * 90; k <= a1; k += 90) {
                const t = k * RAD;
                pts.push([cx + Math.sin(t) * r1, cy - Math.cos(t) * r1]);
            }
            const pad = round ? (r1 - r0) / 2 + 1 : 1;
            bx0 = Infinity; bx1 = -Infinity; by0 = Infinity; by1 = -Infinity;
            for (let i = 0; i < pts.length; i++) {
                if (pts[i][0] < bx0) bx0 = pts[i][0];
                if (pts[i][0] > bx1) bx1 = pts[i][0];
                if (pts[i][1] < by0) by0 = pts[i][1];
                if (pts[i][1] > by1) by1 = pts[i][1];
            }
            bx0 -= pad; bx1 += pad; by0 -= pad; by1 += pad;
        }
        const x0 = Math.max(0, Math.floor(bx0 - 1));
        const x1 = Math.min(this.w, Math.ceil(bx1 + 1));
        const y0 = Math.max(0, Math.floor(by0 - 1));
        const y1 = Math.min(this.h, Math.ceil(by1 + 1));
        const mid = ((a0 + a1) / 2) * RAD;
        const half = ((a1 - a0) / 2) * RAD;
        const skipOf = opts && opts.skip;
        for (let py = y0; py < y1; py++) {
            const dy = py + 0.5 - cy;
            const sk = skipOf ? skipOf(py) : null;
            let si = 0;
            for (let px = x0; px < x1; px++) {
                if (sk) {
                    while (si < sk.length && sk[si][1] <= px) si++;
                    if (si < sk.length && px >= sk[si][0]) { px = sk[si][1] - 1; continue; }
                }
                const dx = px + 0.5 - cx;
                const dd = Math.sqrt(dx * dx + dy * dy);
                if (dd > r1 + 1 || dd < r0 - 1) continue;
                let cov = clamp01(r1 - dd + 0.5) * (r0 > 0 ? clamp01(dd - r0 + 0.5) : 1);
                if (cov <= 0) continue;
                if (!full) {
                    let ang = Math.atan2(dx, -dy) - mid;
                    while (ang > Math.PI) ang -= 2 * Math.PI;
                    while (ang < -Math.PI) ang += 2 * Math.PI;
                    const outside = (Math.abs(ang) - half) * Math.max(dd, 1);
                    let v = cov * clamp01(0.5 - outside);
                    if (round && v < 1) {
                        for (let ci = 0; ci < caps.length; ci++) {
                            const ex = px + 0.5 - caps[ci][0];
                            const ey = py + 0.5 - caps[ci][1];
                            v = Math.max(v, clamp01(hw - Math.sqrt(ex * ex + ey * ey) + 0.5));
                        }
                    }
                    cov = v;
                }
                if (cov > 0) {
                    if (lut) {
                        const span = Math.abs(rs);
                        let da = (Math.atan2(dx, -dy) / RAD - rf) * (rs < 0 ? -1 : 1);
                        da = ((da % 360) + 360) % 360;
                        if (da > span + (360 - span) / 2) da -= 360;
                        c = lut[Math.round(clamp01(da / span) * 64)];
                    }
                    this._blend(px, py, c, cov);
                }
            }
        }
        return this;
    }

    line(xa, ya, xb, yb, width, c) {
        c = rgba(c);
        const hw = width / 2;
        const x0 = Math.max(0, Math.floor(Math.min(xa, xb) - hw - 1));
        const x1 = Math.min(this.w, Math.ceil(Math.max(xa, xb) + hw + 1));
        const y0 = Math.max(0, Math.floor(Math.min(ya, yb) - hw - 1));
        const y1 = Math.min(this.h, Math.ceil(Math.max(ya, yb) + hw + 1));
        const vx = xb - xa, vy = yb - ya;
        const len2 = vx * vx + vy * vy || 1;
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const qx = px + 0.5 - xa;
                const qy = py + 0.5 - ya;
                const t = clamp01((qx * vx + qy * vy) / len2);
                const ex = qx - vx * t;
                const ey = qy - vy * t;
                const cov = clamp01(hw - Math.sqrt(ex * ex + ey * ey) + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    convex(pts, c) {
        c = rgba(c);
        const n = pts.length;
        let area = 0;
        for (let i = 0; i < n; i++) {
            const a = pts[i], b = pts[(i + 1) % n];
            area += a[0] * b[1] - b[0] * a[1];
        }
        if (Math.abs(area) < 1e-6) return this;
        const s = area > 0 ? 1 : -1;
        const E = [];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < n; i++) {
            const a = pts[i], b = pts[(i + 1) % n];
            const ex = b[0] - a[0], ey = b[1] - a[1];
            const l = Math.sqrt(ex * ex + ey * ey);
            if (l > 1e-6) {
                const nx = -ey / l * s;
                const ny = ex / l * s;
                E.push([nx, ny, -(nx * a[0] + ny * a[1])]);
            }
            if (a[0] < x0) x0 = a[0];
            if (a[0] > x1) x1 = a[0];
            if (a[1] < y0) y0 = a[1];
            if (a[1] > y1) y1 = a[1];
        }
        const py0 = Math.max(0, Math.floor(y0) - 1);
        const py1 = Math.min(this.h, Math.ceil(y1) + 1);
        const px0 = Math.max(0, Math.floor(x0) - 1);
        const px1 = Math.min(this.w, Math.ceil(x1) + 1);
        for (let py = py0; py < py1; py++) {
            for (let px = px0; px < px1; px++) {
                const qx = px + 0.5, qy = py + 0.5;
                let cov = 1;
                for (let k = 0; k < E.length && cov > 0; k++) {
                    cov *= clamp01(E[k][0] * qx + E[k][1] * qy + E[k][2] + 0.5);
                }
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    quad(pts, c) { return this.convex(pts, c); }
    triangle(pts, c) { return this.convex(pts, c); }

    stroke(pts, width, c) {
        if (!pts || pts.length < 2) return this;
        c = rgba(c);
        const hw = width / 2;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < pts.length; i++) {
            if (pts[i][0] < x0) x0 = pts[i][0];
            if (pts[i][0] > x1) x1 = pts[i][0];
            if (pts[i][1] < y0) y0 = pts[i][1];
            if (pts[i][1] > y1) y1 = pts[i][1];
        }
        x0 = Math.max(0, Math.floor(x0 - hw - 1));
        x1 = Math.min(this.w, Math.ceil(x1 + hw + 1));
        y0 = Math.max(0, Math.floor(y0 - hw - 1));
        y1 = Math.min(this.h, Math.ceil(y1 + hw + 1));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                let d2 = Infinity;
                for (let i = 1; i < pts.length; i++) {
                    const xa = pts[i - 1][0], ya = pts[i - 1][1];
                    const vx = pts[i][0] - xa, vy = pts[i][1] - ya;
                    const qx = px + 0.5 - xa, qy = py + 0.5 - ya;
                    const t = clamp01((qx * vx + qy * vy) / (vx * vx + vy * vy || 1));
                    const ex = qx - vx * t, ey = qy - vy * t;
                    const cur = ex * ex + ey * ey;
                    if (cur < d2) d2 = cur;
                }
                const cov = clamp01(hw - Math.sqrt(d2) + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    polyline(pts, width, c) {
        for (let i = 1; i < pts.length; i++) {
            this.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, c);
        }
        return this;
    }

    text(str, x, y, size, c, opts) {
        opts = opts || EMPTY_TEXT_OPTS;
        const s = String(str == null ? '' : str);
        const len = s.length;
        if (!len) return 0;
        const f = fonts.get(opts.font || 'label', size, s);
        if (!f) return 0;
        c = rgba(c);
        const spacing = opts.spacing || 0;
        const w = typeof fonts.measureMixed === 'function'
            ? fonts.measureMixed(f, size, s, spacing)
            : fonts.measure(f, s) * (size / f.size) + spacing * Math.max(0, len - 1);
        let pen = opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x;
        for (let i = 0; i < len; i++) {
            let cp = s.charCodeAt(i);
            if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
                const lo = s.charCodeAt(i + 1);
                if (lo >= 0xdc00 && lo <= 0xdfff) {
                    cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
                    i++;
                }
            }
            const rg = fonts.resolveGlyph(f, cp);
            if (!rg || !rg.g) continue;
            const rf = rg.font;
            const gScale = size / rf.size;
            const g = rg.g;
            if (g[2] && g[3]) {
                this._blit(rf, g[0], g[1], g[2], g[3], pen + g[4] * gScale, y + g[5] * gScale, gScale, c);
            }
            pen += g[6] * gScale + spacing;
        }
        return w;
    }

    /**
     * Fast 2-pass outlined text: resolves font/glyphs ONCE and uses a bounded LRU cache of
     * pre-dilated 8-offset outline masks so each outlined string does 1 outline blit + 1 fill blit
     * instead of 9 full cv.text() passes (~6-10x faster on embedded CPUs).
     */
    textOutlined(str, x, y, size, c, outlineColor, radius, opts) {
        opts = opts || EMPTY_TEXT_OPTS;
        const s = String(str == null ? '' : str);
        const len = s.length;
        if (!len) return 0;
        const f = fonts.get(opts.font || 'label', size, s);
        if (!f) return 0;
        const fc = rgba(c);
        const ocRaw = rgba(outlineColor);
        const oc = [ocRaw[0], ocRaw[1], ocRaw[2], Math.min(255, Math.round(ocRaw[3] * 1.12))];
        const r = radius >= 2 ? 2 : 1;
        const spacing = opts.spacing || 0;
        const w = typeof fonts.measureMixed === 'function'
            ? fonts.measureMixed(f, size, s, spacing)
            : fonts.measure(f, s) * (size / f.size) + spacing * Math.max(0, len - 1);
        let pen = opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x;

        const glyphs = [];
        let allUnitScale = true;
        for (let i = 0; i < len; i++) {
            let cp = s.charCodeAt(i);
            if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
                const lo = s.charCodeAt(i + 1);
                if (lo >= 0xdc00 && lo <= 0xdfff) {
                    cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
                    i++;
                }
            }
            const rg = fonts.resolveGlyph(f, cp);
            if (!rg || !rg.g) continue;
            const rf = rg.font;
            const gScale = size / rf.size;
            const g = rg.g;
            if (g[2] && g[3]) {
                if (gScale !== 1) allUnitScale = false;
                glyphs.push({ cp, rf, g, gScale, dx: pen + g[4] * gScale, dy: y + g[5] * gScale });
            }
            pen += g[6] * gScale + spacing;
        }

        if (!glyphs.length) return w;

        if (allUnitScale) {
            // Pass 1: 1-pass cached dilated outline for all glyphs
            for (let i = 0; i < glyphs.length; i++) {
                const it = glyphs[i];
                const g = it.g;
                const og = getDilatedOutlineGlyph(it.rf, it.cp, g[0], g[1], g[2], g[3], r);
                this._blitAlphaMask(og.alpha, og.w, og.h, it.dx - og.pad, it.dy - og.pad, oc);
            }
            // Pass 2: crisp foreground fill on top
            for (let i = 0; i < glyphs.length; i++) {
                const it = glyphs[i];
                const g = it.g;
                this._blit(it.rf, g[0], g[1], g[2], g[3], it.dx, it.dy, 1, fc);
            }
            return w;
        }

        // Scaled fallback (non-1:1 legacy bitmap font path)
        const offs = [
            [-r, 0], [r, 0], [0, -r], [0, r],
            [-1, -1], [1, -1], [-1, 1], [1, 1],
        ];
        for (let k = 0; k < 8; k++) {
            const ox = offs[k][0], oy = offs[k][1];
            for (let i = 0; i < glyphs.length; i++) {
                const it = glyphs[i];
                const g = it.g;
                this._blit(it.rf, g[0], g[1], g[2], g[3], it.dx + ox, it.dy + oy, it.gScale, ocRaw);
            }
        }
        for (let i = 0; i < glyphs.length; i++) {
            const it = glyphs[i];
            const g = it.g;
            this._blit(it.rf, g[0], g[1], g[2], g[3], it.dx, it.dy, it.gScale, fc);
        }
        return w;
    }

    _blitAlphaMask(A, gw, gh, dx, dy, c) {
        const ox = Math.round(dx);
        const oy = Math.round(dy);
        let x0 = ox < 0 ? 0 : ox;
        let y0 = oy < 0 ? 0 : oy;
        let x1 = ox + gw;
        let y1 = oy + gh;
        if (x1 > this.w) x1 = this.w;
        if (y1 > this.h) y1 = this.h;
        if (this.clip) {
            if (x0 < this.clip.x0) x0 = this.clip.x0;
            if (y0 < this.clip.y0) y0 = this.clip.y0;
            if (x1 > this.clip.x1) x1 = this.clip.x1;
            if (y1 > this.clip.y1) y1 = this.clip.y1;
        }
        if (x1 <= x0 || y1 <= y0) return;
        const d = this.d;
        const W = this.w;
        const sr = c[0], sg = c[1], sb = c[2];
        const ca = c[3] / 65025;
        for (let py = y0; py < y1; py++) {
            const rb = (py - oy) * gw - ox;
            let di = (py * W + x0) * 4;
            for (let px = x0; px < x1; px++, di += 4) {
                const v = A[rb + px];
                if (v === 0) continue;
                const sa = v * ca;
                const daByte = d[di + 3];
                if (daByte === 0) {
                    d[di] = sr;
                    d[di + 1] = sg;
                    d[di + 2] = sb;
                    d[di + 3] = (sa * 255 + 0.5) | 0;
                } else {
                    const da = daByte / 255;
                    const dWeight = da * (1 - sa);
                    const oa = sa + dWeight;
                    d[di] = ((sr * sa + d[di] * dWeight) / oa + 0.5) | 0;
                    d[di + 1] = ((sg * sa + d[di + 1] * dWeight) / oa + 0.5) | 0;
                    d[di + 2] = ((sb * sa + d[di + 2] * dWeight) / oa + 0.5) | 0;
                    d[di + 3] = (oa * 255 + 0.5) | 0;
                }
            }
        }
    }

    textWidth(str, size, opts) {
        const s = String(str == null ? '' : str);
        const f = fonts.get((opts && opts.font) || 'label', size, s);
        if (!f) return 0;
        const spacing = (opts && opts.spacing) || 0;
        if (typeof fonts.measureMixed === 'function') return fonts.measureMixed(f, size, s, spacing);
        return fonts.measure(f, s) * (size / f.size) + spacing * Math.max(0, s.length - 1);
    }

    textClipped(str, x, y, size, c, maxW, opts) {
        const s = String(str == null ? '' : str);
        if (!maxW || maxW <= 0) return this.text(s, x, y, size, c, opts);
        if (this.textWidth(s, size, opts) <= maxW) return this.text(s, x, y, size, c, opts);
        const chars = Array.from(s);
        const ell = '...';
        const ellW = this.textWidth(ell, size, opts);
        if (ellW >= maxW) return 0;
        let lo = 0, hi = chars.length;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            const cand = chars.slice(0, mid).join('');
            if (this.textWidth(cand, size, opts) + ellW <= maxW) lo = mid;
            else hi = mid - 1;
        }
        const out = chars.slice(0, lo).join('').replace(/\s+$/, '') + ell;
        return this.text(out, x, y, size, c, opts);
    }

    wrapText(str, size, maxW, opts, maxLines) {
        const s = String(str == null ? '' : str).trim();
        if (!s) return [];
        if (!maxW || maxW <= 0 || this.textWidth(s, size, opts) <= maxW) return [s];
        const limit = maxLines || 2;
        const lines = [];
        const chars = Array.from(s);
        let idx = 0;
        while (idx < chars.length && lines.length < limit) {
            if (lines.length === limit - 1) {
                const rest = chars.slice(idx).join('').trim();
                if (this.textWidth(rest, size, opts) <= maxW) {
                    lines.push(rest);
                } else {
                    const ell = '...';
                    const ellW = this.textWidth(ell, size, opts);
                    const rc = Array.from(rest);
                    let lo = 0, hi = rc.length;
                    while (lo < hi) {
                        const mid = (lo + hi + 1) >> 1;
                        if (this.textWidth(rc.slice(0, mid).join(''), size, opts) + ellW <= maxW) lo = mid;
                        else hi = mid - 1;
                    }
                    lines.push(rc.slice(0, lo).join('').replace(/\s+$/, '') + ell);
                }
                break;
            }
            let end = idx;
            let lastBreak = -1;
            while (end < chars.length) {
                const cand = chars.slice(idx, end + 1).join('');
                if (this.textWidth(cand, size, opts) > maxW) break;
                const ch = chars[end];
                if (ch === ' ' || ch === '/' || ch === '·' || ch.codePointAt(0) >= 0x2e80) lastBreak = end + 1;
                end++;
            }
            if (end <= idx) end = idx + 1;
            const cut = (end < chars.length && lastBreak > idx) ? lastBreak : end;
            lines.push(chars.slice(idx, cut).join('').trim());
            idx = cut;
            while (idx < chars.length && chars[idx] === ' ') idx++;
        }
        return lines;
    }

    _blit(f, gx, gy, gw, gh, dx, dy, scale, c) {
        const A = f.alpha;
        const AW = f.atlasW;
        if (scale === 1) {
            const ox = Math.round(dx);
            const oy = Math.round(dy);
            let x0 = ox < 0 ? 0 : ox;
            let y0 = oy < 0 ? 0 : oy;
            let x1 = ox + gw;
            let y1 = oy + gh;
            if (x1 > this.w) x1 = this.w;
            if (y1 > this.h) y1 = this.h;
            if (this.clip) {
                if (x0 < this.clip.x0) x0 = this.clip.x0;
                if (y0 < this.clip.y0) y0 = this.clip.y0;
                if (x1 > this.clip.x1) x1 = this.clip.x1;
                if (y1 > this.clip.y1) y1 = this.clip.y1;
            }
            if (x1 <= x0 || y1 <= y0) return;
            const d = this.d;
            const W = this.w;
            const sr = c[0], sg = c[1], sb = c[2];
            const ca = c[3] / 65025;
            const srcXOff = gx - ox;
            const srcYOff = gy - oy;
            for (let py = y0; py < y1; py++) {
                const rb = (py + srcYOff) * AW + srcXOff;
                let di = (py * W + x0) * 4;
                for (let px = x0; px < x1; px++, di += 4) {
                    const v = A[rb + px];
                    if (v === 0) continue;
                    const sa = v * ca;
                    const daByte = d[di + 3];
                    if (daByte === 0) {
                        d[di] = sr;
                        d[di + 1] = sg;
                        d[di + 2] = sb;
                        d[di + 3] = (sa * 255 + 0.5) | 0;
                    } else {
                        const da = daByte / 255;
                        const dWeight = da * (1 - sa);
                        const oa = sa + dWeight;
                        d[di] = ((sr * sa + d[di] * dWeight) / oa + 0.5) | 0;
                        d[di + 1] = ((sg * sa + d[di + 1] * dWeight) / oa + 0.5) | 0;
                        d[di + 2] = ((sb * sa + d[di + 2] * dWeight) / oa + 0.5) | 0;
                        d[di + 3] = (oa * 255 + 0.5) | 0;
                    }
                }
            }
            return;
        }
        const tw = gw * scale;
        const th = gh * scale;
        let pxA = Math.max(0, Math.floor(dx));
        let pyA = Math.max(0, Math.floor(dy));
        let pxB = Math.min(this.w, Math.ceil(dx + tw));
        let pyB = Math.min(this.h, Math.ceil(dy + th));
        if (this.clip) {
            if (pxA < this.clip.x0) pxA = this.clip.x0;
            if (pyA < this.clip.y0) pyA = this.clip.y0;
            if (pxB > this.clip.x1) pxB = this.clip.x1;
            if (pyB > this.clip.y1) pyB = this.clip.y1;
        }
        if (pxB <= pxA || pyB <= pyA) return;
        for (let py = pyA; py < pyB; py++) {
            const sy = (py + 0.5 - dy) / scale - 0.5;
            const iy = Math.floor(sy);
            const fy = sy - iy;
            const r0 = iy >= 0 && iy < gh;
            const r1 = iy + 1 >= 0 && iy + 1 < gh;
            const b0 = (gy + iy) * AW + gx;
            const b1 = b0 + AW;
            for (let px = pxA; px < pxB; px++) {
                const sx = (px + 0.5 - dx) / scale - 0.5;
                const ix = Math.floor(sx);
                const fx = sx - ix;
                const c0 = ix >= 0 && ix < gw;
                const c1 = ix + 1 >= 0 && ix + 1 < gw;
                const v = (r0 && c0 ? A[b0 + ix] : 0) * (1 - fx) * (1 - fy) +
                    (r0 && c1 ? A[b0 + ix + 1] : 0) * fx * (1 - fy) +
                    (r1 && c0 ? A[b1 + ix] : 0) * (1 - fx) * fy +
                    (r1 && c1 ? A[b1 + ix + 1] : 0) * fx * fy;
                if (v > 0) this._blend(px, py, c, v / 255);
            }
        }
    }

    png(level) {
        const w = this.w, h = this.h, d = this.d;
        const stride = w * 4 + 1;
        const raw = Buffer.allocUnsafe(stride * h);
        const src = Buffer.from(d.buffer, d.byteOffset, d.length);
        for (let y = 0; y < h; y++) {
            raw[y * stride] = 0;
            src.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
        }
        const chunk = (type, body) => {
            const len = Buffer.alloc(4);
            len.writeUInt32BE(body.length, 0);
            const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]);
            const crc = Buffer.alloc(4);
            crc.writeUInt32BE(crc32(tb) >>> 0, 0);
            return Buffer.concat([len, tb, crc]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(w, 0);
        ihdr.writeUInt32BE(h, 4);
        ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
        return Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            chunk('IHDR', ihdr),
            chunk('IDAT', zlib.deflateSync(raw, { level: level == null ? 1 : level })),
            chunk('IEND', Buffer.alloc(0)),
        ]);
    }
}

let CRC_T = null;
function crc32(buf) {
    if (!CRC_T) {
        CRC_T = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            CRC_T[n] = c;
        }
    }
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return c ^ -1;
}

module.exports = { Canvas, rgba, mix, ramp, withAlpha, RAD };
