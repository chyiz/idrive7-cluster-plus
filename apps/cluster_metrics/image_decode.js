'use strict';
/**
 * image_decode.js - Pure-JS JPEG & PNG cover-art decoder and anti-aliased square thumbnailer
 * for Node 8.16.2 (zero native dependencies; uses vendored Apache-2.0 jpeg_decoder.js + builtin zlib).
 *
 * Strict ES2017: no optional chaining, no ??.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
let JpegMod = null;
try { JpegMod = require('./lib/upstream/jpeg_decoder'); } catch (e) { JpegMod = null; }

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 1600;

function isJpeg(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8);
}

function isPng(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47);
}

/**
 * Inspect JPEG SOF or PNG IHDR dimensions without decoding pixel data.
 */
function imageSize(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    if (isPng(buf)) {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        return (w > 0 && h > 0) ? { w, h, kind: 'png' } : null;
    }
    if (isJpeg(buf)) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xFF) { i++; continue; }
            const marker = buf[i + 1];
            if (marker === 0xFF) { i++; continue; } // ITU-T T.81 fill bytes
            if (marker === 0x00 || marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                const h = buf.readUInt16BE(i + 5);
                const w = buf.readUInt16BE(i + 7);
                return (w > 0 && h > 0) ? { w, h, kind: 'jpeg' } : null;
            }
            if (marker === 0xDA || len < 2) return null;
            i += 2 + len;
        }
    }
    return null;
}

function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

function decodePng8(buf) {
    if (!isPng(buf)) return null;
    let w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
    let palette = null;
    const idat = [];
    let off = 8;
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const dataStart = off + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'IHDR' && len >= 13) {
            w = buf.readUInt32BE(dataStart);
            h = buf.readUInt32BE(dataStart + 4);
            depth = buf[dataStart + 8];
            colorType = buf[dataStart + 9];
            interlace = buf[dataStart + 12];
        } else if (type === 'PLTE') {
            palette = buf.slice(dataStart, dataEnd);
        } else if (type === 'IDAT') {
            idat.push(buf.slice(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        off = dataEnd + 4;
    }
    if (!w || !h || w > MAX_SIDE || h > MAX_SIDE || depth !== 8 || interlace !== 0 || !idat.length) return null;
    const ch = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : (colorType === 0 || colorType === 3 ? 1 : 0)));
    if (!ch || (colorType === 3 && !palette)) return null;

    let raw;
    try { raw = zlib.inflateSync(Buffer.concat(idat)); } catch (e) { return null; }
    const rowBytes = w * ch;
    if (raw.length < h * (1 + rowBytes)) return null;

    const recon = Buffer.allocUnsafe(h * rowBytes);
    for (let y = 0; y < h; y++) {
        const fType = raw[y * (1 + rowBytes)];
        const srcOff = y * (1 + rowBytes) + 1;
        const dstOff = y * rowBytes;
        const prevOff = (y - 1) * rowBytes;
        for (let i = 0; i < rowBytes; i++) {
            const x = raw[srcOff + i];
            const a = i >= ch ? recon[dstOff + i - ch] : 0;
            const b = y > 0 ? recon[prevOff + i] : 0;
            const c = (y > 0 && i >= ch) ? recon[prevOff + i - ch] : 0;
            let val = x;
            if (fType === 1) val = (x + a) & 0xFF;
            else if (fType === 2) val = (x + b) & 0xFF;
            else if (fType === 3) val = (x + ((a + b) >> 1)) & 0xFF;
            else if (fType === 4) val = (x + paeth(a, b, c)) & 0xFF;
            recon[dstOff + i] = val;
        }
    }

    if (colorType === 6) return { w, h, rgba: recon };
    const out = Buffer.allocUnsafe(w * h * 4);
    const nPx = w * h;
    if (colorType === 2) {
        for (let p = 0; p < nPx; p++) {
            out[p * 4] = recon[p * 3];
            out[p * 4 + 1] = recon[p * 3 + 1];
            out[p * 4 + 2] = recon[p * 3 + 2];
            out[p * 4 + 3] = 255;
        }
    } else if (colorType === 0) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = 255;
        }
    } else if (colorType === 4) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p * 2];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = recon[p * 2 + 1];
        }
    } else if (colorType === 3) {
        for (let p = 0; p < nPx; p++) {
            const idx = recon[p] * 3;
            out[p * 4] = palette[idx] || 0;
            out[p * 4 + 1] = palette[idx + 1] || 0;
            out[p * 4 + 2] = palette[idx + 2] || 0;
            out[p * 4 + 3] = 255;
        }
    }
    return { w, h, rgba: out };
}

function decodeJpeg(buf) {
    if (!JpegMod || !isJpeg(buf)) return null;
    try {
        const fn = JpegMod.decode || JpegMod;
        const out = fn(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true });
        if (!out || !out.width || !out.height || !out.data) return null;
        const rgba = Buffer.isBuffer(out.data)
            ? out.data
            : Buffer.from(out.data.buffer || out.data, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) return null;
        return { w: out.width, h: out.height, rgba };
    } catch (e) {
        return null;
    }
}

function decodeImage(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_BYTES) return null;
    const dim = imageSize(buf);
    if (!dim || dim.w > MAX_SIDE || dim.h > MAX_SIDE) return null;
    return dim.kind === 'png' ? decodePng8(buf) : decodeJpeg(buf);
}

/**
 * Center-crop to square and box-average downsample to side x side RGBA,
 * while computing a saturated accent RGB color for the right-wing ambient glow.
 */
function shrinkSquare(rgba, sw, sh, side) {
    const s = Math.min(sw, sh);
    const ox = (sw - s) >> 1;
    const oy = (sh - s) >> 1;
    const k = s / side;
    const d = Buffer.allocUnsafe(side * side * 4);
    let sumR = 0, sumG = 0, sumB = 0, sumW = 0;

    for (let y = 0; y < side; y++) {
        const y0 = Math.floor(y * k);
        const y1 = Math.max(y0 + 1, Math.min(s, Math.floor((y + 1) * k)));
        for (let x = 0; x < side; x++) {
            const x0 = Math.floor(x * k);
            const x1 = Math.max(x0 + 1, Math.min(s, Math.floor((x + 1) * k)));
            let r = 0, g = 0, b = 0, c = 0;
            for (let yy = y0; yy < y1; yy++) {
                let off = ((oy + yy) * sw + ox + x0) * 4;
                for (let xx = x0; xx < x1; xx++, off += 4) {
                    r += rgba[off];
                    g += rgba[off + 1];
                    b += rgba[off + 2];
                    c++;
                }
            }
            const o = (y * side + x) * 4;
            const pr = c ? Math.round(r / c) : 0;
            const pg = c ? Math.round(g / c) : 0;
            const pb = c ? Math.round(b / c) : 0;
            d[o] = pr; d[o + 1] = pg; d[o + 2] = pb; d[o + 3] = 255;

            const mx = Math.max(pr, pg, pb), mn = Math.min(pr, pg, pb);
            const wt = 0.25 + (mx - mn) / 255;
            sumR += pr * wt; sumG += pg * wt; sumB += pb * wt; sumW += wt;
        }
    }

    let ar = sumW > 0 ? Math.round(sumR / sumW) : 56;
    let ag = sumW > 0 ? Math.round(sumG / sumW) : 165;
    let ab = sumW > 0 ? Math.round(sumB / sumW) : 245;
    // Ensure glow has pleasant visibility even for dark covers
    const lum = Math.max(ar, ag, ab);
    if (lum < 75) {
        const boost = 75 / Math.max(12, lum);
        ar = Math.min(255, Math.round(ar * boost + 18));
        ag = Math.min(255, Math.round(ag * boost + 28));
        ab = Math.min(255, Math.round(ab * boost + 42));
    }
    return { w: side, h: side, d, accent: [ar, ag, ab] };
}

function decodeCoverThumb(buf, side) {
    const img = decodeImage(buf);
    if (!img) return null;
    return shrinkSquare(img.rgba, img.w, img.h, side || 176);
}

function smoothstep(e0, e1, x) {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
}

function pwl(pts, x) {
    if (x <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (x >= last[0]) return last[1];
    for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (x <= b[0]) return a[1] + (b[1] - a[1]) * ((x - a[0]) / (b[0] - a[0]));
    }
    return last[1];
}

// Direct 112-intersection calibration-grid homography of the 1920x720 G30 right-wing gauge face
// (measured against live 530e KOMBI4 calibration grid + clean wing photos):
//   - Top roof (WING_TOP_Y, [x, y]): pan-handle top from tip x=1246..1445 (joining WING_OUTER_X[0]).
//   - Pan handle underside (WING_HANDLE_BOTTOM_Y, [x, y]): pan-handle left tip & lower edge x=1246..1384
//     (independent X->Y curve so horizontal/flat or angled pan-handle edits never conflict with inner left).
//   - Outer right (WING_OUTER_X, [y, x]): full upper-right and lower-right cyan bezel arc (y=108..599).
//   - Inner left (WING_INNER_X, [y, x]): upper-left diagonal (from neck 1384,122), rounded elbow (1533,358),
//     and lower-left diagonal down to (1429,599).
const WING_TOP_Y = [
    [1246, 92], [1295, 95], [1345, 98], [1395, 103], [1445, 108],
];
const WING_HANDLE_BOTTOM_Y = [
    [1246, 92], [1249, 100], [1256, 107], [1304, 111], [1364, 116], [1384, 122],
];
const WING_OUTER_X = [
    [108, 1445], [115, 1495], [124, 1535], [136, 1568], [150, 1595],
    [172, 1626], [198, 1658], [226, 1688], [255, 1716], [285, 1741],
    [315, 1760], [348, 1770], [364, 1768], [395, 1754], [425, 1739],
    [455, 1722], [485, 1704], [515, 1684], [545, 1662], [568, 1641],
    [583, 1622], [593, 1602], [599, 1576],
];
const WING_INNER_X = [
    [122, 1384], [130, 1396], [142, 1404], [170, 1419], [205, 1440],
    [245, 1468], [285, 1497], [320, 1520], [342, 1530], [358, 1533],
    [375, 1528], [400, 1516], [435, 1501], [480, 1482], [525, 1462],
    [565, 1444], [599, 1429],
];
const WING_BOTTOM_Y = 599;

function clonePts(arr) {
    return arr.map((p) => [Math.round(p[0]), Math.round(p[1])]);
}

function cloneDefaultWingGeometry() {
    return {
        top: clonePts(WING_TOP_Y),
        handleBottom: clonePts(WING_HANDLE_BOTTOM_Y),
        outer: clonePts(WING_OUTER_X),
        inner: clonePts(WING_INNER_X),
        bottomY: WING_BOTTOM_Y,
    };
}

function sanitizeCurvePts(raw, minA, maxA, minB, maxB, fallback) {
    if (!Array.isArray(raw) || raw.length < 2) return clonePts(fallback);
    const pts = [];
    for (let i = 0; i < raw.length; i++) {
        const p = raw[i];
        if (!Array.isArray(p) || p.length < 2) continue;
        const a = Number(p[0]);
        const b = Number(p[1]);
        if (!isFinite(a) || !isFinite(b)) continue;
        pts.push([
            Math.max(minA, Math.min(maxA, Math.round(a))),
            Math.max(minB, Math.min(maxB, Math.round(b))),
        ]);
    }
    if (pts.length < 2) return clonePts(fallback);
    pts.sort((u, v) => u[0] - v[0]);
    // Ensure strictly increasing primary coordinate so piecewise linear interpolation never divides by zero
    for (let i = 1; i < pts.length; i++) {
        if (pts[i][0] <= pts[i - 1][0]) {
            pts[i][0] = Math.min(maxA, pts[i - 1][0] + 1);
        }
    }
    return pts;
}

function normalizeWingGeometry(raw) {
    const r = (raw && typeof raw === 'object') ? raw : {};
    const topSrc = r.top || r.WING_TOP_Y;
    let handleBotSrc = r.handleBottom || r.WING_HANDLE_BOTTOM_Y;
    const outerSrc = r.outer || r.WING_OUTER_X;
    let innerSrc = r.inner || r.WING_INNER_X;
    // Backwards compatibility: split leading pan-handle points out of legacy v0.9.10 WING_INNER_X files
    if (!handleBotSrc && Array.isArray(innerSrc) && innerSrc.length >= 4) {
        const leadHandle = [];
        const restInner = [];
        for (let i = 0; i < innerSrc.length; i++) {
            const p = innerSrc[i];
            if (!Array.isArray(p) || p.length < 2) continue;
            const py = Number(p[0]);
            const px = Number(p[1]);
            if (isFinite(py) && isFinite(px) && py <= 122 && px <= 1384 && restInner.length === 0) {
                leadHandle.push([px, py]);
                if (py === 122 && px === 1384) restInner.push([py, px]);
            } else {
                restInner.push([py, px]);
            }
        }
        if (leadHandle.length >= 2 && restInner.length >= 2) {
            if (leadHandle[leadHandle.length - 1][0] !== restInner[0][1] ||
                leadHandle[leadHandle.length - 1][1] !== restInner[0][0]) {
                leadHandle.push([restInner[0][1], restInner[0][0]]);
            }
            handleBotSrc = leadHandle;
            innerSrc = restInner;
        }
    }
    const botRaw = r.bottomY !== undefined ? r.bottomY : r.WING_BOTTOM_Y;
    const botNum = Number(botRaw);
    const bottomY = (isFinite(botNum) && botNum >= 520 && botNum <= 650) ? Math.round(botNum) : WING_BOTTOM_Y;
    return {
        top: sanitizeCurvePts(topSrc, 1220, 1795, 76, 460, WING_TOP_Y),
        handleBottom: sanitizeCurvePts(handleBotSrc, 1220, 1540, 80, 240, WING_HANDLE_BOTTOM_Y),
        outer: sanitizeCurvePts(outerSrc, 80, 650, 1240, 1795, WING_OUTER_X),
        inner: sanitizeCurvePts(innerSrc, 76, 650, 1220, 1760, WING_INNER_X),
        bottomY,
    };
}

let activeWingGeom = cloneDefaultWingGeometry();
let wingGeomRev = 1;
let wingGeomIsCustom = false;

function getWingGeometry() {
    return {
        top: clonePts(activeWingGeom.top),
        handleBottom: clonePts(activeWingGeom.handleBottom),
        outer: clonePts(activeWingGeom.outer),
        inner: clonePts(activeWingGeom.inner),
        bottomY: activeWingGeom.bottomY,
        rev: wingGeomRev,
        isCustom: wingGeomIsCustom,
    };
}

function setWingGeometry(raw, isCustomFlag) {
    activeWingGeom = normalizeWingGeometry(raw);
    wingGeomRev++;
    wingGeomIsCustom = isCustomFlag !== false;
    return getWingGeometry();
}

function resetWingGeometry() {
    activeWingGeom = cloneDefaultWingGeometry();
    wingGeomRev++;
    wingGeomIsCustom = false;
    return getWingGeometry();
}

function serializeWingGeometry(geom) {
    const g = geom ? normalizeWingGeometry(geom) : activeWingGeom;
    return {
        version: 2,
        savedAt: new Date().toISOString(),
        WING_TOP_Y: clonePts(g.top),
        WING_HANDLE_BOTTOM_Y: clonePts(g.handleBottom),
        WING_OUTER_X: clonePts(g.outer),
        WING_INNER_X: clonePts(g.inner),
        WING_BOTTOM_Y: g.bottomY,
    };
}

function loadWingGeometryFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;
    try {
        if (!fs.existsSync(filePath)) return null;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return setWingGeometry(parsed, true);
    } catch (e) {
        return null;
    }
}

function saveWingGeometryFile(filePath, mirrorPath) {
    const payload = JSON.stringify(serializeWingGeometry(activeWingGeom), null, 2) + '\n';
    const saved = [];
    const targets = [filePath, mirrorPath].filter((p) => typeof p === 'string' && p.length > 0);
    for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i];
        try {
            const dir = path.dirname(tgt);
            if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir);
            fs.writeFileSync(tgt, payload, 'utf8');
            saved.push(tgt);
        } catch (e) { /* best-effort mirror */ }
    }
    return { ok: saved.length > 0, paths: saved };
}

function buildWingMaskMeta(g) {
    let minTopY = g.outer[0][0];
    for (let i = 0; i < g.top.length; i++) {
        if (g.top[i][1] < minTopY) minTopY = g.top[i][1];
    }
    const hb = g.handleBottom;
    const hx0 = hb[0][0];
    const hxE = hb[hb.length - 1][0];
    const hyE = hb[hb.length - 1][1];
    let hyMax = hyE;
    for (let i = 0; i < hb.length; i++) {
        if (hb[i][1] > hyMax) hyMax = hb[i][1];
    }
    const iy0 = g.inner[0][0];
    const ix0 = g.inner[0][1];
    return {
        minY: minTopY,
        botY: g.bottomY,
        topEndX: g.top[g.top.length - 1][0],
        topEndY: g.top[g.top.length - 1][1],
        outerTopY: g.outer[0][0],
        outerTopX: g.outer[0][1],
        hx0,
        hxE,
        hyE,
        hyMax,
        iy0,
        ix0,
        seamX: Math.max(hxE, ix0),
    };
}

function evalWingTopY(g, m, wx) {
    if (wx <= m.topEndX) return pwl(g.top, wx);
    if (m.outerTopX > m.topEndX && wx < m.outerTopX) {
        return m.topEndY + (m.outerTopY - m.topEndY) * ((wx - m.topEndX) / (m.outerTopX - m.topEndX));
    }
    return m.outerTopY;
}

function evalWingLeftMask(g, m, wx, wy, innerX) {
    // Fast path for pixels well inside the main wing body (right of pan-handle seam)
    if (wx > m.seamX + 2.0) {
        if (wy < m.iy0) return 1.0;
        return smoothstep(innerX - 1.5, innerX + 2.0, wx);
    }
    // Pan-handle underside + left tip region
    let handleVal = 0;
    if (wx >= m.hx0 - 1.5 && wy <= Math.max(m.hyMax, m.iy0) + 2.5) {
        const tipAa = smoothstep(m.hx0 - 1.5, m.hx0 + 2.0, wx);
        let hBotY;
        if (wx <= m.hxE) {
            hBotY = pwl(g.handleBottom, wx);
        } else if (m.ix0 > m.hxE) {
            hBotY = m.hyE + (m.iy0 - m.hyE) * ((wx - m.hxE) / (m.ix0 - m.hxE));
        } else {
            hBotY = m.hyE;
        }
        handleVal = tipAa * smoothstep(hBotY + 1.5, hBotY - 2.0, wy);
    }
    const t = smoothstep(m.seamX - 1.5, m.seamX + 2.0, wx);
    if (wy < m.iy0) {
        return (1 - t) * handleVal + t;
    }
    const wingLeftVal = smoothstep(innerX - 1.5, innerX + 2.0, wx);
    return Math.max((1 - t) * handleVal, wingLeftVal);
}

function paintWingMaskPreview(cv, ox, oy, fillRgba) {
    const g = activeWingGeom;
    const m = buildWingMaskMeta(g);
    const x0 = typeof ox === 'number' ? ox : 1244;
    const y0 = typeof oy === 'number' ? oy : 88;
    const col = Array.isArray(fillRgba) ? fillRgba : [56, 189, 248, 108];
    const r = col[0], gr = col[1], b = col[2], peakA = col[3] !== undefined ? col[3] : 108;
    const out = cv.d;
    const cw = cv.w;
    const ch = cv.h;

    for (let y = 0; y < ch; y++) {
        const wy = y0 + y;
        if (wy < m.minY || wy > m.botY) continue;
        const botAa = smoothstep(m.botY, m.botY - 3, wy);
        const innerX = pwl(g.inner, wy);
        const outerX = pwl(g.outer, wy);
        const rowOut = y * cw;
        for (let x = 0; x < cw; x++) {
            const wx = x0 + x;
            if (wx > outerX) continue;
            const topY = evalWingTopY(g, m, wx);
            if (wy < topY) continue;
            const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
            if (leftMask <= 0.005) continue;
            const topAa = smoothstep(topY, topY + 3, wy);
            const rightAa = smoothstep(outerX, outerX - 3, wx);
            const mask = topAa * botAa * rightAa * leftMask;
            if (mask <= 0.005) continue;
            const oo = (rowOut + x) * 4;
            out[oo] = r;
            out[oo + 1] = gr;
            out[oo + 2] = b;
            out[oo + 3] = Math.min(255, Math.round(peakA * mask));
        }
    }
}

/**
 * Full-wing gauge-edge translucent album-art backdrop matching BMW's stock Media widget:
 *   - 1-pass smoothed zoomed artwork extends cleanly to the top, outer-right & bottom gauge edges
 *     at uniform opacity (zero darkened border or outer circular falloff).
 *   - Crisp 3px AA cut along the inner boomerang seam and pointed top-left eyebrow tip.
 *   - Compact local dark shadow only directly behind foreground cover & text for crisp readability.
 */
function buildStockBackdrop(cover, cw, ch, opts) {
    if (!cover || !cover.d || !cover.w || !cover.h) return null;
    const g = activeWingGeom;
    const o = opts || {};
    const ox = typeof o.ox === 'number' ? o.ox : 1244;
    const oy = typeof o.oy === 'number' ? o.oy : 88;
    const vx = typeof o.vx === 'number' ? o.vx : 220; // foreground cover & text local center (world 1464)
    const vy = typeof o.vy === 'number' ? o.vy : 252; // foreground local vertical center
    const peakArtAlpha = (typeof o.peakAlpha === 'number' && isFinite(o.peakAlpha))
        ? Math.max(10, Math.min(255, Math.round(o.peakAlpha)))
        : 98;
    const noVignette = Boolean(o.noVignette);
    const cacheKey = [cw, ch, ox, oy, vx, vy, peakArtAlpha, noVignette ? 1 : 0, wingGeomRev].join(':');
    if (cover._backdrop && cover._backdropKey === cacheKey) return cover._backdrop;
    if (cover._backdropAlt && cover._backdropAltKey === cacheKey) return cover._backdropAlt;

    const s = cover.w;
    const sh = cover.h;
    const srcRgba = cover.d;
    const blurred = Buffer.allocUnsafe(s * sh * 3);

    // 1-pass 3x3 smoothing keeps bold shapes & colors recognizable like BMW's stock wing backdrop
    for (let y = 0; y < sh; y++) {
        const ym = y > 0 ? y - 1 : 0;
        const yp = y + 1 < sh ? y + 1 : sh - 1;
        const rows = [ym, y, yp];
        for (let x = 0; x < s; x++) {
            const xm = x > 0 ? x - 1 : 0;
            const xp = x + 1 < s ? x + 1 : s - 1;
            const cols = [xm, x, xp];
            let r = 0, gr = 0, b = 0;
            for (let ry = 0; ry < 3; ry++) {
                const rowOff = rows[ry] * s;
                for (let cx0 = 0; cx0 < 3; cx0++) {
                    const so = (rowOff + cols[cx0]) * 4;
                    r += srcRgba[so];
                    gr += srcRgba[so + 1];
                    b += srcRgba[so + 2];
                }
            }
            const dstOff = (y * s + x) * 3;
            blurred[dstOff] = Math.round(r / 9);
            blurred[dstOff + 1] = Math.round(gr / 9);
            blurred[dstOff + 2] = Math.round(b / 9);
        }
    }

    const out = Buffer.alloc(cw * ch * 4);
    // Span zoomed artwork generously over the whole Power % gauge face centered at world (1552, 344)
    const artW = 524;
    const artH = 524;
    const artX0World = 1552 - Math.round(artW / 2);
    const artY0World = 344 - Math.round(artH / 2);
    const srcSpanX = (s - 1) / artW;
    const srcSpanY = (sh - 1) / artH;
    const rxVig = 124;
    const ryVig = 148;
    const m = buildWingMaskMeta(g);

    for (let y = 0; y < ch; y++) {
        const wy = oy + y;
        const rowOut = y * cw;
        const vdy = (y - vy) / ryVig;

        const inYBand = wy >= m.minY && wy <= m.botY;
        const botAa = inYBand ? smoothstep(m.botY, m.botY - 3, wy) : 0;
        const innerX = inYBand ? pwl(g.inner, wy) : 9999;
        const outerX = inYBand ? pwl(g.outer, wy) : -1;

        for (let x = 0; x < cw; x++) {
            const wx = ox + x;

            let artR = 0, artG = 0, artB = 0, artA = 0;
            if (inYBand && wx <= outerX) {
                const topY = evalWingTopY(g, m, wx);
                if (wy >= topY) {
                    const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
                    if (leftMask > 0.005) {
                        const topAa = smoothstep(topY, topY + 3, wy);
                        const rightAa = smoothstep(outerX, outerX - 3, wx);
                        const mask = topAa * botAa * rightAa * leftMask;
                        if (mask > 0.005) {
                            const sx = Math.max(0, Math.min(s - 1, (wx - artX0World) * srcSpanX));
                            const sy = Math.max(0, Math.min(sh - 1, (wy - artY0World) * srcSpanY));
                            const ix0 = Math.floor(sx);
                            const iy0 = Math.floor(sy);
                            const ix1 = Math.min(s - 1, ix0 + 1);
                            const iy1 = Math.min(sh - 1, iy0 + 1);
                            const fx = sx - ix0;
                            const fy = sy - iy0;

                            const o00 = (iy0 * s + ix0) * 3;
                            const o10 = (iy0 * s + ix1) * 3;
                            const o01 = (iy1 * s + ix0) * 3;
                            const o11 = (iy1 * s + ix1) * 3;

                            const w00 = (1 - fx) * (1 - fy);
                            const w10 = fx * (1 - fy);
                            const w01 = (1 - fx) * fy;
                            const w11 = fx * fy;

                            artR = blurred[o00] * w00 + blurred[o10] * w10 + blurred[o01] * w01 + blurred[o11] * w11;
                            artG = blurred[o00 + 1] * w00 + blurred[o10 + 1] * w10 + blurred[o01 + 1] * w01 + blurred[o11 + 1] * w11;
                            artB = blurred[o00 + 2] * w00 + blurred[o10 + 2] * w10 + blurred[o01 + 2] * w01 + blurred[o11 + 2] * w11;
                            artA = peakArtAlpha * mask;
                        }
                    }
                }
            }

            // Compact local dark shadow behind foreground cover, title, artist, and bar ONLY (skipped in calibration mode!)
            let vigFade = 0;
            if (!noVignette) {
                const vdx = (x - vx) / rxVig;
                const vDist = Math.sqrt(vdx * vdx + vdy * vdy);
                if (vDist < 1 && wx >= 1276) vigFade = smoothstep(1.0, 0.25, vDist);
            }

            if (artA <= 0.5 && vigFade <= 0.005) continue;

            const artDim = 1 - 0.72 * vigFade;
            const dArtA = (artA / 255) * artDim;
            const darkA = 0.46 * vigFade;
            const outA = darkA + dArtA * (1 - darkA);
            if (outA <= 0.002) continue;

            const sr = Math.round((4 * darkA + artR * dArtA * (1 - darkA)) / outA);
            const sg = Math.round((7 * darkA + artG * dArtA * (1 - darkA)) / outA);
            const sb = Math.round((12 * darkA + artB * dArtA * (1 - darkA)) / outA);

            const oo = (rowOut + x) * 4;
            out[oo] = sr;
            out[oo + 1] = sg;
            out[oo + 2] = sb;
            out[oo + 3] = Math.min(255, Math.round(outA * 255));
        }
    }

    if (noVignette || peakArtAlpha !== 98) {
        cover._backdropAlt = out;
        cover._backdropAltKey = cacheKey;
    } else {
        cover._backdrop = out;
        cover._backdropKey = cacheKey;
    }
    return out;
}

module.exports = {
    MAX_BYTES,
    MAX_SIDE,
    WING_TOP_Y,
    WING_HANDLE_BOTTOM_Y,
    WING_OUTER_X,
    WING_INNER_X,
    WING_BOTTOM_Y,
    cloneDefaultWingGeometry,
    normalizeWingGeometry,
    getWingGeometry,
    setWingGeometry,
    resetWingGeometry,
    serializeWingGeometry,
    loadWingGeometryFile,
    saveWingGeometryFile,
    paintWingMaskPreview,
    imageSize,
    decodeImage,
    shrinkSquare,
    decodeCoverThumb,
    buildStockBackdrop,
};
