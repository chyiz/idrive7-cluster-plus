'use strict';
/**
 * cid_ui.js - Stock BMW iDrive 7 widescreen CID UI rendered via mgu-render/1.
 *
 * Renders directly into mgu-render's native embedBox (1796 x 632 on 1920 x 720,
 * inside LT_State_A4A_WelcomeApp) or edge-to-edge layer box (1812 x 638) at 1:1 pixels.
 * Falls back cleanly to native BMW RHMI screens whenever mgu-render/1 is absent.
 *
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */
const { Canvas } = require('./lib/canvas');
const { MguRenderClient } = require('./lib/mgu_render');
const { GpuRecorder, GpuAtlasCache } = require('./lib/gpu_recorder');
const { resolveDisplayModes } = require('./lib/modes');
const {
    resolveEffectiveVehicleType,
    isManualGearbox,
    isSettingVisibleForVehicle,
    filterOptionsForVehicle,
    resolveEffectiveOption,
    isAlertPreviewVisibleForVehicle,
    countActiveAlertMonitors,
    optionLabelForVehicle,
    belowSpeedSubForVehicle,
    alertThermalsLabelForVehicle,
    alertElectricalLabelForVehicle,
    pressUnitLabelForVehicle,
    widgetCopyForVehicle,
} = require('./lib/vehicle_settings');
const { tr, trRhmi } = require('./i18n');
const {
    DEFAULT_WIDGET_ORDER,
    normalizeWidgetOrder,
    moveWidgetInOrder,
} = require('./lib/widget_order');
const { formatBytes, friendlyLocalSendError } = require('./log_exporter');

const W = 1796;
const H = 632;
const RAIL_W = 368;
const DRAWER_W = 820;
const CREDITS_W = 1120;
const CLOSED_RESHOW_MS = 700;
const TICK_FALLBACK_MS = 500;
const LIVE_THROTTLE_MS = 500;
const SLIDER_COMMIT_DEBOUNCE_MS = 220;

// Settings whose commit updates derived model fields (units, language, vehicle, demo)
// and therefore should still trigger a follow-up CID redraw after settings.set() completes.
const MODEL_DERIVED_KEYS = {
    language: true,
    unitSystem: true,
    tempUnit: true,
    pressUnit: true,
    evEffUnit: true,
    fuelEffUnit: true,
    vehicle: true,
    forceHud: true,
    driverProfileOwn: true,
    demo: true,
};

const ACCENTS = {
    comfort: { hex: '#c82828', rgb: [200, 40, 40], fill: [200, 40, 40, 40], fillStrong: [200, 40, 40, 62] },
    sport:   { hex: '#e02828', rgb: [224, 40, 40], fill: [224, 40, 40, 46], fillStrong: [224, 40, 40, 68] },
    eco:     { hex: '#189bb8', rgb: [24, 155, 184], fill: [24, 155, 184, 42], fillStrong: [24, 155, 184, 66] },
};

const COL = {
    bgTop: '#0b0c0e',
    bgBot: '#040506',
    railBg: '#08090b',
    detailBg: '#060709',
    panelTop: '#16181d',
    panelBot: '#090a0d',
    panelHoverTop: '#1e2128',
    panelHoverBot: '#0e1015',
    drawerTop: '#121419',
    drawerBot: '#08090c',
    segBg: '#08090b',
    segSelTop: '#292d35',
    segSelBot: '#1b1e24',
    btnBg: '#14171c',
    btnBorder: [255, 255, 255, 58],
    border: [255, 255, 255, 38],
    borderBright: [255, 255, 255, 72],
    hairline: [255, 255, 255, 30],
    hairlineStrong: [255, 255, 255, 48],
    textPri: '#f2f4f7',
    textSec: [255, 255, 255, 162],
    textMute: [255, 255, 255, 118],
    textDim: [255, 255, 255, 70],
    focusRing: '#f2f4f7',
    amber: '#f59e0b',
    amberText: '#fcd34d',
    amberFill: [245, 158, 11, 42],
    red: '#ef4444',
    offBar: [255, 255, 255, 138],
    scrim: [0, 0, 0, 184],
};

const ALERT_PREVIEW_ROWS = [
    { key: 'tpms_low',  label: 'Preview: Tire Pressure Low (Amber)',   sev: 'amber', grp: 'Tires' },
    { key: 'tpms_crit', label: 'Preview: Tire Flat Critical (Red)',    sev: 'red',   grp: 'Tires' },
    { key: 'tpms_hot',  label: 'Preview: Tire Temp High (Amber)',      sev: 'amber', grp: 'Tires' },
    { key: 'gbx_warn',  label: 'Preview: Gearbox Oil Hot (Amber)',     sev: 'amber', grp: 'Thermals' },
    { key: 'gbx_crit',  label: 'Preview: Gearbox Temp Critical (Red)', sev: 'red',   grp: 'Thermals' },
    { key: 'oil_hot',   label: 'Preview: Engine Oil Hot (Amber)',      sev: 'amber', grp: 'Thermals' },
    { key: 'hv_hot',    label: 'Preview: HV Battery Hot (Amber)',      sev: 'amber', grp: 'Thermals' },
    { key: 'soc12',     label: 'Preview: 12V Battery Low % (Amber)',   sev: 'amber', grp: 'Electrical' },
    { key: 'v12',       label: 'Preview: 12V Voltage Critical (Red)',  sev: 'red',   grp: 'Electrical' },
    { key: 'brake_hot', label: 'Preview: Downhill Brakes Hot (Red)',   sev: 'red',   grp: 'Brakes' },
];

const HUD_NAV_PREVIEW_ROWS = [
    { key: 'nav_traffic', label: 'Preview: Traffic Jam Ahead (HUD)', sev: 'amber', grp: 'HUD' },
    { key: 'nav_uneven',  label: 'Preview: Uneven Surface (HUD)',    sev: 'amber', grp: 'HUD' },
    { key: 'nav_rough',   label: 'Preview: Rough Road (HUD)',        sev: 'amber', grp: 'HUD' },
    { key: 'nav_camera',  label: 'Preview: Speed Camera (HUD)',      sev: 'red',   grp: 'HUD' },
    { key: 'nav_curve',   label: 'Preview: Sharp Curve Ahead (HUD)', sev: 'amber', grp: 'HUD' },
];

const OPEN_SOURCE_CREDITS = [
    {
        name: 'idrive7-apps',
        license: 'MIT',
        titleEn: 'idrive7-apps (MIT License)',
        subEn: 'readonly-diag, dids, diag, condition & HUD nav · cauliflowermossgrape',
    },
    {
        name: 'cluster-render & mgu-render',
        license: 'MPL-2.0',
        titleEn: 'cluster-render & mgu-render (MPL-2.0)',
        subEn: 'Cluster/HUD overlay & CID display engine · Robert Nisipeanu / mgu-store',
    },
    {
        name: 'Noto Sans & Noto Sans CJK',
        license: 'SIL OFL 1.1',
        titleEn: 'Noto Sans & Noto Sans CJK (SIL OFL 1.1)',
        subEn: 'Bundled Latin & CJK font packs · Google',
    },
];

const WIDGET_META = {
    media:       { setting: 'widgetMedia',       shortDef: 'Media',       titleKey: 'widget.media.label',       titleDef: 'Media Playback',     subKey: 'cid.wsub.media',       subDef: 'Album art & track progress' },
    efficiency:  { setting: 'widgetEfficiency',  shortDef: 'Efficiency',  titleKey: 'widget.efficiency.label',  titleDef: 'Efficiency & Trip',  subKey: 'cid.wsub.efficiency',  subDef: 'Live gauge & trip averages' },
    performance: { setting: 'widgetPerformance', shortDef: 'Performance', titleKey: 'widget.performance.label', titleDef: 'Performance & Gear', subKey: 'cid.wsub.performance', subDef: 'Power, boost & gearbox' },
    health:      { setting: 'widgetHealth',      shortDef: 'Health',      titleKey: 'widget.health.label',      titleDef: 'Vehicle Health',     subKey: 'cid.wsub.health',      subDef: 'Tires, temps & 12V battery' },
};

const CAL_CURVES = ['outer', 'inner', 'top', 'handleBottom', 'bottom'];
const CAL_CURVE_LABELS = {
    outer: 'Outer Right',
    inner: 'Inner Left',
    top: 'Top & Handle',
    handleBottom: 'Handle Bottom',
    bottom: 'Bottom Edge',
};
const CAL_STEPS = [1, 2, 5, 15];

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function pointInRect(x, y, r) {
    return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

function fmtSignedPx(n) {
    const v = Math.round(Number(n) || 0);
    return (v > 0 ? '+' : '') + v + ' px';
}

function fmtTempThresh(c, units) {
    const num = Number(c);
    if (!isFinite(num)) return '--';
    if (units && units.tempUnit === 'F') return Math.round((num * 9) / 5 + 32) + '°F';
    return Math.round(num) + '°C';
}

function stripPreviewPrefix(label) {
    return String(label || '').replace(/^(Preview|Prueba|预览)\s*[:：]\s*/i, '');
}

class CidUi {
    constructor(opts) {
        opts = opts || {};
        this.settings = opts.settings;
        this.spec = opts.spec || {};
        this.log = opts.log || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
        this.getModel = opts.getModel || (() => ({ telemetry: {}, units: { system: 'us', tempUnit: 'F' }, profile: { vehicleType: 'phev', mode: 'ev', alerts: [] } }));
        this.getLang = opts.getLang || (() => 'en');
        this.getDiagGroups = opts.getDiagGroups || (() => []);
        this.getCalState = opts.getCalState || (() => ({ curve: 'outer', pointIdx: 0, step: 5, saved: false, x: 1445, y: 108, count: 8, bottomY: 620, path: '' }));
        this.getServiceStatus = typeof opts.getServiceStatus === 'function' ? opts.getServiceStatus : (() => 'connected');
        this.actions = opts.actions || {};
        this.appVersion = (this.spec && this.spec.version) || opts.version || '0.0.0';

        this.w = opts.width || W;
        this.h = opts.height || H;
        this.mode = null;           // null | 'embed' | 'layer'
        this.canvas = null;         // Allocated lazily ONLY for offline renderToCanvas() previews/tests
        this._atlasCache = new GpuAtlasCache();
        this._rec = new GpuRecorder(this.w, this.h, this._atlasCache);
        this.gpu = opts.gpu || new MguRenderClient('cluster_metrics', this.log, {
            socket: opts.socket,
            mode: null,
        });

        // Navigation & UI state
        this.view = null;           // null (Home Hub) | 'cluster' | 'hud' | 'alerts' | 'system' | 'diag'
        this.clusterSub = 'widgets'; // 'widgets' | 'readouts' | 'style' | 'cal'
        this.alertsSub = 'monitors'; // 'monitors' | 'previews'
        this.picker = null;          // { key, title, opts: [[val, label], ...] }
        this.creditsOpen = false;
        this.logExportOpen = false;
        this.confirmModal = null;    // { title, body, dontShowLabel, dontShowAgain, confirmLabel, onConfirm }
        this.diagModal = null;       // { group, title, detail }
        this.editingSlider = null;   // { key, min, max, step } while CCU rotary edit mode is active
        this._gearWarnSessionAck = false;
        this.toastText = null;
        this.toastTimer = null;

        // Scroll & hit targets
        this.detailScroll = 0;
        this.detailMaxScroll = 0;
        this.drawerScroll = 0;
        this.drawerMaxScroll = 0;
        this.scrollBox = null;       // { x, y, w, h, target: 'detail' | 'drawer' }
        this.hits = [];              // { x, y, w, h, id, focusable, clip, action, slider }
        this.focusIdx = -1;
        this._preOverlayFocusIdx = -1;
        this._pendingFocusKey = null;
        this.ccuActive = false;

        // Touch drag state
        this._touch = null;
        this._ccuState = { knob: null, press: 0, tilt: 0 };

        // Visibility & lifecycle
        this.hostVisible = false;
        this.shown = false;
        this.closedByOutsideTouch = false;
        this._closedReshowTimer = null;
        this.frontAllowed = true;
        this._dirty = true;
        this._gpuReady = false;
        this._aliveTimer = null;
        this._refreshTimer = null;
        this._lastTxMs = 0;
        this._frameSeq = 0;
        this._lastFrameHash = 0;
        this._lastFrameLen = -1;
        this._lastLiveRedrawMs = 0;
        this._started = false;
        this._lastDriveMode = 'comfort';
        this._lastLang = null;
        this._lastVehicleType = null;
        this._lastHudAvailable = true;
        this._lastHostDepth = 1;

        // Async optimistic setting commits + trailing slider debounce so CID GPU UI responds
        // immediately instead of blocking behind disk persistence, RHMI sync, and Cluster/HUD repaints.
        this.asyncCommit = typeof opts.asyncCommit === 'boolean' ? opts.asyncCommit : null;
        this.sliderDebounceMs = typeof opts.sliderDebounceMs === 'number'
            ? opts.sliderDebounceMs
            : SLIDER_COMMIT_DEBOUNCE_MS;
        this._pendingSettings = Object.create(null);
        this._commitTimers = Object.create(null);
        this._committingSelf = false;

        this._bindGpuEvents();
    }

    _accent(model) {
        const dm = model && model.telemetry && model.telemetry.driveMode;
        if (dm === 'sport') return ACCENTS.sport;
        if (dm === 'eco') return ACCENTS.eco;
        return ACCENTS.comfort;
    }

    _pickMode(info) {
        if (!this.gpu || !this.gpu.ready || !this.gpu.native || !info) return null;
        if (!(info.touch || info.controller)) return null;
        const modes = Array.isArray(info.modes) ? info.modes : [];
        const allowEmbed = this.actions.hasEmbedHost !== false;
        if (allowEmbed && modes.indexOf('embed') >= 0 && info.embedBox && info.embedBox.w > 0 && info.embedBox.h > 0) {
            return 'embed';
        }
        if (modes.length === 0 || modes.indexOf('layer') >= 0) {
            return 'layer';
        }
        return null;
    }

    _canUseGpu() {
        return Boolean(this._pickMode(this.gpu && this.gpu.info));
    }

    _setMode(nextMode) {
        if (nextMode === this.mode) return;
        this.mode = nextMode;
        if (this.actions.onModeChange) {
            try { this.actions.onModeChange(nextMode); } catch (e) { /* ignore */ }
        }
    }

    _bindGpuEvents() {
        const gpu = this.gpu;
        if (!gpu || !gpu.on) return;
        gpu.on('ready', (screen, info) => {
            const mode = this._pickMode(info);
            if (!mode) {
                if (this.log && this.log.info) this.log.info('cid_ui: mgu-render lacks pixmap/input caps; keeping RHMI fallback');
                this._setMode(null);
                return;
            }
            const sw = (screen && screen.w) || 1920;
            const sh = (screen && screen.h) || 720;
            const maxSide = Math.max(512, (info && info.pixmapSide) || 2048);
            let placeBox;
            if (mode === 'embed') {
                const eb = info.embedBox;
                placeBox = { x: eb.x, y: eb.y, w: eb.w, h: eb.h };
            } else {
                const aa = (info && info.appArea && info.appArea.w > 0 && info.appArea.h > 0)
                    ? info.appArea
                    : { x: 108, y: 82, w: Math.max(1, sw - 108), h: Math.max(1, sh - 82) };
                // Fill all the way to screen right/bottom edges in layer mode so no underlying RHMI scrollbar/edge peeks out
                const fullW = Math.min(maxSide, Math.max(aa.w, sw - aa.x));
                const fullH = Math.min(maxSide, Math.max(aa.h, sh - aa.y));
                placeBox = { x: aa.x, y: aa.y, w: fullW, h: fullH };
            }
            // Exact 1:1 native canvas size (scale=1, ox=0, oy=0) for zero letterboxing and crisp hairlines
            let logicalW = placeBox.w;
            let logicalH = placeBox.h;
            let scale = 1;
            if (logicalW > maxSide || logicalH > maxSide) {
                const down = Math.min(maxSide / logicalW, maxSide / logicalH);
                logicalW = Math.max(1, Math.round(logicalW * down));
                logicalH = Math.max(1, Math.round(logicalH * down));
                scale = placeBox.w / logicalW;
            }
            if (logicalW !== this.w || logicalH !== this.h) {
                this.w = logicalW;
                this.h = logicalH;
                this.canvas = null;
                this._rec.resize(this.w, this.h);
            }

            this._atlasCache.reset();
            this._lastFrameHash = 0;
            this._lastFrameLen = -1;
            gpu.mode(mode);
            gpu.place({ x: placeBox.x, y: placeBox.y, w: placeBox.w, h: placeBox.h, scale, ox: 0, oy: 0 });
            if (typeof gpu.fps === 'function') gpu.fps(60);
            gpu.claim([]);
            this._gpuReady = true;
            this._dirty = true;
            gpu.waiting = false;

            if (this.log && this.log.info) {
                this.log.info('cid_ui: mgu-render/1 GPU ready mode=' + mode + ' box=' + placeBox.x + ',' + placeBox.y +
                    ' ' + placeBox.w + 'x' + placeBox.h + ' logical=' + this.w + 'x' + this.h +
                    ' scale=' + scale.toFixed(3) + ' touch=' + (info.touch ? 1 : 0) + ' ccu=' + (info.controller ? 1 : 0));
            }
            this._setMode(mode);
            this._syncVisibility();
        });

        gpu.on('tick', () => {
            if (this.shown && this._dirty) {
                this.flush(true);
            }
        });

        gpu.on('state', (st) => {
            if (!st) return;
            this.frontAllowed = st.front !== false;
            if (this.mode === 'layer') {
                if (!this.frontAllowed && this.shown) {
                    this._hideNow();
                } else if (this.frontAllowed && this.hostVisible && !this.closedByOutsideTouch) {
                    this._syncVisibility();
                }
            }
        });

        gpu.on('closed', () => {
            // Layer mode only: user touched outside claims (top bar / back column / edge).
            // Briefly hide so genuine Back/Home presses close cleanly, then auto-reshow if host state is still open!
            this.closedByOutsideTouch = true;
            this._hideNow();
            if (this._closedReshowTimer) clearTimeout(this._closedReshowTimer);
            this._closedReshowTimer = setTimeout(() => {
                this._closedReshowTimer = null;
                this.closedByOutsideTouch = false;
                this._syncVisibility();
            }, CLOSED_RESHOW_MS);
            if (this._closedReshowTimer.unref) this._closedReshowTimer.unref();
        });

        gpu.on('close', () => {
            this._gpuReady = false;
            this._atlasCache.reset();
            this._hideNow();
            this._setMode(null);
        });

        gpu.on('touch', (phase, x, y) => {
            if (!this.shown) return;
            this.handleTouch(phase, x, y);
        });

        gpu.on('ccu', (ev) => {
            if (!this.shown) return;
            this.handleCcu(ev);
        });
    }

    start() {
        if (this._started) return;
        this._started = true;
        if (this.gpu && typeof this.gpu.connect === 'function') {
            this.gpu.connect();
        }
    }

    stop() {
        this._closeLogExportIfOpen();
        this._hideNow();
        if (this._closedReshowTimer) { clearTimeout(this._closedReshowTimer); this._closedReshowTimer = null; }
        if (this.toastTimer) { clearTimeout(this.toastTimer); this.toastTimer = null; }
        this.canvas = null;
        this._atlasCache.reset();
        if (this.gpu && typeof this.gpu.close === 'function') {
            this.gpu.close();
        }
        this._setMode(null);
        this._started = false;
    }

    setHostVisible(on) {
        on = !!on;
        if (on && this.hostVisible && this.shown && !this.closedByOutsideTouch && this.gpu && this.gpu.visible) {
            return;
        }
        this.hostVisible = on;
        if (on) {
            if (this._closedReshowTimer) { clearTimeout(this._closedReshowTimer); this._closedReshowTimer = null; }
            this.closedByOutsideTouch = false;
            this._syncVisibility();
        } else {
            this._hideNow();
        }
    }

    isActive() {
        return this.shown;
    }

    _isHudAvailable(model, settingsObj) {
        const s = settingsObj || this._effectiveSettings();
        if (s && s.forceHud === true) return true;
        const m = model || (this.getModel ? this.getModel() : null);
        if (m && m.profile && m.profile.hasHud === false) return false;
        return true;
    }

    onModelTick(model) {
        if (!this.shown) return;
        const lang = this.getLang(model);
        const dm = (model && model.telemetry && model.telemetry.driveMode) || 'comfort';
        const vt = this._vehicleType(model);
        const hudAvail = this._isHudAvailable(model);
        if (dm !== this._lastDriveMode || lang !== this._lastLang || vt !== this._lastVehicleType || hudAvail !== this._lastHudAvailable) {
            this._lastDriveMode = dm;
            this._lastLang = lang;
            this._lastVehicleType = vt;
            this._lastHudAvailable = hudAvail;
            this.requestRedraw(false);
            return;
        }
        const needsDynamic = this.view === 'diag'
            || (this.view === 'alerts' && this.alertsSub === 'previews' && model && model.alertPreviewRemSec > 0)
            || (this.view === null && model && model.alertPreviewRemSec > 0)
            || (this.view === 'cluster' && this.clusterSub === 'cal');
        if (needsDynamic) {
            const now = Date.now();
            if (now - this._lastLiveRedrawMs >= LIVE_THROTTLE_MS) {
                this._lastLiveRedrawMs = now;
                this.requestRedraw(false);
            }
        }
    }

    onSettingsChanged() {
        if (!this.shown) return;
        if (this._committingSelf) return;
        this.requestRedraw(true);
    }

    onServiceStatusChanged() {
        if (!this.shown) return;
        this.requestRedraw(true);
    }

    currentUiMode() {
        if (this.view === 'diag') return 'diag';
        if (this.view === 'cluster' && this.clusterSub === 'cal') return 'cal';
        return 'hub';
    }

    _notifyUiMode() {
        if (this.shown && this.actions && typeof this.actions.onUiModeChange === 'function') {
            try { this.actions.onUiModeChange(this.currentUiMode()); } catch (e) { /* ignore */ }
        }
    }

    _syncVisibility() {
        const frontOk = this.mode === 'embed' ? true : this.frontAllowed;
        if (!this.hostVisible || this.closedByOutsideTouch || !frontOk || !this.mode || !this._gpuReady) {
            this._hideNow();
            return;
        }
        const wasShown = this.shown;
        this.shown = true;
        if (!wasShown || !this.gpu.visible) {
            this.gpu.waiting = false;
        }
        this._dirty = true;
        this.flush(true);
        if (!wasShown || !this.gpu.visible) {
            this.gpu.claim([{ x: 0, y: 0, w: this.w, h: this.h }]);
            this.gpu.show(true);
            if (this.gpu.info && this.gpu.info.controller) {
                this.gpu.grab(true);
            }
            this._lastTxMs = Date.now();
            this._startTimers();
            if (!wasShown && this.actions.onCidVisibility) this.actions.onCidVisibility(true, this.view === 'diag', this.currentUiMode());
        }
    }

    _hideNow() {
        const wasShown = this.shown;
        this.shown = false;
        this._dirty = false;
        this._touch = null;
        this.hits = [];
        this.focusIdx = -1;
        this.editingSlider = null;
        this._flushAllPendingSettings();
        this._stopTimers();
        this._lastFrameHash = 0;
        this._lastFrameLen = -1;
        if (this._rec) this._rec.release();
        if (this.clusterSub === 'cal') {
            this.clusterSub = 'style';
            if (this.actions.setCalActive) this.actions.setCalActive(false);
        }
        if (this.actions.clearPositionGuide) this.actions.clearPositionGuide();
        this._closeLogExportIfOpen();
        if (this.gpu && this.gpu.ready && this.gpu.native) {
            this.gpu.claim([]);
            this.gpu.grab(false);
            this.gpu.show(false);
        }
        if (wasShown && this.actions.onCidVisibility) {
            this.actions.onCidVisibility(false, false, 'off');
        }
    }

    _startTimers() {
        this._stopTimers();
        // Keepalive every 1s so mgu-render never triggers its 3s silence watchdog;
        // also flushes any frame still waiting if a compositor TICK was missed.
        this._aliveTimer = setInterval(() => {
            if (!this.shown || !this.gpu || !this.gpu.ready) return;
            if (Date.now() - this._lastTxMs >= 900) {
                if (this._dirty) {
                    this.flush(true);
                } else {
                    this.gpu.alive();
                    this._lastTxMs = Date.now();
                }
            }
        }, 1000);
        if (this._aliveTimer.unref) this._aliveTimer.unref();

        // 1 Hz timer for Diagnostics / alert preview / probe countdown
        this._refreshTimer = setInterval(() => {
            if (!this.shown) return;
            const model = this.getModel();
            if (this.view === 'diag' || (model && model.alertPreviewRemSec > 0) ||
                (model && model.telemetry && model.telemetry.probeRemainingSec > 0)) {
                this.requestRedraw(false);
            }
        }, 1000);
        if (this._refreshTimer.unref) this._refreshTimer.unref();
    }

    _stopTimers() {
        if (this._aliveTimer) { clearInterval(this._aliveTimer); this._aliveTimer = null; }
        if (this._refreshTimer) { clearInterval(this._refreshTimer); this._refreshTimer = null; }
    }

    _ackInput() {
        // Re-send CLAIM (28 bytes, zero redraw) when an input did not trigger a redraw so mgu-render's
        // 4-input unanswered safety watchdog never treats a no-op tap or boundary scroll as hung!
        if (this.shown && this.gpu && this.gpu.ready && this.gpu.native && this._gpuReady) {
            if (typeof this.gpu.ackInput === 'function') this.gpu.ackInput();
            this._lastTxMs = Date.now();
        }
    }

    _sendGpuFrame() {
        const rec = this._rec;
        rec.reset();
        this.renderToSurface(rec);
        const out = rec.finish();
        const words = out.words;
        let h = 2166136261 >>> 0;
        for (let i = 0; i < words.length; i++) {
            h = Math.imul((h ^ words[i]) >>> 0, 16777619) >>> 0;
        }
        if (!out.newAtlas && words.length === this._lastFrameLen && h === this._lastFrameHash) {
            // Identical GPU frame (e.g., slider already at min/max): skip sending a duplicate M_FRAME so
            // _ackInput() sends M_CLAIM and resets mgu-render's 4-input identical-frame deaf watchdog.
            return out;
        }
        this._lastFrameLen = words.length;
        this._lastFrameHash = h;
        if (out.newAtlas && typeof this.gpu.atlas === 'function') {
            this.gpu.atlas(out.newAtlas.id, out.newAtlas.w, out.newAtlas.h, out.newAtlas.alpha);
        }
        if (typeof this.gpu.frameWords === 'function') {
            this.gpu.frameWords(words);
        }
        this._frameSeq++;
        this._lastTxMs = Date.now();
        return out;
    }

    requestRedraw(syncHits) {
        this._dirty = true;
        if (!this.shown) {
            if (syncHits !== false && this._rec) {
                this._rec.reset();
                this.renderToSurface(this._rec);
            }
            return;
        }
        if (this.gpu && this.gpu.waiting && (Date.now() - this._lastTxMs) < TICK_FALLBACK_MS) {
            // Compositor still presenting the previous frame: coalesce onto E.TICK so socket queue stays 0!
            // For discrete view/overlay transitions (syncHits !== false), refresh hit targets immediately (~0.2ms).
            if (syncHits !== false && this._rec) {
                this._rec.reset();
                this.renderToSurface(this._rec);
            }
            return;
        }
        this.flush();
    }

    flush(force) {
        if (!this._dirty && !force) return false;
        this._dirty = false;
        if (this.shown && this.gpu && this.gpu.ready && this.gpu.native && this._gpuReady) {
            this._sendGpuFrame();
            return true;
        }
        if (this.canvas) {
            this.renderToSurface(this.canvas);
        }
        return false;
    }

    showToast(msg) {
        this.toastText = msg;
        if (this.toastTimer) clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => {
            this.toastText = null;
            this.toastTimer = null;
            this.requestRedraw();
        }, 2200);
        if (this.toastTimer.unref) this.toastTimer.unref();
        this.requestRedraw();
    }

    // ==================== NAVIGATION & SETTING MUTATORS ====================

    navDepth() {
        // Keep RHMI host depth strictly 2 levels (1 = Home Hub, 2 = Detail view).
        // Right-side option drawers and modals stay in-page at Depth 2 with zero RHMI state push,
        // eliminating screen flicker and BMW title-bar refreshes when opening/closing option panels.
        return this.view === null ? 1 : 2;
    }

    _syncHostDepth(suppressAction) {
        const next = this.navDepth();
        if (next === this._lastHostDepth) return;
        const prev = this._lastHostDepth;
        this._lastHostDepth = next;
        if (!suppressAction && this.actions && typeof this.actions.onNavDepthChange === 'function') {
            try { this.actions.onNavDepthChange(next, prev); } catch (e) { /* ignore */ }
        }
    }

    /**
     * Called when BMW's native RHMI stack pops back to targetDepth (e.g., pressing the stock
     * left-edge `<` back button or HMI Back on a detail page or drawer/modal).
     * Never emits onNavDepthChange because BMW has already popped the deeper RHMI state.
     */
    handleHostBackToDepth(targetDepth) {
        const d = Number(targetDepth) || 1;
        // Cancel any layer-mode outside-touch hide grace so the parent page shows immediately
        if (this._closedReshowTimer) {
            clearTimeout(this._closedReshowTimer);
            this._closedReshowTimer = null;
        }
        this.closedByOutsideTouch = false;

        if (d <= 1) {
            const prevDiag = this.view === 'diag';
            if (this.clusterSub === 'cal') {
                this.clusterSub = 'style';
                if (this.actions.setCalActive) this.actions.setCalActive(false);
            }
            this._exitSliderEdit();
            const hadLogExport = this.logExportOpen;
            this._closeLogExportIfOpen();
            const changed = this.view !== null || Boolean(this.picker || this.creditsOpen || hadLogExport || this.confirmModal || this.diagModal);
            this.view = null;
            this.picker = null;
            this.creditsOpen = false;
            this.confirmModal = null;
            this.diagModal = null;
            this.detailScroll = 0;
            this.drawerScroll = 0;
            this.focusIdx = -1;
            this._pendingFocusKey = null;
            this._lastHostDepth = 1;
            if (prevDiag && this.actions.onDiagVisible) {
                this.actions.onDiagVisible(false);
            }
            this._notifyUiMode();
            if (changed) this.requestRedraw();
            this._syncVisibility();
            return changed;
        }
        if (d === 2) {
            this._exitSliderEdit();
            const hadLogExport = this.logExportOpen;
            this._closeLogExportIfOpen();
            const hadOverlay = Boolean(this.picker || this.creditsOpen || hadLogExport || this.confirmModal || this.diagModal);
            this.picker = null;
            this.creditsOpen = false;
            this.confirmModal = null;
            this.diagModal = null;
            this.drawerScroll = 0;
            this.focusIdx = -1;
            this._lastHostDepth = this.navDepth();
            if (hadOverlay) this.requestRedraw();
            this._syncVisibility();
            return hadOverlay;
        }
        return false;
    }

    openView(v) {
        const prevDiag = this.view === 'diag';
        if (this.clusterSub === 'cal' && v !== 'cluster') {
            this.clusterSub = 'style';
            if (this.actions.setCalActive) this.actions.setCalActive(false);
        }
        this.view = v;
        if (this.actions.clearPositionGuide) this.actions.clearPositionGuide();
        this.picker = null;
        this.creditsOpen = false;
        this._closeLogExportIfOpen();
        this.confirmModal = null;
        this.diagModal = null;
        this._exitSliderEdit();
        this.detailScroll = 0;
        this.focusIdx = -1;
        this._pendingFocusKey = null;
        const nowDiag = this.view === 'diag';
        if (prevDiag !== nowDiag && this.actions.onDiagVisible) {
            this.actions.onDiagVisible(nowDiag);
        }
        this._notifyUiMode();
        this._syncHostDepth(false);
        this.requestRedraw();
    }

    goHome() {
        this.openView(null);
    }

    setClusterSub(sub) {
        const wasCal = this.clusterSub === 'cal';
        this.clusterSub = sub;
        if (this.actions.clearPositionGuide) this.actions.clearPositionGuide();
        this._exitSliderEdit();
        this.detailScroll = 0;
        if (sub === 'cal') {
            this._pendingFocusKey = null;
            this.focusIdx = -1;
        } else {
            this._pendingFocusKey = 'subtab:' + sub;
        }
        if (wasCal !== (sub === 'cal') && this.actions.setCalActive) {
            this.actions.setCalActive(sub === 'cal');
        }
        this._notifyUiMode();
        this.requestRedraw();
    }

    setAlertsSub(sub) {
        this.alertsSub = sub;
        this._exitSliderEdit();
        this.detailScroll = 0;
        this._pendingFocusKey = 'subtab:' + sub;
        this.requestRedraw();
    }

    _hasOverlay() {
        return Boolean(this.picker || this.creditsOpen || this.logExportOpen || this.confirmModal || this.diagModal);
    }

    _closeLogExportIfOpen() {
        if (!this.logExportOpen) return;
        this.logExportOpen = false;
        if (this.actions && typeof this.actions.closeLogExport === 'function') {
            try { this.actions.closeLogExport(); } catch (e) { /* ignore */ }
        }
    }

    openLogExport() {
        this._savePreOverlayFocus();
        this.logExportOpen = true;
        this.picker = null;
        this.creditsOpen = false;
        this.confirmModal = null;
        this.diagModal = null;
        this._exitSliderEdit();
        this.drawerScroll = 0;
        this.focusIdx = -1;
        if (this.actions && typeof this.actions.openLogExport === 'function') {
            try { this.actions.openLogExport(); } catch (e) { /* ignore */ }
        }
        this.requestRedraw();
    }

    onLogExportState() {
        if (this.logExportOpen) {
            this.requestRedraw();
        }
    }

    _savePreOverlayFocus() {
        if (!this._hasOverlay() && this.focusIdx >= 0) {
            this._preOverlayFocusIdx = this.focusIdx;
        }
    }

    _restorePreOverlayFocus() {
        const prev = this._preOverlayFocusIdx;
        this._preOverlayFocusIdx = -1;
        this.focusIdx = prev >= 0 ? prev : -1;
    }

    openPicker(key, title, desc) {
        const model = this.getModel();
        const s = this._effectiveSettings();
        const lang = this.getLang(model);
        const vt = this._vehicleType(model, s);
        const opts = this._settingChoices(key, lang, vt);
        this._savePreOverlayFocus();
        this.picker = { key, title, opts, desc: desc || '', vt };
        this.creditsOpen = false;
        this.confirmModal = null;
        this.diagModal = null;
        this._exitSliderEdit();
        this.drawerScroll = 0;
        this.focusIdx = -1;
        this.requestRedraw();
    }

    _isGearDigitUnlocked() {
        return Boolean(this._gearWarnSessionAck || this._getSetting('gearDigitWarnAck') === true);
    }

    openGearDigitWarning(langArg) {
        const lang = langArg || this.getLang();
        this._savePreOverlayFocus();
        this.picker = null;
        this.creditsOpen = false;
        this.diagModal = null;
        this._exitSliderEdit();
        this.confirmModal = {
            title: tr(lang, 'cid.warn.gearTitle', 'Gear Position Notice'),
            body: tr(
                lang,
                'cid.warn.gearBody1',
                'On some BMW clusters (such as plug-in hybrids), moving the gear number left of 1461 px can trigger a black safety box over the right gauge.'
            ) + '\n\n' + tr(
                lang,
                'cid.warn.gearBody2',
                'If a black box appears, move this slider back to 1461 px (or switch gear display off Next to D), then shift to Park (P) and back to Drive (D) to clear it.'
            ),
            dontShowLabel: tr(lang, 'cid.warn.dontShow', 'Do not show this warning again'),
            dontShowAgain: true,
            confirmLabel: tr(lang, 'cid.warn.confirm', 'I Understand, Unlock'),
            cancelLabel: tr(lang, 'cid.act.cancel', 'Cancel'),
            onConfirm: (persist) => {
                this._gearWarnSessionAck = true;
                if (persist) {
                    this._setSetting('gearDigitWarnAck', true, { noRedraw: true });
                }
            },
        };
        this.focusIdx = -1;
        this.requestRedraw();
    }

    openDiagDetail(group, title, detail) {
        this._savePreOverlayFocus();
        this.picker = null;
        this.creditsOpen = false;
        this.confirmModal = null;
        this._exitSliderEdit();
        this.diagModal = {
            group: String(group || ''),
            title: String(title || ''),
            detail: String(detail == null ? '--' : detail),
        };
        this.focusIdx = -1;
        this.requestRedraw();
    }

    _exitSliderEdit() {
        if (!this.editingSlider) return false;
        const key = this.editingSlider.key;
        this.editingSlider = null;
        this._flushPendingSoon(key);
        return true;
    }

    _toggleSliderEdit(key, min, max, step) {
        if (this.editingSlider && this.editingSlider.key === key) {
            this._exitSliderEdit();
        } else {
            this._exitSliderEdit();
            this.editingSlider = { key, min, max, step };
        }
        this.requestRedraw();
    }

    closeOverlay() {
        if (this._exitSliderEdit()) {
            this.requestRedraw();
            return true;
        }
        if (this.diagModal) {
            this.diagModal = null;
            this._restorePreOverlayFocus();
            this.requestRedraw();
            return true;
        }
        if (this.confirmModal) {
            this.confirmModal = null;
            this._restorePreOverlayFocus();
            this.requestRedraw();
            return true;
        }
        if (this.picker) {
            this.picker = null;
            this.drawerScroll = 0;
            this._restorePreOverlayFocus();
            this.requestRedraw();
            return true;
        }
        if (this.creditsOpen) {
            this.creditsOpen = false;
            this.drawerScroll = 0;
            this._restorePreOverlayFocus();
            this.requestRedraw();
            return true;
        }
        if (this.logExportOpen) {
            this._closeLogExportIfOpen();
            this.drawerScroll = 0;
            this._restorePreOverlayFocus();
            this.requestRedraw();
            return true;
        }
        return false;
    }

    openCredits() {
        this._savePreOverlayFocus();
        this.creditsOpen = true;
        this._closeLogExportIfOpen();
        this.picker = null;
        this.confirmModal = null;
        this.diagModal = null;
        this._exitSliderEdit();
        this.drawerScroll = 0;
        this.focusIdx = -1;
        this.requestRedraw();
    }

    _useAsyncCommit() {
        if (typeof this.asyncCommit === 'boolean') return this.asyncCommit;
        return Boolean(this.shown && this.gpu && this.gpu.ready && this.gpu.native && this._gpuReady);
    }

    _hasPending(key) {
        return Object.prototype.hasOwnProperty.call(this._pendingSettings, key);
    }

    _getSetting(key) {
        if (this._hasPending(key)) return this._pendingSettings[key];
        return this.settings && typeof this.settings.get === 'function' ? this.settings.get(key) : undefined;
    }

    _effectiveSettings() {
        const base = (this.settings && this.settings.values) || {};
        const keys = Object.keys(this._pendingSettings);
        if (!keys.length) return base;
        const merged = Object.assign({}, base);
        for (let i = 0; i < keys.length; i++) {
            merged[keys[i]] = this._pendingSettings[keys[i]];
        }
        return merged;
    }

    _clearCommitTimer(key) {
        const t = this._commitTimers[key];
        if (t) {
            clearTimeout(t);
            delete this._commitTimers[key];
        }
    }

    _commitSettingNow(key, val) {
        if (!this.settings || typeof this.settings.set !== 'function') return;
        const needsDerivedRedraw = Boolean(MODEL_DERIVED_KEYS[key]);
        const prevCommitting = this._committingSelf;
        if (!needsDerivedRedraw) this._committingSelf = true;
        try {
            this.settings.set(key, val, 'user');
        } finally {
            this._committingSelf = prevCommitting;
        }
    }

    _flushPendingSetting(key) {
        this._clearCommitTimer(key);
        if (!this._hasPending(key)) return false;
        const val = this._pendingSettings[key];
        delete this._pendingSettings[key];
        this._commitSettingNow(key, val);
        return true;
    }

    _flushPendingSoon(key) {
        if (!this._hasPending(key)) return false;
        if (!this._useAsyncCommit()) {
            return this._flushPendingSetting(key);
        }
        this._clearCommitTimer(key);
        const t = setTimeout(() => {
            this._flushPendingSetting(key);
        }, 0);
        if (t.unref) t.unref();
        this._commitTimers[key] = t;
        return true;
    }

    _flushAllPendingSettings() {
        const keys = Object.keys(this._pendingSettings);
        for (let i = 0; i < keys.length; i++) {
            this._flushPendingSetting(keys[i]);
        }
        const timerKeys = Object.keys(this._commitTimers);
        for (let i = 0; i < timerKeys.length; i++) {
            this._clearCommitTimer(timerKeys[i]);
        }
    }

    _setSetting(key, val, opts) {
        if (this._getSetting(key) === val) {
            return false;
        }
        const delayMs = opts && typeof opts.debounceMs === 'number' ? opts.debounceMs : 0;
        const noRedraw = Boolean(opts && opts.noRedraw);
        if (!this._useAsyncCommit()) {
            this._clearCommitTimer(key);
            delete this._pendingSettings[key];
            this._commitSettingNow(key, val);
            if (!noRedraw) this.requestRedraw();
            return true;
        }
        this._pendingSettings[key] = val;
        this._clearCommitTimer(key);
        if (!noRedraw) this.requestRedraw(delayMs === 0);
        const t = setTimeout(() => {
            this._flushPendingSetting(key);
        }, delayMs);
        if (t.unref) t.unref();
        this._commitTimers[key] = t;
        return true;
    }

    _toggleSetting(key) {
        if (!this.settings) return;
        this._setSetting(key, !this._getSetting(key));
    }

    _stepSetting(key, delta, min, max, opts) {
        if (!this.settings) return;
        const cur = Number(this._getSetting(key));
        const base = isFinite(cur) ? cur : 0;
        const next = clamp(Math.round(base + delta), min, max);
        this._setSetting(key, next, opts);
    }

    _vehicleType(model, s) {
        const effS = s || this._effectiveSettings();
        const mod = model || (typeof this.getModel === 'function' ? this.getModel() : null);
        return resolveEffectiveVehicleType(effS, mod);
    }

    _vehicleOpts(model, s) {
        const effS = s || this._effectiveSettings();
        const mod = model || (typeof this.getModel === 'function' ? this.getModel() : null);
        return { manualGearbox: isManualGearbox(effS, mod) };
    }

    _settingChoices(key, lang, vtArg) {
        const item = this.settings && typeof this.settings.item === 'function' ? this.settings.item(key) : null;
        if (item && Array.isArray(item.options)) {
            const vt = vtArg || this._vehicleType();
            const filtered = filterOptionsForVehicle(key, item.options, vt);
            return filtered.map((o) => {
                const val = Array.isArray(o) ? o[0] : o.value;
                const rawLbl = Array.isArray(o) ? o[1] : o.label;
                const baseLbl = trRhmi(lang, rawLbl);
                return [val, optionLabelForVehicle(key, val, baseLbl, vt, lang, tr, trRhmi)];
            });
        }
        return [];
    }

    _settingOptionLabel(key, val, lang, vtArg) {
        const vt = vtArg || this._vehicleType();
        const effVal = resolveEffectiveOption(key, val, vt);
        const opts = this._settingChoices(key, lang, vt);
        for (let i = 0; i < opts.length; i++) {
            if (opts[i][0] === effVal) return opts[i][1];
        }
        return String(effVal == null ? '' : effVal);
    }

    _vehicleDisplayLabel(model, s, lang) {
        const pref = (s && s.vehicle) || 'auto';
        if (pref !== 'auto') {
            return this._settingOptionLabel('vehicle', pref, lang);
        }
        const prof = model && model.profile;
        const vt = prof && prof.vehicleType;
        const detName = vt === 'bev'
            ? tr(lang, 'cid.veh.bev', 'Pure Electric')
            : (vt === 'ice'
                ? tr(lang, 'cid.veh.ice', 'Gas / Diesel')
                : (vt === 'phev' ? tr(lang, 'cid.veh.phev', 'Plug-in Hybrid') : ''));
        if (!detName) return this._settingOptionLabel('vehicle', 'auto', lang);
        const ch = prof && prof.chassis ? (' · ' + prof.chassis) : '';
        return trRhmi(lang, 'Auto') + ' (' + detName + ch + ')';
    }

    // ==================== TOUCH & ROTARY CONTROLLER INPUT ====================

    handleTouch(phase, x, y) {
        this.ccuActive = false;
        this._pendingFocusKey = null;
        if (phase === 'down') {
            if (this._exitSliderEdit()) {
                this.requestRedraw(false);
            }
            this._touch = {
                startX: x,
                startY: y,
                lastY: y,
                dragged: false,
                sliderHit: this._findSliderHit(x, y),
                scrollTarget: this._findScrollTarget(x, y),
                startScroll: 0,
            };
            if (this._touch.scrollTarget === 'drawer') this._touch.startScroll = this.drawerScroll;
            else if (this._touch.scrollTarget === 'detail') this._touch.startScroll = this.detailScroll;
            if (this._touch.sliderHit) {
                this._applySliderTouch(this._touch.sliderHit, x);
            }
            return;
        }
        if (phase === 'move') {
            if (!this._touch) return;
            if (this._touch.sliderHit) {
                this._applySliderTouch(this._touch.sliderHit, x);
                return;
            }
            const dy = y - this._touch.startY;
            if (Math.abs(dy) > 14 && this._touch.scrollTarget) {
                this._touch.dragged = true;
            }
            if (this._touch.dragged && this._touch.scrollTarget) {
                const next = Math.round(this._touch.startScroll - dy);
                let moved = false;
                if (this._touch.scrollTarget === 'drawer') {
                    const clamped = clamp(next, 0, this.drawerMaxScroll);
                    if (clamped !== this.drawerScroll) {
                        this.drawerScroll = clamped;
                        moved = true;
                    }
                } else {
                    const clamped = clamp(next, 0, this.detailMaxScroll);
                    if (clamped !== this.detailScroll) {
                        this.detailScroll = clamped;
                        moved = true;
                    }
                }
                if (moved) this.requestRedraw(false);
            }
            this._touch.lastY = y;
            return;
        }
        if (phase === 'up') {
            const t = this._touch;
            this._touch = null;
            const prevSeq = this._frameSeq;
            if (t && t.sliderHit && t.sliderHit.slider) {
                this._flushPendingSoon(t.sliderHit.slider.key);
            } else if (t && t.dragged) {
                if (this._dirty) this.requestRedraw(true);
            } else if (t && !t.sliderHit && !t.dragged) {
                this._activateAt(x, y);
            }
            if (this._frameSeq === prevSeq) this._ackInput();
            return;
        }
        if (phase === 'cancel') {
            const t = this._touch;
            this._touch = null;
            if (t && t.sliderHit && t.sliderHit.slider) {
                this._flushPendingSoon(t.sliderHit.slider.key);
            }
        }
    }

    _findScrollTarget(x, y) {
        if (this.confirmModal || this.diagModal) return null;
        if (this.picker && x >= this.w - DRAWER_W && y >= 94) return 'drawer';
        if ((this.creditsOpen || this.logExportOpen) && x >= this.w - CREDITS_W && y >= 94) return 'drawer';
        if (!this.picker && !this.creditsOpen && !this.logExportOpen && this.scrollBox && pointInRect(x, y, this.scrollBox)) {
            return this.scrollBox.target;
        }
        return null;
    }

    _findSliderHit(x, y) {
        if (this.picker || this.creditsOpen || this.logExportOpen || this.confirmModal || this.diagModal) return null;
        for (let i = this.hits.length - 1; i >= 0; i--) {
            const h = this.hits[i];
            if (!h.slider) continue;
            if (h.clip && !pointInRect(x, y, h.clip)) continue;
            if (pointInRect(x, y, h)) return h;
        }
        return null;
    }

    _applySliderTouch(hit, x) {
        const sl = hit.slider;
        const frac = clamp((x - sl.trackX) / Math.max(1, sl.trackW), 0, 1);
        const raw = sl.min + frac * (sl.max - sl.min);
        const stepped = sl.min + Math.round((raw - sl.min) / sl.step) * sl.step;
        const next = clamp(stepped, sl.min, sl.max);
        if (this.settings && this._getSetting(sl.key) !== next) {
            this._setSetting(sl.key, next, { debounceMs: this.sliderDebounceMs });
        }
    }

    _activateAt(x, y) {
        const overlay = Boolean(this.picker || this.creditsOpen || this.confirmModal || this.diagModal);
        for (let i = this.hits.length - 1; i >= 0; i--) {
            const h = this.hits[i];
            if (overlay && !h.overlay) continue;
            if (h.clip && !pointInRect(x, y, h.clip)) continue;
            if (pointInRect(x, y, h)) {
                if (typeof h.action === 'function') h.action();
                return true;
            }
        }
        return false;
    }

    handleCcu(ev) {
        if (!ev) return;
        const prevSeq = this._frameSeq;
        const st = this._ccuState;
        const focusables = this._focusableHits();
        let changed = false;

        // Rotary wheel rotation (16-bit unsigned wrap delta)
        if (typeof ev.knob === 'number') {
            if (st.knob === null) {
                st.knob = ev.knob;
            } else if (ev.knob !== st.knob) {
                let diff = (ev.knob - st.knob) & 0xffff;
                if (diff > 0x7fff) diff -= 0x10000;
                st.knob = ev.knob;
                if (diff !== 0) {
                    this.ccuActive = true;
                    if (this.editingSlider) {
                        // Stock BMW OS7 rotary slider mode: turning the knob adjusts the slider value directly!
                        const es = this.editingSlider;
                        this._stepSetting(es.key, diff * es.step, es.min, es.max, { debounceMs: this.sliderDebounceMs });
                        changed = false; // _stepSetting already calls requestRedraw()
                    } else if (focusables.length > 0) {
                        const step = diff > 0 ? 1 : -1;
                        if (this.focusIdx < 0) {
                            this.focusIdx = this._defaultFocusIndex(focusables);
                        } else {
                            this.focusIdx = (this.focusIdx + step + focusables.length) % focusables.length;
                        }
                        this._ensureFocusedVisible(focusables[this.focusIdx]);
                        changed = true;
                    }
                }
            }
        }

        // Press rising edge
        const pressed = ev.press === 1 || ev.press === 2;
        if (pressed && !st.press) {
            this.ccuActive = true;
            if (this.editingSlider) {
                // Second click exits slider edit mode, flushes final position, and returns knob to UI navigation
                this._exitSliderEdit();
                changed = true;
            } else if (this.focusIdx >= 0 && this.focusIdx < focusables.length) {
                const target = focusables[this.focusIdx];
                if (target && typeof target.action === 'function') target.action();
                changed = false; // action already triggers redraw
            } else if (focusables.length > 0) {
                this.focusIdx = this._defaultFocusIndex(focusables);
                changed = true;
            }
        }
        st.press = pressed ? 1 : 0;

        // Tilt rising edge (West = 10/11 back; East = 4/5 forward/enter)
        const tilt = ev.tilt || 0;
        if (tilt !== 0 && st.tilt === 0) {
            this.ccuActive = true;
            if (tilt === 10 || tilt === 11) {
                // West -> Exit slider edit mode, close overlay, or go back one level
                if (this.closeOverlay()) {
                    changed = false;
                } else if (this.view === 'cluster' && this.clusterSub === 'cal') {
                    this.setClusterSub('style');
                    changed = false;
                } else if (this.view !== null) {
                    this.goHome();
                    changed = false;
                }
            } else if ((tilt === 4 || tilt === 5) && !this.editingSlider && this.focusIdx >= 0 && this.focusIdx < focusables.length) {
                const target = focusables[this.focusIdx];
                if (target && target.rail && this.view !== null && !this.picker && !this.creditsOpen && !this.confirmModal && !this.diagModal) {
                    const contentIdx = this._firstContentFocusIndex(focusables);
                    if (contentIdx >= 0) {
                        this.focusIdx = contentIdx;
                        this._ensureFocusedVisible(focusables[this.focusIdx]);
                        changed = true;
                    }
                } else if (target && typeof target.action === 'function') {
                    target.action();
                    changed = false;
                }
            }
        }
        st.tilt = tilt;

        if (changed) this.requestRedraw();
        if (this._frameSeq === prevSeq) this._ackInput();
    }

    _firstContentFocusIndex(focusables) {
        for (let i = 0; i < focusables.length; i++) {
            if (!focusables[i].rail) return i;
        }
        return -1;
    }

    _defaultFocusIndex(focusables) {
        if (!focusables || !focusables.length) return -1;
        if (this.picker || this.confirmModal || this.diagModal) {
            // Focus the currently selected choice row or primary action button
            for (let i = 0; i < focusables.length; i++) {
                if (focusables[i].selected) return i;
            }
            return (this.picker && focusables.length > 1) ? 1 : 0;
        }
        if (this.creditsOpen || this.logExportOpen) {
            for (let i = 0; i < focusables.length; i++) {
                if (focusables[i].selected) return i;
            }
            return 0;
        }
        if (this.view !== null) {
            const ci = this._firstContentFocusIndex(focusables);
            if (ci >= 0) return ci;
        }
        return 0;
    }

    _focusableHits() {
        const overlay = this._hasOverlay();
        const out = [];
        for (let i = 0; i < this.hits.length; i++) {
            const h = this.hits[i];
            if (!h.focusable) continue;
            if (overlay && !h.overlay) continue;
            if (!overlay && h.overlay) continue;
            out.push(h);
        }
        return out;
    }

    _ensureFocusedVisible(hit) {
        if (!hit || !hit.clip) return;
        const isDrawer = Boolean(hit.overlay);
        const top = hit.clip.y;
        const bot = hit.clip.y + hit.clip.h;
        if (hit.y < top + 6) {
            const delta = (top + 6) - hit.y;
            if (isDrawer) this.drawerScroll = clamp(this.drawerScroll - delta, 0, this.drawerMaxScroll);
            else this.detailScroll = clamp(this.detailScroll - delta, 0, this.detailMaxScroll);
        } else if (hit.y + hit.h > bot - 6) {
            const delta = (hit.y + hit.h) - (bot - 6);
            if (isDrawer) this.drawerScroll = clamp(this.drawerScroll + delta, 0, this.drawerMaxScroll);
            else this.detailScroll = clamp(this.detailScroll + delta, 0, this.detailMaxScroll);
        }
    }

    // ==================== DRAWING HELPERS (STOCK BMW OS7 STYLE) ====================

    _addHit(x, y, w, h, action, opts) {
        opts = opts || {};
        this.hits.push({
            x, y, w, h,
            action,
            focusable: opts.focusable !== false,
            overlay: Boolean(opts.overlay),
            rail: Boolean(opts.rail),
            selected: Boolean(opts.selected),
            clip: opts.clip || null,
            slider: opts.slider || null,
            sliderRow: opts.sliderRow || null,
            segmentBar: Boolean(opts.segmentBar),
            focusKey: opts.focusKey || null,
        });
    }

    _drawIcon(c, kind, cx, cy, col) {
        const lw = 2.0;
        if (kind === 'cluster') {
            c.arc(cx, cy, 11, 13, 0, 360, col);
            c.line(cx, cy, cx, cy - 7, lw, col);
            c.line(cx, cy, cx + 6, cy + 3, lw, col);
            c.circle(cx, cy, 2, col);
        } else if (kind === 'hud') {
            c.polyline([
                [cx - 13, cy + 7],
                [cx - 9, cy - 7],
                [cx + 9, cy - 7],
                [cx + 13, cy + 7],
                [cx - 13, cy + 7],
            ], lw, col);
            c.line(cx - 6, cy + 1, cx + 6, cy + 1, lw, col);
        } else if (kind === 'alerts') {
            c.polyline([
                [cx, cy - 11],
                [cx + 13, cy + 10],
                [cx - 13, cy + 10],
                [cx, cy - 11],
            ], lw, col);
            c.line(cx, cy - 4, cx, cy + 3, lw, col);
            c.circle(cx, cy + 6.5, 1.4, col);
        } else if (kind === 'system') {
            c.arc(cx, cy, 5.5, 7.5, 0, 360, col);
            for (let k = 0; k < 8; k++) {
                const a = (k * Math.PI) / 4;
                c.line(cx + Math.cos(a) * 8.5, cy + Math.sin(a) * 8.5,
                    cx + Math.cos(a) * 12, cy + Math.sin(a) * 12, 2.2, col);
            }
        } else if (kind === 'diag') {
            c.polyline([
                [cx - 13, cy + 3],
                [cx - 6, cy + 3],
                [cx - 2, cy - 8],
                [cx + 3, cy + 8],
                [cx + 7, cy - 2],
                [cx + 13, cy - 2],
            ], lw, col);
        }
    }

    _drawChevronRight(c, x, y, col) {
        c.line(x - 4, y - 8, x + 4, y, 2.0, col);
        c.line(x + 4, y, x - 4, y + 8, 2.0, col);
    }

    _drawChevronLeft(c, x, y, col) {
        c.line(x + 4, y - 8, x - 4, y, 2.0, col);
        c.line(x - 4, y, x + 4, y + 8, 2.0, col);
    }

    _drawCheckbox(c, x, y, checked, accent, disabled) {
        const s = 34;
        if (checked) {
            c.fillRect(x, y, s, s, disabled ? [255, 255, 255, 22] : accent.fill);
            c.strokeRect(x, y, s, s, 2, disabled ? [255, 255, 255, 80] : accent.hex);
            const ckCol = disabled ? [255, 255, 255, 150] : '#ffffff';
            c.line(x + 8, y + 17, x + 15, y + 24, 3.0, ckCol);
            c.line(x + 15, y + 24, x + 26, y + 10, 3.0, ckCol);
        } else {
            c.fillRect(x, y, s, s, [0, 0, 0, 120]);
            c.strokeRect(x, y, s, s, 1, disabled ? [255, 255, 255, 50] : [255, 255, 255, 110]);
        }
    }

    _drawRadio(c, cx, cy, selected, accent) {
        c.arc(cx, cy, 12, 14.5, 0, 360, selected ? accent.hex : [255, 255, 255, 92]);
        if (selected) c.circle(cx, cy, 6.5, accent.hex);
    }

    _drawSectionHeader(c, x, y, w, title, rightLabel, rightAction, clip, opts) {
        const compact = Boolean(opts && opts.compact);
        const textY = y + (compact ? 26 : 29);
        const ruleY = y + (compact ? 39 : 44);
        const stepH = compact ? 42 : 48;
        let rw = 0;
        let tw = 0;
        if (rightLabel && rightAction) {
            tw = c.textWidth(rightLabel, 22, { font: 'label' });
            rw = Math.min(410, Math.ceil(tw) + 22);
        }
        c.textClipped(String(title || '').toUpperCase(), x, textY, 22, COL.textMute, rw ? (w - rw - 16) : w, { font: 'bold' });
        if (rightLabel && rightAction) {
            const rx = x + w - rw;
            c.textClipped(rightLabel, x + w, textY, 22, [255, 255, 255, 195], rw, { font: 'label', align: 'right' });
            const uw = Math.min(rw - 12, tw);
            c.fillRect(x + w - uw, textY + 6, uw, 1, [255, 255, 255, 110]);
            this._addHit(rx, y + 2, rw, stepH - 6, rightAction, { clip });
        }
        c.fillRect(x, ruleY, w, 1, COL.hairlineStrong);
        return y + stepH;
    }

    _drawSegmentBar(c, x, y, w, h, curVal, opts, onPick, accent, clip) {
        c.fillRect(x, y, w, h, COL.segBg);
        c.strokeRect(x, y, w, h, 1, [255, 255, 255, 54]);
        const n = opts.length;
        if (!n) return;
        const cellW = w / n;
        const fontSize = h >= 58 ? 27 : 24;
        let curIdx = -1;
        for (let i = 0; i < n; i++) {
            if (opts[i][0] === curVal) curIdx = i;
        }
        // Single CCU focus stop wrapping the whole toggle/segmented control:
        //   - 1 rotary click advances past the entire toggle (no multi-click On/Off slog)
        //   - Pressing CCU toggles 2-option switches or cycles multi-option controls to the next option
        const nextVal = opts[(curIdx >= 0 ? (curIdx + 1) : 0) % n][0];
        this._addHit(x, y, w, h, () => onPick(nextVal), { clip, focusable: true, segmentBar: true });
        for (let i = 0; i < n; i++) {
            const cx0 = Math.round(x + i * cellW);
            const cx1 = Math.round(x + (i + 1) * cellW);
            const cw = cx1 - cx0;
            const val = opts[i][0];
            const lbl = opts[i][1];
            const sel = val === curVal;
            if (sel) {
                c.fillGradV(cx0 + 1, y + 1, cw - 2, h - 2, COL.segSelTop, COL.segSelBot);
                const isOff = val === 'off' || val === false;
                c.fillRect(cx0 + 1, y + h - 4, cw - 2, 3, isOff ? COL.offBar : accent.hex);
            }
            if (i > 0) {
                c.fillRect(cx0, y + 1, 1, h - 2, [255, 255, 255, 40]);
            }
            const fnt = sel ? 'bold' : 'label';
            let cellFont = fontSize;
            while (cellFont > 18 && c.textWidth(lbl, cellFont, { font: fnt }) > cw - 12) {
                cellFont -= 2;
            }
            c.textClipped(
                lbl,
                cx0 + cw / 2,
                y + Math.round(h / 2) + Math.round(cellFont * 0.34),
                cellFont,
                sel ? '#ffffff' : COL.textMute,
                cw - 12,
                { font: fnt, align: 'center' }
            );
            // Touch-only direct segment hit (listed after whole-bar hit so touch taps the exact option)
            this._addHit(cx0, y, cw, h, () => onPick(val), { clip, focusable: false });
        }
    }

    _drawCheckRow(c, x, y, w, label, sub, checked, onToggle, accent, clip, disabled) {
        const rowH = sub ? 100 : 78;
        const textMax = w - 70;
        c.textClipped(label, x + 14, y + (sub ? 41 : 48), 27, disabled ? COL.textMute : COL.textPri, textMax, { font: 'label' });
        if (sub) {
            c.textClipped(sub, x + 14, y + 76, 22, COL.textMute, textMax, { font: 'label' });
        }
        this._drawCheckbox(c, x + w - 48, y + Math.round((rowH - 34) / 2), checked, accent, disabled);
        c.fillRect(x, y + rowH - 1, w, 1, COL.hairline);
        if (!disabled && onToggle) {
            this._addHit(x, y, w, rowH, onToggle, { clip });
        }
        return y + rowH;
    }

    _drawPickerRow(c, x, y, w, label, valText, onOpen, clip, opts) {
        const compact = Boolean(opts && opts.compact);
        const rowH = compact ? 74 : 88;
        const textMax = w - 56;
        c.textClipped(label, x + 14, y + (compact ? 31 : 37), compact ? 25 : 27, COL.textPri, textMax, { font: 'label' });
        c.textClipped(valText, x + 14, y + (compact ? 59 : 69), compact ? 21 : 23, COL.textSec, textMax, { font: 'label' });
        this._drawChevronRight(c, x + w - 22, y + Math.round(rowH / 2), COL.textMute);
        c.fillRect(x, y + rowH - 1, w, 1, COL.hairline);
        this._addHit(x, y, w, rowH, onOpen, { clip });
        return y + rowH;
    }

    _drawSegmentRow(c, x, y, w, label, key, opts, accent, clip) {
        const rowH = 116;
        c.textClipped(label, x + 14, y + 34, 26, COL.textPri, w - 28, { font: 'label' });
        this._drawSegmentBar(
            c, x + 14, y + 48, w - 28, 54,
            this.settings ? this._getSetting(key) : opts[0][0],
            opts,
            (v) => this._setSetting(key, v),
            accent,
            clip
        );
        c.fillRect(x, y + rowH - 1, w, 1, COL.hairline);
        return y + rowH;
    }

    _drawSliderRow(c, x, y, w, label, key, min, max, step, valText, accent, clip, opts) {
        const compact = Boolean(opts && opts.compact);
        const rowH = compact ? 92 : 106;
        const raw = this.settings ? Number(this._getSetting(key)) : min;
        const val = isFinite(raw) ? clamp(raw, min, max) : min;
        const frac = (val - min) / Math.max(1, max - min);
        const centered = min < 0 && max > 0;
        const isEditing = Boolean(this.editingSlider && this.editingSlider.key === key);

        // Active BMW OS7 rotary slider-edit row highlight
        if (isEditing) {
            c.fillRect(x, y, w, rowH - 1, accent.fill);
            c.fillRect(x, y, 4, rowH - 1, accent.hex);
        }

        // Top row: label on left, live value (flanked by subtle rotary chevrons while editing) on right
        const lblSize = compact ? 25 : 26;
        const lblY = y + (compact ? 31 : 36);
        c.textClipped(label, x + 14, lblY, lblSize, isEditing ? '#ffffff' : COL.textPri, w - 210, { font: isEditing ? 'bold' : 'label' });
        const valRightX = isEditing ? (x + w - 28) : (x + w - 14);
        c.textClipped(valText, valRightX, lblY, lblSize, isEditing ? '#ffffff' : COL.textPri, 166, { font: 'bold', align: 'right' });
        if (isEditing) {
            const vw = Math.min(166, Math.ceil(c.textWidth(valText, lblSize, { font: 'bold' })));
            const ay = lblY - 9;
            // Mini left/right arrows signaling knob rotation adjusts value
            const lx = valRightX - vw - 12;
            c.line(lx + 4, ay - 6, lx - 3, ay, 2.2, accent.hex);
            c.line(lx - 3, ay, lx + 4, ay + 6, 2.2, accent.hex);
            const rx = valRightX + 12;
            c.line(rx - 4, ay - 6, rx + 3, ay, 2.2, accent.hex);
            c.line(rx + 3, ay, rx - 4, ay + 6, 2.2, accent.hex);
        }

        // Stock BMW OS7 recessed horizontal bar slider with subtle - / + end symbols
        const barHitY = y + (compact ? 42 : 50);
        const barHitH = compact ? 44 : 48;
        const cy = y + (compact ? 64 : 74);
        const symCol = isEditing ? [255, 255, 255, 215] : [255, 255, 255, 138];

        // Subtle minus symbol (touchable 1-step down; never focused individually by CCU!)
        const minusCx = x + 28;
        c.fillRect(minusCx - 7, cy - 1, 14, 2, symCol);

        // Subtle plus symbol (touchable 1-step up; never focused individually by CCU!)
        const plusCx = x + w - 28;
        c.fillRect(plusCx - 7, cy - 1, 14, 2, symCol);
        c.fillRect(plusCx - 1, cy - 7, 2, 14, symCol);

        // Horizontal bar trough
        const trackX = x + 56;
        const trackW = w - 112;
        const trackH = 12;
        const trackY = cy - Math.round(trackH / 2);
        c.fillRect(trackX, trackY, trackW, trackH, [0, 0, 0, 155]);
        c.strokeRect(trackX, trackY, trackW, trackH, 1, isEditing ? [255, 255, 255, 118] : [255, 255, 255, 62]);

        const fillCol = isEditing ? accent.hex : [255, 255, 255, 205];
        const thumbCx = trackX + Math.round(frac * trackW);
        if (centered) {
            const midX = trackX + Math.round(trackW / 2);
            const fx0 = Math.min(midX, thumbCx);
            const fw = Math.abs(thumbCx - midX);
            if (fw > 0) c.fillRect(fx0, trackY + 1, fw, trackH - 2, fillCol);
            c.fillRect(midX - 1, cy - 12, 2, 24, [255, 255, 255, 130]);
        } else {
            const fw = Math.max(0, Math.min(trackW - 2, Math.round(frac * (trackW - 2))));
            if (fw > 0) c.fillRect(trackX + 1, trackY + 1, fw, trackH - 2, fillCol);
        }

        // Crisp stock BMW OS7 vertical bar indicator thumb
        c.fillRect(thumbCx - 5, cy - 14, 10, 28, '#080a0e');
        c.fillRect(thumbCx - 3, cy - 12, 6, 24, '#ffffff');
        if (isEditing) {
            c.strokeRect(thumbCx - 4, cy - 13, 8, 26, 1.5, accent.hex);
        }

        // Hit #1 (focusable): entire slider row — CCU focuses the slider as a single unit!
        // Pressing CCU enters/exits rotary edit mode; touch taps fall through to the touch-only hits below.
        this._addHit(x, y, w, rowH, () => {
            if (this.ccuActive) this._toggleSliderEdit(key, min, max, step);
        }, { clip, focusable: true, sliderRow: { key, min, max, step } });

        // Hit #2 & #3 (touch-only): subtle - / + end nudges
        this._addHit(x + 8, barHitY, 44, barHitH, () => this._stepSetting(key, -step, min, max, { debounceMs: this.sliderDebounceMs }), { clip, focusable: false });
        this._addHit(x + w - 52, barHitY, 44, barHitH, () => this._stepSetting(key, step, min, max, { debounceMs: this.sliderDebounceMs }), { clip, focusable: false });

        // Hit #4 (touch-only): direct touch tap & drag across the full bar
        this._addHit(trackX - 4, barHitY, trackW + 8, barHitH, () => {}, {
            clip,
            focusable: false,
            slider: { key, min, max, step, trackX, trackW },
        });

        c.fillRect(x, y + rowH - 1, w, 1, COL.hairline);
        return y + rowH;
    }

    _drawSubTabs(c, x, y, tabs, activeId, onPick, accent) {
        let curX = x;
        const h = 54;
        for (let i = 0; i < tabs.length; i++) {
            const id = tabs[i][0];
            const lbl = tabs[i][1];
            const act = id === activeId;
            const tw = Math.max(134, Math.ceil(c.textWidth(lbl, 24, { font: act ? 'bold' : 'label' })) + 34);
            if (act) {
                c.fillRect(curX, y, tw, h, [255, 255, 255, 12]);
                c.fillRect(curX, y + h - 3, tw, 3, accent.hex);
            }
            c.text(lbl, curX + tw / 2, y + 36, 24, act ? '#ffffff' : COL.textMute, { font: act ? 'bold' : 'label', align: 'center' });
            this._addHit(curX, y, tw, h, () => onPick(id), { focusKey: 'subtab:' + id, selected: act });
            curX += tw + 4;
        }
    }

    // ==================== MAIN RENDER ENTRYPOINT ====================

    renderToCanvas(targetCanvas) {
        const c = targetCanvas || this.canvas || (this.canvas = new Canvas(this.w, this.h));
        return this.renderToSurface(c);
    }

    renderToSurface(c) {
        const model = this.getModel();
        const lang = this.getLang(model);
        const accent = this._accent(model);
        const s = this._effectiveSettings();
        const hudAvailable = this._isHudAvailable(model, s);
        const modes = resolveDisplayModes(s, { hudAvailable });

        this._lastDriveMode = (model && model.telemetry && model.telemetry.driveMode) || 'comfort';
        this._lastLang = lang;
        const vtNow = this._vehicleType(model, s);
        const vehOptsNow = this._vehicleOpts(model, s);
        this._lastVehicleType = vtNow;
        this._lastHudAvailable = hudAvailable;
        if (!hudAvailable && this.view === 'hud') {
            this.view = null;
            this._syncHostDepth(false);
        }
        if (this.editingSlider && !isSettingVisibleForVehicle(this.editingSlider.key, vtNow, vehOptsNow)) {
            this.editingSlider = null;
        }
        if (this.picker && this.picker.vt && this.picker.vt !== vtNow) {
            this.picker = null;
        }
        this.hits = [];
        this.scrollBox = null;
        c.clearClip();

        // Deep neutral obsidian background
        c.fillGradV(0, 0, this.w, this.h, COL.bgTop, COL.bgBot);

        if (this.view === null) {
            this._renderHomeHub(c, model, lang, accent, s, modes);
        } else {
            this._renderDetailShell(c, model, lang, accent, s, modes);
        }

        // Right-side cascading choice drawer, Credits drawer, or centered modal
        if (this.diagModal) {
            this._renderDiagModal(c, lang, accent);
        } else if (this.confirmModal) {
            this._renderConfirmModal(c, lang, accent);
        } else if (this.picker) {
            this._renderPickerDrawer(c, lang, accent);
        } else if (this.logExportOpen) {
            this._renderLogExportDrawer(c, lang, accent);
        } else if (this.creditsOpen) {
            this._renderCreditsDrawer(c, lang, accent);
        }

        // iDrive rotary focus ring (drawn on top of focused hit; auto-focuses right-side content on CCU view entry!)
        if (this.ccuActive) {
            const focusables = this._focusableHits();
            if (this._pendingFocusKey && focusables.length > 0) {
                for (let fi = 0; fi < focusables.length; fi++) {
                    if (focusables[fi].focusKey === this._pendingFocusKey) {
                        this.focusIdx = fi;
                        break;
                    }
                }
                this._pendingFocusKey = null;
            }
            if (focusables.length > 0 && (this.focusIdx < 0 || this.focusIdx >= focusables.length)) {
                this.focusIdx = this._defaultFocusIndex(focusables);
            }
            if (this.focusIdx >= 0 && this.focusIdx < focusables.length) {
                const fh = focusables[this.focusIdx];
                const isEditingFocused = Boolean(this.editingSlider && fh.sliderRow && fh.sliderRow.key === this.editingSlider.key);
                if (fh.clip) c.setClip(fh.clip.x, fh.clip.y, fh.clip.w, fh.clip.h);
                c.strokeRect(fh.x + 1, fh.y + 1, fh.w - 2, fh.h - 2, isEditingFocused ? 3 : 2, isEditingFocused ? accent.hex : COL.focusRing);
                c.clearClip();
            }
        }

        // Brief toast banner (bottom-right)
        if (this.toastText) {
            const tw = Math.min(840, Math.ceil(c.textWidth(this.toastText, 26, { font: 'label' })) + 56);
            const tx = this.w - 36 - tw;
            const ty = this.h - 82;
            c.fillRect(tx, ty, tw, 58, '#14171c');
            c.strokeRect(tx, ty, tw, 58, 1, COL.borderBright);
            c.fillRect(tx, ty, 4, 58, accent.hex);
            c.textClipped(this.toastText, tx + 24, ty + 38, 26, COL.textPri, tw - 40, { font: 'label' });
        }

        return c;
    }

    _setSettingsBatch(map) {
        if (!map || typeof map !== 'object') return;
        const keys = Object.keys(map);
        if (!keys.length) return;
        for (let i = 0; i < keys.length; i++) {
            this._clearCommitTimer(keys[i]);
            delete this._pendingSettings[keys[i]];
        }
        if (this.actions && typeof this.actions.setSettings === 'function') {
            this.actions.setSettings(map);
            this.requestRedraw();
            return;
        }
        for (let i = 0; i < keys.length; i++) {
            this._setSetting(keys[i], map[keys[i]], { noRedraw: true });
        }
        this.requestRedraw();
    }

    _serviceBannerState() {
        const st = this.getServiceStatus ? this.getServiceStatus() : 'connected';
        if (st === 'connecting' || st === 'unavailable') return st;
        return null;
    }

    _renderServiceBanner(c, x, y, w, h, status, lang, accent) {
        const isStarting = status === 'connecting';
        const barCol = isStarting ? '#60a5fa' : COL.amber;
        const fillCol = isStarting ? [56, 152, 240, 26] : [245, 158, 11, 26];
        const borderCol = isStarting ? [96, 165, 250, 120] : [245, 158, 11, 145];

        c.fillRect(x, y, w, h, fillCol);
        c.strokeRect(x, y, w, h, 1, borderCol);
        c.fillRect(x, y, 4, h, barCol);

        const title = isStarting
            ? tr(lang, 'cid.svc.startingTitle', 'Cluster+ service is starting...')
            : tr(lang, 'cid.svc.unavailableTitle', 'Cluster+ background service is not running');
        const sub = isStarting
            ? tr(lang, 'cid.svc.startingSub', 'Connecting to display service. Your settings will appear shortly.')
            : tr(lang, 'cid.svc.unavailableSub', 'Check that Cluster+ Background Service is installed in MGU Store, or restart iDrive.');

        const btnW = isStarting ? 0 : 148;
        const textW = w - (btnW ? (btnW + 46) : 34);
        c.textClipped(title, x + 20, y + Math.round(h * 0.44), 23, '#ffffff', textW, { font: 'bold' });
        c.textClipped(sub, x + 20, y + Math.round(h * 0.82), 19, COL.textSec, textW, { font: 'label' });

        if (!isStarting) {
            const bx = x + w - btnW - 14;
            const by = y + Math.round((h - 40) / 2);
            c.fillRect(bx, by, btnW, 40, accent.fill);
            c.strokeRect(bx, by, btnW, 40, 1, accent.hex);
            c.textClipped(tr(lang, 'cid.svc.retry', 'Retry'), bx + btnW / 2, by + 27, 21, '#ffffff', btnW - 14, { font: 'bold', align: 'center' });
            this._addHit(bx, by, btnW, 40, () => {
                if (this.actions && typeof this.actions.retryService === 'function') {
                    this.actions.retryService();
                }
                this.requestRedraw();
            });
        }
    }

    _detailBottomPad() {
        return this._serviceBannerState() ? 76 : 14;
    }

    // ==================== LEVEL 1: HOME HUB (NO LEFT SIDEBAR) ====================

    _renderHomeHub(c, model, lang, accent, s, modes) {
        const units = (model && model.units) || { system: 'us', tempUnit: 'F' };
        const t = (model && model.telemetry) || {};
        const vt = this._vehicleType(model, s);
        const vehOpts = this._vehicleOpts(model, s);
        const order = normalizeWidgetOrder(s.widgetOrder);
        const activeWidgets = order.filter((id) => s[WIDGET_META[id].setting] !== false);
        const alertCounts = countActiveAlertMonitors(s, vt);
        const savedAlertCount = alertCounts.active;
        const totalAlertCount = alertCounts.total;

        const clOn = modes.clusterMode !== 'off';
        const hudOn = modes.wantHud;
        const alOn = modes.alertsEnabled;

        const wNames = activeWidgets.map((id) => tr(lang, 'widget.' + id + '.short', WIDGET_META[id].shortDef)).join(', ');
        const mapLeftVal = s.mapLeftDisplay !== undefined ? s.mapLeftDisplay : (s.cornerLeftDisplay || 'auto');
        const mapRightVal = s.mapRightDisplay !== undefined ? s.mapRightDisplay : (s.cornerRightDisplay || 'auto');
        const mapLeftLbl = this._settingOptionLabel('mapLeftDisplay', mapLeftVal, lang, vt);
        const mapRightLbl = this._settingOptionLabel('mapRightDisplay', mapRightVal, lang, vt);
        const showGearInCluster = isSettingVisibleForVehicle('gearDisplay', vt, vehOpts);
        const clSub = modes.clusterMode === 'panel_only'
            ? (showGearInCluster
                ? tr(lang, 'cid.home.clFullSub', '{0} right widgets ({1}) · Gear, cabin temp & corners', activeWidgets.length, wNames || trRhmi(lang, 'Off'))
                : tr(lang, 'cid.home.clFullSubBev', '{0} right widgets ({1}) · Cabin temp & corners', activeWidgets.length, wNames || trRhmi(lang, 'Off')))
            : (modes.clusterMode === 'map_only'
                ? tr(lang, 'cid.home.clMapCustSub', 'Left: {0} · Right: {1} · Stock BMW right widgets kept', mapLeftLbl, mapRightLbl)
                : tr(lang, 'cid.home.clOffSub', 'Overlays disabled · Showing stock BMW instrument cluster'));

        const hudSub = hudOn
            ? (this._settingOptionLabel('hudRightSlot', s.hudRightSlot || 'auto', lang, vt) + ' · ' +
                this._settingOptionLabel('hudColorTheme', s.hudColorTheme || 'auto', lang, vt))
            : tr(lang, 'cid.home.hudOffSub', 'Overlays disabled · Showing stock BMW Head-Up Display');

        const pa = model && model.alertPreviewRemSec > 0
            ? (model.previewAlert || model.previewHudNavAlert || null)
            : null;
        const hasEngineThresh = isSettingVisibleForVehicle('oilWarnC', vt, vehOpts);
        const alSub = alOn
            ? (pa
                ? tr(lang, 'ui.alertPrev.showing', 'Showing: ') + (pa.hudText || pa.label)
                : (hasEngineThresh
                    ? tr(lang, 'cid.home.alOnSub', '{0} of 5 monitors active · Oil {1} · Gearbox {2}',
                        savedAlertCount,
                        fmtTempThresh(s.oilWarnC != null ? s.oilWarnC : 118, units),
                        fmtTempThresh(s.gearboxWarnC != null ? s.gearboxWarnC : 105, units))
                    : tr(lang, 'cid.home.alOnSubBev', '{0} of {1} monitors active · Tires, battery & brakes',
                        savedAlertCount, totalAlertCount)))
            : tr(lang, 'cid.home.alOffSub', 'All alerts paused · {0} monitor preferences saved', savedAlertCount);

        // Optional calm service banner when Cluster+ background service is starting or stopped
        const svcBanner = this._serviceBannerState();
        const padX = 28, gap = 20;
        let topY = 20;
        let botH = 174;
        if (svcBanner) {
            this._renderServiceBanner(c, padX, 14, this.w - padX * 2, 62, svcBanner, lang, accent);
            topY = 88;
            botH = 152;
        }
        // Top Row: 3 uniform BMW panels when HUD is equipped, or 2 full-width balanced panels when car has no HUD
        const cardH = this.h - topY - gap - botH - 20;
        const allCards = [
            {
                id: 'cluster',
                icon: 'cluster',
                title: trRhmi(lang, 'Instrument Cluster'),
                isOn: clOn,
                status: modes.clusterMode === 'panel_only'
                    ? tr(lang, 'cid.mode.full', 'Full')
                    : (modes.clusterMode === 'map_only' ? tr(lang, 'cid.mode.mapShort', 'Map') : trRhmi(lang, 'Off')),
                curVal: modes.clusterMode,
                opts: [
                    ['panel_only', tr(lang, 'cid.mode.full', 'Full')],
                    ['map_only', tr(lang, 'cid.mode.mapOnly', 'Map Only')],
                    ['off', trRhmi(lang, 'Off')],
                ],
                onPick: (v) => this._setSetting('clusterSlotMode', v),
                summary: clSub,
                foot: tr(lang, 'cid.home.clFoot', 'Cluster settings'),
            },
            {
                id: 'hud',
                icon: 'hud',
                title: trRhmi(lang, 'Head-Up Display'),
                isOn: hudOn,
                status: hudOn ? trRhmi(lang, 'On') : trRhmi(lang, 'Off'),
                curVal: modes.hudMode,
                opts: [
                    ['on', trRhmi(lang, 'On')],
                    ['off', trRhmi(lang, 'Off')],
                ],
                onPick: (v) => this._setSetting('hudMode', v),
                summary: hudSub,
                foot: tr(lang, 'cid.home.hudFoot', 'HUD settings'),
            },
            {
                id: 'alerts',
                icon: 'alerts',
                title: trRhmi(lang, 'Smart Alerts'),
                isOn: alOn,
                status: alOn ? (pa ? tr(lang, 'cid.mode.preview', 'Preview') : (savedAlertCount + ' ' + trRhmi(lang, 'On'))) : trRhmi(lang, 'Off'),
                curVal: alOn ? 'on' : 'off',
                opts: [
                    ['on', trRhmi(lang, 'On')],
                    ['off', trRhmi(lang, 'Off')],
                ],
                onPick: (v) => this._setSetting('alertsEnabled', v === 'on'),
                summary: alSub,
                foot: tr(lang, 'cid.home.alFoot', 'Alerts & previews'),
            },
        ];
        const cards = modes.hudAvailable ? allCards : allCards.filter((item) => item.id !== 'hud');
        const cardW = Math.floor((this.w - padX * 2 - gap * (cards.length - 1)) / cards.length);

        for (let i = 0; i < cards.length; i++) {
            const card = cards[i];
            const x = padX + i * (cardW + gap);
            c.fillGradV(x, topY, cardW, cardH, COL.panelTop, COL.panelBot);
            c.strokeRect(x, topY, cardW, cardH, 1, COL.border);
            c.fillRect(x, topY, cardW, 3, card.isOn ? accent.hex : [255, 255, 255, 22]);

            // Touch-only whole-card click target (iDrive rotary skips the card frame and focuses the switch + bottom link!)
            this._addHit(x, topY, cardW, cardH, () => this.openView(card.id), { focusable: false });

            // Header: icon + title + status tag (auto-fits long localized titles cleanly next to status)
            this._drawIcon(c, card.icon, x + 40, topY + 46, card.isOn ? '#ffffff' : COL.textMute);
            const stStr = String(card.status).toUpperCase();
            const stW = Math.min(146, Math.ceil(c.textWidth(stStr, 20, { font: 'bold' })));
            const titleMaxW = cardW - 68 - 24 - stW - 16;
            let titleFont = 33;
            while (titleFont > 26 && c.textWidth(card.title, titleFont, { font: 'label' }) > titleMaxW) {
                titleFont -= 2;
            }
            c.textClipped(card.title, x + 68, topY + 58, titleFont, '#ffffff', titleMaxW, { font: 'label' });
            c.textClipped(stStr, x + cardW - 24, topY + 56, 20, card.isOn ? [255, 255, 255, 210] : COL.textDim, 146, { font: 'bold', align: 'right' });

            // Uniform BMW flat segmented bar
            this._drawSegmentBar(c, x + 24, topY + 86, cardW - 48, 64, card.curVal, card.opts, card.onPick, accent, null);

            // 2-3 line live summary
            const lines = c.wrapText(card.summary, 26, cardW - 48, { font: 'label' }, 3);
            for (let li = 0; li < lines.length; li++) {
                c.text(lines[li], x + 24, topY + 190 + li * 37, 26, COL.textSec, { font: 'label' });
            }

            // Footer separator + label + chevron (focused right after the card's mode switch via iDrive CCU)
            const footY = topY + cardH - 74;
            c.fillRect(x + 24, footY, cardW - 48, 1, COL.hairline);
            c.textClipped(card.foot, x + 24, topY + cardH - 27, 27, card.isOn ? [255, 255, 255, 235] : COL.textMute, cardW - 86, { font: 'label' });
            this._drawChevronRight(c, x + cardW - 34, topY + cardH - 37, card.isOn ? COL.textSec : COL.textDim);
            this._addHit(x + 1, footY, cardW - 2, 73, () => this.openView(card.id), { focusable: true });
        }

        // Bottom Row: 2 wide BMW utility panels
        const botY = topY + cardH + gap;
        const botW = Math.floor((this.w - padX * 2 - gap) / 2);

        // Left: Units, Language & Vehicle
        const sx = padX;
        c.fillGradV(sx, botY, botW, botH, COL.panelTop, COL.panelBot);
        c.strokeRect(sx, botY, botW, botH, 1, COL.border);
        this._drawIcon(c, 'system', sx + 48, botY + Math.round(botH / 2), [255, 255, 255, 195]);
        c.textClipped(trRhmi(lang, 'Units, Language & Vehicle'), sx + 88, botY + 76, 32, '#ffffff', botW - 140, { font: 'label' });
        const langDisplay = this._settingOptionLabel('language', s.language || 'auto', lang);
        const unitDisplay = units.system === 'auto'
            ? trRhmi(lang, 'Auto')
            : (units.system === 'metric' ? tr(lang, 'cid.unit.metric', 'Metric') : units.system.toUpperCase());
        const sysSummary = unitDisplay + ' · ' + langDisplay + ' · ' +
            this._vehicleDisplayLabel(model, s, lang);
        c.textClipped(sysSummary, sx + 88, botY + 124, 26, COL.textMute, botW - 140, { font: 'label' });
        this._drawChevronRight(c, sx + botW - 36, botY + Math.round(botH / 2), COL.textMute);
        this._addHit(sx, botY, botW, botH, () => this.openView('system'));

        // Right: Live Telemetry & Diagnostics
        const dx = sx + botW + gap;
        c.fillGradV(dx, botY, botW, botH, COL.panelTop, COL.panelBot);
        c.strokeRect(dx, botY, botW, botH, 1, COL.border);
        this._drawIcon(c, 'diag', dx + 48, botY + Math.round(botH / 2), [255, 255, 255, 195]);
        const diagTitle = trRhmi(lang, 'Live Telemetry & Diagnostics');
        const diagTitleW = Math.min(botW - 260, c.textWidth(diagTitle, 32, { font: 'label' }));
        c.textClipped(diagTitle, dx + 88, botY + 76, 32, '#ffffff', botW - 252, { font: 'label' });
        if (t.demo) {
            const bx = dx + 88 + Math.round(diagTitleW) + 18;
            c.fillRect(bx, botY + 46, 96, 36, COL.amberFill);
            c.strokeRect(bx, botY + 46, 96, 36, 1, [245, 158, 11, 140]);
            c.text(tr(lang, 'ui.main.demo', 'Demo').toUpperCase(), bx + 48, botY + 72, 20, COL.amberText, { font: 'bold', align: 'center' });
        }
        const diagSub = modes.anyDisplayOn
            ? tr(lang, 'cid.home.diagLiveSub', '13 live sensors · UDS read & 30s probe')
            : tr(lang, 'cid.home.diagIdleSub', 'Displays off · Tap to inspect sensors or run Demo');
        c.textClipped(diagSub, dx + 88, botY + 124, 26, COL.textMute, botW - 140, { font: 'label' });
        this._drawChevronRight(c, dx + botW - 36, botY + Math.round(botH / 2), COL.textMute);
        this._addHit(dx, botY, botW, botH, () => this.openView('diag'));
    }

    // ==================== LEVEL 2: DETAIL SHELL + LEFT BMW RAIL ====================

    _renderDetailShell(c, model, lang, accent, s, modes) {
        // Left navigation rail
        c.fillRect(0, 0, RAIL_W, this.h, COL.railBg);
        c.fillRect(RAIL_W - 1, 0, 1, this.h, [255, 255, 255, 42]);

        // ‹ Home row
        const homeH = 74;
        this._drawChevronLeft(c, 30, 37, COL.textSec);
        c.textClipped(tr(lang, 'cid.nav.home', 'Home'), 54, 46, 27, COL.textSec, RAIL_W - 72, { font: 'label' });
        c.fillRect(0, homeH - 1, RAIL_W - 1, 1, COL.hairline);
        this._addHit(0, 0, RAIL_W - 1, homeH, () => this.goHome(), { rail: true });

        const vt = this._vehicleType(model, s);
        const alertCount = countActiveAlertMonitors(s, vt).active;

        const allNavItems = [
            {
                id: 'cluster',
                icon: 'cluster',
                label: trRhmi(lang, 'Cluster'),
                sub: modes.clusterMode === 'panel_only' ? tr(lang, 'cid.mode.fullCluster', 'Full Cluster')
                    : (modes.clusterMode === 'map_only' ? tr(lang, 'cid.mode.mapOnly', 'Map Only') : trRhmi(lang, 'Off')),
            },
            {
                id: 'hud',
                icon: 'hud',
                label: trRhmi(lang, 'HUD'),
                sub: modes.wantHud ? trRhmi(lang, 'On') : trRhmi(lang, 'Off'),
            },
            {
                id: 'alerts',
                icon: 'alerts',
                label: trRhmi(lang, 'Alerts'),
                sub: modes.alertsEnabled ? tr(lang, 'cid.nav.activeN', '{0} active', alertCount) : trRhmi(lang, 'Off'),
            },
            {
                id: 'system',
                icon: 'system',
                label: trRhmi(lang, 'Units & System'),
                sub: ((model && model.units && model.units.system) || 'auto') === 'auto'
                    ? trRhmi(lang, 'Auto')
                    : (((model && model.units && model.units.system) || 'auto') === 'metric'
                        ? tr(lang, 'cid.unit.metric', 'Metric')
                        : ((model && model.units && model.units.system) || 'auto').toUpperCase()),
            },
            {
                id: 'diag',
                icon: 'diag',
                label: tr(lang, 'cid.nav.diag', 'Diagnostics'),
                sub: tr(lang, 'cid.nav.sensors', '13 live sensors'),
            },
        ];
        const navItems = modes.hudAvailable ? allNavItems : allNavItems.filter((it) => it.id !== 'hud');

        const itemH = Math.floor((this.h - homeH) / navItems.length);
        for (let i = 0; i < navItems.length; i++) {
            const it = navItems[i];
            const iy = homeH + i * itemH;
            const act = this.view === it.id;
            if (act) {
                c.fillGradH(0, iy, RAIL_W - 1, itemH, accent.fill, [255, 255, 255, 8]);
                c.fillRect(0, iy, 4, itemH, accent.hex);
            }
            this._drawIcon(c, it.icon, 36, iy + Math.round(itemH / 2), act ? '#ffffff' : COL.textMute);
            c.textClipped(it.label, 68, iy + Math.round(itemH * 0.45), 28, act ? '#ffffff' : [255, 255, 255, 210], RAIL_W - 84, { font: act ? 'bold' : 'label' });
            c.textClipped(it.sub, 68, iy + Math.round(itemH * 0.77), 22, COL.textMute, RAIL_W - 84, { font: 'label' });
            c.fillRect(0, iy + itemH - 1, RAIL_W - 1, 1, COL.hairline);
            this._addHit(0, iy, RAIL_W - 1, itemH, () => this.openView(it.id), { rail: true });
        }

        // Right detail workspace
        c.fillRect(RAIL_W, 0, this.w - RAIL_W, this.h, COL.detailBg);
        const rx = RAIL_W + 32;
        const rw = this.w - RAIL_W - 64;

        if (this.view === 'cluster') this._renderClusterDetail(c, rx, rw, model, lang, accent, s, modes);
        else if (this.view === 'hud') this._renderHudDetail(c, rx, rw, model, lang, accent, s, modes);
        else if (this.view === 'alerts') this._renderAlertsDetail(c, rx, rw, model, lang, accent, s, modes);
        else if (this.view === 'system') this._renderSystemDetail(c, rx, rw, model, lang, accent, s);
        else if (this.view === 'diag') this._renderDiagDetail(c, rx, rw, model, lang, accent, s);

        const svcBanner = this._serviceBannerState();
        if (svcBanner) {
            this._renderServiceBanner(c, rx, this.h - 68, rw, 58, svcBanner, lang, accent);
        }
    }

    _beginDetailScroll(c, x, y, w, h) {
        const clip = { x, y, w, h };
        this.scrollBox = { x, y, w, h, target: 'detail' };
        c.setClip(x, y, w, h);
        return clip;
    }

    _endDetailScroll(c, clip, contentH) {
        c.clearClip();
        this.detailMaxScroll = Math.max(0, Math.ceil(contentH - clip.h));
        if (this.detailScroll > this.detailMaxScroll) this.detailScroll = this.detailMaxScroll;
        if (this.detailMaxScroll > 0) {
            const barH = Math.max(40, Math.round((clip.h / contentH) * clip.h));
            const barY = clip.y + Math.round((this.detailScroll / this.detailMaxScroll) * (clip.h - barH));
            c.fillRect(clip.x + clip.w + 8, clip.y, 4, clip.h, [255, 255, 255, 16]);
            c.fillRect(clip.x + clip.w + 8, barY, 4, barH, [255, 255, 255, 80]);
        }
    }

    _renderPausedPane(c, x, y, w, h, title, desc) {
        const cy = y + Math.round(h / 2) - 34;
        c.text(title, x + w / 2, cy, 36, '#ffffff', { font: 'label', align: 'center' });
        const lines = c.wrapText(desc, 27, Math.min(920, w - 80), { font: 'label' }, 3);
        for (let i = 0; i < lines.length; i++) {
            c.text(lines[i], x + w / 2, cy + 54 + i * 40, 27, COL.textSec, { font: 'label', align: 'center' });
        }
    }

    // ---- CLUSTER DETAIL ----

    _renderClusterDetail(c, x, w, model, lang, accent, s, modes) {
        if (this.clusterSub === 'cal') {
            this._renderBackdropCalDetail(c, x, w, lang, accent);
            return;
        }

        // Top Mode Bar
        const topY = 16;
        const modeLbl = tr(lang, 'cid.mode.label', 'MODE').toUpperCase();
        const modeBarX = x + Math.max(84, Math.ceil(c.textWidth(modeLbl, 21, { font: 'bold' })) + 18);
        c.text(modeLbl, x, topY + 36, 21, COL.textMute, { font: 'bold' });
        this._drawSegmentBar(
            c, modeBarX, topY + 1, 512, 54,
            modes.clusterMode,
            [
                ['panel_only', tr(lang, 'cid.mode.fullCluster', 'Full Cluster')],
                ['map_only', tr(lang, 'cid.mode.mapOnly', 'Map Only')],
                ['off', trRhmi(lang, 'Off')],
            ],
            (v) => this._setSetting('clusterSlotMode', v),
            accent, null
        );

        if (modes.clusterMode === 'panel_only') {
            const tabs = [
                ['widgets', trRhmi(lang, 'Right Widgets')],
                ['readouts', tr(lang, 'cid.tab.readouts', 'Readouts')],
                ['style', tr(lang, 'cid.tab.stylePos', 'Style & Position')],
            ];
            let totalW = 0;
            for (let i = 0; i < tabs.length; i++) {
                totalW += Math.max(134, Math.ceil(c.textWidth(tabs[i][1], 24, { font: 'bold' })) + 34) + 4;
            }
            this._drawSubTabs(c, x + w - totalW, topY + 1, tabs, this.clusterSub, (id) => this.setClusterSub(id), accent);
        } else if (modes.clusterMode === 'map_only') {
            const rstLbl = tr(lang, 'cid.act.resetMapPos', 'Reset Map Positions');
            const tw = c.textWidth(rstLbl, 22, { font: 'label' });
            const rw = Math.min(360, Math.ceil(tw) + 22);
            c.textClipped(rstLbl, x + w, topY + 36, 22, [255, 255, 255, 195], rw, { font: 'label', align: 'right' });
            const uw = Math.min(rw - 12, tw);
            c.fillRect(x + w - uw, topY + 42, uw, 1, [255, 255, 255, 110]);
            this._addHit(x + w - rw, topY + 2, rw, 50, () => {
                this._setSettingsBatch({ mapLeftX: 0, mapLeftY: 0, mapRightX: 0, mapRightY: 0 });
                this.showToast(tr(lang, 'cid.toast.mapReset', 'Map left & right positions reset to 0 px'));
            });
        }
        c.fillRect(x, 84, w, 1, COL.hairlineStrong);

        const bodyY = 94;
        const bodyH = this.h - bodyY - this._detailBottomPad();

        if (modes.clusterMode === 'off') {
            this._renderPausedPane(
                c, x, bodyY, w, bodyH,
                tr(lang, 'cid.paused.clTitle', 'Instrument Cluster Overlays Off'),
                tr(lang, 'cid.paused.clDesc', 'Showing the stock BMW instrument cluster. Select Full Cluster or Map Only above to enable.')
            );
            return;
        }

        const clip = this._beginDetailScroll(c, x, bodyY, w, bodyH);
        const vt = this._vehicleType(model, s);
        const vehOpts = this._vehicleOpts(model, s);
        const colGap = 40;
        const colW = Math.floor((w - colGap) / 2);
        const col2X = x + colW + colGap;
        let maxBottom = bodyY;

        if (modes.clusterMode === 'map_only') {
            const mapLeftVal = s.mapLeftDisplay !== undefined ? s.mapLeftDisplay : (s.cornerLeftDisplay || 'auto');
            const mapRightVal = s.mapRightDisplay !== undefined ? s.mapRightDisplay : (s.cornerRightDisplay || 'auto');
            const mapRightGearOn = s.mapRightGear !== undefined ? (s.mapRightGear !== false) : ((s.gearDisplay || 'next_to_d') === 'next_to_d');

            // Top full-width notice explaining when Map Only overlays appear
            let topNoticeY = bodyY - this.detailScroll;
            const noticeText = tr(
                lang,
                'cid.notice.mapOnly',
                'Map Only overlays only appear while the map is displayed in the center of the instrument cluster. They are hidden while stock BMW turn-by-turn navigation guidance is shown on the cluster.'
            );
            const noticeLines = c.wrapText(noticeText, 22, w - 42, { font: 'label' }, 3);
            const noticeH = Math.max(66, 26 + noticeLines.length * 30);
            c.fillRect(x, topNoticeY + 4, w, noticeH, [255, 255, 255, 10]);
            c.fillRect(x, topNoticeY + 4, 3, noticeH, accent.hex);
            c.strokeRect(x, topNoticeY + 4, w, noticeH, 1, COL.hairlineStrong);
            for (let nl = 0; nl < noticeLines.length; nl++) {
                c.text(noticeLines[nl], x + 20, topNoticeY + 33 + nl * 30, 22, COL.textSec, { font: 'label' });
            }
            const colsStartY = topNoticeY + noticeH + 16;

            // Left column: Map Left Side readout + independent Left X/Y position + phone-call yield
            let y1 = colsStartY;
            y1 = this._drawSectionHeader(c, x, y1, colW, tr(lang, 'cid.hdr.mapLeft', 'Map Left Side'), null, null, clip);
            y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Map left readout'),
                this._settingOptionLabel('mapLeftDisplay', mapLeftVal, lang, vt),
                () => this.openPicker('mapLeftDisplay', trRhmi(lang, 'Map left readout')), clip);
            y1 = this._drawSliderRow(c, x, y1, colW, tr(lang, 'cid.map.leftX', 'Left horizontal offset'), 'mapLeftX', -48, 48, 4, fmtSignedPx(s.mapLeftX), accent, clip);
            y1 = this._drawSliderRow(c, x, y1, colW, tr(lang, 'cid.map.leftY', 'Left vertical offset'), 'mapLeftY', -48, 48, 4, fmtSignedPx(s.mapLeftY), accent, clip);
            y1 = this._drawCheckRow(c, x, y1 + 8, colW, trRhmi(lang, 'Hide cluster overlay during phone calls'), null,
                s.clusterCallYield === true, () => this._toggleSetting('clusterCallYield'), accent, clip);

            // Right column: Map Right Side readout + gear (when applicable) + brake bar + independent Right X/Y position
            let y2 = colsStartY;
            y2 = this._drawSectionHeader(c, col2X, y2, colW, tr(lang, 'cid.hdr.mapRight', 'Map Right Side'), null, null, clip);
            y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'Map right readout'),
                this._settingOptionLabel('mapRightDisplay', mapRightVal, lang, vt),
                () => this.openPicker('mapRightDisplay', trRhmi(lang, 'Map right readout')), clip);
            if (isSettingVisibleForVehicle('mapRightGear', vt, vehOpts)) {
                y2 = this._drawCheckRow(c, col2X, y2, colW, trRhmi(lang, 'Show current gear (D1-D8)'), null,
                    mapRightGearOn, () => this._setSetting('mapRightGear', !mapRightGearOn), accent, clip);
            }
            y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Map friction brake bar'), 'mapRightBrake', [
                ['auto', trRhmi(lang, 'Auto')],
                ['bar_num', tr(lang, 'cid.short.barForce', 'Bar + Force')],
                ['bar_only', trRhmi(lang, 'Bar only')],
                ['off', trRhmi(lang, 'Off')],
            ], accent, clip);
            y2 = this._drawSliderRow(c, col2X, y2, colW, tr(lang, 'cid.map.rightX', 'Right horizontal offset'), 'mapRightX', -48, 48, 4, fmtSignedPx(s.mapRightX), accent, clip);
            y2 = this._drawSliderRow(c, col2X, y2, colW, tr(lang, 'cid.map.rightY', 'Right vertical offset'), 'mapRightY', -48, 48, 4, fmtSignedPx(s.mapRightY), accent, clip);
            maxBottom = Math.max(y1, y2) + this.detailScroll;
        } else if (this.clusterSub === 'widgets') {
            let y = bodyY - this.detailScroll;
            y = this._drawSectionHeader(
                c, x, y, w,
                tr(lang, 'cid.hdr.rightWidgets', 'Right Widgets · BC Stalk Cycle Order'),
                trRhmi(lang, 'Reset to Default Order'),
                () => {
                    if (this.actions && typeof this.actions.resetWidgetOrder === 'function') {
                        this.actions.resetWidgetOrder();
                    } else {
                        this._setSetting('widgetOrder', DEFAULT_WIDGET_ORDER.join(','));
                    }
                    this.showToast(tr(lang, 'cid.toast.orderReset', 'Restored default widget order'));
                },
                clip
            );

            // 4 BMW architectural widget tiles
            const order = normalizeWidgetOrder(s.widgetOrder);
            const tileGap = 16;
            const tileW = Math.floor((w - tileGap * 3) / 4);
            const tileH = 264;
            const tileY = y + 12;
            for (let i = 0; i < order.length; i++) {
                const wid = order[i];
                const meta = WIDGET_META[wid];
                const on = s[meta.setting] !== false;
                const tx = x + i * (tileW + tileGap);
                c.fillGradV(tx, tileY, tileW, tileH, on ? COL.panelTop : '#101216', on ? COL.panelBot : '#08090b');
                c.strokeRect(tx, tileY, tileW, tileH, 1, on ? COL.border : [255, 255, 255, 24]);
                c.fillRect(tx, tileY, tileW, 3, on ? accent.hex : [255, 255, 255, 20]);

                // Top toggle body
                const bodyHitH = tileH - 54;
                this._addHit(tx, tileY, tileW, bodyHitH, () => this._toggleSetting(meta.setting), { clip });
                c.text('0' + (i + 1), tx + 20, tileY + 42, 22, COL.textMute, { font: 'bold' });
                this._drawCheckbox(c, tx + tileW - 52, tileY + 18, on, accent, false);
                const wOv = widgetCopyForVehicle(wid, vt, lang, tr);
                const wTitle = (wOv && wOv.title) || tr(lang, meta.titleKey, meta.titleDef);
                let wTitleFont = 28;
                while (wTitleFont > 22 && c.textWidth(wTitle, wTitleFont, { font: 'label' }) > tileW - 36) {
                    wTitleFont -= 2;
                }
                c.textClipped(wTitle, tx + 20, tileY + 100, wTitleFont, on ? '#ffffff' : COL.textMute, tileW - 36, { font: 'label' });
                const subLines = c.wrapText((wOv && wOv.sub) || tr(lang, meta.subKey, meta.subDef), 22, tileW - 36, { font: 'label' }, 2);
                for (let sl = 0; sl < subLines.length; sl++) {
                    c.text(subLines[sl], tx + 20, tileY + 136 + sl * 30, 22, on ? COL.textMute : COL.textDim, { font: 'label' });
                }

                // Bottom [ ‹ | › ] reorder buttons
                const barY = tileY + tileH - 52;
                const halfW = Math.floor(tileW / 2);
                c.fillRect(tx + 1, barY, tileW - 2, 51, [0, 0, 0, 100]);
                c.fillRect(tx, barY, tileW, 1, COL.hairlineStrong);
                c.fillRect(tx + halfW, barY, 1, 52, COL.hairlineStrong);

                const canL = i > 0;
                const canR = i < order.length - 1;
                this._drawChevronLeft(c, tx + Math.round(halfW / 2), barY + 26, canL ? [255, 255, 255, 215] : COL.textDim);
                this._drawChevronRight(c, tx + halfW + Math.round((tileW - halfW) / 2), barY + 26, canR ? [255, 255, 255, 215] : COL.textDim);
                if (canL) {
                    const idxL = i;
                    this._addHit(tx, barY, halfW, 52, () => {
                        const next = moveWidgetInOrder(order, idxL, idxL - 1);
                        this._setSetting('widgetOrder', next.join(','));
                    }, { clip });
                }
                if (canR) {
                    const idxR = i;
                    this._addHit(tx + halfW, barY, tileW - halfW, 52, () => {
                        const next = moveWidgetInOrder(order, idxR, idxR + 1);
                        this._setSetting('widgetOrder', next.join(','));
                    }, { clip });
                }
            }

            y = tileY + tileH + 18;
            y = this._drawSectionHeader(c, x, y, w, tr(lang, 'cid.hdr.widgetOpts', 'Widget Options'), null, null, clip);
            const yL = this._drawCheckRow(
                c, x, y, colW,
                trRhmi(lang, 'Media widget: Show album name'),
                tr(lang, 'cid.sub.mediaAlbum', 'Displays album title as a 3rd line below artist'),
                s.mediaShowAlbum === true,
                () => this._toggleSetting('mediaShowAlbum'),
                accent, clip
            );
            const yR = this._drawSegmentRow(
                c, col2X, y, colW,
                trRhmi(lang, 'Startup right widget'),
                'widgetStartupMode',
                [
                    ['last_used', tr(lang, 'cid.short.lastUsed', 'Last used')],
                    ['first', tr(lang, 'cid.short.firstWidget', 'First widget')],
                ],
                accent, clip
            );
            maxBottom = Math.max(yL, yR) + this.detailScroll;
        } else if (this.clusterSub === 'readouts') {
            let y1 = bodyY - this.detailScroll;
            const bs1On = s.belowSpeedLine1 !== 'off' && s.belowSpeedLine1 !== false;
            const bs2On = s.belowSpeedLine2 !== 'off' && s.belowSpeedLine2 !== false;
            y1 = this._drawSectionHeader(c, x, y1, colW, trRhmi(lang, 'Below Speedometer'), null, null, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Below speed Line 1 (top)'), belowSpeedSubForVehicle(1, vt, lang, tr, trRhmi),
                bs1On, () => this._setSetting('belowSpeedLine1', bs1On ? 'off' : 'efficiency'), accent, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Below speed Line 2 (bottom)'), belowSpeedSubForVehicle(2, vt, lang, tr, trRhmi),
                bs2On, () => this._setSetting('belowSpeedLine2', bs2On ? 'off' : 'power'), accent, clip);
            y1 = this._drawSectionHeader(c, x, y1 + 8, colW, trRhmi(lang, 'Bottom Corners'), null, null, clip);
            y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Bottom-left indicator'),
                this._settingOptionLabel('cornerLeftDisplay', s.cornerLeftDisplay || 'auto', lang, vt),
                () => this.openPicker('cornerLeftDisplay', trRhmi(lang, 'Bottom-left indicator')), clip);
            y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Bottom-right indicator'),
                this._settingOptionLabel('cornerRightDisplay', s.cornerRightDisplay || 'auto', lang, vt),
                () => this.openPicker('cornerRightDisplay', trRhmi(lang, 'Bottom-right indicator')), clip);

            let y2 = bodyY - this.detailScroll;
            y2 = this._drawSectionHeader(c, col2X, y2, colW, trRhmi(lang, 'Gauges & Indicators'), null, null, clip);
            if (isSettingVisibleForVehicle('gearDisplay', vt, vehOpts)) {
                y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Current gear (1-8 in D)'), 'gearDisplay', [
                    ['next_to_d', tr(lang, 'cid.short.nextToD', 'Next to D')],
                    ['below_speed', trRhmi(lang, 'Below speed')],
                    ['off', trRhmi(lang, 'Off')],
                ], accent, clip);
            }
            y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Friction brake indicator'), 'brakeIndicator', [
                ['auto', trRhmi(lang, 'Auto')],
                ['bar_num', tr(lang, 'cid.short.barForce', 'Bar + Force')],
                ['bar_only', trRhmi(lang, 'Bar only')],
                ['off', trRhmi(lang, 'Off')],
            ], accent, clip);
            y2 = this._drawCheckRow(c, col2X, y2, colW, trRhmi(lang, 'Cabin temperature'), null,
                s.cabinTempDisplay !== false, () => this._toggleSetting('cabinTempDisplay'), accent, clip);
            if (isSettingVisibleForVehicle('hvSocGauge', vt, vehOpts)) {
                y2 = this._drawCheckRow(c, col2X, y2, colW, trRhmi(lang, 'HV battery % on gauge'), null,
                    s.hvSocGauge !== false, () => this._toggleSetting('hvSocGauge'), accent, clip);
            }
            if (isSettingVisibleForVehicle('tempGaugeOverlay', vt, vehOpts)) {
                y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'Temperature on gauge'),
                    this._settingOptionLabel('tempGaugeOverlay', s.tempGaugeOverlay || 'auto', lang, vt),
                    () => this.openPicker('tempGaugeOverlay', trRhmi(lang, 'Temperature on gauge')), clip);
            }
            if (isSettingVisibleForVehicle('iceChargeBar', vt, vehOpts)) {
                y2 = this._drawCheckRow(c, col2X, y2, colW, trRhmi(lang, 'Engine battery-charge bar (PHEV)'), null,
                    s.iceChargeBar !== false, () => this._toggleSetting('iceChargeBar'), accent, clip);
            }
            maxBottom = Math.max(y1, y2) + this.detailScroll;
        } else {
            // Style & Position
            let y1 = bodyY - this.detailScroll;
            y1 = this._drawSectionHeader(c, x, y1, colW, tr(lang, 'cid.hdr.styleCalls', 'Style & Calls'), null, null, clip);
            y1 = this._drawSegmentRow(c, x, y1, colW, trRhmi(lang, 'Cluster layout'), 'clusterLayout', [
                ['auto', tr(lang, 'cid.short.auto', 'Automatic')],
                ['standard', tr(lang, 'cid.short.standard', 'Standard')],
                ['m_compat', tr(lang, 'cid.short.mSport', 'M Sport')],
            ], accent, clip);
            const clDesc = tr(
                lang,
                'cid.desc.clusterLayout',
                'Matches your BMW\'s factory gauge style so Cluster+ shifts readouts around M gauges and indicators cleanly (does not change BMW\'s cluster theme).'
            );
            const clLines = c.wrapText(clDesc, 21, colW - 28, { font: 'label' }, 3);
            for (let li = 0; li < clLines.length; li++) {
                c.text(clLines[li], x + 14, y1 + 25 + li * 28, 21, COL.textMute, { font: 'label' });
            }
            y1 += clLines.length * 28 + 14;
            c.fillRect(x, y1 - 1, colW, 1, COL.hairline);
            y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Hide cluster overlay during phone calls'), null,
                s.clusterCallYield === true, () => this._toggleSetting('clusterCallYield'), accent, clip);
            y1 = this._drawSectionHeader(c, x, y1 + 8, colW, trRhmi(lang, 'Position & Calibration'), null, null, clip);
            y1 = this._drawPickerRow(
                c, x, y1, colW,
                trRhmi(lang, 'Backdrop curve calibration'),
                tr(lang, 'cid.sub.backdropCal', 'Fine-tune album backdrop edge alignment'),
                () => this.setClusterSub('cal'),
                clip
            );

            let y2 = bodyY - this.detailScroll;
            y2 = this._drawSectionHeader(c, col2X, y2, colW, trRhmi(lang, 'Position'), tr(lang, 'cid.act.resetZero', 'Reset 0 px'), () => {
                this._setSettingsBatch({ clusterNudgeX: 0, clusterNudgeY: 0 });
                this.showToast(tr(lang, 'cid.toast.clReset', 'Cluster offsets reset to 0 px'));
            }, clip);
            y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Cluster readout X offset'), 'clusterNudgeX', -12, 12, 4, fmtSignedPx(s.clusterNudgeX), accent, clip);
            y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Cluster readout Y offset'), 'clusterNudgeY', -12, 12, 4, fmtSignedPx(s.clusterNudgeY), accent, clip);

            // Gear digit 1px position adjustment (multi-gear ICE/PHEV only; gated by first-time safety notice)
            if (isSettingVisibleForVehicle('gearDigitX', vt, vehOpts)) {
                const curGearX = (s.gearDigitX !== undefined && s.gearDigitX !== null && isFinite(Number(s.gearDigitX)))
                    ? Math.round(Number(s.gearDigitX))
                    : 1461;
                const gearUnlocked = this._isGearDigitUnlocked();
                y2 = this._drawSectionHeader(
                    c, col2X, y2 + 8, colW,
                    trRhmi(lang, 'Gear digit position (Next to D)'),
                    curGearX !== 1461 ? tr(lang, 'cid.act.reset1461', 'Reset 1461 px') : null,
                    curGearX !== 1461 ? () => {
                        this._setSetting('gearDigitX', 1461);
                        this.showToast(tr(lang, 'cid.toast.gearReset', 'Gear digit position reset to 1461 px'));
                    } : null,
                    clip
                );
                if (gearUnlocked) {
                    y2 = this._drawSliderRow(c, col2X, y2, colW, tr(lang, 'cid.gear.posLbl', 'Horizontal position (1 px step)'), 'gearDigitX', 1429, 1463, 1, curGearX + ' px', accent, clip);
                } else {
                    y2 = this._drawPickerRow(
                        c, col2X, y2, colW,
                        tr(lang, 'cid.gear.unlockLbl', 'Adjust gear digit position ({0} px)', curGearX),
                        tr(lang, 'cid.gear.unlockSub', 'Tap to review safety notice & unlock 1 px adjustment'),
                        () => this.openGearDigitWarning(lang),
                        clip
                    );
                }
            }
            maxBottom = Math.max(y1, y2) + this.detailScroll;
        }

        this._endDetailScroll(c, clip, maxBottom - bodyY + 12);
    }

    // ---- INTEGRATED BACKDROP CURVE CALIBRATOR ----

    _renderBackdropCalDetail(c, x, w, lang, accent) {
        const cal = this.getCalState();
        const isBottom = cal.curve === 'bottom';
        const topY = 18;

        // Back button + Save + Reset
        const backBtnW = 258;
        c.fillRect(x, topY + 1, backBtnW, 54, COL.btnBg);
        c.strokeRect(x, topY + 1, backBtnW, 54, 1, COL.btnBorder);
        this._drawChevronLeft(c, x + 22, topY + 28, COL.textPri);
        c.textClipped(tr(lang, 'cid.act.backCluster', 'Back to Cluster'), x + 38, topY + 37, 23, COL.textPri, backBtnW - 48, { font: 'label' });
        this._addHit(x, topY + 1, backBtnW, 54, () => this.setClusterSub('style'));

        c.textClipped(trRhmi(lang, 'Backdrop Calibration'), x + backBtnW + 20, topY + 38, 28, '#ffffff', 360, { font: 'label' });

        const saveW = 286, resetW = 292;
        const resetX = x + w - resetW;
        const saveX = resetX - saveW - 12;
        c.fillRect(saveX, topY + 1, saveW, 54, accent.fill);
        c.strokeRect(saveX, topY + 1, saveW, 54, 1, accent.hex);
        c.textClipped(trRhmi(lang, 'Save Calibration to File'), saveX + saveW / 2, topY + 37, 22, '#ffffff', saveW - 16, { font: 'bold', align: 'center' });
        this._addHit(saveX, topY + 1, saveW, 54, () => {
            if (this.actions.calSave) this.actions.calSave();
            this.showToast(tr(lang, 'ui.cal.fileSaved', 'Calibration file saved'));
        });

        c.fillRect(resetX, topY + 1, resetW, 54, COL.btnBg);
        c.strokeRect(resetX, topY + 1, resetW, 54, 1, COL.btnBorder);
        c.textClipped(trRhmi(lang, 'Reset to Default Curves'), resetX + resetW / 2, topY + 37, 22, COL.textPri, resetW - 16, { font: 'label', align: 'center' });
        this._addHit(resetX, topY + 1, resetW, 54, () => {
            if (this.actions.calReset) this.actions.calReset();
            this.requestRedraw();
        });

        c.fillRect(x, 84, w, 1, COL.hairlineStrong);

        // Edge selector bar
        const edgeOpts = CAL_CURVES.map((k) => [k, tr(lang, 'calCurve.' + k, CAL_CURVE_LABELS[k] || k)]);
        this._drawSegmentBar(c, x, 98, w, 56, cal.curve, edgeOpts, (v) => {
            if (this.actions.calSetCurve) this.actions.calSetCurve(v);
            this.requestRedraw();
        }, accent, null);

        // 2-column control layout
        const colW = Math.floor((w - 36) / 2);
        const col2X = x + colW + 36;
        const py = 172;

        // Left: Point status + step size + prev/next + add/remove
        c.fillGradV(x, py, colW, 120, COL.panelTop, COL.panelBot);
        c.strokeRect(x, py, colW, 120, 1, COL.border);
        const curEdgeLbl = tr(lang, 'calCurve.' + cal.curve, CAL_CURVE_LABELS[cal.curve] || cal.curve);
        const titleLine = curEdgeLbl + (isBottom ? '' : tr(lang, 'ui.cal.pointLabel', '  Point {0}/{1}', cal.pointIdx + 1, cal.count));
        const coordLine = (isBottom ? tr(lang, 'ui.cal.bottomY', 'Bottom Y: {0}', cal.y) : ('X: ' + cal.x + '   Y: ' + cal.y)) +
            (cal.saved ? tr(lang, 'ui.cal.savedBadge', '   [Saved]') : tr(lang, 'ui.cal.unsavedBadge', '   [Unsaved]'));
        c.textClipped(titleLine, x + 22, py + 46, 28, '#ffffff', colW - 44, { font: 'bold' });
        c.textClipped(coordLine, x + 22, py + 90, 25, COL.textSec, colW - 44, { font: 'label' });

        // Step size bar
        c.text(tr(lang, 'cid.cal.stepSize', 'STEP SIZE').toUpperCase(), x, py + 154, 21, COL.textMute, { font: 'bold' });
        this._drawSegmentBar(
            c, x, py + 166, colW, 54, cal.step,
            CAL_STEPS.map((st) => [st, st + ' px']),
            (st) => { if (this.actions.calSetStep) this.actions.calSetStep(st); this.requestRedraw(); },
            accent, null
        );

        // Prev / Next + Add / Remove buttons
        const bw2 = Math.floor((colW - 16) / 2);
        const drawActionBtn = (bx, by, bw, bh, lbl, enabled, fn) => {
            c.fillRect(bx, by, bw, bh, enabled ? COL.btnBg : '#0b0c0f');
            c.strokeRect(bx, by, bw, bh, 1, enabled ? COL.btnBorder : [255, 255, 255, 24]);
            c.textClipped(lbl, bx + bw / 2, by + Math.round(bh / 2) + 8, 23, enabled ? COL.textPri : COL.textDim, bw - 18, { font: 'label', align: 'center' });
            if (enabled) this._addHit(bx, by, bw, bh, fn);
        };
        drawActionBtn(x, py + 236, bw2, 58, trRhmi(lang, 'Previous Point'), !isBottom && cal.count > 1, () => {
            if (this.actions.calPrev) this.actions.calPrev();
            this.requestRedraw();
        });
        drawActionBtn(x + bw2 + 16, py + 236, bw2, 58, trRhmi(lang, 'Next Point'), !isBottom && cal.count > 1, () => {
            if (this.actions.calNext) this.actions.calNext();
            this.requestRedraw();
        });
        drawActionBtn(x, py + 308, bw2, 58, trRhmi(lang, 'Add Control Point'), !isBottom && cal.count < 40, () => {
            if (this.actions.calAdd) this.actions.calAdd();
            this.requestRedraw();
        });
        drawActionBtn(x + bw2 + 16, py + 308, bw2, 58, trRhmi(lang, 'Remove Selected Point'), !isBottom && cal.count > 2, () => {
            if (this.actions.calDel) this.actions.calDel();
            this.requestRedraw();
        });
        c.textClipped(cal.path || '', x, py + 386, 20, COL.textMute, colW, { font: 'label' });

        // Right: Tactile directional nudge pad
        const padW = 256, padH = 98;
        const padCx = col2X + Math.floor(colW / 2);
        const padCy = py + 195;
        drawActionBtn(padCx - padW / 2, padCy - padH - 60, padW, padH, tr(lang, 'ui.cal.upBtn', 'Move Up (Y -{0})', cal.step), true, () => {
            if (this.actions.calNudge) this.actions.calNudge(0, -cal.step);
            this.requestRedraw();
        });
        drawActionBtn(padCx - padW - 22, padCy - padH / 2, padW, padH, tr(lang, 'ui.cal.leftBtn', 'Move Left (X -{0})', cal.step), !isBottom, () => {
            if (this.actions.calNudge) this.actions.calNudge(-cal.step, 0);
            this.requestRedraw();
        });
        drawActionBtn(padCx + 22, padCy - padH / 2, padW, padH, tr(lang, 'ui.cal.rightBtn', 'Move Right (X +{0})', cal.step), !isBottom, () => {
            if (this.actions.calNudge) this.actions.calNudge(cal.step, 0);
            this.requestRedraw();
        });
        drawActionBtn(padCx - padW / 2, padCy + 60, padW, padH, tr(lang, 'ui.cal.downBtn', 'Move Down (Y +{0})', cal.step), true, () => {
            if (this.actions.calNudge) this.actions.calNudge(0, cal.step);
            this.requestRedraw();
        });
    }

    // ---- HUD DETAIL ----

    _renderHudDetail(c, x, w, model, lang, accent, s, modes) {
        const topY = 16;
        const hudLbl = tr(lang, 'cid.mode.hudLabel', 'HUD MODE').toUpperCase();
        const hudBarX = x + Math.max(140, Math.ceil(c.textWidth(hudLbl, 21, { font: 'bold' })) + 20);
        c.text(hudLbl, x, topY + 36, 21, COL.textMute, { font: 'bold' });
        this._drawSegmentBar(
            c, hudBarX, topY + 1, 290, 54,
            modes.hudMode,
            [['on', trRhmi(lang, 'On')], ['off', trRhmi(lang, 'Off')]],
            (v) => this._setSetting('hudMode', v),
            accent, null
        );
        if (modes.wantHud) {
            const lbl = tr(lang, 'cid.act.centerPos', 'Center Position (0, 0)');
            const tw = c.textWidth(lbl, 22, { font: 'label' });
            const rw = Math.min(360, Math.ceil(tw) + 22);
            c.textClipped(lbl, x + w, topY + 36, 22, [255, 255, 255, 195], rw, { font: 'label', align: 'right' });
            const uw = Math.min(rw - 12, tw);
            c.fillRect(x + w - uw, topY + 42, uw, 1, [255, 255, 255, 110]);
            this._addHit(x + w - rw, topY + 2, rw, 50, () => {
                this._setSettingsBatch({ hudNudgeX: 0, hudNudgeY: 0 });
                this.showToast(tr(lang, 'cid.toast.hudReset', 'HUD position centered'));
            });
        }
        c.fillRect(x, 84, w, 1, COL.hairlineStrong);

        const bodyY = 94;
        const bodyH = this.h - bodyY - this._detailBottomPad();
        if (!modes.wantHud) {
            this._renderPausedPane(
                c, x, bodyY, w, bodyH,
                tr(lang, 'cid.paused.hudTitle', 'Head-Up Display Overlays Off'),
                tr(lang, 'cid.paused.hudDesc', 'Showing the stock BMW Head-Up Display. Switch HUD Mode to On above to configure.')
            );
            return;
        }

        const clip = this._beginDetailScroll(c, x, bodyY, w, bodyH);
        const colGap = 40;
        const colW = Math.floor((w - colGap) / 2);
        const col2X = x + colW + colGap;

        const units = (model && model.units) || { system: 'us', tempUnit: 'F' };
        const vt = this._vehicleType(model, s);
        let y1 = bodyY - this.detailScroll;
        y1 = this._drawSectionHeader(c, x, y1, colW, tr(lang, 'cid.hdr.navAlerts', 'Navigation & Alerts'), null, null, clip);
        y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'HUD during navigation'),
            this._settingOptionLabel('hudNavMode', s.hudNavMode || 'own_nav_minimap', lang, vt),
            () => this.openPicker(
                'hudNavMode',
                trRhmi(lang, 'HUD during navigation'),
                tr(lang, 'cid.desc.hudNavMode', "Cluster+ HUD cannot appear alongside BMW's stock navigation display, and intersection mini-maps cannot be rebuilt on Cluster+ HUD.")
            ), clip);
        y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Road & hazard alerts'),
            this._settingOptionLabel('hudNavAlerts', s.hudNavAlerts || 'show_and_yield', lang, vt),
            () => this.openPicker(
                'hudNavAlerts',
                trRhmi(lang, 'Road & hazard alerts'),
                tr(lang, 'cid.desc.hudNavAlerts', 'Collision warnings, takeover requests, and calls always use BMW HUD. Immediate alerts also include urgent BMW warnings; road hazards stay on Cluster+ HUD.')
            ), clip);
        y1 = this._drawSectionHeader(c, x, y1 + 10, colW, trRhmi(lang, 'Lead-car headway'), null, null, clip);
        y1 = this._drawHeadwayPreviewCards(c, x, y1 + 10, colW, s.hudHeadway || 'full', units, lang, accent, clip);

        let y2 = bodyY - this.detailScroll;
        const compactOpts = { compact: true };
        y2 = this._drawSectionHeader(c, col2X, y2, colW, tr(lang, 'cid.hdr.hudDisplay', 'Display & Theme'), null, null, clip, compactOpts);
        y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'Right telemetry slot'),
            this._settingOptionLabel('hudRightSlot', s.hudRightSlot || 'auto', lang, vt),
            () => this.openPicker(
                'hudRightSlot',
                trRhmi(lang, 'Right telemetry slot'),
                tr(lang, 'cid.desc.hudRightSlot', 'Choose the live readout shown on the right side of the lower HUD bar.')
            ), clip, compactOpts);
        y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'HUD accent color'),
            this._settingOptionLabel('hudColorTheme', s.hudColorTheme || 'auto', lang, vt),
            () => this.openPicker(
                'hudColorTheme',
                trRhmi(lang, 'HUD accent color'),
                tr(lang, 'cid.desc.hudColorTheme', 'Sets the accent tint for the HUD horizon bar, turn countdown, and power gauge while keeping warnings and safety indicators unchanged.')
            ), clip, compactOpts);
        y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'Left-side layout'),
            this._settingOptionLabel('hudLeftYield', s.hudLeftYield || 'auto', lang, vt),
            () => this.openPicker(
                'hudLeftYield',
                trRhmi(lang, 'Left-side layout'),
                tr(lang, 'cid.desc.hudLeftYield', 'Automatically leaves space on the left side of the HUD when BMW Assisted Driving or M View is active.')
            ), clip, compactOpts);
        y2 = this._drawSectionHeader(c, col2X, y2 + 4, colW, trRhmi(lang, 'Position'), null, null, clip, compactOpts);
        y2 = this._drawSliderRow(c, col2X, y2, colW, tr(lang, 'cid.hud.offsetX', 'Horizontal offset'), 'hudNudgeX', -40, 40, 10, fmtSignedPx(s.hudNudgeX), accent, clip, compactOpts);
        y2 = this._drawSliderRow(c, col2X, y2, colW, tr(lang, 'cid.hud.offsetY', 'Vertical offset'), 'hudNudgeY', -40, 40, 10, fmtSignedPx(s.hudNudgeY), accent, clip, compactOpts);

        this._endDetailScroll(c, clip, Math.max(y1, y2) + this.detailScroll - bodyY + 12);
    }

    _drawHeadwayPreviewCards(c, x, y, w, activeVal, units, lang, accent, clip) {
        const isMetric = Boolean(units && units.system === 'metric');
        const distTxt = isMetric ? '50 m' : '164 ft';
        const deltaTxt = isMetric ? '-6 km/h' : '-4 mph';
        const cards = [
            { val: 'full', label: tr(lang, 'cid.mode.full', 'Full') },
            { val: 'compact', label: tr(lang, 'cid.short.compact', 'Compact') },
            { val: 'off', label: trRhmi(lang, 'Off') },
        ];
        const gap = 14;
        const cardW = Math.floor((w - gap * 2) / 3);
        const cardH = 192;
        const prevH = 128;

        for (let i = 0; i < cards.length; i++) {
            const item = cards[i];
            const sel = activeVal === item.val;
            const cx0 = x + i * (cardW + gap);

            // Card frame
            c.fillGradV(cx0, y, cardW, cardH, sel ? COL.panelHoverTop : COL.panelTop, sel ? COL.panelHoverBot : COL.panelBot);
            c.strokeRect(cx0, y, cardW, cardH, sel ? 2 : 1, sel ? accent.hex : COL.border);
            c.fillRect(cx0, y, cardW, 3, sel ? accent.hex : [255, 255, 255, 22]);

            // Dark HUD windshield preview area (shows only the widget itself)
            const px = cx0 + 8, py = y + 10, pw = cardW - 16, ph = prevH - 12;
            const boxCx = px + Math.round(pw / 2);
            c.fillRect(px, py, pw, ph, '#06090f');
            c.strokeRect(px, py, pw, ph, 1, [255, 255, 255, 22]);

            if (item.val === 'off') {
                c.text(tr(lang, 'cid.hud.noBadge', 'No badge'), boxCx, py + Math.round(ph / 2) + 8, 22, COL.textDim, { font: 'label', align: 'center' });
            } else {
                // Vector miniature of the real HUD headway badge:
                //   Full: 2 lines ([car icon] 1.8s + distance & closing speed)
                //   Compact: 1 clean line ([car icon] 1.8s only)
                const cyan = '#38c7ff';
                const softBlue = '#9ec5eb';
                const amber = '#ffb347';
                const timeW = c.textWidth('1.8s', 30, { font: 'bold' });
                const iconW = 25;
                const row1Tot = iconW + 10 + timeW;
                const icX = px + Math.round((pw - row1Tot) / 2);
                const icY = item.val === 'full' ? (py + 22) : (py + Math.round((ph - 28) / 2));
                // Rear-car silhouette (scaled 1.35x from real HUD)
                c.polyline([[icX + 5, icY + 2], [icX + 20, icY + 2], [icX + 24, icY + 10], [icX + 1, icY + 10], [icX + 5, icY + 2]], 2, cyan);
                c.fillRect(icX + 1, icY + 10, 23, 6, cyan);
                c.fillRect(icX + 2, icY + 16, 4, 3, cyan);
                c.fillRect(icX + 19, icY + 16, 4, 3, cyan);
                // 2 tapered perspective headway range bars
                c.fillRect(icX + 4, icY + 21, 17, 2, cyan);
                c.fillRect(icX + 1, icY + 26, 23, 2, cyan);

                // Row 1: headway timer '1.8s'
                c.text('1.8s', icX + iconW + 10, icY + 26, 30, cyan, { font: 'bold' });

                // Row 2: distance + amber closing speed (Full mode only)
                if (item.val === 'full') {
                    const row2Y = py + 88;
                    const dW = c.textWidth(distTxt, 20, { font: 'bold' });
                    const dlW = c.textWidth(deltaTxt, 20, { font: 'bold' });
                    const tot = dW + 10 + dlW;
                    const sx = px + Math.round((pw - tot) / 2);
                    c.text(distTxt, sx, row2Y, 20, softBlue, { font: 'bold' });
                    c.text(deltaTxt, sx + dW + 10, row2Y, 20, amber, { font: 'bold' });
                }
            }

            // Bottom label strip with radio dot
            const footY = y + prevH;
            const footH = cardH - prevH;
            c.fillRect(cx0 + 1, footY, cardW - 2, 1, COL.hairline);
            const lblW = Math.min(cardW - 56, c.textWidth(item.label, 25, { font: sel ? 'bold' : 'label' }));
            const grpW = 28 + 10 + lblW;
            const gx0 = cx0 + Math.round((cardW - grpW) / 2);
            this._drawRadio(c, gx0 + 13, footY + Math.round(footH / 2), sel, accent);
            c.textClipped(item.label, gx0 + 36, footY + Math.round(footH / 2) + 9, 25, sel ? '#ffffff' : COL.textSec, cardW - 54, { font: sel ? 'bold' : 'label' });

            this._addHit(cx0, y, cardW, cardH, () => this._setSetting('hudHeadway', item.val), { clip });
        }

        return y + cardH + 6;
    }

    // ---- ALERTS DETAIL ----

    _renderAlertsDetail(c, x, w, model, lang, accent, s, modes) {
        const units = (model && model.units) || { system: 'us', tempUnit: 'F' };
        const topY = 16;
        const alLbl = trRhmi(lang, 'Alerts').toUpperCase();
        const alBarX = x + Math.max(122, Math.ceil(c.textWidth(alLbl, 21, { font: 'bold' })) + 20);
        c.text(alLbl, x, topY + 36, 21, COL.textMute, { font: 'bold' });
        this._drawSegmentBar(
            c, alBarX, topY + 1, 290, 54,
            modes.alertsEnabled ? 'on' : 'off',
            [['on', trRhmi(lang, 'On')], ['off', trRhmi(lang, 'Off')]],
            (v) => this._setSetting('alertsEnabled', v === 'on'),
            accent, null
        );
        if (modes.alertsEnabled) {
            const tabs = [
                ['monitors', tr(lang, 'cid.tab.monitors', 'Monitors & Thresholds')],
                ['previews', trRhmi(lang, 'Preview Alerts')],
            ];
            let totalW = 0;
            for (let i = 0; i < tabs.length; i++) {
                totalW += Math.max(134, Math.ceil(c.textWidth(tabs[i][1], 24, { font: 'bold' })) + 34) + 4;
            }
            this._drawSubTabs(c, x + w - totalW, topY + 1, tabs, this.alertsSub, (id) => this.setAlertsSub(id), accent);
        } else {
            c.textClipped(tr(lang, 'cid.paused.prefsSaved', 'Paused · Preferences saved'),
                x + w, topY + 36, 22, COL.textMute, w - 440, { font: 'label', align: 'right' });
        }
        c.fillRect(x, 84, w, 1, COL.hairlineStrong);

        const bodyY = 94;
        const bodyH = this.h - bodyY - this._detailBottomPad();
        const vt = this._vehicleType(model, s);
        const vehOpts = this._vehicleOpts(model, s);
        if (!modes.alertsEnabled) {
            const cnt = countActiveAlertMonitors(s, vt).active;
            const hasThresh = isSettingVisibleForVehicle('coldOilC', vt, vehOpts);
            this._renderPausedPane(
                c, x, bodyY, w, bodyH,
                tr(lang, 'cid.paused.alTitle', 'Smart Alerts Paused'),
                hasThresh
                    ? tr(lang, 'cid.paused.alDesc', 'Your {0} alert categories and temperature thresholds are preserved. Switch Alerts back On anytime without reconfiguring them.', cnt)
                    : tr(lang, 'cid.paused.alDescBev', 'Your {0} alert categories are preserved. Switch Alerts back On anytime without reconfiguring them.', cnt)
            );
            return;
        }

        const clip = this._beginDetailScroll(c, x, bodyY, w, bodyH);
        const colGap = 40;
        const colW = Math.floor((w - colGap) / 2);
        const col2X = x + colW + colGap;
        let maxBottom = bodyY;

        if (this.alertsSub === 'monitors') {
            let y1 = bodyY - this.detailScroll;
            y1 = this._drawSectionHeader(c, x, y1, colW, trRhmi(lang, 'Alert Categories'), null, null, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Tire pressure, temp & slow-leak alerts'), null,
                s.alertTires !== false, () => this._toggleSetting('alertTires'), accent, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, alertThermalsLabelForVehicle(vt, lang, tr, trRhmi), null,
                s.alertThermals !== false, () => this._toggleSetting('alertThermals'), accent, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, alertElectricalLabelForVehicle(vt, lang, tr, trRhmi), null,
                s.alertElectrical !== false, () => this._toggleSetting('alertElectrical'), accent, clip);
            y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Downhill brake heat alert'), null,
                s.alertBrakes !== false, () => this._toggleSetting('alertBrakes'), accent, clip);
            if (isSettingVisibleForVehicle('alertColdRpm', vt, vehOpts)) {
                y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Cold engine high-RPM warning'), null,
                    s.alertColdRpm === true, () => this._toggleSetting('alertColdRpm'), accent, clip);
            }

            let y2 = bodyY - this.detailScroll;
            if (isSettingVisibleForVehicle('coldOilC', vt, vehOpts)) {
                y2 = this._drawSectionHeader(c, col2X, y2, colW, trRhmi(lang, 'Temperature Thresholds'), null, null, clip);
                y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Warm oil threshold'), 'coldOilC', 65, 85, 5, fmtTempThresh(s.coldOilC != null ? s.coldOilC : 75, units), accent, clip);
                y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Oil warning temperature'), 'oilWarnC', 105, 135, 5, fmtTempThresh(s.oilWarnC != null ? s.oilWarnC : 118, units), accent, clip);
                y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Coolant warning temperature'), 'coolantWarnC', 95, 120, 3, fmtTempThresh(s.coolantWarnC != null ? s.coolantWarnC : 108, units), accent, clip);
                if (isSettingVisibleForVehicle('gearboxWarnC', vt, vehOpts)) {
                    y2 = this._drawSliderRow(c, col2X, y2, colW, trRhmi(lang, 'Gearbox warning temperature'), 'gearboxWarnC', 90, 125, 5, fmtTempThresh(s.gearboxWarnC != null ? s.gearboxWarnC : 105, units), accent, clip);
                }
            } else {
                y2 = this._drawSectionHeader(c, col2X, y2, colW, tr(lang, 'cid.hdr.hvThermalLimits', 'Battery Thermal Limits'), null, null, clip);
                c.textClipped(tr(lang, 'cid.al.hvHighLimit', 'HV battery high warning'), col2X + 14, y2 + 47, 26, COL.textSec, colW - 180, { font: 'label' });
                c.textClipped(fmtTempThresh(42, units), col2X + colW - 14, y2 + 47, 26, COL.textPri, 150, { font: 'bold', align: 'right' });
                c.fillRect(col2X, y2 + 74, colW, 1, COL.hairline);
                y2 += 76;
                c.textClipped(tr(lang, 'cid.al.hvColdLimit', 'HV battery cold warning'), col2X + 14, y2 + 47, 26, COL.textSec, colW - 180, { font: 'label' });
                c.textClipped(fmtTempThresh(0, units), col2X + colW - 14, y2 + 47, 26, COL.textPri, 150, { font: 'bold', align: 'right' });
                c.fillRect(col2X, y2 + 74, colW, 1, COL.hairline);
                y2 += 84;
                const noteLines = c.wrapText(
                    tr(lang, 'cid.al.hvLimitNote', 'High-voltage battery thermal alerts trigger automatically outside normal operating temperatures.'),
                    22, colW - 28, { font: 'label' }, 3
                );
                for (let nl = 0; nl < noteLines.length; nl++) {
                    c.text(noteLines[nl], col2X + 14, y2 + 24 + nl * 30, 22, COL.textMute, { font: 'label' });
                }
                y2 += noteLines.length * 30 + 18;
            }
            maxBottom = Math.max(y1, y2) + this.detailScroll;
        } else {
            let y = bodyY - this.detailScroll;
            const rem = model && model.alertPreviewRemSec ? model.alertPreviewRemSec : 0;
            const vehList = (model && Array.isArray(model.previewAlerts) && rem > 0)
                ? model.previewAlerts
                : (model && model.previewAlert && rem > 0 ? [model.previewAlert] : []);
            const navList = (model && Array.isArray(model.previewHudNavAlerts) && rem > 0)
                ? model.previewHudNavAlerts
                : (model && model.previewHudNavAlert && rem > 0 ? [model.previewHudNavAlert] : []);
            const pList = vehList.concat(navList);
            const pa = pList[0] || null;
            const activeKeys = (model && Array.isArray(model.activePreviewKeys) && rem > 0)
                ? model.activePreviewKeys
                : ((pa && model && model.activePreviewKey) ? [model.activePreviewKey] : []);
            const hasAny = activeKeys.length > 0 || Boolean(pa);

            // Active Preview status row + Clear button
            c.text(trRhmi(lang, 'Active Alert Preview').toUpperCase(), x + 14, y + 28, 20, COL.textMute, { font: 'bold' });
            const stText = activeKeys.length > 1
                ? tr(lang, 'ui.alertPrev.multiLeft', '{0} alerts cycling ({1}s left)', activeKeys.length, rem)
                : (pa
                    ? tr(lang, 'ui.alertPrev.left', '{0} ({1}s left)', (pa.hudText || pa.label || pa.title), rem)
                    : tr(lang, 'cid.alertPrev.multiHint', 'Select one or more alerts to cycle on cluster & HUD'));
            c.textClipped(stText, x + 14, y + 64, 26, hasAny ? COL.amberText : COL.textMute, w - 348, { font: 'label' });

            const clrW = 304;
            const clrX = x + w - clrW - 10;
            c.fillRect(clrX, y + 18, clrW, 50, hasAny ? accent.fill : '#0d0f13');
            c.strokeRect(clrX, y + 18, clrW, 50, 1, hasAny ? accent.hex : [255, 255, 255, 32]);
            c.textClipped(trRhmi(lang, 'Clear Active Preview'), clrX + clrW / 2, y + 51, 23, hasAny ? '#ffffff' : COL.textDim, clrW - 16, { font: 'label', align: 'center' });
            if (hasAny) {
                this._addHit(clrX, y + 18, clrW, 50, () => {
                    if (this.actions.clearAlertPreview) this.actions.clearAlertPreview();
                    this.requestRedraw();
                }, { clip });
            }
            c.fillRect(x, y + 84, w, 1, COL.hairlineStrong);
            y += 88;

            const drawPreviewGrid = (rows, startY) => {
                const rowH = 88;
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];
                    const col = i % 2;
                    const rIdx = Math.floor(i / 2);
                    const rx = col === 0 ? x : col2X;
                    const ry = startY + rIdx * rowH;
                    const isAct = activeKeys.indexOf(row.key) >= 0;
                    if (isAct) {
                        c.fillRect(rx, ry, colW, rowH - 1, accent.fill);
                        c.fillRect(rx, ry, 4, rowH - 1, accent.hex);
                    }
                    c.fillRect(rx + 16, ry + 37, 14, 14, row.sev === 'red' ? COL.red : COL.amber);
                    const rawTitleTxt = stripPreviewPrefix(trRhmi(lang, row.label));
                    const titleTxt = row.grp === 'HUD'
                        ? rawTitleTxt.replace(/\s*[\(（]HUD[\)）]\s*$/i, '')
                        : rawTitleTxt;
                    c.textClipped(titleTxt, rx + 44, ry + 40, 26, COL.textPri, colW - 196, { font: 'label' });
                    const sevTxt = row.grp === 'HUD'
                        ? (row.sev === 'red' ? tr(lang, 'cid.sev.hudCrit', 'HUD · Critical') : tr(lang, 'cid.sev.hudWarn', 'HUD · Warning'))
                        : (row.sev === 'red' ? tr(lang, 'cid.sev.crit', 'Critical') : tr(lang, 'cid.sev.warn', 'Warning'));
                    c.textClipped(sevTxt, rx + 44, ry + 71, 21, COL.textMute, colW - 196, { font: 'label' });
                    if (isAct) {
                        c.textClipped(tr(lang, 'ui.main.active', 'Active'),
                            rx + colW - 60, ry + 52, 22, '#ffffff', 102, { font: 'bold', align: 'right' });
                    }
                    this._drawCheckbox(c, rx + colW - 46, ry + Math.round((rowH - 34) / 2), isAct, accent);
                    c.fillRect(rx, ry + rowH - 1, colW, 1, COL.hairline);
                    this._addHit(rx, ry, colW, rowH, () => {
                        if (this.actions.triggerAlertPreview) this.actions.triggerAlertPreview(row.key);
                        this.requestRedraw();
                    }, { clip });
                }
                return startY + Math.ceil(rows.length / 2) * rowH;
            };

            // Section 1: Vehicle alert previews (adapted to powertrain)
            y = this._drawSectionHeader(c, x, y, w, tr(lang, 'cid.hdr.vehAlertsPrev', 'Vehicle Alerts'), null, null, clip);
            const visiblePreviews = ALERT_PREVIEW_ROWS.filter((row) => isAlertPreviewVisibleForVehicle(row.key, vt));
            y = drawPreviewGrid(visiblePreviews, y);

            // Section 2: Navigation & Road Hazard HUD previews (only when HUD is available)
            if (modes.hudAvailable) {
                y = this._drawSectionHeader(c, x, y + 12, w, tr(lang, 'cid.hdr.navAlertsPrev', 'Navigation & Road Alerts (HUD)'), null, null, clip);
                y = drawPreviewGrid(HUD_NAV_PREVIEW_ROWS, y);
            }
            maxBottom = y + this.detailScroll;
        }

        this._endDetailScroll(c, clip, maxBottom - bodyY + 12);
    }

    // ---- UNITS & SYSTEM DETAIL (WITH ABOUT + OPEN-SOURCE CREDITS) ----

    _renderSystemDetail(c, x, w, model, lang, accent, s) {
        const bodyY = 18;
        const bodyH = this.h - bodyY - this._detailBottomPad();
        const clip = this._beginDetailScroll(c, x, bodyY, w, bodyH);
        const colGap = 40;
        const colW = Math.floor((w - colGap) / 2);
        const col2X = x + colW + colGap;

        // Left column: Language & Vehicle + About (Version, Repo, Open-Source Credits)
        let y1 = bodyY - this.detailScroll;
        y1 = this._drawSectionHeader(c, x, y1, colW, trRhmi(lang, 'Language & Vehicle'), null, null, clip);
        y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Language'),
            this._settingOptionLabel('language', s.language || 'auto', lang),
            () => this.openPicker('language', trRhmi(lang, 'Language')), clip);
        y1 = this._drawPickerRow(c, x, y1, colW, trRhmi(lang, 'Vehicle type'),
            this._vehicleDisplayLabel(model, s, lang),
            () => this.openPicker(
                'vehicle',
                trRhmi(lang, 'Vehicle type'),
                tr(lang, 'cid.desc.vehicle', 'Automatically detected at startup from your BMW. Select a vehicle type below to override layouts and indicators.')
            ), clip);
        const detHud = model && model.profile ? model.profile.detectedHasHud : null;
        const forceHudSub = s.forceHud === true
            ? tr(lang, 'cid.sys.forceHudOn', 'Forced on (override active)')
            : (detHud === false
                ? tr(lang, 'cid.sys.forceHudAbsent', 'No HUD detected · Turn on to override')
                : (detHud === true
                    ? tr(lang, 'cid.sys.forceHudFound', 'Head-Up Display detected on vehicle')
                    : tr(lang, 'cid.sys.forceHudAuto', 'Auto-detected from vehicle')));
        y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Force Head-Up Display'), forceHudSub, s.forceHud === true, () => this._setSetting('forceHud', !(s.forceHud === true)), accent, clip);

        const dp = model && model.driverProfile ? model.driverProfile : null;
        const dpSub = (dp && dp.profileId)
            ? (s.driverProfileOwn === true
                ? tr(lang, 'cid.sys.profileOwn', 'Using this driver\'s own settings')
                : tr(lang, 'cid.sys.profileShared', 'Shared across all BMW driver profiles'))
            : tr(lang, 'cid.sys.profileNone', 'Sign in to a BMW driver profile to save separately');
        y1 = this._drawCheckRow(c, x, y1, colW, trRhmi(lang, 'Separate settings per driver profile'), dpSub, s.driverProfileOwn === true, () => {
            const nextOwn = !(s.driverProfileOwn === true);
            if (nextOwn && !(dp && dp.profileId)) {
                this.showToast(tr(lang, 'cid.sys.profileNoDriverToast', 'No active BMW driver profile detected yet'));
                return;
            }
            this._setSetting('driverProfileOwn', nextOwn);
        }, accent, clip);

        y1 = this._drawSectionHeader(c, x, y1 + 4, colW, trRhmi(lang, 'About'), null, null, clip);
        // Cluster+ Version (info row)
        c.textClipped(trRhmi(lang, 'Cluster+ Version'), x + 14, y1 + 43, 27, COL.textSec, colW - 196, { font: 'label' });
        c.textClipped('v' + this.appVersion, x + colW - 14, y1 + 43, 27, COL.textPri, 166, { font: 'bold', align: 'right' });
        c.fillRect(x, y1 + 64, colW, 1, COL.hairline);
        y1 += 66;

        // GitHub Repository (info row)
        c.textClipped(trRhmi(lang, 'GitHub Repository'), x + 14, y1 + 43, 27, COL.textSec, colW - 368, { font: 'label' });
        c.textClipped('github.com/chyiz/mgu-apps', x + colW - 14, y1 + 43, 24, COL.textSec, 356, { font: 'label', align: 'right' });
        c.fillRect(x, y1 + 64, colW, 1, COL.hairline);
        y1 += 66;

        // Open-Source Credits clickable row (opens popup screen!)
        y1 = this._drawPickerRow(
            c, x, y1, colW,
            trRhmi(lang, 'Open-Source Credits'),
            trRhmi(lang, 'Third-party licenses and attributions'),
            () => this.openCredits(),
            clip
        );

        // Right column: Units (adapted to vehicle powertrain)
        const vt = this._vehicleType(model, s);
        const vehOpts = this._vehicleOpts(model, s);
        let y2 = bodyY - this.detailScroll;
        y2 = this._drawSectionHeader(c, col2X, y2, colW, trRhmi(lang, 'Units'), null, null, clip);
        y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Units system'), 'unitSystem', [
            ['auto', trRhmi(lang, 'Auto')],
            ['us', 'US'],
            ['metric', tr(lang, 'cid.unit.metric', 'Metric')],
            ['uk', 'UK'],
        ], accent, clip);
        y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Temperature unit'), 'tempUnit', [
            ['auto', trRhmi(lang, 'Auto')],
            ['F', '°F'],
            ['C', '°C'],
        ], accent, clip);
        y2 = this._drawSegmentRow(c, col2X, y2, colW, pressUnitLabelForVehicle(vt, lang, tr, trRhmi), 'pressUnit', [
            ['auto', trRhmi(lang, 'Auto')],
            ['psi', 'psi'],
            ['bar', 'bar'],
        ], accent, clip);
        if (isSettingVisibleForVehicle('evEffUnit', vt, vehOpts)) {
            y2 = this._drawSegmentRow(c, col2X, y2, colW, trRhmi(lang, 'Electric efficiency unit'), 'evEffUnit', [
                ['auto', trRhmi(lang, 'Auto')],
                ['mi_kwh', 'mi/kWh'],
                ['kwh_100km', 'kWh/100km'],
                ['wh_mi', 'Wh/mi'],
            ], accent, clip);
        }
        if (isSettingVisibleForVehicle('fuelEffUnit', vt, vehOpts)) {
            y2 = this._drawPickerRow(c, col2X, y2, colW, trRhmi(lang, 'Fuel efficiency unit'),
                this._settingOptionLabel('fuelEffUnit', s.fuelEffUnit || 'auto', lang, vt),
                () => this.openPicker('fuelEffUnit', trRhmi(lang, 'Fuel efficiency unit')), clip);
        }

        this._endDetailScroll(c, clip, Math.max(y1, y2) + this.detailScroll - bodyY + 12);
    }

    // ---- DIAGNOSTICS DETAIL ----

    _renderDiagDetail(c, x, w, model, lang, accent, s) {
        const t = (model && model.telemetry) || {};
        const topY = 16;
        const btnH = 54;

        // Top action toolbar (4 balanced controls: Read UDS, 30s Probe, Export Logs, Demo picker)
        const gap = 12;
        const readLbl = this.actions.isReadingUds && this.actions.isReadingUds()
            ? tr(lang, 'ui.probe.reading', 'Reading UDS...')
            : trRhmi(lang, 'Read UDS Sensors Now');
        const readW = Math.min(290, Math.max(210, Math.ceil(c.textWidth(readLbl, 22, { font: 'label' })) + 30));
        c.fillRect(x, topY + 1, readW, btnH, accent.fill);
        c.strokeRect(x, topY + 1, readW, btnH, 1, accent.hex);
        c.textClipped(readLbl, x + readW / 2, topY + 37, 22, '#ffffff', readW - 18, { font: 'label', align: 'center' });
        this._addHit(x, topY + 1, readW, btnH, () => {
            if (this.actions.readUdsNow) this.actions.readUdsNow();
            this.showToast(tr(lang, 'ui.probe.reading', 'Reading UDS...'));
        });

        // Record 30s Probe button
        const probeRem = t.probeRemainingSec || 0;
        const probeLbl = probeRem > 0
            ? tr(lang, 'ui.probe.recording', 'Recording Probe ({0}s)...', probeRem)
            : tr(lang, 'cid.diag.probeShort', 'Record 30s Probe');
        const probeX = x + readW + gap;
        const probeW = Math.min(310, Math.max(215, Math.ceil(c.textWidth(probeLbl, 22, { font: 'label' })) + 30));
        c.fillRect(probeX, topY + 1, probeW, btnH, probeRem > 0 ? COL.amberFill : COL.btnBg);
        c.strokeRect(probeX, topY + 1, probeW, btnH, 1, probeRem > 0 ? [245, 158, 11, 175] : COL.btnBorder);
        c.textClipped(probeLbl, probeX + probeW / 2, topY + 37, 22, probeRem > 0 ? COL.amberText : COL.textPri, probeW - 18, { font: 'label', align: 'center' });
        this._addHit(probeX, topY + 1, probeW, btnH, () => {
            if (this.actions.startProbe) this.actions.startProbe();
            this.showToast(tr(lang, 'ui.probe.recording', 'Recording Probe ({0}s)...', 30));
        });

        // Export Logs button (LocalSend when installed, SSH file path fallback otherwise)
        const expLbl = trRhmi(lang, 'Export Logs');
        const expX = probeX + probeW + gap;
        const expW = Math.min(250, Math.max(175, Math.ceil(c.textWidth(expLbl, 22, { font: 'label' })) + 34));
        c.fillRect(expX, topY + 1, expW, btnH, COL.btnBg);
        c.strokeRect(expX, topY + 1, expW, btnH, 1, COL.btnBorder);
        c.textClipped(expLbl, expX + expW / 2, topY + 37, 22, COL.textPri, expW - 18, { font: 'label', align: 'center' });
        this._addHit(expX, topY + 1, expW, btnH, () => this.openLogExport());

        // Right-aligned Demo picker button (occupies remaining toolbar width cleanly)
        const demoVal = s.demo || 'auto';
        const demoLbl = this._settingOptionLabel('demo', demoVal, lang);
        const demoPrefix = tr(lang, 'ui.main.demo', 'Demo') + ': ';
        const minDemoX = expX + expW + gap;
        const maxDemoW = Math.max(210, x + w - minDemoX);
        const demoW = Math.min(maxDemoW, Math.max(220, Math.ceil(c.textWidth(demoPrefix + demoLbl, 22, { font: 'label' })) + 58));
        const demoX = x + w - demoW;
        c.fillRect(demoX, topY + 1, demoW, btnH, COL.btnBg);
        c.strokeRect(demoX, topY + 1, demoW, btnH, 1, COL.btnBorder);
        const prefW = c.textWidth(demoPrefix, 22, { font: 'label' });
        c.text(demoPrefix, demoX + 16, topY + 37, 22, COL.textMute, { font: 'label' });
        const demoForced = demoVal !== 'auto' && demoVal !== 'off';
        c.textClipped(demoLbl, demoX + 16 + prefW, topY + 37, 22, demoForced ? COL.amberText : '#ffffff', demoW - prefW - 46, { font: demoForced ? 'bold' : 'label' });
        this._drawChevronRight(c, demoX + demoW - 18, topY + 28, COL.textMute);
        this._addHit(demoX, topY + 1, demoW, btnH, () => this.openPicker('demo', trRhmi(lang, 'Demo data')));

        c.fillRect(x, 84, w, 1, COL.hairlineStrong);

        // Scrollable 2-column grouped diagnostic rows
        const bodyY = 92;
        const bodyH = this.h - bodyY - this._detailBottomPad();
        const clip = this._beginDetailScroll(c, x, bodyY, w, bodyH);
        const groups = this.getDiagGroups(model, lang) || [];
        const colGap = 36;
        const colW = Math.floor((w - colGap) / 2);
        const col2X = x + colW + colGap;

        let y = bodyY - this.detailScroll;
        for (let g = 0; g < groups.length; g++) {
            const grp = groups[g];
            y = this._drawSectionHeader(c, x, y, w, grp.title, null, null, clip);
            const rows = grp.rows || [];
            const rowH = 92;
            for (let i = 0; i < rows.length; i++) {
                const col = i % 2;
                const rIdx = Math.floor(i / 2);
                const rx = col === 0 ? x : col2X;
                const ry = y + rIdx * rowH;
                const rGroup = grp.title || '';
                const rTitle = rows[i].title || '';
                const rDetail = rows[i].detail || '--';
                if (this.diagModal && this.diagModal.group === rGroup && this.diagModal.title === rTitle) {
                    this.diagModal.detail = rDetail;
                }
                c.textClipped(rTitle, rx + 12, ry + 35, 22, COL.textMute, colW - 44, { font: 'label' });
                c.textClipped(rDetail, rx + 12, ry + 71, 24, COL.textPri, colW - 44, { font: 'label' });
                this._drawChevronRight(c, rx + colW - 18, ry + Math.round(rowH / 2), [255, 255, 255, 68]);
                c.fillRect(rx, ry + rowH - 1, colW, 1, COL.hairline);
                this._addHit(rx, ry, colW, rowH, () => this.openDiagDetail(rGroup, rTitle, rDetail), { clip });
            }
            y += Math.ceil(rows.length / 2) * rowH + 8;
        }

        this._endDetailScroll(c, clip, y + this.detailScroll - bodyY + 12);
    }

    // ==================== RIGHT-SIDE CASCADING CHOICE DRAWER ====================

    _renderPickerDrawer(c, lang, accent) {
        const pk = this.picker;
        const dx = this.w - DRAWER_W;
        const rawCurVal = this.settings ? this._getSetting(pk.key) : null;
        const curVal = resolveEffectiveOption(pk.key, rawCurVal, pk.vt || this._vehicleType());

        // Dim scrim covering left side — tapping outside closes drawer
        c.fillRect(0, 0, dx, this.h, COL.scrim);
        this._addHit(0, 0, dx, this.h, () => this.closeOverlay(), { focusable: false, overlay: true });

        // Drawer body
        c.fillGradV(dx, 0, DRAWER_W, this.h, COL.drawerTop, COL.drawerBot);
        c.fillRect(dx, 0, 1, this.h, COL.borderBright);

        // Header
        c.fillRect(dx + 1, 0, DRAWER_W - 1, 96, [0, 0, 0, 95]);
        c.fillRect(dx + 1, 96, DRAWER_W - 1, 1, COL.hairlineStrong);
        c.text(tr(lang, 'cid.drawer.select', 'SELECT OPTION').toUpperCase(), dx + 28, 32, 20, COL.textMute, { font: 'bold' });
        c.textClipped(pk.title, dx + 28, 74, 32, '#ffffff', DRAWER_W - 196, { font: 'label' });

        // Close button
        const closeW = 132, closeX = this.w - closeW - 24;
        c.fillRect(closeX, 23, closeW, 50, COL.btnBg);
        c.strokeRect(closeX, 23, closeW, 50, 1, COL.btnBorder);
        c.textClipped(tr(lang, 'cid.act.close', 'Close'), closeX + closeW / 2, 56, 24, COL.textPri, closeW - 14, { font: 'label', align: 'center' });
        this._addHit(closeX, 23, closeW, 50, () => this.closeOverlay(), { overlay: true });

        // Optional explanation banner above the choice list
        let listY = 98;
        if (pk.desc) {
            const dLines = c.wrapText(pk.desc, 23, DRAWER_W - 84, { font: 'label' }, 4);
            const boxX = dx + 26;
            const boxY = 112;
            const boxW = DRAWER_W - 52;
            const boxH = dLines.length * 32 + 28;
            c.fillRect(boxX, boxY, boxW, boxH, [255, 255, 255, 11]);
            c.strokeRect(boxX, boxY, boxW, boxH, 1, [255, 255, 255, 34]);
            c.fillRect(boxX, boxY, 3, boxH, accent.hex);
            for (let li = 0; li < dLines.length; li++) {
                c.text(dLines[li], boxX + 18, boxY + 35 + li * 32, 23, COL.textSec, { font: 'label' });
            }
            listY = boxY + boxH + 14;
            c.fillRect(dx + 1, listY - 1, DRAWER_W - 1, 1, COL.hairlineStrong);
        }

        // Scrollable option rows
        const listH = this.h - listY;
        const clip = { x: dx + 1, y: listY, w: DRAWER_W - 1, h: listH };
        c.setClip(clip.x, clip.y, clip.w, clip.h);

        const rowH = 88;
        const opts = pk.opts || [];
        let y = listY - this.drawerScroll;
        for (let i = 0; i < opts.length; i++) {
            const val = opts[i][0];
            const label = opts[i][1];
            const sel = val === curVal;
            if (sel) {
                c.fillRect(dx + 1, y, DRAWER_W - 1, rowH - 1, accent.fill);
                c.fillRect(dx + 1, y, 4, rowH - 1, accent.hex);
            }
            c.textClipped(label, dx + 30, y + 54, 28, sel ? '#ffffff' : [255, 255, 255, 215], DRAWER_W - 104, { font: sel ? 'bold' : 'label' });
            this._drawRadio(c, this.w - 44, y + Math.round(rowH / 2), sel, accent);
            c.fillRect(dx + 1, y + rowH - 1, DRAWER_W - 1, 1, COL.hairline);
            this._addHit(dx + 1, y, DRAWER_W - 1, rowH, () => {
                this.picker = null;
                this.drawerScroll = 0;
                this._restorePreOverlayFocus();
                if (!this._setSetting(pk.key, val)) this.requestRedraw();
            }, { clip, overlay: true, selected: sel });
            y += rowH;
        }
        c.clearClip();

        const totalH = opts.length * rowH;
        this.drawerMaxScroll = Math.max(0, totalH - listH);
        if (this.drawerScroll > this.drawerMaxScroll) this.drawerScroll = this.drawerMaxScroll;
        if (this.drawerMaxScroll > 0) {
            const barH = Math.max(40, Math.round((listH / totalH) * listH));
            const barY = listY + Math.round((this.drawerScroll / this.drawerMaxScroll) * (listH - barH));
            c.fillRect(this.w - 8, listY + 4, 4, listH - 8, [255, 255, 255, 16]);
            c.fillRect(this.w - 8, barY, 4, barH, [255, 255, 255, 85]);
        }
    }

    // ==================== OPEN-SOURCE CREDITS POPUP DRAWER ====================

    _renderCreditsDrawer(c, lang, accent) {
        const dx = this.w - CREDITS_W;

        // Dim scrim on left — tap outside to close
        c.fillRect(0, 0, dx, this.h, COL.scrim);
        this._addHit(0, 0, dx, this.h, () => this.closeOverlay(), { focusable: false, overlay: true });

        // Drawer body
        c.fillGradV(dx, 0, CREDITS_W, this.h, COL.drawerTop, COL.drawerBot);
        c.fillRect(dx, 0, 1, this.h, COL.borderBright);

        // Header
        c.fillRect(dx + 1, 0, CREDITS_W - 1, 96, [0, 0, 0, 95]);
        c.fillRect(dx + 1, 96, CREDITS_W - 1, 1, COL.hairlineStrong);
        c.text(trRhmi(lang, 'Third-party licenses and attributions').toUpperCase(), dx + 32, 32, 20, COL.textMute, { font: 'bold' });
        c.textClipped(trRhmi(lang, 'Open-Source Credits'), dx + 32, 74, 33, '#ffffff', CREDITS_W - 210, { font: 'label' });

        // Close button
        const closeW = 132, closeX = this.w - closeW - 28;
        c.fillRect(closeX, 23, closeW, 50, COL.btnBg);
        c.strokeRect(closeX, 23, closeW, 50, 1, COL.btnBorder);
        c.textClipped(tr(lang, 'cid.act.close', 'Close'), closeX + closeW / 2, 56, 24, COL.textPri, closeW - 14, { font: 'label', align: 'center' });
        this._addHit(closeX, 23, closeW, 50, () => this.closeOverlay(), { overlay: true });

        // Scrollable attributions list
        const listY = 98;
        const listH = this.h - listY;
        const clip = { x: dx + 1, y: listY, w: CREDITS_W - 1, h: listH };
        c.setClip(clip.x, clip.y, clip.w, clip.h);

        const rowH = 128;
        let y = listY - this.drawerScroll;
        for (let i = 0; i < OPEN_SOURCE_CREDITS.length; i++) {
            const item = OPEN_SOURCE_CREDITS[i];
            const badgeTxt = item.license;
            const badgeW = Math.ceil(c.textWidth(badgeTxt, 21, { font: 'bold' })) + 30;
            const badgeX = this.w - 32 - badgeW;
            c.fillRect(badgeX, y + 24, badgeW, 38, [255, 255, 255, 16]);
            c.strokeRect(badgeX, y + 24, badgeW, 38, 1, [255, 255, 255, 48]);
            c.text(badgeTxt, badgeX + badgeW / 2, y + 51, 21, COL.textPri, { font: 'bold', align: 'center' });

            c.textClipped(trRhmi(lang, item.titleEn), dx + 32, y + 52, 29, '#ffffff', CREDITS_W - badgeW - 96, { font: 'bold' });
            c.textClipped(trRhmi(lang, item.subEn), dx + 32, y + 96, 24, COL.textSec, CREDITS_W - 64, { font: 'label' });
            c.fillRect(dx + 1, y + rowH - 1, CREDITS_W - 1, 1, COL.hairline);
            y += rowH;
        }
        c.clearClip();

        const totalH = OPEN_SOURCE_CREDITS.length * rowH;
        this.drawerMaxScroll = Math.max(0, totalH - listH);
        if (this.drawerScroll > this.drawerMaxScroll) this.drawerScroll = this.drawerMaxScroll;
    }

    // ==================== EXPORT LOGS DRAWER (OPTIONAL LOCALSEND / SSH FALLBACK) ====================

    _renderLogExportDrawer(c, lang, accent) {
        const dx = this.w - CREDITS_W;
        const innerX = dx + 32;
        const innerW = CREDITS_W - 64;
        const st = (this.actions && typeof this.actions.getLogExportState === 'function' && this.actions.getLogExportState()) || {
            phase: 'unavailable',
            available: false,
            files: [],
            totalBytes: 0,
            primaryPath: '/var/opt/cluster-plus/data/cluster_plus.log',
            peers: [],
            alias: '',
            transfer: null,
            lastSentPeer: '',
            lastSentCount: 0,
            errorCode: '',
        };

        // Dim scrim on left — tap outside to close
        c.fillRect(0, 0, dx, this.h, COL.scrim);
        this._addHit(0, 0, dx, this.h, () => this.closeOverlay(), { focusable: false, overlay: true });

        // Drawer body
        c.fillGradV(dx, 0, CREDITS_W, this.h, COL.drawerTop, COL.drawerBot);
        c.fillRect(dx, 0, 1, this.h, COL.borderBright);

        // Header
        c.fillRect(dx + 1, 0, CREDITS_W - 1, 96, [0, 0, 0, 95]);
        c.fillRect(dx + 1, 96, CREDITS_W - 1, 1, COL.hairlineStrong);
        c.text(tr(lang, 'cid.log.eyebrow', 'DIAGNOSTIC LOGS').toUpperCase(), innerX, 32, 20, COL.textMute, { font: 'bold' });
        c.textClipped(trRhmi(lang, 'Export Logs'), innerX, 74, 33, '#ffffff', CREDITS_W - 220, { font: 'label' });

        // Close button
        const closeW = 132, closeX = this.w - closeW - 28;
        c.fillRect(closeX, 23, closeW, 50, COL.btnBg);
        c.strokeRect(closeX, 23, closeW, 50, 1, COL.btnBorder);
        c.textClipped(tr(lang, 'cid.act.close', 'Close'), closeX + closeW / 2, 56, 24, COL.textPri, closeW - 14, { font: 'label', align: 'center' });
        this._addHit(closeX, 23, closeW, 50, () => this.closeOverlay(), { overlay: true });

        // Log files summary bar
        const files = Array.isArray(st.files) ? st.files : [];
        let topCursor = 114;
        const filesSummary = files.length > 0
            ? tr(lang, 'cid.log.filesReady', '{0} log files ready ({1})', files.length, formatBytes(st.totalBytes))
            : tr(lang, 'cid.log.noFiles', 'No log files recorded yet');
        const filesListStr = files.length > 0
            ? files.map((f) => f.name + ' (' + formatBytes(f.size) + ')').join('  ·  ')
            : (st.primaryPath || '');
        c.fillRect(innerX, topCursor, innerW, 74, [255, 255, 255, 10]);
        c.strokeRect(innerX, topCursor, innerW, 74, 1, COL.hairlineStrong);
        c.textClipped(filesSummary, innerX + 20, topCursor + 32, 24, '#ffffff', innerW - 40, { font: 'bold' });
        c.textClipped(filesListStr, innerX + 20, topCursor + 60, 20, COL.textMute, innerW - 40, { font: 'label' });
        topCursor += 90;

        if (st.phase === 'unavailable') {
            // Optional LocalSend is not installed — show clear guidance + exact SSH path
            const cardH = 312;
            c.fillRect(innerX, topCursor, innerW, cardH, [255, 255, 255, 8]);
            c.fillRect(innerX, topCursor, 4, cardH, COL.amber);
            c.strokeRect(innerX, topCursor, innerW, cardH, 1, COL.hairlineStrong);

            c.textClipped(
                tr(lang, 'cid.log.lsUnavailableTitle', 'LocalSend is not installed'),
                innerX + 24, topCursor + 44, 28, '#ffffff', innerW - 48, { font: 'bold' }
            );
            const descText = tr(
                lang,
                'cid.log.lsUnavailableDesc',
                'Install LocalSend from MGU Store to send logs wirelessly to your phone or computer, or copy them over SSH from:'
            );
            const descLines = c.wrapText(descText, 23, innerW - 48, { font: 'label' }, 3);
            for (let i = 0; i < descLines.length; i++) {
                c.text(descLines[i], innerX + 24, topCursor + 82 + i * 32, 23, COL.textSec, { font: 'label' });
            }

            // Highlighted SSH path box
            const pathY = topCursor + 94 + descLines.length * 32;
            const pathH = 98;
            c.fillRect(innerX + 24, pathY, innerW - 48, pathH, [0, 0, 0, 130]);
            c.strokeRect(innerX + 24, pathY, innerW - 48, pathH, 1, [255, 255, 255, 42]);
            c.text(tr(lang, 'cid.log.sshLabel', 'LOG FILE PATH (SSH)').toUpperCase(), innerX + 42, pathY + 30, 18, COL.textMute, { font: 'bold' });
            const pathLines = c.wrapText(st.primaryPath || '', 23, innerW - 84, { font: 'bold' }, 2);
            for (let pi = 0; pi < pathLines.length; pi++) {
                c.text(pathLines[pi], innerX + 42, pathY + 62 + pi * 28, 23, '#ffffff', { font: 'bold' });
            }

            // Bottom action buttons: Check Again + Close
            const btnY = topCursor + cardH + 22;
            const btnH = 54;
            const retryW = 280;
            c.fillRect(innerX, btnY, retryW, btnH, accent.fill);
            c.strokeRect(innerX, btnY, retryW, btnH, 1, accent.hex);
            c.textClipped(tr(lang, 'cid.log.checkAgain', 'Check Again'), innerX + retryW / 2, btnY + 36, 24, '#ffffff', retryW - 18, { font: 'bold', align: 'center' });
            this._addHit(innerX, btnY, retryW, btnH, () => {
                if (this.actions && typeof this.actions.refreshLogExport === 'function') this.actions.refreshLogExport();
            }, { overlay: true, selected: true });

            this.drawerMaxScroll = 0;
            this.drawerScroll = 0;
            return;
        }

        // LocalSend available / active states: probing, discovering, sending, sent, error
        let statusTitle = '';
        let statusSub = '';
        let barCol = accent.hex;
        const peers = Array.isArray(st.peers) ? st.peers : [];
        const trState = st.transfer || null;

        if (st.phase === 'probing') {
            statusTitle = tr(lang, 'cid.log.checking', 'Checking LocalSend...');
            statusSub = tr(lang, 'cid.log.checkingSub', 'Looking for the wireless sharing service on the car.');
        } else if (st.phase === 'sending' && trState) {
            const pName = trState.peerAlias || tr(lang, 'cid.log.device', 'Device');
            statusTitle = trState.state === 'waiting'
                ? tr(lang, 'cid.log.waitingAccept', 'Waiting for {0} to accept...', pName)
                : tr(lang, 'cid.log.sendingPct', 'Sending to {0}... {1}%', pName, Math.round(trState.percent || 0));
            statusSub = tr(lang, 'cid.log.transferHint', 'Accept the transfer on your phone or computer to save the logs.');
        } else if (st.phase === 'sent') {
            barCol = '#34d399';
            statusTitle = tr(lang, 'cid.log.sentOk', 'Sent {0} file(s) to {1}', st.lastSentCount || files.length || 1, st.lastSentPeer || tr(lang, 'cid.log.device', 'Device'));
            statusSub = tr(lang, 'cid.log.sentSub', 'You can send to another device below or close this panel.');
        } else if (st.phase === 'error') {
            barCol = COL.amber;
            statusTitle = friendlyLocalSendError(st.errorCode, lang, tr);
            statusSub = tr(lang, 'cid.log.errSub', 'Tap Refresh Devices to retry, or copy logs via SSH below.');
        } else if (peers.length === 0) {
            statusTitle = tr(lang, 'cid.log.searching', 'Searching for nearby LocalSend devices...');
            statusSub = tr(lang, 'cid.log.wifiHint', 'Connect your phone or computer to the car Wi-Fi and open LocalSend.');
        } else {
            statusTitle = tr(lang, 'cid.log.pickDevice', 'Select a device to send logs');
            statusSub = st.alias
                ? tr(lang, 'cid.log.carAlias', 'Car name on LocalSend: {0}', st.alias)
                : tr(lang, 'cid.log.wifiHint', 'Connect your phone or computer to the car Wi-Fi and open LocalSend.');
        }

        const isSending = st.phase === 'sending' && Boolean(trState);
        const statusH = isSending ? 116 : 94;
        c.fillRect(innerX, topCursor, innerW, statusH, [255, 255, 255, 8]);
        c.fillRect(innerX, topCursor, 4, statusH, barCol);
        c.strokeRect(innerX, topCursor, innerW, statusH, 1, COL.hairlineStrong);
        c.textClipped(statusTitle, innerX + 22, topCursor + 38, 26, '#ffffff', innerW - 44, { font: 'bold' });
        c.textClipped(statusSub, innerX + 22, topCursor + 72, 21, COL.textSec, innerW - 44, { font: 'label' });
        if (isSending) {
            const pct = Math.max(0, Math.min(100, Number(trState.percent) || 0));
            const pbX = innerX + 22, pbY = topCursor + 92, pbW = innerW - 44, pbH = 8;
            c.fillRect(pbX, pbY, pbW, pbH, [255, 255, 255, 26]);
            if (pct > 0) c.fillRect(pbX, pbY, Math.max(8, Math.round((pbW * pct) / 100)), pbH, accent.hex);
        }
        topCursor += statusH + 14;

        // Action bar: Refresh Devices or Cancel Transfer
        const actH = 50;
        if (isSending) {
            const canW = 260;
            c.fillRect(innerX, topCursor, canW, actH, COL.amberFill);
            c.strokeRect(innerX, topCursor, canW, actH, 1, [245, 158, 11, 175]);
            c.textClipped(tr(lang, 'cid.log.cancelTransfer', 'Cancel Transfer'), innerX + canW / 2, topCursor + 34, 23, COL.amberText, canW - 18, { font: 'bold', align: 'center' });
            this._addHit(innerX, topCursor, canW, actH, () => {
                if (this.actions && typeof this.actions.cancelLogExport === 'function') this.actions.cancelLogExport();
            }, { overlay: true, selected: true });
        } else {
            const refW = 260;
            c.fillRect(innerX, topCursor, refW, actH, COL.btnBg);
            c.strokeRect(innerX, topCursor, refW, actH, 1, COL.btnBorder);
            c.textClipped(tr(lang, 'cid.log.refreshDevices', 'Refresh Devices'), innerX + refW / 2, topCursor + 34, 23, COL.textPri, refW - 18, { font: 'label', align: 'center' });
            this._addHit(innerX, topCursor, refW, actH, () => {
                if (this.actions && typeof this.actions.refreshLogExport === 'function') this.actions.refreshLogExport();
            }, { overlay: true, selected: peers.length === 0 });
        }
        topCursor += actH + 14;

        // Scrollable peer list above subtle SSH footer
        const footH = 44;
        const listY = topCursor;
        const listH = Math.max(80, this.h - listY - footH);
        const clip = { x: dx + 1, y: listY, w: CREDITS_W - 1, h: listH };
        c.setClip(clip.x, clip.y, clip.w, clip.h);

        const rowH = 82;
        let y = listY - this.drawerScroll;
        if (peers.length === 0) {
            c.textClipped(
                tr(lang, 'cid.log.noPeersYet', 'No LocalSend devices found yet.'),
                innerX, listY + 46, 23, COL.textMute, innerW, { font: 'label' }
            );
        } else {
            for (let i = 0; i < peers.length; i++) {
                const p = peers[i];
                const metaParts = [];
                if (p.deviceModel) metaParts.push(p.deviceModel);
                else if (p.deviceType) metaParts.push(p.deviceType);
                if (p.ip) metaParts.push(p.ip);
                const subMeta = metaParts.join(' · ');

                c.fillRect(innerX, y, innerW, rowH - 8, [255, 255, 255, 8]);
                c.strokeRect(innerX, y, innerW, rowH - 8, 1, COL.hairlineStrong);
                c.textClipped(p.alias || tr(lang, 'cid.log.device', 'Device'), innerX + 20, y + 34, 26, '#ffffff', innerW - 210, { font: 'bold' });
                if (subMeta) {
                    c.textClipped(subMeta, innerX + 20, y + 62, 20, COL.textMute, innerW - 210, { font: 'label' });
                }
                const sendTxt = tr(lang, 'cid.log.sendBtn', 'Send');
                c.text(sendTxt, innerX + innerW - 44, y + 46, 23, isSending ? COL.textDim : '#ffffff', { font: 'bold', align: 'right' });
                this._drawChevronRight(c, innerX + innerW - 22, y + 37, isSending ? COL.textDim : COL.textSec);

                if (!isSending) {
                    const pid = p.id;
                    this._addHit(innerX, y, innerW, rowH - 8, () => {
                        if (this.actions && typeof this.actions.sendLogsToPeer === 'function') {
                            this.actions.sendLogsToPeer(pid);
                        }
                    }, { clip, overlay: true, selected: i === 0 });
                }
                y += rowH;
            }
        }
        c.clearClip();

        const totalH = peers.length * rowH;
        this.drawerMaxScroll = Math.max(0, totalH - listH);
        if (this.drawerScroll > this.drawerMaxScroll) this.drawerScroll = this.drawerMaxScroll;
        if (this.drawerMaxScroll > 0) {
            const barH = Math.max(36, Math.round((listH / totalH) * listH));
            const barY = listY + Math.round((this.drawerScroll / this.drawerMaxScroll) * (listH - barH));
            c.fillRect(this.w - 8, listY + 4, 4, listH - 8, [255, 255, 255, 16]);
            c.fillRect(this.w - 8, barY, 4, barH, [255, 255, 255, 85]);
        }

        // Subtle SSH path footer (always accessible)
        c.fillRect(dx + 1, this.h - footH, CREDITS_W - 1, 1, COL.hairline);
        c.textClipped(
            'SSH: ' + (st.primaryPath || ''),
            innerX, this.h - 14, 19, COL.textMute, innerW, { font: 'label' }
        );
    }

    // ==================== CENTERED CONFIRMATION / WARNING MODAL ====================

    _renderConfirmModal(c, lang, accent) {
        const m = this.confirmModal;
        if (!m) return;
        // Full-screen dim scrim — tap outside to cancel
        c.fillRect(0, 0, this.w, this.h, [0, 0, 0, 200]);
        this._addHit(0, 0, this.w, this.h, () => this.closeOverlay(), { focusable: false, overlay: true });

        const mw = Math.min(1080, this.w - 140);
        const bodyParas = String(m.body || '').split('\n');
        const wrapped = [];
        for (let p = 0; p < bodyParas.length; p++) {
            const para = bodyParas[p].trim();
            if (!para) {
                wrapped.push('');
                continue;
            }
            const ls = c.wrapText(para, 25, mw - 76, { font: 'label' }, 5);
            for (let k = 0; k < ls.length; k++) wrapped.push(ls[k]);
        }
        const hasDontShow = Boolean(m.dontShowLabel);
        const mh = Math.min(this.h - 48, 200 + wrapped.length * 34 + (hasDontShow ? 72 : 0));
        const mx = Math.round((this.w - mw) / 2);
        const my = Math.round((this.h - mh) / 2);

        // Absorb taps inside modal card so they don't hit outer scrim
        this._addHit(mx, my, mw, mh, () => {}, { focusable: false, overlay: true });

        c.fillGradV(mx, my, mw, mh, COL.drawerTop, COL.drawerBot);
        c.strokeRect(mx, my, mw, mh, 1, COL.borderBright);
        c.fillRect(mx, my, mw, 4, COL.amber);

        // Header with warning icon
        this._drawIcon(c, 'alerts', mx + 44, my + 50, COL.amber);
        c.textClipped(m.title || '', mx + 74, my + 60, 31, '#ffffff', mw - 110, { font: 'bold' });
        c.fillRect(mx + 28, my + 86, mw - 56, 1, COL.hairlineStrong);

        // Body text
        let ty = my + 122;
        for (let i = 0; i < wrapped.length; i++) {
            if (wrapped[i]) {
                c.text(wrapped[i], mx + 38, ty, 25, COL.textSec, { font: 'label' });
            }
            ty += wrapped[i] ? 35 : 20;
        }

        // Optional "Do not show again" checkbox row
        if (hasDontShow) {
            const ckY = my + mh - 158;
            c.fillRect(mx + 28, ckY, mw - 56, 1, COL.hairline);
            const ckRowH = 64;
            this._drawCheckbox(c, mx + 38, ckY + 15, Boolean(m.dontShowAgain), accent, false);
            c.textClipped(m.dontShowLabel, mx + 88, ckY + 41, 25, COL.textPri, mw - 134, { font: 'label' });
            this._addHit(mx + 28, ckY + 2, mw - 56, ckRowH, () => {
                m.dontShowAgain = !m.dontShowAgain;
                this.requestRedraw();
            }, { overlay: true });
        }

        // Bottom action buttons: Cancel + Confirm
        const btnY = my + mh - 78;
        const btnH = 56;
        const btnGap = 18;
        const cancelW = 240;
        const confirmW = 380;
        const confirmX = mx + mw - 32 - confirmW;
        const cancelX = confirmX - btnGap - cancelW;

        c.fillRect(cancelX, btnY, cancelW, btnH, COL.btnBg);
        c.strokeRect(cancelX, btnY, cancelW, btnH, 1, COL.btnBorder);
        c.textClipped(m.cancelLabel || tr(lang, 'cid.act.cancel', 'Cancel'), cancelX + cancelW / 2, btnY + 37, 25, COL.textPri, cancelW - 18, { font: 'label', align: 'center' });
        this._addHit(cancelX, btnY, cancelW, btnH, () => this.closeOverlay(), { overlay: true });

        c.fillRect(confirmX, btnY, confirmW, btnH, accent.fillStrong);
        c.strokeRect(confirmX, btnY, confirmW, btnH, 1, accent.hex);
        c.textClipped(m.confirmLabel || tr(lang, 'cid.warn.confirm', 'I Understand, Unlock'), confirmX + confirmW / 2, btnY + 37, 25, '#ffffff', confirmW - 18, { font: 'bold', align: 'center' });
        this._addHit(confirmX, btnY, confirmW, btnH, () => {
            const cb = m.onConfirm;
            const persist = Boolean(m.dontShowAgain);
            this.confirmModal = null;
            this._restorePreOverlayFocus();
            if (typeof cb === 'function') cb(persist);
            this.requestRedraw();
        }, { overlay: true, selected: true });
    }

    // ==================== DIAGNOSTICS FULL-ENTRY DETAIL POPUP ====================

    _renderDiagModal(c, lang, accent) {
        const m = this.diagModal;
        if (!m) return;
        // Full-screen dim scrim — tap outside to close
        c.fillRect(0, 0, this.w, this.h, [0, 0, 0, 200]);
        this._addHit(0, 0, this.w, this.h, () => this.closeOverlay(), { focusable: false, overlay: true });

        const mw = Math.min(1180, this.w - 120);
        const titleLines = c.wrapText(m.title || '', 30, mw - 76, { font: 'bold' }, 3);
        const rawDetail = String(m.detail == null ? '--' : m.detail);
        const detailParas = rawDetail.split('\n');
        const detailLines = [];
        for (let p = 0; p < detailParas.length; p++) {
            const ls = c.wrapText(detailParas[p], 26, mw - 116, { font: 'label' }, 8);
            for (let k = 0; k < ls.length && detailLines.length < 8; k++) {
                detailLines.push(ls[k]);
            }
        }
        if (!detailLines.length) detailLines.push('--');

        const headH = 58 + titleLines.length * 38;
        const boxH = Math.max(88, detailLines.length * 38 + 38);
        const mh = Math.min(this.h - 48, headH + 22 + boxH + 92);
        const mx = Math.round((this.w - mw) / 2);
        const my = Math.round((this.h - mh) / 2);

        // Absorb taps inside modal card so they don't hit outer scrim
        this._addHit(mx, my, mw, mh, () => {}, { focusable: false, overlay: true });

        c.fillGradV(mx, my, mw, mh, COL.drawerTop, COL.drawerBot);
        c.strokeRect(mx, my, mw, mh, 1, COL.borderBright);
        c.fillRect(mx, my, mw, 4, accent.hex);

        // Group micro-header + untruncated wrapped title
        if (m.group) {
            c.textClipped(String(m.group).toUpperCase(), mx + 36, my + 40, 20, COL.textMute, mw - 72, { font: 'bold' });
        }
        for (let i = 0; i < titleLines.length; i++) {
            c.text(titleLines[i], mx + 36, my + 80 + i * 38, 30, '#ffffff', { font: 'bold' });
        }
        const divY = my + headH + 6;
        c.fillRect(mx + 32, divY, mw - 64, 1, COL.hairlineStrong);

        // Full untruncated detail box
        const boxX = mx + 36;
        const boxY = divY + 18;
        const boxW = mw - 72;
        const availBoxH = Math.max(76, (my + mh - 90) - boxY);
        c.fillRect(boxX, boxY, boxW, availBoxH, [0, 0, 0, 105]);
        c.strokeRect(boxX, boxY, boxW, availBoxH, 1, [255, 255, 255, 36]);
        for (let i = 0; i < detailLines.length; i++) {
            const ly = boxY + 44 + i * 38;
            if (ly > boxY + availBoxH - 10) break;
            c.text(detailLines[i], boxX + 20, ly, 26, COL.textPri, { font: 'label' });
        }

        // Bottom Close button
        const btnW = 220;
        const btnH = 54;
        const btnX = mx + mw - 36 - btnW;
        const btnY = my + mh - 74;
        c.fillRect(btnX, btnY, btnW, btnH, accent.fill);
        c.strokeRect(btnX, btnY, btnW, btnH, 1, accent.hex);
        c.textClipped(tr(lang, 'cid.act.close', 'Close'), btnX + btnW / 2, btnY + 36, 25, '#ffffff', btnW - 16, { font: 'bold', align: 'center' });
        this._addHit(btnX, btnY, btnW, btnH, () => this.closeOverlay(), { overlay: true, selected: true });
    }
}

module.exports = {
    CidUi,
    W,
    H,
    ACCENTS,
    OPEN_SOURCE_CREDITS,
    ALERT_PREVIEW_ROWS,
};
