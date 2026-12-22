'use strict';
/**
 * hud_nav_renderer.js - Full-height vector turn-by-turn directions & lane guidance on the HUD.
 *
 * Uses Redline's maneuver glyph & lane-arrow primitives (`redline_hud_nav`) inside our G30
 * full-height layout:
 *   - hud_road (544x38 across HUD x=132..676, y=100..138): Full-width road name + green highway exit badge
 *   - hud_nav  (264x232 at x=412..676, y=140..372): Hero maneuver glyph, large distance + unit,
 *     "then" secondary maneuver, and full-width 6-lane guidance strip.
 *
 * Strict Node 8.16.2 (ES2017) & ASCII-only font glyphs.
 */

const { withAlpha } = require('./lib/canvas');
const { tr, normalizeActiveLang } = require('./i18n');
const {
    drawArrow,
    laneWindow,
    shapeOf,
    roundaboutGeom,
    gapText,
} = require('./lib/upstream/redline_hud_nav');

const NW = 264;
const NH = 232;
const ROAD_W = 544;
const ROAD_H = 38;
const LANE_W = 40;
const LANE_H = 50;
const LANES_MAX = 6;
const isNum = (x) => typeof x === 'number' && isFinite(x);
const laneW = (n, maxW) => Math.min(LANE_W, maxW / Math.max(1, n));

const LANE_TURN_DIRECTIONS = [
    'STRAIGHT_ON', 'SLIGHT_LEFT', 'SLIGHT_RIGHT', 'LEFT', 'RIGHT',
    'HARD_LEFT', 'HARD_RIGHT', 'SHARP_LEFT', 'SHARP_RIGHT',
    'UTURN_LEFT', 'UTURN_RIGHT', 'U_TURN_LEFT', 'U_TURN_RIGHT',
];

function laneDirSide(d) {
    return /LEFT/.test(d) ? -1 : 1;
}

function laneTurnDeg(d) {
    if (/SLIGHT/.test(d)) return 45;
    if (/HARD|SHARP/.test(d)) return 135;
    if (/LEFT|RIGHT/.test(d)) return 90;
    return 0;
}

function roundLanePath(path, r, headRun) {
    if (!r || path.length < 3) return path;
    const len = (a, b) => Math.sqrt((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]));
    const out = [path[0]];
    for (let i = 1; i < path.length - 1; i++) {
        const A = path[i - 1], B = path[i], C = path[i + 1];
        const la = len(A, B), lc = len(B, C);
        const maxEnd = i === path.length - 2 ? Math.max(0, lc - (headRun || 16)) : lc / 2;
        const rr = Math.max(0, Math.min(r, la / 2, maxEnd));
        if (rr < 1) { out.push(B); continue; }
        const P = [B[0] + (A[0] - B[0]) * rr / la, B[1] + (A[1] - B[1]) * rr / la];
        const Q = [B[0] + (C[0] - B[0]) * rr / lc, B[1] + (C[1] - B[1]) * rr / lc];
        for (let k = 0; k <= 6; k++) {
            const t = k / 6, u = 1 - t;
            out.push([
                u * u * P[0] + 2 * u * t * B[0] + t * t * Q[0],
                u * u * P[1] + 2 * u * t * B[1] + t * t * Q[1],
            ]);
        }
    }
    out.push(path[path.length - 1]);
    return out;
}

function laneGlyphSpec(dir, hasStraight, stemX, isMulti) {
    const d = String(dir || '');
    const mir = laneDirSide(d);
    const sx = typeof stemX === 'number' ? stemX : 0;
    const multi = typeof isMulti === 'boolean' ? isMulti : Boolean(hasStraight);
    if (/UTURN|U_TURN/.test(d)) {
        if (!multi) {
            // Full-height standalone U-turn with wide open hairpin channel
            const p = [[12, 35], [12, -14]];
            for (let i = 1; i <= 8; i++) {
                const a = i * Math.PI / 8;
                p.push([12 * Math.cos(a), -14 - 12 * Math.sin(a)]);
            }
            p.push([-12, 16]);
            return { path: p, mir: -mir, head: 0.80, round: 0, widthScale: 0.84 };
        }
        const localSx = sx * mir;
        const p = [[localSx, 35], [localSx, -10]];
        for (let i = 1; i <= 8; i++) {
            const a = Math.PI - i * Math.PI / 8;
            p.push([localSx + 10 + 10 * Math.cos(a), -10 - 10 * Math.sin(a)]);
        }
        p.push([localSx + 20, 15]);
        return { path: p, mir, head: 0.72, round: 0, widthScale: 0.78 };
    }
    const deg = laneTurnDeg(d);
    if (deg === 0) {
        return multi
            ? { path: [[sx, 35], [sx, -37]], mir: 1, head: 0.92, round: 0, widthScale: 0.82 }
            : { path: [[sx, 35], [sx, -37]], mir: 1, head: 1.0, round: 0 };
    }
    if (!multi) {
        // Standalone turning lane: full-height stem + rounded bend so turning lanes match straight height
        if (deg === 90) return { path: [[-8, 35], [-8, -15], [25, -15]], mir, head: 0.96, round: 9 };
        if (deg === 45) return { path: [[-4, 35], [-4, -1], [24, -31]], mir, head: 0.96, round: 9 };
        return { path: [[-10, 35], [-10, -16], [23, 17]], mir, head: 0.92, round: 9 };
    }
    // Multi-direction combo lane (straight + turn OR left + right): share ONE stem so arrows never cross or fuse
    const localSx = sx * mir;
    if (deg === 90) {
        const by = hasStraight ? 3 : -4;
        return { path: [[localSx, 35], [localSx, by], [hasStraight ? 27 : 26, by]], mir, head: 0.76, round: 6, widthScale: 0.78 };
    }
    if (deg === 45) {
        const by = hasStraight ? 7 : -2;
        return { path: [[localSx, 35], [localSx, by], [26, hasStraight ? -18 : -28]], mir, head: 0.78, round: 6, widthScale: 0.78 };
    }
    return { path: [[localSx, 35], [localSx, -2], [24, 21]], mir, head: 0.76, round: 6, widthScale: 0.78 };
}

function drawLaneArrowPath(cv, path, X, Y, s, W, col, headScale) {
    const p = path.slice();
    const a = p[p.length - 2];
    const b = p[p.length - 1];
    const ax = X(a), ay = Y(a), bx = X(b), by = Y(b);
    const l = Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay)) || 1;
    const ux = (bx - ax) / l;
    const uy = (by - ay) / l;
    const hs = headScale || 1;
    const L = 21 * s * hs;
    const HW = 15.2 * s * hs;
    const back = Math.min(L * 0.72, l * 0.88) / l;
    p[p.length - 1] = [b[0] + (a[0] - b[0]) * back, b[1] + (a[1] - b[1]) * back];
    if (cv.stroke) {
        cv.stroke(p.map((pt) => [X(pt), Y(pt)]), W, col);
    } else {
        for (let i = 1; i < p.length; i++) cv.line(X(p[i - 1]), Y(p[i - 1]), X(p[i]), Y(p[i]), W, col);
    }
    const qx = bx - ux * L;
    const qy = by - uy * L;
    cv.triangle([[bx, by], [qx - uy * HW, qy + ux * HW], [qx + uy * HW, qy - ux * HW]], col);
}

const SPECIAL_LANE_BADGES = ['HOV', 'BUS', 'SCOOTER', 'BIKE', 'TOLL_ETC', 'TOLL_CASH', 'TOLL_ETC_CASH'];

function hasSpecialLaneBadge(info) {
    return Boolean(info && SPECIAL_LANE_BADGES.indexOf(info) >= 0);
}

function drawHovDiamond(cv, cx, cy, rx, ry, strokeW, col) {
    const pts = [
        [cx, cy - ry],
        [cx + rx, cy],
        [cx, cy + ry],
        [cx - rx, cy],
        [cx, cy - ry],
    ];
    if (cv.stroke) {
        cv.stroke(pts, strokeW, col);
    } else {
        cv.polyline(pts, strokeW, col);
    }
}

/**
 * Universal front-view bus pictogram (Vienna Convention Sign 5.14 style — language-neutral
 * across US, Europe, China, and Russia).
 */
function drawBusBadge(cv, cx, cy, s, col) {
    const bw = Math.max(8, Math.round(18 * s));
    const bh = Math.max(9, Math.round(20 * s));
    const x0 = Math.round(cx - bw / 2);
    const y0 = Math.round(cy - bh / 2);
    const r = Math.max(1.8, 3.0 * s);
    const sw = Math.max(1.4, 2.2 * s);
    cv.strokeRoundRect(x0, y0, bw, bh - Math.max(1, Math.round(2 * s)), r, sw, col);
    // Windshield divider bar across upper half
    const glassY = Math.round(y0 + bh * 0.48);
    cv.fillRect(x0 + 1, glassY, Math.max(2, bw - 2), Math.max(1, Math.round(1.6 * s)), col);
    // Twin headlights in lower grille band
    const lampR = Math.max(1.0, 1.5 * s);
    const lampY = Math.round(y0 + bh * 0.69);
    cv.circle(x0 + Math.max(2.5, bw * 0.27), lampY, lampR, col);
    cv.circle(x0 + bw - Math.max(2.5, bw * 0.27), lampY, lampR, col);
    // Tiny tire stubs under chassis
    const wheelW = Math.max(2, Math.round(3.0 * s));
    const wheelH = Math.max(2, Math.round(2.8 * s));
    const wheelY = y0 + bh - Math.max(1, Math.round(2 * s));
    cv.fillRect(x0 + Math.max(1, Math.round(2.0 * s)), wheelY, wheelW, wheelH, col);
    cv.fillRect(x0 + bw - Math.max(1, Math.round(2.0 * s)) - wheelW, wheelY, wheelW, wheelH, col);
}

/**
 * Universal minimalist bicycle / two-wheeler pictogram (Europe, China, US, Russia).
 */
function drawBikeBadge(cv, cx, cy, s, col) {
    const wr = Math.max(2.4, 4.4 * s);
    const dx = Math.max(4.5, 7.6 * s);
    const wy = cy + Math.max(1.5, 3.2 * s);
    const sw = Math.max(1.3, 2.0 * s);
    // Two wheels (drawn as 8-gon rings for crisp Canvas rendering)
    const wheelRing = (wx) => {
        const pts = [];
        for (let k = 0; k <= 8; k++) {
            const a = (k / 8) * Math.PI * 2;
            pts.push([wx + Math.cos(a) * wr, wy + Math.sin(a) * wr]);
        }
        cv.polyline(pts, sw, col);
    };
    wheelRing(cx - dx);
    wheelRing(cx + dx);
    // Compact frame + handlebar
    const topY = cy - Math.max(3.0, 5.2 * s);
    cv.line(cx - dx, wy, cx - dx * 0.25, topY + 1.5 * s, sw, col);
    cv.line(cx - dx * 0.25, topY + 1.5 * s, cx + dx * 0.55, topY + 1.5 * s, sw, col);
    cv.line(cx + dx * 0.55, topY + 1.5 * s, cx + dx, wy, sw, col);
    cv.line(cx + dx * 0.45, topY - 1.2 * s, cx + dx * 0.85, topY - 1.2 * s, sw, col);
}

function clearCircleAlpha(cv, cx, cy, r) {
    const x0 = Math.max(0, Math.floor(cx - r - 1));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + r + 1));
    const y0 = Math.max(0, Math.floor(cy - r - 1));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + r + 1));
    const r2 = r * r;
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            const dx = x + 0.5 - cx;
            const dy = y + 0.5 - cy;
            if (dx * dx + dy * dy <= r2) {
                const o = (y * cv.w + x) * 4;
                cv.d[o] = 0;
                cv.d[o + 1] = 0;
                cv.d[o + 2] = 0;
                cv.d[o + 3] = 0;
            }
        }
    }
}

/**
 * Currency-neutral toll lane pictograms built around a raised toll-gate boom barrier:
 *   - TOLL_ETC: toll booth post + raised barrier arm with downward transponder waves (inverted Wi-Fi)
 *   - TOLL_CASH: toll booth post + raised barrier arm with paper banknote and overlapping coin
 *   - TOLL_ETC_CASH: toll booth post + raised barrier arm with downward wave above banknote + coin
 */
function drawTollBadge(cv, kind, cx, cy, s, col) {
    const sw = Math.max(1.35, 2.05 * s);
    const drawDownWave = (wx, wy, r, w) => {
        const pts = [];
        for (let k = 0; k <= 8; k++) {
            const a = Math.PI * 0.23 + (k / 8) * Math.PI * 0.54;
            pts.push([wx + Math.cos(a) * r, wy + Math.sin(a) * r]);
        }
        cv.polyline(pts, w, col);
    };
    const drawCashBillCoin = (bxCenter, byCenter, bs) => {
        const bsw = Math.max(1.25, 1.95 * bs);
        const bw = Math.max(8, Math.round(16.5 * bs));
        const bh = Math.max(5, Math.round(10.5 * bs));
        const bx = Math.round(bxCenter - bw * 0.62);
        const by = Math.round(byCenter - bh * 0.62);
        // Paper banknote outline + center denomination medallion
        cv.strokeRoundRect(bx, by, bw, bh, Math.max(1, 1.5 * bs), bsw, col);
        cv.circle(bx + bw * 0.44, by + bh * 0.50, Math.max(1.2, 2.0 * bs), col);
        // Overlapping round coin at bottom-right with transparent knockout ring
        const cr = Math.max(2.6, 4.4 * bs);
        const coinX = bxCenter + 6.8 * bs;
        const coinY = byCenter + 3.5 * bs;
        clearCircleAlpha(cv, coinX, coinY, cr + Math.max(1.0, 1.5 * bs));
        cv.circle(coinX, coinY, cr, col);
        clearCircleAlpha(cv, coinX, coinY, Math.max(0.85, cr * 0.38));
    };

    // Shared toll gate: left booth pedestal + raised diagonal boom barrier arm across top
    const px = cx - 11.2 * s;
    const armY0 = cy - 4.4 * s;
    const armY1 = cy - 12.2 * s;
    const armX1 = cx + 11.8 * s;
    const postW = Math.max(2.6, Math.round(4.2 * s));
    const postH = Math.max(6, Math.round(15.5 * s));
    cv.fillRect(Math.round(px - postW / 2), Math.round(armY0 - 1.2 * s), postW, postH, col);
    cv.line(px + 0.6 * s, armY0, armX1, armY1, Math.max(1.7, 2.7 * s), col);
    cv.circle(px + 0.2 * s, armY0, Math.max(1.4, 2.1 * s), col);

    if (kind === 'TOLL_ETC') {
        // Downward-beaming transponder waves (inverted Wi-Fi) under the raised barrier arm
        const ex = cx + 2.8 * s;
        const ey = cy - 5.2 * s;
        cv.circle(ex, ey + 1.2 * s, Math.max(1.3, 2.0 * s), col);
        drawDownWave(ex, ey, Math.max(4.4, 6.8 * s), sw);
        drawDownWave(ex, ey, Math.max(7.6, 11.8 * s), sw);
        return;
    }
    if (kind === 'TOLL_CASH') {
        drawCashBillCoin(cx + 3.2 * s, cy + 3.8 * s, s * 0.86);
        return;
    }
    // TOLL_ETC_CASH: downward transponder wave under the raised arm + paper bill & coin below
    const ex = cx + 4.2 * s;
    const ey = cy - 7.3 * s;
    cv.circle(ex, ey + 0.8 * s, Math.max(1.0, 1.45 * s), col);
    drawDownWave(ex, ey, Math.max(3.8, 5.9 * s), Math.max(1.2, 1.7 * s));
    drawCashBillCoin(cx + 3.2 * s, cy + 5.7 * s, s * 0.72);
}

function drawSpecialLaneBadge(cv, info, cx, cy, s, col, compact) {
    if (!hasSpecialLaneBadge(info)) return;
    if (info === 'HOV') {
        const k = compact ? 0.84 : 1.0;
        const rx = Math.max(3.2, 9.6 * s * k);
        const ry = Math.max(4.8, 14.4 * s * k);
        const sw = Math.max(1.6, 3.2 * s * (compact ? 0.92 : 1.0));
        drawHovDiamond(cv, cx, cy, rx, ry, sw, col);
        return;
    }
    const bs = s * (compact ? 0.86 : 1.0);
    if (info === 'BUS') {
        drawBusBadge(cv, cx, cy, bs, col);
    } else if (info === 'BIKE' || info === 'SCOOTER') {
        drawBikeBadge(cv, cx, cy, bs, col);
    } else {
        drawTollBadge(cv, info, cx, cy, bs, col);
    }
}

/**
 * Bold, full-height BMW-style HUD lane arrow renderer:
 *   - Thicker strokes (`W = 12.8 * s`) so straight & turning lanes stay crisp on windshield glass
 *   - Full-height turning stems (`y = +35 -> -15`) on standalone turn lanes and elevated branches on combo lanes
 *   - Special lanes (HOV diamond, Bus, Toll, Bike/Scooter):
 *       * Straight-only lanes use a shorter upper arrow with the badge cleanly centered below
 *       * One-sided 90° / 45° turn & combo lanes tuck the badge cleanly on the turning side beside the stem & below the turn arm
 *       * Hard turns / U-turns / two-sided combos place a compact badge centered directly below a lifted arrow
 */
function drawBoldLaneArrows(cv, lane, cx, cy, cellW, cellH, col, dim) {
    const s = Math.min(cellH / 78, cellW / 60);
    const W = Math.max(2.6, 12.8 * s);
    if (lane.info === 'ELLIPSIS') {
        const dr = Math.max(1.8, 3.2 * s);
        [-12, 0, 12].forEach((dx) => cv.circle(cx + dx * s, cy, dr, dim));
        return;
    }
    const follows = lane.follows || (lane.follow && lane.follow !== 'NONE' ? [lane.follow] : []);
    const others = Array.isArray(lane.others) ? lane.others : [];
    const blocked = lane.info === 'BLOCKED';
    const hasBadge = hasSpecialLaneBadge(lane.info);
    const allDirs = others.concat(follows);
    const hasArrows = allDirs.some((d) => d && d !== 'NONE' && LANE_TURN_DIRECTIONS.indexOf(d) >= 0);

    if (hasBadge && !hasArrows) {
        const bCol = lane.hi && !blocked ? col : dim;
        if (lane.info === 'HOV') {
            drawHovDiamond(cv, cx, cy, Math.max(3.8, 11.2 * s), Math.max(5.6, 17.0 * s), Math.max(1.8, 3.8 * s), bCol);
        } else {
            drawSpecialLaneBadge(cv, lane.info, cx, cy, s * 1.16, bCol, false);
        }
        return;
    }

    const isMulti = allDirs.length > 1;
    const hasStraight = allDirs.some((d) => d === 'STRAIGHT_ON');
    const hasLeft = allDirs.some((d) => /LEFT/.test(String(d || '')));
    const hasRight = allDirs.some((d) => /RIGHT/.test(String(d || '')));
    const hasHardOrU = allDirs.some((d) => /HARD|SHARP|UTURN|U_TURN/.test(String(d || '')));
    const oneSideTurn = (hasLeft !== hasRight) && !hasHardOrU;
    const turnMir = hasRight ? 1 : -1;

    // Choose special-lane badge placement:
    //   - 'below_short': straight-only lane -> much shorter upper arrow (y=-37..-2), badge centered below (y=+21)
    //   - 'tuck_side':   90°/45° one-sided turn or combo -> badge tucked on turning side beside stem & below turn arm
    //   - 'below_turn':  hard turn / U-turn / split two-sided turn -> compact lifted arrow, badge centered below (y=+23)
    let badgeMode = 'none';
    if (hasBadge) {
        if (hasStraight && !hasLeft && !hasRight) {
            badgeMode = 'below_short';
        } else if (oneSideTurn) {
            badgeMode = 'tuck_side';
        } else {
            badgeMode = 'below_turn';
        }
    }

    // Shift shared stem away from a one-sided combo turn (or away from a tucked side badge)
    let stemX = hasStraight ? (hasRight && !hasLeft ? -9 : (hasLeft && !hasRight ? 9 : 0)) : 0;
    if (badgeMode === 'tuck_side' && hasStraight) {
        stemX = -9 * turnMir;
    }

    const one = (d, c) => {
        if (!d || d === 'NONE' || LANE_TURN_DIRECTIONS.indexOf(d) < 0) return;
        let g = laneGlyphSpec(d, hasStraight, stemX, isMulti);
        let arrowW = W * (g.widthScale || 1);
        let arrowHead = g.head || 1;
        let yScale = 1;
        let yShift = 0;

        if (badgeMode === 'below_short' && d === 'STRAIGHT_ON') {
            // Much shorter straight arrow in upper half leaving clean open space below for badge
            g = { path: [[0, -1], [0, -37]], mir: 1, head: 0.88, round: 0 };
            arrowW = W * 0.90;
            arrowHead = g.head;
        } else if (badgeMode === 'tuck_side') {
            const deg = laneTurnDeg(d);
            if (!hasStraight) {
                // Push stem slightly opposite the turn side so the tucked badge has a generous pocket below the turn arm
                if (deg === 90) {
                    g = { path: [[-13, 35], [-13, -17], [24, -17]], mir: g.mir, head: 0.90, round: 8 };
                } else if (deg === 45) {
                    g = { path: [[-11, 35], [-11, -7], [23, -34]], mir: g.mir, head: 0.90, round: 8 };
                }
                arrowW = W * 0.90;
                arrowHead = g.head;
            } else if (deg === 90) {
                // Raise combo horizontal arm slightly so badge sits comfortably underneath it
                const localSx = stemX * g.mir;
                g = { path: [[localSx, 35], [localSx, -6], [26, -6]], mir: g.mir, head: 0.78, round: 6 };
                arrowW = W * 0.88;
                arrowHead = g.head;
            } else if (deg === 45) {
                const localSx = stemX * g.mir;
                g = { path: [[localSx, 35], [localSx, -2], [25, -26]], mir: g.mir, head: 0.80, round: 6 };
                arrowW = W * 0.88;
                arrowHead = g.head;
            } else if (deg === 0) {
                arrowW = W * 0.88;
            }
        } else if (badgeMode === 'below_turn') {
            // Compress & lift hard/U-turn/two-sided arrows into upper 62% so badge sits cleanly below
            yScale = 0.62;
            yShift = -13;
            arrowW = W * 0.84;
            arrowHead = (g.head || 1) * 0.84;
        }

        const X = (p) => cx + p[0] * g.mir * s;
        const Y = (p) => cy + (p[1] * yScale + yShift) * s;
        const pts = g.round ? roundLanePath(g.path, g.round, 15 * arrowHead) : g.path;
        drawLaneArrowPath(cv, pts, X, Y, s, arrowW, c, arrowHead);
    };

    others.forEach((d) => one(d, dim));
    follows.forEach((d) => one(d, lane.hi && !blocked ? col : dim));

    if (hasBadge && !blocked) {
        const bCol = lane.hi ? col : dim;
        if (badgeMode === 'below_short') {
            drawSpecialLaneBadge(cv, lane.info, cx, cy + 21 * s, s, bCol, false);
        } else if (badgeMode === 'tuck_side') {
            const bx = cx + 11.5 * turnMir * s;
            const by = cy + (hasStraight ? 20 : 17.5) * s;
            drawSpecialLaneBadge(cv, lane.info, bx, by, s, bCol, true);
        } else if (badgeMode === 'below_turn') {
            drawSpecialLaneBadge(cv, lane.info, cx, cy + 23.5 * s, s, bCol, true);
        }
    }

    if (blocked) {
        const r = 13 * s;
        const xw = Math.max(2.4, 4.4 * s);
        cv.line(cx - r, cy - r, cx + r, cy + r, xw, dim);
        cv.line(cx - r, cy + r, cx + r, cy - r, xw, dim);
    }
}

function foldAscii(s) {
    let t = String(s || '')
        .replace(/[\u0000-\u001f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff\x7f]/g, '')
        .replace(/[\s\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, ' ');
    try { t = t.normalize('NFD'); } catch (e) { /* ignore */ }
    const lig = { '\u00df': 'ss', '\u1e9e': 'SS', '\u00e6': 'ae', '\u00c6': 'AE', '\u00f8': 'o', '\u00d8': 'O', '\u0153': 'oe', '\u0152': 'OE', '\u0142': 'l', '\u0141': 'L', '\u0111': 'd', '\u0110': 'D', '\u0131': 'i' };
    t = t.replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[^\x20-\x7e]/g, (ch) => lig[ch] || '');
    return t.replace(/\s+/g, ' ').trim();
}

function prepareHudText(s) {
    let t = String(s || '')
        .replace(/[\u0000-\u001f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff\x7f]/g, '')
        .replace(/[\s\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, ' ');
    try { t = t.normalize('NFC'); } catch (e) { /* ignore */ }
    const lig = {
        '\u00df': 'ss', '\u1e9e': 'SS', '\u00e6': 'ae', '\u00c6': 'AE',
        '\u00f8': 'o', '\u00d8': 'O', '\u0153': 'oe', '\u0152': 'OE',
        '\u0142': 'l', '\u0141': 'L', '\u0111': 'd', '\u0110': 'D', '\u0131': 'i',
        '\uff08': '(', '\uff09': ')', '\uff1a': ':', '\uff01': '!', '\uff1f': '?', '\uff5e': '~',
        '\uff0c': ',', '\u3001': '/', '\u3002': '.',
    };
    t = t.replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[^\x20-\x7e\u00a1-\u00ff\u2e80-\ufaff\uac00-\ud7af]/g, (ch) => lig[ch] || '');
    return t.replace(/\s+/g, ' ').trim();
}

function fitAscii(cv, s, size, w, opts) {
    if (cv.textWidth(s, size, opts) <= w) return s;
    let n = s.length;
    while (n > 1 && cv.textWidth(s.slice(0, n) + '...', size, opts) > w) n--;
    return n > 1 ? s.slice(0, n).trim() + '...' : '';
}

function wrapAscii(cv, s, size, w, opts, lines) {
    const words = String(s || '').split(/\s+/).filter(Boolean);
    const out = [];
    let cur = '';
    const width = (t) => cv.textWidth(t, size, opts);
    while (words.length && out.length < lines) {
        const word = words[0];
        const next = cur ? (cur + ' ' + word) : word;
        if (width(next) <= w) { cur = next; words.shift(); continue; }
        if (cur) { out.push(cur); cur = ''; continue; }
        let n = word.length;
        while (n > 1 && width(word.slice(0, n)) > w) n--;
        out.push(word.slice(0, n));
        words[0] = word.slice(n);
    }
    if (cur && out.length < lines) out.push(cur);
    else if (cur) words.unshift(cur);
    if (words.length && out.length) {
        out[out.length - 1] = fitAscii(cv, out[out.length - 1] + ' ' + words.join(' '), size, w, opts);
    }
    return out;
}

function scaleAlpha(rgba, a) {
    const k = Math.max(0, Math.min(1, a));
    return [rgba[0], rgba[1], rgba[2], Math.round((rgba[3] !== undefined ? rgba[3] : 255) * k)];
}

function windowLanes(L) {
    if (!L || !Array.isArray(L.lanes)) {
        return { lanes: [], rec: null, carPos: null, markers: [], cutL: false, cutR: false };
    }
    const n = L.lanes.length;
    const validIdx = (idx) => (isNum(idx) && idx >= 0 && idx < n) ? Math.floor(idx) : null;
    const carPos = validIdx(L.carPos);
    const rec = validIdx(L.rec);
    if (n <= LANES_MAX) {
        return { lanes: L.lanes, rec, carPos, markers: L.markers || [], cutL: false, cutR: false };
    }
    const hi = [];
    for (let i = 0; i < n; i++) if (L.lanes[i] && L.lanes[i].hi) hi.push(i);
    let mid;
    if (hi.length && hi[hi.length - 1] - hi[0] < LANES_MAX) {
        if (carPos !== null) {
            const lo = Math.min(hi[0], carPos);
            const hiMax = Math.max(hi[hi.length - 1], carPos);
            mid = (hiMax - lo < LANES_MAX) ? ((lo + hiMax) / 2) : ((hi[0] + hi[hi.length - 1]) / 2);
        } else {
            mid = (hi[0] + hi[hi.length - 1]) / 2;
        }
    } else if (carPos !== null) {
        mid = carPos;
    } else if (rec !== null) {
        mid = hi.length ? hi.reduce((b, i) => (Math.abs(i - rec) < Math.abs(b - rec) ? i : b), hi[0]) : rec;
    } else {
        mid = hi.length ? hi[0] : (n - 1) / 2;
    }
    const from = Math.max(0, Math.min(n - LANES_MAX, Math.round(mid - (LANES_MAX - 1) / 2)));
    const winCar = (carPos !== null && carPos >= from && carPos < from + LANES_MAX) ? (carPos - from) : null;
    const winRec = (rec !== null && rec >= from && rec < from + LANES_MAX) ? (rec - from) : null;
    return {
        lanes: L.lanes.slice(from, from + LANES_MAX),
        rec: winRec,
        carPos: winCar,
        markers: (L.markers || []).slice(from, from + LANES_MAX + 1),
        cutL: from > 0,
        cutR: from + LANES_MAX < n,
    };
}

function drawEgoLaneChevron(cv, cx, topY, cellW, col, alpha) {
    const hw = Math.max(5.5, Math.min(9.5, cellW * 0.27));
    const h = 9;
    const notchY = topY + h - 2.6;
    const botY = topY + h;
    const outCol = scaleAlpha(OUTLINE, alpha);
    const fillCol = scaleAlpha(col, alpha);
    cv.triangle([[cx, topY - 1.5], [cx + hw + 1.5, botY + 1], [cx, notchY + 1.2]], outCol);
    cv.triangle([[cx, topY - 1.5], [cx, notchY + 1.2], [cx - hw - 1.5, botY + 1]], outCol);
    cv.triangle([[cx, topY], [cx + hw, botY], [cx, notchY]], fillCol);
    cv.triangle([[cx, topY], [cx, notchY], [cx - hw, botY]], fillCol);
}

/**
 * Flexible single-tier lane row renderer supporting both foreground primary rows,
 * compact tucked upper rows (`isBack`), and continuous promotion animation interpolation.
 */
function drawLaneRow(cv, L, cx, cy, col, dim, accent, opts) {
    if (!L || !L.lanes || !L.lanes.length) return 0;
    const o = opts || {};
    const win = windowLanes(L);
    const n = Math.min(win.lanes.length, LANES_MAX);
    const maxW = typeof o.maxW === 'number' ? o.maxW : (cv.w - 16);
    const cellMaxW = typeof o.cellMaxW === 'number' ? o.cellMaxW : LANE_W;
    const w = Math.min(cellMaxW, maxW / Math.max(1, n));
    const h = typeof o.h === 'number' ? o.h : LANE_H;
    const alpha = typeof o.alpha === 'number' ? o.alpha : 1;
    if (alpha <= 0.02) return 0;

    const totalW = n * w;
    const x = Math.round(cx - totalW / 2);
    const y0 = cy - h / 2;
    const lineW = o.isBack ? 1.5 : Math.max(1.6, 2 * (h / LANE_H));

    const cCol = scaleAlpha(col, alpha);
    const cDim = scaleAlpha(dim, alpha * (o.isBack ? 0.82 : 1));
    const carAlpha = typeof o.underlineAlpha === 'number' ? o.underlineAlpha : (o.isBack ? 0 : 1);

    // Subtle top framing hairline on tucked upper tier (mirrors BMW's rear stacked lane card)
    if (o.isBack) {
        cv.fillRect(Math.round(x + 2), Math.round(y0 - 2), Math.max(4, Math.round(totalW - 4)), 1, scaleAlpha(dim, alpha * 0.45));
    }

    for (let i = 0; i <= n; i++) {
        const mk = win.markers && win.markers[i];
        const lx = x + i * w;
        if (mk === 'SOLID') {
            cv.line(lx, y0, lx, y0 + h, lineW, cDim);
        } else {
            const segs = h < 34 ? 2 : 3;
            for (let j = 0; j < segs; j++) {
                const segTop = y0 + (j * h) / segs + 2;
                const segBot = Math.min(y0 + h, segTop + h / (segs * 2));
                cv.line(lx, segTop, lx, segBot, lineW, cDim);
            }
        }
    }

    for (let i = 0; i < n; i++) {
        const ln = win.lanes[i];
        const lcx = x + (i + 0.5) * w;
        drawBoldLaneArrows(cv, ln, lcx, cy, w, h, cCol, cDim);
    }

    // Stock BMW ego-lane indicator: solid blue upward chevron beneath the lane currently occupied by the vehicle
    if (!o.isBack && carAlpha > 0.05 && isNum(win.carPos) && win.carPos >= 0 && win.carPos < n) {
        const egoCx = x + (win.carPos + 0.5) * w;
        drawEgoLaneChevron(cv, egoCx, Math.round(y0 + h + 2), w, accent || ACCENT_BLUE, alpha * carAlpha);
    }

    const dotR = o.isBack ? 1.5 : 2;
    if (win.cutL) { cv.circle(x - 5, cy - 4, dotR, cDim); cv.circle(x - 5, cy + 4, dotR, cDim); }
    if (win.cutR) { cv.circle(x + totalW + 5, cy - 4, dotR, cDim); cv.circle(x + totalW + 5, cy + 4, dotR, cDim); }
    return totalW;
}

function drawLanes(cv, L, x, cy, w, col, dim, accent) {
    if (!L || !L.lanes || !L.lanes.length) return 0;
    const n = Math.min(laneWindow(L).lanes.length, LANES_MAX);
    return drawLaneRow(cv, L, x + (n * w) / 2, cy, col, dim, accent, {
        maxW: n * w,
        cellMaxW: w,
        h: LANE_H,
        alpha: 1,
        underlineAlpha: 1,
    });
}

const DOPTS = { font: 'bold', literal: true };
const UOPTS = { font: 'bold', literal: true };
const ROPTS = { font: 'bold', literal: true };
const COPTS = { font: 'bold', align: 'center', literal: true };
const OUTLINE = [2, 6, 12, 238];
const ACCENT_BLUE = [56, 199, 255, 255];
const SOFT_BLUE = [158, 197, 235, 255];
const EXIT_GREEN = [21, 128, 61, 255];
const EXIT_BORDER = [220, 252, 231, 245];
const SHIELD_RED = [214, 40, 40, 255];
const SHIELD_BLUE = [29, 78, 216, 255];
const SHIELD_GREEN = [21, 128, 61, 255];
const SHIELD_WHITE = [244, 247, 251, 255];
const SHIELD_INK = [15, 23, 42, 255];
const ALERT_AMBER = [255, 179, 71, 255];
const ALERT_RED = [239, 68, 68, 255];
const ALERT_BG = [14, 18, 26, 232];
const ALERT_INK = [246, 249, 253, 255];

function textOutline(cv, str, x, y, size, col, opts) {
    const r = size >= 26 ? 2 : 1;
    cv.text(str, x - r, y, size, OUTLINE, opts);
    cv.text(str, x + r, y, size, OUTLINE, opts);
    cv.text(str, x, y - r, size, OUTLINE, opts);
    cv.text(str, x, y + r, size, OUTLINE, opts);
    cv.text(str, x - 1, y - 1, size, OUTLINE, opts);
    cv.text(str, x + 1, y - 1, size, OUTLINE, opts);
    cv.text(str, x - 1, y + 1, size, OUTLINE, opts);
    cv.text(str, x + 1, y + 1, size, OUTLINE, opts);
    return cv.text(str, x, y, size, col, opts);
}

function measureExitBadge(cv, badge, fontSz) {
    const sz = fontSz || 19;
    return Math.max(32, Math.round(cv.textWidth(badge, sz, ROPTS) + 16));
}

function drawExitBadge(cv, badge, x, y, h, fontSz) {
    const sz = fontSz || 19;
    const bw = measureExitBadge(cv, badge, sz);
    cv.roundRect(x - 1, y - 1, bw + 2, h + 2, 7, OUTLINE);
    cv.roundRect(x, y, bw, h, 6, EXIT_GREEN);
    cv.strokeRoundRect(x + 1, y + 1, bw - 2, h - 2, 5, 1.5, EXIT_BORDER);
    cv.text(badge, Math.round(x + bw / 2), Math.round(y + h - 7), sz, [248, 252, 250, 255], COPTS);
    return bw;
}

function shieldFontSize(num, h) {
    const len = String(num || '').length;
    if (h <= 26) return len >= 3 ? 14 : 16;
    return len >= 3 ? 17 : 19;
}

function measureRoadShield(cv, sh, h) {
    const hh = h || 32;
    const num = foldAscii(sh && sh.num ? sh.num : '');
    if (!num) return 0;
    const sz = shieldFontSize(num, hh);
    if (sh && sh.kind === 'state') {
        const minW = hh <= 26 ? 38 : 46;
        return Math.max(minW, Math.round(cv.textWidth(num, sz, ROPTS) + 22));
    }
    const minW = hh <= 26 ? 32 : 38;
    return Math.max(minW, Math.round(cv.textWidth(num, sz, ROPTS) + 16));
}

/**
 * Scanline-filled vector shield shape helper so shields render with crisp anti-aliased silhouettes
 * (Interstate red/blue crest, US Route scalloped white shield, CA/State green spade, EU route plate).
 */
function paintShieldScanlines(cv, x, y, w, h, kind) {
    const cx = x + w / 2;
    const hwMax = w / 2;
    const d = cv.d;
    const cw = cv.w;
    const ch = cv.h;

    function halfWidthAt(t) {
        if (kind === 'interstate') {
            // Classic Interstate shield: wide crown, full sides, graceful pointed bottom
            if (t < 0.14) return hwMax * (0.86 + 0.14 * (t / 0.14));
            if (t < 0.56) return hwMax;
            const u = (t - 0.56) / 0.44;
            return hwMax * Math.max(0.08, Math.pow(1 - u * u, 0.72));
        }
        if (kind === 'us') {
            // Classic US Highway shield: slightly notched upper shoulders, rounded waist, pointed tip
            if (t < 0.14) return hwMax * (0.78 + 0.14 * (t / 0.14));
            if (t < 0.24) return hwMax * (0.92 - 0.05 * Math.sin(((t - 0.14) / 0.10) * Math.PI));
            if (t < 0.62) return hwMax;
            const u = (t - 0.62) / 0.38;
            return hwMax * Math.max(0.08, Math.pow(1 - u * u, 0.75));
        }
        // State / California spade shield: domed top, wide body, flat-rounded bottom
        if (t < 0.22) {
            const u = 1 - t / 0.22;
            return hwMax * (0.48 + 0.52 * Math.sqrt(Math.max(0, 1 - u * u)));
        }
        if (t < 0.76) return hwMax;
        const u = (t - 0.76) / 0.24;
        return hwMax * Math.max(0.45, 1 - 0.55 * u * u);
    }

    function setPx(px, py, rgba) {
        if (px < 0 || px >= cw || py < 0 || py >= ch) return;
        const o = (py * cw + px) * 4;
        d[o] = rgba[0]; d[o + 1] = rgba[1]; d[o + 2] = rgba[2]; d[o + 3] = rgba[3];
    }

    const crownH = Math.max(6, Math.round(h * 0.26));
    for (let row = -1; row <= h; row++) {
        const py = y + row;
        if (py < 0 || py >= ch) continue;
        const t = Math.max(0, Math.min(1, (row + 0.5) / h));
        const hw = halfWidthAt(t);
        const xL = Math.round(cx - hw);
        const xR = Math.round(cx + hw);

        if (row === -1 || row === h) {
            for (let px = xL; px <= xR; px++) setPx(px, py, OUTLINE);
            continue;
        }
        // 1px dark outer outline
        setPx(xL - 1, py, OUTLINE);
        setPx(xR + 1, py, OUTLINE);

        const isTopBotBorder = row <= 1 || row >= h - 2;
        const borderCol = kind === 'us' ? SHIELD_INK : SHIELD_WHITE;

        for (let px = xL; px <= xR; px++) {
            const onEdge = isTopBotBorder || px <= xL + 1 || px >= xR - 1;
            if (onEdge) {
                setPx(px, py, borderCol);
            } else if (kind === 'interstate') {
                if (row === crownH) setPx(px, py, SHIELD_WHITE);
                else setPx(px, py, row < crownH ? SHIELD_RED : SHIELD_BLUE);
            } else if (kind === 'us') {
                setPx(px, py, SHIELD_WHITE);
            } else {
                setPx(px, py, SHIELD_GREEN);
            }
        }
    }
}

function drawRoadShield(cv, sh, x, y, h) {
    const hh = h || 32;
    const num = foldAscii(sh && sh.num ? sh.num : '');
    if (!num) return 0;
    const kind = (sh && sh.kind) || 'us';
    const bw = measureRoadShield(cv, sh, hh);
    const sz = shieldFontSize(num, hh);

    if (kind === 'state') {
        // MUTCD M1-5 State Route marker: elongated white circle / stadium pill with crisp dark border & black digits
        const ph = hh - 4;
        const py = y + 2;
        const rad = Math.floor(ph / 2);
        cv.roundRect(x - 1, py - 1, bw + 2, ph + 2, rad + 1, OUTLINE);
        cv.roundRect(x, py, bw, ph, rad, SHIELD_WHITE);
        cv.strokeRoundRect(x + 1, py + 1, bw - 2, ph - 2, Math.max(2, rad - 1), 1.5, SHIELD_INK);
        cv.text(num, Math.round(x + bw / 2), Math.round(py + ph - (hh <= 26 ? 5 : 7)), sz, SHIELD_INK, COPTS);
        return bw;
    }

    if (kind === 'eu_blue' || kind === 'eu_green') {
        const fill = kind === 'eu_green' ? SHIELD_GREEN : SHIELD_BLUE;
        cv.roundRect(x - 1, y - 1, bw + 2, hh + 2, 7, OUTLINE);
        cv.roundRect(x, y, bw, hh, 6, fill);
        cv.strokeRoundRect(x + 1, y + 1, bw - 2, hh - 2, 5, 1.5, SHIELD_WHITE);
        cv.text(num, Math.round(x + bw / 2), Math.round(y + hh - (hh <= 26 ? 6 : 7)), sz, SHIELD_WHITE, COPTS);
        return bw;
    }

    paintShieldScanlines(cv, x, y, bw, hh, kind);
    const textCol = kind === 'us' ? SHIELD_INK : SHIELD_WHITE;
    const textY = kind === 'interstate'
        ? Math.round(y + hh - (hh <= 26 ? 5 : 6))
        : Math.round(y + hh - (hh <= 26 ? 6 : 8));
    cv.text(num, Math.round(x + bw / 2), textY, sz, textCol, COPTS);
    return bw;
}

function drawHudRoadBanner(cv, m) {
    cv.clear([0, 0, 0, 0]);
    if (!m) return false;
    const badge = m.exitBadge ? prepareHudText(m.exitBadge) : '';
    const shields = Array.isArray(m.shields) ? m.shields.filter((s) => s && s.num).slice(0, 2) : [];
    const road = m.road ? prepareHudText(m.road) : '';
    if (!badge && !shields.length && !road) return false;

    const col = [242, 245, 250, 255];
    const gap = 8;
    const badgeW = badge ? measureExitBadge(cv, badge, 19) : 0;
    const shieldWs = shields.map((s) => measureRoadShield(cv, s, 32));
    let prefixW = 0;
    if (badgeW) prefixW += badgeW;
    for (let i = 0; i < shieldWs.length; i++) {
        if (prefixW > 0) prefixW += gap;
        prefixW += shieldWs[i];
    }
    const textGap = (prefixW > 0 && road) ? 10 : 0;
    const maxTextW = Math.max(40, cv.w - 12 - prefixW - textGap);

    let rSz = 25;
    let rStr = road;
    if (rStr && cv.textWidth(rStr, rSz, ROPTS) > maxTextW) {
        rSz = 22;
        if (cv.textWidth(rStr, rSz, ROPTS) > maxTextW) {
            rSz = 19;
            rStr = fitAscii(cv, rStr, rSz, maxTextW, ROPTS);
        }
    }
    const textW = rStr ? cv.textWidth(rStr, rSz, ROPTS) : 0;
    const totW = prefixW + (rStr ? textGap + textW : 0);
    const navColCenter = Math.min(cv.w - 80, 412);
    const idealX = Math.round(navColCenter - totW / 2);
    let curX = Math.max(6, Math.min(cv.w - 6 - Math.round(totW), idealX));

    if (badge) {
        drawExitBadge(cv, badge, curX, 4, 30, 19);
        curX += badgeW + (shields.length || rStr ? gap : 0);
    }
    for (let i = 0; i < shields.length; i++) {
        drawRoadShield(cv, shields[i], curX, 3, 32);
        curX += shieldWs[i] + (i < shields.length - 1 ? gap : (rStr ? textGap : 0));
    }
    if (rStr) {
        const baseY = rSz >= 24 ? 28 : (rSz >= 21 ? 27 : 26);
        textOutline(cv, rStr, curX, baseY, rSz, col, ROPTS);
    }
    return true;
}

function drawHudNav(cv, m, opts) {
    cv.clear([0, 0, 0, 0]);
    if (!m) return null;
    const o = opts || {};
    const col = Array.isArray(o.color) ? [o.color[0], o.color[1], o.color[2], 255] : [242, 245, 250, 255];
    const dim = Array.isArray(o.color)
        ? [Math.round(col[0] * 0.46), Math.round(col[1] * 0.46), Math.round(col[2] * 0.46), 255]
        : [94, 122, 154, 235];
    const unitCol = Array.isArray(o.color) ? withAlpha(col, 0.85) : SOFT_BLUE;

    const midX = Math.round(cv.w / 2);
    const maxRoadW = cv.w - 12;
    const unit = prepareHudText(m.unit || '');
    const rawDist = foldAscii(m.dist || '');
    const nL = m.lanes && m.lanes.lanes ? laneWindow(m.lanes).lanes.length : 0;
    const th = m.then || null;
    const thGap = (th && isNum(th.gap)) ? gapText(th.gap, unit, m.uk) : '';

    const coAlert = o.alert || null;
    const isCoTraffic = Boolean(coAlert && coAlert.icon === 'traffic');
    const coTrafficH = isCoTraffic ? measureHudTrafficPillHeight(coAlert) : 0;
    const tallCoTraffic = coTrafficH >= 50;
    const medCoTraffic = isCoTraffic && coTrafficH >= 40 && coTrafficH < 50;
    const hideRoad = Boolean(o.hideRoad || coAlert);
    const badge = !hideRoad && m.exitBadge ? prepareHudText(m.exitBadge) : '';
    const roadS = !hideRoad && m.road ? prepareHudText(m.road) : '';
    const roadSingleSz = nL ? 22 : 24;
    const roadWrapSz = 19;
    const badgeW = badge ? measureExitBadge(cv, badge, 17) : 0;
    const line1Avail = maxRoadW - (badge ? badgeW + 8 : 0);
    const singleFits = Boolean(roadS) && cv.textWidth(roadS, roadSingleSz, ROPTS) <= line1Avail;
    const roadLines = !roadS ? [] : (singleFits ? [roadS] : wrapAscii(cv, roadS, roadWrapSz, line1Avail, ROPTS, 2));
    const hasInlineHeader = Boolean(coAlert || badge || roadLines.length > 0);
    if (coAlert) {
        const pillMaxW = cv.w - 12;
        if (isCoTraffic) {
            const pw = measureHudTrafficPillWidth(cv, coAlert, pillMaxW, o.lang);
            const px = Math.max(6, Math.round((cv.w - pw) / 2));
            drawHudTrafficPill(cv, coAlert, px, 2, { pulseDim: Boolean(o.pulseDim), maxW: pillMaxW, width: pw, lang: o.lang });
        } else {
            const pw = measureHudAlertPill(cv, coAlert, pillMaxW, o.lang);
            const px = Math.max(6, Math.round((cv.w - pw) / 2));
            drawHudAlertPill(cv, coAlert, px, 2, { pulseDim: Boolean(o.pulseDim), maxW: pillMaxW, lang: o.lang });
        }
    } else if (hasInlineHeader) {
        if (roadLines.length <= 1) {
            const txt = roadLines[0] || '';
            const tw = txt ? cv.textWidth(txt, roadSingleSz, ROPTS) : 0;
            const tot = badgeW + (badge && txt ? 8 : 0) + tw;
            let sx = Math.max(6, Math.round(midX - tot / 2));
            if (badge) { drawExitBadge(cv, badge, sx, 4, 26, 17); sx += badgeW + 8; }
            if (txt) textOutline(cv, txt, sx, 25, roadSingleSz, col, ROPTS);
        } else {
            let sx = 6;
            if (badge) { drawExitBadge(cv, badge, sx, 4, 26, 17); sx += badgeW + 8; }
            textOutline(cv, roadLines[0], sx, 21, roadWrapSz, col, ROPTS);
            textOutline(cv, roadLines[1], midX, 43, roadWrapSz, withAlpha(col, 0.92), COPTS);
        }
    }

    const botY = cv.h - 14;
    if (nL > 0) {
        const nextRow = (m.lanes && m.lanes.next && m.lanes.next.lanes && m.lanes.next.lanes.length > 0) ? m.lanes.next : null;
        const anim = (m.lanes && m.lanes.anim && typeof m.lanes.anim.t === 'number' && m.lanes.anim.t >= 0 && m.lanes.anim.t < 1)
            ? m.lanes.anim : null;
        const stackedLayout = Boolean(nextRow || anim);

        const topLaneCy = coAlert ? (tallCoTraffic ? 160 : (medCoTraffic ? 156 : 154)) : 151;
        const botLaneCy = stackedLayout ? (coAlert ? (cv.h - 32) : (cv.h - 35)) : (cv.h - 38);
        const animSingleBlend = (anim && !nextRow)
            ? (1 - Math.pow(1 - Math.max(0, Math.min(1, (anim.t - 0.15) / 0.85)), 3))
            : 0;
        const heroTop = coAlert ? (tallCoTraffic ? 60 : (medCoTraffic ? 48 : 40)) : (hasInlineHeader ? 48 : 6);
        const stackedHeroBot = topLaneCy - 18;
        const singleHeroBot = (cv.h - 38) - 30;
        const heroBot = stackedLayout
            ? Math.round(stackedHeroBot + (singleHeroBot - stackedHeroBot) * animSingleBlend)
            : singleHeroBot;
        const arrowCx = coAlert ? 56 : 62;
        const arrowCy = Math.round((heroTop + heroBot) / 2);
        const stackedScale = coAlert ? (tallCoTraffic ? 0.80 : (medCoTraffic ? 0.88 : 0.94)) : (hasInlineHeader ? 1.06 : 1.22);
        const singleScale = coAlert ? (tallCoTraffic ? 1.02 : (medCoTraffic ? 1.10 : 1.16)) : (hasInlineHeader ? 1.28 : 1.48);
        const arrowScale = stackedLayout
            ? (stackedScale + (singleScale - stackedScale) * animSingleBlend)
            : singleScale;
        drawArrow(cv, m, arrowCx, arrowCy, arrowScale, col, dim);

        const rx = coAlert ? 114 : 126;
        const rMax = cv.w - rx - 6;
        if (rawDist) {
            let dSz = stackedLayout ? (coAlert ? 40 : 44) : (coAlert ? 44 : 48);
            let uSz = stackedLayout ? (coAlert ? 20 : 22) : (coAlert ? 22 : 24);
            let uW = unit ? cv.textWidth(unit, uSz, UOPTS) : 0;
            let dW = cv.textWidth(rawDist, dSz, DOPTS);
            if (dW + (uW ? 6 + uW : 0) > rMax) {
                dSz = stackedLayout ? 36 : 40;
                uSz = stackedLayout ? 19 : 21;
                uW = unit ? cv.textWidth(unit, uSz, UOPTS) : 0;
                dW = cv.textWidth(rawDist, dSz, DOPTS);
            }
            const inlineFits = dW + (uW ? 6 + uW : 0) <= rMax;
            if (inlineFits) {
                const dy = th ? (arrowCy - 8) : (arrowCy + 14);
                const drawnW = textOutline(cv, rawDist, rx, dy, dSz, col, DOPTS);
                if (unit) textOutline(cv, unit, rx + drawnW + 6, dy - 2, uSz, unitCol, UOPTS);
            } else {
                const dFit = fitAscii(cv, rawDist, 38, rMax, DOPTS);
                const dyTop = th ? (arrowCy - 16) : (arrowCy - 2);
                textOutline(cv, dFit, rx, dyTop, 38, col, DOPTS);
                if (unit) textOutline(cv, unit, rx, dyTop + 24, 20, unitCol, UOPTS);
            }
        }

        if (th) {
            const ty = arrowCy + (stackedLayout ? 30 : 36);
            const thenW = textOutline(cv, 'then', rx, ty, stackedLayout ? 17 : 18, unitCol, ROPTS);
            const ax = rx + thenW + 20;
            drawArrow(cv, th, ax, ty - 7, 0.40, col, dim);
            if (thGap) {
                const gFit = fitAscii(cv, thGap, stackedLayout ? 17 : 18, Math.max(24, cv.w - (ax + 18) - 4), ROPTS);
                if (gFit) textOutline(cv, gFit, ax + 18, ty, stackedLayout ? 17 : 18, col, ROPTS);
            }
        }

        if (anim) {
            const t = Math.max(0, Math.min(1, anim.t));
            const slideT = Math.max(0, Math.min(1, (t - 0.15) / 0.85));
            const ease = 1 - Math.pow(1 - slideT, 3); // smooth cubic ease-out after outgoing row clears

            // 1. Outgoing lower lane row swiftly fades & drops away over first 30% so promoted row never collides
            if (anim.droppedRow && t < 0.30) {
                const dFrac = t / 0.30;
                drawLaneRow(cv, anim.droppedRow, midX, botLaneCy + 16 * dFrac, col, dim, ACCENT_BLUE, {
                    maxW: cv.w - 16,
                    cellMaxW: 38,
                    h: 44,
                    kScale: 1.28,
                    alpha: (1 - dFrac) * 0.90,
                    underlineAlpha: (1 - dFrac),
                });
            }

            // 2. If a brand-new upper tier is queued behind the promoted row, fade & tuck it in smoothly
            if (nextRow && t > 0.44) {
                const nFrac = Math.min(1, (t - 0.44) / 0.52);
                drawLaneRow(cv, nextRow, midX, topLaneCy - 8 * (1 - nFrac), col, dim, ACCENT_BLUE, {
                    maxW: 204,
                    cellMaxW: 30,
                    h: 28,
                    kScale: 0.86,
                    alpha: 0.74 * nFrac,
                    isBack: true,
                    underlineAlpha: 0,
                });
            }

            // 3. Promoted lane row glides down and enlarges from upper tucked tier into primary foreground tier
            const tgtCy = nextRow ? botLaneCy : (cv.h - 38);
            const tgtH = nextRow ? 44 : LANE_H;
            const tgtCellW = nextRow ? 38 : LANE_W;
            drawLaneRow(cv, m.lanes, midX, topLaneCy + (tgtCy - topLaneCy) * ease, col, dim, ACCENT_BLUE, {
                maxW: 204 + ((cv.w - 16) - 204) * ease,
                cellMaxW: 30 + (tgtCellW - 30) * ease,
                h: 28 + (tgtH - 28) * ease,
                alpha: 0.74 + 0.26 * ease,
                isBack: ease < 0.20,
                underlineAlpha: Math.max(0, (ease - 0.20) / 0.80),
            });
        } else if (nextRow) {
            // Two-level stacked BMW lane guidance: compact dimmer upper row tucked behind larger primary lower row
            drawLaneRow(cv, nextRow, midX, topLaneCy, col, dim, ACCENT_BLUE, {
                maxW: 204,
                cellMaxW: 30,
                h: 28,
                kScale: 0.86,
                alpha: 0.74,
                isBack: true,
                underlineAlpha: 0,
            });
            const botW = drawLaneRow(cv, m.lanes, midX, botLaneCy, col, dim, ACCENT_BLUE, {
                maxW: cv.w - 16,
                cellMaxW: 38,
                h: 44,
                kScale: 1.28,
                alpha: 1,
                underlineAlpha: 1,
            });
            // Subtle crisp horizon bar separating foreground primary tier from tucked upper tier
            if (botW > 0) {
                const sepW = Math.min(cv.w - 12, Math.round(botW + 6));
                cv.fillRect(Math.round(midX - sepW / 2), Math.round(botLaneCy - 26), sepW, 2, [110, 148, 186, 130]);
            }
        } else {
            const lw = laneW(nL, cv.w - 16);
            const lx = Math.round((cv.w - nL * lw) / 2);
            drawLanes(cv, m.lanes, lx, botLaneCy, lw, col, dim, ACCENT_BLUE);
        }
    } else {
        const heroTop = coAlert ? (tallCoTraffic ? 60 : (medCoTraffic ? 48 : 42)) : (hasInlineHeader ? 50 : 8);
        const heroBot = botY - 46;
        const heroCy = Math.round((heroTop + heroBot) / 2);
        if (th) {
            drawArrow(cv, m, 82, heroCy, coAlert ? (tallCoTraffic ? 1.10 : (medCoTraffic ? 1.18 : 1.24)) : (hasInlineHeader ? 1.38 : 1.56), col, dim);
            const tCx = 198;
            textOutline(cv, 'then', tCx, heroCy - 34, 20, unitCol, COPTS);
            drawArrow(cv, th, tCx, heroCy + 2, 0.62, col, dim);
            if (thGap) {
                const gFit = fitAscii(cv, thGap, 20, 118, ROPTS);
                if (gFit) textOutline(cv, gFit, tCx, heroCy + 46, 20, col, COPTS);
            }
        } else {
            drawArrow(cv, m, midX, heroCy, coAlert ? (tallCoTraffic ? 1.22 : (medCoTraffic ? 1.28 : 1.32)) : (hasInlineHeader ? 1.48 : 1.72), col, dim);
        }

        if (rawDist) {
            let dSz = 52, uSz = 26;
            const maxLineW = cv.w - 12;
            let uW = unit ? cv.textWidth(unit, uSz, UOPTS) : 0;
            let dStr = fitAscii(cv, rawDist, dSz, maxLineW - (uW ? 8 + uW : 0), DOPTS);
            let dW = cv.textWidth(dStr, dSz, DOPTS);
            if (dW + (uW ? 8 + uW : 0) > maxLineW) {
                dSz = 44; uSz = 23;
                uW = unit ? cv.textWidth(unit, uSz, UOPTS) : 0;
                dStr = fitAscii(cv, rawDist, dSz, maxLineW - (uW ? 7 + uW : 0), DOPTS);
                dW = cv.textWidth(dStr, dSz, DOPTS);
            }
            const totalW = dW + (uW ? 8 + uW : 0);
            const dx = Math.max(6, Math.round((cv.w - totalW) / 2));
            const drawnW = textOutline(cv, dStr, dx, botY, dSz, col, DOPTS);
            if (unit) textOutline(cv, unit, dx + drawnW + 8, botY - 2, uSz, unitCol, UOPTS);
        }
    }
    return true;
}

function shieldsKey(m) {
    if (!m || !Array.isArray(m.shields) || !m.shields.length) return '';
    return m.shields.map((s) => (s.kind || '') + ':' + (s.num || '')).join(',');
}

function hudRoadKey(m) {
    if (!m) return '';
    return (m.exitBadge || '') + '|' + shieldsKey(m) + '|' + (m.road || '');
}

function laneKeyPart(row) {
    if (!row || !Array.isArray(row.lanes) || !row.lanes.length) return '';
    return row.lanes.map((l) => (l.hi ? '*' : '') + (l.follows || [l.follow]).join('+') + '/' + (l.others || []).join('+') + '/' + l.info).join(',') +
        '|' + (row.markers || []).join(',') + '|' + row.rec + '|c' + (isNum(row.carPos) ? row.carPos : '');
}

function hudNavKey(m) {
    if (!m) return '';
    const L = m.lanes && m.lanes.lanes
        ? laneKeyPart(m.lanes) +
            (m.lanes.next ? ('^' + laneKeyPart(m.lanes.next)) : '') +
            (m.lanes.anim && typeof m.lanes.anim.t === 'number' ? ('@' + Math.round(m.lanes.anim.t * 20)) : '')
        : '';
    const T = m.then
        ? [m.then.kind, m.then.dir, m.then.geom, m.then.exit, m.then.exitAngle, m.then.side, m.then.flag, m.then.stop, gapText(m.then.gap, m.unit, m.uk)].join('/')
        : '';
    return [m.kind, m.dir, m.geom, m.exit, m.exitAngle, m.side, m.flag, m.stop, m.dist, m.unit, m.exitBadge, shieldsKey(m), m.road, L, T].join('|');
}

function drawWarningTriangle(cv, cx, cy, halfW, halfH, borderCol, inverted) {
    const pad = Math.max(3, Math.round(halfW * 0.14));
    const outer = inverted
        ? [[cx - halfW - 2, cy - halfH - 1], [cx + halfW + 2, cy - halfH - 1], [cx, cy + halfH + 3]]
        : [[cx, cy - halfH - 3], [cx + halfW + 2, cy + halfH + 1], [cx - halfW - 2, cy + halfH + 1]];
    const frame = inverted
        ? [[cx - halfW, cy - halfH], [cx + halfW, cy - halfH], [cx, cy + halfH]]
        : [[cx, cy - halfH], [cx + halfW, cy + halfH], [cx - halfW, cy + halfH]];
    const iw = Math.max(4, halfW - pad * 1.55);
    const ihTop = Math.max(4, halfH - pad * 1.6);
    const ihBot = Math.max(4, halfH - pad * 0.95);
    const inner = inverted
        ? [[cx - iw, cy - ihBot], [cx + iw, cy - ihBot], [cx, cy + ihTop]]
        : [[cx, cy - ihTop], [cx + iw, cy + ihBot], [cx - iw, cy + ihBot]];
    cv.triangle(outer, OUTLINE);
    cv.triangle(frame, borderCol);
    cv.triangle(inner, ALERT_BG);
}

/**
 * Vector road/navigation warning glyph for HUD alert cards & banners.
 * Pure Canvas primitives with crisp dark outline halos for windshield contrast.
 */
function drawHudAlertIcon(cv, icon, cx, cy, r, severity) {
    const accent = severity === 'red' ? ALERT_RED : ALERT_AMBER;
    const s = r / 42;

    if (icon === 'stop') {
        const k = r * 0.42;
        const pts = (rad) => [
            [cx - rad * 0.42, cy - rad], [cx + rad * 0.42, cy - rad],
            [cx + rad, cy - rad * 0.42], [cx + rad, cy + rad * 0.42],
            [cx + rad * 0.42, cy + rad], [cx - rad * 0.42, cy + rad],
            [cx - rad, cy + rad * 0.42], [cx - rad, cy - rad * 0.42],
        ];
        cv.convex(pts(r + 2), OUTLINE);
        cv.convex(pts(r), ALERT_RED);
        cv.convex(pts(Math.max(4, r - Math.max(2, 3.5 * s))), ALERT_INK);
        cv.convex(pts(Math.max(3, r - Math.max(4, 6.5 * s))), ALERT_RED);
        if (r >= 24) {
            textOutline(cv, 'STOP', cx, Math.round(cy + 8 * s), Math.max(12, Math.round(22 * s)), ALERT_INK, COPTS);
        } else {
            cv.fillRect(Math.round(cx - k), Math.round(cy - 2), Math.round(k * 2), 4, ALERT_INK);
        }
        return;
    }

    if (icon === 'yield') {
        drawWarningTriangle(cv, cx, cy, r * 1.05, r * 0.92, ALERT_RED, true);
        return;
    }

    if (icon === 'camera') {
        const bw = Math.round(r * 1.65);
        const bh = Math.round(r * 1.15);
        const bx = Math.round(cx - bw / 2);
        const by = Math.round(cy - bh / 2 + 4 * s);
        const topW = Math.round(bw * 0.44);
        const topH = Math.max(4, Math.round(bh * 0.28));
        cv.roundRect(Math.round(cx - topW / 2) - 1, by - topH - 1, topW + 2, topH + 3, 4, OUTLINE);
        cv.roundRect(Math.round(cx - topW / 2), by - topH, topW, topH + 2, 3, accent);
        cv.roundRect(bx - 2, by - 2, bw + 4, bh + 4, Math.max(4, Math.round(9 * s)), OUTLINE);
        cv.roundRect(bx, by, bw, bh, Math.max(3, Math.round(7 * s)), ALERT_BG);
        cv.strokeRoundRect(bx + 1, by + 1, bw - 2, bh - 2, Math.max(3, Math.round(6 * s)), Math.max(2, 3.4 * s), accent);
        const lr = Math.max(4, Math.round(bh * 0.34));
        const ly = Math.round(by + bh / 2);
        cv.circle(cx, ly, lr + Math.max(1.5, 2.5 * s), ALERT_INK);
        cv.circle(cx, ly, Math.max(2, lr - Math.max(1.5, 2.5 * s)), ALERT_BG);
        cv.circle(cx, ly, Math.max(1.5, Math.round(lr * 0.42)), accent);
        cv.circle(Math.round(bx + bw - 9 * s), Math.round(by + 9 * s), Math.max(1.5, 3 * s), ALERT_RED);
        return;
    }

    // Standard triangular European/BMW road warning sign
    const hw = r * 1.12;
    const hh = r * 0.95;
    drawWarningTriangle(cv, cx, cy, hw, hh, accent, false);
    const iy = cy + hh * 0.14;

    if (icon === 'bump') {
        // Double road-hump silhouette (uneven road / speed bump)
        const base = iy + 18 * s;
        const pts = [];
        for (let i = 0; i <= 16; i++) {
            const u = i / 16;
            const px = cx - 22 * s + u * 44 * s;
            let h = 0;
            if (u >= 0.08 && u <= 0.47) h = Math.sin(((u - 0.08) / 0.39) * Math.PI) * 13 * s;
            else if (u >= 0.53 && u <= 0.92) h = Math.sin(((u - 0.53) / 0.39) * Math.PI) * 13 * s;
            pts.push([px, base - h]);
        }
        cv.polyline(pts, Math.max(2, 4.2 * s), ALERT_INK);
        cv.fillRect(Math.round(cx - 22 * s), Math.round(base), Math.round(44 * s), Math.max(2, Math.round(3.5 * s)), ALERT_INK);
        return;
    }

    if (icon === 'curve_left' || icon === 'curve_right' || icon === 'curve_s') {
        const mir = icon === 'curve_left' ? -1 : 1;
        const p = icon === 'curve_s'
            ? [
                [cx - 7 * s, iy + 22 * s],
                [cx - 7 * s, iy + 8 * s],
                [cx + 6 * s, iy - 1 * s],
                [cx + 6 * s, iy - 12 * s],
            ]
            : [
                [cx - 6 * mir * s, iy + 22 * s],
                [cx - 6 * mir * s, iy - 3 * s],
                [cx + 10 * mir * s, iy - 12 * s],
            ];
        cv.polyline(p, Math.max(2, 5.0 * s), ALERT_INK);
        const tip = p[p.length - 1];
        const prev = p[p.length - 2];
        const dx = tip[0] - prev[0];
        const dy = tip[1] - prev[1];
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / len, uy = dy / len;
        const hl = 9.5 * s, hwA = 7.2 * s;
        cv.triangle([
            [tip[0] + ux * 3.5 * s, tip[1] + uy * 3.5 * s],
            [tip[0] - ux * hl - uy * hwA, tip[1] - uy * hl + ux * hwA],
            [tip[0] - ux * hl + uy * hwA, tip[1] - uy * hl - ux * hwA],
        ], ALERT_INK);
        return;
    }

    if (icon === 'rail') {
        const k = 12 * s;
        const sw = Math.max(2, 4.5 * s);
        cv.line(cx - k, iy - k * 0.65 + 7 * s, cx + k, iy + k * 0.65 + 7 * s, sw, ALERT_INK);
        cv.line(cx + k, iy - k * 0.65 + 7 * s, cx - k, iy + k * 0.65 + 7 * s, sw, ALERT_INK);
        return;
    }

    if (icon === 'school' || icon === 'pedestrian') {
        // Simplified crisp pedestrian / school-crossing figure
        cv.circle(cx, iy - 11 * s, Math.max(2, 4.5 * s), ALERT_INK);
        const sw = Math.max(1.8, 3.8 * s);
        cv.line(cx, iy - 6 * s, cx, iy + 9 * s, sw, ALERT_INK);
        cv.line(cx - 9 * s, iy + 1 * s, cx + 9 * s, iy - 1 * s, sw, ALERT_INK);
        cv.line(cx, iy + 9 * s, cx - 8 * s, iy + 21 * s, sw, ALERT_INK);
        cv.line(cx, iy + 9 * s, cx + 8 * s, iy + 21 * s, sw, ALERT_INK);
        return;
    }

    if (icon === 'slippery') {
        // Compact car top + twin wavy skid marks
        cv.roundRect(Math.round(cx - 12 * s), Math.round(iy - 11 * s), Math.round(24 * s), Math.round(12 * s), Math.max(2, Math.round(3 * s)), ALERT_INK);
        const sw = Math.max(1.6, 3.2 * s);
        cv.polyline([[cx - 7 * s, iy + 4 * s], [cx - 11 * s, iy + 11 * s], [cx - 5 * s, iy + 17 * s], [cx - 9 * s, iy + 23 * s]], sw, ALERT_INK);
        cv.polyline([[cx + 7 * s, iy + 4 * s], [cx + 3 * s, iy + 11 * s], [cx + 9 * s, iy + 17 * s], [cx + 5 * s, iy + 23 * s]], sw, ALERT_INK);
        return;
    }

    if (icon === 'roadwork') {
        // Roadwork cone silhouette
        cv.triangle([[cx, iy - 14 * s], [cx + 12 * s, iy + 18 * s], [cx - 12 * s, iy + 18 * s]], ALERT_INK);
        cv.fillRect(Math.round(cx - 16 * s), Math.round(iy + 17 * s), Math.round(32 * s), Math.max(2, Math.round(4 * s)), ALERT_INK);
        cv.fillRect(Math.round(cx - 7 * s), Math.round(iy + 1 * s), Math.round(14 * s), Math.max(2, Math.round(4 * s)), ALERT_BG);
        return;
    }

    if (icon === 'toll') {
        // Toll barrier arm + post
        const sw = Math.max(2, 4.5 * s);
        cv.fillRect(Math.round(cx - 17 * s), Math.round(iy - 4 * s), Math.max(3, Math.round(7 * s)), Math.round(24 * s), ALERT_INK);
        cv.line(cx - 12 * s, iy + 2 * s, cx + 18 * s, iy - 10 * s, sw, ALERT_INK);
        return;
    }

    // Default ('traffic', 'accident', 'hazard'): bold exclamation mark
    const barW = Math.max(2, Math.round(6.5 * s));
    const barH = Math.max(7, Math.round(22 * s));
    cv.roundRect(Math.round(cx - barW / 2), Math.round(iy - 14 * s), barW, barH, Math.max(1, Math.round(barW / 2)), ALERT_INK);
    cv.circle(cx, iy + 16 * s, Math.max(1.8, 3.8 * s), ALERT_INK);
}

function localizedAlertTitle(alert, langArg) {
    const lang = normalizeActiveLang(langArg);
    if (!alert) return tr(lang, 'hud.roadAlert', 'ROAD ALERT');
    const id = String(alert.id || '');
    if (lang !== 'en' && id.indexOf('foresight:') === 0) {
        const fKey = 'foresight.' + id.slice('foresight:'.length);
        const fVal = tr(lang, fKey, '');
        if (fVal) return fVal;
    }
    const raw = prepareHudText(alert.title || '').trim();
    if (lang !== 'en' && raw) {
        const up = foldAscii(raw).toUpperCase().trim();
        const tVal = tr(lang, 'hud.title.' + up, '');
        if (tVal) return tVal;
    }
    return raw ? raw.toUpperCase() : tr(lang, 'hud.roadAlert', 'ROAD ALERT');
}

function shortAlertLabel(alert, langArg) {
    const lang = normalizeActiveLang(langArg);
    const raw = foldAscii((alert && alert.title) || '').toUpperCase().trim();
    const ic = (alert && alert.icon) || '';
    const mapPill = (enTok) => tr(lang, 'hud.pill.' + enTok, enTok);
    if (/SPEED\s+CAMERA/.test(raw)) return mapPill('CAMERA');
    if (/AVG\s+SPEED/.test(raw)) return mapPill('AVG SPD');
    if (/ROUGH\s+ROAD|ROUGH\s+SURF|BAD\s+ROAD/.test(raw)) return mapPill('ROUGH ROAD');
    if (/UNEVEN/.test(raw)) return mapPill('UNEVEN');
    if (/SPEED\s+BUMP|BUMP/.test(raw)) return mapPill('BUMP');
    if (/OBJECT|DEBRIS|OBSTACLE/.test(raw)) return mapPill('OBJECT');
    if (/BROKEN.?DOWN|STALLED|STOPPED\s+VEH/.test(raw)) return mapPill('VEHICLE');
    if (/WRONG.?WAY|GHOST/.test(raw)) return mapPill('WRONG WAY');
    if (/ANIMAL|WILDLIFE|DEER/.test(raw)) return mapPill('ANIMAL');
    if (/SCHOOL/.test(raw)) return mapPill('SCHOOL');
    if (/RAIL/.test(raw)) return mapPill('RAIL');
    if (/CROSSWALK/.test(raw)) return mapPill('CROSSWALK');
    if (/BLACK\s+ICE|\bICE\b|ICY|FROST/.test(raw)) return mapPill('ICE');
    if (/SNOW|SLUSH/.test(raw)) return mapPill('SNOW');
    if (/SLIPPERY/.test(raw)) return mapPill('SLIPPERY');
    if (/FOG|MIST|VISIBILITY/.test(raw)) return mapPill('FOG');
    if (/FLOOD|AQUAPLAN/.test(raw)) return mapPill('FLOOD');
    if (/WIND|STORM|GALE/.test(raw)) return mapPill('WIND');
    if (/FIRE|SMOKE/.test(raw)) return mapPill('FIRE');
    if (/ACCIDENT|CRASH|COLLISION/.test(raw)) return mapPill('ACCIDENT');
    if (/ROADWORK|CONSTRUCTION/.test(raw)) return mapPill('WORK');
    if (/LANE\s+CLOS|ROAD\s+CLOS|BLOCKED/.test(raw)) return mapPill('CLOSED');
    if (/SHARP\s+LEFT/.test(raw)) return mapPill('LEFT');
    if (/SHARP\s+RIGHT/.test(raw)) return mapPill('RIGHT');
    if (/WINDING|CURVE/.test(raw)) return mapPill('CURVE');
    if (/TRAFFIC/.test(raw)) return mapPill('TRAFFIC');
    if (/HAZARD|DANGER/.test(raw)) return mapPill('HAZARD');
    if (/TOLL/.test(raw)) return mapPill('TOLL');
    if (/STOP/.test(raw)) return mapPill('STOP');
    if (/YIELD/.test(raw)) return mapPill('YIELD');
    if (raw) {
        if (raw.length <= 9) return raw;
        const firstWord = raw.split(/\s+/)[0];
        if (firstWord && firstWord.length >= 3 && firstWord.length <= 9) return firstWord;
        return raw.slice(0, 9).trim();
    }
    const cleanRaw = prepareHudText((alert && alert.title) || '').trim();
    if (cleanRaw) {
        return cleanRaw.length <= 6 ? cleanRaw : cleanRaw.slice(0, 6).trim();
    }
    return ic ? ic.toUpperCase().slice(0, 8) : mapPill('ALERT');
}

/**
 * Crisp horizontal double-headed arrow (↔) rendered before remaining segment length
 * when inside a ranged road hazard (e.g. "Rough road ↔ 400 ft"), matching BMW HUD.
 */
function drawLengthArrow(cv, x, cy, w, h, col) {
    const ww = Math.max(12, Math.round(w));
    const hh = Math.max(8, Math.round(h));
    const halfH = hh / 2;
    const headW = Math.max(4, Math.min(Math.round(ww * 0.34), Math.round(hh * 0.62)));
    const shaftH = Math.max(2, Math.round(hh * 0.32));
    const shaftHalf = shaftH / 2;
    const x0 = Math.round(x);
    const x1 = x0 + ww;
    const innerL = x0 + headW - 1;
    const innerR = x1 - headW + 1;

    // Subtle dark halo for windshield contrast
    cv.fillRect(Math.round(innerL) - 1, Math.round(cy - shaftHalf) - 1, Math.max(2, Math.round(innerR - innerL)) + 2, Math.max(2, Math.round(shaftH)) + 2, OUTLINE);
    cv.triangle([
        [x0 - 1.5, cy],
        [x0 + headW + 1, cy - halfH - 1.5],
        [x0 + headW + 1, cy + halfH + 1.5],
    ], OUTLINE);
    cv.triangle([
        [x1 + 1.5, cy],
        [x1 - headW - 1, cy - halfH - 1.5],
        [x1 - headW - 1, cy + halfH + 1.5],
    ], OUTLINE);

    // Solid white shaft + arrowheads
    if (innerR > innerL) {
        cv.fillRect(Math.round(innerL), Math.round(cy - shaftHalf), Math.max(1, Math.round(innerR - innerL)), Math.max(2, Math.round(shaftH)), col);
    }
    cv.triangle([
        [x0, cy],
        [x0 + headW, cy - halfH],
        [x0 + headW, cy + halfH],
    ], col);
    cv.triangle([
        [x1, cy],
        [x1 - headW, cy - halfH],
        [x1 - headW, cy + halfH],
    ], col);
}

/**
 * Resolve whether a road-hazard alert displays approach distance ("2000 ft") or
 * remaining segment length ("↔ 400 ft") when the vehicle is inside the hazard segment.
 */
function resolveAlertDistanceDisplay(alert, langArg) {
    const lang = normalizeActiveLang(langArg);
    const rawDist = prepareHudText((alert && alert.dist) || '');
    const rawUnit = prepareHudText((alert && alert.unit) || '');
    const isZeroDist = rawDist === '0' || rawDist === '0.0';
    const distNum = (alert && alert.inside && isZeroDist) ? '' : rawDist;
    const distFull = distNum ? (rawUnit ? (distNum + ' ' + rawUnit) : distNum) : '';

    const lenNum = prepareHudText((alert && alert.lengthDist) || '');
    const lenUnit = prepareHudText((alert && alert.lengthUnit) || '');
    const lenFull = lenNum ? (lenUnit ? (lenNum + ' ' + lenUnit) : lenNum) : '';

    if (lenFull && ((alert && alert.inside) || !distFull)) {
        return { mode: 'length', text: lenFull, num: lenNum, unit: lenUnit };
    }
    if (distFull) {
        return { mode: 'approach', text: distFull, num: distNum, unit: rawUnit };
    }
    if (alert && alert.inside) {
        return { mode: 'now', text: tr(lang, 'hud.now', 'NOW'), cardText: tr(lang, 'hud.inZone', 'IN ZONE'), num: '', unit: '' };
    }
    return { mode: 'none', text: '', cardText: tr(lang, 'hud.ahead', 'AHEAD'), num: '', unit: '' };
}

function measureHudAlertPill(cv, alert, maxW, langArg) {
    if (!alert) return 0;
    const lang = normalizeActiveLang(langArg);
    const lim = isNum(maxW) ? maxW : 248;
    const label = shortAlertLabel(alert, lang);
    const dd = resolveAlertDistanceDisplay(alert, lang);
    const distFull = dd.text;
    const isLen = dd.mode === 'length';
    const iconSlot = 32;
    const szLbl = 17;
    const szDist = 17;
    const lenIconW = isLen ? (15 + 4) : 0;
    const distW = distFull ? (lenIconW + cv.textWidth(distFull, szDist, ROPTS)) : 0;
    const midGap = (label && distFull) ? 8 : 0;
    const maxLblW = Math.max(36, lim - iconSlot - 14 - distW - midGap);
    const lblFit = fitAscii(cv, label, szLbl, maxLblW, ROPTS);
    const lblW = lblFit ? cv.textWidth(lblFit, szLbl, ROPTS) : 0;
    return Math.min(lim, Math.round(iconSlot + lblW + midGap + distW + 14));
}

/**
 * Compact pill-style HUD road alert badge (height 32px) seated cleanly at the top of hud_nav
 * while keeping Row 1 (hud_road) 100% exclusive to the road name & highway shields.
 */
function drawHudAlertPill(cv, alert, x, y, opts) {
    if (!alert) return 0;
    const o = opts || {};
    const lang = normalizeActiveLang(o.lang);
    const pulseDim = Boolean(o.pulseDim);
    const maxW = isNum(o.maxW) ? o.maxW : 248;
    const isRed = alert.severity === 'red';
    const baseAccent = isRed ? ALERT_RED : ALERT_AMBER;
    const accent = pulseDim ? withAlpha(baseAccent, 0.62) : baseAccent;
    const white = [244, 247, 252, 255];

    const label = shortAlertLabel(alert, lang);
    const dd = resolveAlertDistanceDisplay(alert, lang);
    const distFull = dd.text;
    const isLen = dd.mode === 'length';

    const h = 32;
    const iconSlot = 32;
    const szLbl = 17;
    const szDist = 17;
    const lenArrowW = 15;
    const lenArrowGap = 4;
    const lenIconW = isLen ? (lenArrowW + lenArrowGap) : 0;
    const distW = distFull ? (lenIconW + cv.textWidth(distFull, szDist, ROPTS)) : 0;
    const midGap = (label && distFull) ? 8 : 0;
    const maxLblW = Math.max(36, maxW - iconSlot - 14 - distW - midGap);
    const lblFit = fitAscii(cv, label, szLbl, maxLblW, ROPTS);
    const lblW = lblFit ? cv.textWidth(lblFit, szLbl, ROPTS) : 0;
    const pw = Math.min(maxW, Math.round(iconSlot + lblW + midGap + distW + 14));

    const fillCol = isRed
        ? [pulseDim ? 40 : 62, 14, 18, 224]
        : [pulseDim ? 40 : 58, pulseDim ? 30 : 42, 12, 224];
    cv.roundRect(x - 1, y - 1, pw + 2, h + 2, 9, OUTLINE);
    cv.roundRect(x, y, pw, h, 8, fillCol);
    cv.strokeRoundRect(x + 1, y + 1, pw - 2, h - 2, 7, 1.8, accent);

    drawHudAlertIcon(cv, alert.icon || 'hazard', x + 17, y + Math.round(h / 2), 11, alert.severity);
    let tx = x + iconSlot + 2;
    if (lblFit) {
        const wDrawn = textOutline(cv, lblFit, tx, y + 22, szLbl, accent, ROPTS);
        tx += wDrawn + midGap;
    }
    if (distFull) {
        if (isLen) {
            drawLengthArrow(cv, Math.round(tx), y + 16, lenArrowW, 9, white);
            tx += lenArrowW + lenArrowGap;
        }
        textOutline(cv, distFull, Math.round(tx), y + 22, szDist, white, ROPTS);
    }
    return pw;
}

const TRAFFIC_SEG_COLORS = {
    green: [52, 211, 153, 255],
    yellow: [251, 191, 36, 255],
    orange: [251, 146, 60, 255],
    red: [239, 68, 68, 255],
    dark_red: [198, 28, 52, 255],
    passed: [86, 102, 122, 175],
};

function normalizePillSegments(tr) {
    if (!tr || !Array.isArray(tr.segments) || !tr.segments.length) return null;
    const out = [];
    let hasCongestion = false;
    for (let i = 0; i < tr.segments.length; i++) {
        const s = tr.segments[i];
        let flow = '';
        let weight = 1;
        if (s && typeof s === 'object') {
            flow = String(s.flow || '').toLowerCase();
            if (isNum(s.weight) && s.weight > 0) weight = s.weight;
        } else {
            flow = String(s || '').toLowerCase();
        }
        if (TRAFFIC_SEG_COLORS[flow] && flow !== 'passed') {
            if (flow !== 'green') hasCongestion = true;
            out.push({ flow, weight });
        }
    }
    return (out.length >= 1 && hasCongestion) ? out : null;
}

function extractTrafficCopy(alert) {
    const trObj = (alert && alert.traffic && typeof alert.traffic === 'object') ? alert.traffic : {};
    const lenStr = prepareHudText(trObj.lengthDist || '');
    const lenUnit = prepareHudText(trObj.lengthUnit || '');
    const lenFull = lenStr ? (lenUnit ? (lenStr + ' ' + lenUnit) : lenStr) : '';
    const distStr = prepareHudText((alert && alert.dist) || '');
    const distUnit = prepareHudText((alert && alert.unit) || '');
    const distFull = distStr ? (distUnit ? (distStr + ' ' + distUnit) : distStr) : '';
    let delayRaw = prepareHudText(trObj.delayText || '').replace(/^\+/, '').trim();
    if (/^\d+m$/.test(delayRaw)) delayRaw = delayRaw.slice(0, -1) + ' min';

    const titleClean = prepareHudText((alert && alert.title) || '').trim();
    const genericTitle = !titleClean || /^traffic(?:\s+(?:ahead|jam|warning))?$/i.test(foldAscii(titleClean));
    const detailFallback = !genericTitle ? titleClean : '';
    const segs = normalizePillSegments(trObj);

    return { tr: trObj, segs, lenFull, distFull, delayRaw, detailFallback };
}

function measureHudTrafficPillHeight(alert) {
    if (!alert) return 0;
    const info = extractTrafficCopy(alert);
    if (info.segs) return 54;
    if (info.lenFull || info.delayRaw || info.detailFallback) return 42;
    return 30;
}

function measureTrafficHeaderParts(cv, alert, info, withDot, langArg) {
    const lang = normalizeActiveLang(langArg);
    const sz = 15;
    const dotPad = withDot ? 12 : 0;
    if (alert.inside) {
        const inTxt = tr(lang, 'hud.traffic.inTraffic', 'In traffic');
        const w = cv.textWidth(inTxt, sz, ROPTS);
        return { mode: 'inside', p1: inTxt, p2: '', w1: w, w2: 0, gap: 0, totalW: dotPad + w, dotPad };
    }
    if (info.distFull) {
        const p1 = tr(lang, 'hud.traffic.word', 'Traffic');
        const p2 = tr(lang, 'hud.traffic.inPrefix', 'in ') + info.distFull;
        const w1 = cv.textWidth(p1, sz, ROPTS);
        const w2 = cv.textWidth(p2, sz, ROPTS);
        const gap = 5;
        return { mode: 'approach', p1, p2, w1, w2, gap, totalW: dotPad + w1 + gap + w2, dotPad };
    }
    const p1 = tr(lang, 'hud.traffic.word', 'Traffic');
    const p2 = tr(lang, 'hud.traffic.aheadWord', 'ahead');
    const w1 = cv.textWidth(p1, sz, ROPTS);
    const w2 = cv.textWidth(p2, sz, ROPTS);
    const gap = 5;
    return { mode: 'ahead', p1, p2, w1, w2, gap, totalW: dotPad + w1 + gap + w2, dotPad };
}

function measureTrafficBottomParts(cv, alert, info, maxTextW, langArg) {
    const lang = normalizeActiveLang(langArg);
    const sz = 14;
    const len = info.lenFull;
    const delay = info.delayRaw;
    if (len && delay) {
        const p1 = len;
        const p2 = delay;
        const suffix = alert.inside ? tr(lang, 'hud.traffic.left', 'left') : '';
        const w1 = cv.textWidth(p1, sz, ROPTS);
        const w2 = cv.textWidth(p2, sz, ROPTS);
        const wS = suffix ? cv.textWidth(suffix, sz, ROPTS) : 0;
        const sepW = 14; // space + crisp circular dot + space
        const sGap = suffix ? 5 : 0;
        return { kind: 'pair', p1, p2, suffix, w1, w2, wS, sepW, sGap, totalW: w1 + sepW + w2 + sGap + wS };
    }
    if (len) {
        const txt = alert.inside ? tr(lang, 'hud.traffic.leftTxt', '{0} left', len) : tr(lang, 'hud.traffic.jam', '{0} jam', len);
        const fit = fitAscii(cv, txt, sz, maxTextW, ROPTS);
        return { kind: 'single', txt: fit, isTime: false, totalW: cv.textWidth(fit, sz, ROPTS) };
    }
    if (delay) {
        const txt = alert.inside ? tr(lang, 'hud.traffic.leftTxt', '{0} left', delay) : delay;
        const fit = fitAscii(cv, txt, sz, maxTextW, ROPTS);
        return { kind: 'single', txt: fit, isTime: true, totalW: cv.textWidth(fit, sz, ROPTS) };
    }
    const fallback = info.detailFallback || (alert.inside ? tr(lang, 'hud.traffic.slow', 'Slow traffic') : tr(lang, 'hud.traffic.congestion', 'Congestion'));
    const fit = fitAscii(cv, fallback, sz, maxTextW, ROPTS);
    return { kind: 'single', txt: fit, isTime: false, totalW: cv.textWidth(fit, sz, ROPTS) };
}

function measureHudTrafficPillWidth(cv, alert, maxW, langArg) {
    const lang = normalizeActiveLang(langArg);
    const lim = isNum(maxW) ? Math.min(maxW, 252) : 252;
    if (!alert) return 0;
    const info = extractTrafficCopy(alert);
    if (info.segs) return lim;
    const hdr = measureTrafficHeaderParts(cv, alert, info, true, lang);
    const hasBot = measureHudTrafficPillHeight(alert) > 32;
    const bot = hasBot ? measureTrafficBottomParts(cv, alert, info, lim - 24, lang) : { totalW: 0 };
    const need = Math.ceil(Math.max(hdr.totalW, bot.totalW)) + 26;
    return Math.max(136, Math.min(lim, need));
}

function drawTrafficHeaderCentered(cv, hdr, cx, baseY, lblCol, white, dotCol) {
    const sz = 15;
    let sx = Math.round(cx - hdr.totalW / 2);
    if (hdr.dotPad > 0 && dotCol) {
        const dotCy = baseY - 5;
        cv.circle(sx + 3, dotCy, 4.2, OUTLINE);
        cv.circle(sx + 3, dotCy, 3.0, dotCol);
        sx += hdr.dotPad;
    }
    if (hdr.mode === 'inside') {
        textOutline(cv, hdr.p1, sx, baseY, sz, white, ROPTS);
        return;
    }
    textOutline(cv, hdr.p1, sx, baseY, sz, lblCol, ROPTS);
    textOutline(cv, hdr.p2, sx + hdr.w1 + hdr.gap, baseY, sz, hdr.mode === 'approach' ? white : lblCol, ROPTS);
}

function drawTrafficBottomCentered(cv, bot, cx, baseY, subWhite, timeCol, lblCol) {
    const sz = 14;
    const sx = Math.round(cx - bot.totalW / 2);
    if (bot.kind === 'pair') {
        textOutline(cv, bot.p1, sx, baseY, sz, subWhite, ROPTS);
        const dotCx = sx + bot.w1 + Math.round(bot.sepW / 2);
        const dotCy = baseY - 4.5;
        cv.circle(dotCx, dotCy, 2.6, OUTLINE);
        cv.circle(dotCx, dotCy, 1.7, lblCol);
        const p2X = sx + bot.w1 + bot.sepW;
        textOutline(cv, bot.p2, p2X, baseY, sz, timeCol, ROPTS);
        if (bot.suffix) {
            textOutline(cv, bot.suffix, p2X + bot.w2 + bot.sGap, baseY, sz, lblCol, ROPTS);
        }
        return;
    }
    if (bot.txt) {
        textOutline(cv, bot.txt, sx, baseY, sz, bot.isTime ? timeCol : subWhite, ROPTS);
    }
}

/**
 * Informational HUD Traffic Pill (neutral dark glass, zero border, zero warning triangle):
 *   - Ribbon mode (252x54): used ONLY when BMW provides real per-section flow data (TrafficFlowItem,
 *     TrafficWidget.trafficLineForActiveGuidedRoute, or trafficSegmentsInfo). Renders one continuous,
 *     length-proportional rounded ribbon (zero artificial 1px divider seams) with proportional GREEN
 *     approach lead-in when approaching with advance distance.
 *   - Compact text-only pill (auto-fit width x 42, or 30 if only distance is known): used whenever BMW
 *     sends a summary alert without per-section flow items — clean, centered, and leaves extra room for nav.
 */
function drawHudTrafficPill(cv, alert, x, y, opts) {
    if (!alert) return 0;
    const o = opts || {};
    const lang = normalizeActiveLang(o.lang);
    const maxW = isNum(o.maxW) ? o.maxW : 252;
    const info = extractTrafficCopy(alert);
    const trObj = info.tr;
    const segs = info.segs;
    const pw = isNum(o.width) ? o.width : measureHudTrafficPillWidth(cv, alert, maxW, lang);
    const h = measureHudTrafficPillHeight(alert);
    const cx = x + pw / 2;

    // Neutral dark glass backdrop — zero colored rim, zero warning icon (purely informational)
    const fillCol = [12, 16, 24, 196];
    const white = [244, 247, 252, 255];
    const lblCol = [174, 194, 218, 255];
    const subWhite = [232, 238, 248, 255];
    const timeCol = [246, 196, 108, 255];

    cv.roundRect(x, y, pw, h, 9, fillCol);

    const hasAdvanceDist = Boolean(!alert.inside && ((isNum(alert.metres) && alert.metres > 30) || info.distFull));
    const padX = 11;

    // Mode B: Snug centered text-only neutral pill when BMW did NOT provide per-section flow data
    if (!segs) {
        const sevKey = (trObj.severityLevel && TRAFFIC_SEG_COLORS[trObj.severityLevel])
            ? trObj.severityLevel
            : (alert.severity === 'red' ? 'red' : 'orange');
        const dotCol = TRAFFIC_SEG_COLORS[sevKey] || TRAFFIC_SEG_COLORS.orange;
        const singleRow = h <= 32;
        const topBaseY = singleRow ? (y + 20) : (y + 17);
        const hdr = measureTrafficHeaderParts(cv, alert, info, true, lang);
        drawTrafficHeaderCentered(cv, hdr, cx, topBaseY, lblCol, white, dotCol);

        if (!singleRow) {
            const bot = measureTrafficBottomParts(cv, alert, info, pw - padX * 2, lang);
            drawTrafficBottomCentered(cv, bot, cx, y + 36, subWhite, timeCol, lblCol);
        }
        return pw;
    }

    // Mode A (252x54): Real per-section flow data -> continuous, length-proportional Waze-style ribbon
    const hdr = measureTrafficHeaderParts(cv, alert, info, false, lang);
    drawTrafficHeaderCentered(cv, hdr, cx, y + 17, lblCol, white, null);

    const barX = x + padX;
    const barY = y + 24;
    const barW = pw - padX * 2;
    const barH = 8;
    const innerX = barX + 1;
    const innerW = barW - 2;
    const innerEnd = innerX + innerW;
    const stripY = barY + 1;
    const stripH = barH - 2;

    cv.roundRect(barX - 1, barY - 1, barW + 2, barH + 2, 5, OUTLINE);
    cv.roundRect(barX, barY, barW, barH, 4, [24, 30, 40, 230]);

    // Helper: fill a horizontal ribbon slice seamlessly with rounded 1px pill caps at outer bar ends only
    const fillRibbonSpan = (x0, x1, col) => {
        const a = Math.max(innerX, Math.round(x0));
        const b = Math.min(innerEnd, Math.round(x1));
        if (b <= a) return;
        let mid0 = a;
        let mid1 = b;
        if (mid0 === innerX) {
            cv.fillRect(innerX, stripY + 1, 1, stripH - 2, col);
            mid0 += 1;
        }
        if (mid1 === innerEnd && mid1 > mid0) {
            cv.fillRect(innerEnd - 1, stripY + 1, 1, stripH - 2, col);
            mid1 -= 1;
        }
        if (mid1 > mid0) {
            cv.fillRect(mid0, stripY, mid1 - mid0, stripH, col);
        }
    };

    let greenW = 0;
    if (hasAdvanceDist) {
        const dM = isNum(alert.metres) && alert.metres > 0 ? alert.metres : 400;
        const lM = isNum(trObj.lengthM) && trObj.lengthM > 0 ? trObj.lengthM : 1600;
        const rawFrac = dM / (dM + lM);
        const greenFrac = Math.max(0.16, Math.min(0.36, rawFrac));
        greenW = Math.round(innerW * greenFrac);
        fillRibbonSpan(innerX, innerX + greenW, TRAFFIC_SEG_COLORS.green);
    }

    const jamX = innerX + greenW;
    const jamW = Math.max(24, innerEnd - jamX);
    const prog = alert.inside && isNum(trObj.progressFrac) ? Math.max(0.05, Math.min(0.95, trObj.progressFrac)) : 0;
    const rawMarkerX = alert.inside ? (jamX + Math.round(jamW * prog)) : (innerX + 1);
    const markerX = Math.max(innerX + 1, Math.min(innerEnd - 6, rawMarkerX));

    let totalWeight = 0;
    for (let i = 0; i < segs.length; i++) totalWeight += segs[i].weight;
    if (totalWeight <= 0) totalWeight = segs.length;

    let accW = 0;
    for (let i = 0; i < segs.length; i++) {
        const sx0 = jamX + Math.round((accW / totalWeight) * jamW);
        accW += segs[i].weight;
        const sx1 = (i === segs.length - 1) ? innerEnd : (jamX + Math.round((accW / totalWeight) * jamW));
        if (sx1 <= sx0) continue;
        const segCol = TRAFFIC_SEG_COLORS[segs[i].flow] || TRAFFIC_SEG_COLORS.orange;
        if (alert.inside && markerX > sx0) {
            const passedEnd = Math.min(sx1, markerX);
            if (passedEnd > sx0) fillRibbonSpan(sx0, passedEnd, TRAFFIC_SEG_COLORS.passed);
            if (sx1 > passedEnd) fillRibbonSpan(passedEnd, sx1, segCol);
        } else {
            fillRibbonSpan(sx0, sx1, segCol);
        }
    }

    // Crisp live car-position navigation arrow (➤) riding along the ribbon
    const cy = barY + barH / 2;
    const drawCarArrow = (mx, my) => {
        const tipX = mx + 5.2;
        const wingX = mx - 4.0;
        const notchX = mx - 1.8;
        const wingY = 5.2;
        // Dark contrast halo
        cv.triangle([[tipX + 1.4, my], [wingX - 1.3, my - wingY - 1.5], [notchX - 1.2, my]], OUTLINE);
        cv.triangle([[tipX + 1.4, my], [notchX - 1.2, my], [wingX - 1.3, my + wingY + 1.5]], OUTLINE);
        // Crisp white directional dart
        const arrowWhite = [248, 250, 252, 255];
        cv.triangle([[tipX, my], [wingX, my - wingY], [notchX, my]], arrowWhite);
        cv.triangle([[tipX, my], [notchX, my], [wingX, my + wingY]], arrowWhite);
    };
    drawCarArrow(markerX, cy);

    // Combined bottom row (y + 48): "1.8 mi • 7 min" approaching, "1.1 mi • 5 min left" inside
    const bot = measureTrafficBottomParts(cv, alert, info, barW, lang);
    drawTrafficBottomCentered(cv, bot, cx, y + 48, subWhite, timeCol, lblCol);
    return pw;
}

/**
 * Standalone compact pill seated cleanly at the top of hud_nav (264x232) when cruising without an active turn
 * or after a critical alert's brief 2.5s attention flash collapses.
 */
function drawHudAlertStandalonePill(cv, alert, opts) {
    cv.clear([0, 0, 0, 0]);
    if (!alert) return false;
    const o = opts || {};
    const lang = normalizeActiveLang(o.lang);
    const pillMaxW = cv.w - 12;
    if (alert.icon === 'traffic') {
        const pw = measureHudTrafficPillWidth(cv, alert, pillMaxW, lang);
        const px = Math.max(6, Math.round((cv.w - pw) / 2));
        drawHudTrafficPill(cv, alert, px, 2, { pulseDim: Boolean(o.pulseDim), maxW: pillMaxW, width: pw, lang });
    } else {
        const pw = measureHudAlertPill(cv, alert, pillMaxW, lang);
        const px = Math.max(6, Math.round((cv.w - pw) / 2));
        drawHudAlertPill(cv, alert, px, 2, { pulseDim: Boolean(o.pulseDim), maxW: pillMaxW, lang });
    }
    return true;
}

/**
 * Borderless right-side HUD Navigation / Road Alert Card (264x232 at HUD_NAV_BASE).
 * Used when cruising without an active turn or during the brief 2.5s initial attention flash.
 */
function drawHudAlertCard(cv, alert, opts) {
    cv.clear([0, 0, 0, 0]);
    if (!alert) return false;
    const o = opts || {};
    const lang = normalizeActiveLang(o.lang);
    const pulseDim = Boolean(o.pulseDim);
    const midX = Math.round(cv.w / 2);
    const isRed = alert.severity === 'red';
    const baseCol = isRed ? ALERT_RED : ALERT_AMBER;
    const col = pulseDim ? withAlpha(baseCol, 0.50) : baseCol;
    const white = pulseDim ? [190, 198, 210, 235] : [242, 245, 250, 255];

    const title = localizedAlertTitle(alert, lang);
    const sub = prepareHudText(alert.subtitle || '');
    const dd = resolveAlertDistanceDisplay(alert, lang);
    const distStr = dd.num;
    const unitStr = dd.unit;
    const isLen = dd.mode === 'length';
    const hasDist = Boolean(distStr);

    // Borderless hero vector warning sign (pulses smoothly during initial flash, zero outer box)
    drawHudAlertIcon(cv, alert.icon || 'hazard', midX, 62, pulseDim ? 38 : 42, alert.severity);

    // Bold title line (auto-fit across up to 248px)
    const maxW = cv.w - 20;
    let tSz = 24;
    if (cv.textWidth(title, 24, ROPTS) > maxW) tSz = 21;
    if (cv.textWidth(title, tSz, ROPTS) > maxW) tSz = 18;
    const tFit = fitAscii(cv, title, tSz, maxW, ROPTS);
    textOutline(cv, tFit, midX, 144, tSz, col, COPTS);

    // Optional detail / delay line
    if (sub) {
        let sSz = 17;
        if (cv.textWidth(sub, 17, ROPTS) > maxW) sSz = 15;
        const sFit = fitAscii(cv, sub, sSz, maxW, ROPTS);
        textOutline(cv, sFit, midX, 170, sSz, white, COPTS);
    }

    // Large distance countdown (or ↔ remaining length / IN ZONE / AHEAD)
    const distY = sub ? 216 : 206;
    if (hasDist) {
        let dSz = 42, uSz = 22;
        let arrowW = isLen ? 28 : 0;
        let arrowGap = isLen ? 8 : 0;
        let uW = unitStr ? cv.textWidth(unitStr, uSz, UOPTS) : 0;
        let dFit = fitAscii(cv, distStr, dSz, maxW - arrowW - arrowGap - (uW ? 7 + uW : 0), DOPTS);
        let dW = cv.textWidth(dFit, dSz, DOPTS);
        if (arrowW + arrowGap + dW + (uW ? 7 + uW : 0) > maxW) {
            dSz = 34; uSz = 19;
            arrowW = isLen ? 24 : 0;
            arrowGap = isLen ? 6 : 0;
            uW = unitStr ? cv.textWidth(unitStr, uSz, UOPTS) : 0;
            dFit = fitAscii(cv, distStr, dSz, maxW - arrowW - arrowGap - (uW ? 6 + uW : 0), DOPTS);
            dW = cv.textWidth(dFit, dSz, DOPTS);
        }
        const totalW = arrowW + arrowGap + dW + (uW ? 7 + uW : 0);
        let dx = Math.max(6, Math.round((cv.w - totalW) / 2));
        if (isLen) {
            drawLengthArrow(cv, dx, distY - Math.round(dSz * 0.36), arrowW, Math.round(dSz * 0.42), white);
            dx += arrowW + arrowGap;
        }
        const drawnW = textOutline(cv, dFit, dx, distY, dSz, white, DOPTS);
        if (unitStr) textOutline(cv, unitStr, dx + drawnW + 7, distY - 2, uSz, SOFT_BLUE, UOPTS);
    } else if (dd.mode === 'now') {
        textOutline(cv, dd.cardText || tr(lang, 'hud.inZone', 'IN ZONE'), midX, distY - 4, 24, col, COPTS);
    } else {
        textOutline(cv, dd.cardText || tr(lang, 'hud.ahead', 'AHEAD'), midX, distY - 4, 24, SOFT_BLUE, COPTS);
    }
    return true;
}

/**
 * Compact full-width top-row HUD Alert Banner (544x38 at HUD_ROAD_BASE).
 * Used when an active turn-by-turn maneuver has no street/shield banner of its own.
 */
function drawHudAlertBanner(cv, alert, opts) {
    cv.clear([0, 0, 0, 0]);
    if (!alert) return false;
    const o = opts || {};
    const lang = normalizeActiveLang(o.lang);
    const pulseDim = Boolean(o.pulseDim);
    const isRed = alert.severity === 'red';
    const baseCol = isRed ? ALERT_RED : ALERT_AMBER;
    const col = pulseDim ? withAlpha(baseCol, 0.58) : baseCol;
    const white = [242, 245, 250, 255];

    const title = localizedAlertTitle(alert, lang);
    const sub = prepareHudText(alert.subtitle || '');
    const dd = resolveAlertDistanceDisplay(alert, lang);
    const isLen = dd.mode === 'length';
    const distFull = dd.mode === 'now' ? (dd.cardText || tr(lang, 'hud.inZone', 'IN ZONE')) : dd.text;

    // Compact warning icon on the left
    const iconX = 24;
    drawHudAlertIcon(cv, alert.icon || 'hazard', iconX, 19, 15, alert.severity);

    // Keep alert title + distance grouped cleanly together on the top row (never floating above the turn distance)
    const tx = 48;
    const distGap = distFull ? 16 : 0;
    const lenArrowW = isLen ? 18 : 0;
    const lenArrowGap = isLen ? 5 : 0;
    const distW = distFull ? (lenArrowW + lenArrowGap + cv.textWidth(distFull, 23, ROPTS)) : 0;
    const availW = Math.max(80, cv.w - tx - 8 - distW - distGap);
    const fullLine = sub ? (title + '  ' + sub) : title;
    let sz = 23;
    let txt = fullLine;
    if (cv.textWidth(txt, 23, ROPTS) > availW) {
        if (cv.textWidth(title, 22, ROPTS) <= availW) {
            sz = 21;
            txt = fitAscii(cv, fullLine, sz, availW, ROPTS);
        } else {
            sz = 20;
            txt = fitAscii(cv, title, sz, availW, ROPTS);
        }
    }
    const titleW = textOutline(cv, txt, tx, 28, sz, col, ROPTS);
    if (distFull) {
        let rx = Math.round(tx + titleW + distGap);
        if (isLen) {
            drawLengthArrow(cv, rx, 20, lenArrowW, 11, white);
            rx += lenArrowW + lenArrowGap;
        }
        textOutline(cv, distFull, rx, 28, 23, white, ROPTS);
    }
    return true;
}

function hudAlertKey(alert) {
    if (!alert) return '';
    const tr = alert.traffic;
    const segKey = tr && Array.isArray(tr.segments)
        ? tr.segments.map((s) => (s && typeof s === 'object') ? ((s.flow || '') + ':' + Math.round(s.weight || 1)) : String(s || '')).join(',')
        : '';
    const trKey = tr
        ? [
            tr.lengthDist || '', tr.lengthUnit || '', tr.delayText || '',
            tr.severityLevel || '',
            segKey,
            isNum(tr.progressFrac) ? Math.round(tr.progressFrac * 20) : 0,
        ].join('/')
        : '';
    return [alert.icon || '', alert.title || '', alert.subtitle || '', alert.dist || '', alert.unit || '', alert.lengthDist || '', alert.lengthUnit || '', alert.severity || '', alert.inside ? '1' : '0', alert.presentation || '', trKey].join('|');
}

module.exports = {
    NW,
    NH,
    ROAD_W,
    ROAD_H,
    drawHudRoadBanner,
    drawHudAlertIcon,
    drawLengthArrow,
    resolveAlertDistanceDisplay,
    drawHudAlertPill,
    drawHudTrafficPill,
    measureHudTrafficPillHeight,
    measureHudTrafficPillWidth,
    drawHudAlertStandalonePill,
    measureHudAlertPill,
    drawHudAlertCard,
    drawHudAlertBanner,
    shortAlertLabel,
    drawExitBadge,
    drawRoadShield,
    measureRoadShield,
    drawHudNav,
    drawBoldLaneArrows,
    hasSpecialLaneBadge,
    windowLanes,
    hudRoadKey,
    hudNavKey,
    hudAlertKey,
    foldAscii,
    prepareHudText,
    shapeOf,
    roundaboutGeom,
};
