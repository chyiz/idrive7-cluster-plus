'use strict';
/**
 * main.js - Cluster+ entry point for BMW iDrive 7 (MGU OAP).
 *
 * Uses BMW's native full-screen-width RHMI list (`LT_State_Wide`):
 *   - MAIN: native switches, dropdowns, live status summary, and a button to open Diagnostics.
 *   - DIAG: native full-width Live Telemetry & Diagnostics view to inspect live sensors & UDS reads.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const fontsMod = require('./lib/fonts');
const { installStockBmwFonts, warmupCjkAsync, getFontStatus } = require('./bmw_font');
const { SignalHub } = require('./signals');
const { EfficiencyTracker } = require('./efficiency');
const { VehicleProfile } = require('./vehicle_profile');
const { OverlayRenderer, resolveTempGaugeMode, resolveHudLine3Mode } = require('./overlay_renderer');
const {
    getWingGeometry,
    setWingGeometry,
    resetWingGeometry,
    loadWingGeometryFile,
    saveWingGeometryFile,
} = require('./image_decode');
const { formatTemp, formatSpeed, resolveUnits } = require('./units');
const { DEFAULT_WIDGET_ORDER, WIDGET_META, normalizeWidgetOrder, moveWidgetInOrder, isWidgetEnabled, isPersistableRightWidget } = require('./media_tracker');
const { resolveLanguage, normalizeActiveLang, parseCliLanguage, tr, trRhmi, formatDiagLanguage } = require('./i18n');
const { resolveDisplayModes, migrateLegacyDisplayModes } = require('./lib/modes');
const {
    resolveEffectiveVehicleType,
    isManualGearbox,
    isSettingVisibleForVehicle,
    resolveEffectiveOption,
    isAlertPreviewVisibleForVehicle,
    optionLabelForVehicle,
} = require('./lib/vehicle_settings');
const { CidUi } = require('./cid_ui');
const { LogExporter, collectLogFiles, formatBytes } = require('./log_exporter');
const { DriverProfileStore } = require('./driver_profile');
const perfSampler = require('./perf_sampler');

const CAL_CURVES = ['outer', 'inner', 'top', 'handleBottom', 'bottom'];
const CAL_CURVE_LABELS = {
    outer: 'Outer Right',
    inner: 'Inner Left',
    top: 'Top & Handle Top',
    handleBottom: 'Pan Handle Bottom',
    bottom: 'Bottom Edge',
};
const CAL_STEPS = [1, 2, 5, 15];
const POSITION_GUIDE_MS = 6000;
const POSITION_GUIDE_BY_SETTING = {
    clusterNudgeX: 'cluster',
    clusterNudgeY: 'cluster',
    gearDigitX: 'gear_d',
    mapLeftX: 'map_left',
    mapLeftY: 'map_left',
    mapRightX: 'map_right',
    mapRightY: 'map_right',
    hudNudgeX: 'hud',
    hudNudgeY: 'hud',
};
const CAL_MIRROR_PATH = '/tmp/cluster_metrics_backdrop.json';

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
    HDR_HUD_LINES: 'HUD Metric Lines',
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

function asciiOnly(str) {
    return String(str || '').replace(/\u00B0/g, ' ').replace(/[^\x20-\x7e]/g, '');
}

function cleanRhmiText(str) {
    return String(str || '').replace(/[\u0000-\u001f\x7f]/g, ' ');
}

function fmtTempAscii(tempC, units) {
    return asciiOnly(formatTemp(tempC, units).text);
}

function buildPreviewTpms(liveTpms, overrideCorner, overrideVal) {
    const base = {
        FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
        RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
    };
    const src = liveTpms && typeof liveTpms === 'object' ? liveTpms : {};
    ['FL', 'FR', 'RL', 'RR'].forEach((k) => {
        if (src[k] && typeof src[k].pressureBar === 'number') {
            base[k] = Object.assign({}, base[k], src[k]);
        }
    });
    if (overrideCorner && base[overrideCorner]) {
        base[overrideCorner] = Object.assign({}, base[overrideCorner], overrideVal);
    }
    return base;
}

function buildPreviewAlertByKey(key, units, seq, liveTpms, lang) {
    const isBar = units && units.pressUnit === 'bar';
    const isF = units && units.tempUnit === 'F';
    const l = normalizeActiveLang(lang);
    const flName = tr(l, 'cornerName.FL', 'Front Left');
    const frName = tr(l, 'cornerName.FR', 'Front Right');
    if (key === 'tpms_low') {
        const val = isBar ? '1.9 bar' : '28 psi';
        const tgtVal = isBar ? '2.4 bar' : '35 psi';
        const tgt = tr(l, 'alert.tpms.target', ' (Target {0})', tgtVal);
        return {
            id: 'tpms', severity: 'amber', corner: 'FL', seq,
            label: isBar ? 'FL 1.9b' : 'FL 28psi',
            hudText: tr(l, 'alert.tpms.hudLow', 'Tire Pressure Low'),
            title: tr(l, 'alert.tpms.titleLow', 'TIRE PRESSURE LOW'),
            heroVal: val,
            detail: tr(l, 'alert.tpms.detail', '{0}: {1}{2}', flName, val, tgt),
            advice: tr(l, 'alert.tpms.adviceLow', 'Inflate tire when safe'),
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.93, targetBar: 2.41 }),
            desc: trRhmi(l, 'Preview: Tire Pressure Low (Amber)'),
        };
    }
    if (key === 'tpms_crit') {
        const val = isBar ? '1.4 bar' : '21 psi';
        const tgtVal = isBar ? '2.4 bar' : '35 psi';
        const tgt = tr(l, 'alert.tpms.target', ' (Target {0})', tgtVal);
        return {
            id: 'tpms', severity: 'red', corner: 'FL', seq,
            label: isBar ? 'FL 1.4b' : 'FL 21psi',
            hudText: tr(l, 'alert.tpms.hudCrit', 'Tire Pressure Critical'),
            title: tr(l, 'alert.tpms.titleCrit', 'TIRE FLAT - CRITICAL'),
            heroVal: val,
            detail: tr(l, 'alert.tpms.detail', '{0}: {1}{2}', flName, val, tgt),
            advice: tr(l, 'alert.tpms.adviceCrit', 'Stop safely & inspect tire'),
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.44, targetBar: 2.41 }),
            desc: trRhmi(l, 'Preview: Tire Flat Critical (Red)'),
        };
    }
    if (key === 'tpms_hot') {
        const val = isF ? '187\u00B0F' : '86\u00B0C';
        const lim = isF ? '185\u00B0F' : '85\u00B0C';
        return {
            id: 'tpms_temp', severity: 'amber', corner: 'FR', seq,
            label: isF ? 'FR 187\u00B0F' : 'FR 86\u00B0C',
            hudText: tr(l, 'alert.tpmsTemp.hudHigh', 'Tire Temp High'),
            title: tr(l, 'alert.tpmsTemp.titleHigh', 'TIRE TEMP HIGH'),
            heroVal: val,
            detail: tr(l, 'alert.tpmsTemp.detail', '{0}: {1} (Limit {2})', frName, val, lim),
            advice: tr(l, 'alert.tpmsTemp.advice', 'Reduce speed & let tire cool'),
            previewTpms: buildPreviewTpms(liveTpms, 'FR', { tempC: 86 }),
            desc: trRhmi(l, 'Preview: Tire Temp High (Amber)'),
        };
    }
    if (key === 'gbx_warn') {
        const val = isF ? '226\u00B0F' : '108\u00B0C';
        const lim = isF ? '221\u00B0F' : '105\u00B0C';
        return {
            id: 'gbox', page: 'thermals', severity: 'amber', seq,
            label: tr(l, 'alert.gbx.label', 'GBX {0}', val),
            hudText: tr(l, 'alert.gbx.hudHot', 'Gearbox Hot'),
            title: tr(l, 'alert.gbx.titleHot', 'GEARBOX OIL HOT'),
            heroVal: val,
            detail: tr(l, 'alert.gbx.detail', 'Transmission oil > {0}', lim),
            advice: tr(l, 'alert.gbx.adviceHot', 'Reduce load & allow cooling'),
            desc: trRhmi(l, 'Preview: Gearbox Oil Hot (Amber)'),
        };
    }
    if (key === 'gbx_crit') {
        const val = isF ? '244\u00B0F' : '118\u00B0C';
        const lim = isF ? '239\u00B0F' : '115\u00B0C';
        return {
            id: 'gbox', page: 'thermals', severity: 'red', seq,
            label: tr(l, 'alert.gbx.label', 'GBX {0}', val),
            hudText: tr(l, 'alert.gbx.hudCrit', 'Gearbox Critical'),
            title: tr(l, 'alert.gbx.titleCrit', 'GEARBOX TEMP CRITICAL'),
            heroVal: val,
            detail: tr(l, 'alert.gbx.detail', 'Transmission oil > {0}', lim),
            advice: tr(l, 'alert.gbx.adviceCrit', 'Pull over safely & cool down'),
            desc: trRhmi(l, 'Preview: Gearbox Temp Critical (Red)'),
        };
    }
    if (key === 'oil_hot') {
        const val = isF ? '262\u00B0F' : '128\u00B0C';
        const lim = isF ? '257\u00B0F' : '125\u00B0C';
        return {
            id: 'oil_temp', page: 'thermals', severity: 'amber', seq,
            label: tr(l, 'alert.oil.label', 'OIL {0}', val),
            hudText: tr(l, 'alert.oil.hudHot', 'Engine Oil Hot'),
            title: tr(l, 'alert.oil.titleHot', 'ENGINE OIL HOT'),
            heroVal: val,
            detail: tr(l, 'alert.oil.detail', 'Engine oil temperature > {0}', lim),
            advice: tr(l, 'alert.oil.adviceHot', 'Reduce engine load to cool oil'),
            desc: trRhmi(l, 'Preview: Engine Oil Hot (Amber)'),
        };
    }
    if (key === 'hv_hot') {
        const val = isF ? '113\u00B0F' : '45\u00B0C';
        const lim = isF ? '108\u00B0F' : '42\u00B0C';
        return {
            id: 'hv_temp', page: 'thermals', severity: 'amber', seq,
            label: tr(l, 'alert.hvTemp.label', 'HV {0}', val),
            hudText: tr(l, 'alert.hvTemp.hudHot', 'HV Battery Hot'),
            title: tr(l, 'alert.hvTemp.titleHot', 'HV BATTERY HOT'),
            heroVal: val,
            detail: tr(l, 'alert.hvTemp.detailOver', 'HV pack temperature > {0}', lim),
            advice: tr(l, 'alert.hvTemp.adviceOver', 'EV power & regen may be reduced'),
            desc: trRhmi(l, 'Preview: HV Battery Hot (Amber)'),
        };
    }
    if (key === 'soc12') {
        return {
            id: 'soc12', page: 'electrical', severity: 'amber', seq,
            label: '12V 52%',
            hudText: tr(l, 'alert.soc12.hudLow', '12V Battery Low'),
            title: tr(l, 'alert.soc12.titleLow', '12V BATTERY LOW'),
            heroVal: '52%',
            detail: tr(l, 'alert.soc12.detail', '12V Aux State of Charge < {0}', '55%'),
            advice: tr(l, 'alert.soc12.advice', 'Drive or charge to replenish 12V'),
            desc: trRhmi(l, 'Preview: 12V Battery Low % (Amber)'),
        };
    }
    if (key === 'v12') {
        return {
            id: 'v12', page: 'electrical', severity: 'red', seq,
            label: '12V 11.5V',
            hudText: tr(l, 'alert.v12.hudCrit', '12V Battery Critical'),
            title: tr(l, 'alert.v12.titleCrit', '12V VOLTAGE CRITICAL'),
            heroVal: '11.5 V',
            detail: tr(l, 'alert.v12.detail', '12V Aux Voltage < {0}', '11.7 V'),
            advice: tr(l, 'alert.v12.adviceCrit', 'Check charging system / battery'),
            desc: trRhmi(l, 'Preview: 12V Voltage Critical (Red)'),
        };
    }
    if (key === 'brake_hot') {
        return {
            id: 'brake_heat', page: 'brakes', severity: 'red', seq,
            label: tr(l, 'alert.brake.label', 'BRK {0}%', 90),
            hudText: tr(l, 'alert.brake.hudCrit', 'Brakes Hot - Downshift'),
            title: tr(l, 'alert.brake.titleCrit', 'BRAKES HOT'),
            heroVal: '90%',
            detail: tr(l, 'alert.brake.detail', 'Estimated rotor heat > {0}', '85%'),
            advice: tr(l, 'alert.brake.advice', 'Use lower gear / coast to cool'),
            desc: trRhmi(l, 'Preview: Downhill Brakes Hot (Red)'),
        };
    }
    return null;
}

function buildPreviewNavAlertByKey(key, units, seq, lang) {
    const isMi = Boolean(units && units.distUnit === 'mi');
    const l = normalizeActiveLang(lang);
    if (key === 'nav_traffic') {
        return {
            id: 'preview:nav_traffic:' + seq,
            source: 'preview',
            icon: 'traffic',
            title: 'TRAFFIC AHEAD',
            subtitle: '',
            dist: isMi ? '0.4' : '0.6',
            unit: isMi ? 'mi' : 'km',
            metres: 640,
            severity: 'amber',
            presentation: 'pill_only',
            inside: false,
            traffic: {
                lengthM: 2900,
                lengthDist: isMi ? '1.8' : '2.9',
                lengthUnit: isMi ? 'mi' : 'km',
                delaySec: 420,
                delayText: '+7 min',
                segments: [
                    { flow: 'yellow', weight: 650 },
                    { flow: 'orange', weight: 800 },
                    { flow: 'red', weight: 950 },
                    { flow: 'dark_red', weight: 500 },
                ],
                severityLevel: 'red',
                progressFrac: 0,
            },
            hudText: tr(l, 'cid.navPrev.trafficShort', 'Traffic Jam Ahead'),
            desc: trRhmi(l, 'Preview: Traffic Jam Ahead (HUD)'),
            previewKey: key,
        };
    }
    if (key === 'nav_uneven') {
        return {
            id: 'preview:nav_uneven:' + seq,
            source: 'preview',
            icon: 'bump',
            title: 'UNEVEN SURFACE',
            subtitle: '',
            dist: isMi ? '2000' : '600',
            unit: isMi ? 'ft' : 'm',
            metres: 610,
            severity: 'amber',
            presentation: 'pill_only',
            inside: false,
            hudText: tr(l, 'cid.navPrev.unevenShort', 'Uneven Surface'),
            desc: trRhmi(l, 'Preview: Uneven Surface (HUD)'),
            previewKey: key,
        };
    }
    if (key === 'nav_rough') {
        return {
            id: 'preview:nav_rough:' + seq,
            source: 'preview',
            icon: 'bump',
            title: 'ROUGH ROAD',
            subtitle: '',
            dist: null,
            unit: null,
            metres: 0,
            lengthM: 122,
            lengthDist: isMi ? '400' : '120',
            lengthUnit: isMi ? 'ft' : 'm',
            severity: 'amber',
            presentation: 'pill_only',
            inside: true,
            hudText: tr(l, 'cid.navPrev.roughShort', 'Rough Road'),
            desc: trRhmi(l, 'Preview: Rough Road (HUD)'),
            previewKey: key,
        };
    }
    if (key === 'nav_camera') {
        return {
            id: 'preview:nav_camera:' + seq,
            source: 'preview',
            icon: 'camera',
            title: 'SPEED CAMERA',
            subtitle: '',
            dist: isMi ? '500' : '150',
            unit: isMi ? 'ft' : 'm',
            metres: 152,
            severity: 'red',
            presentation: 'flash_then_pill',
            inside: false,
            hudText: tr(l, 'cid.navPrev.cameraShort', 'Speed Camera'),
            desc: trRhmi(l, 'Preview: Speed Camera (HUD)'),
            previewKey: key,
        };
    }
    if (key === 'nav_curve') {
        return {
            id: 'preview:nav_curve:' + seq,
            source: 'preview',
            icon: 'curve_right',
            title: 'SHARP RIGHT',
            subtitle: '',
            dist: isMi ? '800' : '250',
            unit: isMi ? 'ft' : 'm',
            metres: 244,
            severity: 'amber',
            presentation: 'flash_then_pill',
            inside: false,
            hudText: tr(l, 'cid.navPrev.curveShort', 'Sharp Curve Ahead'),
            desc: trRhmi(l, 'Preview: Sharp Curve Ahead (HUD)'),
            previewKey: key,
        };
    }
    return null;
}

function monoMs() {
    const t = process.hrtime();
    return Math.max(1, Math.floor(t[0] * 1000 + t[1] / 1e6));
}

const PROC_START_MONO_MS = monoMs();

function createBackgroundRuntime(bg) {
    const { settings, log, dataDir } = bg;
    const bootMs = () => Math.max(0, monoMs() - PROC_START_MONO_MS);
    if (log && typeof log.info === 'function') {
        log.info('[boot] background start (+' + bootMs() + 'ms)');
    }
    installStockBmwFonts(fontsMod, { cacheDir: dataDir, log });
    // Only prewarm the 3.8 MB CJK TTF pack asynchronously when Simplified Chinese is actively selected;
    // otherwise load lazily on the first CJK glyph (saves ~10 MB RSS at boot for Latin/ES/EN setups).
    let cjkWarmupTimer = null;
    const bootCliLang = parseCliLanguage();
    if (resolveLanguage(settings.get('language'), bootCliLang) === 'zh-CN') {
        cjkWarmupTimer = setTimeout(() => {
            try { warmupCjkAsync(log); } catch (e) { /* non-fatal */ }
        }, 1500);
        if (cjkWarmupTimer && typeof cjkWarmupTimer.unref === 'function') cjkWarmupTimer.unref();
    }
    const calFilePath = dataDir ? path.join(dataDir, 'backdrop_calibration.json') : CAL_MIRROR_PATH;
    const loadedCal = loadWingGeometryFile(calFilePath);
    if (loadedCal && log && typeof log.info === 'function') {
        log.info('Loaded custom backdrop calibration from ' + calFilePath);
    }

    // Migrate legacy v0.6/v0.7.0 rightWidgetMode dropdown into widgetMedia + widgetTrip checkboxes once
    if (settings.values && settings.values.rightWidgetMode !== undefined) {
        const leg = settings.values.rightWidgetMode;
        delete settings.values.rightWidgetMode;
        if (leg === 'media') {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', false);
        } else if (leg === 'trip') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', true);
        } else if (leg === 'off') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', false);
        } else {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', true);
        }
    }

    // Migrate legacy global enabled / displayTarget / smartAlerts into per-display modes & alertsEnabled once
    migrateLegacyDisplayModes(settings);

    const effTracker = new EfficiencyTracker();
    const profileCachePath = dataDir ? path.join(dataDir, 'vehicle_profile.json') : null;
    const profileEval = new VehicleProfile({ cachePath: profileCachePath, log });
    let lastDemandVehicleType = (profileEval.cachedIdentity && profileEval.cachedIdentity.vehicleType) || null;
    let lastDemandHudAvailable = Boolean(
        settings.get('forceHud') === true ||
        !(profileEval.cachedIdentity && profileEval.cachedIdentity.hasHud === false)
    );
    let prevAnyDisplayOn = resolveDisplayModes(settings.values, { hudAvailable: lastDemandHudAvailable }).anyDisplayOn;
    const deferSecMs = process.env.CLUSTER_METRICS_BENCH === '1' ? 0 : 250;
    const hub = new SignalHub(bg, {
        deferSecondaryMs: deferSecMs,
        initialDemand: { diagVisible: false, vehicleType: lastDemandVehicleType, hudAvailable: lastDemandHudAvailable },
        onFirstLiveSignal: () => {
            if (log && typeof log.info === 'function') {
                log.info('[boot] first live signal (+' + bootMs() + 'ms)');
            }
        },
    });
    let firstPaintLogged = false;
    let firstReadyLogged = false;
    let lastPersistedBcStep = null;
    const renderer = new OverlayRenderer({
        log,
        dataDir,
        onReady: () => {
            if (!firstReadyLogged) {
                firstReadyLogged = true;
                if (log && typeof log.info === 'function') {
                    log.info('[boot] cluster-render ready (+' + bootMs() + 'ms)');
                }
            }
            try { state.tick(Date.now(), false); } catch (e) { /* ignore */ }
        },
    });

    const driverProfiles = new DriverProfileStore({
        settings,
        dataDir,
        log,
        onApplied: () => {
            if (typeof renderer.resetStartupWidget === 'function') {
                renderer.resetStartupWidget(true);
            }
            lastDemandHudAvailable = Boolean(
                settings.get('forceHud') === true ||
                profileEval.detectedHasHud !== false
            );
            hub.syncDemand(settings.values, {
                diagVisible: state.diagVisible,
                vehicleType: lastDemandVehicleType,
                hudAvailable: lastDemandHudAvailable,
            });
            prevAnyDisplayOn = resolveDisplayModes(settings.values, { hudAvailable: lastDemandHudAvailable }).anyDisplayOn;
            try { state.tick(Date.now(), true); } catch (e) { /* ignore */ }
            if (typeof state.onProfileApplied === 'function') {
                try { state.onProfileApplied(driverProfiles.getStatus()); } catch (e) { /* ignore */ }
            }
        },
    });

    const state = {
        hub,
        effTracker,
        profileEval,
        renderer,
        driverProfiles,
        diagVisible: false,
        calFilePath,
        backdropCal: {
            active: false,
            curve: 'outer',
            pointIdx: 0,
            step: 5,
            saved: Boolean(loadedCal),
            savedPath: loadedCal ? calFilePath : '',
        },
        positionGuide: {
            target: '',
            untilMs: 0,
        },
        setPositionGuide(target, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!target) {
                state.positionGuide.target = '';
                state.positionGuide.untilMs = 0;
                return;
            }
            state.positionGuide.target = String(target);
            state.positionGuide.untilMs = now + POSITION_GUIDE_MS;
        },
        alertPreviewKey: null,
        alertPreviewKeys: [],
        alertPreviewSeq: 0,
        alertPreviewUntilMs: 0,
        onUiTick: null,
        setAlertPreview(key, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!key) {
                state.alertPreviewKey = null;
                state.alertPreviewKeys = [];
                state.alertPreviewUntilMs = 0;
                return false;
            }
            if (state.alertPreviewUntilMs <= now) {
                state.alertPreviewKeys = [];
            }
            const idx = state.alertPreviewKeys.indexOf(key);
            if (idx >= 0) {
                state.alertPreviewKeys.splice(idx, 1);
            } else {
                state.alertPreviewKeys.push(key);
            }
            state.alertPreviewSeq = (state.alertPreviewSeq + 1) % 1000000;
            if (state.alertPreviewKeys.length > 0) {
                state.alertPreviewKey = state.alertPreviewKeys[0];
                state.alertPreviewUntilMs = now + 30000;
                return true;
            }
            state.alertPreviewKey = null;
            state.alertPreviewUntilMs = 0;
            return false;
        },
        computeModel(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const telemetry = hub.snapshot(now);
            const units = hub.resolvedUnits();
            const lang = resolveLanguage(settings.get('language'), telemetry.displayLanguage);
            const profile = profileEval.evaluate(telemetry, settings.values, units, now, lang);
            const effHudAvail = Boolean(profile.hasHud !== false);
            if ((profile.vehicleType && profile.vehicleType !== lastDemandVehicleType) || effHudAvail !== lastDemandHudAvailable) {
                if (profile.vehicleType) lastDemandVehicleType = profile.vehicleType;
                lastDemandHudAvailable = effHudAvail;
                hub.syncDemand(settings.values, {
                    diagVisible: state.diagVisible,
                    vehicleType: lastDemandVehicleType,
                    hudAvailable: lastDemandHudAvailable,
                });
            }
            const efficiency = effTracker.update({
                speedKmh: telemetry.speedKmh,
                rpm: telemetry.rpm,
                engineOn: profile.engineOn,
                hvKw: telemetry.hvKw,
                dmeFuelLh: telemetry.dmeFuelLh,
                injVolumeRaw: telemetry.injVolumeRaw,
                bcFuelLPer100km: telemetry.bcFuelLPer100km,
            }, now);
            const previewAlerts = [];
            const previewHudNavAlerts = [];
            let alertPreviewRemSec = 0;
            if (state.alertPreviewKeys.length && state.alertPreviewUntilMs > now) {
                alertPreviewRemSec = Math.ceil((state.alertPreviewUntilMs - now) / 1000);
                for (let i = 0; i < state.alertPreviewKeys.length; i++) {
                    const k = state.alertPreviewKeys[i];
                    const builtNav = buildPreviewNavAlertByKey(k, units, state.alertPreviewSeq, lang);
                    if (builtNav) {
                        previewHudNavAlerts.push(builtNav);
                        continue;
                    }
                    const built = buildPreviewAlertByKey(k, units, state.alertPreviewSeq, telemetry.tpms, lang);
                    if (built) {
                        built.previewKey = k;
                        previewAlerts.push(built);
                    }
                }
            } else if (state.alertPreviewUntilMs > 0) {
                state.alertPreviewKey = null;
                state.alertPreviewKeys = [];
                state.alertPreviewUntilMs = 0;
            }
            const previewAlert = previewAlerts[0] || null;
            const navCycleIdx = previewHudNavAlerts.length > 1
                ? (Math.floor(now / 4000) % previewHudNavAlerts.length)
                : 0;
            const previewHudNavAlert = previewHudNavAlerts[navCycleIdx] || null;
            const anyPreview = Boolean(previewAlerts.length || previewHudNavAlerts.length);
            if (state.positionGuide.target && state.positionGuide.untilMs <= now) {
                state.positionGuide.target = '';
                state.positionGuide.untilMs = 0;
            }
            const positionGuide = (state.positionGuide.target && state.positionGuide.untilMs > now)
                ? state.positionGuide.target : '';
            return {
                telemetry, units, profile, efficiency,
                previewAlert, previewAlerts,
                previewHudNavAlert, previewHudNavAlerts,
                alertPreviewRemSec,
                activePreviewKey: anyPreview ? state.alertPreviewKeys[0] : null,
                activePreviewKeys: anyPreview ? state.alertPreviewKeys.slice() : [],
                backdropCal: state.backdropCal, lang,
                positionGuide,
                driverProfile: driverProfiles.getStatus(),
            };
        },
        tick(nowMs, forceUi) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const model = state.computeModel(now);
            renderer.render(model, settings.values, now);
            const sumAfter = renderer.lastSummary || {};
            const curBcStep = (model.telemetry && model.telemetry.media && typeof model.telemetry.media.bcStep === 'number')
                ? model.telemetry.media.bcStep : 0;
            if (lastPersistedBcStep === null) {
                lastPersistedBcStep = curBcStep;
            } else if (curBcStep !== lastPersistedBcStep) {
                lastPersistedBcStep = curBcStep;
                const pageNow = sumAfter.rightWidgetPage;
                if (sumAfter.panelAllowed && isPersistableRightWidget(pageNow) && settings.get('lastRightWidget') !== pageNow) {
                    settings.set('lastRightWidget', pageNow, 'bc');
                }
            }
            if (!firstPaintLogged && renderer.ready && renderer.bytesSent > 0) {
                firstPaintLogged = true;
                if (log && typeof log.info === 'function') {
                    log.info('[boot] first cluster paint (+' + bootMs() + 'ms, ' + renderer.layerCount() + ' layers)');
                }
            }
            const animating = Boolean(
                (model.telemetry && model.telemetry.hudNav && model.telemetry.hudNav.laneAnimating) ||
                (typeof renderer.isPageDotsFading === 'function' && renderer.isPageDotsFading(now))
            );
            syncLaneAnimTimer(animating);
            if (typeof state.onUiTick === 'function') {
                state.onUiTick(model, now, Boolean(forceUi));
            }
            return model;
        },
        cleanup() {
            clearInterval(timer);
            clearTimeout(cjkWarmupTimer);
            syncLaneAnimTimer(false);
            driverProfiles.stop();
            hub.stop();
            renderer.close();
        },
    };

    let laneAnimTimer = null;
    function syncLaneAnimTimer(active) {
        if (active && !laneAnimTimer) {
            laneAnimTimer = setInterval(() => {
                try { state.tick(Date.now(), false); } catch (e) { log.warn('anim tick: ' + (e.message || e)); }
            }, 50);
            if (laneAnimTimer && typeof laneAnimTimer.unref === 'function') laneAnimTimer.unref();
        } else if (!active && laneAnimTimer) {
            clearInterval(laneAnimTimer);
            laneAnimTimer = null;
        }
    }

    hub.onLanguageChange = () => {
        try { state.tick(Date.now(), true); } catch (e) { /* ignore */ }
    };
    hub.onSleepStateChange = () => {
        try { state.tick(Date.now(), false); } catch (e) { /* ignore */ }
    };
    hub.onCallStateChange = () => {
        const modes = resolveDisplayModes(settings.values, { hudAvailable: lastDemandHudAvailable });
        if ((modes.wantCluster && settings.get('clusterCallYield') === true) || modes.wantHud) {
            try { state.tick(Date.now(), false); } catch (e) { /* ignore */ }
        }
    };
    // Connect cluster-render socket FIRST so panel/HUD handshake starts immediately before SOME/IP proxy queue
    renderer.connect();
    hub.start();
    if (bg && bg.signals) driverProfiles.attach(bg.signals, log);

    settings.onChange((key, value) => {
        driverProfiles.onSettingChanged(key, value);
        if (key === 'lastRightWidget') return;
        const guideTarget = key ? POSITION_GUIDE_BY_SETTING[key] : '';
        if (guideTarget) state.setPositionGuide(guideTarget, Date.now());
        lastDemandHudAvailable = Boolean(
            settings.get('forceHud') === true ||
            profileEval.detectedHasHud !== false
        );
        hub.syncDemand(settings.values, {
            diagVisible: state.diagVisible,
            vehicleType: lastDemandVehicleType,
            hudAvailable: lastDemandHudAvailable,
        });
        const nowAnyOn = resolveDisplayModes(settings.values, { hudAvailable: lastDemandHudAvailable }).anyDisplayOn;
        if (!prevAnyDisplayOn && nowAnyOn) {
            if (hub.mediaTracker && typeof hub.mediaTracker.refresh === 'function') {
                hub.mediaTracker.refresh();
            }
            hub.pollNow().then(() => state.tick(Date.now(), true)).catch(() => {});
        }
        prevAnyDisplayOn = nowAnyOn;
        state.tick(Date.now(), true);
    });

    let bgTickCount = 0;
    const timer = setInterval(() => {
        bgTickCount++;
        // Full 250 ms (4 Hz) cadence while driving, ICE running, charging, previewing, probing, or viewing UI;
        // gently halve to 500 ms (2 Hz) only when parked in P with engine off & idle in the background.
        const l = hub.live || {};
        const parkedIdle = !state.diagVisible &&
            !state.backdropCal.active &&
            !(state.positionGuide.target && state.positionGuide.untilMs > Date.now()) &&
            state.alertPreviewKeys.length === 0 &&
            !(hub.probe && hub.probe.untilMs > Date.now()) &&
            !hub.isDemoActive() &&
            l.stage === 'P' &&
            !(typeof l.speedKmh === 'number' && l.speedKmh > 0.5) &&
            !((l.rpm || 0) >= 350) &&
            !(hub.chargingRaw && (hub.chargingRaw.wirePlugged || hub.chargingRaw.lscStatus === 'active'));
        if (parkedIdle && (bgTickCount & 1) === 1) return;
        try { state.tick(Date.now(), false); } catch (e) { log.warn('tick: ' + (e.message || e)); }
    }, 250);
    state.tick(Date.now(), false);

    return state;
}

mgu.run({
    async background(bg) {
        return createBackgroundRuntime(bg);
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const appVersion = (ctx.spec && ctx.spec.version) ? String(ctx.spec.version) : '';
        const verTag = appVersion ? ('v' + appVersion) : '';
        const runtime = ctx.background || createBackgroundRuntime(ctx);
        const { hub, renderer, computeModel, tick } = runtime;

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
        let cidDiagVisible = false;
        let lastProbeActive = false;
        let lastMainUpdate = 0;
        let lastDiagUpdate = 0;
        let lastChargingActive = null;
        let lastClusterModeVis = null;
        let lastHudModeVis = null;
        let lastAlertsModeVis = null;
        let lastSystemModeVis = null;
        let lastAlertPrevVis = null;
        const initCliLang = parseCliLanguage();
        let lastBundleLang = (initCliLang && initCliLang.valid && initCliLang.appLang && initCliLang.appLang !== 'en')
            ? ''
            : 'en';
        let lastUiLang = null;
        let lastUiTempUnit = null;
        let readingUdsNow = false;
        let cachedSidBase = null;
        let sidBaseChecked = false;
        const lastRowCache = Object.create(null);

        function activeLang(model) {
            if (model && model.lang) return model.lang;
            return resolveLanguage(settings.get('language'), hub.live && hub.live.displayLanguage);
        }

        ctx.translateLabel = (enText) => trRhmi(activeLang(), enText);

        ctx.formatSettingValue = (s, val) => {
            const num = Number(val);
            if (s && (s.key === 'coldOilC' || s.key === 'oilWarnC' || s.key === 'coolantWarnC' || s.key === 'gearboxWarnC') && isFinite(num)) {
                const units = hub.resolvedUnits();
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
            const curUnits = hub.resolvedUnits();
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
            const curUnits = hub.resolvedUnits();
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
            const mod = modelArg || { profile: runtime.profileEval ? { vehicleType: runtime.profileEval.detectedType || (runtime.profileEval.cachedIdentity && runtime.profileEval.cachedIdentity.vehicleType) || null, manualGearbox: Boolean(runtime.profileEval.manualGearbox) } : null };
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
                'HDR_HUD_NAV', 'SET_HUDNAVMODE', 'SET_HUDNAVALERTS', 'SET_HUDHEADWAY',
                'HDR_HUD_LINES', 'SET_HUDLINE1', 'SET_HUDLINE2', 'SET_HUDLINE3',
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
            const vc = currentVehicleContext(modelArg);
            const hudAvail = Boolean(
                settings.get('forceHud') === true ||
                !(modelArg && modelArg.profile && modelArg.profile.hasHud === false) &&
                !(runtime.profileEval && runtime.profileEval.detectedHasHud === false)
            );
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

        function getCalPointWorld(wg, curve, idx) {
            if (curve === 'top') {
                const p = wg.top[Math.max(0, Math.min(wg.top.length - 1, idx))];
                return p ? { x: p[0], y: p[1], count: wg.top.length } : { x: 1246, y: 92, count: 0 };
            }
            if (curve === 'handleBottom') {
                const p = wg.handleBottom[Math.max(0, Math.min(wg.handleBottom.length - 1, idx))];
                return p ? { x: p[0], y: p[1], count: wg.handleBottom.length } : { x: 1246, y: 92, count: 0 };
            }
            if (curve === 'outer') {
                const p = wg.outer[Math.max(0, Math.min(wg.outer.length - 1, idx))];
                return p ? { x: p[1], y: p[0], count: wg.outer.length } : { x: 1445, y: 108, count: 0 };
            }
            if (curve === 'inner') {
                const p = wg.inner[Math.max(0, Math.min(wg.inner.length - 1, idx))];
                return p ? { x: p[1], y: p[0], count: wg.inner.length } : { x: 1384, y: 122, count: 0 };
            }
            return { x: 1500, y: wg.bottomY, count: 1 };
        }

        function syncBackdropCalUi(langArg) {
            if (!clusterVisible && !backdropCalVisible) return;
            const lang = langArg || activeLang();
            const cal = runtime.backdropCal;
            const wg = getWingGeometry();
            const c = cal.curve || 'outer';
            const pt = getCalPointWorld(wg, c, cal.pointIdx);
            if (cal.pointIdx >= pt.count) cal.pointIdx = Math.max(0, pt.count - 1);
            const curLabel = tr(lang, 'calCurve.' + c, CAL_CURVE_LABELS[c] || 'Outer Right');
            const step = cal.step || 5;
            const isBottom = c === 'bottom';

            setTwoRow(
                'BTN_BACKDROP_CAL',
                trRhmi(lang, 'Backdrop curve calibration'),
                wg.isCustom
                    ? tr(lang, 'ui.cal.customActive', 'Custom curve active (tap to adjust)')
                    : tr(lang, 'ui.cal.defaultCurve', 'Default curve (tap to adjust live)')
            );
            setTwoRow(
                'CAL_STATUS',
                curLabel + (isBottom ? '' : tr(lang, 'ui.cal.pointLabel', '  Point {0}/{1}', cal.pointIdx + 1, pt.count)) +
                    tr(lang, 'ui.cal.stepLabel', '  |  Step {0} px', step),
                (isBottom ? tr(lang, 'ui.cal.bottomY', 'Bottom Y: {0}', pt.y) : ('X: ' + pt.x + '   Y: ' + pt.y)) +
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
            ui.enabled('CAL_PT_PREV', !isBottom && pt.count > 1);
            ui.enabled('CAL_PT_NEXT', !isBottom && pt.count > 1);
            ui.enabled('CAL_ADD_PT', !isBottom && pt.count < 40);
            ui.enabled('CAL_DEL_PT', !isBottom && pt.count > 2);
            setTwoRow(
                'CAL_FILE_INFO',
                cal.saved ? tr(lang, 'ui.cal.fileSaved', 'Calibration file saved') : tr(lang, 'ui.cal.fileUnsaved', 'Calibration file (not yet saved)'),
                cal.savedPath || runtime.calFilePath || CAL_MIRROR_PATH
            );
        }

        function nudgeBackdropPoint(dx, dy) {
            const cal = runtime.backdropCal;
            const wg = getWingGeometry();
            const c = cal.curve || 'outer';
            if (c === 'bottom') {
                wg.bottomY = Math.max(520, Math.min(650, wg.bottomY + dy));
            } else if (c === 'top' || c === 'handleBottom') {
                const arr = wg[c];
                const i = Math.max(0, Math.min(arr.length - 1, cal.pointIdx));
                const maxX = c === 'handleBottom' ? 1540 : 1795;
                const minY = c === 'handleBottom' ? 80 : 76;
                const maxY = c === 'handleBottom' ? 240 : 460;
                const nextX = Math.max(1220, Math.min(maxX, arr[i][0] + dx));
                const nextY = Math.max(minY, Math.min(maxY, arr[i][1] + dy));
                arr[i] = [nextX, nextY];
                const updated = setWingGeometry(wg, true);
                const uArr = updated[c];
                let found = Math.min(i, uArr.length - 1);
                for (let k = 0; k < uArr.length; k++) {
                    if (uArr[k][0] === nextX && uArr[k][1] === nextY) { found = k; break; }
                }
                cal.pointIdx = found;
                cal.saved = false;
                syncBackdropCalUi();
                tick(Date.now(), true);
                return;
            } else if (c === 'outer' || c === 'inner') {
                const arr = wg[c];
                const i = Math.max(0, Math.min(arr.length - 1, cal.pointIdx));
                const nextY = Math.max(76, Math.min(650, arr[i][0] + dy));
                const nextX = Math.max(1220, Math.min(1795, arr[i][1] + dx));
                arr[i] = [nextY, nextX];
                const updated = setWingGeometry(wg, true);
                const uArr = updated[c];
                let found = i;
                for (let k = 0; k < uArr.length; k++) {
                    if (uArr[k][0] === nextY && uArr[k][1] === nextX) { found = k; break; }
                }
                cal.pointIdx = found;
                cal.saved = false;
                syncBackdropCalUi();
                tick(Date.now(), true);
                return;
            }
            setWingGeometry(wg, true);
            cal.saved = false;
            syncBackdropCalUi();
            tick(Date.now(), true);
        }

        function syncChargingWidgetCheckbox() {
            // Charging finish time widget is always active automatically while plugged in (no UI toggle).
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
            const dismissed = Boolean(renderer.lastSummary && renderer.lastSummary.alertDismissed);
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
                    : (pa.desc || tr(lang, 'ui.alertPrev.active', 'Preview active'));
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

        function updateMainSummary(model) {
            const lang = activeLang(model);
            const t = model.telemetry;
            const units = model.units;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const hudAvail = Boolean(settings.get('forceHud') === true || !(model.profile && model.profile.hasHud === false));
            const modes = resolveDisplayModes(settings.values, { hudAvailable: hudAvail });
            const anyOn = modes.anyDisplayOn;
            if (ui.comp('TAB_HUD')) ui.visible('TAB_HUD', hudAvail);

            if (renderer.slotStatus && renderer.slotStatus.conflictSlot) {
                setTwoRow(
                    'STATUS_SUMMARY',
                    tr(lang, 'ui.actionConflictTitle', 'Action Needed: Revert cluster-render.local.conf ({0})', renderer.slotStatus.panelSlot),
                    tr(lang, 'ui.actionConflictDesc', 'Slot 0x202 hides Power Gauge; run configure-cluster-slot.sh --revert for 0x203')
                );
                return;
            }

            const clusterNote = sum.showMapOverlay ? tr(lang, 'ui.main.mapOverlay', '  |  Map Area Only')
                : (sum.isCharging ? tr(lang, 'ui.main.charging', '  |  Charging (auto)')
                    : (sum.hudYieldedToNav ? tr(lang, 'ui.main.hudYielded', '  |  HUD yielded ({0})', sum.hudYieldReason || 'mini-map')
                        : (sum.wocHudOverlay ? tr(lang, 'ui.main.hudWaze', '  |  HUD over Waze')
                            : (sum.showHudAlertCard ? tr(lang, 'ui.main.hudAlert', '  |  HUD Alert ({0})', (sum.hudNavAlert ? sum.hudNavAlert.title : 'Road'))
                                : (sum.showOwnHudNav ? tr(lang, 'ui.main.hudNav', '  |  HUD + Nav') : '')))));
            const verPrefix = verTag ? ('Cluster+ ' + verTag + '  |  ') : '';
            const stateTag = verPrefix + (!anyOn ? tr(lang, 'ui.main.paused', 'Paused')
                : (renderer.ready ? tr(lang, 'ui.main.active', 'Active') : tr(lang, 'ui.main.waitingCr', 'Waiting for cluster-render')) +
                  '  |  ' + (t.demo ? tr(lang, 'ui.main.demo', 'Demo') : tr(lang, 'ui.main.live', 'Live')) + ' ' + model.profile.mode.toUpperCase().replace('_', ' ') +
                  clusterNote);

            const socPart = (typeof t.soc === 'number' && isFinite(t.soc)) ? (tr(lang, 'ov.soc', 'SOC') + ' ' + Math.round(t.soc) + '%')
                : (tr(lang, 'ov.tag.oil', 'OIL') + ' ' + fmtTempAscii(t.oilTempC, units));
            const gearPart = sum.isCharging
                ? tr(lang, 'ui.main.stage', 'Stage {0}', 'P')
                : (sum.inNormalD ? tr(lang, 'ui.main.gearD', 'Gear D{0}', Math.round(t.gear)) : tr(lang, 'ui.main.stage', 'Stage {0}', (t.stage || '--')));
            const detailLine = hero.value + ' ' + hero.unit +
                '  |  ' + cleanRhmiText(sum.subText || '--') +
                '  |  ' + socPart +
                '  |  ' + gearPart;

            setTwoRow('STATUS_SUMMARY', stateTag, detailLine);

            const clusExtras = [];
            if (settings.get('cabinTempDisplay') !== false) clusExtras.push(tr(lang, 'ui.main.cabin', 'Cabin'));
            if (settings.get('hvSocGauge') !== false && (model.profile.vehicleType === 'phev' || model.profile.vehicleType === 'bev')) {
                clusExtras.push(tr(lang, 'ui.main.hvPct', 'HV%'));
            }
            if (resolveTempGaugeMode(settings.get('tempGaugeOverlay'), model.profile) !== 'off') {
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

            const navShort = {
                own_nav_minimap: trRhmi(lang, 'On'),
                own_nav_keep: trRhmi(lang, 'On'),
                yield_lanes: trRhmi(lang, 'On'),
                yield_route: trRhmi(lang, 'Off'),
            };
            const hwShort = {
                full: trRhmi(lang, 'On'),
                compact: trRhmi(lang, 'On'),
                off: trRhmi(lang, 'Off'),
            };
            const lineShort = {
                efficiency_gear: trRhmi(lang, 'Efficiency + Gear'),
                efficiency: trRhmi(lang, 'Efficiency / Charging kW'),
                power: trRhmi(lang, 'Power / RPM & Boost'),
                power_gear: trRhmi(lang, 'Power / Boost + Gear'),
                soc: trRhmi(lang, 'HV Battery %'),
                soc_oil: trRhmi(lang, 'HV Battery % + Oil temp'),
                soc12: trRhmi(lang, '12V Battery %'),
                headway: trRhmi(lang, 'Lead-car headway'),
                temps: trRhmi(lang, 'Oil + Coolant temp'),
                brake: trRhmi(lang, 'Friction brake bar'),
                off: trRhmi(lang, 'Off'),
            };
            const vt = resolveEffectiveVehicleType(settings.values, model);
            const hwMode = settings.get('hudHeadway') || 'full';
            const effHudL1 = resolveEffectiveOption('hudLine1', settings.get('hudLine1') || 'efficiency_gear', vt);
            const effHudL2 = resolveEffectiveOption('hudLine2', settings.get('hudLine2') || 'power', vt);
            const resolvedHudL3 = resolveHudLine3Mode(resolveEffectiveOption('hudLine3', settings.get('hudLine3') || 'auto', vt), model.profile);
            const hudLineLabel = (lineKey, val) => optionLabelForVehicle(lineKey, val, lineShort[val] || val, vt, lang, tr, trRhmi);
            const hudSummaryParts = [
                ['hudLine1', effHudL1],
                ['hudLine2', effHudL2],
                ['hudLine3', resolvedHudL3],
            ].filter((p) => p[1] && p[1] !== 'off').map((p) => hudLineLabel(p[0], p[1]));
            const hudLine = !modes.wantHud
                ? trRhmi(lang, 'Off (stock BMW HUD)')
                : (tr(lang, 'ui.main.nav', 'Nav: {0}', navShort[settings.get('hudNavMode') || 'own_nav_minimap'] || trRhmi(lang, 'On')) +
                    '  |  ' + tr(lang, 'ui.main.headway', 'Headway: {0}', hwShort[hwMode] || trRhmi(lang, 'On')) +
                    '  |  ' + hudSummaryParts.join(' · '));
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
                    (model.profile && model.profile.alerts && model.profile.alerts.length
                        ? ('  |  ' + tr(lang, 'ui.main.activeAlerts', 'Active: {0}', model.profile.alerts.length)) : ''));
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

            const diagLine = (t.demo ? tr(lang, 'ui.main.demo', 'Demo') : tr(lang, 'ui.main.live', 'Live')) +
                '  |  ' + (renderer.ready ? tr(lang, 'ui.diag.conn.ready', 'Connected') : tr(lang, 'ui.diag.conn.off', 'Disconnected'));
            setTwoRow('BTN_DIAG', trRhmi(lang, 'Live Telemetry & Diagnostics'), diagLine);
        }

        let perfPrev = null;
        let perfLastData = null;
        let perfLastAt = 0;

        function buildDiagSnapshot(model) {
            const lang = activeLang(model);
            const t = model.telemetry;
            const units = model.units;
            const profile = model.profile;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const spd = formatSpeed(t.speedKmh, units);
            const diagStats = (hub.uds && hub.uds.stats) || {};
            const rows = Object.create(null);

            const langInfo = formatDiagLanguage(t.displayLanguage, settings.get('language'), lang);
            const dp = model.driverProfile || null;
            const dpNote = (dp && dp.profileId)
                ? (' | Profile: ' + dp.shortId + (dp.own ? ' (Own)' : ' (Shared)'))
                : '';
            rows.DIAG_LANG = { title: langInfo.title, detail: langInfo.detail + dpNote };

            const nowPerf = Date.now();
            if (!perfLastAt || nowPerf < perfLastAt || nowPerf - perfLastAt >= 900) {
                perfLastAt = nowPerf;
                const sRes = perfSampler.sample(perfPrev, nowPerf);
                if (sRes) {
                    perfPrev = sRes.next;
                    perfLastData = sRes.data;
                }
            }
            rows.DIAG_PERF = {
                title: trRhmi(lang, 'Process CPU & Memory'),
                detail: perfSampler.formatDiagPerf(perfLastData, perfSampler.resident()),
            };

            const connState = renderer.ready
                ? tr(lang, 'ui.diag.conn.ready', 'Connected')
                : (renderer.connected ? tr(lang, 'ui.diag.conn.handshake', 'Handshake') : tr(lang, 'ui.diag.conn.off', 'Disconnected'));
            const clusterModeNote = renderer.slotStatus.conflictSlot
                ? (renderer.slotStatus.panelSlot + ' (BLOCKS POWER GAUGE - revert local.conf!)')
                : (sum.sleepYield ? 'sleep release (cond=' + String(t.carCondition !== null && t.carCondition !== undefined ? t.carCondition : '-') + ', huOff=' + (t.huOff ? 1 : 0) + ')'
                    : (sum.phoneCallYield ? 'phone call yield'
                        : (sum.showMapOverlay ? 'map 0x100 (BC widget OK)'
                            : (sum.panelAllowed ? ('panel ' + renderer.slotStatus.panelSlot + ' [RW:' + (sum.rightWidgetPage || 'off') + ']') : 'cluster idle'))));
            const hudEquipped = Boolean(settings.get('forceHud') === true || !(profile && profile.hasHud === false));
            const hudForced = Boolean(settings.get('forceHud') === true && profile && profile.detectedHasHud === false);
            const hudNote = !hudEquipped
                ? 'HUD not equipped (auto-disabled)'
                : (sum.hudYieldedToNav ? ('HUD yielded (' + (sum.hudYieldReason || 'nav') + ')')
                    : (sum.wocHudOverlay ? 'HUD 3-line over Waze'
                        : (sum.showHudAlertCard ? ('HUD Alert (' + (sum.hudNavAlert ? sum.hudNavAlert.title : 'Road') + (sum.hudAlertFlashing ? ' flash' : '') + ')')
                            : (sum.showOwnHudNav ? ('HUD ' + ((sum.showHudAlertCoexist || sum.showHudAlertBanner) ? 'Alert+Nav' : (sum.showHudRoad ? 'RoadBanner+Nav' : 'FullNav'))) : (sum.showHud ? ('HUD 3-line' + (hudForced ? ' [forced]' : '')) : 'HUD off')))));
            const fSt = getFontStatus();
            const fontTag = fSt.source === 'bmw_stock_ttf'
                ? 'BMW TTF'
                : (fSt.source === 'bundled_vector_sans'
                    ? 'Vector Sans'
                    : ('Ubuntu' + (fSt.error ? ' (' + fSt.error + ')' : '')));
            const refusedNote = renderer.refused.length ? (' | Refused: ' + renderer.refused[renderer.refused.length - 1]) : '';
            const quarantineNote = renderer.quarantine ? (' | Quarantined: ' + renderer.quarantine) : '';
            const capNote = (renderer.budget && renderer.budget.capKb > 0 && renderer.budget.maxKb > 0 && renderer.budget.capKb < renderer.budget.maxKb)
                ? (' | Cap ' + renderer.budget.capKb + '/' + renderer.budget.maxKb + ' KB/s')
                : '';
            const iStats = renderer.cr && renderer.cr.imageStats ? renderer.cr.imageStats : null;
            const iStatsNote = iStats && (iStats.full || iStats.partial)
                ? (' | Frames ' + iStats.full + 'f/' + iStats.partial + 'p' + (iStats.stalls ? (' stalls=' + iStats.stalls) : ''))
                : '';
            rows.DIAG_RENDER = {
                title: tr(lang, 'ui.diag.renderTitle', 'Cluster+ {0}Renderer ({1} - Font: {2})', verTag ? (verTag + ' ') : '', connState, fontTag),
                detail: clusterModeNote + ' | ' + hudNote + ' | Layers: ' + renderer.layerCount() + '/64 (' +
                    (renderer.pixelBytesTotal() / 1048576).toFixed(2) + ' MiB)' + capNote + iStatsNote + quarantineNote + refusedNote,
            };

            const hn = t.hudNav || {};
            const navModeLabel = settings.get('hudNavMode') || 'own_nav_minimap';
            const navDetail = !hudEquipped
                ? tr(lang, 'ui.diag.hudAbsent', 'No Head-Up Display detected (disabled — enable Force HUD in System to override)')
                : ((hn.summary || tr(lang, 'ui.diag.noActiveRoute', 'No active route')) +
                    (hn.grcDiag ? (' | GRC: ' + hn.grcDiag) : '') +
                    (hn.hudSlots ? (' | DCSM: ' + hn.hudSlots) : '') +
                    ' | ' + tr(lang, 'ui.diag.modePrefix', 'Mode: ') + navModeLabel);
            rows.DIAG_NAV = { title: trRhmi(lang, 'HUD Navigation & Mini-Map Detector'), detail: navDetail };

            const ha = t.hudAlerts || {};
            const haStats = ha.stats || {};
            const haMode = settings.get('hudNavAlerts') || 'show_and_yield';
            const haState = !hudEquipped
                ? tr(lang, 'ui.diag.hudAbsentShort', 'No HUD')
                : (ha.yieldHud
                    ? tr(lang, 'ui.diag.alertsYield', 'YIELDING: {0}', ha.yieldReason || 'alert')
                    : (ha.activeAlert ? tr(lang, 'ui.diag.alertsAlert', 'ALERT: {0}', ha.activeAlert.title) : tr(lang, 'ui.diag.alertsWatching', 'Watching ({0})', haMode)));
            const haDetail = !hudEquipped
                ? tr(lang, 'ui.diag.hudAbsent', 'No Head-Up Display detected (disabled — enable Force HUD in System to override)')
                : ('Rendered:' + (haStats.rendered || 0) +
                    ' Yielded:' + (haStats.yielded || 0) +
                    ' Unseen:' + (haStats.unseenLogged || 0) +
                    ' | Watchers:' + (haStats.watchers || 0) +
                    (haStats.lastEvent ? (' | Last: ' + haStats.lastEvent) : '') +
                    (ha.logPath ? (' | Log: ' + ha.logPath) : ''));
            rows.DIAG_HUD_ALERTS = {
                title: tr(lang, 'ui.diag.alertsTitle', 'HUD Road Alerts & Auto-Yield ({0})', haState),
                detail: haDetail,
            };

            const lv = t.leadVehicle || {};
            const hwSetting = settings.get('hudHeadway') || 'full';
            let lvDetail;
            if (!hudEquipped) {
                lvDetail = tr(lang, 'ui.diag.hudAbsent', 'No Head-Up Display detected (disabled — enable Force HUD in System to override)');
            } else if (hwSetting === 'off' && !hub.activeWatchers().gapAhead) {
                lvDetail = tr(lang, 'ui.diag.hwOff', 'Disabled in HUD settings (GapVehicleAhead unsubscribed)');
            } else if (lv.active && typeof lv.gapM === 'number') {
                const distTxt = units.distUnit === 'mi'
                    ? (Math.round(lv.gapM * 3.28084) + ' ft')
                    : (lv.gapM.toFixed(1) + ' m');
                const hwTxt = typeof lv.headwaySec === 'number' ? (lv.headwaySec.toFixed(2) + 's') : 'low-spd';
                const relTxt = typeof lv.relSpeedKmh === 'number'
                    ? ((lv.relSpeedKmh >= 0 ? '+' : '') + (units.speedUnit === 'mph' ? (lv.relSpeedKmh * 0.621371).toFixed(1) + ' mph' : lv.relSpeedKmh.toFixed(1) + ' km/h'))
                    : '--';
                lvDetail = tr(lang, 'ui.diag.hwDetail', 'Headway: {0} | Dist: {1} | Rel: {2}', hwTxt, distTxt, relTxt) +
                    (lv.rawGapX !== null && lv.rawGapX !== undefined ? (' | gapX=' + lv.rawGapX) : '');
            } else {
                const g8Part = (lv.rawGap8 !== null && lv.rawGap8 !== undefined ? ', g8=' + lv.rawGap8 : '');
                lvDetail = tr(lang, 'ui.diag.hwNone', 'No lead vehicle ahead (st={0}{1})', (lv.status || 'idle'), g8Part);
            }
            rows.DIAG_HEADWAY = {
                title: tr(lang, 'ui.diag.hwTitle', 'HUD Lead-Car Headway ({0} - mode: {1})', lv.active ? tr(lang, 'ui.diag.hwTracking', 'TRACKING') : tr(lang, 'ui.diag.hwClear', 'Clear'), hwSetting),
                detail: lvDetail,
            };

            const md = t.media || {};
            const rwPage = sum.rightWidgetPage || 'off';
            const mpTag = md.activeMpInstance ? (', mp=' + md.activeMpInstance) : '';
            const artStatus = md.cover
                ? (' [Art OK: ' + (md.coverDiag || md.coverSource || 'ok') + ', hmi=' + (md.hmiCoverFrames || '0/0') + mpTag + ']')
                : (' [No Art: ' + (md.coverDiag || 'none') + ', hmi=' + (md.hmiCoverFrames || '0/0') + mpTag + ']');
            const mdTrack = md.active
                ? (md.title + (md.artist ? (' - ' + md.artist) : '') + artStatus)
                : tr(lang, 'ui.diag.noMedia', 'No active media');
            const bcInfo = 'Page: ' + rwPage.toUpperCase() + ' (BC clicks: ' + (md.bcClicks || 0) +
                (md.lastBcSource ? ' via ' + md.lastBcSource : '') +
                ', meta=' + (md.rawShape || '--') +
                ', stalk=' + (md.rawStalk !== null && md.rawStalk !== undefined ? md.rawStalk : '--') +
                ', sel=' + (md.rawKombiSel || '--') + ')';
            rows.DIAG_MEDIA = {
                title: tr(lang, 'ui.diag.mediaTitle', 'Right Widget ({0})', bcInfo),
                detail: mdTrack,
            };

            const chg = t.charging || {};
            const chgKw = (typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw)) ? (chg.chargeKw.toFixed(1) + ' kW') : '-- kW';
            const chgAmps = chg.maxAmps ? (' (' + Math.round(chg.maxAmps) + 'A)') : '';
            const chgRem = chg.remainText ? (' (' + chg.remainText + ' left)') : '';
            const chgHvV = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? (' | Pack: ' + Math.round(t.hvVolts) + 'V') : '';
            const tzOff = typeof t.localClockOffsetMin === 'number'
                ? (' | TZ: UTC' + (t.localClockOffsetMin >= 0 ? '+' : '') + (t.localClockOffsetMin / 60).toFixed(t.localClockOffsetMin % 60 === 0 ? 0 : 1) +
                    (t.carClockSource ? ' (' + t.carClockSource + ')' : ''))
                : '';
            const chgDetail = chg.active
                ? tr(lang, 'ui.diag.chgFinish', 'Finish: {0}{1}{2} | {3}{4}{5}', (chg.finishTimeText || '--:--'), chgRem, chgHvV, chgKw, chgAmps, tzOff)
                : tr(lang, 'ui.diag.chgPlug', 'Plug: {0}{1}', (chg.plugConnected ? tr(lang, 'ui.diag.chgConn', 'Connected ({0})', chg.source || 'idle') : tr(lang, 'ui.diag.chgUnplugged', 'Unplugged')), tzOff);
            rows.DIAG_CHARGING = {
                title: tr(lang, 'ui.diag.chgTitle', 'Plug-In Charging ({0})', chg.active ? tr(lang, 'ui.diag.chgActive', 'ACTIVE - {0}', chg.source || 'charging') : tr(lang, 'ui.diag.chgInactive', 'Inactive')),
                detail: chgDetail,
            };

            const dsc = t.dscBrake || {};
            const fmtBar = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(1) + 'b' : '--');
            const dscTitle = 'Brake ECU (DSC 0x29' + (dsc.sgbd ? ' SGBD ' + dsc.sgbd : '') + (dsc.did ? ' DID 0x' + dsc.did : '') + ')';
            const pedPart = (typeof dsc.wegIstMm === 'number')
                ? (' | Pedal: ' + dsc.wegIstMm.toFixed(1) + '/' + (typeof dsc.wegLeerMm === 'number' ? dsc.wegLeerMm.toFixed(1) : '--') + 'mm')
                : '';
            const regPart = (typeof dsc.regenIstNm === 'number')
                ? (' | Regen: ' + dsc.regenIstNm + 'Nm')
                : '';
            const dscLine = t.demo
                ? tr(lang, 'ui.diag.dscDemo', 'Demo mode (connect to car for live DSC 0x29 hydraulic pressure & 30s probe)')
                : ('Caliper: ' + fmtBar(dsc.caliperBar) + ' | K1/K2: ' + fmtBar(dsc.k1Bar) + '/' + fmtBar(dsc.k2Bar) +
                    ' | VA/HA: ' + fmtBar(dsc.ch4Bar) + '/' + fmtBar(dsc.ch8Bar) + pedPart + regPart +
                    (dsc.nrc ? (' | NRC ' + dsc.nrc) : ''));
            rows.DIAG_BRAKE_ECU = { title: dscTitle, detail: dscLine };

            const tripDiag = (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm))
                ? (' | Trip: ' + (units.distUnit === 'mi' ? (t.tripDistKm * 0.621371).toFixed(1) + ' mi' : t.tripDistKm.toFixed(1) + ' km') +
                    (typeof t.rawWayPassed === 'number' ? ' (raw=' + t.rawWayPassed + ')' : ''))
                : '';
            const dmDiag = t.driveMode
                ? (' | Drive: ' + String(t.driveMode).toUpperCase() + (t.driveModeRaw ? (' (' + t.driveModeRaw + ')') : ''))
                : '';
            const accDiag = (t.accDisplayActive || t.accRaw)
                ? (' | ACC: ' + (t.accDisplayActive ? 'ON' : 'OFF') + (t.accRaw ? (' (' + t.accRaw + ')') : ''))
                : '';
            const bcDiag = (t.bcRawDiag ? (' | BC: ' + t.bcRawDiag) : '') + dmDiag + accDiag;
            const ptSrcTag = profile.chassis ? (' ' + profile.chassis) : '';
            const ptDetTag = profile.detectionSource ? (' [' + profile.detectionSource + ']') : '';
            rows.DIAG_POWERTRAIN = {
                title: tr(lang, 'ui.diag.ptTitle', 'Powertrain ({0}{1} - {2})', profile.vehicleType.toUpperCase() + ptSrcTag, t.demo ? ' DEMO' : ' LIVE', profile.mode.toUpperCase()) + ptDetTag,
                detail: tr(
                    lang,
                    'ui.diag.ptDetail',
                    'Efficiency: {0} | Secondary: {1} | Speed: {2} @ {3} rpm{4}{5}',
                    hero.value + ' ' + hero.unit,
                    sum.subText || '--',
                    spd.value + ' ' + spd.unit,
                    Math.round(t.rpm || 0),
                    tripDiag,
                    bcDiag
                ),
            };

            const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? (t.soc.toFixed(1) + '%') : '--';
            const kwStr = (typeof t.hvKw === 'number' && isFinite(t.hvKw))
                ? (t.hvKw < -0.05 ? ('+' + Math.abs(t.hvKw).toFixed(1) + ' kW CHG') : (Math.abs(t.hvKw).toFixed(1) + ' kW'))
                : '--';
            const erangeStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (units.distUnit === 'mi' ? Math.round(t.erangeKm * 0.621371) + ' mi' : Math.round(t.erangeKm) + ' km')
                : '--';
            const hybExtra = (t.opModeHybrid !== null && t.opModeHybrid !== undefined ? ' | Op:' + t.opModeHybrid : '') +
                (t.iceStartReason && t.iceStartReason !== 'NONE' ? ' | ICE:' + t.iceStartReason : '');
            rows.DIAG_BATTERY = {
                title: trRhmi(lang, 'HV Battery (Charge / Power / Temp)'),
                detail: tr(lang, 'ui.diag.battDetail', 'SoC: {0} | Power: {1} | Temp: {2} | EV Range: {3}{4}', socStr, kwStr, fmtTempAscii(t.battTempC, units), erangeStr, hybExtra),
            };

            const hvacTag = t.cabinHvacMode === 'cooling' ? ' [AC]'
                : (t.cabinHvacMode === 'heating' ? ' [HEAT]'
                    : (t.cabinHvacMode === 'fan' ? ' [FAN]'
                        : (t.cabinHvacMode === 'off' ? ' [OFF]' : '')));
            const rawCabinTag = typeof t.rawCabinTemp === 'number' ? (' (raw=' + t.rawCabinTemp + ')') : '';
            rows.DIAG_TEMPS = {
                title: tr(lang, 'ui.diag.tempsTitle', 'Engine, Gearbox & Cabin Temperatures'),
                detail: tr(
                    lang,
                    'ui.diag.tempsDetail',
                    'Oil: {0} | Cool: {1} | GBX: {2} | Cabin: {3}{4}{5} | IAT: {6}',
                    fmtTempAscii(t.oilTempC, units),
                    fmtTempAscii(t.coolantTempC, units),
                    fmtTempAscii(t.gearboxOilC, units),
                    fmtTempAscii(t.cabinTempC, units),
                    rawCabinTag,
                    hvacTag,
                    fmtTempAscii(t.iatC, units)
                ),
            };

            const gbx = t.gearbox || {};
            const gbxExtra = gbx.clutchState
                ? (' [' + gbx.clutchState + (gbx.shaftRpm ? (', ' + gbx.shaftRpm + ' rpm') : '') +
                    (gbx.lastShift ? (', ' + gbx.lastShift.from + '->' + gbx.lastShift.to + (gbx.lastShift.durationMs ? (' ' + gbx.lastShift.durationMs + 'ms') : '')) : '') + ']')
                : '';
            const mTag = (sum.mClusterSafe ? ' [M-guard]' : '') + (t.mdriveRaw ? (' [MDrive:' + t.mdriveRaw + ']') : '');
            const gearDesc = (sum.inNormalD
                ? ('D' + Math.round(t.gear) + (sum.gearDisplay === 'below_speed' ? ' (below speed)' : ' (white digit)'))
                : ((t.stage || '--') + ' / prog=' + (t.program || 'D') + ' / gear=' + (t.gear !== null ? t.gear : '--') + ' (hidden)')) + gbxExtra + mTag;
            const swTag = t.driverBraking === true ? 'ON' : (t.driverBraking === false ? 'OFF' : '--');
            const barTag = (typeof t.brakeBar === 'number' && isFinite(t.brakeBar)) ? (t.brakeBar.toFixed(1) + ' bar, ') : '';
            const brakeDesc = sum.brakeMode === 'off'
                ? tr(lang, 'ui.diag.chassisOff', 'Off')
                : (sum.isParked ? tr(lang, 'ui.diag.chassisPark', 'Hidden in Park')
                    : (sum.brakeHold ? ('Pedal hold 1/20 (' + barTag + 'sw=' + swTag + ')')
                        : (t.frictionG > 0.02
                            ? (barTag + t.frictionG.toFixed(2) + 'g (' + sum.brakeLit + '/20, sw=' + swTag + ')' + (t.absActive ? ' ABS' : ''))
                            : (sum.iceChargeActive
                                ? ('ICE Chg +' + sum.iceChargeKw.toFixed(1) + ' kW (' + sum.iceChargeLit + '/20)')
                                : ('0.00g idle (' + barTag + 'sw=' + swTag + ')')))));
            rows.DIAG_CHASSIS = {
                title: trRhmi(lang, 'Gearbox & Friction Brake'),
                detail: tr(lang, 'ui.diag.chassisDetail', 'Gear: {0} | Brake: {1}', gearDesc, brakeDesc),
            };

            const v12Parts = [];
            if (typeof t.v12 === 'number' && isFinite(t.v12)) v12Parts.push(t.v12.toFixed(2) + 'V');
            if (typeof t.soc12 === 'number' && isFinite(t.soc12)) v12Parts.push(Math.round(t.soc12) + '%');
            const v12Str = v12Parts.length ? v12Parts.join(' ') : '--';
            const alertStr = profile.alert ? profile.alert.label : tr(lang, 'ui.diag.nominal', 'Nominal');
            const srcTag = t.ipcActive ? 'IPC+UDS' : ((hub.uds && hub.uds.smeSilentSince) ? 'UDS(auto-wake)' : 'UDS');
            rows.DIAG_UDS = {
                title: tr(lang, 'ui.diag.udsTitle', 'Read-Only UDS & Aux Telemetry (Units: {0})', units.system.toUpperCase()),
                detail: srcTag + ' sent=' + (diagStats.sent || 0) + ' ok=' + (diagStats.replies || 0) +
                    ' miss=' + (diagStats.missed || 0) + ' blk=' + (diagStats.blocked || 0) +
                    ' | 12V: ' + v12Str + ' | ' + trRhmi(lang, 'Alerts') + ': ' + alertStr,
            };

            const groups = [
                { title: trRhmi(lang, 'System & Display'), rows: [rows.DIAG_LANG, rows.DIAG_RENDER, rows.DIAG_PERF] },
                { title: trRhmi(lang, 'Navigation & Media'), rows: [rows.DIAG_NAV, rows.DIAG_HUD_ALERTS, rows.DIAG_HEADWAY, rows.DIAG_MEDIA] },
                { title: trRhmi(lang, 'Powertrain & Charging'), rows: [rows.DIAG_CHARGING, rows.DIAG_POWERTRAIN, rows.DIAG_BATTERY, rows.DIAG_TEMPS] },
                { title: trRhmi(lang, 'Chassis & Sensors'), rows: [rows.DIAG_BRAKE_ECU, rows.DIAG_CHASSIS, rows.DIAG_UDS] },
            ];
            return { rows, groups };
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
                ui.text('BTN_PROBE_BRAKE', tr(lang, 'ui.probe.recording', 'Recording Probe ({0}s)...', t.probeRemainingSec));
            } else if (lastProbeActive) {
                lastProbeActive = false;
                ui.text('BTN_PROBE_BRAKE', tr(lang, 'ui.probe.saved', 'Saved {0}', asciiOnly(t.probeSavedPath || '/tmp/cluster-metrics-probe.log')));
            }
            if (ui.comp('BTN_EXPORT_LOGS')) {
                const scanned = collectLogFiles(ctx.dataDir);
                const sub = scanned.files.length > 0
                    ? ('SSH: ' + scanned.primaryPath + ' (' + formatBytes(scanned.totalBytes) + ')')
                    : ('SSH: ' + scanned.primaryPath);
                setTwoRow('BTN_EXPORT_LOGS', trRhmi(lang, 'Export Logs'), sub);
            }
        }

        function syncDiagDemand() {
            const anyDiag = Boolean(diagVisible || cidDiagVisible);
            runtime.diagVisible = anyDiag;
            const pe = runtime.profileEval;
            const curVt = (pe && (pe.detectedType || (pe.cachedIdentity && pe.cachedIdentity.vehicleType))) || null;
            const curHudAvail = Boolean(
                settings.get('forceHud') === true ||
                !(pe && pe.detectedHasHud === false)
            );
            hub.syncDemand(settings.values, { diagVisible: anyDiag, vehicleType: curVt, hudAvailable: curHudAvail });
        }

        function triggerReadUdsNow() {
            readingUdsNow = true;
            ui.text('BTN_READ_NOW', tr(activeLang(), 'ui.probe.reading', 'Reading UDS...'));
            hub.pollNow().then(() => {
                readingUdsNow = false;
                ui.text('BTN_READ_NOW', trRhmi(activeLang(), 'Read UDS Sensors Now'));
                tick(Date.now(), true);
                if (cidUi) cidUi.requestRedraw();
            }).catch(() => {
                readingUdsNow = false;
                ui.text('BTN_READ_NOW', trRhmi(activeLang(), 'Read UDS Sensors Now'));
                if (cidUi) cidUi.requestRedraw();
            });
        }

        function triggerProbeNow() {
            lastProbeActive = true;
            ui.text('BTN_PROBE_BRAKE', tr(activeLang(), 'ui.probe.recording', 'Recording Probe ({0}s)...', 30));
            hub.startProbe(30000).then(() => {
                tick(Date.now(), true);
                if (cidUi) cidUi.requestRedraw();
            }).catch(() => {});
        }

        function calAddPoint() {
            const cal = runtime.backdropCal;
            const c = cal.curve || 'outer';
            if (c === 'bottom') return;
            const wg = getWingGeometry();
            const arr = wg[c];
            if (!arr || arr.length >= 40) return;
            const i = Math.max(0, Math.min(arr.length - 1, cal.pointIdx));
            const j = i < arr.length - 1 ? (i + 1) : (i - 1);
            const a = arr[Math.min(i, j)];
            const b = arr[Math.max(i, j)];
            const midA = Math.round((a[0] + b[0]) / 2);
            const midB = Math.round((a[1] + b[1]) / 2);
            const insIdx = Math.min(i, j) + 1;
            arr.splice(insIdx, 0, [midA, midB]);
            setWingGeometry(wg, true);
            cal.pointIdx = insIdx;
            cal.saved = false;
            syncBackdropCalUi();
            tick(Date.now(), true);
        }

        function calDelPoint() {
            const cal = runtime.backdropCal;
            const c = cal.curve || 'outer';
            if (c === 'bottom') return;
            const wg = getWingGeometry();
            const arr = wg[c];
            if (!arr || arr.length <= 2) return;
            const i = Math.max(0, Math.min(arr.length - 1, cal.pointIdx));
            arr.splice(i, 1);
            setWingGeometry(wg, true);
            cal.pointIdx = Math.max(0, Math.min(arr.length - 1, i));
            cal.saved = false;
            syncBackdropCalUi();
            tick(Date.now(), true);
        }

        let cidUi = null;
        const logExporter = new LogExporter({
            dataDir: ctx.dataDir,
            log,
            onChange: () => {
                if (cidUi) cidUi.onLogExportState();
            },
        });

        cidUi = process.env.CLUSTER_METRICS_NO_CID_UI === '1' ? null : new CidUi({
            settings,
            spec: ctx.spec,
            log,
            version: appVersion,
            getModel: () => computeModel(Date.now()),
            getLang: (m) => activeLang(m),
            getDiagGroups: (m) => buildDiagSnapshot(m).groups,
            getCalState: () => {
                const cal = runtime.backdropCal;
                const wg = getWingGeometry();
                const c = cal.curve || 'outer';
                const pt = getCalPointWorld(wg, c, cal.pointIdx);
                return {
                    curve: c,
                    pointIdx: Math.max(0, Math.min(Math.max(0, pt.count - 1), cal.pointIdx)),
                    step: cal.step || 5,
                    saved: Boolean(cal.saved),
                    x: pt.x,
                    y: pt.y,
                    count: pt.count,
                    path: cal.savedPath || runtime.calFilePath || CAL_MIRROR_PATH,
                };
            },
            actions: {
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
                    runtime.setAlertPreview(key, Date.now());
                    tick(Date.now(), true);
                },
                clearAlertPreview: () => {
                    runtime.setAlertPreview(null, Date.now());
                    tick(Date.now(), true);
                },
                setCalActive: (on) => {
                    runtime.backdropCal.active = Boolean(on);
                    if (on) runtime.setPositionGuide('', Date.now());
                    tick(Date.now(), true);
                },
                clearPositionGuide: () => {
                    if (runtime.positionGuide && runtime.positionGuide.target) {
                        runtime.setPositionGuide('', Date.now());
                        tick(Date.now(), false);
                    }
                },
                calSetCurve: (curve) => {
                    runtime.backdropCal.curve = curve;
                    runtime.backdropCal.pointIdx = 0;
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
                calSetStep: (step) => {
                    runtime.backdropCal.step = step;
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
                calPrev: () => {
                    const wg = getWingGeometry();
                    const pt = getCalPointWorld(wg, runtime.backdropCal.curve, runtime.backdropCal.pointIdx);
                    if (pt.count > 1) runtime.backdropCal.pointIdx = (runtime.backdropCal.pointIdx - 1 + pt.count) % pt.count;
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
                calNext: () => {
                    const wg = getWingGeometry();
                    const pt = getCalPointWorld(wg, runtime.backdropCal.curve, runtime.backdropCal.pointIdx);
                    if (pt.count > 1) runtime.backdropCal.pointIdx = (runtime.backdropCal.pointIdx + 1) % pt.count;
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
                calAdd: calAddPoint,
                calDel: calDelPoint,
                calNudge: nudgeBackdropPoint,
                calSave: () => {
                    const res = saveWingGeometryFile(runtime.calFilePath, CAL_MIRROR_PATH);
                    runtime.backdropCal.saved = Boolean(res.ok);
                    runtime.backdropCal.savedPath = res.paths.length ? res.paths.join(' | ') : (runtime.calFilePath || CAL_MIRROR_PATH);
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
                calReset: () => {
                    resetWingGeometry();
                    runtime.backdropCal.pointIdx = 0;
                    runtime.backdropCal.saved = false;
                    syncBackdropCalUi();
                    tick(Date.now(), true);
                },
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
                    const anySub = clusterVisible || widgetOrderVisible || backdropCalVisible ||
                        hudVisible || alertsVisible || alertPreviewsVisible || systemVisible || creditsVisible || diagVisible;
                    if (mode && cidMainShown && !anySub && targetState !== 'MAIN') {
                        ui.open(targetState);
                    } else if (!mode && (anyHostVis('embed') || anyHostVis('layer'))) {
                        ui.open('MAIN');
                    }
                    syncCidHostVisibility();
                },
                onDiagVisible: (on) => {
                    cidDiagVisible = Boolean(on);
                    syncDiagDemand();
                    if (on) tick(Date.now(), true);
                },
                onCidVisibility: (shown, isDiag) => {
                    cidDiagVisible = Boolean(shown && isDiag);
                    syncDiagDemand();
                },
            },
        });

        function syncCidHostVisibility(allowSettle) {
            if (!cidUi) return;
            const anySub = clusterVisible || widgetOrderVisible || backdropCalVisible ||
                hudVisible || alertsVisible || alertPreviewsVisible || systemVisible || creditsVisible || diagVisible;
            let hostOn = false;
            if (cidMode === 'embed') {
                // Embed mode lives natively inside LT_State_A4A_WelcomeApp across depths 1..3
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
                // Bridge brief RHMI state-handoff gap between CID_EMBED <-> CID_EMBED_SUB so mgu-render never
                // tears down the embedded 0x500 surface to black during Main <-> Detail navigation.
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
            settings.onChange((key) => {
                if (key === 'lastRightWidget') return;
                cidUi.onSettingsChanged();
            });
            cidUi.start();
            syncCidHostVisibility();
        }

        runtime.onProfileApplied = () => {
            if (typeof ctx.refreshSettings === 'function') {
                try { ctx.refreshSettings({ force: true }); } catch (e) { /* ignore */ }
            }
            if (cidUi) cidUi.onSettingsChanged();
            try { applyRhmiLanguage(activeLang(computeModel(Date.now())), true); } catch (e) { /* ignore */ }
        };

        runtime.onUiTick = (model, now, forceUi) => {
            const lang = activeLang(model);
            const anyRhmiSubVisible = clusterVisible || widgetOrderVisible || backdropCalVisible ||
                hudVisible || alertsVisible || alertPreviewsVisible || systemVisible || creditsVisible || diagVisible;
            const anyRhmiVisible = mainVisible || anyRhmiSubVisible;
            const skipRhmiForCid = Boolean(cidMode && !anyRhmiSubVisible);

            if (!skipRhmiForCid && anyRhmiVisible) {
                if (anyRhmiSubVisible || normalizeActiveLang(lang) !== 'en' || lastBundleLang !== 'en') {
                    applyRhmiLanguage(lang, false);
                } else {
                    const curU = hub.resolvedUnits();
                    if ((curU && curU.tempUnit) === 'F' && lastUiTempUnit !== 'F') {
                        syncTempSliderLabels(lang);
                    }
                }
                const sum = renderer.lastSummary || {};
                const heroStr = sum.hero ? (sum.hero.value + ' ' + sum.hero.unit) : '--';
                if (process.env.CLUSTER_METRICS_BENCH === '1') {
                    const modesBench = resolveDisplayModes(settings.values);
                    const statusLine = (!modesBench.anyDisplayOn ? 'OFF' : model.profile.mode.toUpperCase()) +
                        '  |  ' + heroStr +
                        '  |  ' + (renderer.canUsePanel() ? 'Cluster+HUD' : 'HUD only');
                    try { ui.text('STATUS', cleanRhmiText(statusLine)); } catch (e) { /* optional bench hook */ }
                }

                if (clusterVisible) {
                    syncChargingWidgetCheckbox(model, forceUi);
                    syncClusterModeVisibility(forceUi, model);
                }
                if (hudVisible) syncHudModeVisibility(forceUi);
                if (alertsVisible) syncAlertsModeVisibility(forceUi, model);
                if (alertPreviewsVisible) syncAlertPreviewVisibility(forceUi, model);
                if (systemVisible) {
                    syncSystemVisibility(forceUi, model);
                    syncSystemRows(lang);
                }
                if (clusterVisible || widgetOrderVisible) syncWidgetOrderUi(lang);
                if (clusterVisible || backdropCalVisible) syncBackdropCalUi(lang);
                if (alertsVisible || alertPreviewsVisible) syncAlertPreviewStatus(model);

                if (mainVisible && (forceUi || now - lastMainUpdate >= 1000)) {
                    lastMainUpdate = now;
                    try { updateMainSummary(model); } catch (e) { log.warn('main summary: ' + (e.message || e)); }
                }
                if (diagVisible && (forceUi || now - lastDiagUpdate >= 240)) {
                    lastDiagUpdate = now;
                    try { updateDiagRows(model); } catch (e) { log.warn('diag update: ' + (e.message || e)); }
                }
            }
            if (cidUi) {
                try { cidUi.onModelTick(model); } catch (e) { log.warn('cid ui tick: ' + (e.message || e)); }
            }
        };

        ui.onClick('TAB_SYSTEM', () => {
            systemVisible = true;
            const mod = computeModel(Date.now());
            syncSystemVisibility(true, mod);
            syncSystemRows(activeLang(mod));
            ui.open('SYSTEM');
        });

        ui.onClick('BTN_CREDITS', () => {
            ui.open('CREDITS');
        });

        ui.onClick('TAB_ALERTS', () => {
            alertsVisible = true;
            const mod = computeModel(Date.now());
            syncAlertsModeVisibility(true, mod);
            syncAlertPreviewStatus(mod);
            ui.open('ALERTS');
        });

        ui.onClick('BTN_ALERT_PREVIEWS', () => {
            alertPreviewsVisible = true;
            const mod = computeModel(Date.now());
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
                runtime.setAlertPreview(pair[1], Date.now());
                tick(Date.now(), true);
            });
        });

        ui.onClick('TAB_CLUSTER', () => {
            clusterVisible = true;
            syncClusterModeVisibility(true);
            syncChargingWidgetCheckbox(computeModel(Date.now()), true);
            syncWidgetOrderUi();
            syncBackdropCalUi();
            ui.open('CLUSTER');
        });

        ui.onClick('BTN_BACKDROP_CAL', () => {
            backdropCalVisible = true;
            runtime.backdropCal.active = true;
            syncBackdropCalUi();
            tick(Date.now(), true);
            ui.open('BACKDROP_CAL');
        });

        ui.onClick('CAL_X_MINUS', () => { nudgeBackdropPoint(-(runtime.backdropCal.step || 5), 0); });
        ui.onClick('CAL_X_PLUS', () => { nudgeBackdropPoint(runtime.backdropCal.step || 5, 0); });
        ui.onClick('CAL_Y_MINUS', () => { nudgeBackdropPoint(0, -(runtime.backdropCal.step || 5)); });
        ui.onClick('CAL_Y_PLUS', () => { nudgeBackdropPoint(0, runtime.backdropCal.step || 5); });

        ui.onClick('CAL_STEP', () => {
            const idx = CAL_STEPS.indexOf(runtime.backdropCal.step || 5);
            runtime.backdropCal.step = CAL_STEPS[(idx + 1) % CAL_STEPS.length];
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

        ui.onClick('CAL_PT_PREV', () => {
            const wg = getWingGeometry();
            const pt = getCalPointWorld(wg, runtime.backdropCal.curve, runtime.backdropCal.pointIdx);
            if (pt.count > 1) {
                runtime.backdropCal.pointIdx = (runtime.backdropCal.pointIdx - 1 + pt.count) % pt.count;
            }
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

        ui.onClick('CAL_PT_NEXT', () => {
            const wg = getWingGeometry();
            const pt = getCalPointWorld(wg, runtime.backdropCal.curve, runtime.backdropCal.pointIdx);
            if (pt.count > 1) {
                runtime.backdropCal.pointIdx = (runtime.backdropCal.pointIdx + 1) % pt.count;
            }
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

        ui.onClick('CAL_CURVE', () => {
            const idx = CAL_CURVES.indexOf(runtime.backdropCal.curve || 'outer');
            runtime.backdropCal.curve = CAL_CURVES[(idx + 1) % CAL_CURVES.length];
            runtime.backdropCal.pointIdx = 0;
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

        ui.onClick('CAL_ADD_PT', calAddPoint);

        ui.onClick('CAL_DEL_PT', calDelPoint);

        ui.onClick('CAL_SAVE', () => {
            const res = saveWingGeometryFile(runtime.calFilePath, CAL_MIRROR_PATH);
            runtime.backdropCal.saved = Boolean(res.ok);
            runtime.backdropCal.savedPath = res.paths.length ? res.paths.join(' | ') : (runtime.calFilePath || CAL_MIRROR_PATH);
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

        ui.onClick('CAL_RESET', () => {
            resetWingGeometry();
            runtime.backdropCal.pointIdx = 0;
            runtime.backdropCal.saved = false;
            syncBackdropCalUi();
            tick(Date.now(), true);
        });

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
            settings.set('widgetOrder', DEFAULT_WIDGET_ORDER.join(','), 'user');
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
            syncDiagDemand();
            tick(Date.now(), true);
            ui.open('DIAG');
        });

        ui.onClick('BTN_READ_NOW', triggerReadUdsNow);

        ui.onClick('BTN_PROBE_BRAKE', triggerProbeNow);

        ui.onClick('BTN_EXPORT_LOGS', () => {
            const scanned = collectLogFiles(ctx.dataDir);
            const sub = scanned.files.length > 0
                ? ('SSH: ' + scanned.primaryPath + ' (' + formatBytes(scanned.totalBytes) + ')')
                : ('SSH: ' + scanned.primaryPath);
            setTwoRow('BTN_EXPORT_LOGS', trRhmi(activeLang(), 'Export Logs'), sub);
        });

        if (typeof ui.onFocus === 'function') {
            ui.onFocus((name, focused) => {
                const h = hostInfoOf(name);
                if (h && h.mode === cidMode) {
                    // Defer by one microtask so an applicationStackChanged loop that refreshes focus on
                    // all open states [CID_EMBED, CID_EMBED_SUB] finishes updating visArr before we check!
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
                            // Fresh app entry (or popped back to Depth 1 after Depth 2 hid first): show Home Hub
                            cidUi.handleHostBackToDepth(1);
                        } else if (h.depth < cidUi.navDepth() && cidDepthOpeningTo === 0) {
                            cidUi.handleHostBackToDepth(h.depth);
                        }
                    }
                    tick(Date.now(), true);
                } else {
                    const wasProgrammatic = Boolean(cidProgrammaticClose[name]);
                    delete cidProgrammaticClose[name];
                    if (!wasProgrammatic && cidUi && h.mode === cidMode && h.depth > 1 && h.depth === cidUi.navDepth()) {
                        // BMW popped this depth via the stock left-edge `<` button while parent host stayed visible below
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
                mainVisible = shown;
                cidMainShown = Boolean(shown);
                if (shown) {
                    if (cidMode === 'embed' && ui.comp && ui.comp('CID_EMBED')) {
                        ui.open('CID_EMBED');
                    } else if (cidMode === 'layer' && ui.comp && ui.comp('CID_LAYER')) {
                        ui.open('CID_LAYER');
                    } else {
                        tick(Date.now(), true);
                    }
                }
            } else if (name === 'SYSTEM') {
                systemVisible = shown;
                if (shown) {
                    const mod = computeModel(Date.now());
                    applyRhmiLanguage(activeLang(mod), false);
                    syncSystemVisibility(true, mod);
                    syncSystemRows(activeLang(mod));
                }
            } else if (name === 'CREDITS') {
                creditsVisible = shown;
                if (shown) applyRhmiLanguage(activeLang(), false);
            } else if (name === 'CLUSTER') {
                clusterVisible = shown;
                if (shown) {
                    const mod = computeModel(Date.now());
                    applyRhmiLanguage(activeLang(mod), false);
                    syncClusterModeVisibility(true, mod);
                    syncChargingWidgetCheckbox(mod, true);
                    syncWidgetOrderUi(activeLang(mod));
                    syncBackdropCalUi(activeLang(mod));
                }
            } else if (name === 'BACKDROP_CAL') {
                backdropCalVisible = shown;
                runtime.backdropCal.active = shown;
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    syncBackdropCalUi(activeLang());
                }
                tick(Date.now(), true);
            } else if (name === 'WIDGET_ORDER') {
                widgetOrderVisible = shown;
                if (shown) {
                    widgetOrderSelected = -1;
                    applyRhmiLanguage(activeLang(), false);
                    syncWidgetOrderUi(activeLang());
                }
            } else if (name === 'ALERTS') {
                alertsVisible = shown;
                if (shown) {
                    const mod = computeModel(Date.now());
                    applyRhmiLanguage(activeLang(mod), false);
                    syncAlertsModeVisibility(true, mod);
                    syncAlertPreviewStatus(mod);
                }
            } else if (name === 'ALERT_PREVIEWS') {
                alertPreviewsVisible = shown;
                if (shown) {
                    const mod = computeModel(Date.now());
                    applyRhmiLanguage(activeLang(mod), false);
                    syncAlertPreviewVisibility(true, mod);
                    syncAlertPreviewStatus(mod);
                }
            } else if (name === 'HUD') {
                hudVisible = shown;
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    syncHudModeVisibility(true);
                }
            } else if (name === 'DIAG') {
                diagVisible = shown;
                syncDiagDemand();
                if (shown) {
                    applyRhmiLanguage(activeLang(), false);
                    tick(Date.now(), true);
                }
            }
            syncCidHostVisibility();
        });

        tick(Date.now(), false);

        const stopAll = () => {
            if (cidDepthOpenTimer) { clearTimeout(cidDepthOpenTimer); cidDepthOpenTimer = null; }
            if (cidHideSettleTimer) { clearTimeout(cidHideSettleTimer); cidHideSettleTimer = null; }
            logExporter.close();
            if (cidUi) cidUi.stop();
            runtime.cleanup();
        };
        ctx.stop = stopAll;
        return stopAll;
    },
});
