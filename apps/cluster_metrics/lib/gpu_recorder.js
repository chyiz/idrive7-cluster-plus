'use strict';
/**
 * lib/gpu_recorder.js - Zero-canvas mgu-render/1 GPU command recorder & packed glyph atlas cache.
 *
 * Implements the same 2D drawing surface API as lib/canvas.js (fillRect, strokeRect, fillGradV,
 * fillGradH, roundRect, strokeRoundRect, arc, circle, line, polyline, setClip, clearClip, text,
 * textWidth, textClipped, wrapText), emitting compact 32-bit OpenGL ES 2 command words for
 * mgu-render/1 instead of allocating a 4.54 MB CPU framebuffer or streaming raw RGBA pixels.
 *
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */
const { rgba } = require('./canvas');
const fonts = require('./fonts');
const { OP } = require('./mgu_render');

const ATLAS_W = 1024;
const ATLAS_H_MAX = 4096;
const MAX_ATLAS_PAGES = 56; // mgu-render allows up to 64 atlases per client; keep headroom
const INITIAL_WORDS = 4096; // 16 KB reusable command buffer
const EMPTY_U32 = new Uint32Array(0);

// Core ASCII + BMW symbols guaranteed inside BMWTARG.ttf / latin_auto.pack (never triggers CJK TTF load!)
const CORE_SEED_CHARS = (function () {
    let s = '';
    for (let cp = 32; cp < 127; cp++) s += String.fromCharCode(cp);
    return s + '\u00b0\u00b1\u00b7\u2013\u2014\u2026';
})();

const LATIN_EXTRA_SET = (function () {
    const m = Object.create(null);
    const extra = '\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2039\u203a';
    for (let i = 0; i < extra.length; i++) m[extra.charCodeAt(i)] = true;
    return m;
})();

const colorPackCache = Object.create(null);

function packColor(c) {
    if (typeof c === 'number') return c >>> 0;
    if (typeof c === 'string') {
        const hit = colorPackCache[c];
        if (hit !== undefined) return hit;
        const a = rgba(c);
        const v = (((a[0] & 255) << 24) | ((a[1] & 255) << 16) | ((a[2] & 255) << 8) | (a[3] & 255)) >>> 0;
        colorPackCache[c] = v;
        return v;
    }
    const a = rgba(c);
    return (((Math.round(a[0]) & 255) << 24) | ((Math.round(a[1]) & 255) << 16) | ((Math.round(a[2]) & 255) << 8) | (Math.round(a[3]) & 255)) >>> 0;
}

function fnv1a32(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return (h | 1) >>> 0;
}

function normalizeFamily(fontName) {
    return (fontName === 'bold' || fontName === 'num') ? 'bold' : 'label';
}

function bucketSizeFor(cp, size) {
    if (cp <= 0xff || LATIN_EXTRA_SET[cp]) {
        return size <= 24 ? 24 : 32;
    }
    return 28;
}

function copyGlyphBitmap(rf, gx, gy, gw, gh) {
    const out = new Uint8Array(gw * gh);
    const src = rf.alpha;
    const aw = rf.atlasW;
    if (!src || !aw) return out;
    if (gx === 0 && gy === 0 && aw === gw && src.length >= gw * gh) {
        out.set(src.subarray(0, gw * gh));
        return out;
    }
    for (let y = 0; y < gh; y++) {
        const sOff = (gy + y) * aw + gx;
        const dOff = y * gw;
        for (let x = 0; x < gw; x++) {
            out[dOff + x] = src[sOff + x] || 0;
        }
    }
    return out;
}

class GpuAtlasCache {
    constructor(opts) {
        opts = opts || {};
        this.fontsApi = opts.fonts || fonts;
        this.glyphs = new Map();
        this.pending = [];
        this.usedIds = new Set();
        this.baseSeeded = false;
        this.pageCount = 0;
        this.sessionSalt = ((Date.now() & 0xffff) ^ ((Math.random() * 0xffff) | 0)) >>> 0;
        this.sessionSeq = 1;
    }

    reset() {
        this.glyphs.clear();
        this.pending = [];
        this.usedIds.clear();
        this.baseSeeded = false;
        this.pageCount = 0;
        this.sessionSeq++;
    }

    _seedCoreLatin() {
        if (this.baseSeeded) return;
        this.baseSeeded = true;
        const combos = [
            ['label', 24],
            ['bold', 24],
            ['label', 32],
            ['bold', 32],
        ];
        for (let ci = 0; ci < combos.length; ci++) {
            const fam = combos[ci][0];
            const sz = combos[ci][1];
            const f = this.fontsApi.get(fam, sz, 'Aa');
            if (!f) continue;
            for (let i = 0; i < CORE_SEED_CHARS.length; i++) {
                const cp = CORE_SEED_CHARS.charCodeAt(i);
                this._insertResolved(fam, sz, cp, f);
            }
        }
    }

    _insertResolved(fam, bucketSz, cp, fontHandle) {
        const key = fam + ':' + bucketSz + ':' + cp;
        const existing = this.glyphs.get(key);
        if (existing) return existing;

        const ch = cp <= 0xffff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
        const f = fontHandle || this.fontsApi.get(fam, bucketSz, ch);
        if (!f) return null;
        const rg = this.fontsApi.resolveGlyph(f, cp);
        if (!rg || !rg.g || !rg.font) {
            const empty = { aid: -1, gx: 0, gy: 0, gw: 0, gh: 0, ox: 0, oy: 0, adv: 0, baseSize: bucketSz, key };
            this.glyphs.set(key, empty);
            return empty;
        }
        const g = rg.g;
        const rf = rg.font;
        const gw = g[2] | 0;
        const gh = g[3] | 0;
        const baseSize = rf.size || bucketSz;
        if (gw <= 0 || gh <= 0) {
            const ws = { aid: -1, gx: 0, gy: 0, gw: 0, gh: 0, ox: g[4] || 0, oy: g[5] || 0, adv: g[6] || 0, baseSize, key };
            this.glyphs.set(key, ws);
            return ws;
        }
        const bmp = copyGlyphBitmap(rf, g[0] | 0, g[1] | 0, gw, gh);
        const entry = {
            aid: 0,
            gx: 0,
            gy: 0,
            gw,
            gh,
            ox: g[4] || 0,
            oy: g[5] || 0,
            adv: g[6] || 0,
            baseSize,
            key,
        };
        this.glyphs.set(key, entry);
        this.pending.push({ entry, bmp });
        return entry;
    }

    resolve(fontName, size, cp) {
        const fam = normalizeFamily(fontName);
        const bucketSz = bucketSizeFor(cp, size);
        const key = fam + ':' + bucketSz + ':' + cp;
        const hit = this.glyphs.get(key);
        if (hit) return hit;

        if (!this.baseSeeded) {
            this._seedCoreLatin();
            const hitAfter = this.glyphs.get(key);
            if (hitAfter) return hitAfter;
        }

        if (this.pageCount >= MAX_ATLAS_PAGES) {
            // Respect mgu-render's 64-atlas per-client ceiling by falling back to seeded '?'
            const qKey = fam + ':' + (size <= 24 ? 24 : 32) + ':63';
            return this.glyphs.get(qKey) || null;
        }

        return this._insertResolved(fam, bucketSz, cp, null);
    }

    commitPending() {
        const items = this.pending;
        if (!items.length) return null;
        this.pending = [];

        // Pack all pending glyphs into one compact 1024-wide sheet with 1px transparent border around each glyph
        let x = 1;
        let y = 1;
        let rowH = 0;
        const placed = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const e = it.entry;
            if (x + e.gw + 1 > ATLAS_W) {
                x = 1;
                y += rowH + 2;
                rowH = 0;
            }
            if (y + e.gh + 1 > ATLAS_H_MAX) {
                // Unlikely (>1000 brand-new glyphs in one frame): leave overflow as blank
                e.aid = -1;
                e.gw = 0;
                e.gh = 0;
                continue;
            }
            placed.push({ entry: e, bmp: it.bmp, px: x, py: y });
            x += e.gw + 2;
            if (e.gh > rowH) rowH = e.gh;
        }

        if (!placed.length) return null;

        const rawH = Math.max(4, y + rowH + 1);
        const h = Math.min(ATLAS_H_MAX, (rawH + 3) & ~3);
        const alpha = Buffer.alloc(ATLAS_W * h);

        let sig = 'cmg1:' + this.sessionSalt + ':' + this.sessionSeq + ':' + this.pageCount + ':' + placed.length + ':';
        for (let i = 0; i < placed.length; i++) {
            const p = placed[i];
            const e = p.entry;
            const bmp = p.bmp;
            if (i < 16) sig += e.key + '@' + p.px + ',' + p.py + ';';
            for (let ry = 0; ry < e.gh; ry++) {
                const srcOff = ry * e.gw;
                const dstOff = (p.py + ry) * ATLAS_W + p.px;
                for (let rx = 0; rx < e.gw; rx++) {
                    alpha[dstOff + rx] = bmp[srcOff + rx];
                }
            }
        }

        let aid = fnv1a32(sig);
        while (this.usedIds.has(aid) || aid === 0) {
            aid = ((aid + 2) | 1) >>> 0;
        }
        this.usedIds.add(aid);
        this.pageCount++;

        for (let i = 0; i < placed.length; i++) {
            const p = placed[i];
            p.entry.aid = aid;
            p.entry.gx = p.px;
            p.entry.gy = p.py;
        }

        return { id: aid, w: ATLAS_W, h, alpha };
    }
}

class GpuRecorder {
    constructor(w, h, atlasCache) {
        this.w = w | 0;
        this.h = h | 0;
        this.atlas = atlasCache || new GpuAtlasCache();
        this.buf = null;
        this.u = null;
        this.f = null;
        this.n = 0;
        this.clip = null;
        this._pendingAidWords = [];
        this._pendingUvPatches = [];
    }

    resize(w, h) {
        this.w = w | 0;
        this.h = h | 0;
    }

    reset() {
        this.n = 0;
        this.clip = null;
        this._pendingAidWords.length = 0;
        this._pendingUvPatches.length = 0;
        return this;
    }

    release() {
        this.buf = null;
        this.u = null;
        this.f = null;
        this.n = 0;
        this.clip = null;
        this._pendingAidWords.length = 0;
        this._pendingUvPatches.length = 0;
    }

    _grow(k) {
        if (this.u && this.n + k <= this.u.length) return;
        let len = this.u ? this.u.length * 2 : INITIAL_WORDS;
        while (len < this.n + k) len *= 2;
        const nb = new ArrayBuffer(len * 4);
        const nu = new Uint32Array(nb);
        if (this.n && this.u) nu.set(this.u.subarray(0, this.n));
        this.buf = nb;
        this.u = nu;
        this.f = new Float32Array(nb);
    }

    words() {
        return this.u ? this.u.subarray(0, this.n) : EMPTY_U32;
    }

    finish() {
        const newAtlas = this.atlas.commitPending();
        if (newAtlas) {
            const u = this.u;
            const f = this.f;
            for (let i = 0; i < this._pendingAidWords.length; i++) {
                u[this._pendingAidWords[i]] = newAtlas.id;
            }
            for (let i = 0; i < this._pendingUvPatches.length; i++) {
                const p = this._pendingUvPatches[i];
                const e = p.entry;
                const w = p.uvWord;
                f[w] = e.gx;
                f[w + 1] = e.gy;
                f[w + 2] = e.gx + e.gw;
                f[w + 3] = e.gy + e.gh;
            }
        }
        this._pendingAidWords.length = 0;
        this._pendingUvPatches.length = 0;
        return { words: this.words(), newAtlas };
    }

    _clippedOut(x, y, w, h) {
        const cl = this.clip;
        if (!cl) return false;
        return (x + w) <= cl.x0 || x >= cl.x1 || (y + h) <= cl.y0 || y >= cl.y1;
    }

    setClip(x, y, w, h) {
        const x0 = Math.max(0, Math.floor(x));
        const y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w));
        const y1 = Math.min(this.h, Math.ceil(y + h));
        this.clip = { x0, y0, x1, y1 };
        this._grow(5);
        const i = this.n;
        this.u[i] = OP.CLIP;
        this.f[i + 1] = x0;
        this.f[i + 2] = y0;
        this.f[i + 3] = Math.max(0, x1 - x0);
        this.f[i + 4] = Math.max(0, y1 - y0);
        this.n += 5;
        return this;
    }

    clearClip() {
        if (!this.clip) return this;
        this.clip = null;
        this._grow(1);
        this.u[this.n++] = OP.NOCLIP;
        return this;
    }

    clear(c) {
        this._grow(2);
        this.u[this.n++] = OP.CLEAR;
        this.u[this.n++] = packColor(c || [0, 0, 0, 0]);
        return this;
    }

    fillRect(x, y, w, h, c) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x, y, w, h)) return this;
        const col = packColor(c);
        if ((col & 0xff) === 0) return this;
        this._grow(6);
        const i = this.n;
        const f = this.f;
        this.u[i] = OP.RECT;
        f[i + 1] = x;
        f[i + 2] = y;
        f[i + 3] = w;
        f[i + 4] = h;
        this.u[i + 5] = col;
        this.n += 6;
        return this;
    }

    strokeRect(x, y, w, h, lw, c) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x, y, w, h)) return this;
        const t = Math.max(1, Math.round(lw || 1));
        const col = packColor(c);
        if ((col & 0xff) === 0) return this;
        this.fillRect(x, y, w, t, col);
        this.fillRect(x, y + h - t, w, t, col);
        const midH = h - 2 * t;
        if (midH > 0) {
            this.fillRect(x, y + t, t, midH, col);
            this.fillRect(x + w - t, y + t, t, midH, col);
        }
        return this;
    }

    fillGradV(x, y, w, h, topCol, botCol) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x, y, w, h)) return this;
        const c0 = packColor(topCol);
        const c1 = packColor(botCol);
        if (c0 === c1) return this.fillRect(x, y, w, h, c0);
        this._grow(10);
        const i = this.n;
        const f = this.f;
        const u = this.u;
        u[i] = OP.GRAD;
        f[i + 1] = x;
        f[i + 2] = y;
        f[i + 3] = w;
        f[i + 4] = h;
        u[i + 5] = 2;
        f[i + 6] = 0;
        u[i + 7] = c0;
        f[i + 8] = 1;
        u[i + 9] = c1;
        this.n += 10;
        return this;
    }

    fillGradH(x, y, w, h, leftCol, rightCol) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x, y, w, h)) return this;
        const c0 = packColor(leftCol);
        const c1 = packColor(rightCol);
        if (c0 === c1) return this.fillRect(x, y, w, h, c0);
        const x1 = x + w;
        const y1 = y + h;
        // 2 triangles with per-vertex colors (OP_TRIS: n=2, 6 vertices * 3 words = 18 words)
        this._grow(20);
        let i = this.n;
        const f = this.f;
        const u = this.u;
        u[i++] = OP.TRIS;
        u[i++] = 2;
        // Tri 1: TL(c0), TR(c1), BR(c1)
        f[i++] = x;  f[i++] = y;  u[i++] = c0;
        f[i++] = x1; f[i++] = y;  u[i++] = c1;
        f[i++] = x1; f[i++] = y1; u[i++] = c1;
        // Tri 2: TL(c0), BR(c1), BL(c0)
        f[i++] = x;  f[i++] = y;  u[i++] = c0;
        f[i++] = x1; f[i++] = y1; u[i++] = c1;
        f[i++] = x;  f[i++] = y1; u[i++] = c0;
        this.n = i;
        return this;
    }

    roundRect(x, y, w, h, r, c) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x, y, w, h)) return this;
        this._grow(7);
        const i = this.n;
        const f = this.f;
        this.u[i] = OP.RRECT;
        f[i + 1] = x;
        f[i + 2] = y;
        f[i + 3] = w;
        f[i + 4] = h;
        f[i + 5] = r || 0;
        this.u[i + 6] = packColor(c);
        this.n += 7;
        return this;
    }

    strokeRoundRect(x, y, w, h, r, width, c) {
        if (!(w > 0 && h > 0)) return this;
        if (this._clippedOut(x - 1, y - 1, w + 2, h + 2)) return this;
        this._grow(8);
        const i = this.n;
        const f = this.f;
        this.u[i] = OP.RSTROKE;
        f[i + 1] = x;
        f[i + 2] = y;
        f[i + 3] = w;
        f[i + 4] = h;
        f[i + 5] = r || 0;
        f[i + 6] = width || 1;
        this.u[i + 7] = packColor(c);
        this.n += 8;
        return this;
    }

    circle(cx, cy, r, c) {
        return this.arc(cx, cy, 0, r, 0, 360, c);
    }

    arc(cx, cy, r0, r1, a0, a1, c, opts) {
        if (this._clippedOut(cx - r1 - 1, cy - r1 - 1, r1 * 2 + 2, r1 * 2 + 2)) return this;
        this._grow(12);
        const i = this.n;
        const f = this.f;
        const u = this.u;
        const flags = (opts && opts.round) ? 1 : 0;
        u[i] = OP.ARC;
        f[i + 1] = cx;
        f[i + 2] = cy;
        f[i + 3] = r0;
        f[i + 4] = r1;
        f[i + 5] = a0;
        f[i + 6] = a1;
        u[i + 7] = packColor(c);
        u[i + 8] = flags;
        u[i + 9] = 0;
        f[i + 10] = 0;
        f[i + 11] = 0;
        this.n += 12;
        return this;
    }

    line(xa, ya, xb, yb, width, c) {
        const hw = (width || 1) / 2 + 1;
        const x0 = Math.min(xa, xb) - hw;
        const y0 = Math.min(ya, yb) - hw;
        const bw = Math.abs(xb - xa) + hw * 2;
        const bh = Math.abs(yb - ya) + hw * 2;
        if (this._clippedOut(x0, y0, bw, bh)) return this;
        this._grow(7);
        const i = this.n;
        const f = this.f;
        this.u[i] = OP.LINE;
        f[i + 1] = xa;
        f[i + 2] = ya;
        f[i + 3] = xb;
        f[i + 4] = yb;
        f[i + 5] = width || 1;
        this.u[i + 6] = packColor(c);
        this.n += 7;
        return this;
    }

    polyline(pts, width, c) {
        if (!pts || pts.length < 2) return this;
        const col = packColor(c);
        for (let i = 1; i < pts.length; i++) {
            this.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, col);
        }
        return this;
    }

    textWidth(str, size, opts) {
        const s = String(str == null ? '' : str);
        const len = s.length;
        if (!len) return 0;
        const fam = (opts && opts.font) || 'label';
        const sp = (opts && opts.spacing) || 0;
        const atlas = this.atlas;
        let w = 0;
        let count = 0;
        for (let k = 0; k < len; k++) {
            let cp = s.charCodeAt(k);
            if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < len) {
                cp = s.codePointAt(k);
                k++;
            }
            const g = atlas.resolve(fam, size, cp);
            if (g && g.adv) {
                w += g.adv * (size / g.baseSize);
            }
            count++;
        }
        return w + (sp ? sp * Math.max(0, count - 1) : 0);
    }

    text(str, x, y, size, c, opts) {
        const s = String(str == null ? '' : str);
        const len = s.length;
        if (!len) return 0;
        const fam = (opts && opts.font) || 'label';
        const sp = (opts && opts.spacing) || 0;
        const align = opts && opts.align;
        const col = packColor(c);
        const atlas = this.atlas;

        // Vertical clip culling: skip glyph emission completely for offscreen scrolled rows
        const cl = this.clip;
        if (cl && ((y + size * 0.45) < cl.y0 || (y - size * 1.15) > cl.y1)) {
            return (align === 'center' || align === 'right') ? this.textWidth(s, size, opts) : 0;
        }

        let totalW = 0;
        let pen = x;
        if (align === 'center' || align === 'right') {
            totalW = this.textWidth(s, size, opts);
            pen = align === 'center' ? x - totalW / 2 : x - totalW;
        }

        let runAid = -2;
        let runHead = -1;
        let runCnt = 0;
        let drawnW = 0;
        let count = 0;

        const finishRun = () => {
            if (runHead >= 0 && runCnt > 0) {
                this.u[runHead + 3] = runCnt;
            }
            runAid = -2;
            runHead = -1;
            runCnt = 0;
        };

        for (let k = 0; k < len; k++) {
            let cp = s.charCodeAt(k);
            if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < len) {
                cp = s.codePointAt(k);
                k++;
            }
            const g = atlas.resolve(fam, size, cp);
            count++;
            if (!g) continue;
            const sc = size / g.baseSize;
            if (g.gw > 0 && g.gh > 0 && g.aid >= 0) {
                if (g.aid !== runAid) {
                    finishRun();
                    this._grow(4 + 8);
                    runHead = this.n;
                    runAid = g.aid;
                    runCnt = 0;
                    this.u[runHead] = OP.GLYPHS;
                    this.u[runHead + 1] = g.aid >>> 0;
                    this.u[runHead + 2] = col;
                    this.u[runHead + 3] = 0;
                    if (g.aid === 0) {
                        this._pendingAidWords.push(runHead + 1);
                    }
                    this.n += 4;
                } else {
                    this._grow(8);
                }
                const i = this.n;
                const fl = this.f;
                fl[i] = pen + g.ox * sc;
                fl[i + 1] = y + g.oy * sc;
                fl[i + 2] = g.gw * sc;
                fl[i + 3] = g.gh * sc;
                if (g.aid === 0) {
                    fl[i + 4] = 0;
                    fl[i + 5] = 0;
                    fl[i + 6] = 0;
                    fl[i + 7] = 0;
                    this._pendingUvPatches.push({ uvWord: i + 4, entry: g });
                } else {
                    fl[i + 4] = g.gx;
                    fl[i + 5] = g.gy;
                    fl[i + 6] = g.gx + g.gw;
                    fl[i + 7] = g.gy + g.gh;
                }
                this.n = i + 8;
                runCnt++;
            }
            const advPx = g.adv * sc;
            pen += advPx + sp;
            drawnW += advPx;
        }
        finishRun();

        return (align === 'center' || align === 'right')
            ? totalW
            : drawnW + (sp ? sp * Math.max(0, count - 1) : 0);
    }

    textClipped(str, x, y, size, c, maxW, opts) {
        const s = String(str == null ? '' : str);
        if (!s.length) return 0;
        const cl = this.clip;
        if (cl && ((y + size * 0.45) < cl.y0 || (y - size * 1.15) > cl.y1)) return 0;
        if (!maxW || maxW <= 0) return this.text(s, x, y, size, c, opts);

        const fam = (opts && opts.font) || 'label';
        const sp = (opts && opts.spacing) || 0;
        const atlas = this.atlas;
        const len = s.length;
        let fullW = 0;
        let idx = 0;
        let nChars = 0;
        for (let k = 0; k < len; k++) {
            let cp = s.charCodeAt(k);
            if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < len) {
                cp = s.codePointAt(k);
                k++;
            }
            const g = atlas.resolve(fam, size, cp);
            if (g && g.adv) fullW += g.adv * (size / g.baseSize);
            if (nChars > 0) fullW += sp;
            nChars++;
        }
        if (fullW <= maxW) return this.text(s, x, y, size, c, opts);

        const ell = '...';
        const ellW = this.textWidth(ell, size, opts);
        if (ellW >= maxW) return 0;
        const avail = maxW - ellW;
        let w = 0;
        let cut = 0;
        let cIdx = 0;
        for (let k = 0; k < len; k++) {
            const startK = k;
            let cp = s.charCodeAt(k);
            if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < len) {
                cp = s.codePointAt(k);
                k++;
            }
            const g = atlas.resolve(fam, size, cp);
            const cw = (g && g.adv ? g.adv * (size / g.baseSize) : 0) + (cIdx > 0 ? sp : 0);
            if (w + cw > avail) {
                cut = startK;
                break;
            }
            w += cw;
            cut = k + 1;
            cIdx++;
            idx = cut;
        }
        const out = s.slice(0, idx).replace(/\s+$/, '') + ell;
        return this.text(out, x, y, size, c, opts);
    }

    wrapText(str, size, maxW, opts, maxLines) {
        const s = String(str == null ? '' : str).trim();
        if (!s) return [];
        if (!maxW || maxW <= 0 || this.textWidth(s, size, opts) <= maxW) return [s];
        const limit = maxLines || 2;
        const fam = (opts && opts.font) || 'label';
        const sp = (opts && opts.spacing) || 0;
        const atlas = this.atlas;
        const lines = [];
        const len = s.length;
        let idx = 0;

        while (idx < len && lines.length < limit) {
            if (lines.length === limit - 1) {
                const rest = s.slice(idx).trim();
                if (this.textWidth(rest, size, opts) <= maxW) {
                    lines.push(rest);
                } else {
                    const ell = '...';
                    const ellW = this.textWidth(ell, size, opts);
                    const avail = Math.max(0, maxW - ellW);
                    let w = 0;
                    let cut = 0;
                    let cIdx = 0;
                    for (let k = 0; k < rest.length; k++) {
                        let cp = rest.charCodeAt(k);
                        if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < rest.length) {
                            cp = rest.codePointAt(k);
                            k++;
                        }
                        const g = atlas.resolve(fam, size, cp);
                        const cw = (g && g.adv ? g.adv * (size / g.baseSize) : 0) + (cIdx > 0 ? sp : 0);
                        if (w + cw > avail) break;
                        w += cw;
                        cut = k + 1;
                        cIdx++;
                    }
                    lines.push(rest.slice(0, cut).replace(/\s+$/, '') + ell);
                }
                break;
            }

            let w = 0;
            let end = idx;
            let lastBreak = -1;
            let cIdx = 0;
            while (end < len) {
                const startEnd = end;
                let cp = s.charCodeAt(end);
                let step = 1;
                if (cp >= 0xd800 && cp <= 0xdbff && end + 1 < len) {
                    cp = s.codePointAt(end);
                    step = 2;
                }
                const g = atlas.resolve(fam, size, cp);
                const cw = (g && g.adv ? g.adv * (size / g.baseSize) : 0) + (cIdx > 0 ? sp : 0);
                if (w + cw > maxW) break;
                w += cw;
                end = startEnd + step;
                cIdx++;
                if (cp === 0x20 || cp === 0x2f || cp === 0x00b7 || cp >= 0x2e80) {
                    lastBreak = end;
                }
            }
            if (end <= idx) {
                const cp0 = s.charCodeAt(idx);
                end = idx + (cp0 >= 0xd800 && cp0 <= 0xdbff && idx + 1 < len ? 2 : 1);
            }
            const cut = (end < len && lastBreak > idx) ? lastBreak : end;
            lines.push(s.slice(idx, cut).trim());
            idx = cut;
            while (idx < len && s.charCodeAt(idx) === 0x20) idx++;
        }
        return lines;
    }
}

module.exports = {
    GpuRecorder,
    GpuAtlasCache,
    packColor,
    CORE_SEED_CHARS,
    ATLAS_W,
    ATLAS_H_MAX,
    MAX_ATLAS_PAGES,
};
