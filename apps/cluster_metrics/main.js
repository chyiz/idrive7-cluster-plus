'use strict';
/**
 * main.js - Thin Cluster+ Settings & Diagnostics OAP frontend for BMW iDrive 7.
 *
 * Connects on-demand to the native `cluster-plusd` service over `/run/cluster-plus/control.sock`
 * ONLY while the Cluster+ Settings / Diagnostics UI is visible on screen.
 * Performs ZERO background SOME/IP watching, ZERO UDS polling, ZERO cluster/HUD rendering,
 * and ZERO timers when the UI is hidden or closed.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread, zero deps.
 */

const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { DaemonClient } = require('./daemon_client');
const { CidUi } = require('./cid_ui');
const { LogExporter, collectLogFiles, formatBytes } = require('./log_exporter');
const {
    resolveLanguage,
    normalizeActiveLang,
    parseCliLanguage,
    tr,
    trRhmi,
    formatDiagLanguage,
} = require('./i18n');
const { resolveDisplayModes } = require('./lib/modes');
const {
    resolveEffectiveVehicleType,
    isManualGearbox,
    isSettingVisibleForVehicle,
    isAlertPreviewVisibleForVehicle,
    optionLabelForVehicle,
} = require('./lib/vehicle_settings');
const {
    DEFAULT_WIDGET_ORDER,
    WIDGET_META,
    normalizeWidgetOrder,
    moveWidgetInOrder,
    isWidgetEnabled,
} = require('./lib/widget_order');

const DEFAULT_DAEMON_DATA_DIR = '/var/opt/cluster-plus/data';
const CAL_CURVES = ['outer', 'inner', 'top', 'handleBottom', 'bottom'];
const CAL_CURVE_LABELS = {
    outer: 'Outer Right',
    inner: 'Inner Left',
    top: 'Top & Handle Top',
    handleBottom: 'Pan Handle Bottom',
    bottom: 'Bottom Edge',
};
const CAL_STEPS = [1, 2, 5, 15];

const DIAG_GROUPS_SCHEMA = [
    {
        titleEn: 'System & Display',
        keys: ['DIAG_LANG', 'DIAG_RENDER', 'DIAG_PERF'],
    },
    {
        titleEn: 'Navigation & Media',
        keys: ['DIAG_NAV', 'DIAG_HUD_ALERTS', 'DIAG_HEADWAY', 'DIAG_MEDIA'],
    },
    {
        titleEn: 'Powertrain & Charging',
        keys: ['DIAG_CHARGING', 'DIAG_POWERTRAIN', 'DIAG_BATTERY', 'DIAG_TEMPS'],
    },
    {
        titleEn: 'Chassis & Sensors',
        keys: ['DIAG_BRAKE_ECU', 'DIAG_CHASSIS', 'DIAG_UDS'],
    },
];

const DIAG_ROW_FALLBACK_TITLES = {
    DIAG_LANG: 'Display Language',
    DIAG_RENDER: 'Cluster & HUD Renderer',
    DIAG_PERF: 'Process CPU & Memory',
    DIAG_NAV: 'HUD Navigation & Mini-Map Detector',
    DIAG_HUD_ALERTS: 'HUD Road Alerts & Auto-Yield Log',
    DIAG_HEADWAY: 'HUD Lead-Car Headway (GapVehicleAhead)',
    DIAG_MEDIA: 'Right Widget (Media & BC Button)',
    DIAG_CHARGING: 'Plug-In Charging & Finish Prognosis',
    DIAG_POWERTRAIN: 'Powertrain & Instant Efficiency',
    DIAG_BATTERY: 'HV Battery (Charge / Power / Temp)',
    DIAG_TEMPS: 'Engine & Gearbox Temperatures',
    DIAG_BRAKE_ECU: 'Brake ECU (DSC 0x29 Hydraulic & Regen)',
    DIAG_CHASSIS: 'Gearbox & Friction Brake',
    DIAG_UDS: 'Read-Only UDS & Aux Telemetry',
};

const STATIC_BUTTON_EN_LABELS = {
    ALERT_TPMS_LOW: 'Preview: Tire Pressure Low (Amber)',
    ALERT_TPMS_CRIT: 'Preview: Tire Flat Critical (Red)',
    ALERT_TPMS_HOT: 'Preview: Tire Temp High (Amber)',
    ALERT_GBX_WARN: 'Preview: Gearbox Oil Hot (Amber)',
    ALERT_GBX_CRIT: 'Preview: Gearbox Temp Critical (Red)',
    ALERT_OIL_HOT: 'Preview: Engine Oil Hot (Amber)',
    ALERT_HV_HOT: 'Preview: HV Battery Hot (Amber)',
    ALERT_12V_SOC: 'Preview: 12V Battery Low % (Amber)',
    ALERT_12V_VOLT: 'Preview: 12V Voltage Critical (Red)',
    ALERT_BRAKE_HOT: 'Preview: Downhill Brakes Hot (Red)',
    ALERT_NAV_TRAFFIC: 'Preview: Traffic Jam Ahead (HUD)',
    ALERT_NAV_UNEVEN: 'Preview: Uneven Surface (HUD)',
    ALERT_NAV_ROUGH: 'Preview: Rough Road (HUD)',
    ALERT_NAV_CAMERA: 'Preview: Speed Camera (HUD)',
    ALERT_NAV_CURVE: 'Preview: Sharp Curve Ahead (HUD)',
    ALERT_CLEAR: 'Clear Active Preview',
    WO_MOVE_UP: 'Move Selected Up',
    WO_MOVE_DOWN: 'Move Selected Down',
    WO_RESET: 'Reset to Default Order',
    CAL_PT_PREV: 'Previous Point',
    CAL_PT_NEXT: 'Next Point',
    CAL_ADD_PT: 'Add Control Point',
    CAL_DEL_PT: 'Remove Selected Point',
    CAL_SAVE: 'Save Calibration to File',
    CAL_RESET: 'Reset to Default Curves',
    BTN_READ_NOW: 'Read UDS Sensors Now',
    BTN_PROBE_BRAKE: 'Record 30s Brake & HUD Nav Probe',
    HDR_CL_MODE: 'Display Mode',
    HDR_CL_WIDGETS: 'Right Widgets',
    HDR_CL_SPEED: 'Below Speedometer',
    HDR_CL_GAUGES: 'Gauges & Indicators',
    HDR_CL_CORNERS: 'Bottom Corners',
    HDR_CL_ALIGN: 'Position & Calibration',
    HDR_HUD_MODE: 'Display Mode',
    HDR_HUD_NAV: 'Navigation & Assistance',
    HDR_HUD_DISPLAY: 'Display & Theme',
    HDR_HUD_POS: 'Position',
    HDR_AL_MASTER: 'Smart Alerts',
    HDR_AL_CATS: 'Alert Categories',
    HDR_AL_THRESH: 'Temperature Thresholds',
    HDR_AL_TEST: 'Testing',
    HDR_SYS_PROFILE: 'Language & Vehicle',
    HDR_SYS_UNITS: 'Units',
    HDR_SYS_ABOUT: 'About',
    HDR_DIAG_ACTIONS: 'Actions & Demo',
    HDR_DIAG_SYS: 'System & Display',
    HDR_DIAG_NAVMED: 'Navigation & Media',
    HDR_DIAG_PT: 'Powertrain & Charging',
    HDR_DIAG_CHASSIS: 'Chassis & Sensors',
};

function cleanRhmiText(str) {
    return String(str || '').replace(/[\u0000-\u001f\x7f]/g, ' ');
}

function fmtTempSimple(tempC, units) {
    if (typeof tempC !== 'number' || !isFinite(tempC)) return '--';
    if (units && units.tempUnit === 'F') {
        return Math.round(tempC * 1.8 + 32) + ' F';
    }
    return Math.round(tempC) + ' C';
}

function defaultUnitsFromSettings(s) {
    const sys = (s && s.unitSystem) || 'auto';
    let base;
    if (sys === 'metric') {
        base = { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' };
    } else if (sys === 'uk') {
        base = { system: 'uk', tempUnit: 'C', speedUnit: 'mph', distUnit: 'mi', fuelEffUnit: 'mpg_uk', evEffUnit: 'mi_kwh', pressUnit: 'psi' };
    } else {
        base = { system: sys === 'us' ? 'us' : 'auto', tempUnit: 'F', speedUnit: 'mph', distUnit: 'mi', fuelEffUnit: 'mpg_us', evEffUnit: 'mi_kwh', pressUnit: 'psi' };
    }
    if (s && s.tempUnit && s.tempUnit !== 'auto') base.tempUnit = s.tempUnit;
    if (s && s.evEffUnit && s.evEffUnit !== 'auto') base.evEffUnit = s.evEffUnit;
    if (s && s.fuelEffUnit && s.fuelEffUnit !== 'auto') base.fuelEffUnit = s.fuelEffUnit;
    if (s && s.pressUnit && s.pressUnit !== 'auto') base.pressUnit = s.pressUnit;
    return base;
}

function resolveTempGaugeSimple(settingVal, vt) {
    const v = settingVal || 'auto';
    if (v === 'off') return 'off';
    if (vt === 'phev') return 'off';
    if (v === 'auto') return vt === 'bev' ? 'batt' : 'coolant';
    return v;
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // Daemon owns settings.json persistence; keep OAP settings strictly in-memory mirror.
        settings.memoryOnly = true;

        const appVersion = (ctx.spec && ctx.spec.version) ? String(ctx.spec.version) : '';
        const verTag = appVersion ? ('v' + appVersion) : '';
        const initCliLang = parseCliLanguage();

        const daemon = new DaemonClient({
            clientVersion: appVersion,
            log,
        });

        const CID_EMBED_STATES = ['CID_EMBED', 'CID_EMBED_SUB'];
        const CID_LAYER_STATES = ['CID_LAYER', 'CID_LAYER_SUB'];
        const hostStateName = (mode, depth) => {
            const arr = mode === 'embed' ? CID_EMBED_STATES : (mode === 'layer' ? CID_LAYER_STATES : null);
            return arr && depth >= 1 && depth <= arr.length ? arr[depth - 1] : null;
        };
        const hostInfoOf = (name) => {
            const ei = CID_EMBED_STATES.indexOf(name);
            if (ei >= 0) return { mode: 'embed', depth: ei + 1 };
            const li = CID_LAYER_STATES.indexOf(name);
            if (li >= 0) return { mode: 'layer', depth: li + 1 };
            return null;
        };

        let mainVisible = typeof ui.isVisible === 'function' ? Boolean(ui.isVisible('MAIN')) : false;
        let cidMainShown = mainVisible;
        const cidEmbedVis = CID_EMBED_STATES.map((n) => (typeof ui.isVisible === 'function' ? Boolean(ui.isVisible(n)) : false));
        const cidLayerVis = CID_LAYER_STATES.map((n) => (typeof ui.isVisible === 'function' ? Boolean(ui.isVisible(n)) : false));
        const anyHostVis = (mode) => {
            const arr = mode === 'embed' ? cidEmbedVis : (mode === 'layer' ? cidLayerVis : null);
            return Boolean(arr && (arr[0] || arr[1]));
        };

        let cidMode = null; // null | 'embed' | 'layer'
        let cidDepthOpeningTo = 0;
        let cidDepthTransitionUntil = 0;
        let cidDepthOpenTimer = null;
        let cidHideSettleTimer = null;
        const cidProgrammaticClose = Object.create(null);

        let clusterVisible = false;
        let widgetOrderVisible = false;
        let widgetOrderSelected = -1;
        let backdropCalVisible = false;
        let hudVisible = false;
        let alertsVisible = false;
        let alertPreviewsVisible = false;
        let systemVisible = false;
        let creditsVisible = false;
        let diagVisible = false;
        let cidShown = false;
        let cidUiMode = 'hub';

        let lastProbeActive = false;
        let lastClusterModeVis = null;
        let lastHudModeVis = null;
        let lastAlertsModeVis = null;
        let lastSystemModeVis = null;
        let lastAlertPrevVis = null;
        let lastBundleLang = (initCliLang && initCliLang.valid && initCliLang.appLang && initCliLang.appLang !== 'en')
            ? ''
            : 'en';
        let lastUiLang = null;
        let lastUiTempUnit = null;
        let readingUdsNow = false;
        let applyingFromDaemon = false;
        let cachedSidBase = null;
        let sidBaseChecked = false;
        let cachedLogsInfo = null;
        const lastRowCache = Object.create(null);

        function anyRhmiSubVisible() {
            return Boolean(
                clusterVisible || widgetOrderVisible || backdropCalVisible ||
                hudVisible || alertsVisible || alertPreviewsVisible ||
                systemVisible || creditsVisible || diagVisible
            );
        }

        function anyRhmiVisible() {
            return Boolean(mainVisible || anyRhmiSubVisible());
        }

        function desiredDaemonMode() {
            if (cidShown) {
                return cidUiMode || 'hub';
            }
            if (anyRhmiVisible()) {
                if (diagVisible) return 'diag';
                if (backdropCalVisible) return 'cal';
                return 'hub';
            }
            return 'off';
        }

        function syncDaemonConnection() {
            const mode = desiredDaemonMode();
            if (mode === 'off') {
                if (daemon.isOpen()) {
                    daemon.disconnect();
                }
            } else {
                daemon.open(mode);
            }
        }

        function applyDaemonSettings(nextValues) {
            if (!nextValues || typeof nextValues !== 'object') return;
            applyingFromDaemon = true;
            try {
                const keys = Object.keys(nextValues);
                for (let i = 0; i < keys.length; i++) {
                    settings.values[keys[i]] = nextValues[keys[i]];
                }
            } finally {
                applyingFromDaemon = false;
            }
            if (anyRhmiVisible() && typeof ctx.refreshSettings === 'function') {
                try { ctx.refreshSettings({ force: false }); } catch (e) { /* ignore */ }
            }
            if (cidUi) cidUi.onSettingsChanged();
        }

        function buildUiModel() {
            const snap = daemon.snapshot || null;
            const hi = daemon.helloInfo || null;
            const dispLang = (snap && snap.displayLanguage) || (hi && hi.displayLanguage) || initCliLang;
            const lang = resolveLanguage(settings.get('language'), dispLang);
            const units = (snap && snap.units) || defaultUnitsFromSettings(settings.values);

            const snapProf = (snap && snap.profile) || null;
            const vehType = (snapProf && snapProf.vehicleType) || (hi && hi.vehicleType) || 'phev';
            const detectedType = (snapProf && snapProf.detectedType !== undefined)
                ? snapProf.detectedType
                : ((hi && hi.detectedVehicleType) || null);
            const detectedHasHud = (snapProf && snapProf.detectedHasHud !== undefined)
                ? snapProf.detectedHasHud
                : ((hi && hi.detectedHasHud !== undefined) ? hi.detectedHasHud : null);
            const hasHud = settings.get('forceHud') === true
                ? true
                : ((snapProf && snapProf.hasHud !== undefined)
                    ? Boolean(snapProf.hasHud)
                    : (hi && hi.hudAvailable !== undefined ? Boolean(hi.hudAvailable) : true));

            const activeAlertsCount = (snapProf && typeof snapProf.activeAlertsCount === 'number')
                ? snapProf.activeAlertsCount
                : 0;
            const alertsArr = [];
            for (let i = 0; i < activeAlertsCount; i++) {
                alertsArr.push({ label: (snapProf && snapProf.topAlertLabel) || '' });
            }

            const profile = {
                vehicleType: vehType,
                detectedType,
                chassis: (snapProf && snapProf.chassis) || (hi && hi.chassis) || null,
                detectionSource: (snapProf && snapProf.detectionSource) || null,
                manualGearbox: Boolean((snapProf && snapProf.manualGearbox) || (hi && hi.manualGearbox)),
                hasHud,
                detectedHasHud,
                mode: (snapProf && snapProf.mode) || 'hybrid',
                activeAlertsCount,
                topAlertLabel: (snapProf && snapProf.topAlertLabel) || null,
                alerts: alertsArr,
            };

            const snapTel = (snap && snap.telemetry) || {};
            const telemetry = {
                demo: Boolean(snapTel.demo),
                driveMode: snapTel.driveMode || 'comfort',
                readingUds: Boolean(snapTel.readingUds || readingUdsNow),
                probeRemainingSec: Number(snapTel.probeRemainingSec) || 0,
                probeSavedPath: snapTel.probeSavedPath || null,
                stage: snapTel.stage !== undefined ? snapTel.stage : null,
                gear: snapTel.gear !== undefined ? snapTel.gear : null,
                soc: snapTel.soc !== undefined ? snapTel.soc : null,
                oilTempC: snapTel.oilTempC !== undefined ? snapTel.oilTempC : null,
                displayLanguage: dispLang,
            };

            const ap = (snap && snap.alertPreview) || daemon.alertPreview || null;
            const apItems = (ap && Array.isArray(ap.items)) ? ap.items : [];
            const previewAlerts = [];
            const previewHudNavAlerts = [];
            for (let i = 0; i < apItems.length; i++) {
                const it = apItems[i];
                if (!it) continue;
                if (it.isHudNav) previewHudNavAlerts.push(it);
                else previewAlerts.push(it);
            }
            const activePreviewKeys = (ap && Array.isArray(ap.activeKeys)) ? ap.activeKeys.slice() : [];
            const alertPreviewRemSec = (ap && typeof ap.remSec === 'number') ? ap.remSec : 0;

            return {
                telemetry,
                units,
                profile,
                renderSummary: (snap && snap.renderSummary) || {},
                previewAlert: previewAlerts[0] || null,
                previewAlerts,
                previewHudNavAlert: previewHudNavAlerts[0] || null,
                previewHudNavAlerts,
                alertPreviewRemSec,
                alertPreviewDismissed: Boolean(ap && ap.dismissed),
                activePreviewKey: activePreviewKeys[0] || null,
                activePreviewKeys,
                driverProfile: (snap && snap.driverProfile) || daemon.driverProfile || { profileId: null, shortId: '', own: false, knownProfiles: 0 },
                cal: (snap && snap.cal) || daemon.cal || null,
                diag: (snap && snap.diag) || null,
                lang,
            };
        }

        function activeLang(model) {
            if (model && model.lang) return model.lang;
            const dispLang = (daemon.snapshot && daemon.snapshot.displayLanguage) ||
                (daemon.helloInfo && daemon.helloInfo.displayLanguage) ||
                initCliLang;
            return resolveLanguage(settings.get('language'), dispLang);
        }

        function getCalStateSafe() {
            const c = (daemon.snapshot && daemon.snapshot.cal) || daemon.cal || null;
            if (c && typeof c === 'object') {
                return {
                    active: Boolean(c.active),
                    curve: c.curve || 'outer',
                    pointIdx: Number(c.pointIdx) || 0,
                    step: Number(c.step) || 5,
                    saved: Boolean(c.saved),
                    isCustom: Boolean(c.isCustom),
                    x: Number(c.x) || 1445,
                    y: Number(c.y) || 110,
                    count: Number(c.count) || 30,
                    bottomY: Number(c.bottomY) || 600,
                    path: c.path || (DEFAULT_DAEMON_DATA_DIR + '/backdrop_calibration.json'),
                };
            }
            return {
                active: false,
                curve: 'outer',
                pointIdx: 0,
                step: 5,
                saved: false,
                isCustom: false,
                x: 1445,
                y: 110,
                count: 30,
                bottomY: 600,
                path: DEFAULT_DAEMON_DATA_DIR + '/backdrop_calibration.json',
            };
        }

        ctx.translateLabel = (enText) => trRhmi(activeLang(), enText);

        ctx.formatSettingValue = (s, val) => {
            const num = Number(val);
            if (s && (s.key === 'coldOilC' || s.key === 'oilWarnC' || s.key === 'coolantWarnC' || s.key === 'gearboxWarnC') && isFinite(num)) {
                const units = (daemon.snapshot && daemon.snapshot.units) || defaultUnitsFromSettings(settings.values);
                if (units && units.tempUnit === 'F') {
                    return Math.round(num * 1.8 + 32) + '\u00b0F';
                }
                return Math.round(num) + '\u00b0C';
            }
            const unit = (s && s.unit === 'degC') ? '\u00b0C' : ((s && s.unit) || '');
            const steps = (s && s.steps) || [];
            const centered = steps.length >= 2 && Math.min.apply(null, steps) < 0 && Math.max.apply(null, steps) > 0;
            if (isFinite(num)) {
                const sign = centered && num > 0 ? '+' : '';
                if (unit === '\u00b0C' || unit === '\u00b0F') return sign + num + unit;
                return sign + num + (unit ? (' ' + unit) : '');
            }
            return String(val == null ? '' : val);
        };

        function loadBaseSidStrings() {
            if (sidBaseChecked) return cachedSidBase;
            sidBaseChecked = true;
            const candidates = [
                path.join(__dirname, '..', 'rhmiData', 'variantGroups', 'Common', 'texts', 'en_GB.json'),
                path.join(__dirname, '..', '..', 'rhmiData', 'strings', 'en_GB.json'),
            ];
            for (let i = 0; i < candidates.length; i++) {
                try {
                    if (fs.existsSync(candidates[i])) {
                        cachedSidBase = JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
                        return cachedSidBase;
                    }
                } catch (e) { /* try next */ }
            }
            return null;
        }

        const TEMP_SLIDER_KEYS = ['coldOilC', 'oilWarnC', 'coolantWarnC', 'gearboxWarnC'];

        function syncTempSliderLabels(lang) {
            const targetLang = normalizeActiveLang(lang);
            const curUnits = (daemon.snapshot && daemon.snapshot.units) || defaultUnitsFromSettings(settings.values);
            const curTempUnit = (curUnits && curUnits.tempUnit) || 'C';
            if (lastUiTempUnit === curTempUnit) return;
            lastUiTempUnit = curTempUnit;
            if (typeof ui.slider !== 'function') return;
            for (let i = 0; i < TEMP_SLIDER_KEYS.length; i++) {
                const s = settings.item(TEMP_SLIDER_KEYS[i]);
                if (!s || !Array.isArray(s.steps)) continue;
                const comp = 'SET_' + s.key.toUpperCase();
                if (!ui.comp(comp)) continue;
                const val = settings.get(s.key);
                let bestIdx = 0;
                let bestDiff = Infinity;
                for (let k = 0; k < s.steps.length; k++) {
                    const d = Math.abs(s.steps[k] - Number(val));
                    if (d < bestDiff) { bestDiff = d; bestIdx = k; }
                }
                const lbl = trRhmi(targetLang, s._enLabel || s.label) + ': ' + ctx.formatSettingValue(s, val);
                try { ui.slider(comp, bestIdx, lbl); } catch (e) { /* ignore */ }
            }
        }

        function applyRhmiLanguage(lang, forceButtons) {
            const targetLang = normalizeActiveLang(lang);
            const curUnits = (daemon.snapshot && daemon.snapshot.units) || defaultUnitsFromSettings(settings.values);
            const curTempUnit = (curUnits && curUnits.tempUnit) || 'C';
            const langChanged = lastBundleLang !== targetLang;
            let bundleReady = Promise.resolve(false);

            if (langChanged) {
                const baseSids = loadBaseSidStrings();
                if (baseSids) {
                    const probeIds = ['SYSTEM', 'MAIN', 'SET_LANGUAGE', 'SET_ALERTSENABLED', 'CLUSTER', 'HUD', 'ALERTS', 'DIAG'];
                    let bundle = null;
                    for (let i = 0; i < probeIds.length; i++) {
                        const c = ui.comp(probeIds[i]);
                        if (c && typeof c.getStringBundle === 'function') {
                            try {
                                const b = c.getStringBundle();
                                if (b && typeof b.setStrings === 'function') { bundle = b; break; }
                            } catch (e) { /* ignore */ }
                        }
                    }
                    if (bundle) {
                        const patch = {};
                        const keys = Object.keys(baseSids);
                        for (let i = 0; i < keys.length; i++) {
                            const k = keys[i];
                            if (k.indexOf('SID_CN_DYNAMIC_') === 0) continue;
                            const val = baseSids[k];
                            if (!val) continue;
                            patch[k] = targetLang !== 'en' ? trRhmi(targetLang, val) : val;
                        }
                        try {
                            bundleReady = Promise.resolve(bundle.setStrings(patch)).then(() => true, () => false);
                        } catch (e) { /* ignore */ }
                    }
                }
                lastBundleLang = targetLang;
            }

            if (forceButtons || lastUiLang !== targetLang || lastUiTempUnit !== curTempUnit) {
                const needButtons = Boolean(forceButtons || lastUiLang !== targetLang);
                lastUiLang = targetLang;
                lastUiTempUnit = curTempUnit;
                const pushControls = (bundlePatched) => {
                    if (typeof ctx.refreshSettings === 'function') {
                        try {
                            ctx.refreshSettings({
                                refreshLabels: needButtons,
                                bundlePatched: Boolean(bundlePatched || !langChanged),
                                force: Boolean(forceButtons),
                            });
                        } catch (e) { /* ignore */ }
                    }
                    if (needButtons) {
                        const btnKeys = Object.keys(STATIC_BUTTON_EN_LABELS);
                        const patched = Boolean(bundlePatched || !langChanged);
                        const useStaticSid = Boolean(ui._hmiText && typeof ui._hmiText.set === 'function' && typeof ui._try === 'function');
                        for (let i = 0; i < btnKeys.length; i++) {
                            const bk = btnKeys[i];
                            if (bk === 'BTN_READ_NOW' && readingUdsNow) continue;
                            if (bk === 'BTN_PROBE_BRAKE' && lastProbeActive) continue;
                            const comp = ui.comp(bk);
                            if (comp) {
                                const txt = trRhmi(targetLang, STATIC_BUTTON_EN_LABELS[bk]);
                                try {
                                    if (useStaticSid) {
                                        ui._try('text ' + bk, ui._hmiText.set(comp, bk, 0, 'Text', txt, {
                                            reuseStaticSid: true,
                                            bundlePatched: patched,
                                        }));
                                    } else {
                                        ui.text(bk, txt);
                                    }
                                } catch (e) { /* ignore */ }
                            }
                        }
                    }
                };
                if (langChanged) {
                    bundleReady.then((ok) => pushControls(ok));
                } else {
                    pushControls(true);
                }
            }
        }

        function setTwoRow(name, row1, row2) {
            const r1 = cleanRhmiText(row1);
            const r2 = cleanRhmiText(row2);
            const key = r1 + '\n' + r2;
            if (lastRowCache[name] === key) return;
            lastRowCache[name] = key;
            ui.cells(name, 0, { Text1stRow: r1, Text2ndRow: r2 });
        }

        function currentVehicleContext(modelArg) {
            const mod = modelArg || buildUiModel();
            const vt = resolveEffectiveVehicleType(settings.values, mod);
            const manualGearbox = isManualGearbox(settings.values, mod);
            return { vt, opts: { manualGearbox }, key: vt + ':' + (manualGearbox ? 1 : 0) };
        }

        function syncClusterModeVisibility(force, modelArg) {
            const cm = resolveDisplayModes(settings.values).clusterMode;
            const vc = currentVehicleContext(modelArg);
            const sig = cm + '|' + vc.key;
            if (!force && lastClusterModeVis === sig) return;
            lastClusterModeVis = sig;
            const anyCluster = cm !== 'off';
            const isPanel = cm === 'panel_only';
            const anyClusterComps = [
                'SET_CLUSTERLAYOUT',
                'SET_CLUSTERCALLYIELD',
                'HDR_CL_SPEED',
                'SET_BELOWSPEEDLINE1',
                'SET_BELOWSPEEDLINE2',
                'HDR_CL_ALIGN',
                'SET_CLUSTERNUDGEX',
                'SET_CLUSTERNUDGEY',
            ];
            const panelOnlyComps = [
                ['HDR_CL_WIDGETS', null],
                ['SET_WIDGETMEDIA', null],
                ['SET_MEDIASHOWALBUM', null],
                ['SET_WIDGETEFFICIENCY', null],
                ['SET_WIDGETPERFORMANCE', null],
                ['SET_WIDGETHEALTH', null],
                ['BTN_WIDGET_ORDER', null],
                ['HDR_CL_GAUGES', null],
                ['SET_GEARDISPLAY', 'gearDisplay'],
                ['SET_CABINTEMPDISPLAY', null],
                ['SET_HVSOCGAUGE', 'hvSocGauge'],
                ['SET_TEMPGAUGEOVERLAY', 'tempGaugeOverlay'],
                ['SET_BRAKEINDICATOR', null],
                ['SET_ICECHARGEBAR', 'iceChargeBar'],
                ['HDR_CL_CORNERS', null],
                ['SET_CORNERLEFTDISPLAY', null],
                ['SET_CORNERRIGHTDISPLAY', null],
                ['BTN_BACKDROP_CAL', null],
                ['SET_GEARDIGITX', 'gearDigitX'],
            ];
            for (let i = 0; i < anyClusterComps.length; i++) {
                if (ui.comp(anyClusterComps[i])) ui.visible(anyClusterComps[i], anyCluster);
            }
            for (let i = 0; i < panelOnlyComps.length; i++) {
                const compName = panelOnlyComps[i][0];
                const setKey = panelOnlyComps[i][1];
                const vehOk = setKey ? isSettingVisibleForVehicle(setKey, vc.vt, vc.opts) : true;
                if (ui.comp(compName)) ui.visible(compName, isPanel && vehOk);
            }
        }

        function syncHudModeVisibility(force) {
            const hudOn = resolveDisplayModes(settings.values).wantHud;
            if (!force && lastHudModeVis === hudOn) return;
            lastHudModeVis = hudOn;
            const comps = [
                'HDR_HUD_NAV', 'SET_HUDNAVMODE', 'SET_HUDNAVALERTS', 'SET_HUDLEFTYIELD', 'SET_HUDHEADWAY',
                'HDR_HUD_DISPLAY', 'SET_HUDRIGHTSLOT', 'SET_HUDCOLORTHEME',
                'HDR_HUD_POS', 'SET_HUDNUDGEX', 'SET_HUDNUDGEY',
            ];
            for (let i = 0; i < comps.length; i++) {
                if (ui.comp(comps[i])) ui.visible(comps[i], hudOn);
            }
        }

        function syncAlertsModeVisibility(force, modelArg) {
            const alOn = resolveDisplayModes(settings.values).alertsEnabled;
            const vc = currentVehicleContext(modelArg);
            const sig = (alOn ? '1' : '0') + '|' + vc.key;
            if (!force && lastAlertsModeVis === sig) return;
            lastAlertsModeVis = sig;
            const hasThresh = isSettingVisibleForVehicle('coldOilC', vc.vt, vc.opts);
            const comps = [
                ['HDR_AL_CATS', true],
                ['SET_ALERTTIRES', true],
                ['SET_ALERTTHERMALS', true],
                ['SET_ALERTELECTRICAL', true],
                ['SET_ALERTBRAKES', true],
                ['SET_ALERTCOLDRPM', isSettingVisibleForVehicle('alertColdRpm', vc.vt, vc.opts)],
                ['HDR_AL_THRESH', hasThresh],
                ['SET_COLDOILC', hasThresh],
                ['SET_OILWARNC', isSettingVisibleForVehicle('oilWarnC', vc.vt, vc.opts)],
                ['SET_COOLANTWARNC', isSettingVisibleForVehicle('coolantWarnC', vc.vt, vc.opts)],
                ['SET_GEARBOXWARNC', isSettingVisibleForVehicle('gearboxWarnC', vc.vt, vc.opts)],
                ['HDR_AL_TEST', true],
                ['BTN_ALERT_PREVIEWS', true],
            ];
            for (let i = 0; i < comps.length; i++) {
                if (ui.comp(comps[i][0])) ui.visible(comps[i][0], alOn && comps[i][1]);
            }
        }

        function syncAlertPreviewVisibility(force, modelArg) {
            const mod = modelArg || buildUiModel();
            const vc = currentVehicleContext(mod);
            const hudAvail = Boolean(settings.get('forceHud') === true || !(mod.profile && mod.profile.hasHud === false));
            const sig = vc.key + '|hud:' + (hudAvail ? 1 : 0);
            if (!force && lastAlertPrevVis === sig) return;
            lastAlertPrevVis = sig;
            const previewMap = [
                ['ALERT_TPMS_LOW', 'tpms_low'],
                ['ALERT_TPMS_CRIT', 'tpms_crit'],
                ['ALERT_TPMS_HOT', 'tpms_hot'],
                ['ALERT_GBX_WARN', 'gbx_warn'],
                ['ALERT_GBX_CRIT', 'gbx_crit'],
                ['ALERT_OIL_HOT', 'oil_hot'],
                ['ALERT_HV_HOT', 'hv_hot'],
                ['ALERT_12V_SOC', 'soc12'],
                ['ALERT_12V_VOLT', 'v12'],
                ['ALERT_BRAKE_HOT', 'brake_hot'],
            ];
            for (let i = 0; i < previewMap.length; i++) {
                const compName = previewMap[i][0];
                const pk = previewMap[i][1];
                if (ui.comp(compName)) ui.visible(compName, isAlertPreviewVisibleForVehicle(pk, vc.vt));
            }
            const navPrevComps = ['ALERT_NAV_TRAFFIC', 'ALERT_NAV_UNEVEN', 'ALERT_NAV_ROUGH', 'ALERT_NAV_CAMERA', 'ALERT_NAV_CURVE'];
            for (let i = 0; i < navPrevComps.length; i++) {
                if (ui.comp(navPrevComps[i])) ui.visible(navPrevComps[i], hudAvail);
            }
        }

        function syncSystemVisibility(force, modelArg) {
            const vc = currentVehicleContext(modelArg);
            if (!force && lastSystemModeVis === vc.key) return;
            lastSystemModeVis = vc.key;
            if (ui.comp('SET_EVEFFUNIT')) ui.visible('SET_EVEFFUNIT', isSettingVisibleForVehicle('evEffUnit', vc.vt, vc.opts));
            if (ui.comp('SET_FUELEFFUNIT')) ui.visible('SET_FUELEFFUNIT', isSettingVisibleForVehicle('fuelEffUnit', vc.vt, vc.opts));
        }

        function syncSystemRows(langArg) {
            const lang = langArg || activeLang();
            setTwoRow('ABOUT_VERSION', trRhmi(lang, 'Cluster+ Version'), (verTag || 'v0.0.0') + '  ·  GNU GPL v3.0');
            setTwoRow('BTN_CREDITS', trRhmi(lang, 'Open-Source Credits'), trRhmi(lang, 'Third-party licenses and attributions'));
        }

        function isWidgetSettingOn(id) {
            return isWidgetEnabled(id, settings.values);
        }

        function currentWidgetOrderSummary(includeCharging, lang) {
            const ord = normalizeWidgetOrder(settings.get('widgetOrder'));
            const parts = [];
            if (includeCharging) parts.push(tr(lang, 'widget.charging.short', 'Chg'));
            for (let i = 0; i < ord.length; i++) {
                if (isWidgetSettingOn(ord[i])) {
                    parts.push(tr(lang, 'widget.' + ord[i] + '.short', WIDGET_META[ord[i]].short));
                }
            }
            return parts.length ? parts.join(' > ') : tr(lang, 'widget.off', 'Off');
        }

        function syncWidgetOrderUi(langArg) {
            const lang = langArg || activeLang();
            const ord = normalizeWidgetOrder(settings.get('widgetOrder'));
            setTwoRow('BTN_WIDGET_ORDER', trRhmi(lang, 'Right widget order'), currentWidgetOrderSummary(false, lang));
            if (widgetOrderSelected >= ord.length) widgetOrderSelected = -1;

            const selId = widgetOrderSelected >= 0 ? ord[widgetOrderSelected] : null;
            const selLabel = selId
                ? tr(lang, 'widget.' + selId + '.label', (WIDGET_META[selId] && WIDGET_META[selId].label) || selId)
                : '';
            if (selId) {
                setTwoRow(
                    'WO_STATUS',
                    tr(lang, 'ui.wo.moving', 'Moving #{0}: {1}', widgetOrderSelected + 1, selLabel),
                    tr(lang, 'ui.wo.moveHint', 'Tap Move Up / Move Down, or tap any position to place it there')
                );
            } else {
                setTwoRow(
                    'WO_STATUS',
                    tr(lang, 'ui.wo.tapHint', 'Tap a widget below to reorder BC cycle'),
                    tr(lang, 'ui.wo.activePrefix', 'Active: {0}', currentWidgetOrderSummary(false, lang))
                );
            }
            ui.enabled('WO_MOVE_UP', widgetOrderSelected > 0);
            ui.enabled('WO_MOVE_DOWN', widgetOrderSelected >= 0 && widgetOrderSelected < ord.length - 1);

            for (let i = 0; i < DEFAULT_WIDGET_ORDER.length; i++) {
                const id = ord[i];
                const meta = WIDGET_META[id] || { label: id, short: id };
                const itemLabel = tr(lang, 'widget.' + id + '.label', meta.label);
                const on = isWidgetSettingOn(id);
                const isSel = i === widgetOrderSelected;
                const row1 = (isSel ? '>> ' : '') + (i + 1) + '. ' + itemLabel + (isSel ? ' <<' : '');
                let row2;
                if (isSel) row2 = tr(lang, 'ui.wo.selHint', 'Selected - tap Move Up/Down or tap again to cancel');
                else if (selId) row2 = tr(lang, 'ui.wo.placeHint', 'Tap to move {0} to position #{1}', selLabel, i + 1);
                else row2 = on ? tr(lang, 'ui.wo.enabledHint', 'Enabled in BC cycle - tap to select') : tr(lang, 'ui.wo.disabledHint', 'Disabled in Cluster - tap to select');
                setTwoRow('WO_SLOT_' + i, row1, row2);
            }
        }

        function syncBackdropCalUi(langArg) {
            if (!clusterVisible && !backdropCalVisible) return;
            const lang = langArg || activeLang();
            const cal = getCalStateSafe();
            const c = cal.curve || 'outer';
            const curLabel = tr(lang, 'calCurve.' + c, CAL_CURVE_LABELS[c] || 'Outer Right');
            const step = cal.step || 5;
            const isBottom = c === 'bottom';

            setTwoRow(
                'BTN_BACKDROP_CAL',
                trRhmi(lang, 'Backdrop curve calibration'),
                cal.isCustom
                    ? tr(lang, 'ui.cal.customActive', 'Custom curve active (tap to adjust)')
                    : tr(lang, 'ui.cal.defaultCurve', 'Default curve (tap to adjust live)')
            );
            setTwoRow(
                'CAL_STATUS',
                curLabel + (isBottom ? '' : tr(lang, 'ui.cal.pointLabel', '  Point {0}/{1}', cal.pointIdx + 1, cal.count)) +
                    tr(lang, 'ui.cal.stepLabel', '  |  Step {0} px', step),
                (isBottom ? tr(lang, 'ui.cal.bottomY', 'Bottom Y: {0}', cal.y) : ('X: ' + cal.x + '   Y: ' + cal.y)) +
                    (cal.saved ? tr(lang, 'ui.cal.savedBadge', '   [Saved]') : tr(lang, 'ui.cal.unsavedBadge', '   [Unsaved]'))
            );
            ui.text('CAL_X_MINUS', tr(lang, 'ui.cal.leftBtn', 'Move Left (X -{0})', step));
            ui.text('CAL_X_PLUS', tr(lang, 'ui.cal.rightBtn', 'Move Right (X +{0})', step));
            ui.text('CAL_Y_MINUS', tr(lang, 'ui.cal.upBtn', 'Move Up (Y -{0})', step));
            ui.text('CAL_Y_PLUS', tr(lang, 'ui.cal.downBtn', 'Move Down (Y +{0})', step));
            ui.text('CAL_STEP', tr(lang, 'ui.cal.stepBtn', 'Step Size: {0} px (1 / 2 / 5 / 15)', step));
            ui.text('CAL_CURVE', tr(lang, 'ui.cal.curveBtn', 'Active Edge: {0} (tap to switch)', curLabel));
            ui.enabled('CAL_X_MINUS', !isBottom);
            ui.enabled('CAL_X_PLUS', !isBottom);
            ui.enabled('CAL_PT_PREV', !isBottom && cal.count > 1);
            ui.enabled('CAL_PT_NEXT', !isBottom && cal.count > 1);
            ui.enabled('CAL_ADD_PT', !isBottom && cal.count < 40);
            ui.enabled('CAL_DEL_PT', !isBottom && cal.count > 2);
            setTwoRow(
                'CAL_FILE_INFO',
                cal.saved ? tr(lang, 'ui.cal.fileSaved', 'Calibration file saved') : tr(lang, 'ui.cal.fileUnsaved', 'Calibration file (not yet saved)'),
                cal.path || (DEFAULT_DAEMON_DATA_DIR + '/backdrop_calibration.json')
            );
        }

        function syncAlertPreviewStatus(model) {
            const lang = activeLang(model);
            const vehList = (model && Array.isArray(model.previewAlerts) && model.previewAlerts.length)
                ? model.previewAlerts
                : (model && model.previewAlert ? [model.previewAlert] : []);
            const navList = (model && Array.isArray(model.previewHudNavAlerts) && model.previewHudNavAlerts.length)
                ? model.previewHudNavAlerts
                : (model && model.previewHudNavAlert ? [model.previewHudNavAlert] : []);
            const pList = vehList.concat(navList);
            const pa = pList[0] || null;
            const rem = model && model.alertPreviewRemSec ? model.alertPreviewRemSec : 0;
            const dismissed = Boolean(model && model.alertPreviewDismissed);
            const summaryTxt = (pa && rem > 0)
                ? (pList.length > 1
                    ? tr(lang, 'ui.alertPrev.multiLeft', '{0} alerts cycling ({1}s left)', pList.length, rem)
                    : tr(lang, 'ui.alertPrev.left', '{0} ({1}s left)', (pa.hudText || pa.label || pa.title), rem))
                : '';
            setTwoRow(
                'BTN_ALERT_PREVIEWS',
                trRhmi(lang, 'Preview Alerts'),
                summaryTxt || trRhmi(lang, 'Test vehicle, traffic and road hazard alerts')
            );
            if (pa && rem > 0) {
                const prefix = dismissed
                    ? tr(lang, 'ui.alertPrev.dismissed', 'Dismissed via BC: ')
                    : tr(lang, 'ui.alertPrev.showing', 'Showing: ');
                const subDesc = pList.length > 1
                    ? pList.map((x) => x.hudText || x.label || x.title).join(' · ')
                    : (pa.hudText || pa.title || tr(lang, 'ui.alertPrev.active', 'Preview active'));
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    prefix + summaryTxt,
                    subDesc +
                        (dismissed ? tr(lang, 'ui.alertPrev.retrigger', ' - tap any alert to re-trigger') : tr(lang, 'ui.alertPrev.dismissHint', ' - press BC to dismiss'))
                );
            } else {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr(lang, 'ui.alertPrev.none', 'No Alert Preview Active'),
                    tr(lang, 'ui.alertPrev.noneHint', 'Tap any alert below to auto-switch Right Widget & HUD for 30s')
                );
            }
        }

        function buildDiagSnapshot(model) {
            const lang = activeLang(model);
            const rawRows = (model && model.diag && model.diag.rows) || null;
            const rows = Object.create(null);
            const svc = daemon.status;

            const fallbackDetail = svc === 'connecting'
                ? tr(lang, 'cid.svc.startingTitle', 'Cluster+ service is starting...')
                : (svc === 'unavailable'
                    ? tr(lang, 'cid.svc.unavailableTitle', 'Cluster+ background service is not running')
                    : '--');

            const groups = [];
            for (let g = 0; g < DIAG_GROUPS_SCHEMA.length; g++) {
                const gDef = DIAG_GROUPS_SCHEMA[g];
                const gRows = [];
                for (let k = 0; k < gDef.keys.length; k++) {
                    const key = gDef.keys[k];
                    const fromDaemon = rawRows && rawRows[key];
                    let row;
                    if (fromDaemon && typeof fromDaemon === 'object') {
                        row = {
                            title: String(fromDaemon.title || trRhmi(lang, DIAG_ROW_FALLBACK_TITLES[key] || key)),
                            detail: String(fromDaemon.detail != null ? fromDaemon.detail : '--'),
                        };
                    } else if (key === 'DIAG_LANG') {
                        const li = formatDiagLanguage(model && model.telemetry && model.telemetry.displayLanguage, settings.get('language'), lang);
                        row = { title: li.title, detail: li.detail };
                    } else {
                        row = {
                            title: trRhmi(lang, DIAG_ROW_FALLBACK_TITLES[key] || key),
                            detail: fallbackDetail,
                        };
                    }
                    rows[key] = row;
                    gRows.push(row);
                }
                groups.push({
                    title: trRhmi(lang, gDef.titleEn),
                    rows: gRows,
                });
            }
            return { rows, groups };
        }

        function updateMainSummary(model) {
            const lang = activeLang(model);
            const t = model.telemetry;
            const units = model.units;
            const sum = model.renderSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const hudAvail = Boolean(settings.get('forceHud') === true || !(model.profile && model.profile.hasHud === false));
            const modes = resolveDisplayModes(settings.values, { hudAvailable: hudAvail });
            const anyOn = modes.anyDisplayOn;
            if (ui.comp('TAB_HUD')) ui.visible('TAB_HUD', hudAvail);

            if (daemon.status === 'connecting') {
                setTwoRow(
                    'STATUS_SUMMARY',
                    tr(lang, 'cid.svc.startingTitle', 'Cluster+ service is starting...'),
                    tr(lang, 'cid.svc.startingSub', 'Connecting to display service. Your settings will appear shortly.')
                );
            } else if (daemon.status === 'unavailable') {
                setTwoRow(
                    'STATUS_SUMMARY',
                    tr(lang, 'cid.svc.unavailableTitle', 'Cluster+ background service is not running'),
                    tr(lang, 'cid.svc.unavailableSub', 'Check that Cluster+ Background Service is installed in MGU Store, or restart iDrive.')
                );
            } else if (sum.conflictSlot) {
                setTwoRow(
                    'STATUS_SUMMARY',
                    tr(lang, 'ui.actionConflictTitle', 'Action Needed: Revert cluster-render.local.conf ({0})', sum.panelSlot || sum.conflictSlot),
                    tr(lang, 'ui.actionConflictDesc', 'Slot 0x202 hides Power Gauge; run configure-cluster-slot.sh --revert for 0x203')
                );
            } else {
                const clusterNote = sum.showMapOverlay ? tr(lang, 'ui.main.mapOverlay', '  |  Map Area Only')
                    : (sum.isCharging ? tr(lang, 'ui.main.charging', '  |  Charging (auto)')
                        : (sum.hudYieldedToNav ? tr(lang, 'ui.main.hudYielded', '  |  HUD yielded ({0})', sum.hudYieldReason || 'mini-map')
                            : (sum.wocHudOverlay ? tr(lang, 'ui.main.hudWaze', '  |  HUD over Waze')
                                : (sum.showHudAlertCard ? tr(lang, 'ui.main.hudAlert', '  |  HUD Alert ({0})', (sum.hudNavAlertTitle || 'Road'))
                                    : (sum.showOwnHudNav ? tr(lang, 'ui.main.hudNav', '  |  HUD + Nav') : '')))));
                const verPrefix = verTag ? ('Cluster+ ' + verTag + '  |  ') : '';
                const stateTag = verPrefix + (!anyOn ? tr(lang, 'ui.main.paused', 'Paused')
                    : (sum.ready ? tr(lang, 'ui.main.active', 'Active') : tr(lang, 'ui.main.waitingCr', 'Waiting for cluster-render')) +
                      '  |  ' + (t.demo ? tr(lang, 'ui.main.demo', 'Demo') : tr(lang, 'ui.main.live', 'Live')) + ' ' + String(model.profile.mode || 'hybrid').toUpperCase().replace('_', ' ') +
                      clusterNote);
                const socPart = (typeof t.soc === 'number' && isFinite(t.soc)) ? (tr(lang, 'ov.soc', 'SOC') + ' ' + Math.round(t.soc) + '%')
                    : (tr(lang, 'ov.tag.oil', 'OIL') + ' ' + fmtTempSimple(t.oilTempC, units));
                const gearPart = sum.isCharging
                    ? tr(lang, 'ui.main.stage', 'Stage {0}', 'P')
                    : (sum.inNormalD ? tr(lang, 'ui.main.gearD', 'Gear D{0}', Math.round(t.gear)) : tr(lang, 'ui.main.stage', 'Stage {0}', (t.stage || '--')));
                const detailLine = hero.value + ' ' + hero.unit +
                    '  |  ' + cleanRhmiText(sum.subText || '--') +
                    '  |  ' + socPart +
                    '  |  ' + gearPart;
                setTwoRow('STATUS_SUMMARY', stateTag, detailLine);
            }

            const clusExtras = [];
            if (settings.get('cabinTempDisplay') !== false) clusExtras.push(tr(lang, 'ui.main.cabin', 'Cabin'));
            if (settings.get('hvSocGauge') !== false && (model.profile.vehicleType === 'phev' || model.profile.vehicleType === 'bev')) {
                clusExtras.push(tr(lang, 'ui.main.hvPct', 'HV%'));
            }
            if (resolveTempGaugeSimple(settings.get('tempGaugeOverlay'), model.profile.vehicleType) !== 'off') {
                clusExtras.push(tr(lang, 'ui.main.tempGauge', 'Temp'));
            }
            const clusLine = modes.clusterMode === 'off'
                ? trRhmi(lang, 'Off (stock BMW cluster)')
                : (modes.clusterMode === 'map_only'
                    ? tr(lang, 'ui.main.map0x100', 'Map Area Only')
                    : (tr(lang, 'ui.main.fullPanel', 'Full Cluster') +
                        '  |  ' + tr(lang, 'ui.main.widgets', 'Widgets: {0}', currentWidgetOrderSummary(Boolean(sum.isCharging), lang)) +
                        (clusExtras.length ? ('  |  +' + clusExtras.join('/')) : '')));
            setTwoRow('TAB_CLUSTER', trRhmi(lang, 'Instrument Cluster'), clusLine);

            const vt = resolveEffectiveVehicleType(settings.values, model);
            const slotLabels = {
                auto: optionLabelForVehicle('hudRightSlot', 'auto', trRhmi(lang, 'Auto (Adaptive)'), vt, lang, tr, trRhmi),
                power: trRhmi(lang, 'Power Only'),
                rpm_boost: trRhmi(lang, 'RPM + Boost'),
                rpm_torque: trRhmi(lang, 'RPM + Torque'),
                hv_soc: trRhmi(lang, 'HV Battery %'),
                oil_coolant: trRhmi(lang, 'Oil / Coolant'),
                off: trRhmi(lang, 'Off'),
            };
            const themeLabels = {
                auto: trRhmi(lang, 'Auto (Follow Driving Mode)'),
                platinum: trRhmi(lang, 'Platinum Neutral'),
                cyan: trRhmi(lang, 'Electric Cyan'),
                amber: trRhmi(lang, 'Classic BMW Amber'),
                crimson: trRhmi(lang, 'Racing Crimson'),
            };
            const hudLine = !modes.wantHud
                ? trRhmi(lang, 'Off (stock BMW HUD)')
                : ((slotLabels[settings.get('hudRightSlot') || 'auto'] || trRhmi(lang, 'Auto (Adaptive)')) +
                    '  |  ' + (themeLabels[settings.get('hudColorTheme') || 'auto'] || trRhmi(lang, 'Auto (Follow Driving Mode)')));
            setTwoRow('TAB_HUD', trRhmi(lang, 'Head-Up Display'), hudLine);

            const alParts = [];
            if (settings.get('alertTires') !== false) alParts.push(tr(lang, 'ui.main.tires', 'Tires'));
            if (settings.get('alertThermals') !== false) alParts.push(tr(lang, 'ui.main.thermals', 'Thermals'));
            if (settings.get('alertElectrical') !== false) alParts.push(tr(lang, 'ui.main.v12', '12V'));
            if (settings.get('alertBrakes') !== false) alParts.push(tr(lang, 'ui.main.brakes', 'Brakes'));
            if (isSettingVisibleForVehicle('alertColdRpm', vt) && settings.get('alertColdRpm') === true) {
                alParts.push(tr(lang, 'ui.main.coldRpm', 'Cold RPM'));
            }
            const alLine = !modes.alertsEnabled
                ? tr(lang, 'ui.main.paused', 'Paused')
                : ((alParts.length ? alParts.join(' + ') : tr(lang, 'ui.main.allOff', 'All Off')) +
                    (model.profile && model.profile.activeAlertsCount > 0
                        ? ('  |  ' + tr(lang, 'ui.main.activeAlerts', 'Active: {0}', model.profile.activeAlertsCount)) : ''));
            setTwoRow('TAB_ALERTS', trRhmi(lang, 'Smart Alerts'), alLine);

            const vehLabel = model.profile.vehicleType === 'bev'
                ? tr(lang, 'cid.veh.bev', 'Pure Electric')
                : (model.profile.vehicleType === 'ice'
                    ? tr(lang, 'cid.veh.ice', 'Gas / Diesel')
                    : tr(lang, 'cid.veh.phev', 'Plug-in Hybrid'));
            const unitDisp = units.system === 'auto'
                ? trRhmi(lang, 'Auto')
                : (units.system === 'metric' ? tr(lang, 'cid.unit.metric', 'Metric') : units.system.toUpperCase());
            const langDisp = tr(lang, 'langName.' + lang, lang.toUpperCase());
            const sysLine = tr(lang, 'ui.main.units', 'Units: {0}', unitDisp) +
                '  |  ' + langDisp +
                '  |  ' + vehLabel;
            setTwoRow('TAB_SYSTEM', trRhmi(lang, 'Units, Language & Vehicle'), sysLine);

            const diagLine = daemon.status !== 'connected'
                ? (daemon.status === 'connecting'
                    ? tr(lang, 'cid.svc.startingTitle', 'Cluster+ service is starting...')
                    : tr(lang, 'cid.svc.unavailableTitle', 'Cluster+ background service is not running'))
                : ((t.demo ? tr(lang, 'ui.main.demo', 'Demo') : tr(lang, 'ui.main.live', 'Live')) +
                    '  |  ' + (sum.ready ? tr(lang, 'ui.diag.conn.ready', 'Connected') : tr(lang, 'ui.diag.conn.off', 'Disconnected')));
            setTwoRow('BTN_DIAG', trRhmi(lang, 'Live Telemetry & Diagnostics'), diagLine);
        }

        function updateDiagRows(model) {
            const lang = activeLang(model);
            const t = model.telemetry;
            const snap = buildDiagSnapshot(model);
            const keys = Object.keys(snap.rows);
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                setTwoRow(k, snap.rows[k].title, snap.rows[k].detail);
            }
            if (t.probeRemainingSec > 0) {
                lastProbeActive = true;
                ui.text('BTN_PROBE_BRAKE', tr(lang, 'ui.probe.recording', 'Recording Probe ({0}s)...', t.probeRemainingSec));
            } else if (lastProbeActive) {
                lastProbeActive = false;
                ui.text('BTN_PROBE_BRAKE', tr(lang, 'ui.probe.saved', 'Saved {0}', t.probeSavedPath || (DEFAULT_DAEMON_DATA_DIR + '/brake-probe.log')));
            }
            if (ui.comp('BTN_EXPORT_LOGS')) {
                const scanned = cachedLogsInfo || collectLogFiles(DEFAULT_DAEMON_DATA_DIR);
                const sub = scanned.files && scanned.files.length > 0
                    ? ('SSH: ' + scanned.primaryPath + ' (' + formatBytes(scanned.totalBytes) + ')')
                    : ('SSH: ' + scanned.primaryPath);
                setTwoRow('BTN_EXPORT_LOGS', trRhmi(lang, 'Export Logs'), sub);
            }
        }

        function refreshVisibleUi(forceRhmi) {
            const model = buildUiModel();
            const lang = activeLang(model);
            const skipRhmiForCid = Boolean(cidMode && !anyRhmiSubVisible());

            if (!skipRhmiForCid && anyRhmiVisible()) {
                if (anyRhmiSubVisible() || normalizeActiveLang(lang) !== 'en' || lastBundleLang !== 'en') {
                    applyRhmiLanguage(lang, false);
                } else {
                    const curU = model.units;
                    if ((curU && curU.tempUnit) === 'F' && lastUiTempUnit !== 'F') {
                        syncTempSliderLabels(lang);
                    }
                }
                if (clusterVisible) syncClusterModeVisibility(forceRhmi, model);
                if (hudVisible) syncHudModeVisibility(forceRhmi);
                if (alertsVisible) syncAlertsModeVisibility(forceRhmi, model);
                if (alertPreviewsVisible) syncAlertPreviewVisibility(forceRhmi, model);
                if (systemVisible) {
                    syncSystemVisibility(forceRhmi, model);
                    syncSystemRows(lang);
                }
                if (clusterVisible || widgetOrderVisible) syncWidgetOrderUi(lang);
                if (clusterVisible || backdropCalVisible) syncBackdropCalUi(lang);
                if (alertsVisible || alertPreviewsVisible) syncAlertPreviewStatus(model);
                if (mainVisible) {
                    try { updateMainSummary(model); } catch (e) { log.warn('main summary: ' + (e.message || e)); }
                }
                if (diagVisible) {
                    try { updateDiagRows(model); } catch (e) { log.warn('diag update: ' + (e.message || e)); }
                }
            }
            if (cidUi) {
                try { cidUi.onModelTick(model); } catch (e) { log.warn('cid ui tick: ' + (e.message || e)); }
            }
        }

        function handleSettingError(key, err) {
            const code = err && err.code;
            const lang = activeLang();
            if (code === 'no_driver_profile') {
                applyingFromDaemon = true;
                try { settings.values.driverProfileOwn = false; } finally { applyingFromDaemon = false; }
                if (cidUi) {
                    cidUi.onSettingsChanged();
                    cidUi.showToast(tr(lang, 'cid.sys.profileNoDriverToast', 'No active BMW driver profile detected yet'));
                }
                if (anyRhmiVisible() && typeof ctx.refreshSettings === 'function') {
                    try { ctx.refreshSettings({ force: true }); } catch (e) { /* ignore */ }
                }
                return;
            }
            if (code === 'service_unavailable') {
                if (cidUi) cidUi.showToast(tr(lang, 'cid.svc.unavailableToast', 'Cluster+ background service is not running'));
                return;
            }
            log.warn('set_setting ' + key + ' failed: ' + ((err && err.message) || err));
        }

        function sendSettingToDaemon(key, value) {
            if (!daemon.isConnected()) {
                handleSettingError(key, { code: 'service_unavailable' });
                return;
            }
            daemon.setSetting(key, value).catch((err) => handleSettingError(key, err));
        }

        function sendSettingsBatchToDaemon(map) {
            if (!map || typeof map !== 'object') return;
            applyingFromDaemon = true;
            try {
                const keys = Object.keys(map);
                for (let i = 0; i < keys.length; i++) {
                    settings.values[keys[i]] = map[keys[i]];
                }
            } finally {
                applyingFromDaemon = false;
            }
            if (!daemon.isConnected()) {
                handleSettingError('batch', { code: 'service_unavailable' });
                return;
            }
            daemon.setSettings(map).catch((err) => handleSettingError('batch', err));
        }

        function triggerReadUdsNow() {
            if (!daemon.isConnected()) {
                if (cidUi) cidUi.showToast(tr(activeLang(), 'cid.svc.unavailableToast', 'Cluster+ background service is not running'));
                return;
            }
            readingUdsNow = true;
            ui.text('BTN_READ_NOW', tr(activeLang(), 'ui.probe.reading', 'Reading UDS...'));
            daemon.triggerUdsRead().then(() => {
                readingUdsNow = false;
                ui.text('BTN_READ_NOW', trRhmi(activeLang(), 'Read UDS Sensors Now'));
                refreshVisibleUi(true);
            }).catch((err) => {
                readingUdsNow = false;
                ui.text('BTN_READ_NOW', trRhmi(activeLang(), 'Read UDS Sensors Now'));
                log.warn('trigger_uds_read failed: ' + ((err && err.message) || err));
                refreshVisibleUi(true);
            });
        }

        function triggerProbeNow() {
            if (!daemon.isConnected()) {
                if (cidUi) cidUi.showToast(tr(activeLang(), 'cid.svc.unavailableToast', 'Cluster+ background service is not running'));
                return;
            }
            lastProbeActive = true;
            ui.text('BTN_PROBE_BRAKE', tr(activeLang(), 'ui.probe.recording', 'Recording Probe ({0}s)...', 30));
            daemon.startProbe30s(30).then(() => {
                refreshVisibleUi(true);
            }).catch((err) => {
                log.warn('start_probe_30s failed: ' + ((err && err.message) || err));
                refreshVisibleUi(true);
            });
        }

        function sendCalAction(params) {
            if (!daemon.isConnected()) {
                if (cidUi) cidUi.showToast(tr(activeLang(), 'cid.svc.unavailableToast', 'Cluster+ background service is not running'));
                return Promise.resolve();
            }
            return daemon.backdropCal(params).then(() => {
                syncBackdropCalUi();
                if (cidUi) cidUi.requestRedraw();
            }).catch((err) => {
                log.warn('backdrop_cal failed: ' + ((err && err.message) || err));
            });
        }

        let cidUi = null;
        const logExporter = new LogExporter({
            dataDir: DEFAULT_DAEMON_DATA_DIR,
            log,
            fetchLogInfo: () => {
                if (!daemon.isConnected()) return Promise.resolve(null);
                return daemon.getLogs().then((resp) => {
                    cachedLogsInfo = resp;
                    return resp;
                }).catch(() => null);
            },
            onChange: () => {
                if (cidUi) cidUi.onLogExportState();
            },
        });

        daemon.on('settings', (nextSettings) => {
            applyDaemonSettings(nextSettings);
        });

        daemon.on('snapshot', () => {
            refreshVisibleUi(false);
        });

        daemon.on('status', () => {
            if (cidUi) cidUi.onServiceStatusChanged();
            refreshVisibleUi(true);
        });

        settings.onChange((key, value) => {
            if (applyingFromDaemon) return;
            sendSettingToDaemon(key, value);
            if (cidUi) cidUi.onSettingsChanged();
            refreshVisibleUi(false);
        });

        cidUi = process.env.CLUSTER_METRICS_NO_CID_UI === '1' ? null : new CidUi({
            settings,
            spec: ctx.spec,
            log,
            version: appVersion,
            getModel: () => buildUiModel(),
            getLang: (m) => activeLang(m),
            getDiagGroups: (m) => buildDiagSnapshot(m).groups,
            getCalState: () => getCalStateSafe(),
            getServiceStatus: () => daemon.status,
            actions: {
                setSettings: (map) => sendSettingsBatchToDaemon(map),
                resetWidgetOrder: () => {
                    if (daemon.isConnected()) {
                        daemon.resetWidgetOrder().catch((err) => handleSettingError('widgetOrder', err));
                    } else {
                        handleSettingError('widgetOrder', { code: 'service_unavailable' });
                    }
                },
                retryService: () => daemon.retryNow(),
                readUdsNow: triggerReadUdsNow,
                isReadingUds: () => readingUdsNow,
                startProbe: triggerProbeNow,
                getLogExportState: () => logExporter.getState(),
                openLogExport: () => { logExporter.open(); },
                closeLogExport: () => { logExporter.close(); },
                refreshLogExport: () => { logExporter.refresh(); },
                sendLogsToPeer: (peerId) => { logExporter.sendToPeer(peerId); },
                cancelLogExport: () => { logExporter.cancel(); },
                triggerAlertPreview: (key) => {
                    if (!daemon.isConnected()) {
                        if (cidUi) cidUi.showToast(tr(activeLang(), 'cid.svc.unavailableToast', 'Cluster+ background service is not running'));
                        return;
                    }
                    daemon.setAlertPreview(key).then(() => refreshVisibleUi(true)).catch(() => {});
                },
                clearAlertPreview: () => {
                    if (!daemon.isConnected()) return;
                    daemon.setAlertPreview(null).then(() => refreshVisibleUi(true)).catch(() => {});
                },
                setCalActive: (on) => {
                    sendCalAction({ action: 'set_active', active: Boolean(on) });
                },
                clearPositionGuide: () => {
                    if (daemon.isConnected()) {
                        daemon.clearPositionGuide().catch(() => {});
                    }
                },
                calSetCurve: (curve) => { sendCalAction({ action: 'set_curve', curve }); },
                calSetStep: (step) => { sendCalAction({ action: 'set_step', step }); },
                calPrev: () => { sendCalAction({ action: 'prev_point' }); },
                calNext: () => { sendCalAction({ action: 'next_point' }); },
                calAdd: () => { sendCalAction({ action: 'add_point' }); },
                calDel: () => { sendCalAction({ action: 'del_point' }); },
                calNudge: (dx, dy) => { sendCalAction({ action: 'nudge', dx, dy }); },
                calSave: () => { sendCalAction({ action: 'save' }); },
                calReset: () => { sendCalAction({ action: 'reset' }); },
                hasEmbedHost: Boolean(ui.comp && ui.comp('CID_EMBED')),
                onNavDepthChange: (nextDepth, prevDepth) => {
                    if (!cidMode) return;
                    if (!anyHostVis(cidMode)) return;
                    cidDepthTransitionUntil = Date.now() + 650;
                    if (nextDepth > prevDepth) {
                        cidDepthOpeningTo = nextDepth;
                        if (cidDepthOpenTimer) clearTimeout(cidDepthOpenTimer);
                        cidDepthOpenTimer = setTimeout(() => {
                            cidDepthOpenTimer = null;
                            cidDepthOpeningTo = 0;
                        }, 650);
                        if (cidDepthOpenTimer.unref) cidDepthOpenTimer.unref();
                        for (let d = prevDepth + 1; d <= nextDepth; d++) {
                            const sn = hostStateName(cidMode, d);
                            if (sn && ui.comp && ui.comp(sn)) {
                                delete cidProgrammaticClose[sn];
                                ui.open(sn);
                            }
                        }
                    } else if (nextDepth < prevDepth) {
                        if (cidDepthOpeningTo > nextDepth) cidDepthOpeningTo = 0;
                        for (let d = prevDepth; d > nextDepth; d--) {
                            const sn = hostStateName(cidMode, d);
                            if (sn && ui.comp && ui.comp(sn)) {
                                cidProgrammaticClose[sn] = Date.now();
                                ui.close(sn);
                            }
                        }
                    }
                },
                onModeChange: (mode) => {
                    cidMode = mode;
                    const targetState = mode === 'embed' ? 'CID_EMBED'
                        : (mode === 'layer' && ui.comp && ui.comp('CID_LAYER') ? 'CID_LAYER' : 'MAIN');
                    if (typeof ui.setEntryState === 'function') {
                        ui.setEntryState(targetState).catch(() => {});
                    }
                    if (mode && cidMainShown && !anyRhmiSubVisible() && targetState !== 'MAIN') {
                        ui.open(targetState);
                    } else if (!mode && (anyHostVis('embed') || anyHostVis('layer'))) {
                        ui.open('MAIN');
                    }
                    syncCidHostVisibility();
                },
                onUiModeChange: (mode) => {
                    cidUiMode = mode || 'hub';
                    syncDaemonConnection();
                },
                onDiagVisible: (on) => {
                    cidUiMode = on ? 'diag' : (cidUi ? cidUi.currentUiMode() : 'hub');
                    syncDaemonConnection();
                },
                onCidVisibility: (shown, isDiag, mode) => {
                    cidShown = Boolean(shown);
                    cidUiMode = shown ? (mode || (isDiag ? 'diag' : 'hub')) : 'off';
                    syncDaemonConnection();
                },
            },
        });

        function syncCidHostVisibility(allowSettle) {
            if (!cidUi) return;
            const anySub = anyRhmiSubVisible();
            let hostOn = false;
            if (cidMode === 'embed') {
                hostOn = Boolean(anyHostVis('embed') && !anySub);
            } else if (cidMode === 'layer') {
                const stateFocused = (name) => (typeof ui.hasFocus === 'function' ? Boolean(ui.hasFocus(name)) : true);
                let anyLayerFocused = false;
                for (let i = 0; i < CID_LAYER_STATES.length; i++) {
                    if (cidLayerVis[i] && stateFocused(CID_LAYER_STATES[i])) {
                        anyLayerFocused = true;
                        break;
                    }
                }
                hostOn = Boolean((anyLayerFocused || (cidMainShown && stateFocused('MAIN'))) && !anySub);
            }
            if (hostOn) {
                if (cidHideSettleTimer) {
                    clearTimeout(cidHideSettleTimer);
                    cidHideSettleTimer = null;
                }
                cidUi.setHostVisible(true);
            } else if (allowSettle && !anySub && cidUi.hostVisible &&
                (cidDepthOpeningTo > 0 || Date.now() < cidDepthTransitionUntil || cidUi.navDepth() > 1)) {
                if (!cidHideSettleTimer) {
                    cidHideSettleTimer = setTimeout(() => {
                        cidHideSettleTimer = null;
                        syncCidHostVisibility(false);
                    }, 350);
                    if (cidHideSettleTimer.unref) cidHideSettleTimer.unref();
                }
            } else {
                if (cidHideSettleTimer) {
                    clearTimeout(cidHideSettleTimer);
                    cidHideSettleTimer = null;
                }
                cidUi.setHostVisible(false);
            }
        }

        if (cidUi) {
            cidUi.start();
            syncCidHostVisibility();
        }

        // ---- RHMI Fallback Click Handlers ----

        ui.onClick('STATUS_SUMMARY', () => {
            if (daemon.status === 'unavailable') {
                daemon.retryNow();
            }
        });

        ui.onClick('TAB_SYSTEM', () => {
            systemVisible = true;
            const mod = buildUiModel();
            syncSystemVisibility(true, mod);
            syncSystemRows(activeLang(mod));
            ui.open('SYSTEM');
        });

        ui.onClick('BTN_CREDITS', () => { ui.open('CREDITS'); });

        ui.onClick('TAB_ALERTS', () => {
            alertsVisible = true;
            const mod = buildUiModel();
            syncAlertsModeVisibility(true, mod);
            syncAlertPreviewStatus(mod);
            ui.open('ALERTS');
        });

        ui.onClick('BTN_ALERT_PREVIEWS', () => {
            alertPreviewsVisible = true;
            const mod = buildUiModel();
            syncAlertPreviewVisibility(true, mod);
            syncAlertPreviewStatus(mod);
            ui.open('ALERT_PREVIEWS');
        });

        const alertButtons = [
            ['ALERT_TPMS_LOW', 'tpms_low'],
            ['ALERT_TPMS_CRIT', 'tpms_crit'],
            ['ALERT_TPMS_HOT', 'tpms_hot'],
            ['ALERT_GBX_WARN', 'gbx_warn'],
            ['ALERT_GBX_CRIT', 'gbx_crit'],
            ['ALERT_OIL_HOT', 'oil_hot'],
            ['ALERT_HV_HOT', 'hv_hot'],
            ['ALERT_12V_SOC', 'soc12'],
            ['ALERT_12V_VOLT', 'v12'],
            ['ALERT_BRAKE_HOT', 'brake_hot'],
            ['ALERT_NAV_TRAFFIC', 'nav_traffic'],
            ['ALERT_NAV_UNEVEN', 'nav_uneven'],
            ['ALERT_NAV_ROUGH', 'nav_rough'],
            ['ALERT_NAV_CAMERA', 'nav_camera'],
            ['ALERT_NAV_CURVE', 'nav_curve'],
            ['ALERT_CLEAR', null],
        ];
        alertButtons.forEach((pair) => {
            ui.onClick(pair[0], () => {
                if (!daemon.isConnected()) return;
                daemon.setAlertPreview(pair[1]).then(() => refreshVisibleUi(true)).catch(() => {});
            });
        });

        ui.onClick('TAB_CLUSTER', () => {
            clusterVisible = true;
            syncClusterModeVisibility(true);
            syncWidgetOrderUi();
            syncBackdropCalUi();
            ui.open('CLUSTER');
        });

        ui.onClick('BTN_BACKDROP_CAL', () => {
            backdropCalVisible = true;
            syncDaemonConnection();
            sendCalAction({ action: 'set_active', active: true });
            ui.open('BACKDROP_CAL');
        });

        ui.onClick('CAL_X_MINUS', () => { sendCalAction({ action: 'nudge', dx: -(getCalStateSafe().step || 5), dy: 0 }); });
        ui.onClick('CAL_X_PLUS', () => { sendCalAction({ action: 'nudge', dx: getCalStateSafe().step || 5, dy: 0 }); });
        ui.onClick('CAL_Y_MINUS', () => { sendCalAction({ action: 'nudge', dx: 0, dy: -(getCalStateSafe().step || 5) }); });
        ui.onClick('CAL_Y_PLUS', () => { sendCalAction({ action: 'nudge', dx: 0, dy: getCalStateSafe().step || 5 }); });

        ui.onClick('CAL_STEP', () => {
            const idx = CAL_STEPS.indexOf(getCalStateSafe().step || 5);
            sendCalAction({ action: 'set_step', step: CAL_STEPS[(idx + 1) % CAL_STEPS.length] });
        });
        ui.onClick('CAL_PT_PREV', () => { sendCalAction({ action: 'prev_point' }); });
        ui.onClick('CAL_PT_NEXT', () => { sendCalAction({ action: 'next_point' }); });
        ui.onClick('CAL_CURVE', () => {
            const idx = CAL_CURVES.indexOf(getCalStateSafe().curve || 'outer');
            sendCalAction({ action: 'set_curve', curve: CAL_CURVES[(idx + 1) % CAL_CURVES.length] });
        });
        ui.onClick('CAL_ADD_PT', () => { sendCalAction({ action: 'add_point' }); });
        ui.onClick('CAL_DEL_PT', () => { sendCalAction({ action: 'del_point' }); });
        ui.onClick('CAL_SAVE', () => { sendCalAction({ action: 'save' }); });
        ui.onClick('CAL_RESET', () => { sendCalAction({ action: 'reset' }); });

        ui.onClick('BTN_WIDGET_ORDER', () => {
            widgetOrderVisible = true;
            widgetOrderSelected = -1;
            syncWidgetOrderUi();
            ui.open('WIDGET_ORDER');
        });

        ui.onClick('WO_MOVE_UP', () => {
            if (widgetOrderSelected <= 0) return;
            const next = moveWidgetInOrder(settings.get('widgetOrder'), widgetOrderSelected, widgetOrderSelected - 1);
            widgetOrderSelected -= 1;
            settings.set('widgetOrder', next.join(','), 'user');
            syncWidgetOrderUi();
        });

        ui.onClick('WO_MOVE_DOWN', () => {
            const cur = normalizeWidgetOrder(settings.get('widgetOrder'));
            if (widgetOrderSelected < 0 || widgetOrderSelected >= cur.length - 1) return;
            const next = moveWidgetInOrder(cur, widgetOrderSelected, widgetOrderSelected + 1);
            widgetOrderSelected += 1;
            settings.set('widgetOrder', next.join(','), 'user');
            syncWidgetOrderUi();
        });

        ui.onClick('WO_RESET', () => {
            widgetOrderSelected = -1;
            if (daemon.isConnected()) {
                daemon.resetWidgetOrder().catch((err) => handleSettingError('widgetOrder', err));
            } else {
                settings.set('widgetOrder', DEFAULT_WIDGET_ORDER.join(','), 'user');
            }
            syncWidgetOrderUi();
        });

        for (let slotIdx = 0; slotIdx < DEFAULT_WIDGET_ORDER.length; slotIdx++) {
            const idxCopy = slotIdx;
            ui.onClick('WO_SLOT_' + idxCopy, () => {
                if (widgetOrderSelected < 0) {
                    widgetOrderSelected = idxCopy;
                    syncWidgetOrderUi();
                } else if (widgetOrderSelected === idxCopy) {
                    widgetOrderSelected = -1;
                    syncWidgetOrderUi();
                } else {
                    const next = moveWidgetInOrder(settings.get('widgetOrder'), widgetOrderSelected, idxCopy);
                    widgetOrderSelected = -1;
                    settings.set('widgetOrder', next.join(','), 'user');
                    syncWidgetOrderUi();
                }
            });
        }

        ui.onClick('TAB_HUD', () => {
            hudVisible = true;
            syncHudModeVisibility(true);
            ui.open('HUD');
        });

        ui.onClick('BTN_DIAG', () => {
            diagVisible = true;
            syncDaemonConnection();
            ui.open('DIAG');
        });

        ui.onClick('BTN_READ_NOW', triggerReadUdsNow);
        ui.onClick('BTN_PROBE_BRAKE', triggerProbeNow);

        ui.onClick('BTN_EXPORT_LOGS', () => {
            const showLogsRow = (info) => {
                const scanned = info || collectLogFiles(DEFAULT_DAEMON_DATA_DIR);
                const sub = scanned.files && scanned.files.length > 0
                    ? ('SSH: ' + scanned.primaryPath + ' (' + formatBytes(scanned.totalBytes) + ')')
                    : ('SSH: ' + scanned.primaryPath);
                setTwoRow('BTN_EXPORT_LOGS', trRhmi(activeLang(), 'Export Logs'), sub);
            };
            if (daemon.isConnected()) {
                daemon.getLogs().then((resp) => {
                    cachedLogsInfo = resp;
                    showLogsRow(resp);
                }).catch(() => showLogsRow(null));
            } else {
                showLogsRow(null);
            }
        });

        if (typeof ui.onFocus === 'function') {
            ui.onFocus((name, focused) => {
                const h = hostInfoOf(name);
                if (h && h.mode === cidMode) {
                    if (focused && cidUi) {
                        const modeSnap = h.mode;
                        const depthSnap = h.depth;
                        Promise.resolve().then(() => {
                            if (modeSnap !== cidMode || !cidUi) return;
                            const visArr = modeSnap === 'embed' ? cidEmbedVis : cidLayerVis;
                            let hasDeeperVis = false;
                            for (let d = depthSnap + 1; d <= visArr.length; d++) {
                                if (visArr[d - 1]) { hasDeeperVis = true; break; }
                            }
                            if (!hasDeeperVis && depthSnap < cidUi.navDepth() && cidDepthOpeningTo <= depthSnap) {
                                cidUi.handleHostBackToDepth(depthSnap);
                            }
                            syncCidHostVisibility(true);
                        });
                    } else {
                        syncCidHostVisibility(true);
                    }
                } else if (name === 'MAIN') {
                    syncCidHostVisibility(false);
                }
            });
        }

        ui.onVisible((name, shown) => {
            const h = hostInfoOf(name);
            if (h) {
                const visArr = h.mode === 'embed' ? cidEmbedVis : cidLayerVis;
                const wasAny = anyHostVis(h.mode);
                visArr[h.depth - 1] = Boolean(shown);
                if (shown) {
                    delete cidProgrammaticClose[name];
                    if (h.depth >= cidDepthOpeningTo) {
                        cidDepthOpeningTo = 0;
                        if (cidDepthOpenTimer) { clearTimeout(cidDepthOpenTimer); cidDepthOpenTimer = null; }
                    }
                    if (cidUi && h.mode === cidMode) {
                        if (h.depth === 1 && !wasAny && cidUi.navDepth() > 1) {
                            cidUi.handleHostBackToDepth(1);
                        } else if (h.depth < cidUi.navDepth() && cidDepthOpeningTo === 0) {
                            cidUi.handleHostBackToDepth(h.depth);
                        }
                    }
                } else {
                    const wasProgrammatic = Boolean(cidProgrammaticClose[name]);
                    delete cidProgrammaticClose[name];
                    if (!wasProgrammatic && cidUi && h.mode === cidMode && h.depth > 1 && h.depth === cidUi.navDepth()) {
                        let below = 0;
                        for (let d = h.depth - 1; d >= 1; d--) {
                            if (visArr[d - 1]) { below = d; break; }
                        }
                        if (below > 0) {
                            cidUi.handleHostBackToDepth(below);
                        }
                    }
                }
                const inTransition = cidDepthOpeningTo > 0 || Date.now() < cidDepthTransitionUntil;
                syncCidHostVisibility(!shown && (h.depth > 1 || inTransition));
                return;
            }

            if (name === 'MAIN') {
                mainVisible = Boolean(shown);
                cidMainShown = Boolean(shown);
                if (shown) {
                    if (cidMode === 'embed' && ui.comp && ui.comp('CID_EMBED')) {
                        ui.open('CID_EMBED');
                    } else if (cidMode === 'layer' && ui.comp && ui.comp('CID_LAYER')) {
                        ui.open('CID_LAYER');
                    }
                }
            } else if (name === 'SYSTEM') {
                systemVisible = Boolean(shown);
                if (shown) {
                    const mod = buildUiModel();
                    applyRhmiLanguage(activeLang(mod), false);
                    syncSystemVisibility(true, mod);
                    syncSystemRows(activeLang(mod));
                }
            } else if (name === 'CREDITS') {
                creditsVisible = Boolean(shown);
                if (shown) applyRhmiLanguage(activeLang(), false);
            } else if (name === 'CLUSTER') {
                clusterVisible = Boolean(shown);
                if (shown) {
                    const mod = buildUiModel();
                    applyRhmiLanguage(activeLang(mod), false);
                    syncClusterModeVisibility(true, mod);
                    syncWidgetOrderUi(activeLang(mod));
                    syncBackdropCalUi(activeLang(mod));
                }
            } else if (name === 'BACKDROP_CAL') {
                backdropCalVisible = Boolean(shown);
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    syncBackdropCalUi(activeLang());
                } else if (daemon.isConnected()) {
                    daemon.backdropCal({ action: 'set_active', active: false }).catch(() => {});
                }
            } else if (name === 'WIDGET_ORDER') {
                widgetOrderVisible = Boolean(shown);
                if (shown) {
                    widgetOrderSelected = -1;
                    applyRhmiLanguage(activeLang(), false);
                    syncWidgetOrderUi(activeLang());
                }
            } else if (name === 'ALERTS') {
                alertsVisible = Boolean(shown);
                if (shown) {
                    const mod = buildUiModel();
                    applyRhmiLanguage(activeLang(mod), false);
                    syncAlertsModeVisibility(true, mod);
                    syncAlertPreviewStatus(mod);
                }
            } else if (name === 'ALERT_PREVIEWS') {
                alertPreviewsVisible = Boolean(shown);
                if (shown) {
                    const mod = buildUiModel();
                    applyRhmiLanguage(activeLang(mod), false);
                    syncAlertPreviewVisibility(true, mod);
                    syncAlertPreviewStatus(mod);
                }
            } else if (name === 'HUD') {
                hudVisible = Boolean(shown);
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    syncHudModeVisibility(true);
                }
            } else if (name === 'DIAG') {
                diagVisible = Boolean(shown);
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    if (daemon.isConnected()) {
                        daemon.getLogs().then((resp) => {
                            cachedLogsInfo = resp;
                            refreshVisibleUi(true);
                        }).catch(() => {});
                    }
                }
            }

            syncCidHostVisibility();
            syncDaemonConnection();
            if (shown) refreshVisibleUi(true);
        });

        // If a host or RHMI state is already visible at start(), connect now; otherwise stay idle (0 sockets/timers).
        syncDaemonConnection();
        if (anyRhmiVisible()) refreshVisibleUi(true);

        const stopAll = () => {
            if (cidDepthOpenTimer) { clearTimeout(cidDepthOpenTimer); cidDepthOpenTimer = null; }
            if (cidHideSettleTimer) { clearTimeout(cidHideSettleTimer); cidHideSettleTimer = null; }
            logExporter.close();
            if (cidUi) cidUi.stop();
            daemon.close();
        };
        ctx.stop = stopAll;
        ctx.daemon = daemon;
        return stopAll;
    },
});
