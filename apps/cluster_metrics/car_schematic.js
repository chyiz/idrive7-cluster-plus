'use strict';
/**
 * car_schematic.js - Universal, model-agnostic architectural top-down vehicle schematic
 * for Right-Wing Vehicle Health & Tire Alert widgets.
 *
 * Rendered once at startup via 3x3 supersampled anti-aliasing (no body-specific photo asset,
 * fits sedans, coupes, tourings, and SUVs equally well while making front vs rear unmistakable
 * via tapered hood creases, cool-white front headlight arcs, swept-back side mirrors, wide
 * curved windshield, shorter rear window, and crimson rear taillight accents).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, zero external dependencies.
 */

const CAR_SCHEMATIC_W = 108;
const CAR_SCHEMATIC_H = 216;
const CAR_FRONT_AXLE_Y = 47;
const CAR_REAR_AXLE_Y = 167;

let cachedSchematic = null;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function lerp(a, b, t) { return a + (b - a) * t; }
function smoothstep(e0, e1, x) {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
}

// Symmetric half-width contour control points (v=0 front nose -> v=1 rear bumper)
const BODY_PTS = [
    [0.00, 0.0],
    [0.015, 14.5],
    [0.04, 25.5],
    [0.08, 33.4],
    [0.14, 37.8],
    [0.21, 39.4], // front fender arch
    [0.33, 38.4], // A-pillar waist
    [0.52, 37.6], // sculpted mid-body waist
    [0.69, 38.8], // rear quarter swell
    [0.78, 39.8], // rear wheel haunch
    [0.88, 38.6],
    [0.95, 34.6],
    [0.985, 26.2],
    [1.00, 0.0],
];

function sampleCatmullRom(pts, v) {
    if (v <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (v >= last[0]) return last[1];
    let i = 0;
    while (i < pts.length - 2 && v > pts[i + 1][0]) i++;
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const t = (v - p1[0]) / Math.max(1e-6, p2[0] - p1[0]);
    const t2 = t * t;
    const t3 = t2 * t;
    return 0.5 * (
        (2 * p1[1]) +
        (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
    );
}

function bodyHalfW(v) {
    if (v <= 0 || v >= 1) return 0;
    if (v < 0.06) {
        // Architectural tapered front nose
        const s = v / 0.06;
        return 31.0 * Math.pow(1 - Math.pow(1 - s, 2.45), 0.50);
    }
    if (v > 0.945) {
        // Wider, squared-off rear transom
        const s = (1 - v) / 0.055;
        return 35.8 * Math.pow(1 - Math.pow(1 - s, 3.2), 0.42);
    }
    return sampleCatmullRom(BODY_PTS, v);
}

function sdSegment(px, py, ax, ay, bx, by) {
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = clamp((pax * bax + pay * bay) / Math.max(1e-6, bax * bax + bay * bay), 0, 1);
    const dx = pax - bax * h;
    const dy = pay - bay * h;
    return Math.sqrt(dx * dx + dy * dy);
}

function renderCarSchematic() {
    const W = CAR_SCHEMATIC_W;
    const H = CAR_SCHEMATIC_H;
    const cx = W * 0.5;
    const y0 = 6;
    const bodyLen = 204;
    const d = new Uint8ClampedArray(W * H * 4);
    const SS = 3;

    // Precompute polyline along the outer body contour for exact Euclidean border SDF
    const N = 160;
    const edgePts = new Array(N + 1);
    for (let i = 0; i <= N; i++) {
        const v = i / N;
        edgePts[i] = [bodyHalfW(v), y0 + v * bodyLen];
    }

    const distToOuterEdge = (ax, y) => {
        const vEst = clamp((y - y0) / bodyLen, 0, 1);
        const iCenter = Math.round(vEst * N);
        const iLo = Math.max(0, iCenter - 12);
        const iHi = Math.min(N - 1, iCenter + 12);
        let best = 1e9;
        for (let i = iLo; i <= iHi; i++) {
            const p0 = edgePts[i];
            const p1 = edgePts[i + 1];
            const dd = sdSegment(ax, y, p0[0], p0[1], p1[0], p1[1]);
            if (dd < best) best = dd;
        }
        return best;
    };

    // Wide, sweeping curved panoramic windshield (unmistakably taller & wider than rear glass)
    const inWindshield = (ax, v) => {
        const halfTop = 29.8;
        const halfBot = 25.0;
        const vFront = 0.268 + 0.044 * Math.pow(clamp(ax / halfTop, 0, 1), 1.85);
        const vBack = 0.436 + 0.015 * Math.pow(clamp(ax / halfBot, 0, 1), 1.8);
        if (v < vFront || v > vBack) return -1;
        const t = (v - vFront) / Math.max(1e-5, vBack - vFront);
        const hw = lerp(halfTop, halfBot, t);
        return Math.min(hw - ax, (v - vFront) * bodyLen, (vBack - v) * bodyLen);
    };

    // Shorter, narrower rear glass
    const inRearGlass = (ax, v) => {
        const halfTop = 22.8;
        const halfBot = 26.8;
        const vFront = 0.735 - 0.014 * Math.pow(clamp(ax / halfTop, 0, 1), 1.9);
        const vBack = 0.858 - 0.020 * Math.pow(clamp(ax / halfBot, 0, 1), 1.9);
        if (v < vFront || v > vBack) return -1;
        const t = (v - vFront) / Math.max(1e-5, vBack - vFront);
        const hw = lerp(halfTop, halfBot, t);
        return Math.min(hw - ax, (v - vFront) * bodyLen, (vBack - v) * bodyLen);
    };

    // Slim architectural side glass strips framing the roof canopy
    const inSideGlass = (ax, v) => {
        if (v < 0.448 || v > 0.728) return -1;
        const t = (v - 0.448) / (0.728 - 0.448);
        const inner = lerp(26.6, 24.4, t);
        const outer = lerp(33.4, 32.2, t) - (t < 0.12 ? (0.12 - t) * 14 : 0) - (t > 0.85 ? (t - 0.85) * 16 : 0);
        if (ax < inner || ax > outer) return -1;
        return Math.min(ax - inner, outer - ax, (v - 0.448) * bodyLen, (0.728 - v) * bodyLen);
    };

    // Swept-back aerodynamic wing mirrors cleanly below front wheel arch (y ~ 78..85)
    const mirrorSdf = (ax, y) => {
        const ay = y0 + 0.354 * bodyLen;
        const by = y0 + 0.382 * bodyLen;
        const dist = sdSegment(ax, y, 37.4, ay, 48.2, by);
        const halfThick = lerp(3.4, 1.9, clamp((ax - 37.4) / 10.8, 0, 1));
        return halfThick - dist;
    };

    for (let py = 0; py < H; py++) {
        for (let px = 0; px < W; px++) {
            let sr = 0;
            let sg = 0;
            let sb = 0;
            let sa = 0;
            for (let sy = 0; sy < SS; sy++) {
                const y = py + (sy + 0.5) / SS;
                const v = (y - y0) / bodyLen;
                const hw = bodyHalfW(v);
                for (let sx = 0; sx < SS; sx++) {
                    const x = px + (sx + 0.5) / SS;
                    const ax = Math.abs(x - cx);
                    const insideBody = v > 0 && v < 1 && ax <= hw;
                    const mVal = mirrorSdf(ax, y);
                    const insideMirror = mVal > 0 && !insideBody;

                    let r = 0;
                    let g = 0;
                    let b = 0;
                    let a = 0;

                    if (insideBody) {
                        const dEdge = distToOuterEdge(ax, y);
                        const sideShade = Math.pow(clamp(ax / Math.max(1, hw), 0, 1), 1.55);
                        const hoodLift = Math.exp(-Math.pow((v - 0.14) / 0.16, 2)) * (1 - sideShade * 0.62);
                        const roofLift = (v > 0.44 && v < 0.73 && ax < 25.5)
                            ? (1 - Math.pow(ax / 25.5, 2) * 0.48) * 0.88
                            : 0;

                        // Sculpted satin titanium-slate automotive finish (universal across body styles)
                        r = 34 + hoodLift * 48 + roofLift * 30 - sideShade * 18;
                        g = 42 + hoodLift * 54 + roofLift * 35 - sideShade * 20;
                        b = 54 + hoodLift * 62 + roofLift * 42 - sideShade * 22;
                        a = 244;

                        // Converging front hood character lines (clear forward directional flow)
                        if (v >= 0.055 && v <= 0.265) {
                            const tHood = (v - 0.055) / 0.21;
                            const creaseX = lerp(11.5, 24.0, Math.pow(tHood, 0.86));
                            const dCrease = Math.abs(ax - creaseX);
                            if (dCrease < 1.25) {
                                const k = (1 - dCrease / 1.25) * 0.46 * smoothstep(0.055, 0.09, v) * smoothstep(0.265, 0.23, v);
                                r = lerp(r, 206, k);
                                g = lerp(g, 220, k);
                                b = lerp(b, 238, k);
                            }
                            if (ax < 2.2) {
                                const kc = (1 - ax / 2.2) * 0.14 * smoothstep(0.06, 0.12, v) * smoothstep(0.26, 0.21, v);
                                r = lerp(r, 212, kc);
                                g = lerp(g, 224, kc);
                                b = lerp(b, 240, kc);
                            }
                        }

                        // Subtle rear quarter shoulder line
                        if (v >= 0.66 && v <= 0.92) {
                            const shX = lerp(33.5, 28.5, (v - 0.66) / 0.26);
                            const dSh = Math.abs(ax - shX);
                            if (dSh < 1.1) {
                                const k = (1 - dSh / 1.1) * 0.22 * smoothstep(0.66, 0.72, v) * smoothstep(0.92, 0.86, v);
                                r = lerp(r, 178, k);
                                g = lerp(g, 194, k);
                                b = lerp(b, 216, k);
                            }
                        }

                        // Front windshield (smoked obsidian glass + subtle diagonal glass reflection)
                        const ws = inWindshield(ax, v);
                        if (ws >= 0) {
                            const gGrad = clamp((v - 0.268) / 0.18, 0, 1);
                            const diagGlint = Math.exp(-Math.pow(((x - cx) * 0.015 + (v - 0.335) * 4.5), 2)) * 22;
                            r = 7 + gGrad * 5 + diagGlint * 0.85;
                            g = 11 + gGrad * 7 + diagGlint * 0.95;
                            b = 18 + gGrad * 11 + diagGlint * 1.1;
                            a = 248;
                            if (ws < 1.4) {
                                const rk = (1 - ws / 1.4) * 0.68;
                                r = lerp(r, 170, rk);
                                g = lerp(g, 190, rk);
                                b = lerp(b, 212, rk);
                            }
                        }

                        // Rear window
                        const rg = inRearGlass(ax, v);
                        if (rg >= 0) {
                            r = 8;
                            g = 12;
                            b = 19;
                            a = 248;
                            if (rg < 1.3) {
                                const rk = (1 - rg / 1.3) * 0.56;
                                r = lerp(r, 148, rk);
                                g = lerp(g, 168, rk);
                                b = lerp(b, 190, rk);
                            }
                        }

                        // Side greenhouse glass strips
                        const sgD = inSideGlass(ax, v);
                        if (sgD >= 0) {
                            r = 10;
                            g = 14;
                            b = 22;
                            a = 246;
                            if (sgD < 1.0) {
                                const rk = (1 - sgD) * 0.42;
                                r = lerp(r, 142, rk);
                                g = lerp(g, 160, rk);
                                b = lerp(b, 182, rk);
                            }
                        }

                        // Clean roof canopy rails
                        if (v >= 0.436 && v <= 0.735) {
                            const rt = (v - 0.436) / (0.735 - 0.436);
                            const roofEdgeX = lerp(25.0, 22.8, rt);
                            const dRoof = Math.abs(ax - roofEdgeX);
                            if (dRoof < 1.0) {
                                const rk = (1 - dRoof) * 0.46;
                                r = lerp(r, 172, rk);
                                g = lerp(g, 188, rk);
                                b = lerp(b, 208, rk);
                            }
                        }

                        // Architectural brushed-silver perimeter contour
                        if (dEdge < 1.8) {
                            const rimK = clamp(1 - dEdge / 1.8, 0, 1);
                            const k = rimK * 0.78;
                            r = lerp(r, 206, k);
                            g = lerp(g, 218, k);
                            b = lerp(b, 234, k);
                            a = Math.max(a, Math.round(lerp(a, 246, rimK)));
                        }

                        // Crisp cool-white LED headlight brow arcs at front corners (instant FRONT cue)
                        if (v >= 0.020 && v <= 0.112 && ax >= 13.5 && dEdge < 4.5) {
                            const hSpan = smoothstep(0.020, 0.042, v) * smoothstep(0.112, 0.080, v);
                            const core = Math.exp(-Math.pow((dEdge - 1.35) / 1.45, 2)) * hSpan;
                            r = lerp(r, 244, core * 0.96);
                            g = lerp(g, 250, core * 0.97);
                            b = lerp(b, 255, core);
                            a = Math.max(a, Math.round(255 * core));
                        }

                        // Subtle twin nose grille accent
                        if (v <= 0.028 && ax >= 2.2 && ax <= 12.0 && dEdge < 2.2) {
                            const gK = (1 - dEdge / 2.2) * 0.55;
                            r = lerp(r, 176, gK);
                            g = lerp(g, 192, gK);
                            b = lerp(b, 212, gK);
                        }

                        // Crimson-red LED taillight corner arcs (instant REAR cue)
                        if (v >= 0.912 && v <= 0.990 && ax >= 14.5 && dEdge < 4.5) {
                            const tSpan = smoothstep(0.912, 0.938, v) * smoothstep(0.990, 0.970, v);
                            const core = Math.exp(-Math.pow((dEdge - 1.4) / 1.5, 2)) * tSpan;
                            r = lerp(r, 240, core * 0.94);
                            g = lerp(g, 56, core * 0.94);
                            b = lerp(b, 62, core * 0.94);
                            a = Math.max(a, Math.round(255 * core));
                        }
                    } else if (insideMirror) {
                        const edge = clamp(1 - mVal / 1.35, 0, 1);
                        r = lerp(52, 192, edge * 0.85);
                        g = lerp(62, 206, edge * 0.85);
                        b = lerp(76, 222, edge * 0.85);
                        a = 238;
                    }

                    sr += r * a;
                    sg += g * a;
                    sb += b * a;
                    sa += a;
                }
            }
            const o = (py * W + px) * 4;
            if (sa > 0.5) {
                d[o] = Math.round(sr / sa);
                d[o + 1] = Math.round(sg / sa);
                d[o + 2] = Math.round(sb / sa);
                d[o + 3] = Math.round(sa / (SS * SS));
            }
        }
    }

    return {
        w: W,
        h: H,
        d,
        frontAxleY: CAR_FRONT_AXLE_Y,
        rearAxleY: CAR_REAR_AXLE_Y,
    };
}

function getCarTopSchematic() {
    if (cachedSchematic) return cachedSchematic;
    cachedSchematic = renderCarSchematic();
    return cachedSchematic;
}

module.exports = {
    CAR_SCHEMATIC_W,
    CAR_SCHEMATIC_H,
    CAR_FRONT_AXLE_Y,
    CAR_REAR_AXLE_Y,
    getCarTopSchematic,
};
