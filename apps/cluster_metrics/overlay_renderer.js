'use strict';
/**
 * overlay_renderer.js - manages ClusterRender layers across:
 *   - hud (800x480 on 0x323):
 *       * hud_road (132, 100, 544x38) : Full-width top-row road name + green highway exit square [14B],
 *         matching stock BMW HUD's full-width top street banner so long road names never clip.
 *       * hud_main (136, 100, 260x100): 3-line configurable upper-left telemetry (y=100..200, strictly above ACC y=202);
 *         automatically shifts into compact Row-2 layout (y=140..198) whenever `hud_road` occupies Row 1,
 *         and overlays cleanly on top of waze-on-cluster's HUD projection.
 *       * hud_nav  (412, 140, 264x232): Right-side vector turn-by-turn & 6-lane guidance
 *         (auto-yielding 0x323 ONLY when BMW HUD switches to an intersection mini-map, or hiding hud_nav over Waze HUD).
 *   - panel (1920x720 on slot 0x203, scene 0x010004f8): 5 outer zones + Right-Wing Media / Trip Widget
 *       1. below_speed  (392, 429, 214x84)  : Aligned under speed digits, clear of center map
 *       2. gear_d       (1463, 650, 74x56)  : White shift position 1..8 strictly right of GEAR_WIN (1380..1460)
 *       3. brake_rail   (1280, 609, 296x31) : 20-segment right-to-left DSC hydraulic brake bar (hidden in Park)
 *       4. corner_left  (8, 643, 116x66)    : Large Oil + Coolant temperatures (always visible)
 *       5. corner_right (1816, 643, 98x66)  : Large HV Battery % SoC (or Batt Temp / IAT / GBX / 12V)
 *       6. right_widget (1244, 214, 312x266): Re-implemented Right-Wing Widget (Full-color Album Art + Song +
 *          Progress Bar & Trip/Powertrain view, cycled with the left-stalk BC button).
 *   - map (1088x480 on 0x100, contend: 0): optional Map-Slot-Only mode over waze-on-cluster when user prefers
 *       KOMBI4's stock right-side BC widget.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
const { ClusterRender, DEFAULT_PATH } = require('./lib/upstream/cluster_render_client');
const { Canvas } = require('./lib/canvas');
const fontsMod = require('./lib/fonts');
const { installStockBmwFonts, getFontSource } = require('./bmw_font');
const {
    formatTemp, formatSpeed, formatEvEff, formatFuelEff, formatPress, formatPowerKw,
} = require('./units');
const { tr, normalizeActiveLang } = require('./i18n');
const { resolveDisplayModes } = require('./lib/modes');
const { resolveEffectiveOption } = require('./lib/vehicle_settings');
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, drawHudAlertCard, drawHudAlertBanner, drawHudAlertStandalonePill,
    hudNavKey, hudRoadKey, hudAlertKey,
} = require('./hud_nav_renderer');
const {
    buildStockBackdrop,
    buildStockDefaultCover,
    getWingGeometry,
    paintWingMaskPreview,
} = require('./image_decode');
const { getCarTopSchematic } = require('./car_schematic');
const { COVER_SIDE, paginateTitle, buildRightWidgetCycle, resolveInitialWidgetIndex, resolveRightWidgetPage } = require('./media_tracker');
const { computeIceBatteryCharge } = require('./signals');
const { resolveTempThresholds } = require('./vehicle_profile');
const { metres: navMetres } = require('./nav_tracker');
const { domainPageOfAlert } = require('./vehicle_profile');

const DEFAULT_CONF_DIR = '/var/opt/cluster-render';
const DEFAULT_WAZE_STATUS = '/run/waze-on-cluster/status.json';
const ICE_CHARGE_MAX_KW = 15.0;
const HUD_ALERT_FLASH_MS = 2500;
const HUD_ALERT_PULSE_MS = 400;
const HUD_TURN_IMMINENT_M = 100;
const PAGE_DOTS_HOLD_MS = 2200;
const PAGE_DOTS_FADE_MS = 800;
const PAGE_DOTS_TOTAL_MS = PAGE_DOTS_HOLD_MS + PAGE_DOTS_FADE_MS;
const ALERT_CYCLE_MS = 4000;
const RIGHT_DOTS_W = 200;
const RIGHT_DOTS_H = 20;
const DOTS_FADE_FS = [
    '#version 100',
    'precision mediump float;',
    'uniform sampler2D u_tex;',
    'uniform float u_alpha;',
    'varying vec2 v_uv;',
    'void main() {',
    '    vec4 c = texture2D(u_tex, v_uv);',
    '    gl_FragColor = vec4(c.rgb, c.a * u_alpha);',
    '}',
].join('\n');
const BRAKE_RAIL_LBL_W = 174;
const BRAKE_RAIL_LBL_H = 20;
const BRAKE_RAIL_FS = [
    '#version 100',
    'precision mediump float;',
    'uniform vec4 u_bar;',
    'uniform vec2 u_thresh;',
    'varying vec2 v_uv;',
    'void main() {',
    '    vec2 p = floor(v_uv * vec2(296.0, 31.0));',
    '    if (p.y < 21.0 || p.y >= 28.0 || p.x < 2.0 || p.x >= u_bar.x - 2.0) {',
    '        gl_FragColor = vec4(0.0);',
    '        return;',
    '    }',
    '    float barX1 = u_bar.x - 2.0;',
    '    float segW = (u_bar.x - 4.0) / u_bar.y;',
    '    float idx = floor((barX1 - p.x) / segW);',
    '    if (idx < 0.0 || idx >= u_bar.y) {',
    '        gl_FragColor = vec4(0.0);',
    '        return;',
    '    }',
    '    float sx1 = floor(barX1 - idx * segW + 0.5) - 1.0;',
    '    float sx0 = floor(barX1 - (idx + 1.0) * segW + 0.5) + 2.0;',
    '    if (p.x < sx0 || p.x >= max(sx0 + 2.0, sx1)) {',
    '        gl_FragColor = vec4(0.0);',
    '        return;',
    '    }',
    '    if (u_bar.z > 0.5 && idx < u_bar.z - 0.5) {',
    '        if (idx >= u_thresh.x - 0.5) gl_FragColor = vec4(0.9373, 0.2667, 0.2667, 1.0);',
    '        else if (idx >= u_thresh.y - 0.5) gl_FragColor = vec4(0.9765, 0.4510, 0.0863, 1.0);',
    '        else gl_FragColor = vec4(1.0, 0.7020, 0.2784, 1.0);',
    '    } else if (u_bar.w > 0.5 && (u_bar.y - 1.0 - idx) < u_bar.w - 0.5) {',
    '        gl_FragColor = vec4(0.2196, 0.7804, 1.0, 1.0);',
    '    } else {',
    '        gl_FragColor = vec4(0.2275, 0.2431, 0.2745, 0.4902);',
    '    }',
    '}',
].join('\n');
const BOLT_ROWS = [
    [4, 3], [3, 4], [3, 3], [2, 4], [1, 4],
    [0, 8], [0, 8],
    [3, 4], [3, 3], [2, 4], [2, 3], [1, 3], [1, 2],
];

function boltWidth(heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    return h <= 14 ? 8 : Math.max(8, Math.round(h * 0.60));
}

function drawLightningBolt(cv, x0, y0, col, heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    if (h <= 14) {
        cv.fillRect(x0 + 3, y0 - 1, 5, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            const dx = BOLT_ROWS[r][0];
            const w = BOLT_ROWS[r][1];
            cv.fillRect(x0 + dx - 1, y0 + r, w + 2, 1, COL.outline);
        }
        cv.fillRect(x0, y0 + BOLT_ROWS.length, 4, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            cv.fillRect(x0 + BOLT_ROWS[r][0], y0 + r, BOLT_ROWS[r][1], 1, col);
        }
        return 8;
    }
    const w = boltWidth(h);
    const drawPair = (ox, oy, c) => {
        const x = x0 + ox;
        const y = y0 + oy;
        cv.triangle([
            [x + w * 0.66, y],
            [x, y + h * 0.55],
            [x + w * 0.54, y + h * 0.55],
        ], c);
        cv.triangle([
            [x + w, y + h * 0.45],
            [x + w * 0.34, y + h],
            [x + w * 0.46, y + h * 0.45],
        ], c);
    };
    const r = h >= 24 ? 1.5 : 1;
    drawPair(-r, 0, COL.outline);
    drawPair(r, 0, COL.outline);
    drawPair(0, -r, COL.outline);
    drawPair(0, r, COL.outline);
    drawPair(-1, -1, COL.outline);
    drawPair(1, 1, COL.outline);
    drawPair(0, 0, col);
    return w;
}

// Shifted +16px down so there is generous breathing room under the main digital speed digits while clearing the traffic light sign (>=536)
const BELOW_SPEED_BASE = { x: 392, y: 445, w: 214, h: 84 };
// In BMW iDrive 7 Sport mode with ACC active, BMW moves the digital speed digits down into below_speed's
// normal pocket and places the green ACC icon in the speed digits' original spot (y~340..420).
// Relocate below_speed cleanly above the ACC icon (y=236..320, inked wy~248..314), clear of top dial scale
// (y<=165), left speed arc/needle (x<=386), and center map (x>=660).
const BELOW_SPEED_SPORT_ACC_BASE = { x: 408, y: 236, w: 214, h: 84 };
// Strictly x >= 1461 so we NEVER overlap KOMBI4's GEAR_WIN (1380..1460), which both clips digits
// and latches BMW's safety BLACK_BOX over the Right Wing (1406..1597, 342..419).
const GEAR_D_BASE = { x: 1461, y: 650, w: 26, h: 56 };
// Compact stacked OEM 'CABIN' micro-header + HVAC-colored interior temp.
// Adaptive 3-pocket X placement via resolveCabinTempX():
//   - US (°F) PHEV: x=1488..1539 (between gear_d 1461..1487 and shorter stock +57°F at 1540+)
//   - ICE & BEV (no right-side EV range): x=1712..1763 (open black pocket right of stock ambient & left of corner_right 1816+)
//   - Metric (°C) PHEV / M-cluster safe PHEV or BEV: x=1170..1221 (left of COMFORT/HYBRID 1230+)
const CABIN_TEMP_BASE = { x: 1488, y: 654, w: 51, h: 50 };
const CABIN_TEMP_X_METRIC_PHEV = 1170;
const CABIN_TEMP_X_ICE = 1712;

function resolveCabinTempX(opts) {
    const o = opts || {};
    const vt = o.vehicleType || 'phev';
    const isBev = vt === 'bev';
    const isPhev = vt === 'phev';
    // Stock KOMBI4 draws outside temperature (+17.5°C vs +57°F) using iDrive's native
    // temperature unit, NEVER Cluster+'s unit override. Prefer carTempUnit whenever known.
    const stockTempUnit = (o.carTempUnit === 'C' || o.carTempUnit === 'F') ? o.carTempUnit : o.tempUnit;
    const isMetric = stockTempUnit === 'C';
    if (!isPhev && !isBev) return CABIN_TEMP_X_ICE;
    if (isBev) return o.mClusterSafe ? CABIN_TEMP_X_METRIC_PHEV : CABIN_TEMP_X_ICE;
    if (isMetric || o.mClusterSafe) return CABIN_TEMP_X_METRIC_PHEV;
    return CABIN_TEMP_BASE.x;
}
const BRAKE_RAIL_BASE = { x: 1280, y: 609, w: 296, h: 31 };
// Compact ICE-safe brake rail X/Y strictly left of '1/min x1000' (x >= 1410) while preserving 296x31 backing buffer
const BRAKE_RAIL_ICE_BASE = { x: 1226, y: 607, w: 296, h: 31, activeW: 174 };
const CORNER_LEFT_BASE = { x: 8, y: 643, w: 116, h: 66 };
// Bottom-right corner readout below sub-gauge icon (12V SoC % on PHEV/ICE, HV Pack V on BEV, or selectable vital)
const CORNER_RIGHT_BASE = { x: 1816, y: 646, w: 98, h: 66 };
// HV Battery SoC % overlay inside HV battery sub-gauge: right sub-gauge on PHEV, mirrored left sub-gauge on BEV
const HV_SOC_GAUGE_BASE = { x: 1796, y: 452, w: 92, h: 56 };
const HV_SOC_GAUGE_BEV_BASE = { x: 48, y: 452, w: 92, h: 56 };
// Digital Temperature overlay inside the bottom-right temperature sub-gauge (ICE Coolant/Oil & BEV eDrive/HV Temp)
const TEMP_GAUGE_BASE = { x: 1788, y: 456, w: 104, h: 60 };
// Right-Wing Gauge & Widget pocket (1244..1780, 88..608): full-wing calibrated gauge-face artwork backdrop
// (including pointed top-left eyebrow handle & full outer-right bezel curve down to y=601) with cover top-left at world (1376, 164)
const RIGHT_WIDGET_BASE = { x: 1244, y: 88, w: 536, h: 520 };

// Strictly y=100..200 (<= 202 Assisted Driving / ACC set-speed & green car keep-out)
const HUD_BASE = { x: 136, y: 100, w: 268, h: 100 };
// Dedicated Lead-Car Headway badge right above BMW's green ACC car (x=284..404 < 405 nav, y=139..180 > 138 road & well above Row 3 brake)
const HUD_HEADWAY_BASE = { x: 284, y: 139, w: 120, h: 41 };
// Full-width top-row street & highway exit badge banner (x=132..676 <= 680, y=100..138)
const HUD_ROAD_BASE = { x: 132, y: 100, w: HUD_ROAD_W, h: HUD_ROAD_H };
// Right-side HUD turn-by-turn arrow & lane guidance below road banner (x=412..676 <= 680, y=140..372 <= 380)
const HUD_NAV_BASE = { x: 412, y: 140, w: HUD_NAV_W, h: HUD_NAV_H };

// Slot 0x100 (1088x480 at world 416,120): borderless side-bottom readouts leaving center route x=368..680 100% clear
const MAP_SPEED_RECT = { x: 16, y: 325, w: 204, h: 84 };
const MAP_LEFT_RECT = { x: 186, y: 380, w: 182, h: 68 };
const MAP_RIGHT_RECT = { x: 680, y: 374, w: 228, h: 74 };

const CLUSTER_LAYER_NAMES = ['below_speed', 'gear_d', 'brake_rail', 'corner_left', 'corner_right'];
const PANEL_ALL_LAYERS = ['below_speed', 'gear_d', 'cabin_temp', 'brake_rail', 'brake_rail_lbl', 'corner_left', 'corner_right', 'hv_soc_gauge', 'temp_gauge', 'right_widget', 'right_dots'];
const MAP_LAYER_NAMES = ['map_speed', 'map_left', 'map_right'];

const COL = {
    clear: [0, 0, 0, 0],
    outline: [2, 6, 12, 242],
    shadow: [4, 8, 14, 224],
    white: '#f2f5fa',
    cyan: '#38c7ff',
    mediaCyan: '#45d6ff',
    icyBlue: '#5bc8ff',
    softBlue: '#9ec5eb',
    tagBlue: '#7fb8f0',
    tagGray: '#b4bcc6',
    neutralVal: '#d4dce4',
    mediaSub: '#cbd2dc',
    mediaTime: '#d4dbe4',
    amber: '#ffb347',
    orange: '#f97316',
    red: '#ef4444',
    green: '#34d399',
    dim: '#9ec5eb',
    label: '#b4bcc6',
    railDim: [58, 62, 70, 125],
    mapRailDim: [48, 52, 60, 185],
    progTrack: [50, 54, 62, 180],
    tileBg: [26, 28, 32, 236],
    tileRim: [110, 114, 122, 155],
    tileGlow: [156, 160, 166],
    tileNote: '#b2b7be',
    tileNoteIdle: '#90969e',
    divider: [112, 118, 128, 105],
    subDivider: [92, 98, 108, 75],
    cardBg: [20, 23, 28, 224],
    cardRim: [98, 106, 116, 155],
    barTrack: [28, 32, 38, 225],
};

/**
 * Resolve BMW iDrive 7 Live Cockpit Professional dial accent theme ('crimson' | 'blue'):
 *   - Sport (all vehicles): crimson
 *   - Eco Pro / Electric (all vehicles): blue
 *   - Normal / Comfort / Adaptive:
 *       * ICE (gas) cars use BMW's classic crimson/amber-red dial theme in Comfort/Adaptive/Comfort+.
 *       * PHEV (Hybrid / Hybrid Eco) and BEV (e.g. iX3 Comfort) use BMW's blue theme.
 */
function resolveClusterAccentTheme(driveMode, vehicleType) {
    const dm = String(driveMode || 'comfort').toLowerCase();
    const vt = String(vehicleType || 'phev').toLowerCase();
    if (dm === 'sport') return 'crimson';
    if (dm === 'eco') return 'blue';
    return vt === 'ice' ? 'crimson' : 'blue';
}

/**
 * Minimal drive-mode accent tokens for genuinely theme-tinted elements (Media progress fill & default
 * cover, Efficiency gas bar/glow, active Sport power highlight). All utility labels (SOC, CABIN, 12V,
 * OIL/CL/GBX, card headers, dividers, page dots, idle rails) stay unconditionally neutral silver-gray.
 */
function clusterThemePalette(driveMode, vehicleType) {
    const accent = resolveClusterAccentTheme(driveMode, vehicleType);
    const isCrimson = accent === 'crimson';
    return {
        accent,
        isCrimson,
        key: isCrimson ? 'C' : 'B',
        progFill: isCrimson ? [238, 74, 58, 255] : [69, 214, 255, 255],
        glowRgb: isCrimson ? [235, 62, 48] : [56, 178, 246],
        evPowerAccent: isCrimson ? '#ff6b4a' : COL.cyan,
        sportAccent: isCrimson ? '#ff5a3c' : COL.amber,
        coverAccent: isCrimson ? 'crimson' : null,
    };
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function cabinHvacPalette(hvacMode) {
    if (hvacMode === 'cooling') {
        return { val: '#5bc8ff', unit: '#7fb8e6' };
    }
    if (hvacMode === 'heating') {
        return { val: '#ff9f43', unit: '#d9924e' };
    }
    return { val: '#f2f5fa', unit: '#9aa6b6' };
}

function formatDuration(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const rs = r < 10 ? '0' + r : String(r);
    if (h > 0) return h + ':' + (m < 10 ? '0' + m : String(m)) + ':' + rs;
    return m + ':' + rs;
}

/**
 * Inspect /var/opt/cluster-render/cluster-render.conf + cluster-render.local.conf.
 */
function inspectClusterSlotConfig(confDir) {
    const dir = confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
    const files = ['cluster-render.conf', 'cluster-render.local.conf'];
    let panelSlot = null;
    let sceneId = null;
    let foundLocal = false;

    for (let i = 0; i < files.length; i++) {
        const p = path.join(dir, files[i]);
        let txt = '';
        try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
        if (i === 1) foundLocal = true;
        const lines = txt.split(/\r?\n/);
        for (let k = 0; k < lines.length; k++) {
            const line = lines[k].replace(/#.*/, '').trim();
            if (!line) continue;
            const m = line.match(/^([a-zA-Z0-9_]+)\s*=\s*(\S+)/);
            if (!m) continue;
            if (m[1] === 'panel_slot') panelSlot = m[2].toLowerCase();
            else if (m[1] === 'panel_scene_id') sceneId = m[2].toLowerCase();
        }
    }

    const resolvedSlot = panelSlot || '0x203';
    const conflictSlot = resolvedSlot === '0x202' || resolvedSlot === '0x201';
    const safe = resolvedSlot === '0x203' && !conflictSlot;
    return {
        safe,
        conflictSlot,
        foundLocal,
        panelSlot: panelSlot || '0x203 (default)',
        sceneId: sceneId || '0x010004f8',
    };
}

const SLOT_CONF_POLL_MS = 15000;
const LAYER_IDLE_RELEASE_MS = 10000;

/**
 * Compute single bounding dirty rectangle between two equal-sized RGBA buffers
 * using zero-allocation Uint32 pixel scans (1 pixel = 1 uint32 word).
 * Returns null if identical.
 */
function changes(was, now, w, h, yStart, yEnd) {
    if (!was || was.length !== now.length) return { x: 0, y: 0, w, h };
    const loY = (typeof yStart === 'number' && yStart > 0) ? Math.min(h, Math.floor(yStart)) : 0;
    const hiY = (typeof yEnd === 'number' && yEnd > 0) ? Math.min(h, Math.ceil(yEnd)) : h;
    if (loY === 0 && hiY === h && Buffer.compare(was, now) === 0) return null;
    const uWas = new Uint32Array(was.buffer, was.byteOffset, was.byteLength >>> 2);
    const uNow = new Uint32Array(now.buffer, now.byteOffset, now.byteLength >>> 2);
    let top = loY;
    outerTop: for (; top < hiY; top++) {
        const off = top * w;
        for (let x = 0; x < w; x++) {
            if (uNow[off + x] !== uWas[off + x]) break outerTop;
        }
    }
    if (top === hiY) return null;
    let bot = hiY - 1;
    outerBot: for (; bot > top; bot--) {
        const off = bot * w;
        for (let x = 0; x < w; x++) {
            if (uNow[off + x] !== uWas[off + x]) break outerBot;
        }
    }
    let left = w, right = -1;
    for (let y = top; y <= bot; y++) {
        const off = y * w;
        for (let x = 0; x < left; x++) {
            if (uNow[off + x] !== uWas[off + x]) {
                left = x;
                break;
            }
        }
        for (let x = w - 1; x > right && x >= left; x--) {
            if (uNow[off + x] !== uWas[off + x]) {
                right = x;
                break;
            }
        }
        if (left === 0 && right === w - 1) break;
    }
    if (right < left) return null;
    return { x: left, y: top, w: right - left + 1, h: bot - top + 1 };
}

/**
 * Multi-rect 2D dirty region finder (up to maxRects, default 8) using row-major
 * Uint32 scans and 16-px column buckets with reusable scratch arrays.
 * Guarantees 100% coverage of every changed pixel inside [yStart, yEnd).
 */
function diffRects(was, now, w, h, yStart, yEnd, maxRects, owner) {
    const loY = (typeof yStart === 'number' && yStart > 0) ? Math.min(h, Math.floor(yStart)) : 0;
    const hiY = (typeof yEnd === 'number' && yEnd > 0) ? Math.min(h, Math.ceil(yEnd)) : h;
    if (hiY <= loY) return [];
    if (!was || was.length !== now.length) return [{ x: 0, y: loY, w, h: hiY - loY }];
    const cap = (typeof maxRects === 'number' && maxRects >= 1) ? Math.min(16, Math.floor(maxRects)) : 8;
    const uWas = new Uint32Array(was.buffer, was.byteOffset, was.byteLength >>> 2);
    const uNow = new Uint32Array(now.buffer, now.byteOffset, now.byteLength >>> 2);

    const nCols = (w + 15) >> 4;
    let sc = owner && owner._diffScratch;
    if (!sc || sc.colMinY.length < nCols) {
        sc = {
            colMinY: new Int32Array(nCols),
            colMaxY: new Int32Array(nCols),
            colMinX: new Int32Array(nCols),
            colMaxX: new Int32Array(nCols),
        };
        if (owner) owner._diffScratch = sc;
    }
    const colMinY = sc.colMinY;
    const colMaxY = sc.colMaxY;
    const colMinX = sc.colMinX;
    const colMaxX = sc.colMaxX;
    const bandH = Math.max(12, Math.ceil((hiY - loY) / 12));
    const rects = [];

    for (let by = loY; by < hiY; by += bandH) {
        const by1 = Math.min(hiY, by + bandH);
        let bandDirty = false;
        for (let c = 0; c < nCols; c++) {
            colMinY[c] = by1;
            colMaxY[c] = -1;
            colMinX[c] = w;
            colMaxX[c] = -1;
        }
        for (let y = by; y < by1; y++) {
            const off = y * w;
            for (let x = 0; x < w; x++) {
                if (uNow[off + x] !== uWas[off + x]) {
                    bandDirty = true;
                    const c = x >> 4;
                    if (y < colMinY[c]) colMinY[c] = y;
                    if (y > colMaxY[c]) colMaxY[c] = y;
                    if (x < colMinX[c]) colMinX[c] = x;
                    if (x > colMaxX[c]) colMaxX[c] = x;
                }
            }
        }
        if (!bandDirty) continue;
        let inRun = false;
        let rx0 = 0;
        let rx1 = 0;
        let ry0 = by1;
        let ry1 = -1;
        let emptyCols = 0;
        for (let c = 0; c < nCols; c++) {
            if (colMaxY[c] >= 0) {
                if (!inRun) {
                    inRun = true;
                    rx0 = colMinX[c];
                    rx1 = colMaxX[c];
                    ry0 = colMinY[c];
                    ry1 = colMaxY[c];
                } else {
                    if (colMaxX[c] > rx1) rx1 = colMaxX[c];
                    if (colMinY[c] < ry0) ry0 = colMinY[c];
                    if (colMaxY[c] > ry1) ry1 = colMaxY[c];
                }
                emptyCols = 0;
            } else if (inRun) {
                emptyCols++;
                if (emptyCols >= 2) {
                    rects.push({ x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
                    inRun = false;
                    emptyCols = 0;
                }
            }
        }
        if (inRun) rects.push({ x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
    }
    if (!rects.length) return [];

    // Greedily merge the pair with smallest area overhead until <= cap and no pair saves bytes
    while (rects.length > 1) {
        let bestI = -1;
        let bestJ = -1;
        let bestCost = Infinity;
        for (let i = 0; i < rects.length; i++) {
            const a = rects[i];
            const aa = (a.x1 - a.x0 + 1) * (a.y1 - a.y0 + 1);
            for (let j = i + 1; j < rects.length; j++) {
                const b = rects[j];
                const ba = (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
                const mx0 = a.x0 < b.x0 ? a.x0 : b.x0;
                const my0 = a.y0 < b.y0 ? a.y0 : b.y0;
                const mx1 = a.x1 > b.x1 ? a.x1 : b.x1;
                const my1 = a.y1 > b.y1 ? a.y1 : b.y1;
                const cost = (mx1 - mx0 + 1) * (my1 - my0 + 1) - aa - ba;
                if (cost < bestCost) {
                    bestCost = cost;
                    bestI = i;
                    bestJ = j;
                }
            }
        }
        if (rects.length <= cap && bestCost > 48) break;
        const a = rects[bestI];
        const b = rects[bestJ];
        rects[bestI] = {
            x0: a.x0 < b.x0 ? a.x0 : b.x0,
            y0: a.y0 < b.y0 ? a.y0 : b.y0,
            x1: a.x1 > b.x1 ? a.x1 : b.x1,
            y1: a.y1 > b.y1 ? a.y1 : b.y1,
        };
        rects.splice(bestJ, 1);
    }
    const out = new Array(rects.length);
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        out[i] = { x: r.x0, y: r.y0, w: r.x1 - r.x0 + 1, h: r.y1 - r.y0 + 1 };
    }
    return out;
}

function packRect(buf, iw, r, owner) {
    const size = r.w * r.h * 4;
    // pixels() copies synchronously into l.image; zero-copy full-width slices & bounded 64 KiB scratch.
    if (r.w === iw) return buf.slice(r.y * iw * 4, r.y * iw * 4 + size);
    let out;
    if (owner && size <= 65536) {
        if (!owner._rectScratch || owner._rectScratch.length < size) {
            owner._rectScratch = Buffer.allocUnsafe(Math.min(65536, Math.ceil(size / 4096) * 4096));
        }
        out = owner._rectScratch.slice(0, size);
    } else {
        out = Buffer.allocUnsafe(size);
    }
    for (let y = 0; y < r.h; y++) {
        const srcOff = ((r.y + y) * iw + r.x) * 4;
        buf.copy(out, y * r.w * 4, srcOff, srcOff + r.w * 4);
    }
    return out;
}

function packRects(buf, iw, rects, owner) {
    if (rects.length === 1 && rects[0].w === iw) {
        const r0 = rects[0];
        return buf.slice(r0.y * iw * 4, (r0.y + r0.h) * iw * 4);
    }
    let totalBytes = 0;
    for (let i = 0; i < rects.length; i++) totalBytes += rects[i].w * rects[i].h * 4;
    let out;
    if (owner && totalBytes <= 65536) {
        if (!owner._rectScratch || owner._rectScratch.length < totalBytes) {
            owner._rectScratch = Buffer.allocUnsafe(Math.min(65536, Math.ceil(totalBytes / 4096) * 4096));
        }
        out = owner._rectScratch.slice(0, totalBytes);
    } else {
        out = Buffer.allocUnsafe(totalBytes);
    }
    let dstOff = 0;
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const rowLen = r.w * 4;
        for (let y = 0; y < r.h; y++) {
            const srcOff = ((r.y + y) * iw + r.x) * 4;
            buf.copy(out, dstOff, srcOff, srcOff + rowLen);
            dstOff += rowLen;
        }
    }
    return out;
}

const OUTLINE_DEF_OPTS = Object.freeze({ literal: true });
const CLEAN_SHADOW_1 = Object.freeze([2, 5, 10, 185]);
const CLEAN_SHADOW_2 = Object.freeze([2, 5, 10, 135]);

const POS_GUIDE_DASH_COL = Object.freeze([62, 192, 255, 235]);

function drawDashedOutline(cv, col) {
    const c = col || POS_GUIDE_DASH_COL;
    const dash = 6;
    const step = 10;
    const t = 2;
    for (let x = 0; x < cv.w; x += step) {
        const w = Math.min(dash, cv.w - x);
        cv.fillRect(x, 0, w, t, c);
        cv.fillRect(x, Math.max(0, cv.h - t), w, t, c);
    }
    for (let y = 0; y < cv.h; y += step) {
        const h = Math.min(dash, cv.h - y);
        cv.fillRect(0, y, t, h, c);
        cv.fillRect(Math.max(0, cv.w - t), y, t, h, c);
    }
}

function drawTextOutline(cv, str, x, y, size, color, opts) {
    const o = opts || OUTLINE_DEF_OPTS;
    const r = size >= 26 ? 2 : 1;
    if (typeof cv.textOutlined === 'function') {
        return cv.textOutlined(str, x, y, size, color, COL.outline, r, o);
    }
    cv.text(str, x - r, y, size, COL.outline, o);
    cv.text(str, x + r, y, size, COL.outline, o);
    cv.text(str, x, y - r, size, COL.outline, o);
    cv.text(str, x, y + r, size, COL.outline, o);
    cv.text(str, x - 1, y - 1, size, COL.outline, o);
    cv.text(str, x + 1, y - 1, size, COL.outline, o);
    cv.text(str, x - 1, y + 1, size, COL.outline, o);
    cv.text(str, x + 1, y + 1, size, COL.outline, o);
    return cv.text(str, x, y, size, color, o);
}

/**
 * Razor-sharp OEM text over darkened media vignette: clean 1px drop shadow instead of heavy ±2px
 * 8-way outline so fine BMW glyphs and complex CJK Kanji/Hanzi stay crisp and un-choked.
 */
function drawTextClean(cv, str, x, y, size, color, opts) {
    const o = opts || OUTLINE_DEF_OPTS;
    cv.text(str, x + 1, y + 2, size, CLEAN_SHADOW_1, o);
    cv.text(str, x, y + 1, size, CLEAN_SHADOW_2, o);
    return cv.text(str, x, y, size, color, o);
}

function fitTextLine(cv, str, maxW, sizes, fontName) {
    const clean = String(str || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return { text: '', size: sizes[0] };
    const fOpt = { font: fontName || 'bold' };
    for (let i = 0; i < sizes.length; i++) {
        const sz = sizes[i];
        if (cv.textWidth(clean, sz, fOpt) <= maxW) {
            return { text: clean, size: sz };
        }
    }
    const minSz = sizes[sizes.length - 1];
    const cps = Array.from(clean);
    while (cps.length > 3 && cv.textWidth(cps.join('').trim() + '...', minSz, fOpt) > maxW) {
        cps.pop();
    }
    return { text: cps.join('').trim() + '...', size: minSz };
}

function paintRadialGlow(cv, cx, cy, radius, rgb, peakAlpha) {
    const r0 = rgb && typeof rgb[0] === 'number' ? rgb[0] : 56;
    const g0 = rgb && typeof rgb[1] === 'number' ? rgb[1] : 178;
    const b0 = rgb && typeof rgb[2] === 'number' ? rgb[2] : 246;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + radius));
    const invR = 1 / Math.max(1, radius);
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invR;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invR;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const a = Math.round(peakAlpha * fall * fall);
            if (a <= 0) continue;
            const o = (rowOff + x) * 4;
            d[o] = r0;
            d[o + 1] = g0;
            d[o + 2] = b0;
            d[o + 3] = a;
        }
    }
}

/**
 * Soft frameless dark-navy contrast scrim blended with a subtle mode-matched radial glow
 * strictly clipped within the safe right-wing pocket (never leaking past maxY into page dots
 * or BMW's Power % / Charging range labels, and staying clear of HOOD & CENTER_MAP).
 */
const WING_BG_CACHE = new Map();
const WING_BG_CACHE_MAX = 2;

function getWingContrastTemplate(w, h, cx, cy, glowRgb, glowAlpha, o) {
    const rx = typeof o.rx === 'number' ? o.rx : 204;
    const ry = typeof o.ry === 'number' ? o.ry : 196;
    const scrimMax = typeof o.scrimAlpha === 'number' ? o.scrimAlpha : 146;
    const glowR = typeof o.glowR === 'number' ? o.glowR : 192;
    const minX = typeof o.minX === 'number' ? o.minX : 6;
    const maxX = typeof o.maxX === 'number' ? o.maxX : 420;
    const minY = typeof o.minY === 'number' ? o.minY : 52;
    const maxY = typeof o.maxY === 'number' ? o.maxY : 454;
    const r0 = glowRgb && typeof glowRgb[0] === 'number' ? glowRgb[0] : 56;
    const g0 = glowRgb && typeof glowRgb[1] === 'number' ? glowRgb[1] : 178;
    const b0 = glowRgb && typeof glowRgb[2] === 'number' ? glowRgb[2] : 246;
    const key = [w, h, cx, cy, r0, g0, b0, glowAlpha, rx, ry, scrimMax, glowR, minX, maxX, minY, maxY].join('|');
    const hit = WING_BG_CACHE.get(key);
    if (hit) {
        WING_BG_CACHE.delete(key);
        WING_BG_CACHE.set(key, hit);
        return hit;
    }
    const tpl = Buffer.alloc(w * h * 4);
    const x0 = Math.max(minX, Math.floor(Math.min(cx - rx, cx - glowR)));
    const x1 = Math.min(Math.min(w - 1, maxX), Math.ceil(Math.max(cx + rx, cx + glowR)));
    const y0 = Math.max(minY, Math.floor(Math.min(cy - ry, cy - glowR)));
    const y1 = Math.min(Math.min(h - 1, maxY), Math.ceil(Math.max(cy + ry, cy + glowR)));
    const invRx = 1 / Math.max(1, rx);
    const invRy = 1 / Math.max(1, ry);
    const invGr = 1 / Math.max(1, glowR);
    for (let y = y0; y <= y1; y++) {
        const sy = (y - cy) * invRy;
        const sy2 = sy * sy;
        const gy = (y - cy) * invGr;
        const gy2 = gy * gy;
        const rowOff = y * w;
        // Soft 14px vertical edge fade right before maxY so the scrim never shows a hard bottom seam
        const botFade = (maxY - y) < 14 ? clamp((maxY - y) / 14, 0, 1) : 1;
        for (let x = x0; x <= x1; x++) {
            const sx = (x - cx) * invRx;
            const s2 = sx * sx + sy2;
            const da = s2 < 1 ? ((1 - s2) * (1 - s2) * scrimMax * botFade) / 255 : 0;
            const gx = (x - cx) * invGr;
            const g2 = gx * gx + gy2;
            const sa = g2 < 1 ? ((1 - g2) * (1 - g2) * glowAlpha * botFade) / 255 : 0;
            if (da <= 0.004 && sa <= 0.004) continue;
            const oa = sa + da * (1 - sa);
            if (oa <= 0.004) continue;
            const idx = (rowOff + x) * 4;
            tpl[idx] = Math.round((r0 * sa + 6 * da * (1 - sa)) / oa);
            tpl[idx + 1] = Math.round((g0 * sa + 11 * da * (1 - sa)) / oa);
            tpl[idx + 2] = Math.round((b0 * sa + 19 * da * (1 - sa)) / oa);
            tpl[idx + 3] = Math.round(oa * 255);
        }
    }
    WING_BG_CACHE.set(key, tpl);
    if (WING_BG_CACHE.size > WING_BG_CACHE_MAX) {
        WING_BG_CACHE.delete(WING_BG_CACHE.keys().next().value);
    }
    return tpl;
}

function paintWingContrastBackdrop(cv, cx, cy, glowRgb, glowAlpha, opts) {
    const o = opts || {};
    const tpl = getWingContrastTemplate(cv.w, cv.h, cx, cy, glowRgb, glowAlpha, o);
    const dst = Buffer.from(cv.d.buffer, cv.d.byteOffset, cv.d.byteLength);
    tpl.copy(dst);
}

function fillSlantBar(cv, x0, y, w, h, fillW, col) {
    if (fillW <= 0) return;
    const rgba = Array.isArray(col) ? col : [69, 214, 255, 255];
    const [r, g, b, a] = [rgba[0], rgba[1], rgba[2], rgba[3] !== undefined ? rgba[3] : 255];
    const maxW = Math.min(w, Math.max(1, fillW));
    const d = cv.d;
    for (let row = 0; row < h; row++) {
        const py = y + row;
        if (py < 0 || py >= cv.h) continue;
        // BMW '/' forward-slash slant on right end: top row (row=0) extends furthest right; lower rows step left
        const slant = Math.min(Math.max(0, row), w - 1);
        const rowEnd = Math.min(x0 + w, Math.max(x0 + 1, x0 + maxW - row));
        for (let px = x0; px < rowEnd; px++) {
            if (px < 0 || px >= cv.w) continue;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        }
        // Subtle 1px dark outline at slant edge
        if (slant >= 0 && rowEnd >= x0 && rowEnd < cv.w) {
            const o = (py * cv.w + rowEnd) * 4;
            if (d[o + 3] < 220) {
                d[o] = 2; d[o + 1] = 6; d[o + 2] = 12; d[o + 3] = 220;
            }
        }
    }
}

function blitCoverArt(cv, ox, oy, cover, radius, targetSide) {
    const srcSide = cover.w;
    const side = (typeof targetSide === 'number' && targetSide > 16) ? Math.round(targetSide) : srcSide;
    const src = cover.d;
    const dst = cv.d;
    const rad = radius || 10;
    const scale = side === srcSide ? 1 : ((srcSide - 1) / Math.max(1, side - 1));
    for (let y = 0; y < side; y++) {
        const dy = y < rad ? (rad - 0.5 - y) : (y >= side - rad ? (y - (side - rad - 0.5)) : 0);
        const py = oy + y;
        if (py < 0 || py >= cv.h) continue;
        const sy = scale === 1 ? y : (y * scale);
        const iy0 = Math.floor(sy);
        const iy1 = Math.min(srcSide - 1, iy0 + 1);
        const fy = sy - iy0;
        for (let x = 0; x < side; x++) {
            const dx = x < rad ? (rad - 0.5 - x) : (x >= side - rad ? (x - (side - rad - 0.5)) : 0);
            let cov = 1;
            if (dx > 0 && dy > 0) {
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist >= rad + 0.5) continue;
                if (dist > rad - 0.5) cov = rad + 0.5 - dist;
            }
            const px = ox + x;
            if (px < 0 || px >= cv.w) continue;
            let sr, sg, sb, srcA;
            if (scale === 1) {
                const so = (y * srcSide + x) * 4;
                sr = src[so]; sg = src[so + 1]; sb = src[so + 2]; srcA = src[so + 3];
            } else {
                const sx = x * scale;
                const ix0 = Math.floor(sx);
                const ix1 = Math.min(srcSide - 1, ix0 + 1);
                const fx = sx - ix0;
                const o00 = (iy0 * srcSide + ix0) * 4;
                const o10 = (iy0 * srcSide + ix1) * 4;
                const o01 = (iy1 * srcSide + ix0) * 4;
                const o11 = (iy1 * srcSide + ix1) * 4;
                const w00 = (1 - fx) * (1 - fy);
                const w10 = fx * (1 - fy);
                const w01 = (1 - fx) * fy;
                const w11 = fx * fy;
                sr = Math.round(src[o00] * w00 + src[o10] * w10 + src[o01] * w01 + src[o11] * w11);
                sg = Math.round(src[o00 + 1] * w00 + src[o10 + 1] * w10 + src[o01 + 1] * w01 + src[o11 + 1] * w11);
                sb = Math.round(src[o00 + 2] * w00 + src[o10 + 2] * w10 + src[o01 + 2] * w01 + src[o11 + 2] * w11);
                srcA = Math.round(src[o00 + 3] * w00 + src[o10 + 3] * w10 + src[o01 + 3] * w01 + src[o11 + 3] * w11);
            }
            const sa = Math.round(srcA * cov);
            if (sa <= 0) continue;
            const doff = (py * cv.w + px) * 4;
            if (sa >= 254) {
                dst[doff] = sr;
                dst[doff + 1] = sg;
                dst[doff + 2] = sb;
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((sr * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((sg * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((sb * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
    cv.strokeRoundRect(ox, oy, side, side, rad, 1, [255, 255, 255, 52]);
}

function paintEllipticalGlow(cv, cx, cy, rx, ry, rgb, peakAlpha) {
    if (!rgb || peakAlpha <= 0 || rx <= 0 || ry <= 0) return;
    const r0 = rgb[0];
    const g0 = rgb[1];
    const b0 = rgb[2];
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + ry));
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invRy;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invRx;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const sa = Math.round(peakAlpha * fall * fall);
            if (sa <= 0) continue;
            const doff = (rowOff + x) * 4;
            const da = d[doff + 3];
            if (da === 0) {
                d[doff] = r0;
                d[doff + 1] = g0;
                d[doff + 2] = b0;
                d[doff + 3] = sa;
            } else {
                const inv = 255 - sa;
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    d[doff] = Math.round((r0 * sa + ((d[doff] * da * inv) / 255)) / outA);
                    d[doff + 1] = Math.round((g0 * sa + ((d[doff + 1] * da * inv) / 255)) / outA);
                    d[doff + 2] = Math.round((b0 * sa + ((d[doff + 2] * da * inv) / 255)) / outA);
                    d[doff + 3] = outA;
                }
            }
        }
    }
}

function blitRgbaSprite(cv, ox, oy, sprite) {
    if (!sprite || !sprite.d || !sprite.w || !sprite.h) return;
    const sw = sprite.w;
    const sh = sprite.h;
    const src = sprite.d;
    const dst = cv.d;
    const xStart = Math.max(0, -ox);
    const xEnd = Math.min(sw, cv.w - ox);
    const yStart = Math.max(0, -oy);
    const yEnd = Math.min(sh, cv.h - oy);
    for (let y = yStart; y < yEnd; y++) {
        const dstRow = (oy + y) * cv.w;
        const srcRow = y * sw;
        for (let x = xStart; x < xEnd; x++) {
            const so = (srcRow + x) * 4;
            const sa = src[so + 3];
            if (sa === 0) continue;
            const doff = (dstRow + ox + x) * 4;
            if (sa >= 254) {
                dst[doff] = src[so];
                dst[doff + 1] = src[so + 1];
                dst[doff + 2] = src[so + 2];
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((src[so] * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((src[so + 1] * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((src[so + 2] * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
}

function drawValueWithUnitCentered(cv, valStr, unitStr, cx, baselineY, valSize, unitSize, valCol, unitCol) {
    if (!unitStr) {
        drawTextOutline(cv, valStr, cx, baselineY, valSize, valCol, { font: 'num', align: 'center' });
        return;
    }
    const gap = 5;
    const vw = cv.textWidth(valStr, valSize, { font: 'num' });
    const uw = cv.textWidth(unitStr, unitSize, { font: 'bold' });
    const x0 = Math.round(cx - (vw + gap + uw) / 2);
    drawTextOutline(cv, valStr, x0, baselineY, valSize, valCol, { font: 'num', align: 'left' });
    drawTextOutline(cv, unitStr, x0 + vw + gap, baselineY - 1, unitSize, unitCol, { font: 'bold', align: 'left' });
}

/**
 * Shared universal abstract top-down vehicle schematic + 4-corner TPMS renderer used by both
 * Vehicle Health and Tire Pressure Alert views so front/rear orientation is immediately clear
 * across all BMW body styles without FL/FR/RL/RR text. Healthy wheels stay calm monochrome
 * graphite-silver and light up in amber/red only when attention is needed.
 */
function drawTopDownCarTpms(cv, opts) {
    const midX = opts.midX;
    const topCarY = opts.topCarY;
    const tpMap = opts.tpMap || {};
    const units = opts.units;
    const severityFn = opts.severityFn;
    const isTempOnlyFn = opts.isTempOnlyFn || null;
    const isBar = Boolean(units && units.pressUnit === 'bar');
    const unitStr = isBar ? 'bar' : 'psi';

    const schematic = getCarTopSchematic();
    const carW = schematic ? schematic.w : 108;
    const carH = schematic ? schematic.h : 216;
    const carX = midX - Math.round(carW / 2);

    const frontCy = topCarY + (schematic ? schematic.frontAxleY : 47);
    const rearCy = topCarY + (schematic ? schematic.rearAxleY : 167);
    const barW = 11;
    const barH = 34;
    // Tuck inner ~3.5px of each wheel behind the sculpted fender contour so wheels feel integrated
    const leftBarX = carX + 7;
    const rightBarX = carX + carW - 7 - barW;
    const leftTickX0 = leftBarX - 18;
    const rightTickX0 = rightBarX + barW + 4;
    const leftTextX = leftTickX0 - 7;
    const rightTextX = rightTickX0 + 14 + 7;

    const corners = [
        { key: 'FL', side: 'left', wx: leftBarX, cy: frontCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'FR', side: 'right', wx: rightBarX, cy: frontCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
        { key: 'RL', side: 'left', wx: leftBarX, cy: rearCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'RR', side: 'right', wx: rightBarX, cy: rearCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
    ];

    const cornerStates = [];
    let anyLive = false;
    for (let i = 0; i < corners.length; i++) {
        const c = corners[i];
        const it = tpMap[c.key] || null;
        const sev = severityFn(c.key, it);
        if (sev !== 'none') anyLive = true;
        cornerStates.push({ c, it, sev });
    }

    // 1. Soft dark studio ground shadow beneath the vehicle chassis
    paintEllipticalGlow(cv, midX, topCarY + Math.round(carH * 0.52), 56, Math.round(carH * 0.54), [2, 5, 10], 145);

    // 2. Localized warning aura blooming from any alerting wheel arch (behind wheels & body)
    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        if (st.sev === 'red' || st.sev === 'amber') {
            const gcx = st.c.wx + Math.round(barW / 2);
            const gRgb = st.sev === 'red' ? [239, 68, 68] : [255, 179, 71];
            paintEllipticalGlow(cv, gcx, st.c.cy, 34, 42, gRgb, st.sev === 'red' ? 105 : 88);
        }
    }

    // 3. Integrated wheels drawn BEFORE the body silhouette so inner edges tuck cleanly under the fenders
    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const sev = st.sev;
        const wy = c.cy - Math.round(barH / 2);

        if (sev === 'red' || sev === 'amber') {
            const haloCol = sev === 'red' ? [239, 68, 68, 110] : [255, 179, 71, 95];
            const fillCol = sev === 'red' ? [239, 68, 68, 255] : [255, 179, 71, 255];
            cv.roundRect(c.wx - 2, wy - 2, barW + 4, barH + 4, 6, haloCol);
            cv.roundRect(c.wx, wy, barW, barH, 4, fillCol);
        } else if (sev === 'ok') {
            // Calm monochrome satin graphite tire with crisp silver-white contour (neutral when healthy)
            cv.roundRect(c.wx, wy, barW, barH, 4, [38, 46, 58, 245]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.5, [196, 210, 226, 225]);
        } else {
            // Waiting for rolling TPMS signal: understated translucent outline
            cv.roundRect(c.wx, wy, barW, barH, 4, [16, 22, 32, 165]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.2, [86, 102, 122, 140]);
        }
    }

    // 4. Universal anti-aliased abstract top-down vehicle schematic blitted over inner wheel edges
    if (schematic) {
        blitRgbaSprite(cv, carX, topCarY, schematic);
    }

    // 5. Delicate hairline callout ticks and clean 2-line corner readouts (no FL/FR/RL/RR clutter)
    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const it = st.it;
        const sev = st.sev;

        const tickCol = sev === 'red' ? [239, 68, 68, 215]
            : (sev === 'amber' ? [255, 179, 71, 205]
                : (sev === 'ok' ? [142, 160, 182, 105] : [84, 100, 120, 75]));
        cv.fillRect(c.tickX, c.cy - 1, 14, 2, tickCol);

        const hasPress = Boolean(it && typeof it.pressureBar === 'number' && isFinite(it.pressureBar) && it.pressureBar > 0.1 && it.pressureBar <= 7);
        const hasTemp = Boolean(it && typeof it.tempC === 'number' && isFinite(it.tempC) && it.tempC >= -45 && it.tempC <= 160);
        const isTempOnly = Boolean(isTempOnlyFn && isTempOnlyFn(c.key, it));
        const pLow = hasPress && (
            (typeof it.targetBar === 'number' && it.targetBar > 0.5 && (it.targetBar - it.pressureBar) >= 0.28) ||
            it.pressureBar < 1.72
        );
        const pCol = (isTempOnly && !pLow)
            ? COL.white
            : (sev === 'red' ? COL.red : (sev === 'amber' ? COL.amber : (hasPress ? COL.white : '#6e849c')));
        const uCol = (isTempOnly && !pLow)
            ? '#8aa3be'
            : (sev === 'red' ? '#f87171' : (sev === 'amber' ? '#f6ba67' : '#8aa3be'));
        const tCol = isTempOnly
            ? (sev === 'red' ? COL.red : COL.amber)
            : ((hasTemp && it.tempC >= 85) ? (it.tempC >= 98 ? COL.red : COL.amber) : '#84a9ce');

        const line1Y = c.cy + 8;
        const line2Y = c.cy + 32;
        if (hasPress) {
            const numStr = isBar ? it.pressureBar.toFixed(1) : String(Math.round(it.pressureBar * 14.5038));
            const numSz = 38;
            const unitSz = 16;
            const gap = 4;
            if (c.align === 'right') {
                const uw = cv.textWidth(unitStr, unitSz, { font: 'bold' });
                drawTextOutline(cv, unitStr, c.tx, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'right' });
                drawTextOutline(cv, numStr, c.tx - uw - gap, line1Y, numSz, pCol, { font: 'num', align: 'right' });
            } else {
                const vw = cv.textWidth(numStr, numSz, { font: 'num' });
                drawTextOutline(cv, numStr, c.tx, line1Y, numSz, pCol, { font: 'num', align: 'left' });
                drawTextOutline(cv, unitStr, c.tx + vw + gap, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'left' });
            }
        } else {
            drawTextOutline(cv, '--', c.tx, line1Y - 2, 34, '#6e849c', { font: 'num', align: c.align });
        }

        if (hasTemp) {
            drawTextOutline(cv, formatTemp(it.tempC, units).text, c.tx, line2Y, isTempOnly ? 23 : 20, tCol, { font: 'bold', align: c.align });
        }
    }

    return { anyLive, carBottomY: topCarY + carH };
}

function resolveTempGaugeMode(settingVal, profile) {
    const raw = settingVal || 'auto';
    if (raw === 'off') return 'off';
    const vt = (profile && profile.vehicleType) || 'phev';
    if (vt === 'phev') return 'off';
    if (raw === 'auto') return vt === 'bev' ? 'batt' : 'coolant';
    if (vt === 'bev') return raw === 'batt' ? 'batt' : 'off';
    return (raw === 'oil' || raw === 'coolant') ? raw : 'off';
}

function resolveCornerLeftMode(settingVal, profile, t, tempGaugeMode) {
    const vt = (profile && profile.vehicleType) || 'phev';
    const mode = resolveEffectiveOption('cornerLeftDisplay', settingVal || 'auto', vt);
    if (mode === 'off') return 'off';
    if (mode !== 'auto') return mode;
    if (vt === 'bev') {
        if (t && typeof t.soc12 === 'number' && isFinite(t.soc12)) return 'soc12';
        if (t && typeof t.v12 === 'number' && isFinite(t.v12)) return 'v12';
        return 'soc12';
    }
    if (vt === 'ice') {
        if (tempGaugeMode === 'coolant') {
            const isManual = Boolean(profile && profile.manualGearbox);
            if (!isManual && t && typeof t.gearboxOilC === 'number' && isFinite(t.gearboxOilC)) {
                return 'oil_gbx';
            }
            return 'oil';
        }
        return 'oil_cool';
    }
    return 'oil_cool';
}

function resolveBrakeIndicatorMode(settingVal, profile) {
    const raw = settingVal || 'auto';
    if (raw === 'off') return 'off';
    if (raw === 'bar_num' || raw === 'bar_only') return raw;
    const vt = (profile && profile.vehicleType) || 'phev';
    return vt === 'ice' ? 'off' : 'bar_num';
}

function resolveHudLine3Mode(settingVal, profile) {
    const vt = (profile && profile.vehicleType) || 'phev';
    const raw = resolveEffectiveOption('hudLine3', settingVal || 'auto', vt);
    if (raw !== 'auto') return raw;
    return vt === 'ice' ? 'off' : 'brake';
}

function resolveCornerRightMode(settingVal, profile, t, hvSocGaugeOn) {
    const vt = (profile && profile.vehicleType) || 'phev';
    const mode = resolveEffectiveOption('cornerRightDisplay', settingVal || 'auto', vt);
    if (mode === 'off') return 'off';
    if (mode !== 'auto') return mode;
    if (vt === 'bev') {
        // BEV shows 12V % on bottom-left and BAT temp in right gauge -> default bottom-right to live HV Pack Voltage (auto-hides if unavailable)
        if (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) return 'hv_volts';
        return 'off';
    }
    const isPhev = vt === 'phev';
    // Bottom-right auto-selects 12V % (or 12V V) on PHEV & ICE
    if (t && typeof t.soc12 === 'number' && isFinite(t.soc12)) return 'soc12';
    if (t && typeof t.v12 === 'number' && isFinite(t.v12)) return 'v12';
    if (isPhev) {
        if (hvSocGaugeOn === false) return 'soc';
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) return 'batt';
        return 'soc12';
    }
    return 'iat';
}

function formatCornerRightMetric(t, units, mode, lang, tempThresh) {
    const thresh = (tempThresh && typeof tempThresh === 'object') ? tempThresh : resolveTempThresholds(null);
    let tag = '12V';
    let valText = '--';
    let col = COL.dim;

    if (mode === 'soc12') {
        tag = '12V';
        if (typeof t.soc12 === 'number' && isFinite(t.soc12)) {
            const pct12 = clamp(Math.round(t.soc12), 0, 100);
            valText = pct12 + '%';
            col = pct12 < 40 ? COL.red : (pct12 < 55 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'hv_volts') {
        tag = tr(lang, 'ov.tag.hv', 'HV');
        if (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) {
            valText = Math.round(t.hvVolts) + 'V';
            col = t.hvVolts < 315 ? COL.amber : COL.white;
        } else {
            valText = '--V';
        }
    } else if (mode === 'oil') {
        tag = tr(lang, 'ov.tag.oil', 'OIL');
        valText = formatTemp(t.oilTempC, units).text;
        if (typeof t.oilTempC === 'number' && isFinite(t.oilTempC)) {
            col = t.oilTempC < thresh.coldOilC ? COL.icyBlue
                : (t.oilTempC >= thresh.oilWarnC + 14 ? COL.red
                    : (t.oilTempC >= thresh.oilWarnC ? COL.amber : COL.white));
        }
    } else if (mode === 'soc') {
        tag = tr(lang, 'ov.soc', 'SOC');
        if (typeof t.soc === 'number' && isFinite(t.soc)) {
            const pct = clamp(Math.round(t.soc), 0, 100);
            valText = pct + '%';
            col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'batt') {
        tag = tr(lang, 'ov.tag.batt', 'BAT');
        valText = formatTemp(t.battTempC, units).text;
        if (typeof t.battTempC === 'number') {
            col = t.battTempC < 18 ? COL.icyBlue
                : t.battTempC > 32 ? (t.battTempC >= 40 ? COL.red : COL.amber)
                : COL.white;
        }
    } else if (mode === 'gbx') {
        tag = tr(lang, 'ov.tag.gbx', 'GBX');
        valText = formatTemp(t.gearboxOilC, units).text;
        col = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC + 10)
            ? COL.red
            : ((typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC) ? COL.amber : COL.white);
    } else if (mode === 'v12') {
        tag = '12V';
        valText = (typeof t.v12 === 'number' && isFinite(t.v12)) ? (t.v12.toFixed(1) + 'V') : '--';
        col = (typeof t.v12 === 'number' && t.v12 < 12.1) ? COL.amber : COL.white;
    } else if (mode === 'cabin') {
        tag = tr(lang, 'ov.tag.cabin', 'CAB');
        valText = formatTemp(t.cabinTempC, units).text;
        col = cabinHvacPalette(t.cabinHvacMode).val;
    } else {
        tag = tr(lang, 'ov.tag.iat', 'IAT');
        valText = formatTemp(t.iatC, units).text;
        col = COL.white;
    }
    return { tag, valText, col };
}

function formatLeadHeadwayParts(lead, units, mode) {
    if (!lead || !lead.active || typeof lead.gapM !== 'number' || !isFinite(lead.gapM)) return null;
    const isMi = units && units.distUnit === 'mi';
    const isMph = units && units.speedUnit === 'mph';
    let distStr;
    if (isMi) {
        const ft = Math.round(lead.gapM * 3.28084);
        distStr = ft >= 528 ? ((lead.gapM * 0.000621371).toFixed(1) + ' mi') : (ft + ' ft');
    } else {
        distStr = lead.gapM < 10 ? (lead.gapM.toFixed(1) + ' m') : (Math.round(lead.gapM) + ' m');
    }

    const hasHw = typeof lead.headwaySec === 'number' && isFinite(lead.headwaySec);
    const primaryStr = hasHw ? (lead.headwaySec.toFixed(1) + 's') : distStr;
    const primaryCol = hasHw
        ? (lead.headwaySec < 1.0 ? COL.red : (lead.headwaySec < 1.5 ? COL.amber : COL.cyan))
        : (lead.gapM < 3.0 ? COL.amber : COL.cyan);
    const isCompact = mode === 'compact';
    const secDistStr = (!isCompact && hasHw) ? distStr : '';

    let deltaStr = '';
    let deltaCol = COL.softBlue;
    if (mode === 'full' && typeof lead.relSpeedKmh === 'number' && isFinite(lead.relSpeedKmh)) {
        const rv = Math.round(isMph ? lead.relSpeedKmh * 0.621371 : lead.relSpeedKmh);
        const dead = isMph ? 2 : 3;
        if (Math.abs(rv) >= dead) {
            deltaStr = (rv > 0 ? '+' : '') + rv + (isMph ? ' mph' : ' km/h');
            deltaCol = rv <= (isMph ? -10 : -16) ? COL.red : (rv < 0 ? COL.amber : COL.softBlue);
        }
    }
    return { primaryStr, primaryCol, secDistStr, deltaStr, deltaCol, distStr, singleLine: isCompact || (!secDistStr && !deltaStr) };
}

class OverlayRenderer {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {} };
        this.onReady = typeof o.onReady === 'function' ? o.onReady : null;
        installStockBmwFonts(fontsMod, { cacheDir: o.dataDir, fontDir: o.fontDir, log: this.log });
        this.socketPath = o.socketPath || process.env.CLUSTER_METRICS_SOCKET || process.env.HUD_CLUSTER_SOCKET || DEFAULT_PATH;
        this.confDir = o.confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
        this.wazeStatusPath = o.wazeStatusPath || process.env.WAZE_STATUS_PATH || DEFAULT_WAZE_STATUS;
        this.ClusterRenderCtor = o.ClusterRender || ClusterRender;
        this.isBench = Boolean(o.allowPanel || process.env.CLUSTER_METRICS_BENCH === '1');
        this.cr = null;
        this.connected = false;
        this.ready = false;
        this.targets = '';
        this.layers = {}; // name -> { ref, target, rect, cv, prevBuf, visible }
        this.refused = [];
        this.wazeShowing = false;
        this._lastSleepYield = false;
        this.lastWazeCheck = 0;
        this.slotStatus = inspectClusterSlotConfig(this.confDir);
        this._lastSlotConfAt = Date.now();
        this.bytesSent = 0;
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this._lastMediaStaticKey = '';
        this.lastRightDotsKey = '';
        this._wasCharging = false;
        this._bcBase = 0;
        this._bcInitDone = false;
        this._forceRebaseOnInit = false;
        this._lastBcStepSeen = null;
        this._pageDotsStartMs = -Infinity;
        this._activeAlertKey = '';
        this._alertBcBase = 0;
        this._alertDismissed = false;
        this._alertCycleStartMs = 0;
        this._hudNavAlertId = '';
        this._hudNavAlertFirstMs = 0;
        this._iceChgState = {};
        this._evPeakKw = 0;
        this._evPeakRegenKw = 0;
        this._gearDigitCache = Object.create(null);
        this._gearDigitCacheStats = { hits: 0, misses: 0 };
        this._posGuideCount = 0;
        this._drainHookedSock = null;
        this.budget = { capKb: 0, maxKb: 0, reason: '' };
        this.quarantine = '';
        this._lastRwPaintMs = 0;
        this._lastRwPagePainted = '';
        this.lastSummary = {};
    }

    resetStartupWidget(forceRebase) {
        this._bcInitDone = false;
        this._forceRebaseOnInit = Boolean(forceRebase);
    }

    canUsePanel() {
        return this.isBench || this.slotStatus.safe;
    }

    isPageDotsFading(nowMs) {
        if (this._canUseDotsGpu() && this.layers.right_dots && this.layers.right_dots.isEffect) return false;
        if (!(this._pageDotsStartMs > 0)) return false;
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const age = now - this._pageDotsStartMs;
        return age >= PAGE_DOTS_HOLD_MS && age < PAGE_DOTS_TOTAL_MS;
    }

    pixelBytesTotal() {
        let sum = 0;
        const keys = Object.keys(this.layers);
        for (let i = 0; i < keys.length; i++) {
            const l = this.layers[keys[i]];
            if (l.isEffect && !l.assetRef) continue;
            const r = l.rect;
            sum += r.w * r.h * 8; // Compositor counts image layers and rgba8 assets 2x RGBA
        }
        return sum;
    }

    _canUseDotsGpu() {
        return Boolean(
            this.cr &&
            typeof this.cr.effect === 'function' &&
            typeof this.cr.asset === 'function' &&
            typeof this.cr.bind === 'function' &&
            typeof this.cr.uniform === 'function' &&
            typeof this.cr.animate === 'function'
        );
    }

    _ensureDotsGpuLayer(rect) {
        const existing = this.layers.right_dots;
        if (existing && existing.isEffect) {
            if (!existing.cv) {
                existing.cv = new Canvas(existing.rect.w, existing.rect.h);
                existing.prevBuf = null;
                existing.paintKey = '';
            }
            if (existing.rect.x !== rect.x || existing.rect.y !== rect.y) {
                existing.rect.x = rect.x;
                existing.rect.y = rect.y;
                if (this.cr) this.cr.set(existing.ref, { x: rect.x, y: rect.y });
            }
            return existing;
        }
        if (!this.cr) return null;
        const assetRef = this.cr.asset({
            target: 'panel',
            format: 'rgba8',
            w: rect.w,
            h: rect.h,
            sampling: 'nearest',
            wrap: 'clamp',
        });
        if (!assetRef) return null;
        const ref = this.cr.effect({
            target: 'panel',
            klass: 'overlay',
            z: 16,
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
            visible: false,
            contend: true,
            fs: DOTS_FADE_FS,
        });
        if (!ref) {
            if (typeof this.cr.drop === 'function') this.cr.drop(assetRef);
            return null;
        }
        this.cr.bind(ref, 'u_tex', assetRef);
        this.cr.uniform(ref, 'u_alpha', [1]);
        const entry = {
            ref,
            assetRef,
            isEffect: true,
            fadeAnimId: 0,
            lastAnimStartMs: -Infinity,
            target: 'panel',
            rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
            cv: new Canvas(rect.w, rect.h),
            prevBuf: null,
            paintKey: '',
            hiddenSinceMs: 0,
            visible: false,
            contend: true,
        };
        this.layers.right_dots = entry;
        return entry;
    }

    _canUseBrakeGpu() {
        return Boolean(
            this.cr &&
            typeof this.cr.effect === 'function' &&
            typeof this.cr.uniform === 'function'
        );
    }

    _ensureBrakeGpuLayer(rect) {
        const existing = this.layers.brake_rail;
        if (existing && existing.isEffect) {
            if (existing.rect.x !== rect.x || existing.rect.y !== rect.y) {
                existing.rect.x = rect.x;
                existing.rect.y = rect.y;
                if (this.cr) this.cr.set(existing.ref, { x: rect.x, y: rect.y });
            }
            return existing;
        }
        if (!this.cr) return null;
        const ref = this.cr.effect({
            target: 'panel',
            klass: 'overlay',
            z: 13,
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
            visible: false,
            contend: true,
            fs: BRAKE_RAIL_FS,
        });
        if (!ref) return null;
        const entry = {
            ref,
            assetRef: 0,
            isEffect: true,
            target: 'panel',
            rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
            cv: null,
            prevBuf: null,
            paintKey: '',
            hiddenSinceMs: 0,
            visible: false,
            contend: true,
        };
        this.layers.brake_rail = entry;
        return entry;
    }

    layerCount() {
        return Object.keys(this.layers).length;
    }

    _readWazeStatus(nowMs) {
        const pollMs = this._wazeFilePresent ? 500 : 1500;
        if (this.lastWazeCheck > 0 && nowMs >= this.lastWazeCheck && nowMs - this.lastWazeCheck < pollMs) return this.wazeShowing;
        this.lastWazeCheck = nowMs;
        try {
            const st = JSON.parse(fs.readFileSync(this.wazeStatusPath, 'utf8'));
            this._wazeFilePresent = true;
            this.wazeShowing = Boolean(st && st.state === 'showing' && st.target === 'map');
        } catch (e) {
            this._wazeFilePresent = false;
            this.wazeShowing = false;
        }
        return this.wazeShowing;
    }

    _ensureLayer(name, opts) {
        const desiredContend = opts.contend !== undefined ? Boolean(opts.contend) : true;
        const existing = this.layers[name];
        if (existing) {
            if (!existing.cv) {
                existing.cv = new Canvas(existing.rect.w, existing.rect.h);
                existing.prevBuf = null;
                existing.paintKey = '';
            }
            const patch = {};
            let dirty = false;
            if (existing.rect.x !== opts.x || existing.rect.y !== opts.y) {
                existing.rect.x = opts.x;
                existing.rect.y = opts.y;
                patch.x = opts.x;
                patch.y = opts.y;
                dirty = true;
            }
            if (opts.contend !== undefined && existing.contend !== desiredContend) {
                existing.contend = desiredContend;
                patch.contend = desiredContend;
                dirty = true;
            }
            if (opts.preload !== undefined && this.cr && this.cr.preload) {
                const desiredPreload = Boolean(opts.preload);
                if (Boolean(existing.preload) !== desiredPreload) {
                    existing.preload = desiredPreload;
                    patch.preload = desiredPreload;
                    dirty = true;
                }
            }
            if (dirty && this.cr) this.cr.set(existing.ref, patch);
            return existing;
        }
        if (!this.cr) return null;
        const desiredPreload = Boolean(this.cr.preload && opts.preload);
        const imgOpts = {
            target: opts.target,
            klass: opts.klass || 'overlay',
            z: opts.z || 10,
            x: opts.x,
            y: opts.y,
            w: opts.w,
            h: opts.h,
            iw: opts.w,
            ih: opts.h,
            visible: opts.visible !== false,
            contend: desiredContend,
        };
        if (desiredPreload) imgOpts.preload = true;
        const ref = this.cr.image(imgOpts);
        if (!ref) return null;
        const entry = {
            ref,
            target: opts.target,
            rect: { x: opts.x, y: opts.y, w: opts.w, h: opts.h },
            cv: new Canvas(opts.w, opts.h),
            prevBuf: null,
            paintKey: '',
            hiddenSinceMs: 0,
            visible: opts.visible !== false,
            contend: desiredContend,
            preload: desiredPreload,
        };
        this.layers[name] = entry;
        return entry;
    }

    _setVisible(name, vis, nowMs) {
        const l = this.layers[name];
        if (!l) return;
        l._wantVisible = Boolean(vis);
        if (vis) {
            l.hiddenSinceMs = 0;
        } else if (!l.hiddenSinceMs) {
            l.hiddenSinceMs = typeof nowMs === 'number' ? nowMs : Date.now();
        }
        if (l.visible !== vis) {
            l.visible = vis;
            if (this.cr) this.cr.set(l.ref, { visible: vis });
        }
    }

    _syncTargetPreload(target, anchorNames, wantPreload) {
        if (!this.cr || !this.cr.preload) return;
        let anchorName = '';
        if (wantPreload) {
            for (let i = 0; i < anchorNames.length; i++) {
                const n = anchorNames[i];
                const l = this.layers[n];
                if (l && l.target === target) {
                    anchorName = n;
                    break;
                }
            }
        }
        const names = Object.keys(this.layers);
        for (let i = 0; i < names.length; i++) {
            const n = names[i];
            const l = this.layers[n];
            if (!l || l.target !== target) continue;
            const desired = Boolean(wantPreload && n === anchorName);
            if (Boolean(l.preload) !== desired) {
                l.preload = desired;
                this.cr.set(l.ref, { preload: desired });
            }
        }
    }

    _reclaimIdleLayerBuffers(nowMs) {
        if (!this.cr) return;
        const names = Object.keys(this.layers);
        for (let i = 0; i < names.length; i++) {
            const n = names[i];
            const l = this.layers[n];
            if (!l || l.visible || l._wantVisible || !l.hiddenSinceMs) continue;
            if (nowMs - l.hiddenSinceMs < LAYER_IDLE_RELEASE_MS) continue;
            if (l.cv || l.prevBuf) {
                l.cv = null;
                l.prevBuf = null;
                l.paintKey = '';
                if (n === 'right_widget') { this.lastRightWidgetKey = ''; this._lastMediaStaticKey = ''; }
                else if (n === 'right_dots') this.lastRightDotsKey = '';
                else if (n === 'hud_road') this.lastHudRoadKey = '';
                else if (n === 'hud_nav') this.lastHudNavKey = '';
            }
        }
    }

    _layerNeedsPaint(l, key) {
        if (!l || !l.cv) return true;
        if (l.paintKey !== key) return true;
        if (this.cr && !l.prevBuf) return true;
        return false;
    }

    _finishLayer(name, l, painted, forceWhole, dirtyBand) {
        if (painted || (this.cr && !l.prevBuf)) {
            this._uploadAndShow(name, forceWhole, dirtyBand);
        } else {
            l._wantVisible = true;
            if (!l.visible) this._setVisible(name, true);
        }
    }

    _flushPendingVisible() {
        const names = Object.keys(this.layers);
        let anyStillQueued = false;
        for (let i = 0; i < names.length; i++) {
            const n = names[i];
            const l = this.layers[n];
            if (!l || !l._wantVisible || l.visible) continue;
            const crLayer = (this.cr && this.cr.layers && typeof this.cr.layers.get === 'function')
                ? this.cr.layers.get(l.assetRef || l.ref) : null;
            const queued = Boolean(crLayer && (crLayer.whole || (crLayer.dirty && crLayer.dirty.length > 0)));
            if (queued) {
                anyStillQueued = true;
            } else {
                this._setVisible(n, true);
            }
        }
        if (anyStillQueued) this._hookDrainFlush();
    }

    _hookDrainFlush() {
        const sock = this.cr && this.cr.sock;
        if (!sock || typeof sock.once !== 'function' || this._drainHookedSock === sock) return;
        this._drainHookedSock = sock;
        sock.once('drain', () => {
            if (this._drainHookedSock === sock) this._drainHookedSock = null;
            this._flushPendingVisible();
        });
    }

    _uploadAndShow(name, forceWhole, dirtyBand) {
        const l = this.layers[name];
        if (!l) return;
        // Upload fresh pixels BEFORE flipping visible=true so cluster-render never displays
        // a previously hidden page's stale GPU texture (e.g. Health flashing when cycling
        // from the empty 'off' page back to Media).
        this._upload(name, forceWhole, dirtyBand);
        l._wantVisible = true;
        if (!l.visible && this.cr && this.cr.layers && typeof this.cr.layers.get === 'function') {
            const crLayer = this.cr.layers.get(l.assetRef || l.ref);
            const stillQueued = Boolean(crLayer && (crLayer.whole || (crLayer.dirty && crLayer.dirty.length > 0)));
            if (stillQueued) {
                this._hookDrainFlush();
                return;
            }
        }
        this._setVisible(name, true);
    }

    _upload(name, forceWhole, dirtyBand) {
        const l = this.layers[name];
        if (!l || !l.cv || !this.cr) return;
        const targetRef = l.assetRef || l.ref;
        const nowBuf = Buffer.from(l.cv.d.buffer, l.cv.d.byteOffset, l.cv.d.length);
        if (forceWhole || !l.prevBuf || l.prevBuf.length !== nowBuf.length) {
            this.cr.pixels(targetRef, null, nowBuf);
            if (l.prevBuf && l.prevBuf.length === nowBuf.length) {
                nowBuf.copy(l.prevBuf);
            } else {
                l.prevBuf = Buffer.from(nowBuf);
            }
            this.bytesSent += nowBuf.length;
            return;
        }
        const hasBand = Boolean(dirtyBand && typeof dirtyBand.y0 === 'number' && typeof dirtyBand.y1 === 'number');
        const rowBytes = l.rect.w * 4;
        if (hasBand) {
            const b0 = Math.max(0, Math.floor(dirtyBand.y0)) * rowBytes;
            const b1 = Math.min(l.rect.h, Math.ceil(dirtyBand.y1)) * rowBytes;
            if (b1 <= b0 || l.prevBuf.compare(nowBuf, b0, b1, b0, b1) === 0) return;
        } else if (l.prevBuf.equals(nowBuf)) {
            return;
        }
        const y0 = hasBand ? dirtyBand.y0 : 0;
        const y1 = hasBand ? dirtyBand.y1 : l.rect.h;
        const rects = diffRects(l.prevBuf, nowBuf, l.rect.w, l.rect.h, y0, y1, 8, this);
        if (!rects.length) return;
        let dirtyBytes = 0;
        for (let i = 0; i < rects.length; i++) dirtyBytes += rects[i].w * rects[i].h * 4;
        if (dirtyBytes > nowBuf.length * 0.72) {
            this.cr.pixels(targetRef, null, nowBuf);
            this.bytesSent += nowBuf.length;
            if (hasBand) {
                const b0 = Math.max(0, Math.floor(dirtyBand.y0)) * rowBytes;
                const b1 = Math.min(l.rect.h, Math.ceil(dirtyBand.y1)) * rowBytes;
                nowBuf.copy(l.prevBuf, b0, b0, b1);
            } else {
                nowBuf.copy(l.prevBuf);
            }
        } else {
            const packed = packRects(nowBuf, l.rect.w, rects, this);
            this.cr.pixels(targetRef, rects, packed);
            this.bytesSent += packed.length;
            for (let i = 0; i < rects.length; i++) {
                const r = rects[i];
                const rLen = r.w * 4;
                for (let y = 0; y < r.h; y++) {
                    const off = ((r.y + y) * l.rect.w + r.x) * 4;
                    nowBuf.copy(l.prevBuf, off, off, off + rLen);
                }
            }
        }
    }

    connect() {
        if (this.cr) return;
        const cr = new this.ClusterRenderCtor('cluster_metrics', this.socketPath);
        this.cr = cr;
        cr.on('ready', () => {
            this.ready = true;
            this.connected = true;
            this.quarantine = '';
            this.targets = cr.targets || '';
            this.slotStatus = inspectClusterSlotConfig(this.confDir);
            this._lastSlotConfAt = Date.now();
            const keys = Object.keys(this.layers);
            for (let i = 0; i < keys.length; i++) {
                const lyr = this.layers[keys[i]];
                lyr.prevBuf = null;
                lyr.paintKey = '';
                if (lyr.lastAnimStartMs !== undefined) lyr.lastAnimStartMs = -Infinity;
                if (!cr.preload) lyr.preload = false;
            }
            this._flushPendingVisible();
            this.log.info('cluster-render ready (panelSlot=' + this.slotStatus.panelSlot + ', canPanel=' + this.canUsePanel() + ')');
            if (typeof this.onReady === 'function') {
                try { this.onReady(); } catch (e) { /* ignore */ }
            }
        });
        cr.on('disconnected', () => {
            this.ready = false;
            this.connected = false;
            this.quarantine = '';
            this.budget = { capKb: 0, maxKb: 0, reason: '' };
            this._drainHookedSock = null;
        });
        cr.on('budget', (capKb, maxKb, reason) => {
            const nextCap = Number(capKb) || 0;
            const nextMax = Number(maxKb) || 0;
            const nextReason = String(reason || '');
            const prevCap = this.budget.capKb;
            this.budget = { capKb: nextCap, maxKb: nextMax, reason: nextReason };
            if (nextCap !== prevCap) {
                this.log.info('cluster-render budget cap=' + nextCap + '/' + nextMax + ' KB/s' + (nextReason ? (' (' + nextReason + ')') : ''));
            }
        });
        cr.on('quarantine', (reason) => {
            this.quarantine = String(reason || '');
            if (this.quarantine) {
                this.log.warn('cluster-render quarantine: ' + this.quarantine);
            }
        });
        cr.on('layer', (ref, state, reason) => {
            if (state === 'error') {
                this.log.warn('cluster-render layer error ref=' + ref + ': ' + (reason || 'unknown'));
            }
        });
        cr.on('refused', (op, ref, reason) => {
            const msg = op + ' ref=' + ref + ': ' + reason;
            if (this.refused.length < 16) this.refused.push(msg);
            this.log.warn('cluster-render refused ' + msg);
        });
        cr.connect();
    }

    /**
     * Draw all enabled zones offscreen into Canvases and upload changed regions to cluster-render.
     * Safe to invoke headlessly in unit tests (when connect() hasn't been called).
     */
    render(model, settingsObj, nowMs) {
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        if (this.quarantine) {
            this.lastSummary = {
                quarantined: true,
                quarantineReason: this.quarantine,
                panelAllowed: false,
                showHud: false,
                showMapOverlay: false,
            };
            return;
        }
        const s = settingsObj || {};
        if (!this._lastSlotConfAt || (now - this._lastSlotConfAt) >= SLOT_CONF_POLL_MS || now < this._lastSlotConfAt) {
            this.slotStatus = inspectClusterSlotConfig(this.confDir);
            this._lastSlotConfAt = now;
        }
        const hudAvailable = s.forceHud === true || !(model && model.profile && model.profile.hasHud === false);
        const modes = resolveDisplayModes(s, { hudAvailable });
        const wantHud = modes.wantHud;
        const wantCluster = modes.wantCluster;

        const units = model.units;
        const profile = model.profile;
        const t = model.telemetry || {};
        const eff = model.efficiency || {};
        const lang = normalizeActiveLang(model && model.lang);

        // Unified Cluster Display Mode:
        //   - 'panel_only' (Full Cluster): render all outer zones + Right-Wing Widgets on 0x203
        //     (falls back to 'map' only if 0x202 conflict is present).
        //   - 'map_only' (Center Map Area Only): never map 0x203 (leaves KOMBI4 native BC widget active).
        //   - 'off': cluster layers disabled (stock BMW cluster).
        const clusterSlotMode = modes.clusterMode;
        const canPanel = this.canUsePanel();
        const sleepYield = Boolean(!this.isBench && !t.demo && t.sleepActive);
        if (sleepYield !== this._lastSleepYield) {
            this._lastSleepYield = sleepYield;
            this.log.info(sleepYield
                ? ('[sleep-diag] releasing cluster/HUD layers (cond=' + String(t.carCondition !== undefined && t.carCondition !== null ? t.carCondition : '-') + ', locked=' + Boolean(t.carLocked) + ', huOff=' + Boolean(t.huOff) + ', diagParked=' + Boolean(t.diagParked) + ')')
                : '[sleep-diag] restoring cluster/HUD layers');
        }
        const phoneCallYield = Boolean(s.clusterCallYield === true && (t.callHoldActive || t.callActive));
        let panelAllowed = false;
        let showMapOverlay = false;
        if (wantCluster && !sleepYield && !phoneCallYield) {
            if (clusterSlotMode === 'map_only') {
                showMapOverlay = this._readWazeStatus(now);
            } else {
                panelAllowed = canPanel;
                showMapOverlay = !canPanel && s.fallbackMapBar !== false && this._readWazeStatus(now);
            }
        }

        // HUD navigation re-rendering, intersection mini-map auto-yield & road/safety alert auto-yield:
        const hudNavMode = s.hudNavMode || 'own_nav_minimap';
        const hn = t.hudNav || null;
        const ha = t.hudAlerts || null;
        const wocHudOn = Boolean(hn && hn.wocHudShowing);
        const miniMapOn = Boolean(hn && hn.miniMapActive);
        const fallbackNavOn = Boolean(hn && hn.noTurnFallback);
        const routeOn = Boolean((hn && hn.routeActive) || t.navRouteActive);
        const lanesOn = Boolean((hn && hn.hasLanes) || t.navHasLanes);
        const previewHudNavAlert = (model && model.previewHudNavAlert) ? model.previewHudNavAlert : null;
        const hudSafetyYield = Boolean(ha && ha.safetyYield);
        const hudYieldedToAlert = Boolean(ha && ha.yieldHud && (!previewHudNavAlert || hudSafetyYield));

        let hudYieldedToNav = false;
        let hudYieldReason = '';
        if (sleepYield) {
            hudYieldedToNav = true;
            hudYieldReason = 'sleep';
        } else if (hudYieldedToAlert) {
            hudYieldedToNav = true;
            hudYieldReason = ha.yieldReason || 'hud_alert';
        } else if (previewHudNavAlert) {
            // Active user preview of a HUD navigation/road alert shows directly on Cluster+ HUD
            hudYieldedToNav = false;
        } else if (hudNavMode === 'yield_route') {
            hudYieldedToNav = routeOn || wocHudOn;
            hudYieldReason = wocHudOn ? 'waze_hud' : (routeOn ? 'route' : '');
        } else if (!wocHudOn && hudNavMode === 'own_nav_minimap') {
            hudYieldedToNav = miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (fallbackNavOn ? 'bmw_nav_fallback' : '');
        } else if (!wocHudOn && hudNavMode === 'yield_lanes') {
            hudYieldedToNav = lanesOn || miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (lanesOn ? 'lanes' : (fallbackNavOn ? 'bmw_nav_fallback' : ''));
        }
        const showHud = wantHud && !hudYieldedToNav;
        const hasNavTurn = showHud && !wocHudOn && hudNavMode !== 'yield_route' && hudNavMode !== 'keep' &&
            Boolean(hn && hn.show);
        const hasRoadInfo = Boolean(hasNavTurn && hn && hn.show && (
            (hn.show.road && hn.show.road.length > 0) ||
            (hn.show.exitBadge && hn.show.exitBadge.length > 0) ||
            (Array.isArray(hn.show.shields) && hn.show.shields.length > 0)
        ));
        const hudNavAlert = (showHud && !wocHudOn)
            ? (previewHudNavAlert || (ha && ha.activeAlert) || null)
            : null;

        // Track onset of each distinct HUD road/nav alert for the 2.5s initial attention flash
        const alertIdentity = hudNavAlert
            ? String(hudNavAlert.id || ((hudNavAlert.icon || '') + '|' + (hudNavAlert.title || '')))
            : '';
        if (!alertIdentity) {
            this._hudNavAlertId = '';
            this._hudNavAlertFirstMs = 0;
        } else if (alertIdentity !== this._hudNavAlertId) {
            this._hudNavAlertId = alertIdentity;
            this._hudNavAlertFirstMs = now;
        }
        const alertAgeMs = alertIdentity ? Math.max(0, now - this._hudNavAlertFirstMs) : 0;
        const alertInFlash = Boolean(hudNavAlert && alertAgeMs < HUD_ALERT_FLASH_MS);
        const alertPulseDim = Boolean(alertInFlash && (Math.floor(alertAgeMs / HUD_ALERT_PULSE_MS) % 2 === 1));

        // Never flash over an imminent non-straight turn (<= 100 m) right at the intersection
        const nextTurnM = hasNavTurn ? navMetres(hn.show) : null;
        const turnImminent = Boolean(
            hasNavTurn && hn.show.dir !== 'STRAIGHT_ON' &&
            typeof nextTurnM === 'number' && isFinite(nextTurnM) && nextTurnM <= HUD_TURN_IMMINENT_M
        );
        // Presentation tiers:
        //   - 'pill_only' (traffic jams, roadworks, slippery/weather, bumps, tolls, yield): NEVER show the
        //     large alert card — render directly in the compact pill whether navigating or cruising.
        //   - 'flash_then_pill' (accidents, hazards, stop, rail, crosswalk, sharp curve, speed camera, school):
        //     show the large attention card briefly for 2.5s (unless turn <= 100m), then collapse to compact pill
        //     (even when cruising without an active route so no alert ever stays stuck as a large card!).
        const isPillOnly = Boolean(hudNavAlert && hudNavAlert.presentation === 'pill_only');
        const hudAlertFlashing = Boolean(hudNavAlert && !isPillOnly && alertInFlash && !turnImminent);

        const showOwnHudNav = Boolean(hasNavTurn && !hudAlertFlashing);
        const showHudAlertCard = Boolean(hudNavAlert && hudAlertFlashing);
        const showHudAlertPillOnly = Boolean(hudNavAlert && !hasNavTurn && !hudAlertFlashing);
        const showHudAlertCoexist = Boolean(hudNavAlert && showOwnHudNav);
        const showHudAlertBanner = false;
        const showHudRoad = Boolean(hasRoadInfo);
        const showHudTopRow = Boolean(showHudRoad);
        const wocHudOverlay = Boolean(showHud && wocHudOn);
        // Only contend on HUD slot 0x323 when intentionally overriding projected (CarPlay/Android Auto) turn cards;
        // otherwise keep contend=false so cluster-render steps aside cleanly for any stock HMI card parked in 0x323.
        const isProjectedRoute = Boolean(routeOn && hn && (hn.guide === 'CAR_PLAY' || hn.guide === 'ANDROID_AUTO'));
        const hudContend = Boolean(showHud && !wocHudOn && isProjectedRoute && hudNavMode !== 'yield_route');

        const hx = clamp(Number(s.hudNudgeX) || 0, -40, 40);
        const hy = clamp(Number(s.hudNudgeY) || 0, -40, 40);
        const cx = clamp(Number(s.clusterNudgeX) || 0, -12, 12);
        const cy = clamp(Number(s.clusterNudgeY) || 0, -12, 12);

        const isBevCar = Boolean(profile && profile.vehicleType === 'bev');
        const rawLayoutPref = s.clusterLayout || 'auto';
        const mClusterSafe = rawLayoutPref === 'm_compat'
            ? true
            : (rawLayoutPref === 'standard' ? false : Boolean(t.mdriveActive));
        const rawGearDisplay = s.gearDisplay === 'left_of_speed' ? 'below_speed' : (s.gearDisplay || 'next_to_d');
        const gearDisplay = isBevCar
            ? 'off'
            : ((mClusterSafe && rawGearDisplay === 'next_to_d') ? 'below_speed' : rawGearDisplay);
        const belowSpeedLine1 = s.belowSpeedLine1 === false ? 'off' : (s.belowSpeedLine1 || 'efficiency');
        const belowSpeedLine2 = s.belowSpeedLine2 === false ? 'off' : (s.belowSpeedLine2 || 'power');
        const showBsLine1 = belowSpeedLine1 !== 'off';
        const showBsLine2 = belowSpeedLine2 !== 'off';
        const brakeMode = resolveBrakeIndicatorMode(s.brakeIndicator, profile);
        const tempGaugeMode = resolveTempGaugeMode(s.tempGaugeOverlay, profile);
        const cornerLeftMode = resolveCornerLeftMode(s.cornerLeftDisplay, profile, t, tempGaugeMode);
        const tempThresh = resolveTempThresholds(s);
        const hvSocGaugeEnabled = s.hvSocGauge !== false;
        const cabinTempEnabled = s.cabinTempDisplay !== false;
        const cornerRightMode = resolveCornerRightMode(s.cornerRightDisplay, profile, t, hvSocGaugeEnabled);
        const rightWidgetMode = s.rightWidgetMode || (((s.widgetMedia !== false ? 'M' : '') + (s.widgetTrip !== false ? 'T' : '') + (s.widgetTpms ? 'P' : '')) || 'off');
        const vtNow = (profile && profile.vehicleType) || 'phev';
        const hudHeadwayMode = s.hudHeadway || 'full';
        const hudLine1 = resolveEffectiveOption('hudLine1', s.hudLine1 || 'efficiency_gear', vtNow);
        const hudLine2 = resolveEffectiveOption('hudLine2', s.hudLine2 || 'power', vtNow);
        const hudLine3 = resolveHudLine3Mode(s.hudLine3, profile);

        const chg = t.charging || null;
        const isCharging = Boolean(chg && chg.active);

        // Smart Anomaly Alert per-domain routing & left-stalk BC dismissal:
        //   - Each domain (Tires, Powertrain Thermals, Electrical & 12V, Brake Thermal Load) owns its own page.
        //   - New alert auto-switches Right-Wing Widget to that domain's page (force-enabling it even if unchecked)
        //     and mirrors a concise alert on HUD Line 3.
        //   - Pressing BC dismisses the HUD alert and steps cleanly to your next widget while keeping the alert page
        //     pinned in the BC cycle until the condition clears.
        const media = t.media || null;
        const curBcStep = (media && typeof media.bcStep === 'number') ? media.bcStep
            : (media && typeof media.bcClicks === 'number' ? media.bcClicks : 0);
        if (isCharging && !this._wasCharging) {
            this._bcBase = curBcStep;
        } else if (!isCharging && this._wasCharging) {
            this._bcInitDone = false;
            this._forceRebaseOnInit = true;
        }
        this._wasCharging = isCharging;
        if (!isCharging && !this._bcInitDone) {
            const normalEnabled = buildRightWidgetCycle(s, false, {});
            if (normalEnabled.length > 0) {
                const normalCycle = normalEnabled.concat(['off']);
                const startIdx = resolveInitialWidgetIndex(s, normalCycle);
                if (startIdx > 0 || this._forceRebaseOnInit) {
                    this._bcBase = curBcStep - startIdx;
                }
            }
            this._bcInitDone = true;
            this._forceRebaseOnInit = false;
        }

        const alertsByPage = {};
        const alertList = [];
        const seenAlertSigs = Object.create(null);
        const addAlertItem = (a, isPreview) => {
            if (!a) return;
            const pg = domainPageOfAlert(a);
            const sig = a.previewKey
                ? ('P:' + a.previewKey)
                : (pg + ':' + (a.id || 'a') + ':' + (a.corner || ''));
            if (seenAlertSigs[sig]) return;
            seenAlertSigs[sig] = true;
            if (!alertsByPage[pg] || isPreview) {
                if (!alertsByPage[pg]) alertsByPage[pg] = a;
            }
            alertList.push(a);
        };
        const previewList = (Array.isArray(model.previewAlerts) && model.previewAlerts.length)
            ? model.previewAlerts
            : (model.previewAlert ? [model.previewAlert] : []);
        for (let i = 0; i < previewList.length; i++) {
            addAlertItem(previewList[i], true);
        }
        if (modes.alertsEnabled && profile) {
            const srcList = Array.isArray(profile.alerts) && profile.alerts.length
                ? profile.alerts
                : (profile.alert ? [profile.alert] : []);
            for (let i = 0; i < srcList.length; i++) {
                const a = srcList[i];
                if (!a) continue;
                const liveSig = domainPageOfAlert(a) + ':' + (a.id || 'a') + ':' + (a.corner || '');
                // Avoid duplicating a live alert when a preview for the same domain+id+corner is active
                let dupPreview = false;
                for (let j = 0; j < previewList.length; j++) {
                    const pa = previewList[j];
                    if (pa && (domainPageOfAlert(pa) + ':' + (pa.id || 'a') + ':' + (pa.corner || '')) === liveSig) {
                        dupPreview = true;
                        break;
                    }
                }
                if (!dupPreview) addAlertItem(a, false);
            }
        }

        const alertPages = {
            tpms: Boolean(alertsByPage.tpms),
            thermals: Boolean(alertsByPage.thermals),
            electrical: Boolean(alertsByPage.electrical),
            brakes: Boolean(alertsByPage.brakes),
        };
        const alertKey = alertList.length
            ? alertList.map((a) => (
                a.seq !== undefined
                    ? ('P:' + (a.previewKey || a.id || 'p') + ':' + a.seq)
                    : (domainPageOfAlert(a) + ':' + (a.id || 'a') + ':' + (a.severity || 'amber') + ':' + (a.corner || ''))
            )).join('|')
            : '';
        let alertJustTriggered = false;
        if (!alertKey) {
            this._activeAlertKey = '';
            this._alertDismissed = false;
            this._alertCycleStartMs = 0;
        } else if (alertKey !== this._activeAlertKey) {
            this._activeAlertKey = alertKey;
            this._alertBcBase = curBcStep;
            this._alertDismissed = false;
            this._alertCycleStartMs = now;
            alertJustTriggered = true;
        } else if (!this._alertDismissed && curBcStep !== this._alertBcBase) {
            this._alertDismissed = true;
            const cyc = buildRightWidgetCycle(s, isCharging, alertPages);
            let firstNormalIdx = 0;
            for (let i = 0; i < cyc.length; i++) {
                if (String(cyc[i]).indexOf('alert:') !== 0) {
                    firstNormalIdx = i;
                    break;
                }
            }
            this._bcBase = curBcStep - firstNormalIdx;
        }
        const alertCycleIdx = (alertList.length > 1 && !this._alertDismissed)
            ? (Math.floor(Math.max(0, now - (this._alertCycleStartMs || now)) / ALERT_CYCLE_MS) % alertList.length)
            : 0;
        const rawAlert = alertList[alertCycleIdx] || alertList[0] || null;
        const activeAlert = (rawAlert && !this._alertDismissed) ? rawAlert : null;
        const activeAlertPage = activeAlert ? ('alert:' + domainPageOfAlert(activeAlert)) : null;
        const activeAlertBadge = (activeAlert && alertList.length > 1)
            ? ((alertCycleIdx + 1) + '/' + alertList.length) : '';
        const backdropCal = (panelAllowed && model && model.backdropCal && model.backdropCal.active) ? model.backdropCal : null;
        const rightWidgetPage = !panelAllowed ? 'off'
            : (backdropCal ? 'backdrop_cal'
                : (activeAlertPage || resolveRightWidgetPage(s, media, isCharging, this._bcBase, alertPages)));

        // Auto-fading iOS-style widget page indicator dots triggered on BC switch (or new temporary alert pin)
        const enabledWidgetPages = buildRightWidgetCycle(s, isCharging, alertPages);
        const dotCycle = enabledWidgetPages.length ? enabledWidgetPages.concat(['off']) : [];
        if (this._lastBcStepSeen === null) {
            this._lastBcStepSeen = curBcStep;
        } else if (curBcStep !== this._lastBcStepSeen) {
            this._lastBcStepSeen = curBcStep;
            if (panelAllowed && dotCycle.length > 1) {
                this._pageDotsStartMs = now;
            }
        }
        if (alertJustTriggered && panelAllowed && dotCycle.length > 1) {
            this._pageDotsStartMs = now;
        }
        let pageDotsAlpha = 0;
        let pageDotsIdx = -1;
        if (panelAllowed && dotCycle.length > 1 && this._pageDotsStartMs > 0) {
            const dotAge = now - this._pageDotsStartMs;
            if (dotAge >= 0 && dotAge < PAGE_DOTS_HOLD_MS) {
                pageDotsAlpha = 1;
            } else if (dotAge >= PAGE_DOTS_HOLD_MS && dotAge < PAGE_DOTS_TOTAL_MS) {
                pageDotsAlpha = clamp(1 - (dotAge - PAGE_DOTS_HOLD_MS) / PAGE_DOTS_FADE_MS, 0, 1);
            }
            if (pageDotsAlpha > 0.02) {
                pageDotsIdx = dotCycle.indexOf(rightWidgetPage);
                if (pageDotsIdx < 0) pageDotsIdx = 0;
            } else {
                pageDotsAlpha = 0;
            }
        }

        const driveModeNow = (t && t.driveMode) || 'comfort';
        const isSportMode = driveModeNow === 'sport';
        const clTheme = clusterThemePalette(driveModeNow, profile && profile.vehicleType);

        let hero;
        let heroCol;
        let heroUnitCol = COL.tagGray;
        let subText = '';
        let subCol = COL.white;
        let subBolt = false;

        if (isCharging) {
            const hasChgKw = typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw);
            hero = {
                value: hasChgKw ? ('+' + chg.chargeKw.toFixed(1)) : '--',
                unit: 'kW',
                bolt: hasChgKw,
            };
            heroCol = COL.cyan;
            heroUnitCol = COL.tagGray;
            subText = chg.maxAmps
                ? tr(lang, 'ov.chargingAmps', 'CHARGING {0}A', Math.round(chg.maxAmps))
                : tr(lang, 'ov.charging', 'CHARGING');
            subCol = COL.tagGray;
        } else {
            hero = profile.isEv
                ? formatEvEff(eff.evKmPerKwh, units, eff.isEvRegen)
                : formatFuelEff(eff.fuelLPer100km, eff.isDfco, units);
            heroCol = profile.mode === 'ev_regen' ? COL.cyan : COL.white;
            heroUnitCol = profile.isEv ? COL.tagGray : COL.white;

            if (profile.isEv) {
                const pFmt = formatPowerKw(t.hvKw);
                subText = pFmt.text;
                subBolt = Boolean(pFmt.charging);
                const isEvRegenNow = typeof t.hvKw === 'number' && isFinite(t.hvKw) && t.hvKw < -0.5;
                subCol = (t.hvKw !== null && t.hvKw > 55)
                    ? COL.amber
                    : (isEvRegenNow ? COL.cyan : clTheme.evPowerAccent);
            } else {
                const rpmLive = (typeof t.rpm === 'number' && isFinite(t.rpm) && t.rpm > 0)
                    ? Math.round(t.rpm)
                    : null;
                const rpmStr = rpmLive !== null ? String(rpmLive) : '--';
                const hasBoost = typeof t.boostBar === 'number' && isFinite(t.boostBar);
                const hasTorque = typeof t.torqueNm === 'number' && isFinite(t.torqueNm);
                const isUsTq = units && units.system === 'us';
                const boostStr = hasBoost
                    ? (formatPress(t.boostBar, true, units).value + ' ' + String(formatPress(t.boostBar, true, units).unit || 'psi').toUpperCase())
                    : '';
                const tqStr = hasTorque
                    ? (isUsTq ? (Math.round(t.torqueNm * 0.737562) + ' LB-FT') : (Math.round(t.torqueNm) + ' NM'))
                    : '';
                if (profile.isCold && profile.coldCeilingRpm) {
                    const ceilRpm = Math.round(profile.coldCeilingRpm);
                    subText = rpmStr + ' / ' + ceilRpm + ' RPM';
                    subCol = (rpmLive !== null && rpmLive >= ceilRpm) ? COL.amber : COL.white;
                } else if (isSportMode && (hasBoost || hasTorque)) {
                    // BMW Sport mode's right dial already shows live RPM -> avoid duplicating RPM
                    // under speed and surface live turbo Boost and/or Torque instead.
                    if (hasBoost && hasTorque) {
                        subText = boostStr + '  ' + tqStr;
                        subCol = (t.boostBar >= 0.8 || Math.abs(t.torqueNm) >= 380) ? clTheme.sportAccent : COL.white;
                    } else if (hasBoost) {
                        subText = tr(lang, 'ov.perf.boost', 'BOOST') + ' ' + boostStr;
                        subCol = t.boostBar >= 0.8 ? clTheme.sportAccent : COL.white;
                    } else {
                        subText = tqStr;
                        subCol = Math.abs(t.torqueNm) >= 380 ? clTheme.sportAccent : COL.white;
                    }
                } else if (hasBoost) {
                    subText = rpmStr + ' RPM  ' + boostStr;
                    subCol = COL.white;
                } else if (hasTorque) {
                    subText = rpmStr + ' RPM  ' + tqStr;
                    subCol = COL.white;
                } else {
                    subText = rpmStr + ' RPM';
                    subCol = COL.white;
                }
            }
        }

        const isManualCar = Boolean(profile && profile.manualGearbox);
        const bmwOwnGearVisible = Boolean(t.bmwShowingGear);
        const nonNormalProgram = t.program === 'S' || t.program === 'M' || t.program === 'B' || t.program === 'L';
        const inNormalD = !isBevCar && !isManualCar && !bmwOwnGearVisible &&
            t.stage === 'D' && !nonNormalProgram &&
            typeof t.gear === 'number' && t.gear >= 1 && t.gear <= 8;
        const dGearText = inNormalD ? ('D' + Math.round(t.gear)) : '';
        const isParked = t.stage === 'P' || (
            !t.stage &&
            (t.speedKmh === null || t.speedKmh === undefined || t.speedKmh < 0.5) &&
            !(typeof t.gear === 'number' && t.gear !== 0)
        );
        const fg = typeof t.frictionG === 'number' && isFinite(t.frictionG) ? Math.max(0, t.frictionG) : 0;
        const brakeHold = !isParked && Boolean(t.brakeHold) && fg <= 0.02;
        const brakeLit = (!isParked && fg > 0.02) ? clamp(Math.round((fg / 0.55) * 20), 1, 20) : (brakeHold ? 1 : 0);
        const showBrakeRail = brakeMode !== 'off' && !isParked;

        const iceChargeBarEnabled = s.iceChargeBar !== false;
        const isPhevForIceChg = Boolean(profile && profile.vehicleType === 'phev');
        const iceChgEval = (iceChargeBarEnabled && isPhevForIceChg && !isCharging && !isParked && brakeLit === 0)
            ? computeIceBatteryCharge({
                rpm: t.rpm,
                engineOn: Boolean(profile && profile.engineOn),
                speedKmh: t.speedKmh,
                hvKw: t.hvKw,
                pedalPct: t.pedalPct,
                torqueNm: t.torqueNm,
                recupPct: t.recupPct,
                gLong: t.gLong,
                driverBraking: t.driverBraking,
                absActive: t.absActive,
                frictionG: fg,
                brakeBar: t.brakeBar,
                isDfco: Boolean(eff.isDfco),
                pureRegen: Boolean(t.pureRegen),
                plugConnected: Boolean(chg && chg.plugConnected),
                chargingActive: isCharging,
            }, this._iceChgState, now)
            : computeIceBatteryCharge({ chargingActive: true }, this._iceChgState, now);
        const iceChargeActive = Boolean(iceChgEval && iceChgEval.active && brakeLit === 0);
        const iceChargeKw = iceChargeActive ? iceChgEval.chargeKw : 0;
        const iceChargeLit = iceChargeActive ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * 20), 1, 20) : 0;

        const showHvSocGauge = Boolean(
            panelAllowed &&
            hvSocGaugeEnabled &&
            profile && (profile.vehicleType === 'phev' || profile.vehicleType === 'bev') &&
            typeof t.soc === 'number' && isFinite(t.soc)
        );
        const tempGaugeVal = tempGaugeMode === 'coolant' ? t.coolantTempC
            : (tempGaugeMode === 'oil' ? t.oilTempC : (tempGaugeMode === 'batt' ? t.battTempC : null));
        const showTempGauge = Boolean(
            panelAllowed &&
            tempGaugeMode !== 'off' &&
            typeof tempGaugeVal === 'number' && isFinite(tempGaugeVal)
        );
        const showCabinTemp = Boolean(
            panelAllowed &&
            cabinTempEnabled &&
            typeof t.cabinTempC === 'number' && isFinite(t.cabinTempC)
        );
        const showHudHeadway = Boolean(
            showHud &&
            hudHeadwayMode !== 'off' &&
            t.leadVehicle && t.leadVehicle.active
        );

        const bsGearStr = gearDisplay === 'below_speed' ? dGearText : '';
        const showBelowSpeed = showBsLine1 || showBsLine2 || Boolean(bsGearStr);

        const rawGearX = (s.gearDigitX !== undefined && s.gearDigitX !== null && s.gearDigitX !== '')
            ? Number(s.gearDigitX)
            : GEAR_D_BASE.x;
        const gearBaseX = isFinite(rawGearX) ? clamp(Math.round(rawGearX), 1425, 1466) : GEAR_D_BASE.x;
        const minGearX = gearBaseX < GEAR_D_BASE.x ? 1425 : GEAR_D_BASE.x;
        const maxGearX = gearBaseX > GEAR_D_BASE.x ? 1466 : 1464;
        const gearDigitX = clamp(gearBaseX + cx, minGearX, maxGearX);

        const useCompactBrakeRail = Boolean(
            (profile && profile.vehicleType === 'ice') ||
            (isSportMode && profile && profile.vehicleType === 'phev')
        );
        const sportAccShift = Boolean(isSportMode && t && t.accDisplayActive);

        this.lastSummary = {
            hero, heroCol, heroUnitCol, subText, subCol, subBolt, inNormalD, dGearText,
            gearDisplay, gearDigitX, mClusterSafe,
            driveMode: driveModeNow, sportMode: isSportMode, sportAccShift, clusterAccentTheme: clTheme.accent, compactBrakeRail: useCompactBrakeRail,
            isParked, isCharging, showBrakeRail, brakeHold,
            belowSpeedLine1, belowSpeedLine2, showBelowSpeed,
            iceChargeActive, iceChargeKw, iceChargeLit,
            panelAllowed, sleepYield, phoneCallYield, showHud, showOwnHudNav, showHudRoad, showHudTopRow, showHudHeadway, hudHeadwayMode,
            showHudAlertCard, showHudAlertPillOnly, showHudAlertBanner, showHudAlertCoexist, hudAlertFlashing, hudNavAlert, hudContend, hudYieldedToAlert,
            showHvSocGauge, showTempGauge, tempGaugeMode, showCabinTemp,
            wocHudOverlay, hudYieldedToNav, hudYieldReason,
            showFallbackMap: showMapOverlay, showMapOverlay, clusterSlotMode,
            rightWidgetMode, rightWidgetPage,
            pageDotsAlpha, pageDotsIdx, pageDotsCount: dotCycle.length,
            activeAlert, activeAlertPage, alertPages, alertsByPage,
            activeAlertIndex: activeAlert ? alertCycleIdx : -1, activeAlertBadge,
            totalAlertCount: alertList.length,
            alertDismissed: this._alertDismissed, fontSource: getFontSource(),
            brakeMode, brakeLit, frictionG: fg, brakeBar: t.brakeBar,
            cornerLeftMode, cornerRightMode,
            hudLine1, hudLine2, hudLine3,
        };

        // 1. CLUSTER PANEL LAYERS (slot 0x203)
        if (panelAllowed) {
            // 1a. Zone 1: Below Speed Indicator (normal: 392..606, 445..529; Sport + ACC: 408..622, 236..320 above green ACC icon)
            if (showBelowSpeed) {
                const bsRect = sportAccShift
                    ? {
                        x: clamp(BELOW_SPEED_SPORT_ACC_BASE.x + cx, 396, 424),
                        y: clamp(BELOW_SPEED_SPORT_ACC_BASE.y + cy, 224, 248),
                        w: BELOW_SPEED_SPORT_ACC_BASE.w,
                        h: BELOW_SPEED_SPORT_ACC_BASE.h,
                    }
                    : {
                        x: clamp(BELOW_SPEED_BASE.x + cx, 387, 412),
                        y: clamp(BELOW_SPEED_BASE.y + cy, 433, 452),
                        w: BELOW_SPEED_BASE.w,
                        h: BELOW_SPEED_BASE.h,
                    };
                const lBs = this._ensureOrLocal('below_speed', Object.assign({ target: 'panel', visible: false, z: 12 }, bsRect));
                const bsKey = [
                    showBsLine1 ? 1 : 0, showBsLine2 ? 1 : 0,
                    hero.value, hero.unit, hero.bolt ? 1 : 0, heroCol, heroUnitCol,
                    subText, subCol, subBolt ? 1 : 0,
                    bsGearStr, gearDisplay === 'below_speed' ? 1 : 0,
                ].join('|');
                const bsPainted = this._layerNeedsPaint(lBs, bsKey);
                if (bsPainted) {
                    this._paintBelowSpeed(lBs.cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, bsGearStr, gearDisplay === 'below_speed', 108, showBsLine1, showBsLine2);
                    lBs.paintKey = bsKey;
                }
                this._finishLayer('below_speed', lBs, bsPainted);
            } else {
                this._setVisible('below_speed', false, now);
            }

            // 1b. Zone 2: Shift Position Next to D (default 1461 clear of GEAR_WIN; 1px adjustable via gearDigitX)
            const showGearDigit = gearDisplay === 'next_to_d' && inNormalD;
            if (showGearDigit) {
                const gdRect = {
                    x: gearDigitX,
                    y: clamp(GEAR_D_BASE.y + cy, 648, 654),
                    w: GEAR_D_BASE.w,
                    h: GEAR_D_BASE.h,
                };
                const lGd = this._ensureOrLocal('gear_d', Object.assign({ target: 'panel', visible: false, z: 14 }, gdRect));
                const gdKey = String(Math.round(t.gear));
                const gdPainted = this._layerNeedsPaint(lGd, gdKey);
                if (gdPainted) {
                    this._paintGearNextToD(lGd.cv, gdKey);
                    lGd.paintKey = gdKey;
                }
                this._finishLayer('gear_d', lGd, gdPainted);
            } else {
                this._setVisible('gear_d', false, now);
            }

            // 1b2. Stacked 'CABIN' Interior Temperature (adaptive 3-pocket placement; HVAC-mode colored)
            if (showCabinTemp) {
                const defaultCabinX = resolveCabinTempX({
                    vehicleType: profile && profile.vehicleType,
                    carTempUnit: (units && units.carTempUnit) || (t && t.carTempUnit) || null,
                    tempUnit: units && units.tempUnit,
                    mClusterSafe,
                });
                const minCabinX = defaultCabinX === CABIN_TEMP_BASE.x ? 1487 : (defaultCabinX - 12);
                const maxCabinX = defaultCabinX === CABIN_TEMP_BASE.x ? 1489 : (defaultCabinX + 12);
                const ctRect = {
                    x: clamp(defaultCabinX + cx, minCabinX, maxCabinX),
                    y: clamp(CABIN_TEMP_BASE.y + cy, 650, 658),
                    w: CABIN_TEMP_BASE.w,
                    h: CABIN_TEMP_BASE.h,
                };
                const lCt = this._ensureOrLocal('cabin_temp', Object.assign({ target: 'panel', visible: false, z: 14 }, ctRect));
                const ctKey = lang + '|' + units.tempUnit + '|' + Math.round(t.cabinTempC * 2) + '|' + (t.cabinHvacMode || '');
                const ctPainted = this._layerNeedsPaint(lCt, ctKey);
                if (ctPainted) {
                    this._paintCabinTemp(lCt.cv, t.cabinTempC, units, t.cabinHvacMode, lang);
                    lCt.paintKey = ctKey;
                }
                this._finishLayer('cabin_temp', lCt, ctPainted);
            } else {
                this._setVisible('cabin_temp', false, now);
            }

            // 1c. Zone 3: Slim Friction Brake Force Rail
            // Wide (1280..1576) on PHEV Comfort/Eco & BEV; compact (1226..1400) on ICE and PHEV Sport
            // so the bar clears BMW's '1/min x1000' tachometer label cleanly.
            if (showBrakeRail) {
                const brRect = useCompactBrakeRail
                    ? {
                        x: clamp(BRAKE_RAIL_ICE_BASE.x + cx, 1218, 1236),
                        y: clamp(BRAKE_RAIL_ICE_BASE.y + cy, 599, 615),
                        w: BRAKE_RAIL_ICE_BASE.w,
                        h: BRAKE_RAIL_ICE_BASE.h,
                    }
                    : {
                        x: clamp(BRAKE_RAIL_BASE.x + cx, 1276, 1288),
                        y: clamp(BRAKE_RAIL_BASE.y + cy, 599, 617),
                        w: BRAKE_RAIL_BASE.w,
                        h: BRAKE_RAIL_BASE.h,
                    };
                const brShowNum = brakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold);
                const brSpanW = useCompactBrakeRail ? BRAKE_RAIL_ICE_BASE.activeW : BRAKE_RAIL_BASE.w;
                if (this._canUseBrakeGpu()) {
                    const compact = brSpanW < 220;
                    const segN = compact ? 12 : 20;
                    const effLit = (compact && brakeLit > 0)
                        ? (brakeLit === 1 && fg <= 0.02 ? 1 : clamp(Math.round((fg / 0.55) * segN), 1, segN))
                        : brakeLit;
                    const chgLit = (!compact && effLit === 0 && typeof iceChargeLit === 'number' && iceChargeLit > 0) ? iceChargeLit : 0;
                    const redAt = compact ? 8 : 13;
                    const orgAt = compact ? 4 : 6;
                    const lBr = this._ensureBrakeGpuLayer(brRect);
                    const barKey = [brSpanW, segN, effLit, chgLit, redAt, orgAt].join('|');
                    if (lBr && lBr.paintKey !== barKey) {
                        this.cr.uniform(lBr.ref, 'u_bar', [brSpanW, segN, effLit, chgLit]);
                        this.cr.uniform(lBr.ref, 'u_thresh', [redAt, orgAt]);
                        lBr.paintKey = barKey;
                    }
                    this._setVisible('brake_rail', true, now);
                    if (brShowNum && (effLit > 0 || chgLit > 0)) {
                        const lBrLbl = this._ensureLayer('brake_rail_lbl', {
                            target: 'panel',
                            visible: false,
                            z: 14,
                            x: brRect.x,
                            y: brRect.y,
                            w: BRAKE_RAIL_LBL_W,
                            h: BRAKE_RAIL_LBL_H,
                        });
                        const lblKey = [
                            effLit > 0 ? 'B' : 'C',
                            t.absActive ? 1 : 0,
                            effLit > 0 ? (Math.round(t.brakeBar || 0) + ':' + fg.toFixed(2)) : iceChargeKw.toFixed(1),
                        ].join('|');
                        const lblPainted = this._layerNeedsPaint(lBrLbl, lblKey);
                        if (lblPainted) {
                            this._paintBrakeRailLabel(lBrLbl.cv, fg, effLit, Boolean(t.absActive), t.brakeBar, iceChargeKw, chgLit);
                            lBrLbl.paintKey = lblKey;
                        }
                        this._finishLayer('brake_rail_lbl', lBrLbl, lblPainted);
                    } else {
                        this._setVisible('brake_rail_lbl', false, now);
                    }
                } else {
                    const lBr = this._ensureOrLocal('brake_rail', Object.assign({ target: 'panel', visible: false, z: 13 }, brRect));
                    const brKey = [
                        useCompactBrakeRail ? 'I' : 'E',
                        brakeLit, t.absActive ? 1 : 0, brShowNum ? 1 : 0,
                        brakeLit > 0 && brShowNum ? (Math.round(t.brakeBar || 0) + ':' + fg.toFixed(2)) : '',
                        iceChargeLit,
                        iceChargeLit > 0 && brShowNum ? iceChargeKw.toFixed(1) : '',
                    ].join('|');
                    const brPainted = this._layerNeedsPaint(lBr, brKey);
                    if (brPainted) {
                        this._paintBrakeRail(
                            lBr.cv, fg, brakeLit, Boolean(t.absActive),
                            brShowNum, t.brakeBar, iceChargeKw, iceChargeLit,
                            brSpanW
                        );
                        lBr.paintKey = brKey;
                    }
                    this._finishLayer('brake_rail', lBr, brPainted);
                    this._setVisible('brake_rail_lbl', false, now);
                }
            } else {
                this._setVisible('brake_rail', false, now);
                this._setVisible('brake_rail_lbl', false, now);
            }

            // 1d. Zone 4: Bottom-Left Vitals (PHEV: Oil+Coolant, ICE: Oil+GBX/Oil, BEV: 12V %; 8..124, 643..709)
            if (cornerLeftMode !== 'off') {
                const clRect = {
                    x: clamp(CORNER_LEFT_BASE.x + cx, 6, 9),
                    y: clamp(CORNER_LEFT_BASE.y + cy, 643, 648),
                    w: CORNER_LEFT_BASE.w,
                    h: CORNER_LEFT_BASE.h,
                };
                const lCl = this._ensureOrLocal('corner_left', Object.assign({ target: 'panel', visible: false, z: 12 }, clRect));
                const clKey = [
                    lang, cornerLeftMode, units.tempUnit,
                    typeof t.oilTempC === 'number' ? Math.round(t.oilTempC) : '-',
                    typeof t.coolantTempC === 'number' ? Math.round(t.coolantTempC) : '-',
                    typeof t.gearboxOilC === 'number' ? Math.round(t.gearboxOilC) : '-',
                    typeof t.soc12 === 'number' ? Math.round(t.soc12) : '-',
                    typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                    tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.coolantWarnC, tempThresh.gearboxWarnC,
                ].join('|');
                const clPainted = this._layerNeedsPaint(lCl, clKey);
                if (clPainted) {
                    this._paintCornerLeft(lCl.cv, t, units, cornerLeftMode, tempThresh, lang);
                    lCl.paintKey = clKey;
                }
                this._finishLayer('corner_left', lCl, clPainted);
            } else {
                this._setVisible('corner_left', false, now);
            }

            // 1e. Zone 5: Bottom-Right Vital (12V % on PHEV/ICE, HV Pack V on BEV, or Oil/GBX/Batt/IAT; 1816..1914, 646..712)
            if (cornerRightMode !== 'off') {
                const crRect = {
                    x: clamp(CORNER_RIGHT_BASE.x + cx, 1815, 1820),
                    y: clamp(CORNER_RIGHT_BASE.y + cy, 644, 651),
                    w: CORNER_RIGHT_BASE.w,
                    h: CORNER_RIGHT_BASE.h,
                };
                const lCr = this._ensureOrLocal('corner_right', Object.assign({ target: 'panel', visible: false, z: 12 }, crRect));
                const crKey = [
                    lang, cornerRightMode, units.tempUnit,
                    typeof t.soc === 'number' ? Math.round(t.soc) : '-',
                    typeof t.soc12 === 'number' ? Math.round(t.soc12) : '-',
                    typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                    typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : '-',
                    typeof t.oilTempC === 'number' ? Math.round(t.oilTempC) : '-',
                    typeof t.battTempC === 'number' ? Math.round(t.battTempC) : '-',
                    typeof t.iatC === 'number' ? Math.round(t.iatC) : '-',
                    typeof t.gearboxOilC === 'number' ? Math.round(t.gearboxOilC) : '-',
                    tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.gearboxWarnC,
                ].join('|');
                const crPainted = this._layerNeedsPaint(lCr, crKey);
                if (crPainted) {
                    this._paintCornerRight(lCr.cv, t, units, cornerRightMode, lang, tempThresh);
                    lCr.paintKey = crKey;
                }
                this._finishLayer('corner_right', lCr, crPainted);
            } else {
                this._setVisible('corner_right', false, now);
            }

            // 1e2. HV Battery SoC % Overlay Inside HV Sub-Gauge (PHEV: right 1796..1888; BEV: mirrored left 48..140)
            if (showHvSocGauge) {
                const hgBase = isBevCar ? HV_SOC_GAUGE_BEV_BASE : HV_SOC_GAUGE_BASE;
                const hgRect = {
                    x: clamp(hgBase.x + cx, hgBase.x - 8, hgBase.x + 8),
                    y: clamp(hgBase.y + cy, hgBase.y - 6, hgBase.y + 6),
                    w: hgBase.w,
                    h: hgBase.h,
                };
                const lHg = this._ensureOrLocal('hv_soc_gauge', Object.assign({ target: 'panel', visible: false, z: 15 }, hgRect));
                const hgKey = lang + '|' + clamp(Math.round(t.soc), 0, 100);
                const hgPainted = this._layerNeedsPaint(lHg, hgKey);
                if (hgPainted) {
                    this._paintHvSocGauge(lHg.cv, t.soc, lang);
                    lHg.paintKey = hgKey;
                }
                this._finishLayer('hv_soc_gauge', lHg, hgPainted);
            } else {
                this._setVisible('hv_soc_gauge', false, now);
            }

            // 1e3. Temperature Overlay Inside Right Temperature Sub-Gauge (ICE Coolant/Oil & BEV eDrive/HV Temp: 1788..1892, 456..516)
            if (showTempGauge) {
                const tgRect = {
                    x: clamp(TEMP_GAUGE_BASE.x + cx, TEMP_GAUGE_BASE.x - 8, TEMP_GAUGE_BASE.x + 8),
                    y: clamp(TEMP_GAUGE_BASE.y + cy, TEMP_GAUGE_BASE.y - 6, TEMP_GAUGE_BASE.y + 6),
                    w: TEMP_GAUGE_BASE.w,
                    h: TEMP_GAUGE_BASE.h,
                };
                const lTg = this._ensureOrLocal('temp_gauge', Object.assign({ target: 'panel', visible: false, z: 15 }, tgRect));
                const tgKey = [
                    lang, tempGaugeMode, units.tempUnit,
                    Math.round(tempGaugeVal),
                    tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.coolantWarnC,
                ].join('|');
                const tgPainted = this._layerNeedsPaint(lTg, tgKey);
                if (tgPainted) {
                    this._paintTempGauge(lTg.cv, t, units, tempGaugeMode, tempThresh, lang);
                    lTg.paintKey = tgKey;
                }
                this._finishLayer('temp_gauge', lTg, tgPainted);
            } else {
                this._setVisible('temp_gauge', false, now);
            }

            // 1f. Zone 6: Right-Wing Charging / Media / Trip / TPMS Widget (1244..1780, 88..608)
            if (rightWidgetPage !== 'off') {
                const rwRect = {
                    x: clamp(RIGHT_WIDGET_BASE.x + cx, 1232, 1256),
                    y: clamp(RIGHT_WIDGET_BASE.y + cy, 86, 96),
                    w: RIGHT_WIDGET_BASE.w,
                    h: RIGHT_WIDGET_BASE.h,
                };
                const lRw = this._ensureOrLocal('right_widget', Object.assign({ target: 'panel', visible: false, z: 11 }, rwRect));
                const wg = getWingGeometry();
                let rwPainted = false;
                let rwDirtyBand = null;
                const congested = Boolean(this.budget && this.budget.capKb > 0 && this.budget.capKb <= 3000);
                const isTelemetryRwPage = (
                    rightWidgetPage === 'consumption' ||
                    rightWidgetPage === 'efficiency' ||
                    rightWidgetPage === 'performance' ||
                    rightWidgetPage === 'trip'
                );
                const deferRwForBudget = Boolean(
                    congested &&
                    isTelemetryRwPage &&
                    rightWidgetPage === this._lastRwPagePainted &&
                    lRw.visible &&
                    lRw.prevBuf &&
                    (now - this._lastRwPaintMs) >= 0 &&
                    (now - this._lastRwPaintMs) < 500
                );
                if (deferRwForBudget) {
                    // Defer continuous telemetry widget redraws to 2 Hz while KOMBI upload budget is constrained.
                } else if (rightWidgetPage === 'backdrop_cal') {
                    const calCoverRev = (media && media.cover) ? (media.coverRev || 1) : 0;
                    const rwKey = 'CAL|' + [
                        lang,
                        rwRect.x, rwRect.y, wg.rev, calCoverRev,
                        backdropCal.curve || 'outer',
                        backdropCal.pointIdx || 0,
                        backdropCal.step || 5,
                        backdropCal.saved ? 1 : 0,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightBackdropCal(lRw.cv, backdropCal, rwRect.x, rwRect.y, media);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'charging') {
                    const hvVKey = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? Math.round(t.hvVolts) : -1;
                    const battTKey = (typeof t.battTempC === 'number' && isFinite(t.battTempC)) ? Math.round(t.battTempC) : -99;
                    const rwKey = 'C|' + [
                        lang,
                        chg ? chg.finishTimeText : '--:--',
                        chg ? chg.remainText : '',
                        chg && chg.plugLocked ? 1 : 0,
                        chg && chg.preconActive ? 1 : 0,
                        hvVKey,
                        battTKey,
                        units.tempUnit,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightCharging(lRw.cv, chg, t, units, lang);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'media') {
                    const remKey = media && typeof media.remainSec === 'number' ? Math.ceil(media.remainSec) : -1;
                    const totKey = media && typeof media.totalSec === 'number' ? Math.floor(media.totalSec) : -1;
                    const tElapsed = media ? Math.max(0, now - (media.trackSinceMs || 0)) : 0;
                    const showAlbumOpt = Boolean(s.mediaShowAlbum === true);
                    const hasAlbumLine = Boolean(showAlbumOpt && media && media.active && media.album);
                    const titleSizes = hasAlbumLine ? [36, 33, 30, 28] : [42, 38, 35, 32];
                    const titleInfo = (media && media.active && media.title)
                        ? paginateTitle(lRw.cv, media.title, hasAlbumLine ? 390 : 392, titleSizes, titleSizes[titleSizes.length - 1], tElapsed)
                        : null;
                    const hasRealCover = Boolean(media && media.active && media.cover && media.cover.d);
                    const dmMedia = driveModeNow;
                    const mediaStaticKey = 'MS|' + lang + '|' + clTheme.key + '|' + rwRect.x + ',' + rwRect.y + '|wg' + wg.rev + '|a' + (hasAlbumLine ? 1 : 0) +
                        (hasRealCover ? '' : ('|dm' + dmMedia)) + '|' + (media
                        ? [media.active ? 1 : 0, media.title, media.artist, hasAlbumLine ? (media.album || '') : '',
                            media.coverRev, titleInfo ? titleInfo.page : 0].join('|')
                        : 'none');
                    const rwKey = 'M|' + mediaStaticKey + '|' + (media ? ((media.playing ? 1 : 0) + '|' + remKey + '|' + totKey) : 'none');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        const canPartialProg = Boolean(
                            media && media.active && media.title &&
                            mediaStaticKey === this._lastMediaStaticKey &&
                            this.lastRightWidgetKey && this.lastRightWidgetKey.indexOf('M|') === 0 &&
                            lRw.paintKey === this.lastRightWidgetKey &&
                            (!this.cr || lRw.prevBuf)
                        );
                        if (canPartialProg) {
                            this._paintRightMediaProgressOnly(lRw.cv, media, rwRect.x, rwRect.y, { showAlbum: hasAlbumLine, lang, driveMode: dmMedia, theme: clTheme });
                            rwDirtyBand = { y0: 396, y1: 458 };
                        } else {
                            this._paintRightMedia(lRw.cv, media, titleInfo, rwRect.x, rwRect.y, { showAlbum: hasAlbumLine, lang, driveMode: dmMedia, theme: clTheme });
                            this._lastMediaStaticKey = mediaStaticKey;
                        }
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'consumption' || rightWidgetPage === 'efficiency') {
                    const isEvNow = Boolean(profile && profile.isEv);
                    const isRegenNow = isEvNow
                        ? Boolean((profile && profile.mode === 'ev_regen') || (typeof t.hvKw === 'number' && t.hvKw <= -0.5))
                        : Boolean(eff.isDfco || (typeof t.hvKw === 'number' && t.hvKw <= -1.0));
                    const rwKey = 'K|' + [
                        lang, clTheme.key,
                        profile ? profile.vehicleType : 'phev',
                        isEvNow ? 'E' : 'F',
                        isRegenNow ? 1 : 0,
                        t.sailing ? 1 : 0,
                        t.iceStartReason || '',
                        typeof t.regenRecoveryPct === 'number' ? t.regenRecoveryPct : '-',
                        units.evEffUnit, units.fuelEffUnit, units.distUnit, units.speedUnit,
                        hero.value, hero.unit,
                        typeof t.avgFuelL100 === 'number' ? t.avgFuelL100.toFixed(2) : '-',
                        typeof t.avgEvKmPerKwh === 'number' ? t.avgEvKmPerKwh.toFixed(2) : '-',
                        t.bcResetLabel || '',
                        typeof t.bcEdriveKm === 'number' ? t.bcEdriveKm.toFixed(1) : '-',
                        typeof t.bcCoastingKm === 'number' ? t.bcCoastingKm.toFixed(1) : '-',
                        typeof t.tripDistKm === 'number' ? t.tripDistKm.toFixed(1) : '-',
                        typeof t.bcAvgSpeedKmh === 'number' ? Math.round(t.bcAvgSpeedKmh) : '-',
                        typeof t.tripMinutes === 'number' ? t.tripMinutes : '-',
                        isRegenNow && typeof t.hvKw === 'number' ? Math.round(t.hvKw) : 0,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightConsumption(lRw.cv, t, eff, profile, units, lang, clTheme);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'performance') {
                    const gbx = t.gearbox || {};
                    const ls = gbx.lastShift;
                    const maxTyreC = maxTpmsTempC(t.tpms);
                    const bHeat = (profile && typeof profile.brakeHeatPct === 'number') ? profile.brakeHeatPct : 0;
                    const isBevPerf = Boolean(profile && profile.vehicleType === 'bev');
                    if (isBevPerf && typeof t.hvKw === 'number' && isFinite(t.hvKw)) {
                        if (t.hvKw > 0.5 && t.hvKw > this._evPeakKw) this._evPeakKw = Math.min(999, t.hvKw);
                        if (t.hvKw < -0.5 && Math.abs(t.hvKw) > this._evPeakRegenKw) this._evPeakRegenKw = Math.min(999, Math.abs(t.hvKw));
                    }
                    const rwKey = 'F|' + [
                        lang,
                        t.driveMode || 'comfort',
                        profile ? profile.vehicleType : 'phev',
                        profile && profile.isEv ? 1 : 0,
                        profile && profile.isCold ? 1 : 0,
                        profile && profile.coldCeilingRpm ? profile.coldCeilingRpm : 0,
                        units.system, units.tempUnit, units.pressUnit,
                        t.stage || '', t.program || 'D', t.gear || 0,
                        gbx.clutchState || '', gbx.shaftRpm || 0, gbx.slipRpm !== null && gbx.slipRpm !== undefined ? Math.round(gbx.slipRpm / 10) : '-',
                        gbx.inputTorqueNm !== null && gbx.inputTorqueNm !== undefined ? Math.round(gbx.inputTorqueNm / 5) : '-',
                        typeof t.torqueNm === 'number' ? Math.round(t.torqueNm / 5) : '-',
                        isBevPerf && typeof t.hvKw === 'number' ? t.hvKw.toFixed(1) : '-',
                        isBevPerf ? Math.round(this._evPeakKw) : 0,
                        isBevPerf ? Math.round(this._evPeakRegenKw) : 0,
                        isBevPerf && typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        isBevPerf && typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                        isBevPerf && typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        ls ? (ls.from + '-' + ls.to + ':' + (ls.durationMs || 0)) : '',
                        typeof t.boostBar === 'number' ? t.boostBar.toFixed(2) : '-',
                        typeof t.gLat === 'number' ? t.gLat.toFixed(2) : '0',
                        typeof t.gLong === 'number' ? t.gLong.toFixed(2) : '0',
                        typeof t.peakG === 'number' ? t.peakG.toFixed(2) : '0',
                        bHeat,
                        typeof t.brakeBar === 'number' ? Math.round(t.brakeBar) : -1,
                        Math.round((t.frictionG || 0) * 50),
                        typeof t.xdriveFrontPct === 'number' ? Math.round(t.xdriveFrontPct) : -1,
                        typeof t.roadGripMu === 'number' ? t.roadGripMu.toFixed(2) : '-',
                        typeof t.pedalPct === 'number' ? Math.round(t.pedalPct) : -1,
                        Math.round(t.oilTempC || -99), Math.round(t.gearboxOilC || -99),
                        Math.round(t.battTempC || -99), Math.round(t.iatC || -99),
                        maxTyreC !== null ? Math.round(maxTyreC) : -99,
                        tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.gearboxWarnC,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightPerformance(lRw.cv, t, profile, units, tempThresh, lang);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'health') {
                    const tp = t.tpms || {};
                    const cKey = ['FL', 'FR', 'RL', 'RR'].map((c) => {
                        const it = tp[c];
                        if (!it) return '-';
                        const pb = typeof it.pressureBar === 'number' ? Math.round(it.pressureBar * 20) : -1;
                        const tc = typeof it.tempC === 'number' ? Math.round(it.tempC) : -99;
                        return pb + ':' + tc;
                    }).join(',');
                    const bHeatH = (profile && typeof profile.brakeHeatPct === 'number') ? Math.round(profile.brakeHeatPct) : 0;
                    const rwKey = 'V|' + [
                        lang,
                        units.pressUnit, units.tempUnit, profile ? profile.vehicleType : 'phev',
                        cKey,
                        typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        Math.round(t.battTempC || -99),
                        Math.round(t.oilTempC || -99),
                        Math.round(t.gearboxOilC || -99),
                        bHeatH,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightHealth(lRw.cv, t, profile, units, lang);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'tpms' || rightWidgetPage === 'alert:tpms') {
                    const tpAlert = (activeAlert && domainPageOfAlert(activeAlert) === 'tpms')
                        ? activeAlert : (alertsByPage.tpms || null);
                    const tp = (tpAlert && tpAlert.previewTpms) || t.tpms || {};
                    const cKey = ['FL', 'FR', 'RL', 'RR'].map((c) => {
                        const it = tp[c];
                        if (!it) return '-';
                        const pb = typeof it.pressureBar === 'number' ? Math.round(it.pressureBar * 20) : -1;
                        const tc = typeof it.tempC === 'number' ? Math.round(it.tempC) : -99;
                        return pb + ':' + tc;
                    }).join(',');
                    const tpIdx = tpAlert ? alertList.indexOf(tpAlert) : -1;
                    const badgeTxt = (tpAlert && alertList.length > 1 && tpIdx >= 0)
                        ? ((tpIdx + 1) + '/' + alertList.length) : '';
                    const rwKey = 'P|' + [
                        lang, units.pressUnit, units.tempUnit, cKey, badgeTxt, this._alertDismissed ? 1 : 0,
                        tpAlert ? [tpAlert.id, tpAlert.severity, tpAlert.title || tpAlert.label, tpAlert.heroVal || '', tpAlert.detail || ''].join(':') : 'ok',
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightTpmsAlerts(lRw.cv, t, tpAlert, units, { badgeTxt, dismissed: this._alertDismissed, lang });
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'thermals' || rightWidgetPage === 'alert:thermals') {
                    const thAlert = (activeAlert && domainPageOfAlert(activeAlert) === 'thermals')
                        ? activeAlert : (alertsByPage.thermals || null);
                    const thIdx = thAlert ? alertList.indexOf(thAlert) : -1;
                    const badgeTxt = (thAlert && alertList.length > 1 && thIdx >= 0)
                        ? ((thIdx + 1) + '/' + alertList.length) : '';
                    const rwKey = 'H|' + [
                        lang, units.tempUnit, profile ? profile.vehicleType : 'phev', badgeTxt, this._alertDismissed ? 1 : 0,
                        Math.round(t.gearboxOilC || -99), Math.round(t.oilTempC || -99),
                        Math.round(t.coolantTempC || -99), Math.round(t.battTempC || -99), Math.round(t.iatC || -99),
                        typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        profile && typeof profile.brakeHeatPct === 'number' ? Math.round(profile.brakeHeatPct) : 0,
                        tempThresh.oilWarnC, tempThresh.coolantWarnC, tempThresh.gearboxWarnC,
                        thAlert ? [thAlert.id, thAlert.severity, thAlert.title || thAlert.label, thAlert.heroVal || '', thAlert.detail || ''].join(':') : 'ok',
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightThermals(lRw.cv, t, profile, thAlert, units, { badgeTxt, dismissed: this._alertDismissed, lang, tempThresh });
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'electrical' || rightWidgetPage === 'alert:electrical') {
                    const elAlert = (activeAlert && domainPageOfAlert(activeAlert) === 'electrical')
                        ? activeAlert : (alertsByPage.electrical || null);
                    const elIdx = elAlert ? alertList.indexOf(elAlert) : -1;
                    const badgeTxt = (elAlert && alertList.length > 1 && elIdx >= 0)
                        ? ((elIdx + 1) + '/' + alertList.length) : '';
                    const rwKey = 'E|' + [
                        lang, profile ? profile.vehicleType : 'phev', badgeTxt, this._alertDismissed ? 1 : 0,
                        typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        chg && chg.lscStatus ? chg.lscStatus : '',
                        elAlert ? [elAlert.id, elAlert.severity, elAlert.title || elAlert.label, elAlert.heroVal || '', elAlert.detail || ''].join(':') : 'ok',
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightElectrical(lRw.cv, t, profile, elAlert, units, { badgeTxt, dismissed: this._alertDismissed, lang });
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else if (rightWidgetPage === 'brakes' || rightWidgetPage === 'alert:brakes') {
                    const brAlert = (activeAlert && domainPageOfAlert(activeAlert) === 'brakes')
                        ? activeAlert : (alertsByPage.brakes || null);
                    const bHeat = (profile && typeof profile.brakeHeatPct === 'number') ? profile.brakeHeatPct : 0;
                    const brIdx = brAlert ? alertList.indexOf(brAlert) : -1;
                    const badgeTxt = (brAlert && alertList.length > 1 && brIdx >= 0)
                        ? ((brIdx + 1) + '/' + alertList.length) : '';
                    const rwKey = 'B|' + [
                        lang, units.tempUnit, units.speedUnit, bHeat, badgeTxt, this._alertDismissed ? 1 : 0,
                        typeof t.brakeBar === 'number' ? Math.round(t.brakeBar) : -1,
                        Math.round((t.frictionG || 0) * 100),
                        Math.round(t.ambientC || -99),
                        Math.round(t.speedKmh || 0),
                        brAlert ? [brAlert.id, brAlert.severity, brAlert.title || brAlert.label, brAlert.heroVal || '', brAlert.detail || ''].join(':') : 'ok',
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightBrakes(lRw.cv, t, profile, brAlert, units, { badgeTxt, dismissed: this._alertDismissed, lang });
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                } else {
                    const rwKey = 'T|' + [
                        lang, units.system, units.tempUnit, units.distUnit,
                        Math.round(t.erangeKm || -1), Math.round(t.frangeKm || -1),
                        Math.round((t.tripDistKm || -1) * 10), t.tripMinutes || -1,
                        Math.round(t.gearboxOilC || -99), Math.round(t.battTempC || -99),
                        Math.round(t.iatC || -99), typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        hero.value, hero.unit,
                    ].join('|');
                    if (this._layerNeedsPaint(lRw, rwKey) || rwKey !== this.lastRightWidgetKey) {
                        this._paintRightTrip(lRw.cv, t, hero, profile, units, lang);
                        this.lastRightWidgetKey = rwKey;
                        lRw.paintKey = rwKey;
                        rwPainted = true;
                    }
                }
                if (rwPainted) {
                    this._lastRwPaintMs = now;
                    this._lastRwPagePainted = rightWidgetPage;
                }
                this._finishLayer('right_widget', lRw, rwPainted, false, rwDirtyBand);
            } else {
                this._setVisible('right_widget', false, now);
            }

            // 1f2. Auto-fading iOS-style widget page indicator dots (200x20, z: 16; shown briefly on BC switch)
            // Locked permanently at Media's anchor (220, 468) so the dots never shift horizontally or vertically when cycling.
            if (pageDotsAlpha > 0 && dotCycle.length > 1) {
                const rwBaseX = clamp(RIGHT_WIDGET_BASE.x + cx, 1232, 1256);
                const rwBaseY = clamp(RIGHT_WIDGET_BASE.y + cy, 86, 96);
                const dotsRect = {
                    x: rwBaseX + 220 - Math.round(RIGHT_DOTS_W / 2),
                    y: rwBaseY + 468 - Math.round(RIGHT_DOTS_H / 2),
                    w: RIGHT_DOTS_W,
                    h: RIGHT_DOTS_H,
                };
                const alertSevSig = dotCycle.map((p) => {
                    if (String(p).indexOf('alert:') !== 0) return '';
                    const a = alertsByPage[String(p).slice(6)];
                    return a ? (a.severity === 'red' ? 'R' : 'A') : 'A';
                }).join('');
                const dotsStaticKey = dotCycle.length + ':' + pageDotsIdx + ':' + (dotCycle[dotCycle.length - 1] === 'off' ? 1 : 0) + ':' + alertSevSig;
                if (this._canUseDotsGpu()) {
                    const lDots = this._ensureDotsGpuLayer(dotsRect);
                    const dotsPainted = this._layerNeedsPaint(lDots, dotsStaticKey) || dotsStaticKey !== this.lastRightDotsKey;
                    if (dotsPainted) {
                        this._paintRightPageDots(lDots.cv, dotCycle, pageDotsIdx, 1.0, alertsByPage);
                        this.lastRightDotsKey = dotsStaticKey;
                        lDots.paintKey = dotsStaticKey;
                    }
                    this._finishLayer('right_dots', lDots, dotsPainted);
                    if (lDots.lastAnimStartMs !== this._pageDotsStartMs) {
                        const dotAge = Math.max(0, now - this._pageDotsStartMs);
                        const holdRem = Math.max(0, Math.round(PAGE_DOTS_HOLD_MS - dotAge));
                        const totalRem = Math.max(16, Math.round(PAGE_DOTS_TOTAL_MS - dotAge));
                        const keys = holdRem > 0
                            ? ('0:1 ' + holdRem + ':1 ' + totalRem + ':0')
                            : ('0:' + pageDotsAlpha.toFixed(3) + ' ' + totalRem + ':0');
                        const interp = this.cr.curves ? 'ease_out' : 'linear';
                        this.cr.uniform(lDots.ref, 'u_alpha', [holdRem > 0 ? 1 : pageDotsAlpha]);
                        lDots.fadeAnimId = this.cr.animate(lDots.ref, {
                            anim: lDots.fadeAnimId || undefined,
                            property: 'uniform',
                            name: 'u_alpha',
                            keys,
                            loop: false,
                            interp,
                        });
                        lDots.lastAnimStartMs = this._pageDotsStartMs;
                    }
                } else {
                    const lDots = this._ensureOrLocal('right_dots', Object.assign({ target: 'panel', visible: false, z: 16 }, dotsRect));
                    const alphaBucket = Math.round(pageDotsAlpha * 255);
                    const dotsKey = dotsStaticKey + ':' + alphaBucket;
                    const dotsPainted = this._layerNeedsPaint(lDots, dotsKey) || dotsKey !== this.lastRightDotsKey;
                    if (dotsPainted) {
                        this._paintRightPageDots(lDots.cv, dotCycle, pageDotsIdx, pageDotsAlpha, alertsByPage);
                        this.lastRightDotsKey = dotsKey;
                        lDots.paintKey = dotsKey;
                    }
                    this._finishLayer('right_dots', lDots, dotsPainted);
                }
            } else {
                const lDots = this.layers.right_dots;
                if (lDots && lDots.isEffect && lDots.fadeAnimId && this.cr && typeof this.cr.stop === 'function') {
                    this.cr.stop(lDots.ref, lDots.fadeAnimId);
                    lDots.fadeAnimId = 0;
                    lDots.lastAnimStartMs = -Infinity;
                }
                this._setVisible('right_dots', false, now);
            }
        } else {
            const lDots = this.layers.right_dots;
            if (lDots && lDots.isEffect && lDots.fadeAnimId && this.cr && typeof this.cr.stop === 'function') {
                this.cr.stop(lDots.ref, lDots.fadeAnimId);
                lDots.fadeAnimId = 0;
                lDots.lastAnimStartMs = -Infinity;
            }
            PANEL_ALL_LAYERS.forEach((n) => this._setVisible(n, false, now));
        }

        // 2a. HUD FULL-WIDTH TOP-ROW ROAD BANNER (544x38 at x=132..676, y=100..138 — exclusively for road/shields/exit)
        const hudTopY = clamp(HUD_BASE.y + hy, 100, 102);
        if (showHudTopRow) {
            const roadX = clamp(HUD_ROAD_BASE.x + hx, 120, 680 - HUD_ROAD_W);
            const lHudRoad = this._ensureOrLocal('hud_road', {
                target: 'hud', klass: 'overlay', contend: hudContend,
                x: roadX, y: hudTopY, w: HUD_ROAD_W, h: HUD_ROAD_H, visible: false, z: 14,
            });
            const rk = 'R:' + hudRoadKey(hn.show);
            const roadPainted = this._layerNeedsPaint(lHudRoad, rk) || rk !== this.lastHudRoadKey;
            if (roadPainted) {
                drawHudRoadBanner(lHudRoad.cv, hn.show);
                this.lastHudRoadKey = rk;
                lHudRoad.paintKey = rk;
            }
            this._finishLayer('hud_road', lHudRoad, roadPainted);
        } else {
            this._setVisible('hud_road', false, now);
        }

        // 2b. HUD TELEMETRY LAYER (268x100 at y=100..200 <= 202 ACC; uniform non-jumping layout below hud_road & strictly left of hud_headway)
        if (showHud) {
            const hudX = clamp(HUD_BASE.x + hx, 120, 140);
            const lHud = this._ensureOrLocal('hud_main', {
                target: 'hud', klass: 'overlay', contend: hudContend,
                x: hudX, y: hudTopY, w: HUD_BASE.w, h: HUD_BASE.h, visible: false, z: 12,
            });
            const hudGearTxt = gearDisplay !== 'off' ? dGearText : '';
            const hudKey = [
                lang, hudLine1, hudLine2, hudLine3,
                hero.value, hero.unit, hero.bolt ? 1 : 0, heroCol, heroUnitCol,
                subText, subCol, subBolt ? 1 : 0, hudGearTxt,
                showHudTopRow ? 1 : 0, showHudHeadway ? 1 : 0,
                units.tempUnit, units.pressUnit, units.speedUnit,
                typeof t.oilTempC === 'number' ? Math.round(t.oilTempC) : '-',
                typeof t.coolantTempC === 'number' ? Math.round(t.coolantTempC) : '-',
                typeof t.gearboxOilC === 'number' ? Math.round(t.gearboxOilC) : '-',
                typeof t.soc === 'number' ? Math.round(t.soc) : '-',
                typeof t.soc12 === 'number' ? Math.round(t.soc12) : '-',
                typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                typeof t.boostBar === 'number' ? t.boostBar.toFixed(2) : '-',
                typeof t.iatC === 'number' ? Math.round(t.iatC) : '-',
                typeof t.battTempC === 'number' ? Math.round(t.battTempC) : '-',
                brakeLit, brakeHold ? 1 : 0, t.absActive ? 1 : 0,
                brakeLit > 0 ? (fg.toFixed(2) + ':' + Math.round(t.brakeBar || 0)) : '',
                iceChargeKw > 0 ? iceChargeKw.toFixed(1) : '',
                activeAlert ? (activeAlert.id + ':' + activeAlert.severity + ':' + activeAlertBadge + ':' + (activeAlert.hudText || activeAlert.label || '')) : '',
                profile ? ((profile.isCold ? 1 : 0) + ':' + (profile.mode || '')) : '',
            ].join('|');
            const hudPainted = this._layerNeedsPaint(lHud, hudKey);
            if (hudPainted) {
                this._paintHud(
                    lHud.cv,
                    [hudLine1, hudLine2, hudLine3],
                    hero, heroCol, heroUnitCol, subText, subCol, subBolt,
                    hudGearTxt,
                    t, profile, units, fg, brakeLit, brakeHold, activeAlert,
                    showHudTopRow, showHudHeadway, iceChargeKw, lang, activeAlertBadge
                );
                lHud.paintKey = hudKey;
            }
            this._finishLayer('hud_main', lHud, hudPainted);
        } else {
            this._setVisible('hud_main', false, now);
        }

        // 2b2. HUD LEAD-CAR HEADWAY BADGE (120x41 at x=284..404 < 405 nav, y=139..180 > 138 road & < 202 ACC)
        if (showHudHeadway) {
            const hwX = clamp(HUD_HEADWAY_BASE.x + hx, 268, 404 - HUD_HEADWAY_BASE.w);
            const hwMinY = hudTopY + HUD_ROAD_H + 1;
            const hwY = clamp(HUD_HEADWAY_BASE.y + hy, hwMinY, 201 - HUD_HEADWAY_BASE.h);
            const lHudHw = this._ensureOrLocal('hud_headway', {
                target: 'hud', klass: 'overlay', contend: hudContend,
                x: hwX, y: hwY, w: HUD_HEADWAY_BASE.w, h: HUD_HEADWAY_BASE.h, visible: false, z: 13,
            });
            const lv = t.leadVehicle;
            const hwKey = [
                hudHeadwayMode, units.distUnit, units.speedUnit,
                lv && typeof lv.headwaySec === 'number' ? lv.headwaySec.toFixed(1) : '-',
                lv && typeof lv.distM === 'number' ? Math.round(lv.distM) : '-',
                lv && typeof lv.relSpeedKmh === 'number' ? Math.round(lv.relSpeedKmh) : '-',
                lv && lv.severity ? lv.severity : '',
            ].join('|');
            const hwPainted = this._layerNeedsPaint(lHudHw, hwKey);
            if (hwPainted) {
                this._paintHudHeadway(lHudHw.cv, lv, units, hudHeadwayMode);
                lHudHw.paintKey = hwKey;
            }
            this._finishLayer('hud_headway', lHudHw, hwPainted);
        } else {
            this._setVisible('hud_headway', false, now);
        }

        // 2c. HUD RIGHT-SIDE NAVIGATION OR ROAD-ALERT CARD / COMPACT PILL (264x232 at x=412..676, y=140..372)
        if (showOwnHudNav || showHudAlertCard || showHudAlertPillOnly) {
            const navX = clamp(HUD_NAV_BASE.x + hx, 406, 680 - HUD_NAV_W);
            const baseNavY = showHudTopRow ? HUD_NAV_BASE.y : 116;
            const navY = clamp(baseNavY + hy, showHudTopRow ? (hudTopY + HUD_ROAD_H + 1) : 100, 380 - HUD_NAV_H);
            const lHudNav = this._ensureOrLocal('hud_nav', {
                target: 'hud', klass: 'overlay', contend: hudContend,
                x: navX, y: navY, w: HUD_NAV_W, h: HUD_NAV_H, visible: false, z: 13,
            });
            const nk = showHudAlertCard
                ? ('A:' + lang + '|' + hudAlertKey(hudNavAlert) + '|f=' + (alertInFlash ? 1 : 0) + '|p=' + (alertPulseDim ? 1 : 0))
                : (showHudAlertPillOnly
                    ? ('P:' + lang + '|' + hudAlertKey(hudNavAlert))
                    : ('N:' + lang + '|' + hudNavKey(hn.show) + '|hr=' + (showHudTopRow ? 1 : 0) +
                        (showHudAlertCoexist ? ('|ca=' + hudAlertKey(hudNavAlert) + '|p=' + (alertPulseDim ? 1 : 0)) : '')));
            const navPainted = this._layerNeedsPaint(lHudNav, nk) || nk !== this.lastHudNavKey;
            if (navPainted) {
                if (showHudAlertCard) {
                    drawHudAlertCard(lHudNav.cv, hudNavAlert, { flashing: alertInFlash, pulseDim: alertPulseDim, lang });
                } else if (showHudAlertPillOnly) {
                    drawHudAlertStandalonePill(lHudNav.cv, hudNavAlert, { pulseDim: false, lang });
                } else {
                    drawHudNav(lHudNav.cv, hn.show, {
                        hideRoad: showHudTopRow,
                        alert: showHudAlertCoexist ? hudNavAlert : null,
                        pulseDim: showHudAlertCoexist && alertPulseDim,
                        lang,
                    });
                }
                this.lastHudNavKey = nk;
                lHudNav.paintKey = nk;
            }
            this._finishLayer('hud_nav', lHudNav, navPainted);
        } else {
            this._setVisible('hud_nav', false, now);
        }

        // 3. MAP SLOT SIDE-BOTTOM OVERLAYS (0x100, contend: false — Map-Only mode with independent Left & Right customization)
        if (showMapOverlay) {
            // map_speed (x=16) sits behind BMW's left speedometer bezel on 0x100; keep it hidden in map_only
            // (users who want Efficiency + Power in Map-Only select 'eff_power' on the visible Left readout!)
            this._setVisible('map_speed', false, now);

            const mapLeftRaw = s.mapLeftDisplay !== undefined
                ? resolveEffectiveOption('mapLeftDisplay', s.mapLeftDisplay, vtNow)
                : cornerLeftMode;
            const mapLeftMode = mapLeftRaw === 'auto' ? resolveCornerLeftMode('auto', profile, t, tempGaugeMode) : mapLeftRaw;
            const mapRightSetting = s.mapRightDisplay !== undefined
                ? resolveEffectiveOption('mapRightDisplay', s.mapRightDisplay, vtNow)
                : s.cornerRightDisplay;
            const mapRightMode = mapRightSetting === 'cabin'
                ? 'cabin'
                : resolveCornerRightMode(mapRightSetting, profile, t, hvSocGaugeEnabled);
            const mapGearOn = s.mapRightGear !== undefined ? (s.mapRightGear !== false) : (gearDisplay === 'next_to_d');
            const mapBrakeMode = s.mapRightBrake !== undefined ? resolveBrakeIndicatorMode(s.mapRightBrake, profile) : brakeMode;
            const mapShowBrake = mapBrakeMode !== 'off' && !isParked;

            const mlx = s.mapLeftX !== undefined ? clamp(Number(s.mapLeftX) || 0, -48, 48) : cx;
            const mly = s.mapLeftY !== undefined ? clamp(Number(s.mapLeftY) || 0, -48, 48) : cy;
            const mrx = s.mapRightX !== undefined ? clamp(Number(s.mapRightX) || 0, -48, 48) : cx;
            const mry = s.mapRightY !== undefined ? clamp(Number(s.mapRightY) || 0, -48, 48) : cy;

            if (mapLeftMode !== 'off') {
                const mlRect = {
                    x: clamp(MAP_LEFT_RECT.x + mlx, 138, 250),
                    y: clamp(MAP_LEFT_RECT.y + mly, 332, 412),
                    w: MAP_LEFT_RECT.w,
                    h: MAP_LEFT_RECT.h,
                };
                const lMapLeft = this._ensureOrLocal('map_left', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: mlRect.x, y: mlRect.y, w: mlRect.w, h: mlRect.h,
                    visible: false, z: 20,
                });
                const mlKey = [
                    lang, mapLeftMode, units.tempUnit,
                    typeof t.oilTempC === 'number' ? Math.round(t.oilTempC) : '-',
                    typeof t.coolantTempC === 'number' ? Math.round(t.coolantTempC) : '-',
                    typeof t.gearboxOilC === 'number' ? Math.round(t.gearboxOilC) : '-',
                    typeof t.soc === 'number' ? Math.round(t.soc) : '-',
                    typeof t.soc12 === 'number' ? Math.round(t.soc12) : '-',
                    typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                    typeof t.battTempC === 'number' ? Math.round(t.battTempC) : '-',
                    typeof t.iatC === 'number' ? Math.round(t.iatC) : '-',
                    mapLeftMode === 'eff_power' ? (hero.value + ':' + hero.unit + ':' + heroCol + ':' + subText + ':' + subCol) : '',
                    tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.coolantWarnC, tempThresh.gearboxWarnC,
                ].join('|');
                const mlPainted = this._layerNeedsPaint(lMapLeft, mlKey);
                if (mlPainted) {
                    this._paintMapLeft(lMapLeft.cv, t, units, mapLeftMode, tempThresh, lang, {
                        hero, heroCol, heroUnitCol, subText, subCol, subBolt, profile,
                    });
                    lMapLeft.paintKey = mlKey;
                }
                this._finishLayer('map_left', lMapLeft, mlPainted);
            } else {
                this._setVisible('map_left', false, now);
            }

            const alertMap = activeAlert;
            const gearOnMapRight = mapGearOn ? dGearText : '';
            const showMapRight = Boolean(mapShowBrake || mapRightMode !== 'off' || gearOnMapRight || alertMap);
            if (showMapRight) {
                const mrRect = {
                    x: clamp(MAP_RIGHT_RECT.x + mrx, 620, 748),
                    y: clamp(MAP_RIGHT_RECT.y + mry, 326, 406),
                    w: MAP_RIGHT_RECT.w,
                    h: MAP_RIGHT_RECT.h,
                };
                const lMapRight = this._ensureOrLocal('map_right', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: mrRect.x, y: mrRect.y, w: mrRect.w, h: mrRect.h,
                    visible: false, z: 20,
                });
                const mapShowNum = mapBrakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold);
                const mrKey = [
                    lang, mapRightMode, gearOnMapRight, units.tempUnit,
                    mapShowBrake ? 1 : 0, mapShowNum ? 1 : 0, brakeLit, t.absActive ? 1 : 0,
                    brakeLit > 0 ? (fg.toFixed(2) + ':' + Math.round(t.brakeBar || 0)) : '',
                    iceChargeKw > 0 ? iceChargeKw.toFixed(1) : '',
                    typeof t.soc === 'number' ? Math.round(t.soc) : '-',
                    typeof t.soc12 === 'number' ? Math.round(t.soc12) : '-',
                    typeof t.v12 === 'number' ? t.v12.toFixed(1) : '-',
                    typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : '-',
                    typeof t.battTempC === 'number' ? Math.round(t.battTempC) : '-',
                    typeof t.iatC === 'number' ? Math.round(t.iatC) : '-',
                    typeof t.oilTempC === 'number' ? Math.round(t.oilTempC) : '-',
                    typeof t.coolantTempC === 'number' ? Math.round(t.coolantTempC) : '-',
                    typeof t.gearboxOilC === 'number' ? Math.round(t.gearboxOilC) : '-',
                    alertMap ? (alertMap.id + ':' + alertMap.severity + ':' + activeAlertBadge + ':' + (alertMap.label || alertMap.hudText || '')) : '',
                    tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.coolantWarnC, tempThresh.gearboxWarnC,
                ].join('|');
                const mrPainted = this._layerNeedsPaint(lMapRight, mrKey);
                if (mrPainted) {
                    this._paintMapRight(
                        lMapRight.cv, gearOnMapRight, t, units, mapRightMode,
                        mapShowBrake, mapShowNum,
                        fg, brakeLit, Boolean(t.absActive), alertMap, iceChargeKw, lang, tempThresh, activeAlertBadge
                    );
                    lMapRight.paintKey = mrKey;
                }
                this._finishLayer('map_right', lMapRight, mrPainted);
            } else {
                this._setVisible('map_right', false, now);
            }
        } else {
            MAP_LAYER_NAMES.forEach((n) => this._setVisible(n, false, now));
        }

        // 4. Stationary dashed position guide outlines over real live widgets (zero fake sample content)
        const isStationary = !(typeof t.speedKmh === 'number' && isFinite(t.speedKmh) && t.speedKmh > 0.5);
        const posGuideTarget = (model && model.positionGuide && isStationary && !sleepYield && !backdropCal)
            ? String(model.positionGuide) : '';
        if (posGuideTarget) {
            const guides = [];
            const pushLiveLayer = (layerName) => {
                const ly = this.layers[layerName];
                if (ly && ly.visible && ly.rect && ly.target) {
                    guides.push({ target: ly.target, rect: ly.rect });
                }
            };
            if (posGuideTarget === 'cluster' && panelAllowed) {
                const clNames = ['below_speed', 'gear_d', 'cabin_temp', 'brake_rail', 'corner_left', 'corner_right', 'hv_soc_gauge', 'temp_gauge', 'right_widget'];
                for (let i = 0; i < clNames.length; i++) pushLiveLayer(clNames[i]);
            } else if (posGuideTarget === 'gear_d' && panelAllowed && !isBevCar) {
                if (this.layers.gear_d && this.layers.gear_d.visible && this.layers.gear_d.rect) {
                    guides.push({ target: 'panel', rect: this.layers.gear_d.rect });
                } else {
                    guides.push({
                        target: 'panel',
                        rect: { x: gearDigitX, y: clamp(GEAR_D_BASE.y + cy, 648, 654), w: GEAR_D_BASE.w, h: GEAR_D_BASE.h },
                    });
                }
            } else if (posGuideTarget === 'map_left' && showMapOverlay) {
                pushLiveLayer('map_left');
            } else if (posGuideTarget === 'map_right' && showMapOverlay) {
                pushLiveLayer('map_right');
            } else if (posGuideTarget === 'hud' && showHud) {
                const hNames = ['hud_main', 'hud_nav', 'hud_road', 'hud_headway'];
                for (let i = 0; i < hNames.length; i++) pushLiveLayer(hNames[i]);
            }
            this._syncPositionGuides(guides, now);
        } else {
            this._clearPositionGuides(now);
        }

        // Keep hud and panel scenes preloaded off-screen across temporary yields (requires cluster-render >= 0.7.0)
        this._syncTargetPreload('hud', ['hud_main', 'hud_nav', 'hud_road', 'hud_headway'], Boolean(wantHud && !sleepYield));
        this._syncTargetPreload(
            'panel',
            ['below_speed', 'right_widget', 'corner_left', 'corner_right', 'gear_d', 'cabin_temp', 'brake_rail'],
            Boolean(wantCluster && clusterSlotMode !== 'map_only' && canPanel && !sleepYield)
        );

        // Release pixel buffers of layers that have remained hidden for >= 10s to keep RAM lean
        this._reclaimIdleLayerBuffers(now);
    }

    _clearPositionGuides(now) {
        if (!this._posGuideCount) return;
        this._syncPositionGuides([], now);
    }

    _syncPositionGuides(guides, now) {
        const count = Array.isArray(guides) ? guides.length : 0;
        const maxN = Math.max(count, this._posGuideCount || 0);
        for (let i = 0; i < maxN; i++) {
            const name = 'pos_guide_' + i;
            const item = i < count ? guides[i] : null;
            const old = this.layers[name];
            if (!item) {
                if (old) {
                    this._setVisible(name, false, now);
                    if (this.cr && typeof this.cr.drop === 'function') this.cr.drop(old.ref);
                    delete this.layers[name];
                }
                continue;
            }
            if (old && old.target !== item.target) {
                this._setVisible(name, false, now);
                if (this.cr && typeof this.cr.drop === 'function') this.cr.drop(old.ref);
                delete this.layers[name];
            }
            const r = item.rect;
            const l = this._ensureOrLocal(name, {
                target: item.target,
                klass: item.target === 'map' ? 'overlay' : undefined,
                contend: item.target === 'map' ? false : undefined,
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                visible: false,
                z: 24,
            });
            const gKey = r.w + 'x' + r.h;
            const painted = this._layerNeedsPaint(l, gKey);
            if (painted) {
                l.cv.clear(COL.clear);
                drawDashedOutline(l.cv, POS_GUIDE_DASH_COL);
                l.paintKey = gKey;
            }
            this._finishLayer(name, l, painted);
        }
        this._posGuideCount = count;
    }

    _ensureOrLocal(name, opts) {
        if (this.cr) return this._ensureLayer(name, opts);
        const desiredContend = opts.contend !== undefined ? Boolean(opts.contend) : true;
        if (!this.layers[name]) {
            this.layers[name] = {
                ref: Object.keys(this.layers).length + 1,
                target: opts.target,
                rect: { x: opts.x, y: opts.y, w: opts.w, h: opts.h },
                cv: new Canvas(opts.w, opts.h),
                prevBuf: null,
                paintKey: '',
                hiddenSinceMs: 0,
                visible: opts.visible !== false,
                contend: desiredContend,
            };
        } else {
            if (!this.layers[name].cv) {
                this.layers[name].cv = new Canvas(opts.w, opts.h);
                this.layers[name].paintKey = '';
            }
            this.layers[name].rect.x = opts.x;
            this.layers[name].rect.y = opts.y;
            if (opts.contend !== undefined) this.layers[name].contend = desiredContend;
        }
        return this.layers[name];
    }

    _paintBelowSpeed(cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, reserveGearSlot, heroRightX, showLine1, showLine2) {
        cv.clear(COL.clear);
        const drawL1 = showLine1 !== false;
        const drawL2 = showLine2 !== false;
        const baseRx = typeof heroRightX === 'number' ? heroRightX : 108;
        const heroValStr = String(hero.value || '');
        const heroValW = cv.textWidth(heroValStr, 44, { font: 'num' });
        const heroBoltH = 28;
        const heroBoltW = hero.bolt ? (boltWidth(heroBoltH) + 5) : 0;
        const rx = drawL1 ? Math.max(baseRx, 6 + heroBoltW + Math.ceil(heroValW)) : baseRx;
        if (drawL1) {
            if (hero.bolt) {
                const bx = Math.max(4, Math.round(rx - heroValW - heroBoltW));
                drawLightningBolt(cv, bx, 13, heroCol, heroBoltH);
            }
            drawTextOutline(cv, heroValStr, rx, 43, 44, heroCol, { font: 'num', align: 'right' });
            const unitSize = String(hero.unit || '').length > 6 ? 17 : 21;
            drawTextOutline(cv, hero.unit, rx + 7, 39, unitSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
        }

        const line2Y = drawL1 ? 75 : 44;
        if (drawL2) {
            const subBoltH = 17;
            const subBoltPad = subBolt ? (boltWidth(subBoltH) + 4) : 0;
            if (reserveGearSlot) {
                const sFit = fitTextLine(cv, subText, Math.max(40, rx + 16 - subBoltPad), [21, 19, 17, 15], 'bold');
                const sw = drawTextOutline(cv, sFit.text, rx + 22, line2Y, sFit.size, subCol, { font: 'bold', align: 'right' });
                if (subBolt) {
                    const bx = Math.max(2, Math.round(rx + 22 - sw - subBoltPad));
                    drawLightningBolt(cv, bx, line2Y - subBoltH + 1, subCol, subBoltH);
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, rx + 32, line2Y, 22, COL.white, { font: 'bold', align: 'left' });
                }
            } else {
                const sFit = fitTextLine(cv, subText, Math.max(40, cv.w - 12 - subBoltPad), [22, 20, 18, 16], 'bold');
                if (subBolt) {
                    const tw = cv.textWidth(sFit.text, sFit.size, { font: 'bold' });
                    const totalW = subBoltPad + tw;
                    const x0 = Math.max(4, Math.round((cv.w - totalW) / 2));
                    drawLightningBolt(cv, x0, line2Y - subBoltH + 1, subCol, subBoltH);
                    drawTextOutline(cv, sFit.text, x0 + subBoltPad, line2Y, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, Math.round(cv.w / 2), line2Y, sFit.size, subCol, { font: 'bold', align: 'center' });
                }
            }
        } else if (gearStr) {
            drawTextOutline(cv, gearStr, Math.round(cv.w / 2), line2Y, 24, COL.white, { font: 'bold', align: 'center' });
        }
    }

    _paintGearNextToD(cv, digitStr) {
        if (!digitStr) {
            cv.clear(COL.clear);
            return;
        }
        const cacheKey = getFontSource() + ':' + cv.w + 'x' + cv.h + ':' + digitStr;
        const cached = this._gearDigitCache[cacheKey];
        if (cached && cached.length === cv.d.length) {
            cached.copy(cv.d);
            this._gearDigitCacheStats.hits++;
            return;
        }
        this._gearDigitCacheStats.misses++;
        cv.clear(COL.clear);
        drawTextOutline(cv, digitStr, 0, 46, 38, COL.white, { font: 'bold', align: 'left' });
        // Trim left glyph side-bearing once per digit so the first inked pixel sits flush at x=0
        // (world x=1461, strictly 1px outside KOMBI4 GEAR_WIN 1380..1460) for tightest safe spacing to 'D'.
        const d = cv.d;
        const w = cv.w;
        const h = cv.h;
        let minX = w;
        for (let y = 0; y < h; y++) {
            const row = y * w * 4;
            for (let x = 0; x < minX; x++) {
                if (d[row + x * 4 + 3] > 0) {
                    minX = x;
                    break;
                }
            }
        }
        if (minX > 0 && minX < w) {
            for (let y = 0; y < h; y++) {
                const row = y * w * 4;
                for (let x = 0; x < w; x++) {
                    const dst = row + x * 4;
                    if (x + minX < w) {
                        const src = row + (x + minX) * 4;
                        d[dst] = d[src];
                        d[dst + 1] = d[src + 1];
                        d[dst + 2] = d[src + 2];
                        d[dst + 3] = d[src + 3];
                    } else {
                        d[dst] = 0;
                        d[dst + 1] = 0;
                        d[dst + 2] = 0;
                        d[dst + 3] = 0;
                    }
                }
            }
        }
        this._gearDigitCache[cacheKey] = Buffer.from(d);
    }

    /**
     * Option A: Unboxed OEM two-row stacked interior cabin temperature (`51x50` at 1488..1539),
     * matching `12V` and `SOC` micro-header hierarchy, with HVAC thermal color coding:
     *   - `'cooling'` (AC cooling) -> Blue (`#5bc8ff`)
     *   - `'heating'` (Heating/Defrost) -> Orange (`#ff9f43`)
     *   - `'fan'` / `'off'` / `null` -> White (`#f2f5fa`)
     */
    _paintCabinTemp(cv, cabinTempC, units, hvacMode, lang) {
        cv.clear(COL.clear);
        const tf = formatTemp(cabinTempC, units);
        const numPart = String(tf.value);
        const unitPart = tf.unit;
        const pal = cabinHvacPalette(hvacMode);
        const cx = Math.round(cv.w / 2);

        drawTextOutline(cv, tr(lang, 'ov.cabin', 'CABIN'), cx, 17, 11, COL.tagGray, { font: 'bold', align: 'center' });

        let numSz = 20;
        let unitSz = 14;
        let nw = cv.textWidth(numPart, numSz, { font: 'bold' });
        let uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        if (nw + uw + 1 > cv.w - 3) {
            numSz = 18;
            unitSz = 13;
            nw = cv.textWidth(numPart, numSz, { font: 'bold' });
            uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        }
        const total = nw + uw + 1;
        const x0 = Math.max(1, Math.round(cx - total / 2));
        drawTextOutline(cv, numPart, x0, 42, numSz, pal.val, { font: 'bold', align: 'left' });
        drawTextOutline(cv, unitPart, x0 + nw + 1, 42, unitSz, pal.unit, { font: 'bold', align: 'left' });
    }

    /**
     * HV Battery State of Charge (%) centered in the upper dark pocket of BMW's HV battery sub-gauge
     * (bottom-right on PHEV, mirrored bottom-left on BEV), with crisp clearance above the '50' mark.
     */
    _paintHvSocGauge(cv, soc, lang) {
        cv.clear(COL.clear);
        const pct = clamp(Math.round(soc), 0, 100);
        const col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        drawTextOutline(cv, tr(lang, 'ov.soc', 'SOC'), 46, 20, 13, COL.tagGray, { font: 'bold', align: 'center' });
        drawTextOutline(cv, pct + '%', 46, 47, 29, col, { font: 'num', align: 'center' });
    }

    /**
     * Digital Temperature Overlay centered in the upper dark pocket of BMW's bottom-right
     * temperature sub-gauge (ICE Engine Coolant / Engine Oil, or BEV HV Battery / eDrive Temp).
     */
    _paintTempGauge(cv, t, units, mode, tempThresh, lang) {
        cv.clear(COL.clear);
        const thresh = (tempThresh && typeof tempThresh === 'object') ? tempThresh : resolveTempThresholds(null);
        let tag = tr(lang, 'ov.tag.cl', 'CL');
        let valC = t && t.coolantTempC;
        let valCol = COL.white;
        if (mode === 'batt') {
            tag = tr(lang, 'ov.tag.batt', 'BAT');
            valC = t && t.battTempC;
            if (typeof valC === 'number' && isFinite(valC)) {
                valCol = valC < 18 ? COL.icyBlue : (valC >= 40 ? COL.red : (valC > 32 ? COL.amber : COL.white));
            }
        } else if (mode === 'oil') {
            tag = tr(lang, 'ov.tag.oil', 'OIL');
            valC = t && t.oilTempC;
            if (typeof valC === 'number' && isFinite(valC)) {
                valCol = valC < thresh.coldOilC ? COL.icyBlue
                    : (valC >= thresh.oilWarnC + 14 ? COL.red
                        : (valC >= thresh.oilWarnC ? COL.amber : COL.white));
            }
        } else if (typeof valC === 'number' && isFinite(valC)) {
            valCol = valC < 70 ? COL.icyBlue
                : (valC >= thresh.coolantWarnC ? COL.red
                    : (valC >= thresh.coolantWarnC - 3 ? COL.amber : COL.white));
        }
        const cx = Math.round(cv.w / 2);
        const txt = formatTemp(valC, units).text;
        const fit = fitTextLine(cv, txt, cv.w - 6, [28, 25, 22, 19], 'num');
        drawTextOutline(cv, tag, cx, 20, 13, COL.tagGray, { font: 'bold', align: 'center' });
        drawTextOutline(cv, fit.text, cx, 49, fit.size, valCol, { font: 'num', align: 'center' });
    }

    _paintBrakeRail(cv, fg, litCount, absActive, showNum, brakeBar, iceChargeKw, iceChargeLit, activeWidthPx) {
        cv.clear(COL.clear);
        const spanW = (typeof activeWidthPx === 'number' && activeWidthPx > 40 && activeWidthPx < cv.w)
            ? activeWidthPx : cv.w;
        const compact = spanW < 220;
        const SEG_N = compact ? 12 : 20;
        const barX0 = 2;
        const barX1 = spanW - 2;
        const segW = (barX1 - barX0) / SEG_N;
        const effLit = compact && litCount > 0
            ? (litCount === 1 && fg <= 0.02 ? 1 : clamp(Math.round((fg / 0.55) * SEG_N), 1, SEG_N))
            : litCount;
        const chgLit = (!compact && effLit === 0 && typeof iceChargeLit === 'number' && iceChargeLit > 0) ? iceChargeLit : 0;

        for (let i = 0; i < SEG_N; i++) {
            const sx1 = Math.round(barX1 - i * segW) - 1;
            const sx0 = Math.round(barX1 - (i + 1) * segW) + 2;
            let col = COL.railDim;
            if (effLit > 0 && i < effLit) {
                const redAt = compact ? 8 : 13;
                const orgAt = compact ? 4 : 6;
                col = i >= redAt ? COL.red : (i >= orgAt ? COL.orange : COL.amber);
            } else if (chgLit > 0 && (SEG_N - 1 - i) < chgLit) {
                col = COL.cyan;
            }
            cv.fillRect(sx0, 21, Math.max(2, sx1 - sx0), 7, col);
        }

        if (effLit > 0 && showNum) {
            const hasBar = typeof brakeBar === 'number' && isFinite(brakeBar) && brakeBar >= 1.5;
            const valStr = hasBar ? (Math.round(brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
            const lbl = (absActive ? 'ABS ' : '') + valStr;
            const col = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
            drawTextOutline(cv, lbl, 3, 15, 15, col, { font: 'bold', align: 'left' });
        } else if (chgLit > 0 && showNum && typeof iceChargeKw === 'number' && isFinite(iceChargeKw)) {
            drawLightningBolt(cv, 3, 2, COL.cyan);
            drawTextOutline(cv, 'CHG +' + iceChargeKw.toFixed(1) + ' kW', 14, 15, 15, COL.cyan, { font: 'bold', align: 'left' });
        }
    }

    _paintBrakeRailLabel(cv, fg, effLit, absActive, brakeBar, iceChargeKw, chgLit) {
        cv.clear(COL.clear);
        if (effLit > 0) {
            const hasBar = typeof brakeBar === 'number' && isFinite(brakeBar) && brakeBar >= 1.5;
            const valStr = hasBar ? (Math.round(brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
            const lbl = (absActive ? 'ABS ' : '') + valStr;
            const col = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
            drawTextOutline(cv, lbl, 3, 15, 15, col, { font: 'bold', align: 'left' });
        } else if (chgLit > 0 && typeof iceChargeKw === 'number' && isFinite(iceChargeKw)) {
            drawLightningBolt(cv, 3, 2, COL.cyan);
            drawTextOutline(cv, 'CHG +' + iceChargeKw.toFixed(1) + ' kW', 14, 15, 15, COL.cyan, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerLeft(cv, t, units, mode, coldOrThresh, lang) {
        cv.clear(COL.clear);
        const thresh = (coldOrThresh && typeof coldOrThresh === 'object')
            ? coldOrThresh
            : resolveTempThresholds({ coldOilC: coldOrThresh });
        if (mode === 'soc12' || mode === 'v12') {
            const m = formatCornerRightMetric(t, units, mode, lang, thresh);
            const tagSz = 14;
            const gap = 5;
            const tagW = cv.textWidth(m.tag, tagSz, { font: 'bold' });
            const valFit = fitTextLine(cv, m.valText, Math.max(34, cv.w - 6 - tagW - gap), [22, 20, 18, 16], 'num');
            drawTextOutline(cv, m.tag, 3, 55, tagSz, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, valFit.text, 3 + tagW + gap, 56, valFit.size, m.col, { font: 'num', align: 'left' });
            return;
        }
        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < thresh.coldOilC;
        const isCritOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC + 14;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC;
        const colOil = isColdOil ? COL.icyBlue : (isCritOil ? COL.red : (isHotOil ? COL.amber : COL.white));
        const oilStr = tr(lang, 'ov.tag.oil', 'OIL') + ' ' + oil.text;
        if (mode === 'oil') {
            const oilFit = fitTextLine(cv, oilStr, cv.w - 8, [20, 18, 16, 15], 'bold');
            drawTextOutline(cv, oilFit.text, 3, 55, oilFit.size, colOil, { font: 'bold', align: 'left' });
            return;
        }
        // Slightly compact typography + extra right margin on top line so longer localized tags stay clear of the fuel gauge curve
        const oilFit = fitTextLine(cv, oilStr, cv.w - 14, [18, 17, 16, 15], 'bold');
        drawTextOutline(cv, oilFit.text, 3, 26, oilFit.size, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC + 10)
                ? COL.red
                : ((typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC) ? COL.amber : COL.neutralVal);
            const gbxStr = tr(lang, 'ov.tag.gbx', 'GBX') + ' ' + gbx.text;
            const gbxFit = fitTextLine(cv, gbxStr, cv.w - 10, [18, 17, 16, 15], 'bold');
            drawTextOutline(cv, gbxFit.text, 3, 51, gbxFit.size, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= thresh.coolantWarnC) ? COL.red : COL.neutralVal;
            const coolStr = tr(lang, 'ov.tag.cl', 'CL') + ' ' + cool.text;
            const coolFit = fitTextLine(cv, coolStr, cv.w - 10, [18, 17, 16, 15], 'bold');
            drawTextOutline(cv, coolFit.text, 3, 51, coolFit.size, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerRight(cv, t, units, mode, lang, tempThresh) {
        cv.clear(COL.clear);
        const m = formatCornerRightMetric(t, units, mode, lang, tempThresh);
        // Single-row bottom-aligned layout inside KOMBI4's safe pocket (1816..1914, 646..712):
        // keeps upper half (py < 33, world y = 646..678) 100% transparent so BMW's ICE cold-start
        // "cold" coolant label never overlaps, while staying clear of EV_RANGE (<= 1814) & SOC_GAUGE (<= 642).
        const rightX = cv.w - 3;
        const gap = 4;
        let tagSz = 14;
        let tagW = cv.textWidth(m.tag, tagSz, { font: 'bold' });
        const maxValW = Math.max(34, rightX - 2 - tagW - gap);
        const valFit = fitTextLine(cv, m.valText, maxValW, [22, 20, 18, 16, 14], 'num');
        const valW = cv.textWidth(valFit.text, valFit.size, { font: 'num' });
        if (rightX - valW - gap - tagW < 2) {
            tagSz = 12;
            tagW = cv.textWidth(m.tag, tagSz, { font: 'bold' });
        }
        drawTextOutline(cv, valFit.text, rightX, 56, valFit.size, m.col, { font: 'num', align: 'right' });
        drawTextOutline(cv, m.tag, rightX - valW - gap, 55, tagSz, COL.tagGray, { font: 'bold', align: 'right' });
    }

    /**
     * Right-Wing Gauge Border Calibration Grid Overlay (536x520 at world 1244..1780, 88..608):
     *   - Transparent canvas showing ONLY world (x, y) coordinate grid lines (20px minor, 50px major)
     *     and the current media backdrop mask curves (magenta = top/outer/bottom, yellow = inner-left seam)
     *     so a single photo of the cluster reveals exact stock gauge border coordinates to +/-1 px.
     */
    _paintRightGaugeGrid(cv, ox, oy) {
        cv.clear(COL.clear);
        const x0 = typeof ox === 'number' ? ox : RIGHT_WIDGET_BASE.x;
        const y0 = typeof oy === 'number' ? oy : RIGHT_WIDGET_BASE.y;
        const minorCol = [120, 210, 255, 85];
        const majorCol = [64, 225, 255, 185];
        const tickCol = [240, 248, 255, 210];
        const outerCol = [255, 70, 210, 255];
        const innerCol = [255, 225, 60, 255];
        const dotCol = [255, 255, 255, 255];

        // 20px minor grid
        for (let wx = Math.ceil(x0 / 20) * 20; wx < x0 + cv.w; wx += 20) {
            if (wx % 50 === 0) continue;
            const lx = wx - x0;
            cv.fillRect(lx, 0, 1, cv.h, minorCol);
        }
        for (let wy = Math.ceil(y0 / 20) * 20; wy < y0 + cv.h; wy += 20) {
            if (wy % 50 === 0) continue;
            const ly = wy - y0;
            cv.fillRect(0, ly, cv.w, 1, minorCol);
        }

        // 50px major grid
        for (let wx = Math.ceil(x0 / 50) * 50; wx < x0 + cv.w; wx += 50) {
            const lx = wx - x0;
            cv.fillRect(lx, 0, 1, cv.h, majorCol);
        }
        for (let wy = Math.ceil(y0 / 50) * 50; wy < y0 + cv.h; wy += 50) {
            const ly = wy - y0;
            cv.fillRect(0, ly, cv.w, 1, majorCol);
        }

        // 10px fine tick marks along wx=1500 & wy=350 crosshairs
        const axX = 1500 - x0;
        if (axX >= 4 && axX < cv.w - 4) {
            for (let wy = Math.ceil(y0 / 10) * 10; wy < y0 + cv.h; wy += 10) {
                const ly = wy - y0;
                const half = (wy % 50 === 0) ? 5 : 2;
                cv.fillRect(axX - half, ly, half * 2 + 1, 1, tickCol);
            }
        }
        const axY = 350 - y0;
        if (axY >= 4 && axY < cv.h - 4) {
            for (let wx = Math.ceil(x0 / 10) * 10; wx < x0 + cv.w; wx += 10) {
                const lx = wx - x0;
                const half = (wx % 50 === 0) ? 5 : 2;
                cv.fillRect(lx, axY - half, 1, half * 2 + 1, tickCol);
            }
        }

        // Trace current media backdrop curves directly over the grid
        const tracePts = (pts, col) => {
            if (!pts || pts.length < 2) return;
            const local = pts.map((p) => [p[0] - x0, p[1] - y0]);
            cv.polyline(local, 2, col);
            for (let i = 0; i < local.length; i++) {
                cv.circle(local[i][0], local[i][1], 2.5, dotCol);
            }
        };
        const wg = getWingGeometry();
        tracePts(wg.top, [56, 214, 255, 255]);
        tracePts(wg.handleBottom, [251, 146, 60, 255]);
        tracePts(wg.outer.map((p) => [p[1], p[0]]), outerCol);
        const lastInner = wg.inner[wg.inner.length - 1];
        const lastOuter = wg.outer[wg.outer.length - 1];
        if (lastInner && lastOuter) {
            tracePts([[lastInner[1], wg.bottomY], [lastOuter[1], wg.bottomY]], outerCol);
        }
        tracePts(wg.inner.map((p) => [p[1], p[0]]), innerCol);

        // Crisp world X coordinate labels (two bands so curved bezel never hides them)
        const xLabelYs = [174, 524];
        for (let wx = Math.ceil((x0 + 18) / 50) * 50; wx <= x0 + cv.w - 22; wx += 50) {
            const lx = wx - x0;
            for (let j = 0; j < xLabelYs.length; j++) {
                const ly = xLabelYs[j] - y0;
                if (ly >= 16 && ly <= cv.h - 6) {
                    drawTextOutline(cv, String(wx), lx, ly, 13, COL.white, { font: 'bold', align: 'center' });
                }
            }
        }

        // Crisp world Y coordinate labels along center (wx=1506) and left (wx=1356)
        const yLabelXs = [1356, 1506];
        for (let wy = Math.ceil((y0 + 14) / 50) * 50; wy <= y0 + cv.h - 8; wy += 50) {
            const ly = wy - y0;
            for (let j = 0; j < yLabelXs.length; j++) {
                const lx = yLabelXs[j] - x0;
                if (lx >= 6 && lx <= cv.w - 36) {
                    drawTextOutline(cv, String(wy), lx, ly - 3, 13, COL.cyan, { font: 'bold', align: 'left' });
                }
            }
        }

        // Compact legend at bottom-center clear of bezel curves
        drawTextOutline(cv, 'MAG:OUTER  YEL:LEFT', 1500 - x0, 586 - y0, 12, '#ffd6f5', { font: 'bold', align: 'center' });
    }

    /**
     * Live Interactive Backdrop Curve Calibration Overlay (536x520 at world 1244..1780, 88..608):
     *   - Uses the live playing album artwork (when available) or a light cyan tint at high transparency
     *     so the stock gauge border shines clearly right through the mask.
     *   - Uniform slim 1.25px curves across all 5 edges (no heavy bolding on the active edge) +
     *     slim open-center hairline reticle so the exact target border pixel stays unobstructed.
     */
    _paintRightBackdropCal(cv, cal, ox, oy, media) {
        cv.clear(COL.clear);
        const x0 = typeof ox === 'number' ? ox : RIGHT_WIDGET_BASE.x;
        const y0 = typeof oy === 'number' ? oy : RIGHT_WIDGET_BASE.y;
        const wg = getWingGeometry();
        const activeCurve = (cal && cal.curve) || 'outer';
        const ptIdx = (cal && typeof cal.pointIdx === 'number') ? cal.pointIdx : 0;
        const step = (cal && typeof cal.step === 'number') ? cal.step : 5;

        // 1. High-transparency live wing mask using currently playing cover art (or light cyan fallback)
        const liveCover = (media && media.cover && media.cover.d && media.cover.w && media.cover.h) ? media.cover : null;
        if (liveCover) {
            const bgBuf = buildStockBackdrop(liveCover, cv.w, cv.h, {
                ox: x0,
                oy: y0,
                peakAlpha: 56,
                noVignette: true,
            });
            if (bgBuf && bgBuf.length === cv.d.length) {
                bgBuf.copy(cv.d);
            } else {
                paintWingMaskPreview(cv, x0, y0, [56, 189, 248, 44]);
            }
        } else {
            paintWingMaskPreview(cv, x0, y0, [56, 189, 248, 44]);
        }

        // 2. All 5 color-coded boundary curves at uniform slim 1.25px width (zero bolding on active edge)
        const topWorld = wg.top.map((p) => [p[0], p[1]]);
        const handleBotWorld = wg.handleBottom.map((p) => [p[0], p[1]]);
        const outerWorld = wg.outer.map((p) => [p[1], p[0]]);
        const innerWorld = wg.inner.map((p) => [p[1], p[0]]);
        const botLeftX = innerWorld.length ? innerWorld[innerWorld.length - 1][0] : 1429;
        const botRightX = outerWorld.length ? outerWorld[outerWorld.length - 1][0] : 1576;
        const botWorld = [[botLeftX, wg.bottomY], [botRightX, wg.bottomY]];

        const curveDefs = [
            { id: 'top', pts: topWorld, col: [56, 214, 255, 215], dim: [56, 214, 255, 145], showDots: true },
            { id: 'handleBottom', pts: handleBotWorld, col: [251, 146, 60, 215], dim: [251, 146, 60, 145], showDots: true },
            { id: 'outer', pts: outerWorld, col: [255, 82, 218, 215], dim: [255, 82, 218, 145], showDots: true },
            { id: 'inner', pts: innerWorld, col: [255, 214, 68, 215], dim: [255, 214, 68, 145], showDots: true },
            { id: 'bottom', pts: botWorld, col: [74, 222, 128, 215], dim: [74, 222, 128, 145], showDots: false },
        ];

        const drawCurve = (def, isSel) => {
            if (!def.pts || def.pts.length < 2) return;
            const local = def.pts.map((p) => [p[0] - x0, p[1] - y0]);
            cv.polyline(local, 1.25, isSel ? def.col : def.dim);
            if (!def.showDots) return;
            for (let i = 0; i < local.length; i++) {
                const lx = local[i][0];
                const ly = local[i][1];
                if (isSel) {
                    cv.circle(lx, ly, 2.3, [0, 0, 0, 175]);
                    cv.circle(lx, ly, 1.4, [255, 255, 255, 235]);
                } else {
                    cv.circle(lx, ly, 1.9, [0, 0, 0, 130]);
                    cv.circle(lx, ly, 1.1, def.col);
                }
            }
        };

        // Draw inactive curves first, active curve on top with the same slim hairline stroke
        for (let i = 0; i < curveDefs.length; i++) {
            if (curveDefs[i].id !== activeCurve) drawCurve(curveDefs[i], false);
        }
        for (let i = 0; i < curveDefs.length; i++) {
            if (curveDefs[i].id === activeCurve) drawCurve(curveDefs[i], true);
        }

        // 3. Highlight active control point with a slim open-center hairline reticle (center pixel stays unobstructed!)
        let selWorld = null;
        let selCount = 1;
        let selNum = 1;
        let curveLabel = 'OUTER RIGHT';
        let curveHex = '#ff66e0';
        if (activeCurve === 'top') {
            curveLabel = 'HANDLE TOP';
            curveHex = '#38d6ff';
            selCount = topWorld.length;
            const i = clamp(ptIdx, 0, Math.max(0, selCount - 1));
            selNum = i + 1;
            selWorld = topWorld[i];
        } else if (activeCurve === 'handleBottom') {
            curveLabel = 'HANDLE BOT';
            curveHex = '#fb923c';
            selCount = handleBotWorld.length;
            const i = clamp(ptIdx, 0, Math.max(0, selCount - 1));
            selNum = i + 1;
            selWorld = handleBotWorld[i];
        } else if (activeCurve === 'inner') {
            curveLabel = 'INNER LEFT';
            curveHex = '#ffd644';
            selCount = innerWorld.length;
            const i = clamp(ptIdx, 0, Math.max(0, selCount - 1));
            selNum = i + 1;
            selWorld = innerWorld[i];
        } else if (activeCurve === 'bottom') {
            curveLabel = 'BOTTOM EDGE';
            curveHex = '#4ade80';
            selCount = 1;
            selNum = 1;
            selWorld = [Math.round((botLeftX + botRightX) / 2), wg.bottomY];
        } else {
            selCount = outerWorld.length;
            const i = clamp(ptIdx, 0, Math.max(0, selCount - 1));
            selNum = i + 1;
            selWorld = outerWorld[i];
        }

        if (selWorld) {
            const sx = Math.round(selWorld[0] - x0);
            const sy = Math.round(selWorld[1] - y0);
            // Slim 1px open-center crosshair ticks outside the target ring (gap r=0..6 keeps target border clear)
            const tickGap = 6;
            const tickLen = 6;
            // Subtle 1px shadow offsets for crisp visibility on bright or dark backgrounds
            cv.fillRect(sx - tickGap - tickLen, sy + 1, tickLen, 1, [0, 0, 0, 150]);
            cv.fillRect(sx + tickGap + 1, sy + 1, tickLen, 1, [0, 0, 0, 150]);
            cv.fillRect(sx + 1, sy - tickGap - tickLen, 1, tickLen, [0, 0, 0, 150]);
            cv.fillRect(sx + 1, sy + tickGap + 1, 1, tickLen, [0, 0, 0, 150]);
            // Crisp 1px bright white crosshair ticks
            cv.fillRect(sx - tickGap - tickLen, sy, tickLen, 1, [255, 255, 255, 245]);
            cv.fillRect(sx + tickGap + 1, sy, tickLen, 1, [255, 255, 255, 245]);
            cv.fillRect(sx, sy - tickGap - tickLen, 1, tickLen, [255, 255, 255, 245]);
            cv.fillRect(sx, sy + tickGap + 1, 1, tickLen, [255, 255, 255, 245]);
            // Slim 1.2px open yellow reticle ring centered symmetrically on exact pixel (sx, sy)
            cv.arc(sx + 0.5, sy + 0.5, 5.4, 6.3, 0, 360, [0, 0, 0, 140]);
            cv.arc(sx + 0.5, sy + 0.5, 4.3, 5.5, 0, 360, [255, 232, 64, 245]);
        }

        // 4. Compact translucent coordinate badge parked in the open left pocket (world x=1254..1430, y=300..396)
        const bx = 1254 - x0;
        const by = 300 - y0;
        const bw = 176;
        const bh = 96;
        const bcx = bx + Math.round(bw / 2);
        cv.roundRect(bx, by, bw, bh, 10, [8, 14, 24, 180]);
        cv.strokeRoundRect(bx, by, bw, bh, 10, 1.2, [120, 185, 235, 155]);
        drawTextOutline(cv, curveLabel + (selCount > 1 ? (' ' + selNum + '/' + selCount) : ''), bcx, by + 23, 15, curveHex, { font: 'bold', align: 'center' });
        const coordLine = activeCurve === 'bottom'
            ? ('Y ' + wg.bottomY)
            : (selWorld ? ('X ' + Math.round(selWorld[0]) + '  Y ' + Math.round(selWorld[1])) : '--');
        drawTextOutline(cv, coordLine, bcx, by + 56, 22, COL.white, { font: 'num', align: 'center' });
        const statusTxt = 'STEP ' + step + 'px' + (cal && cal.saved ? '  SAVED' : '');
        drawTextOutline(cv, statusTxt, bcx, by + 82, 14, (cal && cal.saved) ? '#6ee7b7' : '#cbd5e1', { font: 'bold', align: 'center' });
    }

    /**
     * Re-implemented OEM-scale Right-Wing Media Playback Widget (536x520 at 1244,88):
     *   - Gauge-edge translucent album-art backdrop filling the right-wing face cleanly (y=91..599, out to x=1772)
     *   - Default 2-line layout: 176x176 artwork + Title (42..32px) + Artist (31..25px)
     *   - Optional 3-line layout (when mediaShowAlbum is enabled & album is available): slightly more compact
     *     152x152 artwork + Title (36..28px) + Artist (26..22px) + Album (21..17px) while keeping the progress
     *     bar and page dots locked to the exact same bottom anchor.
     */
    _paintRightMedia(cv, media, titleInfoPre, ox, oy, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const lang = o.lang || 'en';
        const th = o.theme || clusterThemePalette(o.driveMode);
        const hasMedia = Boolean(media && media.active && media.title);
        const showAlbum = Boolean(o.showAlbum && hasMedia && media.album);
        const fgCx = 220; // world x = 1464
        const coverSide = showAlbum ? 156 : COVER_SIDE; // 156 when showing 3 lines, 176 default
        const coverX = fgCx - Math.round(coverSide / 2); // 142 (album) or 132 (default)
        const coverY = showAlbum ? 86 : 98;
        const cover = hasMedia ? media.cover : null;

        if (cover && cover.d && cover.w > 0 && cover.h > 0) {
            const bgBuf = buildStockBackdrop(cover, cv.w, cv.h, {
                ox: typeof ox === 'number' ? ox : 1244,
                oy: typeof oy === 'number' ? oy : 88,
                vx: fgCx,
                vy: showAlbum ? 270 : 274,
            });
            if (bgBuf && bgBuf.length === cv.d.length) {
                bgBuf.copy(cv.d);
            }
            blitCoverArt(cv, coverX, coverY, cover, 4, coverSide);
        } else {
            const defCover = buildStockDefaultCover(o.driveMode, hasMedia, th.coverAccent);
            const bgBuf = buildStockBackdrop(defCover, cv.w, cv.h, {
                ox: typeof ox === 'number' ? ox : 1244,
                oy: typeof oy === 'number' ? oy : 88,
                vx: fgCx,
                vy: showAlbum ? 270 : 274,
                peakAlpha: hasMedia ? 80 : 62,
            });
            if (bgBuf && bgBuf.length === cv.d.length) {
                bgBuf.copy(cv.d);
            }
            blitCoverArt(cv, coverX, coverY, defCover, 2, coverSide);
            cv.strokeRoundRect(coverX, coverY, coverSide, coverSide, 2, 1.5, [176, 186, 198, 128]);
        }

        if (!hasMedia) {
            const noMediaFit = fitTextLine(cv, tr(lang, 'ov.noMedia', 'No Media Playing'), 376, [30, 27, 24], 'bold');
            drawTextClean(cv, noMediaFit.text, fgCx, 344, noMediaFit.size, COL.mediaSub, { font: 'bold', align: 'center' });
            return;
        }

        const titleSizes = showAlbum ? [36, 33, 30, 28] : [42, 38, 35, 32];
        const tInfo = titleInfoPre || paginateTitle(cv, media.title, showAlbum ? 390 : 392, titleSizes, titleSizes[titleSizes.length - 1], 0);
        if (tInfo && tInfo.text) {
            drawTextClean(cv, tInfo.text, fgCx, showAlbum ? 296 : 338, tInfo.size, COL.white, { font: 'bold', align: 'center' });
        }

        const srcDisp = media.source ? tr(lang, 'media.src.' + media.source, media.source) : '';
        const subRaw = media.artist || srcDisp || '';
        if (subRaw) {
            const aFit = fitTextLine(cv, subRaw, showAlbum ? 384 : 388, showAlbum ? [26, 24, 22] : [31, 28, 25], 'label');
            drawTextClean(cv, aFit.text, fgCx, showAlbum ? 336 : 382, aFit.size, '#dde3ec', { font: 'label', align: 'center' });
        }

        if (showAlbum) {
            const alFit = fitTextLine(cv, media.album, 376, [22, 20, 18], 'label');
            if (alFit.text) {
                drawTextClean(cv, alFit.text, fgCx, 372, alFit.size, COL.tagGray, { font: 'label', align: 'center' });
            }
        }

        this._drawRightMediaProgressStrip(cv, media, fgCx, showAlbum, srcDisp, lang, th);
    }

    _drawRightMediaProgressStrip(cv, media, fgCx, showAlbum, srcDisp, lang, theme) {
        const th = theme || clusterThemePalette('comfort');
        const barW = 356;
        const barX0 = fgCx - Math.round(barW / 2); // 42 -> world x = 1286..1642
        const barX1 = barX0 + barW;
        const barY = 440; // world y = 528..540 (balanced top/bottom clearance above stock '20 mi' at y=556 & 'Power %' at y=586)
        const barH = 12;

        if (typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number') {
            const frac = clamp(media.frac || 0, 0, 1);
            const fillW = Math.max(barH + 2, Math.round(barW * frac));
            const rem = typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec);
            const remLabel = media.playing === false ? (tr(lang, 'ov.paused', 'PAUSED') + '  -' + formatDuration(rem)) : ('-' + formatDuration(rem));
            drawTextClean(cv, remLabel, barX1, showAlbum ? 424 : 426, showAlbum ? 21 : 22, media.playing === false ? COL.tagGray : '#e4eaf2', { font: 'label', align: 'right' });

            fillSlantBar(cv, barX0, barY, barW, barH, barW, COL.progTrack);
            fillSlantBar(cv, barX0, barY, barW, barH, fillW, media.playing === false ? [164, 170, 178, 230] : th.progFill);
        } else {
            const liveTag = media.playing === false ? tr(lang, 'ov.paused', 'PAUSED') : (srcDisp || tr(lang, 'ov.liveAudio', 'LIVE AUDIO'));
            drawTextClean(cv, liveTag, barX1, 428, 20, media.playing === false ? COL.tagGray : COL.mediaTime, { font: 'label', align: 'right' });
        }
    }

    /**
     * Fast 1 Hz progress-only update for the Media widget: restores ONLY rows 396..458 (62 rows
     * instead of 520) from the cached backdrop buffer and repaints the timer + slant progress bar,
     * skipping 1.11 MB canvas clear, cover art blit, and title/artist/album glyph rendering.
     */
    _paintRightMediaProgressOnly(cv, media, ox, oy, opts) {
        const o = opts || {};
        const lang = o.lang || 'en';
        const th = o.theme || clusterThemePalette(o.driveMode);
        const showAlbum = Boolean(o.showAlbum && media && media.album);
        const fgCx = 220;
        const cover = media ? media.cover : null;
        let bgBuf = null;
        if (cover && cover.d && cover.w > 0 && cover.h > 0) {
            bgBuf = buildStockBackdrop(cover, cv.w, cv.h, {
                ox: typeof ox === 'number' ? ox : 1244,
                oy: typeof oy === 'number' ? oy : 88,
                vx: fgCx,
                vy: showAlbum ? 270 : 274,
            });
        } else {
            const defCover = buildStockDefaultCover(o.driveMode, true, th.coverAccent);
            bgBuf = buildStockBackdrop(defCover, cv.w, cv.h, {
                ox: typeof ox === 'number' ? ox : 1244,
                oy: typeof oy === 'number' ? oy : 88,
                vx: fgCx,
                vy: showAlbum ? 270 : 274,
                peakAlpha: 80,
            });
        }
        const rowBytes = cv.w * 4;
        const b0 = 396 * rowBytes;
        const b1 = 458 * rowBytes;
        if (bgBuf && bgBuf.length === cv.d.length) {
            bgBuf.copy(cv.d, b0, b0, b1);
        } else {
            cv.d.fill(0, b0, b1);
        }
        const srcDisp = media && media.source ? tr(lang, 'media.src.' + media.source, media.source) : '';
        this._drawRightMediaProgressStrip(cv, media, fgCx, showAlbum, srcDisp, lang, th);
    }

    /**
     * Right-Wing Title-Free Full-Scale Efficiency Use-Case Widget (`'efficiency'` / `'consumption'`):
     *   - Drops redundant page title to utilize BMW's open upper-left wing pocket (optional Car Status
     *     range tag at `x=26, y=92` only when confirmed by vehicle selection) and full Media height.
     *   - Stock-matched asymmetric BMW boomerang efficiency gauge (`226px` main + `32px` below-zero regen)
     *     concentric with the right-wing gauge bezel, with stock wide scales (`0..90 MPG`, `0..20 mi/kWh`),
     *     left-side `top/mid/0` ticks, right-side `Ø` average pointer, and compact bottom 3 trip readouts.
     */
    _paintRightConsumption(cv, t, eff, profile, units, lang, theme) {
        cv.clear(COL.clear);
        const th = theme || clusterThemePalette(t && t.driveMode, profile && profile.vehicleType);
        const isCrimson = Boolean(th.isCrimson);
        const leftX = 26;
        const botLeft = 30;
        const botRight = 396;
        const midX = 212;
        const botCx = 213;
        const isEv = Boolean(profile && profile.isEv);
        const isPhev = !profile || profile.vehicleType === 'phev';
        const evMode = (units && units.evEffUnit) || 'mi_kwh';
        const fuelMode = (units && units.fuelEffUnit) || 'mpg_us';
        const isMiDist = units && units.distUnit === 'mi';
        const dScale = isMiDist ? 0.6213711922 : 1;
        const dUnit = isMiDist ? ' mi' : ' km';
        const isDfco = Boolean(!isEv && eff && eff.isDfco);
        const hvKw = (t && typeof t.hvKw === 'number' && isFinite(t.hvKw)) ? t.hvKw : null;
        const isRegen = isEv
            ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
            : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

        // 1. Scale & unit config matching BMW's stock wide instrument-cluster ranges
        let scale;
        if (isEv) {
            if (evMode === 'kwh_100km') scale = { max: 40, mid: '20', top: '40', unit: 'kWh/100km', higherBetter: false };
            else if (evMode === 'wh_mi') scale = { max: 600, mid: '300', top: '600', unit: 'Wh/mi', higherBetter: false };
            else scale = { max: 20, mid: '10', top: '20', unit: 'mi/kWh', higherBetter: true };
        } else {
            if (fuelMode === 'l_100km') scale = { max: 20, mid: '10', top: '20', unit: 'l/100km', higherBetter: false };
            else if (fuelMode === 'km_l') scale = { max: 30, mid: '15', top: '30', unit: 'km/L', higherBetter: true };
            else if (fuelMode === 'mpg_uk') scale = { max: 90, mid: '45', top: '90', unit: 'MPG UK', higherBetter: true };
            else scale = { max: 90, mid: '45', top: '90', unit: 'MPG', higherBetter: true };
        }

        // 2. Instantaneous value + formatted display text (consistent with below_speed & HUD)
        let instNum = null;
        let instText = '---';
        if (isEv) {
            const evZeroDraw = Boolean((eff && eff.isEvRegen) || isRegen || (eff && eff.evKmPerKwh >= 500));
            const ef = formatEvEff(eff && eff.evKmPerKwh, units, Boolean(eff && eff.isEvRegen));
            instText = ef.value;
            if (eff && typeof eff.evKmPerKwh === 'number' && isFinite(eff.evKmPerKwh) && eff.evKmPerKwh > 0) {
                if (evMode === 'kwh_100km') instNum = evZeroDraw ? 0 : (100 / eff.evKmPerKwh);
                else if (evMode === 'wh_mi') instNum = evZeroDraw ? 0 : (1000 / (eff.evKmPerKwh * 0.6213711922));
                else instNum = evZeroDraw ? scale.max : (eff.evKmPerKwh * 0.6213711922);
            }
        } else {
            const ff = formatFuelEff(eff && eff.fuelLPer100km, isDfco, units);
            instText = ff.value;
            if (isDfco) {
                instNum = scale.higherBetter ? scale.max : 0;
            } else if (eff && typeof eff.fuelLPer100km === 'number' && isFinite(eff.fuelLPer100km) && eff.fuelLPer100km > 0) {
                if (fuelMode === 'l_100km') instNum = eff.fuelLPer100km;
                else if (fuelMode === 'km_l') instNum = 100 / eff.fuelLPer100km;
                else if (fuelMode === 'mpg_uk') instNum = 282.480936 / eff.fuelLPer100km;
                else instNum = 235.214583 / eff.fuelLPer100km;
            }
        }

        // 3. Average value from BMW Car Status selected range (ConsumptionHistory3 / ResetLogic3 / KombiIF)
        let avgNum = null;
        let avgText = '';
        if (isEv && t && typeof t.avgEvKmPerKwh === 'number' && isFinite(t.avgEvKmPerKwh) && t.avgEvKmPerKwh > 0) {
            if (evMode === 'kwh_100km') { avgNum = 100 / t.avgEvKmPerKwh; avgText = avgNum.toFixed(1); }
            else if (evMode === 'wh_mi') { avgNum = 1000 / (t.avgEvKmPerKwh * 0.6213711922); avgText = String(Math.round(avgNum)); }
            else { avgNum = t.avgEvKmPerKwh * 0.6213711922; avgText = avgNum.toFixed(1); }
        } else if (!isEv && t && typeof t.avgFuelL100 === 'number' && isFinite(t.avgFuelL100) && t.avgFuelL100 > 0) {
            if (fuelMode === 'l_100km') { avgNum = t.avgFuelL100; avgText = avgNum.toFixed(1); }
            else if (fuelMode === 'km_l') { avgNum = 100 / t.avgFuelL100; avgText = avgNum.toFixed(1); }
            else if (fuelMode === 'mpg_uk') { avgNum = 282.480936 / t.avgFuelL100; avgText = avgNum.toFixed(1); }
            else { avgNum = 235.214583 / t.avgFuelL100; avgText = avgNum.toFixed(1); }
        }

        // Soft frameless contrast scrim + powertrain ambient glow (strictly y <= 454 clear of page dots & Power %)
        const effGlowRgb = isEv ? [56, 199, 255] : (isCrimson ? th.glowRgb : [168, 176, 186]);
        paintWingContrastBackdrop(cv, 210, 260, effGlowRgb, isEv ? 26 : (isCrimson ? 20 : 16));

        // Left-aligned Car Status range tag only when confirmed by in-car selection (omitted if unavailable)
        const rawRangeLbl = (t && t.bcResetLabel) ? String(t.bcResetLabel).trim() : '';
        const rangeLbl = rawRangeLbl ? tr(lang, 'ov.reset.' + rawRangeLbl.toUpperCase(), rawRangeLbl) : '';
        if (rangeLbl) {
            const rngFit = fitTextLine(cv, rangeLbl, 148, [16, 15, 14], 'bold');
            drawTextOutline(cv, rngFit.text, leftX, 92, rngFit.size, COL.tagGray, { font: 'bold', align: 'left' });
        }

        // 4. Stock-Matched Asymmetric BMW Boomerang Efficiency Gauge (y = 98..324 main, y = 330..362 regen)
        // Smooth-corner hyperbola joining the exact calibrated right-wing upper (+0.84) & lower (-0.58) bezel slopes
        const yTop = 98;
        const yBot = 324;
        const yMid = Math.round((yTop + yBot) / 2); // 211 (50% mark: 45 MPG / 10 mi/kWh)
        const yRegTop = 330;
        const yRegBot = 362;
        const bandW = 32;
        const outerXAt = (py) => {
            const dy = py - 220;
            const lTop = 342 + 0.84 * dy;
            const lBot = 342 - 0.58 * dy;
            const dL = lTop - lBot;
            return Math.round(0.5 * (lTop + lBot) - 0.5 * Math.sqrt(dL * dL + 1600));
        };

        const fillFrac = (instNum !== null && isFinite(instNum)) ? clamp(instNum / scale.max, 0, 1) : 0;
        const yFill = instNum !== null ? Math.round(yBot - fillFrac * (yBot - yTop)) : (yBot + 1);
        const regenFrac = isRegen
            ? (hvKw !== null && hvKw < -0.3 ? clamp(Math.abs(hvKw) / 35, 0.35, 1) : 0.74)
            : 0;
        const yRegFill = yRegTop + Math.round(regenFrac * (yRegBot - yRegTop));

        const d = cv.d;
        const setPx = (px, py, r, g, b, a) => {
            if (px < 0 || px >= cv.w || py < 0 || py >= cv.h) return;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        };

        for (let py = yTop; py <= yBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const fRow = (yBot - py) / (yBot - yTop);
            const isSubTick = (py > yTop + 4 && py < yBot - 4) && (Math.abs((fRow * 4) - Math.round(fRow * 4)) < 0.014);
            const isLit = instNum !== null && py >= yFill;
            const isCap = instNum !== null && fillFrac > 0.01 && (py === yFill || py === yFill + 1);

            for (let px = ix; px <= ox; px++) {
                const edgeOut = px >= ox - 2;
                const edgeIn = px === ix;
                if (edgeOut) {
                    setPx(px, py, isLit ? 246 : 216, isLit ? 248 : 220, isLit ? 252 : 226, isLit ? 252 : 230);
                } else if (edgeIn) {
                    setPx(px, py, 96, 102, 112, 145);
                } else if (isCap) {
                    setPx(px, py, isEv ? 215 : 252, isEv ? 250 : 250, isEv ? 255 : 248, 255);
                } else if (isSubTick && px >= ox - 9) {
                    setPx(px, py, 232, 236, 242, 235);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    if (isEv) {
                        setPx(px, py, Math.round(28 + depth * 42), Math.round(162 + depth * 62), Math.round(234 + depth * 21), 238);
                    } else if (isCrimson) {
                        setPx(px, py, Math.round(206 + depth * 49), Math.round(72 + depth * 46), Math.round(58 + depth * 36), 236);
                    } else {
                        setPx(px, py, Math.round(162 + depth * 62), Math.round(172 + depth * 60), Math.round(186 + depth * 56), 232);
                    }
                } else {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(24 + depth * 16), Math.round(26 + depth * 16), Math.round(30 + depth * 18), 206);
                }
            }
        }
        // Stock-style crisp horizontal white top & bottom end-caps + mid-scale inward white tick
        const oxTop = outerXAt(yTop);
        cv.fillRect(oxTop - bandW - 14, yTop, bandW + 16, 2, [226, 236, 248, 242]);
        const oxMid = outerXAt(yMid);
        cv.fillRect(oxMid - 12, yMid - 1, 13, 3, [236, 244, 255, 245]);
        const oxBot = outerXAt(yBot);
        cv.fillRect(oxBot - bandW - 14, yBot, bandW + 16, 2, [226, 236, 248, 242]);

        // Below-zero charge / recuperation pocket continuing exact lower bezel slope
        for (let py = yRegTop; py <= yRegBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const isLit = isRegen && py <= yRegFill;
            for (let px = ix; px <= ox; px++) {
                if (px >= ox - 2) {
                    setPx(px, py, isLit ? 85 : 118, isLit ? 218 : 142, isLit ? 255 : 170, isLit ? 248 : 185);
                } else if (px === ix) {
                    setPx(px, py, 72, 96, 126, 145);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(28 + depth * 40), Math.round(148 + depth * 68), 255, 240);
                } else {
                    setPx(px, py, 14, 24, 38, 198);
                }
            }
        }
        const oxRegBot = outerXAt(yRegBot);
        cv.fillRect(oxRegBot - bandW, yRegBot, bandW + 1, 1, [118, 142, 170, 185]);

        // Compact vector battery icon [- +] neatly right of regen pocket
        const batX = oxRegBot + 26;
        const batY = 338;
        const batCol = isRegen ? [56, 199, 255, 255] : [86, 124, 162, 195];
        cv.strokeRoundRect(batX, batY + 4, 26, 15, 2, 1.8, batCol);
        cv.fillRect(batX + 5, batY, 4, 4, batCol);
        cv.fillRect(batX + 17, batY, 4, 4, batCol);
        cv.fillRect(batX + 5, batY + 10, 5, 2, batCol);
        cv.fillRect(batX + 15, batY + 10, 6, 2, batCol);
        cv.fillRect(batX + 17, batY + 8, 2, 6, batCol);

        // 5. Stock-style left-side scale labels (top / mid / 0) keeping right side 100% dedicated to Ø average
        drawTextOutline(cv, scale.top, oxTop - bandW - 19, yTop + 7, 19, '#d0d6de', { font: 'bold', align: 'right' });
        drawTextOutline(cv, scale.mid, oxMid - bandW - 11, yMid + 7, 19, COL.tagGray, { font: 'bold', align: 'right' });
        drawTextOutline(cv, '0', oxBot - bandW - 19, yBot + 7, 19, '#d0d6de', { font: 'bold', align: 'right' });

        // 6. Average reference white pointer bar + vector Ø symbol + average number on the right (zero label collision!)
        if (avgNum !== null && isFinite(avgNum)) {
            const avgFrac = clamp(avgNum / scale.max, 0, 1);
            const yAvg = Math.round(yBot - avgFrac * (yBot - yTop));
            const oxA = outerXAt(yAvg);
            const ixA = oxA - bandW;
            cv.fillRect(ixA - 7, yAvg + 2, bandW + 17, 2, [2, 6, 12, 225]);
            cv.fillRect(ixA - 7, yAvg - 2, bandW + 17, 4, [248, 252, 255, 255]);

            const avgLabelY = clamp(yAvg + 10, yTop + 26, yBot + 4);
            const phiCx = oxA + 17;
            const phiCy = avgLabelY - 9;
            cv.arc(phiCx, phiCy, 5.2, 7.1, 0, 360, [236, 244, 252, 250]);
            cv.line(phiCx - 6.5, phiCy + 6.5, phiCx + 6.5, phiCy - 6.5, 1.8, [236, 244, 252, 250]);
            const avgMaxW = Math.max(44, 398 - (phiCx + 11));
            const avgFit = fitTextLine(cv, avgText, avgMaxW, [30, 26, 22], 'num');
            drawTextOutline(cv, avgFit.text, phiCx + 11, avgLabelY, avgFit.size, COL.white, { font: 'num', align: 'left' });
        }

        // 7. Large left instantaneous hero readout + unit + powertrain tag (cleanly clear left of mid tick label)
        const heroX = 214;
        const heroCol = isRegen ? COL.cyan : COL.white;
        const heroFit = fitTextLine(cv, instText, 188, instText.length >= 4 ? [62, 54, 46] : [72, 62, 52], 'num');
        drawTextOutline(cv, heroFit.text, heroX, 214, heroFit.size, heroCol, { font: 'num', align: 'right' });
        const unitFit = fitTextLine(cv, scale.unit, 188, [23, 20, 18], 'bold');
        drawTextOutline(cv, unitFit.text, heroX, 250, unitFit.size, COL.neutralVal, { font: 'bold', align: 'right' });
        const pwrTag = isEv
            ? (isRegen ? tr(lang, 'ov.eff.evRegen', 'EV REGEN') : tr(lang, 'ov.eff.evDrive', 'EV DRIVE'))
            : (isDfco ? tr(lang, 'ov.eff.coasting', 'COASTING') : tr(lang, 'ov.eff.gasEngine', 'GAS ENGINE'));
        const pwrFit = fitTextLine(cv, pwrTag, 188, [17, 15, 14], 'bold');
        drawTextOutline(cv, pwrFit.text, heroX, 280, pwrFit.size, isEv ? COL.cyan : COL.tagGray, { font: 'bold', align: 'right' });

        // 8. Frameless Hybrid / Powertrain Context Status Line (compact lower placement giving more room to gauge)
        const stInfo = formatEfficiencyStatus(t, eff, profile, units, lang);
        const stFit = fitTextLine(cv, stInfo.text, 354, [18, 17, 16, 15], 'bold');
        const stW = cv.textWidth(stFit.text, stFit.size, { font: 'bold' });
        const dotX = Math.max(leftX + 2, Math.round(midX - (stW + 16) / 2) + 5);
        cv.circle(dotX, 381, 4.6, stInfo.dotRgb);
        drawTextOutline(cv, stFit.text, dotX + 12, 387, stFit.size, stInfo.color, { font: 'bold', align: 'left' });

        // 9. Hairline + 3 Compact Non-Redundant Trip Columns (smaller footprint so efficiency graphic dominates)
        cv.fillRect(botLeft, 403, botRight - botLeft, 1, COL.divider);
        const fmtDist = (km) => (typeof km === 'number' && isFinite(km) && km >= 0)
            ? ((km * dScale).toFixed(1) + dUnit) : '--';
        const fmtTime = (mins) => {
            if (typeof mins !== 'number' || !isFinite(mins) || mins < 0) return '--';
            const m = Math.round(mins);
            const h = Math.floor(m / 60);
            return h > 0 ? (h + 'h ' + (m % 60) + 'm') : (m + 'm');
        };
        const avgSpdStr = (t && typeof t.bcAvgSpeedKmh === 'number' && isFinite(t.bcAvgSpeedKmh) && t.bcAvgSpeedKmh > 0.5)
            ? (formatSpeed(t.bcAvgSpeedKmh, units).value + ' ' + formatSpeed(t.bcAvgSpeedKmh, units).unit) : '--';
        const hasCoast = Boolean(t && typeof t.bcCoastingKm === 'number' && isFinite(t.bcCoastingKm) && t.bcCoastingKm >= 0);
        const tripVal = (t && typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm) && t.tripDistKm >= 0)
            ? fmtDist(t.tripDistKm) : fmtTime(t && t.tripMinutes);

        const lblEdrive = tr(lang, 'ov.eff.lblEdrive', 'eDRIVE');
        const lblCoast = tr(lang, 'ov.eff.lblCoast', 'COAST');
        const lblAvgSpd = tr(lang, 'ov.eff.lblAvgSpd', 'AVG SPD');
        const lblTrip = tr(lang, 'ov.eff.lblTrip', 'TRIP');
        const lblTime = tr(lang, 'ov.eff.lblTime', 'TIME');
        let cols;
        if (isPhev) {
            cols = [
                { lbl: lblEdrive, val: fmtDist(t && t.bcEdriveKm), col: COL.cyan },
                hasCoast
                    ? { lbl: lblCoast, val: fmtDist(t.bcCoastingKm), col: COL.white }
                    : { lbl: lblAvgSpd, val: avgSpdStr, col: COL.white },
                { lbl: lblTrip, val: tripVal, col: COL.white },
            ];
        } else {
            cols = [
                hasCoast
                    ? { lbl: lblCoast, val: fmtDist(t.bcCoastingKm), col: COL.white }
                    : { lbl: lblTime, val: fmtTime(t && t.tripMinutes), col: COL.white },
                { lbl: lblAvgSpd, val: avgSpdStr, col: COL.white },
                { lbl: lblTrip, val: tripVal, col: COL.white },
            ];
        }
        const xs = [botLeft, botCx, botRight];
        const aligns = ['left', 'center', 'right'];
        for (let i = 0; i < 3; i++) {
            drawTextOutline(cv, cols[i].lbl, xs[i], 421, 14, COL.tagGray, { font: 'bold', align: aligns[i] });
            const vFit = fitTextLine(cv, cols[i].val, 118, [24, 22, 20], 'num');
            drawTextOutline(cv, vFit.text, xs[i], 447, vFit.size, cols[i].col, { font: 'num', align: aligns[i] });
        }
    }

    /**
     * Right-Wing Title-Free Full-Scale Performance Use-Case Widget (`'performance'`):
     *   - Automatically adapts color theme to BMW Drive Mode (Sport Crimson-Red, Eco Pro Cyan-Blue,
     *     Comfort eDrive Cyan in EV or Warm Comfort Bronze-Amber in Gas) while keeping nominal
     *     thermal headroom bars neutral so amber/red thermal warnings always pop immediately.
     *   - Drops redundant page title to place the giant `56px` active gear, `1-8` gear ladder,
     *     hardware clutch pill & shift speed (or Cold Start RPM limit) cleanly into BMW's open
     *     upper-left pocket (`y=72..144`, `x=26..336`, strictly clear of stock `40`).
     *   - Full-width (`x=26..398`) `34px` shaft/e-motor RPM & Torque/Boost bar, `94px` 2D G-force
     *     reticle + `34px` Peak G | Brakes & smart `xDRIVE -> GRIP -> THROTTLE` bar, and `34px`
     *     4-limiter thermal headroom strip down to `y=450` (matching Media height).
     */
    _paintRightPerformance(cv, t, profile, units, coldOilC, lang) {
        if (profile && profile.vehicleType === 'bev') {
            this._paintRightPerformanceBev(cv, t, profile, units, lang);
            return;
        }
        cv.clear(COL.clear);
        const tel = t || {};
        const prof = profile || {};
        const gbx = tel.gearbox || {};
        const isEv = Boolean(prof.isEv);
        const isPhev = prof.vehicleType !== 'ice';
        const isCold = Boolean(prof.isCold);
        const driveMode = tel.driveMode || 'comfort';
        const pal = performanceDrivePalette(driveMode, isEv, isCold, lang);

        const leftX = 26;
        const rightX = 398;
        const spanW = rightX - leftX; // 372
        const topRightSafe = 336;
        const midX = 212;

        const bHeat = (typeof prof.brakeHeatPct === 'number' && isFinite(prof.brakeHeatPct))
            ? clamp(Math.round(prof.brakeHeatPct), 0, 100) : 0;
        const perfThresh = (coldOilC && typeof coldOilC === 'object')
            ? coldOilC
            : resolveTempThresholds({ coldOilC });
        const anyHot = (typeof tel.oilTempC === 'number' && tel.oilTempC >= perfThresh.oilWarnC) ||
            (typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= perfThresh.gearboxWarnC) ||
            (isPhev && typeof tel.battTempC === 'number' && tel.battTempC >= 42) ||
            bHeat >= 55;

        paintWingContrastBackdrop(cv, midX, 260, anyHot && driveMode !== 'sport' ? [255, 150, 56] : pal.glowRgb, anyHot ? 26 : 22);

        // ---- ZONE 1A: ASYMMETRIC TOP-LEFT GEAR & TRANSMISSION BLOCK (y=72..144, x=26..336 clearing '40') ----
        const gearNum = (typeof gbx.gear === 'number' && gbx.gear >= 1 && gbx.gear <= 8)
            ? gbx.gear
            : ((typeof tel.gear === 'number' && tel.gear >= 1 && tel.gear <= 8) ? tel.gear : null);
        const stage = tel.stage || (gearNum ? 'D' : 'P');
        const prog = tel.program || 'D';
        const progTxt = (stage === 'P' || stage === 'R' || stage === 'N')
            ? stage : (gearNum ? (prog + gearNum) : prog);
        drawTextOutline(cv, progTxt, leftX, 130, 56, pal.gearCol, { font: 'bold', align: 'left' });

        // 8-gear horizontal ladder (1..8) tucked right of active gear, stopping cleanly before '40'
        const ladX0 = 138;
        const ladStep = 26;
        for (let g = 1; g <= 8; g++) {
            const gx = ladX0 + (g - 1) * ladStep;
            const isCur = gearNum === g && stage === 'D';
            const gCol = isCur ? pal.gearCol : '#62748b';
            drawTextOutline(cv, String(g), gx, 100, isCur ? 26 : 18, gCol, { font: 'bold', align: 'center' });
            if (isCur) {
                cv.fillRect(gx - 9, 107, 18, 3, pal.accentRgba);
            }
        }

        // Single semantic clutch pill + last shift speed (or Cold Start RPM ceiling) on row 2 of top pocket
        const cState = gbx.clutchState || (stage === 'P' ? 'parked' : (gearNum ? 'locked' : 'idle'));
        let clLabel = tr(lang, 'ov.perf.clutch.idle', 'IDLE');
        let clCol = '#cbd5e1';
        let clBg = [22, 34, 50, 228];
        let clRim = [100, 128, 160, 185];
        if (cState === 'locked') {
            clLabel = tr(lang, 'ov.perf.clutch.locked', 'DIRECT');
            clCol = COL.green;
            clBg = [14, 52, 42, 234];
            clRim = [52, 211, 153, 215];
        } else if (cState === 'sailing') {
            clLabel = tr(lang, 'ov.perf.clutch.sailing', 'SAILING');
            clCol = COL.cyan;
            clBg = [12, 42, 62, 234];
            clRim = [56, 199, 255, 215];
        } else if (cState === 'shifting') {
            clLabel = tr(lang, 'ov.perf.clutch.shifting', 'SHIFT');
            clCol = COL.amber;
            clBg = [64, 42, 12, 234];
            clRim = [255, 179, 71, 220];
        } else if (cState === 'slip') {
            const sl = typeof gbx.slipRpm === 'number' ? Math.round(gbx.slipRpm) : 0;
            const slStr = sl >= 0 ? ('+' + sl) : String(sl);
            clLabel = tr(lang, 'ov.perf.clutch.slip', 'SLIP {0}', slStr);
            clCol = COL.amber;
            clBg = [64, 42, 12, 234];
            clRim = [255, 179, 71, 220];
        } else if (cState === 'open') {
            clLabel = tr(lang, 'ov.perf.clutch.open', 'OPEN');
        } else if (cState === 'parked') {
            clLabel = tr(lang, 'ov.perf.clutch.parked', 'PARK');
        }
        const pillX = 128;
        const pillW = 92;
        cv.roundRect(pillX, 116, pillW, 27, 13, clBg);
        cv.strokeRoundRect(pillX, 116, pillW, 27, 13, 1.5, clRim);
        const clFit = fitTextLine(cv, clLabel, pillW - 12, [16, 14, 13], 'bold');
        drawTextOutline(cv, clFit.text, pillX + Math.round(pillW / 2), 136, clFit.size, clCol, { font: 'bold', align: 'center' });

        const ls = gbx.lastShift;
        const hasTimedShift = Boolean(ls && ls.from && ls.to && ls.from !== ls.to &&
            typeof ls.durationMs === 'number' && isFinite(ls.durationMs) && ls.durationMs > 0);
        if (isCold && prof.coldCeilingRpm) {
            const coldTxt = tr(lang, 'ov.perf.maxRpm', 'MAX {0}', Math.round(prof.coldCeilingRpm));
            const cFit = fitTextLine(cv, coldTxt, topRightSafe - (pillX + pillW + 8), [19, 17, 16], 'bold');
            drawTextOutline(cv, cFit.text, topRightSafe, 137, cFit.size, '#93c5fd', { font: 'bold', align: 'right' });
        } else if (hasTimedShift) {
            const shiftVal = ls.from + '->' + ls.to + ' ' + Math.round(ls.durationMs) + 'ms';
            const shFit = fitTextLine(cv, shiftVal, topRightSafe - (pillX + pillW + 8), [19, 17, 16], 'bold');
            drawTextOutline(cv, shFit.text, topRightSafe, 137, shFit.size, '#d8e2ee', { font: 'bold', align: 'right' });
        } else if (gbx.ratioText) {
            drawTextOutline(cv, gbx.ratioText, topRightSafe, 137, 18, '#b4c6dc', { font: 'bold', align: 'right' });
        }

        // ---- ZONE 1B: 2 SPACIOUS FULL-SCALE POWERTRAIN READOUTS + LOAD BAR (y=156..234) ----
        const shaftRpm = (typeof gbx.shaftRpm === 'number' && isFinite(gbx.shaftRpm) && gbx.shaftRpm > 0)
            ? Math.round(gbx.shaftRpm)
            : (typeof tel.rpm === 'number' && tel.rpm > 0 ? Math.round(tel.rpm) : 0);
        const shaftLbl = (gbx.shaftSource === 'emotor' || isEv)
            ? tr(lang, 'ov.perf.emotor', 'E-MOTOR')
            : tr(lang, 'ov.perf.inShaft', 'IN SHAFT');
        const shaftStr = shaftRpm > 0 ? formatCommaInt(shaftRpm) : '--';
        drawTextOutline(cv, shaftLbl, leftX, 176, 17, pal.labelCol, { font: 'bold', align: 'left' });
        const shW = drawTextOutline(cv, shaftStr, leftX, 212, 34, COL.white, { font: 'num', align: 'left' });
        if (shaftRpm > 0) {
            drawTextOutline(cv, 'rpm', leftX + shW + 5, 212, 18, COL.tagGray, { font: 'bold', align: 'left' });
        }

        // Output metric: show live Boost on heavy turbo boost, else combined input Torque (Nm / lb-ft)
        const hasBoost = !isEv && typeof tel.boostBar === 'number' && isFinite(tel.boostBar) && tel.boostBar >= 0.35;
        const hasTq = typeof gbx.inputTorqueNm === 'number' && isFinite(gbx.inputTorqueNm);
        const isUs = units && units.system === 'us';
        const isPsi = units && units.pressUnit === 'psi';
        let outLbl = isEv ? tr(lang, 'ov.perf.etorque', 'E-TORQUE') : tr(lang, 'ov.perf.torque', 'TORQUE');
        let outVal = '--';
        let outCol = COL.white;
        let loadFrac = 0;
        if (hasBoost) {
            outLbl = tr(lang, 'ov.perf.boost', 'BOOST');
            outVal = isPsi ? ((tel.boostBar * 14.5037738).toFixed(1) + ' psi') : (tel.boostBar.toFixed(2) + ' bar');
            outCol = tel.boostBar >= 1.1 ? COL.amber : pal.accent;
            loadFrac = clamp(tel.boostBar / 1.5, 0.06, 1);
        } else if (hasTq) {
            const absTq = Math.abs(gbx.inputTorqueNm);
            outVal = isUs ? (Math.round(gbx.inputTorqueNm * 0.737562) + ' lb-ft') : (Math.round(gbx.inputTorqueNm) + ' Nm');
            outCol = absTq >= 425 ? COL.amber : (isEv ? pal.accent : COL.white);
            loadFrac = clamp(absTq / 500, 0.04, 1);
        }
        drawTextOutline(cv, outLbl, rightX, 176, 17, pal.labelCol, { font: 'bold', align: 'right' });
        const outFit = fitTextLine(cv, outVal, 176, [34, 30, 26], 'num');
        drawTextOutline(cv, outFit.text, rightX, 212, outFit.size, outCol, { font: 'num', align: 'right' });

        // Thick full-width Torque / Boost Load Bar (y = 224..233)
        const barY = 224;
        cv.roundRect(leftX, barY, spanW, 9, 4, pal.barTrack);
        if (loadFrac > 0) {
            const barCol = loadFrac >= 0.85 ? [255, 118, 52, 255] : (isCold ? [96, 165, 250, 245] : pal.accentRgba);
            cv.roundRect(leftX, barY, Math.max(10, Math.round(spanW * loadFrac)), 9, 4, barCol);
        }

        cv.fillRect(leftX, 245, spanW, 1, pal.divider);

        // ---- ZONE 2: ENLARGED 94px 2D G-FORCE RETICLE | BRAKES & SMART xDRIVE/GRIP/THROTTLE (y=252..354) ----
        const gLat = (typeof tel.gLat === 'number' && isFinite(tel.gLat)) ? tel.gLat : 0;
        const gLong = (typeof tel.gLong === 'number' && isFinite(tel.gLong)) ? tel.gLong : 0;
        const peakG = (typeof tel.peakG === 'number' && isFinite(tel.peakG))
            ? tel.peakG : Math.sqrt(gLat * gLat + gLong * gLong);
        const gCx = leftX + 49;
        const gCy = 304;
        const gR = 47;
        cv.arc(gCx, gCy, gR - 1.6, gR, 0, 360, pal.reticleRing);
        cv.arc(gCx, gCy, gR * 0.5 - 1, gR * 0.5, 0, 360, pal.reticleInner);
        cv.fillRect(gCx - gR, gCy, gR * 2, 1, pal.reticleInner);
        cv.fillRect(gCx, gCy - gR, 1, gR * 2, pal.reticleInner);

        const gx = gCx + clamp(gLat, -1, 1) * gR;
        const gy = gCy + clamp(-gLong, -1, 1) * gR;
        const gTrailCol = [pal.accentRgba[0], pal.accentRgba[1], pal.accentRgba[2], 165];
        cv.line(gCx, gCy, gx, gy, 2.5, gTrailCol);
        const gDotCol = peakG >= 0.75 ? [255, 179, 71, 255] : pal.accentRgba;
        cv.circle(gx, gy, 8.5, [gDotCol[0], gDotCol[1], gDotCol[2], 95]);
        cv.circle(gx, gy, 5.0, gDotCol);

        const gSub = gLong <= -0.25 ? tr(lang, 'ov.perf.gBraking', 'BRAKING')
            : (gLong >= 0.25 ? tr(lang, 'ov.perf.gAccel', 'ACCEL')
                : (Math.abs(gLat) >= 0.25 ? tr(lang, 'ov.perf.gCorner', 'CORNER') : tr(lang, 'ov.perf.gSmooth', 'SMOOTH')));
        drawTextOutline(cv, tr(lang, 'ov.perf.peakG', 'PEAK G'), 206, 276, 17, pal.labelCol, { font: 'bold', align: 'right' });
        drawTextOutline(cv, peakG.toFixed(2) + 'g', 206, 316, 34, peakG >= 0.75 ? COL.amber : COL.white, { font: 'num', align: 'right' });
        drawTextOutline(cv, gSub, 206, 344, 17, COL.tagGray, { font: 'bold', align: 'right' });

        // Vertical hairline
        cv.fillRect(218, 258, 1, 92, pal.subDivider);

        // Right column: ROTOR stays fixed on top row (y=279..300); bottom row (y=330..351) swaps CALIPER vs xDRIVE/GRIP/THROTTLE
        const rx0 = 230;
        const rW = rightX - rx0; // 168
        const hasBar = typeof tel.brakeBar === 'number' && isFinite(tel.brakeBar) && tel.brakeBar >= 4;
        const hasHardFric = typeof tel.frictionG === 'number' && isFinite(tel.frictionG) && tel.frictionG >= 0.12;
        const activeBrake = hasBar || hasHardFric;

        const bStr = bHeat < 10 ? tr(lang, 'ov.brk.cool', 'COOL') : (bHeat + '%');
        const bValCol = bHeat >= 85 ? COL.red : (bHeat >= 55 ? COL.amber : COL.white);
        const bBarCol = bHeat >= 85 ? [239, 68, 68, 255] : (bHeat >= 55 ? [255, 179, 71, 255] : [52, 211, 153, 245]);
        drawTextOutline(cv, tr(lang, 'ov.perf.rotor', 'ROTOR'), rx0, 279, 17, pal.labelCol, { font: 'bold', align: 'left' });
        drawTextOutline(cv, bStr, rightX, 281, 26, bValCol, { font: 'num', align: 'right' });
        cv.roundRect(rx0, 291, rW, 9, 4, pal.barTrack);
        cv.roundRect(rx0, 291, Math.max(10, Math.round(rW * Math.max(0.08, bHeat / 100))), 9, 4, bBarCol);

        if (activeBrake) {
            const calVal = hasBar ? (Math.round(tel.brakeBar) + ' bar') : (tel.frictionG.toFixed(2) + 'g');
            const calFrac = hasBar ? clamp(tel.brakeBar / 70, 0.08, 1) : clamp(tel.frictionG / 0.85, 0.08, 1);
            drawTextOutline(cv, tr(lang, 'ov.perf.caliper', 'CALIPER'), rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
            const cFit = fitTextLine(cv, calVal, rW - 76, [26, 23, 20], 'num');
            drawTextOutline(cv, cFit.text, rightX, 332, cFit.size, COL.amber, { font: 'num', align: 'right' });
            cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
            cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * calFrac)), 9, 4, calFrac >= 0.8 ? [239, 68, 68, 255] : [255, 179, 71, 255]);
        } else {
            const hasXdrive = typeof tel.xdriveFrontPct === 'number' && isFinite(tel.xdriveFrontPct) && tel.xdriveFrontPct > 0 && tel.xdriveFrontPct <= 100;
            const hasGrip = typeof tel.roadGripMu === 'number' && isFinite(tel.roadGripMu) && tel.roadGripMu > 0;
            if (hasXdrive) {
                const fPct = clamp(Math.round(tel.xdriveFrontPct), 0, 100);
                const rPct = 100 - fPct;
                drawTextOutline(cv, 'xDRIVE', rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                const xdFit = fitTextLine(cv, fPct + ' / ' + rPct, rW - 68, [26, 23, 21], 'num');
                drawTextOutline(cv, xdFit.text, rightX, 332, xdFit.size, pal.accent, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                const fw = Math.max(8, Math.round(rW * (fPct / 100)));
                cv.roundRect(rx0, 342, fw, 9, 4, [200, 216, 236, 215]);
                if (rW - fw - 3 > 4) cv.roundRect(rx0 + fw + 3, 342, rW - fw - 3, 9, 4, pal.accentRgba);
            } else if (hasGrip) {
                const mu = tel.roadGripMu;
                const gTxt = mu >= 0.80
                    ? tr(lang, 'ov.perf.gripHigh', 'HIGH')
                    : (mu >= 0.55 ? tr(lang, 'ov.perf.gripMed', 'MED') : tr(lang, 'ov.perf.gripLow', 'LOW'));
                const gCol = mu < 0.55 ? COL.amber : pal.accent;
                const gripLbl = tr(lang, 'ov.perf.grip', 'GRIP');
                drawTextOutline(cv, gripLbl, rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                const gFit = fitTextLine(cv, gTxt + ' ' + mu.toFixed(2), rW - cv.textWidth(gripLbl, 17, { font: 'bold' }) - 10, [26, 23, 21], 'num');
                drawTextOutline(cv, gFit.text, rightX, 332, gFit.size, gCol, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * clamp(mu / 1.15, 0.08, 1))), 9, 4, mu < 0.55 ? [255, 179, 71, 245] : pal.accentRgba);
            } else {
                // Live Throttle % fallback for non-xDrive vehicles when road-grip sensor is inactive (never static RWD 100%)
                const ped = (typeof tel.pedalPct === 'number' && isFinite(tel.pedalPct)) ? clamp(Math.round(tel.pedalPct), 0, 100) : 0;
                drawTextOutline(cv, tr(lang, 'ov.perf.throttle', 'THROTTLE'), rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                drawTextOutline(cv, ped + '%', rightX, 332, 26, ped >= 80 ? COL.amber : pal.accent, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                if (ped > 0) {
                    cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * (ped / 100))), 9, 4, ped >= 85 ? [255, 118, 52, 255] : pal.accentRgba);
                }
            }
        }

        cv.fillRect(leftX, 362, spanW, 1, pal.divider);

        // ---- ZONE 3: BIG 4-LIMITER THERMAL HEADROOM STRIP (y = 368..450, ZERO BOXES) ----
        const maxTyreC = maxTpmsTempC(tel.tpms);
        const limSpecs = [
            { lbl: tr(lang, 'ov.tag.oil', 'OIL'), valC: tel.oilTempC, lo: 20, warn: perfThresh.oilWarnC, crit: perfThresh.oilWarnC + 14, coldLo: perfThresh.coldOilC },
            { lbl: tr(lang, 'ov.tag.gbx', 'GBX'), valC: tel.gearboxOilC, lo: 20, warn: perfThresh.gearboxWarnC, crit: perfThresh.gearboxWarnC + 10, coldLo: 40 },
            isPhev
                ? { lbl: tr(lang, 'ov.tag.hv', 'HV'), valC: tel.battTempC, lo: -10, warn: 42, crit: 48, coldLo: 5 }
                : { lbl: tr(lang, 'ov.tag.iat', 'IAT'), valC: tel.iatC, lo: 0, warn: 55, crit: 70, coldLo: null },
            { lbl: tr(lang, 'ov.tag.tyr', 'TYR'), valC: maxTyreC, lo: 10, warn: 75, crit: 85, coldLo: 15 },
        ];
        const stepX = Math.round(spanW / 4); // 93
        const bw = 76;
        for (let i = 0; i < 4; i++) {
            const lm = limSpecs[i];
            const cx = leftX + Math.round(stepX * (i + 0.5));
            const hasVal = typeof lm.valC === 'number' && isFinite(lm.valC);
            let st = 'none';
            if (hasVal) {
                if (lm.valC >= lm.crit) st = 'red';
                else if (lm.valC >= lm.warn) st = 'amber';
                else if (typeof lm.coldLo === 'number' && lm.valC < lm.coldLo) st = 'cold';
                else st = 'ok';
            }
            const lblCol = st === 'red' ? COL.red : (st === 'amber' ? COL.amber : pal.labelCol);
            const valCol = st === 'red' ? COL.red : (st === 'amber' ? COL.amber : (st === 'cold' ? COL.icyBlue : (hasVal ? COL.white : COL.tagGray)));
            const barCol = st === 'red' ? [239, 68, 68, 255]
                : (st === 'amber' ? [255, 179, 71, 255]
                    : (st === 'cold' ? [96, 165, 250, 255] : pal.nominalBar));
            const valTxt = hasVal ? (String(formatTemp(lm.valC, units).value) + '\u00B0') : '--';
            const frac = hasVal ? clamp((lm.valC - lm.lo) / Math.max(1, lm.crit - lm.lo), 0.08, 1) : 0;

            drawTextOutline(cv, lm.lbl, cx, 388, 17, lblCol, { font: 'bold', align: 'center' });
            drawTextOutline(cv, valTxt, cx, 428, 34, valCol, { font: 'num', align: 'center' });
            cv.roundRect(cx - Math.round(bw / 2), 441, bw, 9, 4, pal.barTrack);
            if (frac > 0) {
                cv.roundRect(cx - Math.round(bw / 2), 441, Math.max(8, Math.round(bw * frac)), 9, 4, barCol);
            }
        }
    }

    /**
     * Dedicated Pure-EV (BEV) Right-Wing Performance Widget:
     *   - Zone 1A (y=72..148, x=26..336 clear of '40'): Hero electric power (kW / regen +kW),
     *     session peak kW / regen peak, and centered bi-directional Regen <- | -> Power bar.
     *   - Zone 1B (y=156..234): E-Motor RPM & E-Torque + full-width electric load bar.
     *   - Zone 2 (y=252..354): 2D G-Force reticle + PEAK G | Fixed top-row ROTOR + bottom-row CALIPER or xDRIVE/GRIP/PEDAL.
     *   - Zone 3 (y=368..450): 4-channel EV strip (HV temp | PACK V | TYR temp | 12V V).
     */
    _paintRightPerformanceBev(cv, t, profile, units, lang) {
        cv.clear(COL.clear);
        const tel = t || {};
        const prof = profile || {};
        const gbx = tel.gearbox || {};
        const driveMode = tel.driveMode || 'comfort';
        const pal = performanceDrivePalette(driveMode, true, false, lang);

        const leftX = 26;
        const rightX = 398;
        const spanW = rightX - leftX; // 372
        const topRightSafe = 336;
        const topSpanW = topRightSafe - leftX; // 310
        const midX = 212;

        const bHeat = (typeof prof.brakeHeatPct === 'number' && isFinite(prof.brakeHeatPct))
            ? clamp(Math.round(prof.brakeHeatPct), 0, 100) : 0;
        const hvHot = typeof tel.battTempC === 'number' && tel.battTempC >= 42;
        const anyHot = hvHot || bHeat >= 55;
        paintWingContrastBackdrop(cv, midX, 260, anyHot && driveMode !== 'sport' ? [255, 150, 56] : pal.glowRgb, anyHot ? 26 : 22);

        // ---- ZONE 1A: HERO ELECTRIC POWER + SESSION PEAK + BI-DIRECTIONAL BAR (y=72..148, x=26..336) ----
        const hasKw = typeof tel.hvKw === 'number' && isFinite(tel.hvKw);
        const hvKw = hasKw ? tel.hvKw : null;
        if (hasKw) {
            if (hvKw > 0.5 && hvKw > this._evPeakKw) this._evPeakKw = Math.min(999, hvKw);
            if (hvKw < -0.5 && Math.abs(hvKw) > this._evPeakRegenKw) this._evPeakRegenKw = Math.min(999, Math.abs(hvKw));
        }
        const isRegen = hasKw && hvKw <= -0.5;
        const absKw = hasKw ? Math.abs(hvKw) : 0;
        const kwNumTxt = hasKw
            ? ((isRegen ? '+' : '') + (absKw >= 10 ? String(Math.round(absKw)) : absKw.toFixed(1)))
            : '--';
        const heroCol = isRegen ? COL.cyan : pal.gearCol;
        const unitCol = isRegen ? '#65b7db' : pal.labelCol;

        let kwX = leftX;
        if (isRegen) {
            kwX += drawLightningBolt(cv, leftX, 88, COL.cyan, 28) + 6;
        }
        const kwMaxW = Math.max(88, 224 - kwX - 38);
        const kwFit = fitTextLine(cv, kwNumTxt, kwMaxW, [52, 46, 40, 34], 'num');
        const kwW = drawTextOutline(cv, kwFit.text, kwX, 121, kwFit.size, heroCol, { font: 'num', align: 'left' });
        drawTextOutline(cv, 'kW', kwX + kwW + 5, 121, 21, unitCol, { font: 'bold', align: 'left' });

        // Upper-right session peak (strictly right-aligned at x=336 clear of '40')
        const peakLbl = isRegen
            ? tr(lang, 'ov.perf.regenPeak', 'REGEN PEAK')
            : tr(lang, 'ov.perf.peakKw', 'PEAK');
        const peakNum = isRegen
            ? Math.max(this._evPeakRegenKw, absKw)
            : Math.max(this._evPeakKw, hasKw && hvKw > 0 ? hvKw : 0);
        const peakTxt = peakNum > 0.5
            ? ((isRegen ? '+' : '') + Math.round(peakNum) + ' kW')
            : '-- kW';
        const pLblFit = fitTextLine(cv, peakLbl, 108, [14, 13, 12], 'bold');
        drawTextOutline(cv, pLblFit.text, topRightSafe, 92, pLblFit.size, pal.labelCol, { font: 'bold', align: 'right' });
        const pValFit = fitTextLine(cv, peakTxt, 108, [22, 20, 18], 'num');
        drawTextOutline(cv, pValFit.text, topRightSafe, 118, pValFit.size, isRegen ? COL.cyan : '#d8e2ee', { font: 'num', align: 'right' });

        // Bi-directional Regen <- | -> Power bar (y=134..143, 34% regen left / 66% power right)
        const biY = 134;
        const biH = 9;
        const zeroX = leftX + Math.round(topSpanW * 0.34);
        const regSpan = zeroX - leftX;
        const pwrSpan = (leftX + topSpanW) - zeroX;
        cv.roundRect(leftX, biY, topSpanW, biH, 4, pal.barTrack);
        if (isRegen) {
            const rf = clamp(absKw / 100, 0.06, 1);
            const rw = Math.max(8, Math.round(regSpan * rf));
            cv.roundRect(zeroX - rw, biY, rw, biH, 4, [56, 199, 255, 255]);
        } else if (hasKw && hvKw > 0.5) {
            const pf = clamp(hvKw / 240, 0.05, 1);
            const pw = Math.max(8, Math.round(pwrSpan * pf));
            const pCol = pf >= 0.85 ? [255, 118, 52, 255] : pal.accentRgba;
            cv.roundRect(zeroX, biY, pw, biH, 4, pCol);
        }
        cv.fillRect(zeroX - 1, biY - 2, 2, biH + 4, [215, 230, 248, 235]);

        // ---- ZONE 1B: E-MOTOR RPM & E-TORQUE + LOAD BAR (y=156..234) ----
        const motorRpm = (typeof gbx.shaftRpm === 'number' && isFinite(gbx.shaftRpm) && gbx.shaftRpm > 0)
            ? Math.round(gbx.shaftRpm)
            : (typeof tel.rpm === 'number' && tel.rpm > 0 ? Math.round(tel.rpm) : 0);
        const motorStr = motorRpm > 0 ? formatCommaInt(motorRpm) : '--';
        drawTextOutline(cv, tr(lang, 'ov.perf.emotor', 'E-MOTOR'), leftX, 176, 17, pal.labelCol, { font: 'bold', align: 'left' });
        const shW = drawTextOutline(cv, motorStr, leftX, 212, 34, COL.white, { font: 'num', align: 'left' });
        if (motorRpm > 0) {
            drawTextOutline(cv, 'rpm', leftX + shW + 5, 212, 18, COL.tagGray, { font: 'bold', align: 'left' });
        }

        const rawTq = (typeof gbx.inputTorqueNm === 'number' && isFinite(gbx.inputTorqueNm))
            ? gbx.inputTorqueNm
            : ((typeof tel.torqueNm === 'number' && isFinite(tel.torqueNm)) ? tel.torqueNm : null);
        const isUs = units && units.system === 'us';
        let tqVal = '--';
        let tqCol = COL.white;
        let loadFrac = 0;
        let tqRegen = false;
        if (rawTq !== null) {
            const absTq = Math.abs(rawTq);
            tqRegen = rawTq < -5;
            tqVal = isUs ? (Math.round(rawTq * 0.737562) + ' lb-ft') : (Math.round(rawTq) + ' Nm');
            tqCol = tqRegen ? COL.cyan : (absTq >= 380 ? COL.amber : pal.accent);
            loadFrac = clamp(absTq / 450, 0.04, 1);
        }
        drawTextOutline(cv, tr(lang, 'ov.perf.etorque', 'E-TORQUE'), rightX, 176, 17, pal.labelCol, { font: 'bold', align: 'right' });
        const outFit = fitTextLine(cv, tqVal, 176, [34, 30, 26], 'num');
        drawTextOutline(cv, outFit.text, rightX, 212, outFit.size, tqCol, { font: 'num', align: 'right' });

        const barY = 224;
        cv.roundRect(leftX, barY, spanW, 9, 4, pal.barTrack);
        if (loadFrac > 0) {
            const barCol = tqRegen ? [56, 199, 255, 255] : (loadFrac >= 0.85 ? [255, 118, 52, 255] : pal.accentRgba);
            cv.roundRect(leftX, barY, Math.max(10, Math.round(spanW * loadFrac)), 9, 4, barCol);
        }

        cv.fillRect(leftX, 245, spanW, 1, pal.divider);

        // ---- ZONE 2: 2D G-FORCE RETICLE | FIXED ROTOR (TOP) + CALIPER / xDRIVE / GRIP / PEDAL (BOTTOM) ----
        const gLat = (typeof tel.gLat === 'number' && isFinite(tel.gLat)) ? tel.gLat : 0;
        const gLong = (typeof tel.gLong === 'number' && isFinite(tel.gLong)) ? tel.gLong : 0;
        const peakG = (typeof tel.peakG === 'number' && isFinite(tel.peakG))
            ? tel.peakG : Math.sqrt(gLat * gLat + gLong * gLong);
        const gCx = leftX + 49;
        const gCy = 304;
        const gR = 47;
        cv.arc(gCx, gCy, gR - 1.6, gR, 0, 360, pal.reticleRing);
        cv.arc(gCx, gCy, gR * 0.5 - 1, gR * 0.5, 0, 360, pal.reticleInner);
        cv.fillRect(gCx - gR, gCy, gR * 2, 1, pal.reticleInner);
        cv.fillRect(gCx, gCy - gR, 1, gR * 2, pal.reticleInner);

        const gx = gCx + clamp(gLat, -1, 1) * gR;
        const gy = gCy + clamp(-gLong, -1, 1) * gR;
        cv.line(gCx, gCy, gx, gy, 2.5, [pal.accentRgba[0], pal.accentRgba[1], pal.accentRgba[2], 165]);
        const gDotCol = peakG >= 0.75 ? [255, 179, 71, 255] : pal.accentRgba;
        cv.circle(gx, gy, 8.5, [gDotCol[0], gDotCol[1], gDotCol[2], 95]);
        cv.circle(gx, gy, 5.0, gDotCol);

        const gSub = gLong <= -0.25 ? tr(lang, 'ov.perf.gBraking', 'BRAKING')
            : (gLong >= 0.25 ? tr(lang, 'ov.perf.gAccel', 'ACCEL')
                : (Math.abs(gLat) >= 0.25 ? tr(lang, 'ov.perf.gCorner', 'CORNER') : tr(lang, 'ov.perf.gSmooth', 'SMOOTH')));
        drawTextOutline(cv, tr(lang, 'ov.perf.peakG', 'PEAK G'), 206, 276, 17, pal.labelCol, { font: 'bold', align: 'right' });
        drawTextOutline(cv, peakG.toFixed(2) + 'g', 206, 316, 34, peakG >= 0.75 ? COL.amber : COL.white, { font: 'num', align: 'right' });
        drawTextOutline(cv, gSub, 206, 344, 17, COL.tagGray, { font: 'bold', align: 'right' });

        cv.fillRect(218, 258, 1, 92, pal.subDivider);

        const rx0 = 230;
        const rW = rightX - rx0; // 168
        const hasBar = typeof tel.brakeBar === 'number' && isFinite(tel.brakeBar) && tel.brakeBar >= 4;
        const hasHardFric = typeof tel.frictionG === 'number' && isFinite(tel.frictionG) && tel.frictionG >= 0.12;
        const activeBrake = hasBar || hasHardFric;

        // Top Row (y=279..300) is ALWAYS ROTOR so it never jumps between drive and brake states
        const bStr = bHeat < 10 ? tr(lang, 'ov.brk.cool', 'COOL') : (bHeat + '%');
        const bValCol = bHeat >= 85 ? COL.red : (bHeat >= 55 ? COL.amber : COL.white);
        const bBarCol = bHeat >= 85 ? [239, 68, 68, 255] : (bHeat >= 55 ? [255, 179, 71, 255] : [52, 211, 153, 245]);
        drawTextOutline(cv, tr(lang, 'ov.perf.rotor', 'ROTOR'), rx0, 279, 17, pal.labelCol, { font: 'bold', align: 'left' });
        drawTextOutline(cv, bStr, rightX, 281, 26, bValCol, { font: 'num', align: 'right' });
        cv.roundRect(rx0, 291, rW, 9, 4, pal.barTrack);
        cv.roundRect(rx0, 291, Math.max(10, Math.round(rW * Math.max(0.08, bHeat / 100))), 9, 4, bBarCol);

        // Bottom Row (y=330..351) swaps cleanly between CALIPER (braking) and xDRIVE -> GRIP -> PEDAL (driving)
        if (activeBrake) {
            const calVal = hasBar ? (Math.round(tel.brakeBar) + ' bar') : (tel.frictionG.toFixed(2) + 'g');
            const calFrac = hasBar ? clamp(tel.brakeBar / 70, 0.08, 1) : clamp(tel.frictionG / 0.85, 0.08, 1);
            drawTextOutline(cv, tr(lang, 'ov.perf.caliper', 'CALIPER'), rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
            const cFit = fitTextLine(cv, calVal, rW - 76, [26, 23, 20], 'num');
            drawTextOutline(cv, cFit.text, rightX, 332, cFit.size, COL.amber, { font: 'num', align: 'right' });
            cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
            cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * calFrac)), 9, 4, calFrac >= 0.8 ? [239, 68, 68, 255] : [255, 179, 71, 255]);
        } else {
            const hasXdrive = typeof tel.xdriveFrontPct === 'number' && isFinite(tel.xdriveFrontPct) && tel.xdriveFrontPct > 0 && tel.xdriveFrontPct <= 100;
            const hasGrip = typeof tel.roadGripMu === 'number' && isFinite(tel.roadGripMu) && tel.roadGripMu > 0;
            if (hasXdrive) {
                const fPct = clamp(Math.round(tel.xdriveFrontPct), 0, 100);
                const rPct = 100 - fPct;
                drawTextOutline(cv, 'xDRIVE', rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                const xdFit = fitTextLine(cv, fPct + ' / ' + rPct, rW - 68, [26, 23, 21], 'num');
                drawTextOutline(cv, xdFit.text, rightX, 332, xdFit.size, pal.accent, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                const fw = Math.max(8, Math.round(rW * (fPct / 100)));
                cv.roundRect(rx0, 342, fw, 9, 4, [200, 216, 236, 215]);
                if (rW - fw - 3 > 4) cv.roundRect(rx0 + fw + 3, 342, rW - fw - 3, 9, 4, pal.accentRgba);
            } else if (hasGrip) {
                const mu = tel.roadGripMu;
                const gTxt = mu >= 0.80
                    ? tr(lang, 'ov.perf.gripHigh', 'HIGH')
                    : (mu >= 0.55 ? tr(lang, 'ov.perf.gripMed', 'MED') : tr(lang, 'ov.perf.gripLow', 'LOW'));
                const gCol = mu < 0.55 ? COL.amber : pal.accent;
                const gripLbl = tr(lang, 'ov.perf.grip', 'GRIP');
                drawTextOutline(cv, gripLbl, rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                const gFit = fitTextLine(cv, gTxt + ' ' + mu.toFixed(2), rW - cv.textWidth(gripLbl, 17, { font: 'bold' }) - 10, [26, 23, 21], 'num');
                drawTextOutline(cv, gFit.text, rightX, 332, gFit.size, gCol, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * clamp(mu / 1.15, 0.08, 1))), 9, 4, mu < 0.55 ? [255, 179, 71, 245] : pal.accentRgba);
            } else {
                const ped = (typeof tel.pedalPct === 'number' && isFinite(tel.pedalPct)) ? clamp(Math.round(tel.pedalPct), 0, 100) : 0;
                drawTextOutline(cv, tr(lang, 'ov.perf.pedal', 'PEDAL'), rx0, 330, 17, pal.labelCol, { font: 'bold', align: 'left' });
                drawTextOutline(cv, ped + '%', rightX, 332, 26, ped >= 80 ? COL.amber : pal.accent, { font: 'num', align: 'right' });
                cv.roundRect(rx0, 342, rW, 9, 4, pal.barTrack);
                if (ped > 0) {
                    cv.roundRect(rx0, 342, Math.max(10, Math.round(rW * (ped / 100))), 9, 4, ped >= 85 ? [255, 118, 52, 255] : pal.accentRgba);
                }
            }
        }

        cv.fillRect(leftX, 362, spanW, 1, pal.divider);

        // ---- ZONE 3: 4-CHANNEL EV THERMAL & ELECTRICAL STRIP (HV | PACK | TYR | 12V, y=368..450) ----
        const maxTyreC = maxTpmsTempC(tel.tpms);
        const hasBt = typeof tel.battTempC === 'number' && isFinite(tel.battTempC);
        const hasHvV = typeof tel.hvVolts === 'number' && isFinite(tel.hvVolts);
        const hasTyr = typeof maxTyreC === 'number' && isFinite(maxTyreC);
        const hasV12 = typeof tel.v12 === 'number' && isFinite(tel.v12);
        const hasSoc12 = typeof tel.soc12 === 'number' && isFinite(tel.soc12);

        const btSt = !hasBt ? 'none' : (tel.battTempC >= 48 ? 'red' : (tel.battTempC >= 42 ? 'amber' : (tel.battTempC < 5 ? 'cold' : 'ok')));
        const pkSt = !hasHvV ? 'none' : (tel.hvVolts < 305 ? 'red' : (tel.hvVolts < 315 ? 'amber' : 'ok'));
        const tySt = !hasTyr ? 'none' : (maxTyreC >= 85 ? 'red' : (maxTyreC >= 75 ? 'amber' : (maxTyreC < 15 ? 'cold' : 'ok')));
        const v12St = hasV12
            ? (tel.v12 < 11.7 ? 'red' : (tel.v12 < 12.1 ? 'amber' : 'ok'))
            : (hasSoc12 ? (tel.soc12 < 40 ? 'red' : (tel.soc12 < 55 ? 'amber' : 'ok')) : 'none');

        const evCols = [
            {
                lbl: tr(lang, 'ov.tag.hv', 'HV'),
                valTxt: hasBt ? (String(formatTemp(tel.battTempC, units).value) + '\u00B0') : '--',
                st: btSt,
                frac: hasBt ? clamp((tel.battTempC - (-10)) / 58, 0.08, 1) : 0,
            },
            {
                lbl: tr(lang, 'ov.tag.pack', 'PACK'),
                valTxt: hasHvV ? (Math.round(tel.hvVolts) + 'V') : '--',
                st: pkSt,
                frac: hasHvV ? clamp((tel.hvVolts - 280) / 140, 0.08, 1) : 0,
            },
            {
                lbl: tr(lang, 'ov.tag.tyr', 'TYR'),
                valTxt: hasTyr ? (String(formatTemp(maxTyreC, units).value) + '\u00B0') : '--',
                st: tySt,
                frac: hasTyr ? clamp((maxTyreC - 10) / 75, 0.08, 1) : 0,
            },
            {
                lbl: '12V',
                valTxt: hasV12 ? (tel.v12.toFixed(1) + 'V') : (hasSoc12 ? (Math.round(tel.soc12) + '%') : '--'),
                st: v12St,
                frac: hasV12 ? clamp((tel.v12 - 11.2) / 3.8, 0.08, 1) : (hasSoc12 ? clamp(tel.soc12 / 100, 0.08, 1) : 0),
            },
        ];
        const stepX = Math.round(spanW / 4); // 93
        const bw = 76;
        for (let i = 0; i < 4; i++) {
            const c = evCols[i];
            const cx = leftX + Math.round(stepX * (i + 0.5));
            const lblCol = c.st === 'red' ? COL.red : (c.st === 'amber' ? COL.amber : pal.labelCol);
            const valCol = c.st === 'red' ? COL.red : (c.st === 'amber' ? COL.amber : (c.st === 'cold' ? COL.icyBlue : (c.st === 'ok' ? COL.white : COL.tagGray)));
            const barCol = c.st === 'red' ? [239, 68, 68, 255]
                : (c.st === 'amber' ? [255, 179, 71, 255]
                    : (c.st === 'cold' ? [96, 165, 250, 255] : pal.nominalBar));
            drawTextOutline(cv, c.lbl, cx, 388, 17, lblCol, { font: 'bold', align: 'center' });
            const vFit = fitTextLine(cv, c.valTxt, stepX - 6, [32, 28, 24, 21], 'num');
            drawTextOutline(cv, vFit.text, cx, 428, vFit.size, valCol, { font: 'num', align: 'center' });
            cv.roundRect(cx - Math.round(bw / 2), 441, bw, 9, 4, pal.barTrack);
            if (c.frac > 0) {
                cv.roundRect(cx - Math.round(bw / 2), 441, Math.max(8, Math.round(bw * c.frac)), 9, 4, barCol);
            }
        }
    }

    /**
     * Auto-fading iOS-style Right-Wing Widget Page Indicator Dots (200x20):
     *   - Centered translucent dark pill housing one small dot per page in the active BC cycle.
     *   - Active widget = bright solid white dot; inactive = subtle translucent dot;
     *     trailing 'off' slot = hollow ring so drivers can see when they reach blank/off.
     */
    _paintRightPageDots(cv, cycle, activeIdx, alpha, alertsByPage) {
        cv.clear(COL.clear);
        const n = Array.isArray(cycle) ? cycle.length : 0;
        const a = clamp(typeof alpha === 'number' && isFinite(alpha) ? alpha : 0, 0, 1);
        if (n <= 1 || a <= 0.02) return;

        const step = n > 8 ? 12 : 14;
        const dotsSpan = (n - 1) * step;
        const pillW = Math.min(cv.w - 4, dotsSpan + 24);
        const pillH = 16;
        const pillX = Math.round((cv.w - pillW) / 2);
        const pillY = Math.round((cv.h - pillH) / 2);
        const cy = Math.round(cv.h / 2);
        const startX = Math.round(cv.w / 2 - dotsSpan / 2);
        const abp = alertsByPage || {};

        cv.roundRect(pillX, pillY, pillW, pillH, 8, [18, 20, 24, Math.round(160 * a)]);
        cv.strokeRoundRect(pillX, pillY, pillW, pillH, 8, 1, [155, 162, 172, Math.round(75 * a)]);

        for (let i = 0; i < n; i++) {
            const dx = startX + i * step;
            const isAct = i === activeIdx;
            const slot = String(cycle[i] || '');
            const isOff = slot === 'off';
            const isAlertPin = slot.indexOf('alert:') === 0;
            if (isOff) {
                const col = isAct
                    ? [248, 250, 252, Math.round(250 * a)]
                    : [168, 174, 184, Math.round(125 * a)];
                cv.arc(dx, cy, isAct ? 2.1 : 1.7, isAct ? 3.5 : 2.8, 0, 360, col);
            } else if (isAlertPin) {
                const aObj = abp[slot.slice(6)];
                const isRed = aObj && aObj.severity === 'red';
                const col = isRed
                    ? [239, 68, 68, Math.round((isAct ? 255 : 210) * a)]
                    : [255, 179, 71, Math.round((isAct ? 255 : 210) * a)];
                cv.circle(dx, cy, isAct ? 3.8 : 2.8, col);
            } else if (isAct) {
                cv.circle(dx, cy, 3.6, [248, 250, 252, Math.round(255 * a)]);
            } else {
                cv.circle(dx, cy, 2.5, [168, 174, 184, Math.round(120 * a)]);
            }
        }
    }

    /**
     * Right-Wing Vehicle Health & Tires Widget (`'health'`):
     *   - Studio-lit top-down sedan sprite makes front/rear orientation immediate at a glance so
     *     redundant corner labels (`FL`/`FR`/`RL`/`RR`) and nominal status filler (`ALL OK`/`OPTIMAL`)
     *     disappear, keeping the cluster calm and scannable until an alert demands attention.
     */
    _paintRightHealth(cv, t, profile, units, lang) {
        cv.clear(COL.clear);
        const tel = t || {};
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isPhev = !profile || profile.vehicleType !== 'ice';
        const leftX = 26;
        const midX = 212;

        const tpMap = tel.tpms || {};
        const cornerSeverity = (_cornerKey, item) => {
            if (!item) return 'none';
            const p = item.pressureBar;
            const tgt = item.targetBar;
            const tc = item.tempC;
            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTgt = typeof tgt === 'number' && isFinite(tgt) && tgt > 0.5 && tgt <= 6.5;
                const def = hasTgt ? (tgt - p) : (p < 1.72 ? 1.72 - p : 0);
                if (def >= 0.50 || p < 1.50) return 'red';
                if (def >= 0.28) return 'amber';
            }
            if (typeof tc === 'number' && isFinite(tc) && tc >= 85) {
                return tc >= 98 ? 'red' : 'amber';
            }
            return (typeof p === 'number' && isFinite(p) && p > 0.2) ? 'ok' : 'none';
        };

        const hasV12 = typeof tel.v12 === 'number' && isFinite(tel.v12);
        const hasSoc12 = typeof tel.soc12 === 'number' && isFinite(tel.soc12);
        const hasHvV = typeof tel.hvVolts === 'number' && isFinite(tel.hvVolts);
        const v12Crit = (hasV12 && tel.v12 < 11.7) || (hasSoc12 && tel.soc12 < 40);
        const v12Warn = (hasV12 && tel.v12 < 12.1) || (hasSoc12 && tel.soc12 < 55);
        const gbxHot = !isBev && typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= 105;
        const gbxCrit = !isBev && typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= 115;
        const oilHot = !isBev && typeof tel.oilTempC === 'number' && tel.oilTempC >= 125;
        const hvHot = isPhev && typeof tel.battTempC === 'number' && tel.battTempC >= 42;
        const bHeatH = (profile && typeof profile.brakeHeatPct === 'number' && isFinite(profile.brakeHeatPct))
            ? clamp(Math.round(profile.brakeHeatPct), 0, 100) : 0;
        const brkCrit = isBev && bHeatH >= 85;
        const brkHot = isBev && bHeatH >= 55;
        let anyTireCrit = false;
        let anyTireWarn = false;
        const cKeys = ['FL', 'FR', 'RL', 'RR'];
        for (let i = 0; i < cKeys.length; i++) {
            const sv = cornerSeverity(cKeys[i], tpMap[cKeys[i]]);
            if (sv === 'red') anyTireCrit = true;
            if (sv === 'amber' || sv === 'red') anyTireWarn = true;
        }
        const anyCrit = anyTireCrit || v12Crit || gbxCrit || brkCrit;
        const anyCheck = anyTireWarn || v12Crit || v12Warn || gbxHot || oilHot || hvHot || brkHot;

        paintWingContrastBackdrop(
            cv,
            midX,
            260,
            anyCrit ? [239, 68, 68] : (anyCheck ? [255, 179, 71] : [142, 150, 162]),
            anyCrit ? 28 : (anyCheck ? 24 : 16)
        );

        // Stay silent when nominal; surface a compact CHECK badge in the top-left pocket only on alerts
        if (anyCheck) {
            const badgeRgb = anyCrit ? [239, 68, 68, 255] : [255, 179, 71, 255];
            cv.circle(leftX + 6, 86, 5, badgeRgb);
            drawTextOutline(cv, tr(lang, 'ov.hlth.check', 'CHECK'), leftX + 18, 92, 17, anyCrit ? COL.red : COL.amber, { font: 'bold', align: 'left' });
        }

        // Top-down BMW sedan + 4-corner TPMS readouts (car spans y=104..320, FR strictly below '40')
        const carRes = drawTopDownCarTpms(cv, {
            midX,
            topCarY: 104,
            tpMap,
            units,
            severityFn: cornerSeverity,
        });
        if (!carRes.anyLive) {
            drawTextOutline(cv, tr(lang, 'ov.hlth.updatesDriving', 'Updates when driving'), midX, 328, 14, COL.tagGray, { font: 'label', align: 'center' });
        }

        // Hairline divider + 3 clean centered mechanical vitals columns (y <= 446, well above dots at y=468)
        cv.fillRect(36, 338, 352, 1, COL.divider);
        cv.fillRect(152, 354, 1, 84, COL.subDivider);
        cv.fillRect(272, 354, 1, 84, COL.subDivider);

        const lowTxt = tr(lang, 'ov.hlth.low', 'LOW');
        const hotTxt = tr(lang, 'ov.hlth.hot', 'HOT');
        const coldTxt = tr(lang, 'ov.hlth.cold', 'COLD');
        const warmTxt = tr(lang, 'ov.hlth.warm', 'WARM');

        const v12Val = hasV12 ? tel.v12.toFixed(1) : (hasSoc12 ? (Math.round(tel.soc12) + '%') : '--');
        const v12Unit = hasV12 ? 'V' : '';
        const v12Sub = hasV12 && hasSoc12
            ? (Math.round(tel.soc12) + '%' + (v12Crit || v12Warn ? (' ' + lowTxt) : ''))
            : ((v12Crit || v12Warn) ? lowTxt : '');
        const v12Col = v12Crit ? COL.red : (v12Warn ? COL.amber : COL.white);
        const v12SubCol = v12Crit ? COL.red : (v12Warn ? COL.amber : '#a8b0ba');

        let midCol;
        if (isPhev) {
            const hvVal = hasHvV ? String(Math.round(tel.hvVolts)) : '--';
            const btOk = typeof tel.battTempC === 'number' && isFinite(tel.battTempC);
            const hvCold = btOk && tel.battTempC <= 0 && tel.battTempC > -45;
            const btTxt = btOk ? formatTemp(tel.battTempC, units).text : '';
            const hvSub = btOk ? (btTxt + (hvHot ? (' ' + hotTxt) : (hvCold ? (' ' + coldTxt) : ''))) : '';
            midCol = {
                lbl: tr(lang, 'ov.tag.hv', 'HV'),
                val: hvVal,
                unit: hasHvV ? 'V' : '',
                sub: hvSub,
                col: hvHot ? COL.amber : COL.cyan,
                unitCol: hvHot ? '#f6ba67' : '#65b7db',
                subCol: hvHot ? COL.amber : (hvCold ? COL.icyBlue : '#a8b0ba'),
            };
        } else {
            const hasOil = typeof tel.oilTempC === 'number' && isFinite(tel.oilTempC);
            const oCold = hasOil && tel.oilTempC < 75;
            midCol = {
                lbl: tr(lang, 'ov.tag.oil', 'OIL'),
                val: hasOil ? formatTemp(tel.oilTempC, units).text : '--',
                unit: '',
                sub: hasOil ? (oilHot ? hotTxt : (oCold ? coldTxt : '')) : '',
                col: oilHot ? COL.amber : (oCold ? COL.icyBlue : COL.white),
                unitCol: '#a0a8b2',
                subCol: oilHot ? COL.amber : (oCold ? COL.icyBlue : '#a8b0ba'),
            };
        }

        let rightCol;
        if (isBev) {
            rightCol = {
                lbl: tr(lang, 'ov.tag.brk', 'BRK'),
                val: bHeatH < 10 ? tr(lang, 'ov.brk.cool', 'COOL') : (bHeatH + '%'),
                unit: '',
                sub: brkCrit ? hotTxt : (brkHot ? warmTxt : ''),
                col: brkCrit ? COL.red : (brkHot ? COL.amber : COL.white),
                unitCol: '#a0a8b2',
                subCol: brkCrit ? COL.red : (brkHot ? COL.amber : '#a8b0ba'),
            };
        } else {
            const hasGbx = typeof tel.gearboxOilC === 'number' && isFinite(tel.gearboxOilC);
            const gCold = hasGbx && tel.gearboxOilC < 40;
            rightCol = {
                lbl: tr(lang, 'ov.tag.gbx', 'GBX'),
                val: hasGbx ? formatTemp(tel.gearboxOilC, units).text : '--',
                unit: '',
                sub: hasGbx ? (gbxCrit ? hotTxt : (gbxHot ? warmTxt : (gCold ? coldTxt : ''))) : '',
                col: gbxCrit ? COL.red : (gbxHot ? COL.amber : (gCold ? COL.icyBlue : COL.white)),
                unitCol: '#a0a8b2',
                subCol: gbxCrit ? COL.red : (gbxHot ? COL.amber : (gCold ? COL.icyBlue : '#a8b0ba')),
            };
        }

        const vitals = [
            { lbl: '12V', val: v12Val, unit: v12Unit, sub: v12Sub, col: v12Col, unitCol: v12Crit ? '#f87171' : (v12Warn ? '#f6ba67' : '#a0a8b2'), subCol: v12SubCol },
            midCol,
            rightCol,
        ];
        const colXs = [90, 212, 334];
        for (let i = 0; i < 3; i++) {
            const v = vitals[i];
            drawTextOutline(cv, v.lbl, colXs[i], 362, 15, COL.tagGray, { font: 'bold', align: 'center' });
            if (v.unit) {
                drawValueWithUnitCentered(cv, v.val, v.unit, colXs[i], 406, 34, 16, v.col, v.unitCol);
            } else {
                const mFit = fitTextLine(cv, v.val, 110, [34, 30, 26], 'num');
                drawTextOutline(cv, mFit.text, colXs[i], 406, mFit.size, v.col, { font: 'num', align: 'center' });
            }
            if (v.sub) {
                const sFit = fitTextLine(cv, v.sub, 110, [19, 17, 15], 'bold');
                drawTextOutline(cv, sFit.text, colXs[i], 436, sFit.size, v.subCol, { font: 'bold', align: 'center' });
            }
        }
    }

    /**
     * Right-Wing Trip & Powertrain Summary Widget (centered identically at world x=1438, BC-cycled):
     */
    _paintRightTrip(cv, t, hero, profile, units, lang) {
        cv.clear(COL.clear);
        const midX = 194;
        const leftX = 48;
        const rightX = 340;
        const isMi = units.distUnit === 'mi';
        const dUnit = isMi ? ' mi' : ' km';
        const dScale = isMi ? 0.621371 : 1;

        const hdrFit = fitTextLine(cv, tr(lang, 'ov.trip.header', 'TRIP & POWERTRAIN'), rightX - leftX, [17, 15, 14], 'bold');
        drawTextOutline(cv, hdrFit.text, midX, 122, hdrFit.size, COL.tagGray, { font: 'bold', align: 'center' });
        cv.fillRect(leftX, 134, rightX - leftX, 2, COL.divider);

        if (profile && profile.vehicleType === 'phev') {
            const evStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (Math.round(t.erangeKm * dScale) + dUnit) : ('--' + dUnit);
            drawTextOutline(cv, tr(lang, 'ov.trip.evRange', 'EV RANGE'), leftX, 168, 15, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, evStr, leftX, 202, 28, COL.cyan, { font: 'num', align: 'left' });
        } else {
            drawTextOutline(cv, tr(lang, 'ov.trip.efficiency', 'EFFICIENCY'), leftX, 168, 15, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, hero.value + ' ' + hero.unit, leftX, 202, 24, COL.white, { font: 'bold', align: 'left' });
        }

        const fuelStr = (typeof t.frangeKm === 'number' && isFinite(t.frangeKm))
            ? (Math.round(t.frangeKm * dScale) + dUnit) : ('--' + dUnit);
        drawTextOutline(cv, tr(lang, 'ov.trip.fuelRange', 'FUEL RANGE'), rightX, 168, 15, COL.tagGray, { font: 'bold', align: 'right' });
        drawTextOutline(cv, fuelStr, rightX, 202, 28, COL.white, { font: 'num', align: 'right' });

        let tripStr = '--';
        if (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm)) {
            tripStr = (t.tripDistKm * dScale).toFixed(1) + dUnit;
        } else if (typeof t.tripMinutes === 'number' && t.tripMinutes >= 0) {
            tripStr = Math.floor(t.tripMinutes / 60) + 'h ' + (t.tripMinutes % 60) + 'm';
        }
        drawTextOutline(cv, tr(lang, 'ov.trip.tripDist', 'TRIP DIST'), leftX, 254, 15, COL.tagGray, { font: 'bold', align: 'left' });
        drawTextOutline(cv, tripStr, leftX, 288, 28, COL.white, { font: 'num', align: 'left' });

        const gbxStr = formatTemp(t.gearboxOilC, units).text;
        const gbxCol = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= 105) ? COL.amber : COL.white;
        drawTextOutline(cv, tr(lang, 'ov.trip.gearbox', 'GEARBOX'), rightX, 254, 15, COL.tagGray, { font: 'bold', align: 'right' });
        drawTextOutline(cv, gbxStr, rightX, 288, 28, gbxCol, { font: 'num', align: 'right' });

        if (profile && profile.vehicleType === 'phev') {
            const btStr = formatTemp(t.battTempC, units).text;
            drawTextOutline(cv, tr(lang, 'ov.trip.hvBatt', 'HV BATT'), leftX, 340, 15, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, btStr, leftX, 374, 28, COL.white, { font: 'num', align: 'left' });
        } else {
            const iatStr = formatTemp(t.iatC, units).text;
            drawTextOutline(cv, tr(lang, 'ov.trip.intake', 'INTAKE'), leftX, 340, 15, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, iatStr, leftX, 374, 28, COL.white, { font: 'num', align: 'left' });
        }

        const hasV12 = typeof t.v12 === 'number' && isFinite(t.v12);
        const hasSoc12 = typeof t.soc12 === 'number' && isFinite(t.soc12);
        let v12Str = '--';
        if (hasV12 && hasSoc12) {
            v12Str = t.v12.toFixed(1) + 'V ' + Math.round(t.soc12) + '%';
        } else if (hasSoc12) {
            v12Str = Math.round(t.soc12) + '%';
        } else if (hasV12) {
            v12Str = t.v12.toFixed(1) + 'V';
        }
        const v12Low = (hasV12 && t.v12 < 12.1) || (hasSoc12 && t.soc12 < 55);
        const v12Col = (hasSoc12 && t.soc12 < 40) ? COL.red : (v12Low ? COL.amber : COL.white);
        drawTextOutline(cv, tr(lang, 'ov.trip.aux12v', '12V AUX'), rightX, 340, 15, COL.tagGray, { font: 'bold', align: 'right' });
        drawTextOutline(cv, v12Str, rightX, 374, (hasV12 && hasSoc12) ? 23 : 28, v12Col, { font: (hasV12 && hasSoc12) ? 'bold' : 'num', align: 'right' });
    }

    /**
     * Full-width amber/red warning band rendered across the widest belly of the right-wing pocket
     * (`x=26..398`, `372px` wide, dead-centered on `midX=212`) so long 20+ character alert titles
     * render large (`25px` -> `19px`) without fighting BMW's narrow upper-right `40` curve.
     * Draws a crisp inline vector warning triangle icon left of the clean alert title.
     */
    _paintRightAlertBanner(cv, alertObj, opts) {
        const o = opts || {};
        const midX = 212;
        const bannerX0 = 26;
        const bannerW = 372;
        const baselineY = typeof o.baselineY === 'number' ? o.baselineY : 242;
        const isRed = alertObj && alertObj.severity === 'red';
        const bannerFill = isRed ? [92, 16, 22, 232] : [80, 48, 10, 232];
        const bannerRim = isRed ? [239, 68, 68, 245] : [255, 179, 71, 245];
        const triStroke = isRed ? [255, 118, 118, 255] : [255, 206, 98, 255];
        const triFill = isRed ? [168, 24, 34, 250] : [148, 88, 12, 250];
        const textCol = isRed ? '#ffd6d6' : '#ffefbf';

        const boxY = baselineY - 31;
        cv.roundRect(bannerX0, boxY, bannerW, 42, 9, bannerFill);
        cv.strokeRoundRect(bannerX0, boxY, bannerW, 42, 9, 1.8, bannerRim);

        const badge = o.badgeTxt ? ('  [' + o.badgeTxt + ']') : '';
        const cleanTitle = String((alertObj && (alertObj.title || alertObj.hudText || alertObj.label)) || tr(o.lang || 'en', 'ov.alert.fallback', 'VEHICLE ALERT'))
            .replace(/^!\s*/, '').toUpperCase() + badge;
        const iconW = 26;
        const iconGap = 10;
        const bFit = fitTextLine(cv, cleanTitle, bannerW - 24 - iconW - iconGap, [25, 23, 21, 19], 'bold');
        const tw = cv.textWidth(bFit.text, bFit.size, { font: 'bold' });
        const totalW = iconW + iconGap + tw;
        const startX = Math.max(bannerX0 + 12, Math.round(midX - totalW / 2));

        // Crisp BMW-style inline warning triangle icon centered inside the wide band
        const triCx = startX + Math.round(iconW / 2);
        const triTop = baselineY - 22;
        const triBot = baselineY + 2;
        const triHalf = 12;
        const triPts = [
            [triCx, triTop],
            [triCx + triHalf, triBot],
            [triCx - triHalf, triBot],
        ];
        cv.convex(triPts, triFill);
        cv.polyline([triPts[0], triPts[1], triPts[2], triPts[0]], 2.1, triStroke);
        cv.fillRect(triCx - 1, triTop + 7, 2, 9, '#fff5e6');
        cv.fillRect(triCx - 1, triBot - 5, 2, 2, '#fff5e6');

        drawTextOutline(cv, bFit.text, startX + iconW + iconGap, baselineY - 2, bFit.size, textCol, { font: 'bold', align: 'left' });
    }

    /**
     * Right-Wing Tire Pressure & Temperature Alert Widget (`'alert:tpms'` / `'tpms'`):
     *   - Uses the identical top-down sedan sprite and anchor (`topCarY=104`) as Vehicle Health so
     *     alerts appear seamlessly in place with the affected wheel illuminated and banner below.
     */
    _paintRightTpmsAlerts(cv, t, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const lang = o.lang || 'en';
        const midX = 212;

        const isTireAlert = Boolean(alertObj && (
            alertObj.id === 'tpms' || alertObj.id === 'tpms_temp' ||
            alertObj.id === 'tpms_leak' || alertObj.id === 'tpms_imbalance'
        ));

        const cornerSeverity = (cornerKey, item) => {
            if (isTireAlert && alertObj.corner === cornerKey) {
                return alertObj.severity === 'red' ? 'red' : 'amber';
            }
            if (!item) return 'none';
            const p = item.pressureBar;
            const tgt = item.targetBar;
            const tc = item.tempC;
            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTgt = typeof tgt === 'number' && isFinite(tgt) && tgt > 0.5 && tgt <= 6.5;
                const def = hasTgt ? (tgt - p) : (p < 1.72 ? 1.72 - p : 0);
                if (def >= 0.50 || p < 1.50) return 'red';
                if (def >= 0.28) return 'amber';
            }
            if (typeof tc === 'number' && isFinite(tc) && tc >= 85) {
                return tc >= 98 ? 'red' : 'amber';
            }
            return (typeof p === 'number' && isFinite(p) && p > 0.2) ? 'ok' : 'none';
        };

        const isTempOnlyFn = (cornerKey) => Boolean(isTireAlert && alertObj.id === 'tpms_temp' && alertObj.corner === cornerKey);

        // 1. NORMAL 4-WHEEL TPMS VIEW (fallback if invoked without alert)
        if (!isTireAlert) {
            paintWingContrastBackdrop(cv, midX, 250, [142, 150, 162], 16);
            const tpMap = (t && t.tpms) || {};
            const carRes = drawTopDownCarTpms(cv, {
                midX,
                topCarY: 104,
                tpMap,
                units,
                severityFn: cornerSeverity,
                isTempOnlyFn,
            });
            if (!carRes.anyLive) {
                drawTextOutline(cv, tr(lang, 'ov.hlth.updatesDriving', 'Updates when driving'), midX, 368, 18, COL.tagGray, { font: 'label', align: 'center' });
            }
            return;
        }

        // 2. CAR-ON-TOP TIRE ALERT VIEW (same car anchor as Vehicle Health -> full-width warning band below)
        const isRed = alertObj.severity === 'red';
        paintWingContrastBackdrop(cv, midX, 250, isRed ? [239, 68, 68] : [255, 179, 71], 38);
        const tpMap = alertObj.previewTpms || (t && t.tpms) || {};
        drawTopDownCarTpms(cv, {
            midX,
            topCarY: 104,
            tpMap,
            units,
            severityFn: cornerSeverity,
            isTempOnlyFn,
        });
        this._paintRightAlertBanner(cv, alertObj, Object.assign({}, o, { baselineY: 366 }));
        if (alertObj.detail) {
            const dFit = fitTextLine(cv, alertObj.detail, 372, [22, 20, 18], 'bold');
            drawTextOutline(cv, dFit.text, midX, 412, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        const tpFooter = o.dismissed
            ? tr(lang, 'ov.alert.dismissed', 'Monitoring - HUD dismissed')
            : tr(lang, 'ov.alert.pressBc', 'Press BC to dismiss');
        drawTextOutline(cv, tpFooter, midX, 447, 17, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Powertrain Thermals Alert Widget (`'alert:thermals'` / `'thermals'`):
     *   - Alert view: Giant `94px` Hero-on-Top (clear of `60/40`) -> full-width `372px` belly banner
     *     -> `23px` threshold + `20px` advice -> `32px` 3-column thermal context strip.
     */
    _paintRightThermals(cv, t, profile, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const lang = o.lang || 'en';
        const midX = 212;
        const botLeft = 30;
        const botRight = 396;
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isPhev = !profile || profile.vehicleType !== 'ice';

        const zoneBar = (x, y, w, val, lo, warn, crit, coldLo) => {
            const frac = (typeof val === 'number' && isFinite(val))
                ? clamp((val - lo) / Math.max(1, crit - lo), 0.04, 1)
                : 0;
            const barCol = (typeof val !== 'number' || !isFinite(val)) ? [84, 92, 102, 180]
                : (val >= crit ? [239, 68, 68, 255]
                    : (val >= warn ? [255, 179, 71, 255]
                        : (typeof coldLo === 'number' && val <= coldLo ? [96, 165, 250, 255] : [196, 206, 218, 230])));
            cv.roundRect(x, y, w, 8, 4, COL.barTrack);
            if (frac > 0) cv.roundRect(x, y, Math.max(8, Math.round(w * frac)), 8, 4, barCol);
        };

        if (!alertObj) {
            paintWingContrastBackdrop(cv, midX, 250, [142, 150, 162], 16);
            if (isBev) {
                const bt = t && t.battTempC;
                const btCol = (typeof bt === 'number' && isFinite(bt))
                    ? (bt >= 48 ? COL.red : (bt >= 42 ? COL.amber : (bt <= 0 ? COL.icyBlue : COL.white)))
                    : COL.tagGray;
                const cardX = 38;
                const cardW = 348;
                cv.roundRect(cardX, 144, cardW, 118, 10, COL.cardBg);
                cv.strokeRoundRect(cardX, 144, cardW, 118, 10, 1.5, COL.cardRim);
                drawTextOutline(cv, tr(lang, 'ov.therm.hvBatt', 'HV BATT'), cardX + 14, 172, 17, COL.tagGray, { font: 'bold', align: 'left' });
                if (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) {
                    drawTextOutline(cv, Math.round(t.hvVolts) + 'V', cardX + cardW - 14, 172, 18, COL.cyan, { font: 'num', align: 'right' });
                }
                drawTextOutline(cv, formatTemp(bt, units).text, cardX + 14, 224, 44, btCol, { font: 'num', align: 'left' });
                zoneBar(cardX + 14, 244, cardW - 28, bt, -10, 42, 48, 0);

                const subW = 166;
                const subH = 98;
                const s0 = cardX;
                const s1 = cardX + cardW - subW;
                const bHeatT = (profile && typeof profile.brakeHeatPct === 'number' && isFinite(profile.brakeHeatPct))
                    ? clamp(Math.round(profile.brakeHeatPct), 0, 100) : 0;
                cv.roundRect(s0, 278, subW, subH, 9, COL.cardBg);
                cv.strokeRoundRect(s0, 278, subW, subH, 9, 1.5, COL.cardRim);
                drawTextOutline(cv, tr(lang, 'ov.perf.rotor', 'ROTOR'), s0 + 12, 304, 16, COL.tagGray, { font: 'bold', align: 'left' });
                drawTextOutline(cv, bHeatT < 10 ? tr(lang, 'ov.brk.cool', 'COOL') : (bHeatT + '%'), s0 + 12, 344, 30, bHeatT >= 85 ? COL.red : (bHeatT >= 55 ? COL.amber : COL.white), { font: 'num', align: 'left' });
                zoneBar(s0 + 12, 358, subW - 24, bHeatT, 0, 55, 85);

                const hasV12T = t && typeof t.v12 === 'number' && isFinite(t.v12);
                const hasSoc12T = t && typeof t.soc12 === 'number' && isFinite(t.soc12);
                const v12Txt = hasV12T ? (t.v12.toFixed(1) + 'V') : (hasSoc12T ? (Math.round(t.soc12) + '%') : '--');
                cv.roundRect(s1, 278, subW, subH, 9, COL.cardBg);
                cv.strokeRoundRect(s1, 278, subW, subH, 9, 1.5, COL.cardRim);
                drawTextOutline(cv, tr(lang, 'ov.trip.aux12v', '12V AUX'), s1 + 12, 304, 16, COL.tagGray, { font: 'bold', align: 'left' });
                drawTextOutline(cv, v12Txt, s1 + 12, 344, 30, (hasV12T && t.v12 < 12.1) ? COL.amber : COL.white, { font: 'num', align: 'left' });
                zoneBar(s1 + 12, 358, subW - 24, hasSoc12T ? t.soc12 : (hasV12T ? clamp((t.v12 - 11.2) / 3.8 * 100, 0, 100) : null), 0, 101, 101);

                drawTextOutline(cv, tr(lang, 'ov.therm.nominal', 'All temperatures nominal'), midX, 412, 19, COL.tagGray, { font: 'label', align: 'center' });
                return;
            }
            const drawTile = (tx, ty, tw, thH, label, tempC, lo, warn, crit, coldLo) => {
                cv.roundRect(tx, ty, tw, thH, 9, COL.cardBg);
                cv.strokeRoundRect(tx, ty, tw, thH, 9, 1.5, COL.cardRim);
                const valTxt = formatTemp(tempC, units).text;
                const valCol = (typeof tempC === 'number' && isFinite(tempC))
                    ? (tempC >= crit ? COL.red : (tempC >= warn ? COL.amber : COL.white))
                    : COL.tagGray;
                drawTextOutline(cv, label, tx + 12, ty + 26, 16, COL.tagGray, { font: 'bold', align: 'left' });
                drawTextOutline(cv, valTxt, tx + 12, ty + 68, 34, valCol, { font: 'num', align: 'left' });
                zoneBar(tx + 12, ty + thH - 18, tw - 24, tempC, lo, warn, crit, coldLo);
            };

            const tw = 174, tileH = 104, gap = 16;
            const c0 = midX - tw - Math.round(gap / 2);
            const c1 = midX + Math.round(gap / 2);
            const tTh = (opts && opts.tempThresh && typeof opts.tempThresh === 'object') ? opts.tempThresh : resolveTempThresholds(null);
            drawTile(c0, 140, tw, tileH, tr(lang, 'ov.therm.gearbox', 'GEARBOX'), t && t.gearboxOilC, 20, tTh.gearboxWarnC, tTh.gearboxWarnC + 10);
            drawTile(c1, 140, tw, tileH, tr(lang, 'ov.therm.engineOil', 'ENGINE OIL'), t && t.oilTempC, 20, tTh.oilWarnC + 7, tTh.oilWarnC + 14);
            drawTile(c0, 260, tw, tileH, tr(lang, 'ov.therm.coolant', 'COOLANT'), t && t.coolantTempC, 20, tTh.coolantWarnC, tTh.coolantWarnC + 6);
            if (isPhev) {
                drawTile(c1, 260, tw, tileH, tr(lang, 'ov.therm.hvBatt', 'HV BATT'), t && t.battTempC, -10, 42, 48, 0);
            } else {
                drawTile(c1, 260, tw, tileH, tr(lang, 'ov.therm.intake', 'INTAKE'), t && t.iatC, 0, 55, 70);
            }
            drawTextOutline(cv, tr(lang, 'ov.therm.nominal', 'All temperatures nominal'), midX, 412, 19, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        const isRed = alertObj.severity === 'red';
        const aCol = isRed ? COL.red : COL.amber;
        paintWingContrastBackdrop(cv, midX, 240, isRed ? [239, 68, 68] : [255, 179, 71], 46);

        // Hero-on-Top inside narrow upper pocket (auto-clear of '40' at x >= 352)
        const heroTxt = alertObj.heroVal || alertObj.label || '--';
        const hFit = fitTextLine(cv, heroTxt, 308, [94, 82, 70, 58], 'num');
        const hw = cv.textWidth(hFit.text, hFit.size, { font: 'num' });
        const heroCx = Math.min(midX, Math.max(182, Math.round(338 - hw / 2)));
        drawTextOutline(cv, hFit.text, heroCx, 182, hFit.size, aCol, { font: 'num', align: 'center' });

        // Full-width warning band in the widest middle wing belly
        this._paintRightAlertBanner(cv, alertObj, Object.assign({}, o, { baselineY: 242 }));

        if (alertObj.detail) {
            const dFit = fitTextLine(cv, alertObj.detail, 372, [23, 21, 19], 'bold');
            drawTextOutline(cv, dFit.text, midX, 286, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        if (alertObj.advice) {
            const advFit = fitTextLine(cv, alertObj.advice, 372, [20, 18, 17], 'label');
            drawTextOutline(cv, advFit.text, midX, 318, advFit.size, COL.softBlue, { font: 'label', align: 'center' });
        }

        cv.fillRect(botLeft, 336, botRight - botLeft, 1, COL.divider);
        let c3;
        if (isBev) {
            const bHeatA = (profile && typeof profile.brakeHeatPct === 'number' && isFinite(profile.brakeHeatPct))
                ? clamp(Math.round(profile.brakeHeatPct), 0, 100) : 0;
            const hvVTxt = (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? (Math.round(t.hvVolts) + 'V') : '--';
            const v12ATxt = (t && typeof t.v12 === 'number' && isFinite(t.v12))
                ? (t.v12.toFixed(1) + 'V')
                : ((t && typeof t.soc12 === 'number' && isFinite(t.soc12)) ? (Math.round(t.soc12) + '%') : '--');
            c3 = [
                { lbl: tr(lang, 'ov.tag.pack', 'PACK'), val: hvVTxt, x: botLeft, align: 'left' },
                { lbl: tr(lang, 'ov.perf.rotor', 'ROTOR'), val: bHeatA < 10 ? tr(lang, 'ov.brk.cool', 'COOL') : (bHeatA + '%'), x: midX, align: 'center' },
                { lbl: '12V', val: v12ATxt, x: botRight, align: 'right' },
            ];
        } else {
            c3 = [
                { lbl: alertObj.id === 'oil_temp' ? tr(lang, 'ov.therm.gearbox', 'GEARBOX') : tr(lang, 'ov.therm.engOil', 'ENG OIL'), val: formatTemp(alertObj.id === 'oil_temp' ? (t && t.gearboxOilC) : (t && t.oilTempC), units).text, x: botLeft, align: 'left' },
                { lbl: alertObj.id === 'coolant_temp' ? tr(lang, 'ov.therm.gearbox', 'GEARBOX') : tr(lang, 'ov.therm.coolantShort', 'COOLANT'), val: formatTemp(alertObj.id === 'coolant_temp' ? (t && t.gearboxOilC) : (t && t.coolantTempC), units).text, x: midX, align: 'center' },
                { lbl: isPhev ? (alertObj.id === 'hv_temp' ? tr(lang, 'ov.therm.gearbox', 'GEARBOX') : tr(lang, 'ov.therm.hvBattShort', 'HV BATT')) : tr(lang, 'ov.therm.intake', 'INTAKE'), val: formatTemp(isPhev ? (alertObj.id === 'hv_temp' ? (t && t.gearboxOilC) : (t && t.battTempC)) : (t && t.iatC), units).text, x: botRight, align: 'right' },
            ];
        }
        for (let i = 0; i < c3.length; i++) {
            drawTextOutline(cv, c3[i].lbl, c3[i].x, 366, 17, COL.tagBlue, { font: 'bold', align: c3[i].align });
            drawTextOutline(cv, c3[i].val, c3[i].x, 412, 32, COL.white, { font: 'num', align: c3[i].align });
        }
        const thFooter = o.dismissed
            ? tr(lang, 'ov.alert.dismissed', 'Monitoring - HUD dismissed')
            : tr(lang, 'ov.alert.pressBc', 'Press BC to dismiss');
        drawTextOutline(cv, thFooter, midX, 447, 18, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Electrical & 12V System Alert Widget (`'alert:electrical'` / `'electrical'`):
     *   - Alert view: Giant `94px` Hero-on-Top -> full-width `372px` belly banner -> `23px` threshold
     *     + `20px` advice -> synced `36px` 12V / HV diagnostic strip.
     */
    _paintRightElectrical(cv, t, profile, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const lang = o.lang || 'en';
        const midX = 212;
        const botLeft = 30;
        const botRight = 396;
        const isPhev = !profile || profile.vehicleType !== 'ice';
        const hasV12 = t && typeof t.v12 === 'number' && isFinite(t.v12);
        const hasSoc12 = t && typeof t.soc12 === 'number' && isFinite(t.soc12);
        const hasHvV = t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts);

        if (!alertObj) {
            paintWingContrastBackdrop(cv, midX, 250, [142, 150, 162], 16);
            const cardX = botLeft, cardW = botRight - botLeft;
            cv.roundRect(cardX, 148, cardW, 114, 10, COL.cardBg);
            cv.strokeRoundRect(cardX, 148, cardW, 114, 10, 1.5, COL.cardRim);
            drawTextOutline(cv, tr(lang, 'ov.elec.batt12v', '12V BATTERY'), cardX + 16, 178, 17, COL.tagGray, { font: 'bold', align: 'left' });
            const socStr = hasSoc12 ? (Math.round(t.soc12) + '%') : '--%';
            const vStr = hasV12 ? (t.v12.toFixed(1) + ' V') : '-- V';
            const vCol = (hasV12 && t.v12 < 11.7) || (hasSoc12 && t.soc12 < 40) ? COL.red
                : ((hasV12 && t.v12 < 12.1) || (hasSoc12 && t.soc12 < 55) ? COL.amber : COL.white);
            drawTextOutline(cv, socStr, cardX + 16, 228, 42, vCol, { font: 'num', align: 'left' });
            drawTextOutline(cv, vStr, cardX + cardW - 16, 226, 32, COL.neutralVal, { font: 'num', align: 'right' });

            const pct = hasSoc12 ? clamp(t.soc12 / 100, 0.04, 1) : (hasV12 ? clamp((t.v12 - 11.4) / 3.0, 0.04, 1) : 0);
            const barCol = vCol === COL.red ? [239, 68, 68, 255] : (vCol === COL.amber ? [255, 179, 71, 255] : [196, 206, 218, 230]);
            cv.roundRect(cardX + 16, 242, cardW - 32, 9, 4, COL.barTrack);
            if (pct > 0) cv.roundRect(cardX + 16, 242, Math.max(10, Math.round((cardW - 32) * pct)), 9, 4, barCol);

            const lLabel = isPhev ? tr(lang, 'ov.elec.hvPack', 'HV PACK') : tr(lang, 'ov.elec.alternator', 'ALTERNATOR');
            const lVal = isPhev
                ? (hasHvV ? (Math.round(t.hvVolts) + ' V') : '-- V')
                : (hasV12 && t.v12 >= 13.0 ? tr(lang, 'ov.elec.charging', 'Charging') : (hasV12 ? tr(lang, 'ov.elec.standby', 'Standby') : '--'));
            const rLabel = tr(lang, 'ov.elec.sys12v', '12V SYSTEM');
            const rState = hasV12 ? (t.v12 >= 13.0 ? 'charging' : (t.v12 >= 12.2 ? 'nominal' : 'low')) : (hasSoc12 ? 'ok' : 'none');
            const rVal = rState === 'charging' ? tr(lang, 'ov.elec.charging', 'Charging')
                : (rState === 'nominal' ? tr(lang, 'ov.elec.nominal', 'Nominal')
                    : (rState === 'low' ? tr(lang, 'ov.elec.low', 'Low')
                        : (rState === 'ok' ? tr(lang, 'ov.elec.ok', 'OK') : '--')));
            const rCol = rState === 'low' ? COL.amber : (rState === 'charging' ? COL.cyan : COL.white);
            drawTextOutline(cv, lLabel, botLeft, 314, 17, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, lVal, botLeft, 358, 34, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, rLabel, botRight, 314, 17, COL.tagGray, { font: 'bold', align: 'right' });
            drawTextOutline(cv, rVal, botRight, 358, 32, rCol, { font: 'bold', align: 'right' });

            drawTextOutline(cv, tr(lang, 'ov.elec.normal', 'Electrical system normal'), midX, 422, 19, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        const isRed = alertObj.severity === 'red';
        const aCol = isRed ? COL.red : COL.amber;
        paintWingContrastBackdrop(cv, midX, 240, isRed ? [239, 68, 68] : [255, 179, 71], 46);

        // Hero-on-Top inside narrow upper pocket (auto-clear of '40')
        const heroTxt = alertObj.heroVal || alertObj.label || '--';
        const hFit = fitTextLine(cv, heroTxt, 308, [94, 82, 70, 58], 'num');
        const hw = cv.textWidth(hFit.text, hFit.size, { font: 'num' });
        const heroCx = Math.min(midX, Math.max(182, Math.round(338 - hw / 2)));
        drawTextOutline(cv, hFit.text, heroCx, 182, hFit.size, aCol, { font: 'num', align: 'center' });

        // Full-width warning band in widest middle wing belly
        this._paintRightAlertBanner(cv, alertObj, Object.assign({}, o, { baselineY: 242 }));

        if (alertObj.detail) {
            const dFit = fitTextLine(cv, alertObj.detail, 372, [23, 21, 19], 'bold');
            drawTextOutline(cv, dFit.text, midX, 286, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        if (alertObj.advice) {
            const advFit = fitTextLine(cv, alertObj.advice, 372, [20, 18, 17], 'label');
            drawTextOutline(cv, advFit.text, midX, 318, advFit.size, COL.softBlue, { font: 'label', align: 'center' });
        }

        cv.fillRect(botLeft, 336, botRight - botLeft, 1, COL.divider);
        if (alertObj.id === 'chg_fault') {
            const hvTxt = hasHvV ? (Math.round(t.hvVolts) + ' V') : '-- V';
            const amps = t && t.charging && typeof t.charging.maxAmps === 'number' ? (Math.round(t.charging.maxAmps) + ' A') : tr(lang, 'ov.elec.fault', 'Fault');
            drawTextOutline(cv, tr(lang, 'ov.elec.hvPack', 'HV PACK'), botLeft, 366, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, hvTxt, botLeft, 412, 36, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr(lang, 'ov.elec.charger', 'CHARGER'), botRight, 366, 18, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, amps, botRight, 412, 36, aCol, { font: 'bold', align: 'right' });
        } else {
            const isPreview = alertObj.seq !== undefined;
            const vFromHero = (alertObj.id === 'v12' || alertObj.id === 'v12_chg') && alertObj.heroVal && (isPreview || !hasV12);
            const sFromHero = alertObj.id === 'soc12' && alertObj.heroVal && (isPreview || !hasSoc12);
            const vTxt = vFromHero ? alertObj.heroVal : (hasV12 ? (t.v12.toFixed(1) + ' V') : '-- V');
            const sTxt = sFromHero ? alertObj.heroVal : (hasSoc12 ? (Math.round(t.soc12) + '%') : '--%');
            const vValCol = (alertObj.id === 'v12' || alertObj.id === 'v12_chg') ? aCol : COL.white;
            const sValCol = alertObj.id === 'soc12' ? aCol : COL.white;
            drawTextOutline(cv, tr(lang, 'ov.elec.v12', '12V VOLTS'), botLeft, 366, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, vTxt, botLeft, 412, 36, vValCol, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr(lang, 'ov.elec.chg12', '12V CHARGE'), botRight, 366, 18, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, sTxt, botRight, 412, 36, sValCol, { font: 'num', align: 'right' });
        }
        const elFooter = o.dismissed
            ? tr(lang, 'ov.alert.dismissed', 'Monitoring - HUD dismissed')
            : tr(lang, 'ov.alert.pressBc', 'Press BC to dismiss');
        drawTextOutline(cv, elFooter, midX, 447, 18, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Downhill Brake Thermal Load Alert Widget (`'alert:brakes'` / `'brakes'`):
     *   - 100% locally derived from hydraulic friction braking dissipation (`frictionKw`) + airflow cooling.
     *   - Alert view: Giant `96px` rotor-heat % + scale bar on top -> full-width `372px` belly banner
     *     -> `23px` threshold + `20px` advice -> `36px` Speed & Brake Force strip.
     */
    _paintRightBrakes(cv, t, profile, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const lang = o.lang || 'en';
        const midX = 212;
        const botLeft = 30;
        const botRight = 396;
        const heatPct = (profile && typeof profile.brakeHeatPct === 'number' && isFinite(profile.brakeHeatPct))
            ? clamp(Math.round(profile.brakeHeatPct), 0, 100) : 0;
        const hasBar = t && typeof t.brakeBar === 'number' && isFinite(t.brakeBar);
        const hasFg = t && typeof t.frictionG === 'number' && isFinite(t.frictionG);

        if (!alertObj) {
            paintWingContrastBackdrop(cv, midX, 250, [142, 150, 162], 16);
            const cardX = botLeft, cardW = botRight - botLeft;
            cv.roundRect(cardX, 148, cardW, 114, 10, COL.cardBg);
            cv.strokeRoundRect(cardX, 148, cardW, 114, 10, 1.5, COL.cardRim);
            drawTextOutline(cv, tr(lang, 'ov.brk.rotorHeat', 'ROTOR HEAT EST.'), cardX + 16, 178, 17, COL.tagGray, { font: 'bold', align: 'left' });
            const stateTxt = heatPct >= 85
                ? tr(lang, 'ov.brk.hot', 'HOT')
                : (heatPct >= 55 ? tr(lang, 'ov.brk.warm', 'WARM') : tr(lang, 'ov.brk.cool', 'COOL'));
            const stateCol = heatPct >= 85 ? COL.red : (heatPct >= 55 ? COL.amber : COL.green);
            drawTextOutline(cv, stateTxt, cardX + 16, 228, 38, stateCol, { font: 'bold', align: 'left' });
            drawTextOutline(cv, heatPct + '%', cardX + cardW - 16, 228, 34, COL.white, { font: 'num', align: 'right' });

            const barCol = heatPct >= 85 ? [239, 68, 68, 255] : (heatPct >= 55 ? [255, 179, 71, 255] : [52, 211, 153, 245]);
            cv.roundRect(cardX + 16, 242, cardW - 32, 9, 4, COL.barTrack);
            if (heatPct > 0) cv.roundRect(cardX + 16, 242, Math.max(10, Math.round((cardW - 32) * (heatPct / 100))), 9, 4, barCol);

            const brkLbl = hasBar ? tr(lang, 'ov.brk.caliper', 'CALIPER') : tr(lang, 'ov.brk.friction', 'FRICTION');
            const brkVal = hasBar ? (t.brakeBar.toFixed(0) + ' bar') : (hasFg ? (t.frictionG.toFixed(2) + ' g') : '0 bar');
            const ambVal = formatTemp(t && t.ambientC, units).text;
            drawTextOutline(cv, brkLbl, botLeft, 314, 17, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, brkVal, botLeft, 358, 34, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr(lang, 'ov.brk.outside', 'OUTSIDE'), botRight, 314, 17, COL.tagGray, { font: 'bold', align: 'right' });
            drawTextOutline(cv, ambVal, botRight, 358, 34, COL.white, { font: 'num', align: 'right' });

            drawTextOutline(cv, tr(lang, 'ov.brk.nominal', 'Hydraulic brake heat nominal'), midX, 422, 19, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        const isRed = alertObj.severity === 'red';
        const aCol = isRed ? COL.red : COL.amber;
        paintWingContrastBackdrop(cv, midX, 240, isRed ? [239, 68, 68] : [255, 179, 71], 46);

        // Giant triggering % + rotor-heat bar in the narrow-safe top pocket
        const rawHero = alertObj.heroVal && /\d/.test(String(alertObj.heroVal)) ? String(alertObj.heroVal) : (heatPct + '%');
        const parsedPctMatch = rawHero.match(/(\d+(?:\.\d+)?)\s*%/);
        const barPct = parsedPctMatch ? clamp(Math.round(Number(parsedPctMatch[1])), 0, 100) : heatPct;
        const hFit = fitTextLine(cv, rawHero, 308, [96, 84, 72, 60], 'num');
        const hw = cv.textWidth(hFit.text, hFit.size, { font: 'num' });
        const heroCx = Math.min(midX, Math.max(182, Math.round(338 - hw / 2)));
        drawTextOutline(cv, hFit.text, heroCx, 170, hFit.size, aCol, { font: 'num', align: 'center' });

        const hbW = 336;
        const hbX = midX - Math.round(hbW / 2);
        const hbY = 186;
        cv.roundRect(hbX, hbY, hbW, 11, 5, [20, 32, 48, 235]);
        if (barPct > 0) {
            const hbCol = barPct >= 85 ? [239, 68, 68, 255] : [255, 179, 71, 255];
            cv.roundRect(hbX, hbY, Math.max(12, Math.round(hbW * (barPct / 100))), 11, 5, hbCol);
        }

        // Full-width warning band across the widest middle wing belly
        this._paintRightAlertBanner(cv, alertObj, Object.assign({}, o, { baselineY: 246 }));

        if (alertObj.detail) {
            const dFit = fitTextLine(cv, alertObj.detail, 372, [23, 21, 19], 'bold');
            drawTextOutline(cv, dFit.text, midX, 288, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        if (alertObj.advice) {
            const advFit = fitTextLine(cv, alertObj.advice, 372, [20, 18, 17], 'label');
            drawTextOutline(cv, advFit.text, midX, 318, advFit.size, COL.softBlue, { font: 'label', align: 'center' });
        }

        cv.fillRect(botLeft, 336, botRight - botLeft, 1, COL.divider);
        const spd = formatSpeed(t && t.speedKmh, units);
        const spdTxt = spd.value + ' ' + spd.unit;
        const brkTxt = hasBar ? (Math.round(t.brakeBar) + ' bar') : (hasFg && t.frictionG > 0.02 ? (t.frictionG.toFixed(2) + ' g') : tr(lang, 'ov.brk.heavy', 'Heavy'));
        drawTextOutline(cv, tr(lang, 'ov.brk.speed', 'SPEED'), botLeft, 366, 18, COL.tagBlue, { font: 'bold', align: 'left' });
        drawTextOutline(cv, spdTxt, botLeft, 412, 36, COL.white, { font: 'num', align: 'left' });
        drawTextOutline(cv, tr(lang, 'ov.brk.force', 'BRAKE FORCE'), botRight, 366, 18, COL.tagBlue, { font: 'bold', align: 'right' });
        drawTextOutline(cv, brkTxt, botRight, 412, 36, aCol, { font: 'num', align: 'right' });
        const brFooter = o.dismissed
            ? tr(lang, 'ov.alert.dismissed', 'Monitoring - HUD dismissed')
            : tr(lang, 'ov.alert.pressBc', 'Press BC to dismiss');
        drawTextOutline(cv, brFooter, midX, 447, 18, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Plug-In Charging Widget (auto-opens on charge, BC-cyclable across widgets):
     *   - Drops redundant items (progress bar, kW/A speed, current SoC/range, charging target, partial kWh)
     *   - Compact top-left status tag (`PRECOND` / `LOCKED` / `CHARGING`) + ultra-legible `102px`/`112px`
     *     EST. FINISH clock + `36px` remaining duration across the full wing width (`x=34..394`).
     *   - Keeps live non-redundant HV sensors (`HV PACK` V + `BATT TEMP`) strictly `ry <= 416 < 428`
     *     (leaving full clearance above BMW's charging-screen `20 mi / 100 %` range text at `world y = 550`).
     */
    _paintRightCharging(cv, chg, t, units, lang) {
        cv.clear(COL.clear);
        const c = chg || {};
        const midX = 212;
        const leftX = 34;
        const rightX = 394;

        paintWingContrastBackdrop(cv, midX, 232, [56, 178, 246], 38, { maxY: 424 });
        const hdr = c.preconActive
            ? tr(lang, 'ov.chg.precon', 'PRECOND')
            : (c.plugLocked ? tr(lang, 'ov.chg.locked', 'CHARGING  -  LOCKED') : tr(lang, 'ov.chg.active', 'CHARGING'));
        drawTextOutline(cv, hdr, 26, 94, 18, COL.cyan, { font: 'bold', align: 'left' });

        const cards = [];
        if (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) {
            cards.push({
                label: tr(lang, 'ov.chg.hvPack', 'HV PACK'),
                val: Math.round(t.hvVolts) + ' V',
                col: COL.white,
            });
        }
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) {
            const btCol = t.battTempC < 10 ? COL.icyBlue : (t.battTempC >= 42 ? COL.amber : COL.white);
            cards.push({
                label: tr(lang, 'ov.chg.battTemp', 'BATT TEMP'),
                val: formatTemp(t.battTempC, units).text,
                col: btCol,
            });
        }

        const finRaw = c.finishTimeText || '--:--';
        const finStr = finRaw === 'FULL' ? tr(lang, 'ov.chg.full', 'FULL') : finRaw;
        const remLabel = c.remainText
            ? tr(lang, 'ov.chg.remaining', '{0} remaining', c.remainText)
            : tr(lang, 'ov.chg.pluggedIn', 'Plugged in');
        const estLbl = tr(lang, 'ov.chg.estFinish', 'EST. FINISH');

        if (!cards.length) {
            drawTextOutline(cv, estLbl, midX, 168, 20, COL.tagGray, { font: 'bold', align: 'center' });
            const finFit = fitTextLine(cv, finStr, 360, [112, 92, 74, 58], 'num');
            drawTextOutline(cv, finFit.text, midX, 276, finFit.size, COL.white, { font: 'num', align: 'center' });
            const remFit = fitTextLine(cv, remLabel, 360, [38, 32, 26], 'bold');
            drawTextOutline(cv, remFit.text, midX, 332, remFit.size, COL.icyBlue, { font: 'bold', align: 'center' });
            return;
        }

        drawTextOutline(cv, estLbl, midX, 146, 20, COL.tagGray, { font: 'bold', align: 'center' });
        const finFit = fitTextLine(cv, finStr, 360, [102, 86, 70, 56], 'num');
        drawTextOutline(cv, finFit.text, midX, 244, finFit.size, COL.white, { font: 'num', align: 'center' });
        const remFit = fitTextLine(cv, remLabel, 360, [36, 30, 24], 'bold');
        drawTextOutline(cv, remFit.text, midX, 294, remFit.size, COL.icyBlue, { font: 'bold', align: 'center' });

        cv.fillRect(leftX, 322, rightX - leftX, 1, COL.divider);

        if (cards.length === 1) {
            drawTextOutline(cv, cards[0].label, midX, 362, 18, COL.tagBlue, { font: 'bold', align: 'center' });
            drawTextOutline(cv, cards[0].val, midX, 410, 38, cards[0].col, { font: 'num', align: 'center' });
        } else {
            drawTextOutline(cv, cards[0].label, leftX, 362, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, cards[0].val, leftX, 410, 38, cards[0].col, { font: 'num', align: 'left' });
            drawTextOutline(cv, cards[1].label, rightX, 362, 18, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, cards[1].val, rightX, 410, 38, cards[1].col, { font: 'num', align: 'right' });
        }
    }

    /**
     * Dedicated HUD Lead-Car Headway badge (`120x41`) right above BMW's green ACC car:
     *   - Row 1: crisp rear-car outline + perspective headway bars + headway timer (`1.8s`, or distance below 12 km/h)
     *   - Row 2: physical following distance (`118 ft` / `36 m`) + optional closing/opening delta (`-6 mph`)
     */
    _paintHudHeadway(cv, lead, units, mode) {
        cv.clear(COL.clear);
        const p = formatLeadHeadwayParts(lead, units, mode);
        if (!p) return;

        const rx = cv.w - 3;
        const single = Boolean(p.singleLine);
        const yOff = single ? 9 : 0;
        const mainW = drawTextOutline(cv, p.primaryStr, rx, 20 + yOff, 22, p.primaryCol, { font: 'num', align: 'right' });

        // Crisp rear-car outline (hollow rear window + tires) + 2 tapered perspective headway bars
        const icX = Math.max(2, Math.round(rx - mainW - 24));
        const carRoof = [[icX + 4, 2 + yOff], [icX + 14, 2 + yOff], [icX + 17, 7 + yOff], [icX + 1, 7 + yOff], [icX + 4, 2 + yOff]];
        cv.polyline(carRoof, 3.0, COL.outline);
        cv.fillRect(icX, 6 + yOff, 18, 6, COL.outline);
        cv.polyline(carRoof, 1.5, p.primaryCol);
        cv.fillRect(icX + 1, 7 + yOff, 16, 4, p.primaryCol);
        // Rear window dark cutout + two tire ticks
        cv.convex([[icX + 5, 3.5 + yOff], [icX + 13, 3.5 + yOff], [icX + 14.5, 6.5 + yOff], [icX + 3.5, 6.5 + yOff]], COL.outline);
        cv.fillRect(icX + 1, 11 + yOff, 3, 2, p.primaryCol);
        cv.fillRect(icX + 14, 11 + yOff, 3, 2, p.primaryCol);
        // Perspective headway range bars below rear bumper
        cv.fillRect(icX + 2, 14 + yOff, 14, 3, COL.outline);
        cv.fillRect(icX + 3, 15 + yOff, 12, 1.6, p.primaryCol);
        cv.fillRect(icX, 18 + yOff, 18, 3, COL.outline);
        cv.fillRect(icX + 1, 19 + yOff, 16, 1.6, p.primaryCol);

        if (single) return;
        if (p.deltaStr && p.secDistStr) {
            const dW = drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
            drawTextOutline(cv, p.secDistStr, rx - dW - 6, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.secDistStr) {
            drawTextOutline(cv, p.secDistStr, rx, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.deltaStr) {
            drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
        }
    }

    _paintHud(cv, lineModes, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, t, profile, units, fg, brakeLit, brakeHold, alertObj, compactBelowRoad, headwayShown, iceChargeKw, lang, alertBadge) {
        cv.clear(COL.clear); // Borderless 3-line black-outlined text (strictly y=100..200 <= 202 ACC)
        const modes = Array.isArray(lineModes) ? lineModes.slice(0, 3) : ['efficiency_gear', 'power', 'brake'];
        // Always use one uniform, non-jumping layout below hud_road (py >= 38) and strictly left of hud_headway
        // (local x <= 144 < 148 on Rows 1-2; Row 3 sits cleanly below hud_headway at py=82..97).
        const baselines = [56, 72, 95];
        const socStr = (typeof t.soc === 'number' && isFinite(t.soc))
            ? (tr(lang, 'ov.soc', 'SOC') + ' ' + Math.round(t.soc) + '%')
            : (tr(lang, 'ov.soc', 'SOC') + ' --%');
        const socCol = (typeof t.soc === 'number' && t.soc <= 10) ? COL.red : ((typeof t.soc === 'number' && t.soc <= 20) ? COL.amber : COL.white);
        const oilStr = tr(lang, 'ov.tag.oil', 'OIL') + ' ' + formatTemp(t.oilTempC, units).text;
        const coolStr = tr(lang, 'ov.tag.cl', 'CL') + ' ' + formatTemp(t.coolantTempC, units).text;
        const tempCol = profile.isCold ? COL.icyBlue : COL.softBlue;

        for (let idx = 0; idx < 3; idx++) {
            const by = baselines[idx];
            const m = modes[idx] || 'off';
            const rowMaxW = idx <= 1 ? 138 : (cv.w - 12);
            // Never let a passive alert overwrite Line 3 while the driver is actively pressing the brake!
            const rawHudAlertTxt = alertObj && (alertObj.hudText || alertObj.label);
            const hudAlertTxt = rawHudAlertTxt ? (alertBadge ? (alertBadge + ' ' + rawHudAlertTxt) : rawHudAlertTxt) : '';
            if (idx === 2 && hudAlertTxt && !(m === 'brake' && brakeLit > 0)) {
                const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
                const hFit = fitTextLine(cv, hudAlertTxt, cv.w - 10, [16, 15, 14], 'bold');
                drawTextOutline(cv, hFit.text, 6, by, hFit.size, aCol, { font: 'bold', align: 'left' });
                continue;
            }
            if (m === 'off') continue;
            if (m === 'efficiency_gear' || m === 'efficiency') {
                const nSize = idx === 0 ? 23 : 17;
                const uLen = String(hero.unit || '').length;
                const uSize = uLen >= 8 ? 10 : (uLen >= 6 ? 12 : 14);
                if (hero.bolt) {
                    const bH = idx === 0 ? 17 : 13;
                    const bPad = boltWidth(bH) + 3;
                    const vW = cv.textWidth(String(hero.value || ''), nSize, { font: 'num' });
                    const rx = Math.max(55, 6 + bPad + Math.ceil(vW));
                    drawLightningBolt(cv, Math.max(4, Math.round(rx - vW - bPad)), by - bH + 1, heroCol, bH);
                    drawTextOutline(cv, hero.value, rx, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, rx + 5, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                } else {
                    // Fixed non-shifting horizontal anchors wide enough for 2-digit '34.6' and strictly clear of hud_headway (x < 148)
                    const valRightX = 55;
                    const unitX = 59;
                    const gearX = 113;
                    drawTextOutline(cv, hero.value, valRightX, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, unitX, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                    if (m === 'efficiency_gear' && gearStr) {
                        const gSize = idx === 0 ? 21 : 16;
                        drawTextOutline(cv, gearStr, gearX, by, gSize, COL.white, { font: 'bold', align: 'left' });
                    }
                }
            } else if (m === 'power_gear') {
                const sz = idx === 0 ? 18 : 15;
                const gx = 113;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, gx - 10 - bPad), [sz, Math.max(13, sz - 2), Math.max(11, sz - 4)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, gx, by, idx === 0 ? 20 : 16, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'power') {
                const sz = idx === 0 ? 18 : 15;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, rowMaxW - bPad), [sz, Math.max(13, sz - 1), Math.max(12, sz - 2), Math.max(11, sz - 3)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'gear') {
                if (gearStr) {
                    const sz = idx === 0 ? 21 : 16;
                    drawTextOutline(cv, gearStr, 6, by, sz, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc') {
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, socStr, 6, by, sz, socCol, { font: 'bold', align: 'left' });
            } else if (m === 'soc12') {
                const s12Str = (typeof t.soc12 === 'number' && isFinite(t.soc12)) ? ('12V ' + Math.round(t.soc12) + '%') : '12V --%';
                const s12Col = (typeof t.soc12 === 'number' && t.soc12 < 40) ? COL.red : ((typeof t.soc12 === 'number' && t.soc12 < 55) ? COL.amber : COL.white);
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, s12Str, 6, by, sz, s12Col, { font: 'bold', align: 'left' });
            } else if (m === 'headway') {
                const hp = formatLeadHeadwayParts(t.leadVehicle, units, 'full');
                if (hp) {
                    const hwTxt = hp.primaryStr + (hp.secDistStr ? ('  ' + hp.secDistStr) : '') + (hp.deltaStr ? ('  ' + hp.deltaStr) : '');
                    const hFit = fitTextLine(cv, hwTxt, rowMaxW, [16, 14, 13], 'bold');
                    drawTextOutline(cv, hFit.text, 6, by, hFit.size, hp.primaryCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc_oil') {
                const f = fitTextLine(cv, socStr + '  ' + oilStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, COL.softBlue, { font: 'bold', align: 'left' });
            } else if (m === 'temps') {
                const f = fitTextLine(cv, oilStr + '  ' + coolStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, tempCol, { font: 'bold', align: 'left' });
            } else if (m === 'brake') {
                const hSegs = 12;
                const stepX = 14;
                const segH = 6;
                const segY = by - 9;
                if (brakeLit > 0) {
                    const hLit = brakeHold ? 1 : clamp(Math.round((fg / 0.55) * hSegs), 1, hSegs);
                    // Grow RIGHT-to-LEFT (amber -> orange -> red), matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const fromRight = hSegs - 1 - i;
                        const sc = fromRight < hLit
                            ? (fromRight >= 8 ? COL.red : (fromRight >= 4 ? COL.orange : COL.amber))
                            : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    if (!brakeHold && fg > 0.02) {
                        const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                        const bStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                        drawTextOutline(cv, bStr, 6 + hSegs * stepX + 4, by, 14, fg >= 0.36 ? COL.red : COL.amber, { font: 'bold', align: 'left' });
                    }
                } else if (typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0) {
                    const hChgLit = clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * hSegs), 1, hSegs);
                    // Grow LEFT-to-RIGHT in cyan, matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const sc = i < hChgLit ? COL.cyan : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    const boltX = 6 + hSegs * stepX + 3;
                    drawLightningBolt(cv, boltX, by - 12, COL.cyan, 13);
                    drawTextOutline(cv, '+' + iceChargeKw.toFixed(1) + ' kW', boltX + 11, by, 14, COL.cyan, { font: 'bold', align: 'left' });
                }
            }
        }
    }

    _paintMapLeft(cv, t, units, mode, coldOrThresh, lang, effCtx) {
        cv.clear(COL.clear);
        const thresh = (coldOrThresh && typeof coldOrThresh === 'object')
            ? coldOrThresh
            : resolveTempThresholds({ coldOilC: coldOrThresh });

        if (mode === 'eff_power' && effCtx && effCtx.hero) {
            const h = effCtx.hero;
            const uLen = String(h.unit || '').length;
            const uSize = uLen >= 8 ? 11 : (uLen >= 6 ? 13 : 15);
            let xOff = 4;
            if (h.bolt) {
                xOff += drawLightningBolt(cv, 4, 10, effCtx.heroCol || COL.cyan, 16) + 4;
            }
            const vW = drawTextOutline(cv, h.value, xOff, 28, 25, effCtx.heroCol || COL.white, { font: 'num', align: 'left' });
            if (h.unit) {
                drawTextOutline(cv, h.unit, xOff + vW + 5, 27, uSize, effCtx.heroUnitCol || COL.tagGray, { font: 'bold', align: 'left' });
            }
            const sub = effCtx.subText || '--';
            const bPad = effCtx.subBolt ? (boltWidth(14) + 4) : 0;
            const sFit = fitTextLine(cv, sub, cv.w - 8 - bPad, [18, 16, 14, 13], 'bold');
            if (effCtx.subBolt) {
                drawLightningBolt(cv, 4, 46, effCtx.subCol || COL.cyan, 14);
                drawTextOutline(cv, sFit.text, 4 + bPad, 59, sFit.size, effCtx.subCol || COL.white, { font: 'bold', align: 'left' });
            } else {
                drawTextOutline(cv, sFit.text, 4, 59, sFit.size, effCtx.subCol || COL.white, { font: 'bold', align: 'left' });
            }
            return;
        }

        if (mode === 'hv_temp') {
            const hasSoc = typeof t.soc === 'number' && isFinite(t.soc);
            const socPct = hasSoc ? clamp(Math.round(t.soc), 0, 100) : null;
            const colSoc = socPct !== null ? (socPct <= 10 ? COL.red : (socPct <= 20 ? COL.amber : COL.white)) : COL.tagGray;
            drawTextOutline(cv, tr(lang, 'ov.soc', 'SOC'), 4, 27, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, socPct !== null ? (socPct + '%') : '--%', 54, 28, 24, colSoc, { font: 'num', align: 'left' });

            const hasBatt = typeof t.battTempC === 'number' && isFinite(t.battTempC);
            const tmpVal = hasBatt ? formatTemp(t.battTempC, units) : formatTemp(t.oilTempC, units);
            const tmpTag = hasBatt ? tr(lang, 'ov.tag.batt', 'BAT') : tr(lang, 'ov.tag.oil', 'OIL');
            const colTmp = hasBatt
                ? (t.battTempC < 18 ? COL.icyBlue : (t.battTempC >= 40 ? COL.red : (t.battTempC > 32 ? COL.amber : COL.white)))
                : (typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC ? COL.amber : COL.white);
            drawTextOutline(cv, tmpTag, 4, 58, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, tmpVal.text, 54, 59, 24, colTmp, { font: 'bold', align: 'left' });
            return;
        }

        if (mode === 'soc12' || mode === 'v12') {
            const m = formatCornerRightMetric(t, units, mode, lang, thresh);
            drawTextOutline(cv, m.tag, 4, 46, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, m.valText, 50, 47, 25, m.col, { font: 'num', align: 'left' });
            return;
        }

        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < thresh.coldOilC;
        const isCritOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC + 14;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC;
        const colOil = isColdOil ? COL.icyBlue : (isCritOil ? COL.red : (isHotOil ? COL.amber : COL.white));
        if (mode === 'oil') {
            drawTextOutline(cv, tr(lang, 'ov.tag.oil', 'OIL'), 4, 46, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, oil.text, 50, 47, 25, colOil, { font: 'bold', align: 'left' });
            return;
        }
        drawTextOutline(cv, tr(lang, 'ov.tag.oil', 'OIL'), 4, 27, 18, COL.tagGray, { font: 'bold', align: 'left' });
        drawTextOutline(cv, oil.text, 50, 28, 24, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC + 10)
                ? COL.red
                : ((typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC) ? COL.amber : COL.white);
            drawTextOutline(cv, tr(lang, 'ov.tag.gbx', 'GBX'), 4, 58, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, gbx.text, 50, 59, 24, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= thresh.coolantWarnC) ? COL.red : COL.white;
            drawTextOutline(cv, tr(lang, 'ov.tag.cl', 'CL'), 4, 58, 18, COL.tagGray, { font: 'bold', align: 'left' });
            drawTextOutline(cv, cool.text, 50, 59, 24, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintMapRight(cv, gearStr, t, units, cornerRightMode, showBrakeRail, showBrakeNum, fg, litCount, absActive, alertObj, iceChargeKw, lang, tempThresh, alertBadge) {
        cv.clear(COL.clear);

        const rawMapAlertTxt = alertObj && (alertObj.hudText || alertObj.label);
        const mapAlertTxt = rawMapAlertTxt ? (alertBadge ? (alertBadge + ' ' + rawMapAlertTxt) : rawMapAlertTxt) : '';
        if (mapAlertTxt && !(showBrakeRail && litCount > 0)) {
            const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
            const mFit = fitTextLine(cv, mapAlertTxt, cv.w - 10, [18, 16, 14], 'bold');
            drawTextOutline(cv, mFit.text, cv.w - 6, 21, mFit.size, aCol, { font: 'bold', align: 'right' });
        } else if (showBrakeRail) {
            const segN = 14;
            const mLit = litCount > 0
                ? (litCount === 1 && fg <= 0.02 ? 1 : clamp(Math.round((fg / 0.55) * segN), 1, segN))
                : 0;
            const mChgLit = (mLit === 0 && typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0)
                ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * segN), 1, segN)
                : 0;
            const rightX = cv.w - 6;
            for (let i = 0; i < segN; i++) {
                const sx = rightX - (i + 1) * 10 + 3;
                let sc = COL.mapRailDim;
                if (i < mLit) {
                    sc = i >= 9 ? COL.red : (i >= 4 ? COL.orange : COL.amber);
                } else if (mChgLit > 0 && (segN - 1 - i) < mChgLit) {
                    sc = COL.cyan;
                }
                cv.fillRect(sx - 1, 9, 9, 10, COL.outline);
                cv.fillRect(sx, 10, 7, 8, sc);
            }
            if (litCount > 0 && showBrakeNum) {
                const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                const valStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                const lbl = (absActive ? 'ABS ' : '') + valStr;
                const bCol = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
                drawTextOutline(cv, lbl, rightX - segN * 10 - 6, 20, 16, bCol, { font: 'bold', align: 'right' });
            } else if (mChgLit > 0 && showBrakeNum) {
                const chgStr = '+' + iceChargeKw.toFixed(1) + ' kW';
                const txRight = rightX - segN * 10 - 6;
                const tw = drawTextOutline(cv, chgStr, txRight, 20, 15, COL.cyan, { font: 'bold', align: 'right' });
                drawLightningBolt(cv, Math.max(2, Math.round(txRight - tw - 11)), 8, COL.cyan, 13);
            }
        }

        if (gearStr) {
            drawTextOutline(cv, gearStr, 84, 60, 28, COL.white, { font: 'bold', align: 'right' });
        }

        if (cornerRightMode !== 'off') {
            const m = formatCornerRightMetric(t, units, cornerRightMode, lang, tempThresh);
            const valX = cv.w - 6;
            const valW = drawTextOutline(cv, m.valText, valX, 60, 28, m.col, { font: 'num', align: 'right' });
            drawTextOutline(cv, m.tag, valX - valW - 6, 58, 18, COL.tagGray, { font: 'bold', align: 'right' });
        }
    }

    close() {
        if (this.cr) {
            this.cr.close();
            this.cr = null;
        }
        this.connected = false;
        this.ready = false;
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this._hudNavAlertId = '';
        this._hudNavAlertFirstMs = 0;
        this._iceChgState = {};
        this._evPeakKw = 0;
        this._evPeakRegenKw = 0;
        this.layers = {};
    }
}

/**
 * Plain-English hybrid/eco status line for the frameless Efficiency widget.
 */
function formatEfficiencyStatus(t, eff, profile, units, lang) {
    const tel = t || {};
    const isEv = Boolean(profile && profile.isEv);
    const isPhev = !profile || profile.vehicleType !== 'ice';
    const isDfco = Boolean(!isEv && eff && eff.isDfco);
    const hvKw = (typeof tel.hvKw === 'number' && isFinite(tel.hvKw)) ? tel.hvKw : null;
    const isRegen = isEv
        ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
        : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

    if (tel.sailing === true) {
        return { text: tr(lang, 'ov.effSt.sailing', 'SAILING  -  COASTING FREE'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    if (isEv) {
        if (typeof tel.regenRecoveryPct === 'number' && isFinite(tel.regenRecoveryPct)) {
            return {
                text: tr(lang, 'ov.effSt.regenPct', 'eDRIVE  -  {0}% REGEN RECOVERY', Math.round(tel.regenRecoveryPct)),
                color: COL.cyan,
                dotRgb: [56, 199, 255, 255],
            };
        }
        return {
            text: isRegen ? tr(lang, 'ov.effSt.regenActive', 'eDRIVE  -  REGEN ACTIVE') : tr(lang, 'ov.effSt.edriveActive', 'eDRIVE ACTIVE'),
            color: COL.cyan,
            dotRgb: [56, 199, 255, 255],
        };
    }
    if (isPhev) {
        const r = String(tel.iceStartReason || '').toUpperCase();
        const reasonMap = {
            LOW_SOC: tr(lang, 'ov.effSt.ice.LOW_SOC', 'ENGINE ON  -  LOW BATTERY'),
            COLD_ENG: tr(lang, 'ov.effSt.ice.COLD_ENG', 'ENGINE ON  -  WARM-UP'),
            COLD_HV: tr(lang, 'ov.effSt.ice.COLD_HV', 'ENGINE ON  -  COLD BATTERY'),
            HVAC: tr(lang, 'ov.effSt.ice.HVAC', 'ENGINE ON  -  CLIMATE CONTROL'),
            DRIVER: tr(lang, 'ov.effSt.ice.DRIVER', 'ENGINE ON  -  POWER DEMAND'),
            SYSTEM: tr(lang, 'ov.effSt.ice.SYSTEM', 'ENGINE ON  -  SYSTEM REQUEST'),
        };
        if (reasonMap[r]) {
            return { text: reasonMap[r], color: COL.amber, dotRgb: [255, 179, 71, 255] };
        }
        if (isDfco) {
            return { text: tr(lang, 'ov.effSt.coastingCut', 'COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        if (hvKw !== null && hvKw <= -1.0) {
            return { text: tr(lang, 'ov.effSt.hybridChg', 'HYBRID  -  BATTERY CHARGING'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        return { text: tr(lang, 'ov.effSt.hybridDrive', 'HYBRID DRIVE'), color: '#cbd5e1', dotRgb: [165, 185, 210, 235] };
    }
    if (isDfco) {
        return { text: tr(lang, 'ov.effSt.coastingCut', 'COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    if (typeof tel.bcAvgSpeedKmh === 'number' && isFinite(tel.bcAvgSpeedKmh) && tel.bcAvgSpeedKmh > 1) {
        const sp = formatSpeed(tel.bcAvgSpeedKmh, units);
        return { text: tr(lang, 'ov.effSt.avgSpeed', 'AVG SPEED  {0}', sp.value + ' ' + sp.unit), color: '#cbd5e1', dotRgb: [148, 176, 206, 230] };
    }
    return { text: tr(lang, 'ov.effSt.fuelEff', 'FUEL EFFICIENCY'), color: '#cbd5e1', dotRgb: [148, 176, 206, 230] };
}

function formatCommaInt(n) {
    const s = String(Math.round(n));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function maxTpmsTempC(tpms) {
    if (!tpms || typeof tpms !== 'object') return null;
    const keys = ['FL', 'FR', 'RL', 'RR'];
    let best = null;
    for (let i = 0; i < keys.length; i++) {
        const it = tpms[keys[i]];
        const tc = it && it.tempC;
        if (typeof tc === 'number' && isFinite(tc) && tc > -45 && tc < 160) {
            if (best === null || tc > best) best = tc;
        }
    }
    return best;
}

/**
 * BMW Drive Mode color palette for the frameless Performance widget:
 *   - Sport   -> BMW Crimson Red-Orange accents (cool silver nominal thermal bars so amber/red warnings pop!)
 *   - Eco Pro -> BMW Electric Cyan-Blue accents
 *   - Comfort -> eDrive Cyan-Blue in EV mode, Warm Comfort Bronze-Amber accents in Gas mode
 */
function performanceDrivePalette(driveMode, isEv, isCold, lang) {
    const mode = String(driveMode || 'comfort').toLowerCase();
    if (mode === 'sport') {
        return {
            mode: 'sport',
            glowRgb: [235, 62, 48],
            accent: '#ff5a3c',
            accentRgba: [255, 90, 60, 245],
            gearCol: '#ff6b4a',
            labelCol: COL.tagGray,
            headerCol: COL.tagGray,
            headerText: isEv ? tr(lang, 'ov.perf.sportEv', 'PERFORMANCE  -  SPORT eDRIVE') : tr(lang, 'ov.perf.sport', 'PERFORMANCE  -  SPORT'),
            divider: COL.divider,
            subDivider: COL.subDivider,
            reticleRing: [148, 86, 82, 165],
            reticleInner: [108, 66, 64, 120],
            nominalBar: [206, 218, 232, 225],
            barTrack: COL.barTrack,
        };
    }
    if (mode === 'eco') {
        return {
            mode: 'eco',
            glowRgb: [44, 178, 255],
            accent: '#38c7ff',
            accentRgba: [56, 199, 255, 245],
            gearCol: '#38c7ff',
            labelCol: COL.tagGray,
            headerCol: COL.tagGray,
            headerText: isEv ? tr(lang, 'ov.perf.ecoEv', 'PERFORMANCE  -  ECO eDRIVE') : tr(lang, 'ov.perf.eco', 'PERFORMANCE  -  ECO PRO'),
            divider: COL.divider,
            subDivider: COL.subDivider,
            reticleRing: [78, 124, 162, 165],
            reticleInner: [58, 92, 124, 120],
            nominalBar: [56, 199, 255, 240],
            barTrack: COL.barTrack,
        };
    }
    if (isEv && !isCold) {
        return {
            mode: 'comfort_ev',
            glowRgb: [56, 188, 255],
            accent: '#38c7ff',
            accentRgba: [56, 199, 255, 245],
            gearCol: '#38c7ff',
            labelCol: COL.tagGray,
            headerCol: COL.tagGray,
            headerText: tr(lang, 'ov.perf.comfortEv', 'PERFORMANCE  -  eDRIVE'),
            divider: COL.divider,
            subDivider: COL.subDivider,
            reticleRing: [84, 114, 148, 165],
            reticleInner: [62, 86, 114, 120],
            nominalBar: [56, 199, 255, 240],
            barTrack: COL.barTrack,
        };
    }
    return {
        mode: 'comfort_gas',
        glowRgb: [232, 132, 52],
        accent: '#f59e42',
        accentRgba: [245, 158, 66, 245],
        gearCol: '#f8fafc',
        labelCol: COL.tagGray,
        headerCol: COL.tagGray,
        headerText: tr(lang, 'ov.perf.comfort', 'PERFORMANCE'),
        divider: COL.divider,
        subDivider: COL.subDivider,
        reticleRing: [142, 118, 96, 160],
        reticleInner: [104, 88, 72, 118],
        nominalBar: [198, 212, 228, 230],
        barTrack: COL.barTrack,
    };
}

module.exports = {
    OverlayRenderer,
    ALERT_CYCLE_MS,
    inspectClusterSlotConfig,
    changes,
    diffRects,
    packRects,
    resolveTempGaugeMode,
    resolveCornerLeftMode,
    resolveCornerRightMode,
    resolveBrakeIndicatorMode,
    resolveHudLine3Mode,
    resolveCabinTempX,
    resolveTempThresholds,
    formatCornerRightMetric,
    formatLeadHeadwayParts,
    formatEfficiencyStatus,
    resolveClusterAccentTheme,
    clusterThemePalette,
    performanceDrivePalette,
    cabinHvacPalette,
    BELOW_SPEED_BASE,
    BELOW_SPEED_SPORT_ACC_BASE,
    GEAR_D_BASE,
    CABIN_TEMP_BASE,
    BRAKE_RAIL_BASE,
    BRAKE_RAIL_ICE_BASE,
    CORNER_LEFT_BASE,
    CORNER_RIGHT_BASE,
    HV_SOC_GAUGE_BASE,
    HV_SOC_GAUGE_BEV_BASE,
    TEMP_GAUGE_BASE,
    RIGHT_WIDGET_BASE,
    HUD_BASE,
    HUD_HEADWAY_BASE,
    HUD_ROAD_BASE,
    HUD_NAV_BASE,
    MAP_SPEED_RECT,
    MAP_LEFT_RECT,
    MAP_RIGHT_RECT,
    MAP_FALLBACK_RECT: MAP_RIGHT_RECT,
    CLUSTER_LAYER_NAMES,
    PANEL_ALL_LAYERS,
    MAP_LAYER_NAMES,
};
