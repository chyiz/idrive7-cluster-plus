'use strict';
/**
 * vehicle_profile.js - One-shot startup BMW iDrive 7 powertrain detection (PHEV / ICE / BEV)
 * using static factory spec (`Vehicle2.statusVehiclePartType`), iDrive 7 chassis classification,
 * and static startup capability presence (`hasEv` / `hasFuelTank`), plus PHEV EV/Gas operating
 * mode hysteresis, cold-oil RPM ceiling, and multi-domain Tier-1 smart anomaly alerts.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
const { tr, normalizeActiveLang } = require('./i18n');
const { resolveDisplayModes } = require('./lib/modes');

const BEV_ONLY_CHASSIS = Object.freeze({
    G08: true,
    I01: true,
    I20: true,
});

const ICE_ONLY_CHASSIS = Object.freeze({
    G02: true,
    G06: true,
    G07: true,
    G14: true,
    G15: true,
    G16: true,
    G22: true,
    G23: true,
    G29: true,
    G42: true,
    G80: true,
    G81: true,
    G82: true,
    G83: true,
    G87: true,
    F40: true,
    F44: true,
    F90: true,
    F91: true,
    F92: true,
    F93: true,
    F95: true,
    F96: true,
    F97: true,
    F98: true,
});

const MULTI_POWERTRAIN_CHASSIS = Object.freeze({
    G01: true,
    G05: true,
    G11: true,
    G12: true,
    G20: true,
    G21: true,
    G26: true,
    G28: true,
    G30: true,
    G31: true,
    G32: true,
    G38: true,
    F39: true,
    F48: true,
});

const STARTUP_CAPABILITY_WINDOW_MS = 3000;

function normalizeVehicleType(v) {
    return (v === 'phev' || v === 'ice' || v === 'bev') ? v : null;
}

/**
 * Classify powertrain from BMW's static factory build spec / chassis code.
 * Returns { vehicleType: 'bev' | 'phev' | 'ice' | null, source: 'spec' | 'chassis' | null }.
 */
function classifyVehicleSpec(spec) {
    if (!spec || typeof spec !== 'object') return { vehicleType: null, source: null };
    const eng = normalizeVehicleType(spec.engineType);
    if (eng) return { vehicleType: eng, source: 'spec' };
    if (spec.cylinders === 0) return { vehicleType: 'bev', source: 'spec' };
    const chassis = typeof spec.chassis === 'string' ? spec.chassis.trim().toUpperCase() : '';
    if (chassis) {
        if (BEV_ONLY_CHASSIS[chassis]) return { vehicleType: 'bev', source: 'chassis' };
        if (ICE_ONLY_CHASSIS[chassis]) return { vehicleType: 'ice', source: 'chassis' };
    }
    return { vehicleType: null, source: null };
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function coldRevCeilingRpm(oilTempC, coldOilThresholdC) {
    if (typeof oilTempC !== 'number' || !isFinite(oilTempC)) return null;
    const thresh = typeof coldOilThresholdC === 'number' && isFinite(coldOilThresholdC) ? coldOilThresholdC : 75;
    if (oilTempC >= thresh) return null;
    if (oilTempC <= 20) return 3000;
    if (oilTempC <= 40) return Math.round((3000 + (oilTempC - 20) / 20 * 500) / 100) * 100;
    if (oilTempC <= 60) return Math.round((3500 + (oilTempC - 40) / 20 * 1000) / 100) * 100;
    return Math.round((4500 + (oilTempC - 60) / Math.max(1, thresh - 60) * 1000) / 100) * 100;
}

function domainPageOfAlert(alert) {
    if (!alert || typeof alert !== 'object') return 'tpms';
    if (alert.page) return alert.page;
    const id = String(alert.id || '');
    if (id === 'tpms' || id === 'tpms_temp' || id === 'tpms_imbalance' || id === 'tpms_leak') return 'tpms';
    if (id === 'gbox' || id === 'oil_temp' || id === 'coolant_temp' || id === 'hv_temp' || id === 'cold_rpm') return 'thermals';
    if (id === 'soc12' || id === 'v12' || id === 'v12_chg' || id === 'chg_fault') return 'electrical';
    if (id === 'brake_heat') return 'brakes';
    return 'tpms';
}

function createAlertState() {
    return {
        _v12LowSince: 0,
        _soc12LowSince: 0,
        _v12ChgLowSince: 0,
        _coldRpmSince: 0,
        _brakeHeatE: 0,
        _brakeHeatAt: 0,
        _brakeHeatActive: false,
        _tpmsHist: { FL: [], FR: [], RL: [], RR: [] },
        _tpmsLeakStreak: { FL: 0, FR: 0, RL: 0, RR: 0 },
    };
}

function updateBrakeHeat(telemetry, state, nowMs) {
    const t = telemetry || {};
    const st = state || createAlertState();
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    if (typeof st._brakeHeatE !== 'number' || !isFinite(st._brakeHeatE)) st._brakeHeatE = 0;

    const prevAt = st._brakeHeatAt || 0;
    st._brakeHeatAt = now;
    if (prevAt <= 0 || now <= prevAt) {
        return clamp(Math.round((st._brakeHeatE / 3000) * 100), 0, 100);
    }
    const dt = clamp((now - prevAt) / 1000, 0, 5);
    const speedKmh = (typeof t.speedKmh === 'number' && isFinite(t.speedKmh)) ? t.speedKmh : 0;
    const isParked = t.stage === 'P';
    const inKw = (!isParked && typeof t.frictionKw === 'number' && isFinite(t.frictionKw) && t.frictionKw > 0)
        ? t.frictionKw : 0;
    const tau = speedKmh >= 40 ? 45 : (speedKmh >= 15 ? 65 : 95);
    st._brakeHeatE = clamp(st._brakeHeatE * Math.exp(-dt / tau) + inKw * dt, 0, 4500);
    return clamp(Math.round((st._brakeHeatE / 3000) * 100), 0, 100);
}

function pickHigherAlert(cur, cand) {
    if (!cand) return cur;
    if (!cur) return cand;
    const rank = (a) => (a.severity === 'red' ? 200 : 100) + (typeof a.priority === 'number' ? a.priority : 0);
    return rank(cand) > rank(cur) ? cand : cur;
}

function resolveTempThresholds(settingsObj) {
    const s = settingsObj || {};
    const clampNum = (v, defVal, lo, hi) => {
        const n = (v !== undefined && v !== null && v !== '') ? Number(v) : defVal;
        const r = isFinite(n) ? Math.round(n) : defVal;
        return Math.max(lo, Math.min(hi, r));
    };
    const coldOilC = clampNum(s.coldOilC, 75, 50, 100);
    const oilWarnC = clampNum(s.oilWarnC, 118, 95, 145);
    const coolantWarnC = clampNum(s.coolantWarnC, 108, 90, 125);
    const gearboxWarnC = clampNum(s.gearboxWarnC, 105, 85, 130);
    return { coldOilC, oilWarnC, coolantWarnC, gearboxWarnC };
}

function detectAnomalies(telemetry, settings, units, state, nowMs, ctxInfo) {
    const t = telemetry || {};
    const s = settings || {};
    const st = state || createAlertState();
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const info = ctxInfo || {};
    const lang = normalizeActiveLang(info.lang);

    const modes = resolveDisplayModes(s);
    if (!modes.alertsEnabled) {
        return { alerts: [], alertsByPage: {} };
    }

    const wantTires = s.alertTires !== false;
    const wantThermals = s.alertThermals !== false;
    const wantElectrical = s.alertElectrical !== false;
    const wantBrakes = s.alertBrakes !== false;
    const wantColdRpm = s.alertColdRpm === true;

    const fmtTemp = (c) => {
        if (typeof c !== 'number' || !isFinite(c)) return '--';
        return (units && units.tempUnit === 'F') ? (Math.round(c * 9 / 5 + 32) + '\u00B0F') : (Math.round(c) + '\u00B0C');
    };
    const fmtPress = (bar) => {
        if (typeof bar !== 'number' || !isFinite(bar)) return '--';
        return (units && units.pressUnit === 'bar') ? (bar.toFixed(1) + 'b') : (Math.round(bar * 14.5038) + 'psi');
    };
    const fmtPressSpaced = (bar) => {
        if (typeof bar !== 'number' || !isFinite(bar)) return '--';
        return (units && units.pressUnit === 'bar') ? (bar.toFixed(1) + ' bar') : (Math.round(bar * 14.5038) + ' psi');
    };
    const cornerName = {
        FL: tr(lang, 'cornerName.FL', 'Front Left'),
        FR: tr(lang, 'cornerName.FR', 'Front Right'),
        RL: tr(lang, 'cornerName.RL', 'Rear Left'),
        RR: tr(lang, 'cornerName.RR', 'Rear Right'),
    };
    const alertsByPage = {};
    const allAlerts = [];
    const pushAlert = (a) => {
        if (!a) return;
        allAlerts.push(a);
        const pg = domainPageOfAlert(a);
        alertsByPage[pg] = pickHigherAlert(alertsByPage[pg] || null, a);
    };

    // 1. TIRES DOMAIN (`tpms`): under-pressure, hot tire, slow leak, axle imbalance
    if (wantTires && t.tpms && typeof t.tpms === 'object') {
        const corners = ['FL', 'FR', 'RL', 'RR'];
        const lowCorners = {};
        if (!st._tpmsHist) st._tpmsHist = { FL: [], FR: [], RL: [], RR: [] };
        if (!st._tpmsLeakStreak) st._tpmsLeakStreak = { FL: 0, FR: 0, RL: 0, RR: 0 };

        for (let i = 0; i < corners.length; i++) {
            const c = corners[i];
            const item = t.tpms[c];
            if (!item) continue;
            const p = item.pressureBar;
            const target = item.targetBar;
            const tempC = item.tempC;

            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTarget = typeof target === 'number' && isFinite(target) && target > 0.5 && target <= 6.5;
                const deficit = hasTarget ? (target - p) : (p < 1.72 ? 1.72 - p : 0);
                if (deficit >= 0.28) {
                    const sev = (deficit >= 0.50 || p < 1.50) ? 'red' : 'amber';
                    const tgtTxt = hasTarget ? tr(lang, 'alert.tpms.target', ' (Target {0})', fmtPressSpaced(target)) : '';
                    lowCorners[c] = true;
                    pushAlert({
                        id: 'tpms',
                        page: 'tpms',
                        priority: 90,
                        severity: sev,
                        corner: c,
                        label: c + ' ' + fmtPress(p),
                        hudText: sev === 'red' ? tr(lang, 'alert.tpms.hudCrit', 'Tire Pressure Critical') : tr(lang, 'alert.tpms.hudLow', 'Tire Pressure Low'),
                        title: sev === 'red' ? tr(lang, 'alert.tpms.titleCrit', 'TIRE FLAT - CRITICAL') : tr(lang, 'alert.tpms.titleLow', 'TIRE PRESSURE LOW'),
                        heroVal: fmtPressSpaced(p),
                        detail: tr(lang, 'alert.tpms.detail', '{0}: {1}{2}', cornerName[c], fmtPressSpaced(p), tgtTxt),
                        advice: sev === 'red' ? tr(lang, 'alert.tpms.adviceCrit', 'Stop safely & inspect tire') : tr(lang, 'alert.tpms.adviceLow', 'Inflate tire when safe'),
                    });
                }

                // Track 5-minute rolling baseline per corner for early slow-leak detection (>= 0.21 bar / ~3 psi drop)
                const hist = st._tpmsHist[c] || (st._tpmsHist[c] = []);
                while (hist.length && now - hist[0].t > 300000) hist.shift();
                if (!hist.length || now - hist[hist.length - 1].t >= 15000) {
                    hist.push({ t: now, p });
                }
                let peakP = p;
                for (let j = 0; j < hist.length; j++) {
                    if (hist[j].p > peakP) peakP = hist[j].p;
                }
                if (peakP - p >= 0.21) {
                    st._tpmsLeakStreak[c] = (st._tpmsLeakStreak[c] || 0) + 1;
                    if (st._tpmsLeakStreak[c] >= 2 && !lowCorners[c]) {
                        pushAlert({
                            id: 'tpms_leak',
                            page: 'tpms',
                            priority: 75,
                            severity: (peakP - p >= 0.35) ? 'red' : 'amber',
                            corner: c,
                            label: tr(lang, 'alert.leak.label', '{0} LEAK', c),
                            hudText: tr(lang, 'alert.leak.hud', 'Slow Tire Leak ({0})', c),
                            title: tr(lang, 'alert.leak.title', 'POSSIBLE TIRE LEAK'),
                            heroVal: fmtPressSpaced(p),
                            detail: tr(lang, 'alert.leak.detail', '{0} dropped {1} in <5 min', cornerName[c], fmtPressSpaced(peakP - p)),
                            advice: tr(lang, 'alert.leak.advice', 'Check tire for puncture soon'),
                        });
                    }
                } else {
                    st._tpmsLeakStreak[c] = 0;
                }
            }

            if (typeof tempC === 'number' && isFinite(tempC) && tempC >= 85) {
                const hotCrit = tempC >= 98;
                const maxTxt = (units && units.tempUnit === 'F') ? '185\u00B0F' : '85\u00B0C';
                pushAlert({
                    id: 'tpms_temp',
                    page: 'tpms',
                    priority: 82,
                    severity: hotCrit ? 'red' : 'amber',
                    corner: c,
                    label: c + ' ' + fmtTemp(tempC),
                    hudText: hotCrit ? tr(lang, 'alert.tpmsTemp.hudCrit', 'Tire Temp Critical') : tr(lang, 'alert.tpmsTemp.hudHigh', 'Tire Temp High'),
                    title: hotCrit ? tr(lang, 'alert.tpmsTemp.titleCrit', 'TIRE TEMP CRITICAL') : tr(lang, 'alert.tpmsTemp.titleHigh', 'TIRE TEMP HIGH'),
                    heroVal: fmtTemp(tempC),
                    detail: tr(lang, 'alert.tpmsTemp.detail', '{0}: {1} (Limit {2})', cornerName[c], fmtTemp(tempC), maxTxt),
                    advice: tr(lang, 'alert.tpmsTemp.advice', 'Reduce speed & let tire cool'),
                });
            }
        }

        // Axle L/R pressure imbalance (>= 0.28 bar / ~4.1 psi difference across same axle)
        const axles = [['FL', 'FR', 'front', 'Front'], ['RL', 'RR', 'rear', 'Rear']];
        for (let i = 0; i < axles.length; i++) {
            const cL = axles[i][0], cR = axles[i][1];
            if (lowCorners[cL] || lowCorners[cR]) continue;
            const axKey = axles[i][2], axDef = axles[i][3];
            const axName = tr(lang, 'axle.' + axKey, axDef);
            const pL = t.tpms[cL] && t.tpms[cL].pressureBar;
            const pR = t.tpms[cR] && t.tpms[cR].pressureBar;
            if (typeof pL === 'number' && typeof pR === 'number' && isFinite(pL) && isFinite(pR) &&
                pL > 0.5 && pR > 0.5 && Math.abs(pL - pR) >= 0.28) {
                const lowC = pL < pR ? cL : cR;
                const lowP = Math.min(pL, pR);
                const diff = Math.abs(pL - pR);
                pushAlert({
                    id: 'tpms_imbalance',
                    page: 'tpms',
                    priority: 65,
                    severity: 'amber',
                    corner: lowC,
                    label: lowC + ' ' + fmtPress(lowP),
                    hudText: tr(lang, 'alert.imbalance.hud', '{0} Tire Imbalance', axName),
                    title: tr(lang, 'alert.imbalance.title', 'AXLE PRESSURE IMBALANCE'),
                    heroVal: fmtPressSpaced(lowP),
                    detail: tr(lang, 'alert.imbalance.detail', '{0} is {1} below opposite side', cornerName[lowC], fmtPressSpaced(diff)),
                    advice: tr(lang, 'alert.imbalance.advice', 'Check both {0} tire pressures', axName.toLowerCase()),
                });
            }
        }
    }

    // 2. POWERTRAIN THERMALS DOMAIN (`thermals`): Gearbox, Engine Oil, Coolant, HV Battery, Cold-Oil RPM
    const thresh = resolveTempThresholds(s);
    const gbxWarnC = thresh.gearboxWarnC;
    const gbxCritC = gbxWarnC + 10;
    const oilAlertC = thresh.oilWarnC + 7;
    const oilCritC = thresh.oilWarnC + 14;
    const coolWarnC = thresh.coolantWarnC;
    const coolCritC = coolWarnC + 6;
    if (wantThermals) {
        const isBev = info.vehicleType === 'bev';
        if (!isBev && typeof t.gearboxOilC === 'number' && isFinite(t.gearboxOilC) && t.gearboxOilC >= gbxWarnC) {
            const gCrit = t.gearboxOilC >= gbxCritC;
            const limTxt = fmtTemp(gCrit ? gbxCritC : gbxWarnC);
            pushAlert({
                id: 'gbox',
                page: 'thermals',
                priority: 85,
                severity: gCrit ? 'red' : 'amber',
                label: tr(lang, 'alert.gbx.label', 'GBX {0}', fmtTemp(t.gearboxOilC)),
                hudText: gCrit ? tr(lang, 'alert.gbx.hudCrit', 'Gearbox Critical') : tr(lang, 'alert.gbx.hudHot', 'Gearbox Hot'),
                title: gCrit ? tr(lang, 'alert.gbx.titleCrit', 'GEARBOX TEMP CRITICAL') : tr(lang, 'alert.gbx.titleHot', 'GEARBOX OIL HOT'),
                heroVal: fmtTemp(t.gearboxOilC),
                detail: tr(lang, 'alert.gbx.detail', 'Transmission oil > {0}', limTxt),
                advice: gCrit ? tr(lang, 'alert.gbx.adviceCrit', 'Pull over safely & cool down') : tr(lang, 'alert.gbx.adviceHot', 'Reduce load & allow cooling'),
            });
        }

        if (!isBev && typeof t.oilTempC === 'number' && isFinite(t.oilTempC) && t.oilTempC >= oilAlertC) {
            const oCrit = t.oilTempC >= oilCritC;
            const limTxt = fmtTemp(oCrit ? oilCritC : oilAlertC);
            pushAlert({
                id: 'oil_temp',
                page: 'thermals',
                priority: 88,
                severity: oCrit ? 'red' : 'amber',
                label: tr(lang, 'alert.oil.label', 'OIL {0}', fmtTemp(t.oilTempC)),
                hudText: oCrit ? tr(lang, 'alert.oil.hudCrit', 'Engine Oil Critical') : tr(lang, 'alert.oil.hudHot', 'Engine Oil Hot'),
                title: oCrit ? tr(lang, 'alert.oil.titleCrit', 'ENGINE OIL CRITICAL') : tr(lang, 'alert.oil.titleHot', 'ENGINE OIL HOT'),
                heroVal: fmtTemp(t.oilTempC),
                detail: tr(lang, 'alert.oil.detail', 'Engine oil temperature > {0}', limTxt),
                advice: oCrit ? tr(lang, 'alert.oil.adviceCrit', 'Ease off immediately & cool engine') : tr(lang, 'alert.oil.adviceHot', 'Reduce engine load to cool oil'),
            });
        }

        if (!isBev && typeof t.coolantTempC === 'number' && isFinite(t.coolantTempC) && t.coolantTempC >= coolWarnC) {
            const cCrit = t.coolantTempC >= coolCritC;
            const limTxt = fmtTemp(cCrit ? coolCritC : coolWarnC);
            pushAlert({
                id: 'coolant_temp',
                page: 'thermals',
                priority: 92,
                severity: cCrit ? 'red' : 'amber',
                label: tr(lang, 'alert.coolant.label', 'COOL {0}', fmtTemp(t.coolantTempC)),
                hudText: cCrit ? tr(lang, 'alert.coolant.hudCrit', 'Coolant Critical') : tr(lang, 'alert.coolant.hudHot', 'Coolant Temp High'),
                title: cCrit ? tr(lang, 'alert.coolant.titleCrit', 'COOLANT OVERHEAT') : tr(lang, 'alert.coolant.titleHot', 'COOLANT TEMP HIGH'),
                heroVal: fmtTemp(t.coolantTempC),
                detail: tr(lang, 'alert.coolant.detail', 'Engine coolant > {0}', limTxt),
                advice: cCrit ? tr(lang, 'alert.coolant.adviceCrit', 'Stop safely & shut off engine') : tr(lang, 'alert.coolant.adviceHot', 'Avoid heavy load & watch temp'),
            });
        }

        if (info.vehicleType !== 'ice' && typeof t.battTempC === 'number' && isFinite(t.battTempC)) {
            if (t.battTempC >= 42) {
                const hvCrit = t.battTempC >= 48;
                const limTxt = (units && units.tempUnit === 'F') ? (hvCrit ? '118\u00B0F' : '108\u00B0F') : (hvCrit ? '48\u00B0C' : '42\u00B0C');
                pushAlert({
                    id: 'hv_temp',
                    page: 'thermals',
                    priority: 78,
                    severity: hvCrit ? 'red' : 'amber',
                    label: tr(lang, 'alert.hvTemp.label', 'HV {0}', fmtTemp(t.battTempC)),
                    hudText: hvCrit ? tr(lang, 'alert.hvTemp.hudCrit', 'HV Battery Critical') : tr(lang, 'alert.hvTemp.hudHot', 'HV Battery Hot'),
                    title: hvCrit ? tr(lang, 'alert.hvTemp.titleCrit', 'HV BATTERY OVER-TEMP') : tr(lang, 'alert.hvTemp.titleHot', 'HV BATTERY HOT'),
                    heroVal: fmtTemp(t.battTempC),
                    detail: tr(lang, 'alert.hvTemp.detailOver', 'HV pack temperature > {0}', limTxt),
                    advice: tr(lang, 'alert.hvTemp.adviceOver', 'EV power & regen may be reduced'),
                });
            } else if (t.battTempC <= 0 && t.battTempC > -45) {
                const limTxt = (units && units.tempUnit === 'F') ? '32\u00B0F' : '0\u00B0C';
                pushAlert({
                    id: 'hv_temp',
                    page: 'thermals',
                    priority: 60,
                    severity: 'amber',
                    label: tr(lang, 'alert.hvTemp.label', 'HV {0}', fmtTemp(t.battTempC)),
                    hudText: tr(lang, 'alert.hvTemp.hudCold', 'HV Battery Cold'),
                    title: tr(lang, 'alert.hvTemp.titleCold', 'HV BATTERY COLD'),
                    heroVal: fmtTemp(t.battTempC),
                    detail: tr(lang, 'alert.hvTemp.detailCold', 'HV pack below {0}', limTxt),
                    advice: tr(lang, 'alert.hvTemp.adviceCold', 'EV power & regen temporarily limited'),
                });
            }
        }
    }

    if (wantColdRpm && info.mode === 'gas_cold' && info.coldCeilingRpm &&
        typeof t.rpm === 'number' && isFinite(t.rpm) && t.rpm >= info.coldCeilingRpm) {
        if (!st._coldRpmSince) st._coldRpmSince = now;
        if (now - st._coldRpmSince >= 2000) {
            pushAlert({
                id: 'cold_rpm',
                page: 'thermals',
                priority: 55,
                severity: 'amber',
                label: tr(lang, 'alert.coldRpm.label', '{0} RPM', Math.round(t.rpm)),
                hudText: tr(lang, 'alert.coldRpm.hud', 'Cold Oil - Ease RPM'),
                title: tr(lang, 'alert.coldRpm.title', 'COLD ENGINE RPM HIGH'),
                heroVal: Math.round(t.rpm) + ' RPM',
                detail: tr(lang, 'alert.coldRpm.detail', 'Oil {0} (Limit {1} RPM)', fmtTemp(t.oilTempC), Math.round(info.coldCeilingRpm)),
                advice: tr(lang, 'alert.coldRpm.advice', 'Keep revs gentle until oil warms'),
            });
        }
    } else {
        st._coldRpmSince = 0;
    }

    // 3. ELECTRICAL & 12V DOMAIN (`electrical`): 12V SoC, 12V Voltage, Driving Charging-System Drop, Plug-In Fault
    if (wantElectrical) {
        if (typeof t.soc12 === 'number' && isFinite(t.soc12) && t.soc12 >= 0 && t.soc12 < 55) {
            if (!st._soc12LowSince) st._soc12LowSince = now;
            if (now - st._soc12LowSince >= 5000) {
                const sCrit = t.soc12 < 40;
                pushAlert({
                    id: 'soc12',
                    page: 'electrical',
                    priority: 80,
                    severity: sCrit ? 'red' : 'amber',
                    label: '12V ' + Math.round(t.soc12) + '%',
                    hudText: sCrit ? tr(lang, 'alert.soc12.hudCrit', '12V Battery Critical') : tr(lang, 'alert.soc12.hudLow', '12V Battery Low'),
                    title: sCrit ? tr(lang, 'alert.soc12.titleCrit', '12V BATTERY CRITICAL') : tr(lang, 'alert.soc12.titleLow', '12V BATTERY LOW'),
                    heroVal: Math.round(t.soc12) + '%',
                    detail: tr(lang, 'alert.soc12.detail', '12V Aux State of Charge < {0}', sCrit ? '40%' : '55%'),
                    advice: tr(lang, 'alert.soc12.advice', 'Drive or charge to replenish 12V'),
                });
            }
        } else {
            st._soc12LowSince = 0;
        }

        if (typeof t.v12 === 'number' && isFinite(t.v12) && t.v12 > 5 && t.v12 < 12.1) {
            if (!st._v12LowSince) st._v12LowSince = now;
            if (now - st._v12LowSince >= 5000) {
                const vCrit = t.v12 < 11.7;
                pushAlert({
                    id: 'v12',
                    page: 'electrical',
                    priority: 86,
                    severity: vCrit ? 'red' : 'amber',
                    label: '12V ' + t.v12.toFixed(1) + 'V',
                    hudText: vCrit ? tr(lang, 'alert.v12.hudCrit', '12V Battery Critical') : tr(lang, 'alert.v12.hudLow', '12V Battery Low'),
                    title: vCrit ? tr(lang, 'alert.v12.titleCrit', '12V VOLTAGE CRITICAL') : tr(lang, 'alert.v12.titleLow', '12V BATTERY LOW'),
                    heroVal: t.v12.toFixed(1) + ' V',
                    detail: tr(lang, 'alert.v12.detail', '12V Aux Voltage < {0}', vCrit ? '11.7 V' : '12.1 V'),
                    advice: vCrit ? tr(lang, 'alert.v12.adviceCrit', 'Check charging system / battery') : tr(lang, 'alert.v12.adviceLow', 'Drive or charge to replenish 12V'),
                });
            }
        } else {
            st._v12LowSince = 0;
        }

        // Sustained 12V < 12.6V while driving in D (>= 10 km/h) -> alternator / PHEV DC-DC not charging
        const speedKmh = (typeof t.speedKmh === 'number' && isFinite(t.speedKmh)) ? t.speedKmh : 0;
        if (t.stage === 'D' && speedKmh >= 10 && typeof t.v12 === 'number' && isFinite(t.v12) && t.v12 >= 12.1 && t.v12 < 12.6) {
            if (!st._v12ChgLowSince) st._v12ChgLowSince = now;
            if (now - st._v12ChgLowSince >= 10000) {
                pushAlert({
                    id: 'v12_chg',
                    page: 'electrical',
                    priority: 70,
                    severity: 'amber',
                    label: '12V ' + t.v12.toFixed(1) + 'V',
                    hudText: tr(lang, 'alert.v12Chg.hud', '12V Not Charging'),
                    title: tr(lang, 'alert.v12Chg.title', '12V NOT CHARGING'),
                    heroVal: t.v12.toFixed(1) + ' V',
                    detail: tr(lang, 'alert.v12Chg.detail', 'Voltage < 12.6 V while driving'),
                    advice: tr(lang, 'alert.v12Chg.advice', 'Check 12V DC-DC / alternator output'),
                });
            }
        } else {
            st._v12ChgLowSince = 0;
        }

        // Plug-In Charging Fault (already decoded passive signal; PHEV / BEV only)
        if (info.vehicleType !== 'ice' && t.charging && t.charging.plugConnected && t.charging.lscStatus === 'error') {
            pushAlert({
                id: 'chg_fault',
                page: 'electrical',
                priority: 76,
                severity: 'amber',
                label: tr(lang, 'alert.chgFault.label', 'CHG FAULT'),
                hudText: tr(lang, 'alert.chgFault.hud', 'Charging Interrupted'),
                title: tr(lang, 'alert.chgFault.title', 'CHARGING FAULT'),
                heroVal: tr(lang, 'ov.elec.fault', 'FAULT').toUpperCase(),
                detail: tr(lang, 'alert.chgFault.detail', 'Plug-in charger reported an error'),
                advice: tr(lang, 'alert.chgFault.advice', 'Check EVSE cable & power outlet'),
            });
        }
    }

    // 4. BRAKE THERMAL LOAD DOMAIN (`brakes`): 100% locally derived from hydraulic frictionKw
    if (wantBrakes && typeof info.brakeHeatPct === 'number' && isFinite(info.brakeHeatPct)) {
        const hp = info.brakeHeatPct;
        if (hp >= 65) st._brakeHeatActive = true;
        else if (hp < 52) st._brakeHeatActive = false;
        if (st._brakeHeatActive) {
            const bCrit = hp >= 85;
            pushAlert({
                id: 'brake_heat',
                page: 'brakes',
                priority: 89,
                severity: bCrit ? 'red' : 'amber',
                label: tr(lang, 'alert.brake.label', 'BRK {0}%', hp),
                hudText: bCrit ? tr(lang, 'alert.brake.hudCrit', 'Brakes Hot - Downshift') : tr(lang, 'alert.brake.hudHigh', 'Brake Heat Rising'),
                title: bCrit ? tr(lang, 'alert.brake.titleCrit', 'BRAKES HOT') : tr(lang, 'alert.brake.titleHigh', 'BRAKE HEAT HIGH'),
                heroVal: hp + '%',
                detail: tr(lang, 'alert.brake.detail', 'Estimated rotor heat > {0}', bCrit ? '85%' : '65%'),
                advice: tr(lang, 'alert.brake.advice', 'Use lower gear / coast to cool'),
            });
        }
    }

    const pageOrder = { tpms: 0, brakes: 1, thermals: 2, electrical: 3 };
    const alerts = allAlerts.slice();
    alerts.sort((a, b) => {
        const sa = a.severity === 'red' ? 1 : 0;
        const sb = b.severity === 'red' ? 1 : 0;
        if (sb !== sa) return sb - sa;
        const poA = pageOrder[a.page] !== undefined ? pageOrder[a.page] : 9;
        const poB = pageOrder[b.page] !== undefined ? pageOrder[b.page] : 9;
        if (poA !== poB) return poA - poB;
        const pa = typeof a.priority === 'number' ? a.priority : 0;
        const pb = typeof b.priority === 'number' ? b.priority : 0;
        return pb - pa;
    });

    return { alerts, alertsByPage };
}

function detectAnomaly(telemetry, units, state, nowMs) {
    return detectAnomalies(telemetry, {}, units, state, nowMs).alerts[0] || null;
}

class VehicleProfile {
    constructor(opts) {
        const o = opts || {};
        this.cachePath = typeof o.cachePath === 'string' && o.cachePath ? o.cachePath : null;
        this.log = o.log || null;
        this.reset();
        this._loadCache();
    }

    reset() {
        this.detectedType = null; // null until latched at startup ('phev' | 'ice' | 'bev')
        this.detectedSource = 'default'; // 'override' | 'spec' | 'chassis' | 'capabilities' | 'cache' | 'default'
        this.latched = false;
        this.chassis = null;
        this.gearboxType = null;
        this.manualGearbox = false;
        this.detectedHasHud = null; // null until definitively observed (true | false)
        this.hudDetectSource = 'default';
        this.cachedIdentity = null;
        this._startupWindowStartMs = 0;
        this._seenEv = false;
        this._seenFuelTank = false;
        this._seenNoFuelTank = false;
        this.engineOn = false;
        this.engineOffSince = 0;
        this._alertState = createAlertState();
    }

    _loadCache() {
        if (!this.cachePath) return;
        try {
            if (!fs.existsSync(this.cachePath)) return;
            const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
            const vt = normalizeVehicleType(raw && raw.vehicleType);
            const cachedHud = (raw && typeof raw.hasHud === 'boolean') ? raw.hasHud : null;
            if (!vt && cachedHud === null) return;
            this.cachedIdentity = {
                vehicleType: vt,
                chassis: typeof raw.chassis === 'string' && raw.chassis ? raw.chassis : null,
                gearboxType: typeof raw.gearboxType === 'string' && raw.gearboxType ? raw.gearboxType : null,
                manualGearbox: Boolean(raw.manualGearbox),
                hasHud: cachedHud,
            };
            this.chassis = this.cachedIdentity.chassis;
            this.gearboxType = this.cachedIdentity.gearboxType;
            this.manualGearbox = this.cachedIdentity.manualGearbox;
            if (cachedHud !== null) {
                this.detectedHasHud = cachedHud;
                this.hudDetectSource = 'cache';
            }
        } catch (e) { /* ignore malformed cache */ }
    }

    _saveCache() {
        const vtToSave = this.detectedType || (this.cachedIdentity && this.cachedIdentity.vehicleType) || null;
        const hudToSave = typeof this.detectedHasHud === 'boolean'
            ? this.detectedHasHud
            : (this.cachedIdentity && typeof this.cachedIdentity.hasHud === 'boolean' ? this.cachedIdentity.hasHud : null);
        if (!this.cachePath || (!vtToSave && hudToSave === null)) return;
        const payload = {
            vehicleType: vtToSave,
            chassis: this.chassis || null,
            gearboxType: this.gearboxType || null,
            manualGearbox: Boolean(this.manualGearbox),
            hasHud: hudToSave,
            source: this.detectedSource || 'spec',
        };
        if (this.cachedIdentity &&
            this.cachedIdentity.vehicleType === payload.vehicleType &&
            this.cachedIdentity.chassis === payload.chassis &&
            this.cachedIdentity.gearboxType === payload.gearboxType &&
            this.cachedIdentity.manualGearbox === payload.manualGearbox &&
            this.cachedIdentity.hasHud === payload.hasHud) {
            return;
        }
        this.cachedIdentity = {
            vehicleType: payload.vehicleType,
            chassis: payload.chassis,
            gearboxType: payload.gearboxType,
            manualGearbox: payload.manualGearbox,
            hasHud: payload.hasHud,
        };
        try {
            const dir = path.dirname(this.cachePath);
            if (!fs.existsSync(dir)) {
                const parts = path.resolve(dir).split(path.sep);
                let cur = parts[0] === '' ? path.sep : parts[0];
                for (let i = 1; i < parts.length; i++) {
                    cur = path.join(cur, parts[i]);
                    if (!fs.existsSync(cur)) {
                        try { fs.mkdirSync(cur); } catch (mkErr) { /* already exists or parent unready */ }
                    }
                }
            }
            fs.writeFileSync(this.cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        } catch (e) {
            if (this.log && typeof this.log.warn === 'function') {
                this.log.warn('vehicle_profile cache save failed: ' + (e.message || e));
            }
        }
    }

    _latchIdentity(vehicleType, source) {
        this.detectedType = vehicleType;
        this.detectedSource = source;
        this.latched = true;
        this._saveCache();
    }

    evaluate(telemetry, settings, units, nowMs, langArg) {
        const t = telemetry || {};
        const s = settings || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const lang = normalizeActiveLang(langArg);

        // 1. Static vehicle identity ('auto' | 'phev' | 'ice' | 'bev') — one-shot startup latch, never live RPM
        const manualPref = normalizeVehicleType(s.vehicle);
        const spec = (t.vehicleSpec && typeof t.vehicleSpec === 'object') ? t.vehicleSpec : null;
        if (spec && !t.demo) {
            if (typeof spec.chassis === 'string' && spec.chassis) this.chassis = spec.chassis;
            if (typeof spec.gearboxType === 'string' && spec.gearboxType) {
                this.gearboxType = spec.gearboxType;
                this.manualGearbox = spec.gearboxType === 'manual';
            }
        }

        let vehicleType;
        let detectionSource = this.detectedSource;
        let activeChassis = this.chassis;
        let activeManualGearbox = this.manualGearbox;

        if (manualPref) {
            vehicleType = manualPref;
            detectionSource = 'override';
            if (t.demo && spec) {
                activeChassis = spec.chassis || activeChassis;
                activeManualGearbox = spec.gearboxType === 'manual';
            }
        } else if (t.demo) {
            const demoType = normalizeVehicleType(t.demoVehicleType) ||
                classifyVehicleSpec(spec).vehicleType ||
                ((t.hasEv === true || t.soc != null || t.erangeKm != null || t.smeAnswered)
                    ? ((t.hasFuelTank === false || (t.frangeKm == null && t.oilTempC == null && t.coolantTempC == null)) ? 'bev' : 'phev')
                    : 'ice');
            vehicleType = demoType;
            detectionSource = 'demo';
            activeChassis = (spec && spec.chassis) ? spec.chassis : null;
            activeManualGearbox = Boolean(spec && spec.gearboxType === 'manual');
        } else if (this.latched && this.detectedType) {
            vehicleType = this.detectedType;
            detectionSource = this.detectedSource;
        } else {
            // Tier 1: BMW static factory build spec (Vehicle2.statusVehiclePartType) or single-powertrain ID7 chassis
            const specRes = classifyVehicleSpec(spec);
            if (specRes.vehicleType) {
                this._latchIdentity(specRes.vehicleType, specRes.source);
                vehicleType = this.detectedType;
                detectionSource = this.detectedSource;
            } else {
                // Tier 2: Static startup capability presence ONLY (hasEv + hasFuelTank; never live RPM or engine temps)
                const hasEvNow = t.hasEv === true ||
                    (t.soc !== null && t.soc !== undefined) ||
                    (t.erangeKm !== null && t.erangeKm !== undefined) ||
                    (t.hvMaxCapacity !== null && t.hvMaxCapacity !== undefined) ||
                    (t.hvKw !== null && t.hvKw !== undefined) ||
                    (t.battTempC !== null && t.battTempC !== undefined) ||
                    Boolean(t.smeAnswered);
                const hasFuelNow = t.hasFuelTank === true ||
                    (typeof t.frangeKm === 'number' && isFinite(t.frangeKm)) ||
                    (typeof t.fuelTankLevel === 'number' && isFinite(t.fuelTankLevel));
                if (hasEvNow) this._seenEv = true;
                if (hasFuelNow) {
                    this._seenFuelTank = true;
                    this._seenNoFuelTank = false;
                } else if (t.hasFuelTank === false && !this._seenFuelTank) {
                    this._seenNoFuelTank = true;
                }

                if (this._seenEv && this._seenFuelTank) {
                    this._latchIdentity('phev', 'capabilities');
                    vehicleType = 'phev';
                    detectionSource = 'capabilities';
                } else if (this._seenEv && this._seenNoFuelTank) {
                    this._latchIdentity('bev', 'capabilities');
                    vehicleType = 'bev';
                    detectionSource = 'capabilities';
                } else if (this._seenFuelTank && !this._seenEv) {
                    if (!this._startupWindowStartMs) this._startupWindowStartMs = now;
                    if (now - this._startupWindowStartMs >= STARTUP_CAPABILITY_WINDOW_MS) {
                        this._latchIdentity('ice', 'capabilities');
                        vehicleType = 'ice';
                        detectionSource = 'capabilities';
                    } else if (this.cachedIdentity && this.cachedIdentity.vehicleType) {
                        vehicleType = this.cachedIdentity.vehicleType;
                        detectionSource = 'cache';
                    } else {
                        vehicleType = 'ice';
                        detectionSource = 'capabilities';
                    }
                } else if (this._seenEv) {
                    if (this.cachedIdentity && this.cachedIdentity.vehicleType) {
                        vehicleType = this.cachedIdentity.vehicleType;
                        detectionSource = 'cache';
                    } else {
                        vehicleType = 'phev';
                        detectionSource = 'capabilities';
                    }
                } else if (this.cachedIdentity && this.cachedIdentity.vehicleType) {
                    vehicleType = this.cachedIdentity.vehicleType;
                    detectionSource = 'cache';
                } else {
                    vehicleType = 'phev';
                    detectionSource = 'default';
                }
            }
        }

        // 2. Operating mode: static for BEV (always EV) & ICE (always gas); dynamic EV/Gas hysteresis ONLY for PHEV
        const rpm = typeof t.rpm === 'number' && isFinite(t.rpm) ? t.rpm : 0;
        if (vehicleType === 'bev') {
            this.engineOn = false;
            this.engineOffSince = 0;
        } else if (vehicleType === 'ice') {
            // On pure ICE cars, start/stop at lights still keeps ICE powertrain view active
            this.engineOn = true;
            this.engineOffSince = 0;
        } else {
            if (rpm >= 450) {
                this.engineOn = true;
                this.engineOffSince = 0;
            } else if (rpm < 250) {
                if (this.engineOn) {
                    if (!this.engineOffSince) this.engineOffSince = now;
                    if (now - this.engineOffSince >= 1500) {
                        this.engineOn = false;
                    }
                }
            } else {
                // 250..449 rpm cranking/spool-down band resets off timer
                this.engineOffSince = 0;
            }
        }

        // 3. Operating mode: 'ev_drive' | 'ev_regen' | 'gas_cold' | 'gas_warm'
        const coldOilC = typeof s.coldOilC === 'number' && isFinite(s.coldOilC) ? s.coldOilC : 75;
        const oilTempC = typeof t.oilTempC === 'number' && isFinite(t.oilTempC) ? t.oilTempC : null;
        const coolantTempC = typeof t.coolantTempC === 'number' && isFinite(t.coolantTempC) ? t.coolantTempC : null;
        const hvKw = typeof t.hvKw === 'number' && isFinite(t.hvKw) ? t.hvKw : null;
        const speedKmh = typeof t.speedKmh === 'number' && isFinite(t.speedKmh) ? t.speedKmh : 0;

        let mode;
        if (vehicleType === 'bev' || (vehicleType === 'phev' && !this.engineOn)) {
            mode = (hvKw !== null && hvKw <= -1.5 && speedKmh > 2) ? 'ev_regen' : 'ev_drive';
        } else {
            const refTempC = oilTempC !== null ? oilTempC : (coolantTempC !== null ? coolantTempC + 5 : null);
            const isCold = refTempC !== null && refTempC < coldOilC;
            mode = isCold ? 'gas_cold' : 'gas_warm';
        }

        const coldCeilingRpm = (mode === 'gas_cold' && oilTempC !== null)
            ? coldRevCeilingRpm(oilTempC, coldOilC) : null;

        const brakeHeatPct = updateBrakeHeat(t, this._alertState, now);
        const det = detectAnomalies(t, s, units, this._alertState, now, {
            vehicleType,
            mode,
            coldCeilingRpm,
            brakeHeatPct,
            lang,
        });

        // 1b. Physical Head-Up Display hardware detection (cached in vehicle_profile.json; Force HUD always overrides)
        if (!t.demo && typeof t.hudDetected === 'boolean') {
            if (t.hudDetected === true && this.detectedHasHud !== true) {
                this.detectedHasHud = true;
                this.hudDetectSource = t.hudDetectSource || 'kombi';
                this._saveCache();
            } else if (t.hudDetected === false && this.detectedHasHud !== true) {
                const changed = this.detectedHasHud !== false;
                this.detectedHasHud = false;
                this.hudDetectSource = t.hudDetectSource || 'kombi';
                if (changed) this._saveCache();
            }
        }
        const detectedHasHud = t.demo ? true : this.detectedHasHud;
        const forceHud = s.forceHud === true;
        const hasHud = forceHud ? true : (detectedHasHud !== false);
        const hudDetectSource = forceHud ? 'override' : (t.demo ? 'demo' : this.hudDetectSource);

        return {
            vehicleType,
            detectedType: this.detectedType || (this.cachedIdentity && this.cachedIdentity.vehicleType) || null,
            detectionSource,
            latched: Boolean(this.latched),
            chassis: activeChassis,
            gearboxType: this.gearboxType,
            manualGearbox: Boolean(activeManualGearbox),
            hasHud,
            detectedHasHud,
            hudDetectSource,
            engineOn: this.engineOn,
            mode,
            isEv: mode === 'ev_drive' || mode === 'ev_regen',
            isCold: mode === 'gas_cold',
            coldCeilingRpm,
            brakeHeatPct,
            alert: det.alerts[0] || null,
            alerts: det.alerts,
            alertsByPage: det.alertsByPage,
        };
    }
}

module.exports = {
    VehicleProfile,
    BEV_ONLY_CHASSIS,
    ICE_ONLY_CHASSIS,
    MULTI_POWERTRAIN_CHASSIS,
    STARTUP_CAPABILITY_WINDOW_MS,
    classifyVehicleSpec,
    normalizeVehicleType,
    coldRevCeilingRpm,
    resolveTempThresholds,
    domainPageOfAlert,
    createAlertState,
    updateBrakeHeat,
    detectAnomalies,
    detectAnomaly,
};
