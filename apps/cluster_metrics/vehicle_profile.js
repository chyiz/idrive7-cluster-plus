'use strict';
/**
 * vehicle_profile.js - Auto PHEV vs ICE detection, EV/Regen/Gas-Cold/Gas-Warm powertrain
 * state machine with engine-off hysteresis, cold-oil RPM ceiling, and multi-domain Tier-1
 * zero-cost smart anomaly alerts (Tires, Powertrain Thermals, Electrical & 12V, Brake Heat).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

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

function detectAnomalies(telemetry, settings, units, state, nowMs, ctxInfo) {
    const t = telemetry || {};
    const s = settings || {};
    const st = state || createAlertState();
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const info = ctxInfo || {};

    // Legacy compatibility: if smartAlerts was explicitly false and no per-category flag is true, mute all
    const anyExplicitCat = s.alertTires === true || s.alertThermals === true ||
        s.alertElectrical === true || s.alertBrakes === true || s.alertColdRpm === true;
    if (s.smartAlerts === false && !anyExplicitCat) {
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
    const cornerName = { FL: 'Front Left', FR: 'Front Right', RL: 'Rear Left', RR: 'Rear Right' };
    const alertsByPage = {};

    // 1. TIRES DOMAIN (`tpms`): under-pressure, hot tire, slow leak, axle imbalance
    if (wantTires && t.tpms && typeof t.tpms === 'object') {
        const corners = ['FL', 'FR', 'RL', 'RR'];
        let worstTpms = null;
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
                    const tgtTxt = hasTarget ? (' (Target ' + fmtPressSpaced(target) + ')') : '';
                    worstTpms = pickHigherAlert(worstTpms, {
                        id: 'tpms',
                        page: 'tpms',
                        priority: 90,
                        severity: sev,
                        corner: c,
                        label: c + ' ' + fmtPress(p),
                        hudText: sev === 'red' ? 'Tire Pressure Critical' : 'Tire Pressure Low',
                        title: sev === 'red' ? 'TIRE FLAT - CRITICAL' : 'TIRE PRESSURE LOW',
                        heroVal: fmtPressSpaced(p),
                        detail: cornerName[c] + ': ' + fmtPressSpaced(p) + tgtTxt,
                        advice: sev === 'red' ? 'Stop safely & inspect tire' : 'Inflate tire when safe',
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
                    if (st._tpmsLeakStreak[c] >= 2) {
                        worstTpms = pickHigherAlert(worstTpms, {
                            id: 'tpms_leak',
                            page: 'tpms',
                            priority: 75,
                            severity: (peakP - p >= 0.35) ? 'red' : 'amber',
                            corner: c,
                            label: c + ' LEAK',
                            hudText: 'Slow Tire Leak (' + c + ')',
                            title: 'POSSIBLE TIRE LEAK',
                            heroVal: fmtPressSpaced(p),
                            detail: cornerName[c] + ' dropped ' + fmtPressSpaced(peakP - p) + ' in <5 min',
                            advice: 'Check tire for puncture soon',
                        });
                    }
                } else {
                    st._tpmsLeakStreak[c] = 0;
                }
            }

            if (typeof tempC === 'number' && isFinite(tempC) && tempC >= 85) {
                const hotCrit = tempC >= 98;
                const maxTxt = (units && units.tempUnit === 'F') ? '185\u00B0F' : '85\u00B0C';
                worstTpms = pickHigherAlert(worstTpms, {
                    id: 'tpms_temp',
                    page: 'tpms',
                    priority: 82,
                    severity: hotCrit ? 'red' : 'amber',
                    corner: c,
                    label: c + ' ' + fmtTemp(tempC),
                    hudText: hotCrit ? 'Tire Temp Critical' : 'Tire Temp High',
                    title: hotCrit ? 'TIRE TEMP CRITICAL' : 'TIRE TEMP HIGH',
                    heroVal: fmtTemp(tempC),
                    detail: cornerName[c] + ': ' + fmtTemp(tempC) + ' (Limit ' + maxTxt + ')',
                    advice: 'Reduce speed & let tire cool',
                });
            }
        }

        // Axle L/R pressure imbalance (>= 0.28 bar / ~4.1 psi difference across same axle)
        const axles = [['FL', 'FR', 'Front'], ['RL', 'RR', 'Rear']];
        for (let i = 0; i < axles.length; i++) {
            const cL = axles[i][0], cR = axles[i][1], axName = axles[i][2];
            const pL = t.tpms[cL] && t.tpms[cL].pressureBar;
            const pR = t.tpms[cR] && t.tpms[cR].pressureBar;
            if (typeof pL === 'number' && typeof pR === 'number' && isFinite(pL) && isFinite(pR) &&
                pL > 0.5 && pR > 0.5 && Math.abs(pL - pR) >= 0.28) {
                const lowC = pL < pR ? cL : cR;
                const lowP = Math.min(pL, pR);
                const diff = Math.abs(pL - pR);
                worstTpms = pickHigherAlert(worstTpms, {
                    id: 'tpms_imbalance',
                    page: 'tpms',
                    priority: 65,
                    severity: 'amber',
                    corner: lowC,
                    label: lowC + ' ' + fmtPress(lowP),
                    hudText: axName + ' Tire Imbalance',
                    title: 'AXLE PRESSURE IMBALANCE',
                    heroVal: fmtPressSpaced(lowP),
                    detail: cornerName[lowC] + ' is ' + fmtPressSpaced(diff) + ' below opposite side',
                    advice: 'Check both ' + axName.toLowerCase() + ' tire pressures',
                });
            }
        }

        if (worstTpms) alertsByPage.tpms = worstTpms;
    }

    // 2. POWERTRAIN THERMALS DOMAIN (`thermals`): Gearbox, Engine Oil, Coolant, HV Battery, Cold-Oil RPM
    let worstTherm = null;
    if (wantThermals) {
        if (typeof t.gearboxOilC === 'number' && isFinite(t.gearboxOilC) && t.gearboxOilC >= 105) {
            const gCrit = t.gearboxOilC >= 115;
            const limTxt = (units && units.tempUnit === 'F') ? (gCrit ? '239\u00B0F' : '221\u00B0F') : (gCrit ? '115\u00B0C' : '105\u00B0C');
            worstTherm = pickHigherAlert(worstTherm, {
                id: 'gbox',
                page: 'thermals',
                priority: 85,
                severity: gCrit ? 'red' : 'amber',
                label: 'GBX ' + fmtTemp(t.gearboxOilC),
                hudText: gCrit ? 'Gearbox Critical' : 'Gearbox Hot',
                title: gCrit ? 'GEARBOX TEMP CRITICAL' : 'GEARBOX OIL HOT',
                heroVal: fmtTemp(t.gearboxOilC),
                detail: 'Transmission oil > ' + limTxt,
                advice: gCrit ? 'Pull over safely & cool down' : 'Reduce load & allow cooling',
            });
        }

        if (typeof t.oilTempC === 'number' && isFinite(t.oilTempC) && t.oilTempC >= 125) {
            const oCrit = t.oilTempC >= 132;
            const limTxt = (units && units.tempUnit === 'F') ? (oCrit ? '270\u00B0F' : '257\u00B0F') : (oCrit ? '132\u00B0C' : '125\u00B0C');
            worstTherm = pickHigherAlert(worstTherm, {
                id: 'oil_temp',
                page: 'thermals',
                priority: 88,
                severity: oCrit ? 'red' : 'amber',
                label: 'OIL ' + fmtTemp(t.oilTempC),
                hudText: oCrit ? 'Engine Oil Critical' : 'Engine Oil Hot',
                title: oCrit ? 'ENGINE OIL CRITICAL' : 'ENGINE OIL HOT',
                heroVal: fmtTemp(t.oilTempC),
                detail: 'Engine oil temperature > ' + limTxt,
                advice: oCrit ? 'Ease off immediately & cool engine' : 'Reduce engine load to cool oil',
            });
        }

        if (typeof t.coolantTempC === 'number' && isFinite(t.coolantTempC) && t.coolantTempC >= 108) {
            const cCrit = t.coolantTempC >= 114;
            const limTxt = (units && units.tempUnit === 'F') ? (cCrit ? '237\u00B0F' : '226\u00B0F') : (cCrit ? '114\u00B0C' : '108\u00B0C');
            worstTherm = pickHigherAlert(worstTherm, {
                id: 'coolant_temp',
                page: 'thermals',
                priority: 92,
                severity: cCrit ? 'red' : 'amber',
                label: 'COOL ' + fmtTemp(t.coolantTempC),
                hudText: cCrit ? 'Coolant Critical' : 'Coolant Temp High',
                title: cCrit ? 'COOLANT OVERHEAT' : 'COOLANT TEMP HIGH',
                heroVal: fmtTemp(t.coolantTempC),
                detail: 'Engine coolant > ' + limTxt,
                advice: cCrit ? 'Stop safely & shut off engine' : 'Avoid heavy load & watch temp',
            });
        }

        if (info.vehicleType !== 'ice' && typeof t.battTempC === 'number' && isFinite(t.battTempC)) {
            if (t.battTempC >= 42) {
                const hvCrit = t.battTempC >= 48;
                const limTxt = (units && units.tempUnit === 'F') ? (hvCrit ? '118\u00B0F' : '108\u00B0F') : (hvCrit ? '48\u00B0C' : '42\u00B0C');
                worstTherm = pickHigherAlert(worstTherm, {
                    id: 'hv_temp',
                    page: 'thermals',
                    priority: 78,
                    severity: hvCrit ? 'red' : 'amber',
                    label: 'HV ' + fmtTemp(t.battTempC),
                    hudText: hvCrit ? 'HV Battery Critical' : 'HV Battery Hot',
                    title: hvCrit ? 'HV BATTERY OVER-TEMP' : 'HV BATTERY HOT',
                    heroVal: fmtTemp(t.battTempC),
                    detail: 'HV pack temperature > ' + limTxt,
                    advice: 'EV power & regen may be reduced',
                });
            } else if (t.battTempC <= 0 && t.battTempC > -45) {
                const limTxt = (units && units.tempUnit === 'F') ? '32\u00B0F' : '0\u00B0C';
                worstTherm = pickHigherAlert(worstTherm, {
                    id: 'hv_temp',
                    page: 'thermals',
                    priority: 60,
                    severity: 'amber',
                    label: 'HV ' + fmtTemp(t.battTempC),
                    hudText: 'HV Battery Cold',
                    title: 'HV BATTERY COLD',
                    heroVal: fmtTemp(t.battTempC),
                    detail: 'HV pack below ' + limTxt,
                    advice: 'EV power & regen temporarily limited',
                });
            }
        }
    }

    if (wantColdRpm && info.mode === 'gas_cold' && info.coldCeilingRpm &&
        typeof t.rpm === 'number' && isFinite(t.rpm) && t.rpm >= info.coldCeilingRpm) {
        if (!st._coldRpmSince) st._coldRpmSince = now;
        if (now - st._coldRpmSince >= 2000) {
            worstTherm = pickHigherAlert(worstTherm, {
                id: 'cold_rpm',
                page: 'thermals',
                priority: 55,
                severity: 'amber',
                label: Math.round(t.rpm) + ' RPM',
                hudText: 'Cold Oil - Ease RPM',
                title: 'COLD ENGINE RPM HIGH',
                heroVal: Math.round(t.rpm) + ' RPM',
                detail: 'Oil ' + fmtTemp(t.oilTempC) + ' (Limit ' + Math.round(info.coldCeilingRpm) + ' RPM)',
                advice: 'Keep revs gentle until oil warms',
            });
        }
    } else {
        st._coldRpmSince = 0;
    }

    if (worstTherm) alertsByPage.thermals = worstTherm;

    // 3. ELECTRICAL & 12V DOMAIN (`electrical`): 12V SoC, 12V Voltage, Driving Charging-System Drop, Plug-In Fault
    if (wantElectrical) {
        let worstElec = null;
        if (typeof t.soc12 === 'number' && isFinite(t.soc12) && t.soc12 >= 0 && t.soc12 < 55) {
            if (!st._soc12LowSince) st._soc12LowSince = now;
            if (now - st._soc12LowSince >= 5000) {
                const sCrit = t.soc12 < 40;
                worstElec = pickHigherAlert(worstElec, {
                    id: 'soc12',
                    page: 'electrical',
                    priority: 80,
                    severity: sCrit ? 'red' : 'amber',
                    label: '12V ' + Math.round(t.soc12) + '%',
                    hudText: sCrit ? '12V Battery Critical' : '12V Battery Low',
                    title: sCrit ? '12V BATTERY CRITICAL' : '12V BATTERY LOW',
                    heroVal: Math.round(t.soc12) + '%',
                    detail: '12V Aux State of Charge < ' + (sCrit ? '40%' : '55%'),
                    advice: 'Drive or charge to replenish 12V',
                });
            }
        } else {
            st._soc12LowSince = 0;
        }

        if (typeof t.v12 === 'number' && isFinite(t.v12) && t.v12 > 5 && t.v12 < 12.1) {
            if (!st._v12LowSince) st._v12LowSince = now;
            if (now - st._v12LowSince >= 5000) {
                const vCrit = t.v12 < 11.7;
                worstElec = pickHigherAlert(worstElec, {
                    id: 'v12',
                    page: 'electrical',
                    priority: 86,
                    severity: vCrit ? 'red' : 'amber',
                    label: '12V ' + t.v12.toFixed(1) + 'V',
                    hudText: vCrit ? '12V Battery Critical' : '12V Battery Low',
                    title: vCrit ? '12V VOLTAGE CRITICAL' : '12V BATTERY LOW',
                    heroVal: t.v12.toFixed(1) + ' V',
                    detail: '12V Aux Voltage < ' + (vCrit ? '11.7 V' : '12.1 V'),
                    advice: vCrit ? 'Check charging system / battery' : 'Drive or charge to replenish 12V',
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
                worstElec = pickHigherAlert(worstElec, {
                    id: 'v12_chg',
                    page: 'electrical',
                    priority: 70,
                    severity: 'amber',
                    label: '12V ' + t.v12.toFixed(1) + 'V',
                    hudText: '12V Not Charging',
                    title: '12V NOT CHARGING',
                    heroVal: t.v12.toFixed(1) + ' V',
                    detail: 'Voltage < 12.6 V while driving',
                    advice: 'Check 12V DC-DC / alternator output',
                });
            }
        } else {
            st._v12ChgLowSince = 0;
        }

        // Plug-In Charging Fault (already decoded passive signal)
        if (t.charging && t.charging.plugConnected && t.charging.lscStatus === 'error') {
            worstElec = pickHigherAlert(worstElec, {
                id: 'chg_fault',
                page: 'electrical',
                priority: 76,
                severity: 'amber',
                label: 'CHG FAULT',
                hudText: 'Charging Interrupted',
                title: 'CHARGING FAULT',
                heroVal: 'FAULT',
                detail: 'Plug-in charger reported an error',
                advice: 'Check EVSE cable & power outlet',
            });
        }

        if (worstElec) alertsByPage.electrical = worstElec;
    }

    // 4. BRAKE THERMAL LOAD DOMAIN (`brakes`): 100% locally derived from hydraulic frictionKw
    if (wantBrakes && typeof info.brakeHeatPct === 'number' && isFinite(info.brakeHeatPct)) {
        const hp = info.brakeHeatPct;
        if (hp >= 65) st._brakeHeatActive = true;
        else if (hp < 52) st._brakeHeatActive = false;
        if (st._brakeHeatActive) {
            const bCrit = hp >= 85;
            alertsByPage.brakes = {
                id: 'brake_heat',
                page: 'brakes',
                priority: 89,
                severity: bCrit ? 'red' : 'amber',
                label: 'BRK ' + hp + '%',
                hudText: bCrit ? 'Brakes Hot - Downshift' : 'Brake Heat Rising',
                title: bCrit ? 'BRAKES HOT' : 'BRAKE HEAT HIGH',
                heroVal: bCrit ? 'HIGH HEAT' : (hp + '%'),
                detail: 'Sustained downhill hydraulic braking',
                advice: 'Use lower gear / coast to cool',
            };
        }
    }

    const pageOrder = { tpms: 0, brakes: 1, thermals: 2, electrical: 3 };
    const alerts = Object.keys(alertsByPage).map((k) => alertsByPage[k]);
    alerts.sort((a, b) => {
        const sa = a.severity === 'red' ? 1 : 0;
        const sb = b.severity === 'red' ? 1 : 0;
        if (sb !== sa) return sb - sa;
        return (pageOrder[a.page] || 9) - (pageOrder[b.page] || 9);
    });

    return { alerts, alertsByPage };
}

function detectAnomaly(telemetry, units, state, nowMs) {
    return detectAnomalies(telemetry, {}, units, state, nowMs).alerts[0] || null;
}

class VehicleProfile {
    constructor() {
        this.reset();
    }

    reset() {
        this.detectedType = null; // null until clear evidence ('phev' | 'ice')
        this.iceOnlySince = 0;
        this.engineOn = false;
        this.engineOffSince = 0;
        this._alertState = createAlertState();
    }

    evaluate(telemetry, settings, units, nowMs) {
        const t = telemetry || {};
        const s = settings || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();

        // 1. Vehicle type ('auto' | 'phev' | 'ice')
        const hasHv = (t.soc !== null && t.soc !== undefined) ||
            (t.hvKw !== null && t.hvKw !== undefined) ||
            (t.battTempC !== null && t.battTempC !== undefined) ||
            (t.erangeKm !== null && t.erangeKm !== undefined) ||
            Boolean(t.smeAnswered);

        if (s.vehicle === 'phev' || s.vehicle === 'ice') {
            this.detectedType = s.vehicle;
        } else if (hasHv) {
            this.detectedType = 'phev';
            this.iceOnlySince = 0;
        } else if ((t.rpm || 0) > 400 && !t.smeAnswered) {
            if (!this.iceOnlySince) this.iceOnlySince = now;
            if (now - this.iceOnlySince >= 5000) this.detectedType = 'ice';
        }
        const vehicleType = this.detectedType || 'phev';

        // 2. Engine running hysteresis (prevent flicker on quick PHEV starts/stops)
        const rpm = typeof t.rpm === 'number' && isFinite(t.rpm) ? t.rpm : 0;
        if (vehicleType === 'ice') {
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
        if (vehicleType === 'phev' && !this.engineOn) {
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
        });

        return {
            vehicleType,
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
    coldRevCeilingRpm,
    domainPageOfAlert,
    createAlertState,
    updateBrakeHeat,
    detectAnomalies,
    detectAnomaly,
};
