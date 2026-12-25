'use strict';
/**
 * test/run_tests.js - Automated verification suite for idrive7-cluster-plus (Cluster+).
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'cluster_metrics');
const KIT_DIR = path.resolve(process.env.MGU_KIT_DIR || path.join(ROOT, 'vendor', 'mgu-kit'));

const visible = require(path.join(ROOT, 'shared', 'visible'));
const unitsMod = require(path.join(APP_DIR, 'units'));
const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
const { VehicleProfile, coldRevCeilingRpm, detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
const {
    OverlayRenderer, inspectClusterSlotConfig, resolveCornerRightMode, formatLeadHeadwayParts, cabinHvacPalette, CLUSTER_LAYER_NAMES,
} = require(path.join(APP_DIR, 'overlay_renderer'));
const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));
const {
    SignalHub, FastKw, LeadVehicleTracker, decodeStatusBattery2, decodeCabinTemp,
    createHvacState, feedHvacClimate2, feedHvacClimateMaster, resolveHvacMode,
    calcCarClockOffsetMin,
    computeFrictionBrake, computeChargingState, computeIceBatteryCharge, decodeIceStartReason,
    decodeDscPressure, decodeDscPedal, decodeDscRegen, flagActive,
} = require(path.join(APP_DIR, 'signals'));
const { NavTracker, parseHudStatusText, parseWazeHudShowing } = require(path.join(APP_DIR, 'nav_tracker'));
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, hudNavKey, hudRoadKey,
} = require(path.join(APP_DIR, 'hud_nav_renderer'));
const { MediaTracker, parseHmiPlayerMetadata, paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
const { decodeCoverThumb, buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
const { check: diagCheck } = require(path.join(KIT_DIR, 'runtime', 'readonly-diag'));
const { headUnit } = require(path.join(ROOT, 'test', 'hu_mock.js'));

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log('PASS ' + name);
}

function stripCommentsAndStrings(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/'([^'\\]|\\.)*'/g, "''")
        .replace(/"([^"\\]|\\.)*"/g, '""');
}

function inBox(x, y, box) {
    return x >= box[0] && x < box[2] && y >= box[1] && y < box[3];
}

(async () => {
    /* 1. ES2017 / Node 8.16.2 Syntax & Font Charset Check */
    await test('Node 8.16.2 (ES2017) syntax & baked font ASCII+degree check', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        assert(files.length >= 6);
        assert(!files.includes('shoulder_graphs.js'), 'shoulder_graphs.js must be retired');
        for (let i = 0; i < files.length; i++) {
            const p = path.join(APP_DIR, files[i]);
            const code = fs.readFileSync(p, 'utf8');
            new vm.Script(code, { filename: files[i] });
            const stripped = stripCommentsAndStrings(code);
            assert(!/\?\./.test(stripped), files[i] + ': forbidden optional chaining ?.');
            assert(!/\?\?/.test(stripped), files[i] + ': forbidden nullish coalescing ??');
            assert(!/Object\.fromEntries/.test(stripped), files[i] + ': forbidden Object.fromEntries');
            assert(!/\.flat\s*\(/.test(stripped), files[i] + ': forbidden Array.prototype.flat');
            const reText = /\.text\([^;\n]+\)/g;
            let m;
            while ((m = reText.exec(code)) !== null) {
                for (let j = 0; j < m[0].length; j++) {
                    const cp = m[0].codePointAt(j);
                    assert(cp <= 0x7e || cp === 0x00b0, files[i] + ' unsupported glyph codepoint in: ' + m[0]);
                }
            }
        }
    });

    /* 2. ReadOnlyDiag Enforcement */
    await test('ReadOnlyDiag security audit (no raw diag import, write UDS blocked)', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        for (let i = 0; i < files.length; i++) {
            const code = fs.readFileSync(path.join(APP_DIR, files[i]), 'utf8');
            assert(!/require\(['"]\.\/(?:kit|lib\/upstream)\/diag['"]\)/.test(code), files[i] + ' must not require raw diag');
        }
        diagCheck(0x12, 0x22, [0xF4, 0x0C], false);
        diagCheck(0x12, 0x01, [0x5E], false);
        diagCheck(0x12, 0x09, [0x02], false);
        diagCheck(0xDF, 0x22, [0xF1, 0x50], true);
        [0x10, 0x11, 0x14, 0x27, 0x28, 0x2C, 0x2E, 0x2F, 0x31, 0x34, 0x3E, 0x85].forEach((sid) => {
            assert.throws(() => diagCheck(0x12, sid, [0x01], false), /not allowed/);
        });
        assert.throws(() => diagCheck(0xDF, 0x22, [0x56, 0x56], true), /22 F1 50/);
    });

    /* 3. Units Decoding, Auto Sync & Overrides */
    await test('Units decode BMW signals + support Auto/US/Metric/UK overrides', () => {
        const metricDet = unitsMod.decodeCarUnits({
            unitOfMeasurementTemperature: 1,
            unitOfMeasurementAirPressure: 1,
            unitOfMeasurementDistance: 1,
            unitOfMeasurementConsumptionFuel: 1,
            unitOfMeasurementConsumptionElectric: 'KWH_100KM',
        });
        const autoMetric = unitsMod.resolveUnits({ unitSystem: 'auto' }, metricDet);
        assert.strictEqual(autoMetric.tempUnit, 'C');
        assert.strictEqual(autoMetric.pressUnit, 'bar');
        assert.strictEqual(autoMetric.fuelEffUnit, 'l_100km');
        assert.strictEqual(autoMetric.evEffUnit, 'kwh_100km');

        const usOverride = unitsMod.resolveUnits({ unitSystem: 'us' }, metricDet);
        assert.strictEqual(usOverride.tempUnit, 'F');
        assert.strictEqual(usOverride.carTempUnit, 'C', 'resolveUnits must preserve iDrive carTempUnit across overrides');
        assert.strictEqual(usOverride.fuelEffUnit, 'mpg_us');
        assert.strictEqual(usOverride.evEffUnit, 'mi_kwh');
        assert.strictEqual(usOverride.pressUnit, 'psi');

        // BMW G30 SOME/IP IDL exact field & enum names (UnitBN2020.unitOfMeasurementMileage + __S__ tokens)
        const g30IdlUs = unitsMod.decodeCarUnits(
            { unitOfMeasurementTemperature: 'F', unitOfMeasurementConsumption: 'MPG__US', unitOfMeasurementConsumptionElectric: 'MI__S__KWH' },
            { unitOfMeasurementMileage: 'MEILEN' }
        );
        assert.strictEqual(g30IdlUs.tempUnit, 'F');
        assert.strictEqual(g30IdlUs.distUnit, 'mi');
        assert.strictEqual(g30IdlUs.evEffUnit, 'mi_kwh');
        assert.strictEqual(g30IdlUs.fuelEffUnit, 'mpg_us');
        const metricOverrideOnUsCar = unitsMod.resolveUnits({ unitSystem: 'metric', tempUnit: 'C' }, g30IdlUs);
        assert.strictEqual(metricOverrideOnUsCar.tempUnit, 'C');
        assert.strictEqual(metricOverrideOnUsCar.carTempUnit, 'F', 'Metric override on US iDrive car must keep carTempUnit=F');

        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.US_PRESET).value, '3.8');
        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.METRIC_PRESET).value, '16.4');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, false, unitsMod.US_PRESET).value, '33.6');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.US_PRESET).value, '99+');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.METRIC_PRESET).value, '0.0');
        assert.strictEqual(unitsMod.formatTemp(23.5, unitsMod.US_PRESET).text, '74\u00B0F');

        // Partial signals: Celsius or L/100km or statusUnitOfMeasurementSpeedBC without distance must infer km/kmh (never US mph)
        const partialMetric = unitsMod.decodeCarUnits(null, { temperature: 1 }, { statusUnitOfMeasurementConsumptionBC: 'L_100KM' });
        assert.strictEqual(partialMetric.distUnit, 'km');
        assert.strictEqual(partialMetric.speedUnit, 'kmh');
        assert.strictEqual(partialMetric.pressUnit, 'bar');
        const speedBcOnly = unitsMod.decodeCarUnits(null, null, { statusUnitOfMeasurementSpeedBC: 'KM_H' });
        assert.strictEqual(speedBcOnly.speedUnit, 'kmh');
        assert.strictEqual(speedBcOnly.distUnit, 'km');
        // UK mix (Celsius + MPG_UK) stays miles/mph
        const partialUk = unitsMod.decodeCarUnits({ unitOfMeasurementTemperature: 1, unitOfMeasurementConsumptionFuel: 2 });
        assert.strictEqual(partialUk.distUnit, 'mi');
        assert.strictEqual(partialUk.speedUnit, 'mph');
        assert.strictEqual(partialUk.tempUnit, 'C');
    });

    /* 4. Efficiency Raw Instantaneous (Shows '---' at 0 mph) & DFCO */
    await test('Efficiency reports raw instant mi/kWh when moving, returns null (---) at 0 mph & handles DFCO', () => {
        const eff = new EfficiencyTracker();
        let t = 100000;
        const cruising = eff.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, t + 1000);
        assert(Math.abs(cruising.evKmPerKwh - 6.0) < 0.05, 'expected 6.0 km/kWh, got ' + cruising.evKmPerKwh);

        const stopped = eff.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.6 }, t + 2000);
        assert.strictEqual(stopped.evKmPerKwh, null, 'stopped at 0 mph must return null so UI shows --- mi/kWh');

        const renderer = new OverlayRenderer({ allowPanel: true });
        const profile = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        renderer.render({
            telemetry: { speedKmh: 0, rpm: 0, hvKw: 1.6, soc: 68, battTempC: 23.5, stage: 'D', program: 'D', gear: 1 },
            units: unitsMod.US_PRESET,
            profile,
            efficiency: stopped,
        }, { enabled: true, gearDisplay: 'next_to_d' }, t + 2000);
        assert.strictEqual(renderer.lastSummary.hero.value, '---');
        assert.strictEqual(renderer.lastSummary.hero.unit, 'mi/kWh');
        assert.strictEqual(renderer.lastSummary.subText, '1.6 kW');
        assert.strictEqual(renderer.lastSummary.subBolt, false);

        const gasRes = eff.update({ speedKmh: 95, rpm: 1800, engineOn: true, dmeFuelLh: 0.0 }, t + 3000);
        assert.strictEqual(gasRes.isDfco, true);
    });

    /* 5. VehicleProfile Hysteresis, Cold Ceiling & Smart Alerts */
    await test('VehicleProfile auto PHEV/ICE detection, 1.5s hysteresis, cold ceiling & alerts', () => {
        const vp = new VehicleProfile();
        let t = 50000;
        let p = vp.evaluate({ speedKmh: 60, rpm: 0, hvKw: 14, soc: 70, oilTempC: 45 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t);
        assert.strictEqual(p.isEv, true);
        assert.strictEqual(p.mode, 'ev_drive');
        p = vp.evaluate({ speedKmh: 85, rpm: 2200, hvKw: 2, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 500);
        assert.strictEqual(p.engineOn, true);
        assert.strictEqual(p.mode, 'gas_cold');
        assert.strictEqual(coldRevCeilingRpm(48, 75), 3900);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 1000);
        assert.strictEqual(p.engineOn, true);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 2600);
        assert.strictEqual(p.engineOn, false);
        assert.strictEqual(p.mode, 'ev_drive');

        const ast = { _v12LowSince: 0, _soc12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: { FL: { pressureBar: 2.4, targetBar: 2.4 } }, gearboxOilC: 85, v12: 14.1, soc12: 84 }, unitsMod.US_PRESET, ast, 1000), null);
        const lowTire = detectAnomaly({ tpms: { FL: { pressureBar: 1.9, targetBar: 2.4 } } }, unitsMod.US_PRESET, ast, 2000);
        assert(lowTire && lowTire.id === 'tpms' && lowTire.label.indexOf('FL') === 0);
        const hotGbx = detectAnomaly({ gearboxOilC: 110 }, unitsMod.US_PRESET, ast, 3000);
        assert(hotGbx && hotGbx.id === 'gbox');
        assert.strictEqual(detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 3200), null);
        const lowSoc12 = detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 8500);
        assert(lowSoc12 && lowSoc12.id === 'soc12' && lowSoc12.severity === 'amber' && lowSoc12.label === '12V 48%');
        const critSoc12 = detectAnomaly({ soc12: 35 }, unitsMod.US_PRESET, ast, 9000);
        assert(critSoc12 && critSoc12.id === 'soc12' && critSoc12.severity === 'red');
        assert.strictEqual(detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 10000), null);
        const lowV12 = detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 16000);
        assert(lowV12 && lowV12.id === 'v12');
    });

    /* 6. Gear Digit Strictly Clear of KOMBI4 GEAR_WIN (1380..1460) & Baseline Aligned (664..698) */
    await test('Gear digit stays strictly clear of GEAR_WIN (x >= 1461), left of cabin_temp (1488..1539), and hides in S/M/P/R/N', () => {
        const r = new OverlayRenderer({ allowPanel: true });
        const modelBase = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 14.2, soc: 68, soc12: 86, cabinTempC: 22.0, battTempC: 23.5, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 2 },
        };

        [-12, 0, 12].forEach((nudgeX) => {
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', clusterNudgeX: nudgeX }, 1000);
            assert.strictEqual(r.layers.gear_d.visible, true);
            const gd = r.layers.gear_d;
            assert(gd.rect.x >= 1461 && gd.rect.x <= 1464, 'gear_d layer rect must stay strictly clear of GEAR_WIN (1461..1464), got x=' + gd.rect.x);
            assert(r.layers.cabin_temp.rect.x >= gd.rect.x + gd.rect.w - 3 && r.layers.cabin_temp.rect.x + r.layers.cabin_temp.rect.w <= 1540,
                'cabin_temp must sit cleanly between gear_d and AMBIENT_TEMP (1540), got ' + JSON.stringify(r.layers.cabin_temp.rect));
            const gdd = gd.cv.d;
            let maxR = 0, maxG = 0, maxB = 0, minWy = 999, maxWy = 0;
            for (let py = 0; py < gd.rect.h; py++) {
                for (let px = 0; px < gd.rect.w; px++) {
                    const off = (py * gd.rect.w + px) * 4;
                    const a = gdd[off + 3];
                    if (a === 0) continue;
                    const rr = gdd[off], gg = gdd[off + 1], bb = gdd[off + 2];
                    if (a >= 80) assert(bb - rr <= 30, 'gear_d must stay white in EV mode');
                    if (rr > maxR) maxR = rr;
                    if (gg > maxG) maxG = gg;
                    if (bb > maxB) maxB = bb;
                    const wx = gd.rect.x + px, wy = gd.rect.y + py;
                    assert(wx >= 1461 && wx < 1490, 'gear_d pixel must stay clear of GEAR_WIN (<=1460) at wx=' + wx);
                    if (wy < minWy) minWy = wy;
                    if (wy > maxWy) maxWy = wy;
                }
            }
            assert(maxR > 200 && maxG > 200 && maxB > 200, 'gear_d expected bright white text pixels');
            assert(minWy >= 660 && minWy <= 674, 'gear_d top should align with BMW D (~666), got minWy=' + minWy);
            assert(maxWy >= 690 && maxWy <= 700, 'gear_d bottom should align with BMW D (~696), got maxWy=' + maxWy);
        });

        modelBase.telemetry.program = 'S';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1200);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'M';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1400);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'D';
        ['P', 'R', 'N'].forEach((st) => {
            modelBase.telemetry.stage = st;
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1600);
            assert.strictEqual(r.layers.gear_d.visible, false);
            assert.strictEqual(r.layers.brake_rail.visible, st !== 'P', 'brake_rail must hide in Park (P) and stay visible in ' + st);
        });

        // Stationary / charging state before EGS emits stage (stage=null, speed=0, gear=null) must also hide brake_rail
        modelBase.telemetry.stage = null;
        modelBase.telemetry.gear = null;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1800);
        assert.strictEqual(r.layers.brake_rail.visible, false, 'brake_rail must hide when parked/charging with stage=null');

        // Stopped at traffic light in D (stage='D', speed=0) must keep brake_rail visible
        modelBase.telemetry.stage = 'D';
        modelBase.telemetry.gear = 1;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1900);
        assert.strictEqual(r.layers.brake_rail.visible, true, 'brake_rail must remain visible when stopped in D');
    });

    /* 7. Pixel-Level Hardware Clearance Audit (5 Cluster Zones + 800x480 HUD) */
    await test('Pixel-level hardware clearance check against HOOD, GEAR_WIN, BLACK_BOX, telltales, sub-gauges & full album art', () => {
        const scenarios = [
            {
                name: 'EV drive D5 (idle dim brake rail + large OIL/CL + HV gauge SoC + 12V % + Cabin Temp)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 108, rpm: 0, hvKw: 14.2, soc: 72, soc12: 86, cabinTempC: 22.0, battTempC: 24, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 5, frictionG: 0, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV pure regen D4 (100% SoC width check + dim brake rail)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_regen', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 54, rpm: 0, hvKw: -26, soc: 100, soc12: 100, cabinTempC: 20.0, battTempC: 3, oilTempC: 46, coolantTempC: 70, stage: 'D', program: 'D', gear: 4, frictionG: 0, pureRegen: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV blended brake D3 + ABS (low SoC amber + active friction brake segments + g)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 36, rpm: 0, hvKw: -22, soc: 15, soc12: 49, cabinTempC: 24.5, battTempC: 42, oilTempC: 54, coolantTempC: 76, stage: 'D', program: 'D', gear: 3, frictionG: 0.42, pureRegen: false, absActive: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'Gas cold D6 + TPMS alert (triple-digit °F OIL/CL + 12V %)',
                profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: { id: 'tpms', severity: 'amber', label: 'FL 28psi' } },
                telemetry: { speedKmh: 98, rpm: 2400, soc: 8, soc12: 78, cabinTempC: -8.0, oilTempC: 98, coolantTempC: 96, battTempC: 25, boostBar: 0.4, stage: 'D', program: 'D', gear: 6, frictionG: 0.18, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.2, isDfco: false },
            },
        ];

        const keepoutBoxes = [
            ['LANE_CENTERING', visible.LANE_CENTERING],
            ['BRAKE_ABS_DSC', visible.BRAKE_ABS_DSC],
            ['AUTO_HOLD_PARK', visible.AUTO_HOLD_PARK],
            ['STEERING_FAULT', visible.STEERING_FAULT],
            ['MIDDLE_RIGHT_ICONS', visible.MIDDLE_RIGHT_ICONS],
            ['SPEED_NEEDLE_FAN', visible.SPEED_NEEDLE_FAN],
            ['MAIN_SPEED_DIGITS', visible.MAIN_SPEED_DIGITS],
            ['TRAFFIC_LIGHT_SIGN', visible.TRAFFIC_LIGHT_SIGN],
            ['CENTER_MAP', visible.CENTER_MAP],
            ['MEDIA_WIDGET', visible.MEDIA_WIDGET],
            ['BLACK_BOX', visible.BLACK_BOX],
            ['MASTER_WARN_TRIANGLE', visible.MASTER_WARN_TRIANGLE],
            ['POWER_PCT_LABEL', visible.POWER_PCT_LABEL],
            ['BOTTOM_BRACKET_LINE', visible.BOTTOM_BRACKET_LINE],
            ['FUEL_GAUGE_LOWER_LEFT', visible.FUEL_GAUGE_LOWER_LEFT],
            ['FUEL_RANGE_CLOCK', visible.FUEL_RANGE_CLOCK],
            ['BELT', visible.BELT],
            ['REAR_BELTS_AIRBAG', visible.REAR_BELTS_AIRBAG],
            ['DRIVE_MODE_STOCK_D', visible.DRIVE_MODE_STOCK_D],
            ['GEAR_WIN', visible.GEAR_WIN],
            ['AMBIENT_TEMP', visible.AMBIENT_TEMP],
            ['SOC_GAUGE_LOWER_RIGHT', visible.SOC_GAUGE_LOWER_RIGHT],
            ['EV_RANGE', visible.EV_RANGE],
        ];

        for (let si = 0; si < scenarios.length; si++) {
            const r = new OverlayRenderer({ allowPanel: true });
            r.render({
                units: unitsMod.US_PRESET,
                profile: scenarios[si].profile,
                telemetry: scenarios[si].telemetry,
                efficiency: scenarios[si].efficiency,
            }, { enabled: true, gearDisplay: 'next_to_d' }, 3000);

            assert.strictEqual(r.lastSummary.cornerRightMode, 'soc12', 'corner_right must auto-select 12V % now that PHEV HV SoC overlays the HV battery gauge');
            assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must display hv_soc_gauge over the bottom-right HV battery gauge');
            assert.strictEqual(r.layers.cabin_temp.visible, true, 'cabin_temp car-box badge must render left of ambient temp');
            // Verify cabin_temp clears every keepout box (GEAR_WIN, AMBIENT_TEMP, BOTTOM_BRACKET_LINE)
            const ctL = r.layers.cabin_temp;
            let ctPainted = 0;
            for (let py = 0; py < ctL.rect.h; py++) {
                const wy = ctL.rect.y + py;
                for (let px = 0; px < ctL.rect.w; px++) {
                    if (ctL.cv.d[(py * ctL.rect.w + px) * 4 + 3] === 0) continue;
                    ctPainted++;
                    const wx = ctL.rect.x + px;
                    for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                        assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                            scenarios[si].name + ' cabin_temp hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(ctPainted > 250, 'cabin_temp car-silhouette badge must paint frame + digits');
            assert.strictEqual(r.layers.below_speed.rect.x, 392, 'below_speed must sit shifted left at x=392 under main speed digits');
            assert.strictEqual(r.layers.below_speed.rect.y, 445, 'below_speed must sit shifted down at y=445 for balanced clearance under speed & above traffic light sign');
            assert.strictEqual(r.layers.corner_right.rect.y, 646, 'corner_right must sit shifted 3px down at y=646 away from battery icon');
            assert.strictEqual(CLUSTER_LAYER_NAMES.length, 5);
            CLUSTER_LAYER_NAMES.forEach((name) => {
                const l = r.layers[name];
                assert(l && l.visible, scenarios[si].name + ' missing ' + name);
                const { x: ox, y: oy, w, h } = l.rect;
                const d = l.cv.d;
                let paintedCount = 0;
                let topHalfPixels = 0;
                let bottomHalfPixels = 0;
                let maxTagBlueness = -1;
                for (let py = 0; py < h; py++) {
                    const wy = oy + py;
                    for (let px = 0; px < w; px++) {
                        const off = (py * w + px) * 4;
                        const a = d[off + 3];
                        if (a === 0) continue;
                        paintedCount++;
                        if (py < h / 2) topHalfPixels++; else bottomHalfPixels++;
                        if (name === 'corner_right' && py >= 33 && px < 40 && a > 180) {
                            const blueness = d[off + 2] - d[off];
                            if (blueness > maxTagBlueness) maxTagBlueness = blueness;
                        }
                        const wx = ox + px;
                        assert(wy > visible.hoodY(wx) + 4, scenarios[si].name + ' ' + name + ' pixel under HOOD at (' + wx + ',' + wy + ')');
                        for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                            assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                                scenarios[si].name + ' ' + name + ' hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                        }
                    }
                }
                if (name === 'corner_right') {
                    assert(maxTagBlueness <= 22, 'corner_right SOC label must stay neutral gray matching battery icon (not blue), got B-R=' + maxTagBlueness);
                }
                assert(paintedCount > 30, scenarios[si].name + ' ' + name + ' expected painted pixels');
                if (name === 'corner_left') {
                    assert(topHalfPixels > 25 && bottomHalfPixels > 40,
                        scenarios[si].name + ' ' + name + ' must render large two-line readout');
                }
                if (name === 'corner_right') {
                    assert.strictEqual(topHalfPixels, 0,
                        scenarios[si].name + ' corner_right upper half (py < 33) must stay transparent to clear ICE cold-start label');
                    assert(bottomHalfPixels > 80,
                        scenarios[si].name + ' corner_right must render crisp bottom-aligned horizontal readout');
                }
                if (name === 'brake_rail' && scenarios[si].telemetry.frictionG === 0) {
                    assert.strictEqual(topHalfPixels, 0, scenarios[si].name + ' idle brake_rail must omit text above segments');
                    assert(bottomHalfPixels >= 1000, scenarios[si].name + ' idle brake_rail must keep 20 dim segments visible');
                }
            });

            // Also verify right_widget stays inside KOMBI4's right-wing pocket, clear of HOOD, CENTER_MAP, telltales & gauges
            const rwL = r.layers.right_widget;
            assert(rwL && rwL.visible, scenarios[si].name + ' expected right_widget visible');
            const rwKeepouts = keepoutBoxes.filter((kb) => kb[0] !== 'MEDIA_WIDGET' && kb[0] !== 'BLACK_BOX');
            let rwPainted = 0;
            for (let py = 0; py < rwL.rect.h; py++) {
                const wy = rwL.rect.y + py;
                for (let px = 0; px < rwL.rect.w; px++) {
                    if (rwL.cv.d[(py * rwL.rect.w + px) * 4 + 3] === 0) continue;
                    rwPainted++;
                    const wx = rwL.rect.x + px;
                    assert(wy > visible.hoodY(wx) + 4, 'right_widget pixel under HOOD at (' + wx + ',' + wy + ')');
                    for (let ki = 0; ki < rwKeepouts.length; ki++) {
                        assert(!inBox(wx, wy, rwKeepouts[ki][1]),
                            'right_widget hits ' + rwKeepouts[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(rwPainted > 500, 'right_widget must paint rich content');

            const hudL = r.layers.hud_main;
            const win = visible.HUD_WINDOW;
            assert(hudL.rect.x >= win.x && hudL.rect.y >= win.y &&
                hudL.rect.x + hudL.rect.w <= win.x + win.w &&
                hudL.rect.y + hudL.rect.h <= win.y + win.h, 'hud_main outside HUD_WINDOW');
            assert(hudL.rect.x + hudL.rect.w <= visible.HUD_STOCK_NAV[0], 'hud_main hits HUD nav');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main hits Assisted Driving / ACC display (y>=202)');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_BMW[1], 'hud_main hits HUD_BMW speed/Sport rev band');
        }
    });

    /* 8. Friction Brake Physics, Lift-Throttle Regen Gate, Brake Hold & Corner-Right Mode */
    await test('Friction brake longitudinal force balance, lift-throttle regen gate, stationary hold & corner_right SoC %', () => {
        // BN2020 brake flag variants (German enum strings + resting numeric code)
        assert.strictEqual(flagActive('FAHRER_BREMST_NICHT'), false);
        assert.strictEqual(flagActive('FAHRER_BREMST'), true);
        assert.strictEqual(flagActive(1, 1), false, 'learned resting value 1 must map to false');
        assert.strictEqual(flagActive(2, 1), true, 'active value 2 must map to true');
        assert.strictEqual(flagActive(3, 1), null, '2-bit BN2020 invalid 3 must map to null');

        // Pure lift-off throttle regen (foot OFF brake pedal, even if UDS hvKw is temporarily null!) must NEVER light friction bar
        const liftOffNoUds = computeFrictionBrake({ speedKmh: 58, rpm: 0, gear: 5, hvKw: null, recupPct: 28, gLong: -0.14, pedalPct: 0, driverBraking: false, massKg: 2100 });
        assert.strictEqual(liftOffNoUds.frictionG, 0, 'lift-off throttle regen must never show friction brake');
        assert.strictEqual(liftOffNoUds.pureRegen, true);

        const pure = computeFrictionBrake({ speedKmh: 54, rpm: 0, gear: 4, hvKw: -26.0, gLong: -0.11, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(pure.frictionG, 0);
        assert.strictEqual(pure.pureRegen, true);

        const blend = computeFrictionBrake({ speedKmh: 36, rpm: 0, gear: 3, hvKw: -22.0, gLong: -0.34, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert(blend.frictionG > 0.14 && blend.frictionG < 0.28, 'expected ~0.20g friction, got ' + blend.frictionG);
        assert(blend.frictionKw > 30);

        // Stationary brake hold (stopped at 0 mph in D with foot on brake): brakeHold=true, frictionG=0
        const holdStop = computeFrictionBrake({ speedKmh: 0, rpm: 0, gear: 1, hvKw: 0.8, gLong: 0.0, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(holdStop.frictionG, 0);
        assert.strictEqual(holdStop.brakeHold, true);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: -20, soc: 65, battTempC: 24, oilTempC: 50, coolantTempC: 75, stage: 'D', program: 'D', gear: 4, frictionG: 0.22 },
        };
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4000);
        const br = r.layers.brake_rail;
        assert.strictEqual(br.visible, true);
        assert.strictEqual(br.rect.y + 21, 630, 'brake_rail segments must sit lowered at world y=630..637');
        assert(br.rect.x + 294 <= 1576, 'brake_rail right edge must clear CHARGE needle arc');
        const rightOff = (24 * br.rect.w + (br.rect.w - 8)) * 4;
        const leftOff = (24 * br.rect.w + 10) * 4;
        assert(br.cv.d[rightOff] > 200 && br.cv.d[rightOff + 3] === 255, 'rightmost segment must light up first');
        assert(br.cv.d[leftOff] < 80 && br.cv.d[leftOff + 3] === 125, 'leftmost unlit segment must stay dim visible');

        r.render(model, { enabled: true, brakeIndicator: 'bar_only' }, 4100);
        let topPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) topPx++;
            }
        }
        assert.strictEqual(topPx, 0, 'bar_only must omit numeric g text');

        // Stationary brakeHold renders 1 lit segment and zero fake g text even in bar_num mode
        model.telemetry.speedKmh = 0;
        model.telemetry.frictionG = 0;
        model.telemetry.brakeHold = true;
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4200);
        assert.strictEqual(r.lastSummary.brakeLit, 1);
        let holdTopPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) holdTopPx++;
            }
        }
        assert.strictEqual(holdTopPx, 0, 'stationary brakeHold must not show fake g text');

        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc12: 86, soc: 68 }, true), 'soc12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { v12: 14.1, soc: 68 }, true), 'v12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc: 68 }, false), 'soc');
        assert.strictEqual(resolveCornerRightMode('soc12', { vehicleType: 'ice' }, {}), 'soc12');
        assert.strictEqual(resolveCornerRightMode('soc', { vehicleType: 'phev' }, {}), 'soc');
        assert.strictEqual(resolveCornerRightMode('batt', { vehicleType: 'phev' }, {}), 'batt');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { iatC: 28 }), 'iat');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { soc12: 82, iatC: 28 }), 'soc12');
    });

    /* 9. Real DidReader + SignalHub UDS Byte-Frame + FastKw + Self-Healing SME Wake Test */
    await test('SignalHub + DidReader + FastKw decode UDS bytes, write eDrive wanted IPC & auto-recover from silent SME', async () => {
        // Verify FastKw RLS needle-to-kW interpolation bridges UDS gaps smoothly
        const fkw = new FastKw();
        fkw.needle(20, 0, 1000);
        fkw.reading(15.6, 1250);
        fkw.needle(0, 40, 1500);
        fkw.reading(-21.4, 1750);
        fkw.needle(10, 0, 2000);
        fkw.reading(8.1, 2250);
        fkw.needle(20, 0, 2600);
        const estKw = fkw.now(2700);
        assert(typeof estKw === 'number' && estKw > 12 && estKw < 19, 'FastKw expected ~15.6 kW, got ' + estKw);

        const tmpWanted = path.join(os.tmpdir(), 'edrive-wanted-' + process.pid + '.json');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let smeSilent = false;
        let wokeCount = 0;
        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: (ecu) => (ecu === 7 ? smeSilent : false),
            wake: (ecu) => { if (ecu === undefined || ecu === 7) { smeSilent = false; wokeCount++; } },
            cancel: () => {},
            async physical(ecu, sid, payload) {
                if (ecu === 7 && smeSilent) return null;
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid === 0x22) {
                    const did = ((payload[0] << 8) | payload[1]).toString(16).toUpperCase().padStart(4, '0');
                    // SME 0x07: DDBC = 73.5% (735 = 0x02DF), DDB4 = 355.00V (35500 = 0x8AAC), DD69 = -40.00A (-4000 = 0xFFFFF060) => +14.20 kW
                    if (ecu === 7 && did === 'DDBC') return [0x62, 0xDD, 0xBC, 0x02, 0xDF];
                    if (ecu === 7 && did === 'DDB4') return [0x62, 0xDD, 0xB4, 0x8A, 0xAC];
                    if (ecu === 7 && did === 'DD69') return [0x62, 0xDD, 0x69, 0xFF, 0xFF, 0xF0, 0x60];
                    if (ecu === 7 && did === 'DDC0') return [0x62, 0xDD, 0xC0, 0x09, 0x60, 0x09, 0xC4, 0x09, 0x92]; // avg = 24.50C
                    if (ecu === 18 && did === 'F442') return [0x62, 0xF4, 0x42, 0x37, 0x14]; // 14.100V
                    if (ecu === 24 && did === '6000') return [0x62, 0x60, 0x00, 122]; // 82C
                    if (ecu === 18 && did === 'F40F') return [0x62, 0xF4, 0x0F, 68]; // 28C
                }
                return null;
            },
        };

        const ctxStub = {
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'auto' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'auto')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-ipc-' + process.pid),
            edriveWantedPath: tmpWanted,
        });
        hub.start();
        await hub.pollNow();
        const snap = hub.snapshot(Date.now());

        // Simulate transient gateway contention muting SME, then verify pollNow() / wakeUds() un-silences SME
        smeSilent = true;
        await hub.pollNow();
        assert.strictEqual(smeSilent, false, 'pollNow/wakeUds must clear silent SME state');
        assert(wokeCount >= 2);
        const wantedJson = JSON.parse(fs.readFileSync(tmpWanted, 'utf8'));
        assert.strictEqual(wantedJson.power, true);
        assert.strictEqual(wantedJson.soc, true);

        hub.stop();
        try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }

        assert.strictEqual(snap.demo, false);
        assert.strictEqual(snap.smeAnswered, true);
        assert(Math.abs(snap.soc - 73.5) < 0.05, 'expected UDS SoC 73.5%, got ' + snap.soc);
        assert(Math.abs(snap.hvKw - 14.2) < 0.05, 'expected UDS HV power +14.2 kW, got ' + snap.hvKw);
        assert(Math.abs(snap.battTempC - 24.5) < 0.05, 'expected UDS cellT avg 24.5C, got ' + snap.battTempC);
        assert(Math.abs(snap.v12 - 14.1) < 0.05, 'expected UDS 12V 14.1V, got ' + snap.v12);
        assert.strictEqual(snap.gearboxOilC, 82);
        assert.strictEqual(snap.iatC, 28);
    });

    /* 10. Live Binary Socket Protocol: Default 0x203 Active + Legacy 0x202 Power-Gauge Conflict Guard */
    await test('Live cluster-render socket protocol: default 0x203 works out-of-the-box & legacy 0x202 is blocked', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-ov-test-'));
        const confDir = path.join(tmpDir, 'conf');
        fs.mkdirSync(confDir);
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        const sockPath = path.join(tmpDir, 'cr.sock');

        const recorded = { layers: [], frames: [], ops: [] };
        function attachServerWireHandler(sock) {
            let buf = Buffer.alloc(0);
            sock.on('data', (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 5) {
                    const len = buf.readUInt32LE(0);
                    if (buf.length < 4 + len) break;
                    const type = buf[4];
                    const body = buf.slice(5, 4 + len);
                    buf = buf.slice(4 + len);
                    if (type === 0x4a) {
                        const m = JSON.parse(body.toString('utf8'));
                        recorded.ops.push(m);
                        if (m.op === 'hello') {
                            const ev = Buffer.from(JSON.stringify({ ev: 'hello', backend: 'test', targets: 'hud panel map', proto: 1 }), 'utf8');
                            const msg = Buffer.alloc(5 + ev.length);
                            msg.writeUInt32LE(ev.length + 1, 0);
                            msg[4] = 0x4a;
                            ev.copy(msg, 5);
                            sock.write(msg);
                        } else if (m.op === 'layer') {
                            recorded.layers.push(m);
                        }
                    } else if (type === 0x46) {
                        recorded.frames.push({ ref: body.readUInt32LE(0), rects: body.readUInt16LE(12), bytes: body.length });
                    }
                }
            });
        }

        const server = net.createServer(attachServerWireHandler);
        await new Promise((resolve) => server.listen(sockPath, resolve));
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));

        const canConnectUnix = await new Promise((resolve) => {
            const c = net.connect(sockPath, () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });

        let CustomCR = ClusterRender;
        if (!canConnectUnix) {
            CustomCR = class InMemoryClusterRender extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    const serverEnd = new EventEmitter();
                    clientEnd.write = (buf) => { setImmediate(() => serverEnd.emit('data', Buffer.from(buf))); return true; };
                    serverEnd.write = (buf) => { setImmediate(() => clientEnd.emit('data', Buffer.from(buf))); return true; };
                    clientEnd.destroy = () => {
                        setImmediate(() => {
                            clientEnd.emit('close');
                            serverEnd.emit('close');
                        });
                    };
                    serverEnd.destroy = clientEnd.destroy;
                    attachServerWireHandler(serverEnd);
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('connect', () => {
                        this.connected = true;
                        this._send({ op: 'hello', app: this.app, proto: 1 });
                    });
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    setImmediate(() => clientEnd.emit('connect'));
                }
            };
        }

        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        delete process.env.CLUSTER_METRICS_BENCH;

        const modelA = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 70, rpm: 0, hvKw: 14.2, soc: 68, battTempC: 23, stage: 'D', program: 'D', gear: 5, navRouteActive: false, navHasLanes: false },
        };

        // Phase A1: Default 'panel_only' activates all 5 outer zones + right_widget (6 panel layers) + 3-line HUD!
        assert.strictEqual(inspectClusterSlotConfig(confDir).safe, true);
        assert.strictEqual(inspectClusterSlotConfig(confDir).conflictSlot, false);
        const rDefault = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rDefault.connect();
        await wait(60);
        rDefault.render(modelA, { enabled: true, gearDisplay: 'next_to_d' }, 5000);
        await wait(60);

        assert.strictEqual(recorded.layers.filter((l) => l.target === 'panel').length, 7, 'default PHEV panel_only must activate 5 outer zones + hv_soc_gauge + right_widget');
        assert(rDefault.layerCount() <= 16);
        assert(rDefault.pixelBytesTotal() < 3.5 * 1024 * 1024);

        const firstFrames = recorded.frames.length;
        rDefault.render(modelA, { enabled: true, gearDisplay: 'next_to_d' }, 5250);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames, 'identical render must send zero frames');

        modelA.telemetry.gear = 6;
        rDefault.render(modelA, { enabled: true, gearDisplay: 'next_to_d' }, 5500);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames + 2);

        // Legacy 'auto' setting gracefully normalizes to consistent 'panel_only' even when waze-on-cluster holds 0x100!
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        rDefault.render(modelA, { enabled: true, clusterSlotMode: 'auto', gearDisplay: 'next_to_d' }, 5800);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.clusterSlotMode, 'panel_only');
        assert.strictEqual(rDefault.lastSummary.panelAllowed, true, 'panel_only must stay consistently on 0x203');

        // Phase A2: Explicit 'map_only' mode unmaps 0x203 and activates borderless side-bottom map layers with zero shifting!
        modelA.telemetry.oilTempC = 78;
        modelA.telemetry.coolantTempC = 86;
        modelA.telemetry.stage = 'P';
        modelA.telemetry.gear = null;
        rDefault.render(modelA, { enabled: true, clusterSlotMode: 'map_only', gearDisplay: 'next_to_d' }, 6100);
        await wait(40);
        assert.strictEqual(rDefault.lastSummary.panelAllowed, false, 'map_only must unmap 0x203');
        assert.strictEqual(rDefault.lastSummary.showMapOverlay, true, 'map_only must activate map_left + map_right on 0x100');
        assert.strictEqual(rDefault.layers.below_speed.visible, false);
        assert.strictEqual(rDefault.layers.right_widget.visible, false);
        assert.strictEqual(rDefault.layers.map_left.visible, true);
        assert.strictEqual(rDefault.layers.map_right.visible, true);
        assert(rDefault.layers.map_right.rect.x - (rDefault.layers.map_left.rect.x + rDefault.layers.map_left.rect.w) >= 310,
            'center route corridor must remain >= 310px unobstructed');
        assert.strictEqual(rDefault.layers.map_left.cv.d[(2 * rDefault.layers.map_left.rect.w + 2) * 4 + 3], 0,
            'map_left must be borderless (no shaded box)');
        assert.strictEqual(rDefault.layers.map_right.cv.d[(2 * rDefault.layers.map_right.rect.w + 2) * 4 + 3], 0,
            'map_right must be borderless (no shaded box)');

        const parkedLeftBuf = Buffer.from(rDefault.layers.map_left.cv.d);
        const mrW = rDefault.layers.map_right.rect.w;
        const mrH = rDefault.layers.map_right.rect.h;
        const extractSocRegion = (buf) => {
            const sub = [];
            for (let py = 28; py < mrH; py++) {
                const off = (py * mrW + 96) * 4;
                sub.push(Buffer.from(buf.slice(off, (py * mrW + mrW) * 4)));
            }
            return Buffer.concat(sub);
        };
        const parkedSocRegion = extractSocRegion(rDefault.layers.map_right.cv.d);

        modelA.telemetry.stage = 'D';
        modelA.telemetry.gear = 5;
        rDefault.render(modelA, { enabled: true, clusterSlotMode: 'map_only', gearDisplay: 'next_to_d' }, 6200);
        await wait(30);
        assert.strictEqual(Buffer.compare(parkedLeftBuf, Buffer.from(rDefault.layers.map_left.cv.d)), 0,
            'map_left OIL/CL must NOT shift by a single pixel between Park and D5');
        assert.strictEqual(Buffer.compare(parkedSocRegion, extractSocRegion(rDefault.layers.map_right.cv.d)), 0,
            'map_right SOC % must NOT shift by a single pixel when D5 and brake segments appear');

        // Phase A3: HUD navigation auto-yield -> active route unmaps hud_main (0x323) so KOMBI4 restores BMW HUD directions (0x300)
        modelA.telemetry.navRouteActive = true;
        rDefault.render(modelA, { enabled: true, hudNavMode: 'yield_route', gearDisplay: 'next_to_d' }, 6300);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(rDefault.layers.hud_main.visible, false, 'HUD must yield 0x323 during active navigation route');
        rDefault.render(modelA, { enabled: true, hudNavMode: 'keep', hudLine1: 'efficiency', hudLine2: 'soc', hudLine3: 'temps' }, 6400);
        await wait(30);
        assert.strictEqual(rDefault.layers.hud_main.visible, true, 'hudNavMode=keep must keep HUD visible');
        modelA.telemetry.navRouteActive = false;
        rDefault.close();

        // Phase B: Legacy local.conf with panel_slot = 0x202 -> blocked to protect BMW Power Gauge & Media!
        recorded.layers.length = 0;
        recorded.frames.length = 0;
        fs.writeFileSync(path.join(confDir, 'cluster-render.local.conf'), 'panel_slot = 0x202\n');
        const stConflict = inspectClusterSlotConfig(confDir);
        assert.strictEqual(stConflict.safe, false);
        assert.strictEqual(stConflict.conflictSlot, true);

        const rConflict = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rConflict.connect();
        await wait(60);
        rConflict.render(modelA, { enabled: true, clusterSlotMode: 'panel_only', gearDisplay: 'next_to_d' }, 7000);
        await wait(60);
        assert.strictEqual(recorded.layers.some((l) => l.target === 'panel'), false, 'must NOT map panel onto slot 0x202');
        assert.strictEqual(recorded.layers.some((l) => l.target === 'hud'), true);
        const mapLayer = recorded.layers.find((l) => l.target === 'map');
        assert(mapLayer && mapLayer.contend === 0);
        rConflict.close();

        if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench;
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 11. End-to-End Built App Runtime in hu_mock.js (Reorganized BMW Screens + Credits + Alert Previews + DIAG) */
    await test('End-to-end built app runtime in hu_mock.js (Cluster/HUD/Alerts/System/Credits + DIAG)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-metrics-hu-'));
        const dataDir = path.join(tmpDir, 'data');
        const ipcDir = path.join(tmpDir, 'ipc');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(ipcDir, { recursive: true });

        // Verify built uiDescription.json uses BMW's native full-width LT_State_Wide and section headers across all 10 screens
        const uiXml = fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'rhmiData', 'uiDescription', 'application.xml'), 'utf8');
        const wideMatches = uiXml.match(/widget="LT_State_Wide"/g) || [];
        assert(wideMatches.length >= 11, 'All native BMW list screens + CID_LAYER must use LT_State_Wide, got ' + wideMatches.length);
        assert(uiXml.indexOf('widget="LT_State_A4A_WelcomeApp"') >= 0, 'CID_EMBED host state must use LT_State_A4A_WelcomeApp');
        assert(uiXml.indexOf('widget="LT_CheckBox_1Row"') >= 0, 'Screens must include native BMW checkbox switches');
        assert(uiXml.indexOf('widget="LT_Label_Header_1Row"') >= 0, 'Screens must include native BMW section headers');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'rhmiData', 'uiDescription', 'uiDescription.json'), 'utf8'));
        const contNames = Object.values(uiDesc.containers || {}).map((c) => c.name);
        ['MAIN', 'CLUSTER', 'HUD', 'ALERTS', 'ALERT_PREVIEWS', 'SYSTEM', 'CREDITS', 'DIAG', 'WIDGET_ORDER', 'BACKDROP_CAL', 'CID_EMBED', 'CID_LAYER'].forEach((n) => {
            assert(contNames.includes(n), 'uiDescription must include container ' + n);
        });
        const clusterCont = Object.values(uiDesc.containers).find((c) => c.name === 'CLUSTER');
        const chgComp = Object.values(clusterCont.components).find((c) => c.name === 'WIDGET_CHARGING');
        assert(!chgComp, 'CLUSTER must not include read-only WIDGET_CHARGING checkbox (charging finish time is always auto-active)');

        const appVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'cluster_metrics', 'app.json'), 'utf8')).version;
        const enObj = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'rhmiData', 'strings', 'en_GB.json'), 'utf8'));
        assert.strictEqual(enObj.SID_CLUSTER_METRICS_MAIN_TITLE, 'Cluster+ v' + appVer,
            'MAIN title bar must include version number, got: ' + enObj.SID_CLUSTER_METRICS_MAIN_TITLE);
        assert.strictEqual(enObj.SID_CLUSTER_METRICS_REPO_CREDITS_LINK, 'github.com/chyiz/mgu-apps',
            'About GitHub row must link to github.com/chyiz/mgu-apps');
        const enVals = Object.values(enObj);
        ['idrive7-apps (MIT License)', 'cluster-render & mgu-render (MPL-2.0)',
            'jpeg-js 0.4.4 (BSD-3-Clause)', 'Noto Sans & Noto Sans CJK (SIL OFL 1.1)'].forEach((cred) => {
            assert(enVals.includes(cred), 'CREDITS screen must include third-party attribution: ' + cred);
        });
        assert(!enVals.includes('Cluster+ (GNU GPL v3.0)'), 'CREDITS screen must not list Cluster+ itself');

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = ipcDir;
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';

        const errors = [];
        const cellsUpdated = {};
        const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
        const hu = headUnit(path.join(ROOT, 'dist', 'cluster_metrics'), { live: true, dataDir, log });
        const origCells = hu.ui.cells;
        hu.ui.cells = (name, row, obj) => {
            cellsUpdated[name] = obj;
            return origCells(name, row, obj);
        };

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
            hu.start();
            await wait(120);
            assert.strictEqual(errors.length, 0, 'startup must produce zero errors: ' + errors.join('; '));
            assert(cellsUpdated.STATUS_SUMMARY, 'STATUS_SUMMARY native row must populate on MAIN');
            assert(cellsUpdated.STATUS_SUMMARY.Text1stRow.indexOf('v' + appVer) >= 0,
                'STATUS_SUMMARY must display running app version v' + appVer + ', got: ' + cellsUpdated.STATUS_SUMMARY.Text1stRow);
            assert(cellsUpdated.TAB_CLUSTER && cellsUpdated.TAB_HUD && cellsUpdated.TAB_ALERTS && cellsUpdated.TAB_SYSTEM && cellsUpdated.BTN_DIAG,
                'MAIN 5 hub rows (Cluster/HUD/Alerts/System/Diag) must populate');

            // Navigate across Units & System -> Open-Source Credits, Cluster, HUD, Alerts -> Previews
            hu.ui.comp('TAB_SYSTEM').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('SYSTEM'), 'TAB_SYSTEM must open SYSTEM page');
            hu.ui.comp('BTN_CREDITS').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('CREDITS'), 'BTN_CREDITS must open CREDITS screen');

            hu.ui.comp('TAB_CLUSTER').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('CLUSTER'), 'TAB_CLUSTER must open CLUSTER page');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 2 }); // 'batt'
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'batt');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 0 }); // 'auto' -> soc
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'auto');
            hu.ui.comp('SET_CLUSTERSLOTMODE').emit('action', { row: 1 }); // 'map_only'
            await wait(15);
            assert.strictEqual(hu.settings.get('clusterSlotMode'), 'map_only');
            hu.ui.comp('SET_CLUSTERSLOTMODE').emit('action', { row: 2 }); // 'off'
            await wait(15);
            assert.strictEqual(hu.settings.get('clusterSlotMode'), 'off');
            hu.ui.comp('SET_CLUSTERSLOTMODE').emit('action', { row: 0 }); // 'panel_only'
            await wait(15);
            assert.strictEqual(hu.settings.get('clusterSlotMode'), 'panel_only');
            hu.ui.comp('SET_WIDGETEFFICIENCY').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetEfficiency'), false);
            hu.ui.comp('SET_WIDGETEFFICIENCY').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetEfficiency'), true);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), false);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), true);

            hu.ui.comp('TAB_HUD').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('HUD'), 'TAB_HUD must open HUD page');
            hu.ui.comp('SET_HUDMODE').emit('action', { row: 1 }); // 'off'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudMode'), 'off');
            hu.ui.comp('SET_HUDMODE').emit('action', { row: 0 }); // 'on'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudMode'), 'on');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 0 }); // 'own_nav_keep'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'own_nav_keep');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 2 }); // 'yield_lanes'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'yield_lanes');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 1 }); // 'own_nav_minimap'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'own_nav_minimap');
            hu.ui.comp('SET_HUDLINE3').emit('action', { row: 2 }); // 'soc' (after 'auto', 'brake')
            await wait(15);
            assert.strictEqual(hu.settings.get('hudLine3'), 'soc');

            hu.ui.comp('TAB_ALERTS').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('ALERTS'), 'TAB_ALERTS must open ALERTS page');
            hu.ui.comp('SET_ALERTSENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('alertsEnabled'), false);
            hu.ui.comp('SET_ALERTSENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('alertsEnabled'), true);
            hu.ui.comp('BTN_ALERT_PREVIEWS').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('ALERT_PREVIEWS'), 'BTN_ALERT_PREVIEWS must open ALERT_PREVIEWS page');
            assert.strictEqual(hu.settings.get('alertTires'), true);
            assert.strictEqual(hu.settings.get('alertThermals'), true);
            assert.strictEqual(hu.settings.get('alertElectrical'), true);
            assert.strictEqual(hu.settings.get('alertBrakes'), true);
            assert.strictEqual(hu.settings.get('alertColdRpm'), false);
            assert.strictEqual(hu.settings.get('widgetEfficiency'), true);
            assert.strictEqual(hu.settings.get('widgetPerformance'), true);
            assert.strictEqual(hu.settings.get('widgetHealth'), true);

            // Open native DIAG screen via BTN_DIAG and verify all diagnostic rows populate including DIAG_HEADWAY & DIAG_CHARGING
            hu.ui.comp('BTN_DIAG').emit('action', {});
            await wait(80);
            assert(hu.stack.includes('DIAG'), 'BTN_DIAG must open native DIAG screen');
            ['DIAG_RENDER', 'DIAG_NAV', 'DIAG_HEADWAY', 'DIAG_MEDIA', 'DIAG_CHARGING', 'DIAG_BRAKE_ECU', 'DIAG_POWERTRAIN', 'DIAG_BATTERY', 'DIAG_TEMPS', 'DIAG_CHASSIS', 'DIAG_UDS'].forEach((k) => {
                assert(cellsUpdated[k] && cellsUpdated[k].Text2ndRow, 'DIAG must populate ' + k);
            });
            assert(cellsUpdated.DIAG_RENDER.Text1stRow.indexOf('v' + appVer) >= 0,
                'DIAG_RENDER must display running app version v' + appVer);

            // Trigger on-demand UDS read button & 30s brake+nav probe button
            const prevProbeLog = process.env.CLUSTER_METRICS_PROBE_LOG;
            process.env.CLUSTER_METRICS_PROBE_LOG = path.join(tmpDir, 'ui-probe.log');
            hu.ui.comp('BTN_READ_NOW').emit('action', {});
            await wait(60);
            hu.ui.comp('BTN_PROBE_BRAKE').emit('action', {});
            await wait(80);
            if (prevProbeLog !== undefined) process.env.CLUSTER_METRICS_PROBE_LOG = prevProbeLog;
            else delete process.env.CLUSTER_METRICS_PROBE_LOG;

            // Feed live SOME/IP + IPC data
            fs.writeFileSync(path.join(ipcDir, 'edrive.json'), JSON.stringify({
                t: Date.now(), app: 'edrive_test', power: { kw: 15.5, old: false }, values: { soc: { pct: 74 } },
            }));
            hu.feed('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round(72 / 0.015625) });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 0 });
            hu.feed('de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', { statusActualGearDrive: 'G5', statusActualStageDrive: 'D' });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature', { temperatureEngineDrive: 74 + 48, temperatureEngineOilDrive: 52 + 48 });
            await wait(620);
            assert(cellsUpdated.DIAG_BATTERY.Text2ndRow.indexOf('74.0%') >= 0, 'DIAG_BATTERY must show live 74.0% SoC');
            assert.strictEqual(errors.length, 0, 'runtime interactions must produce zero errors: ' + errors.join('; '));
        } finally {
            if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            if (prevIpc !== undefined) process.env.CLUSTER_INFO_DIR = prevIpc; else delete process.env.CLUSTER_INFO_DIR;
            if (prevSock !== undefined) process.env.CLUSTER_METRICS_SOCKET = prevSock; else delete process.env.CLUSTER_METRICS_SOCKET;
            if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench; else delete process.env.CLUSTER_METRICS_BENCH;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 12. SOME/IP Signal Flag Compatibility Audit */
    await test('SOME/IP signal flags match MGU /etc/oap/someip/someip-interfaces.json (no getter requested on event-only fields)', () => {
        const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'cluster_metrics', 'app.json'), 'utf8'));
        const sigs = appJson.signals || {};
        const EVENT_ONLY = {
            'de.bmw.chassis.VehicleStabilizationManagement': ['StabilizationManagement'],
            'de.bmw.powertrain.AcceleratorPedal': ['AngleAcceleratorPedal'],
            'de.bmw.infotainment.vehicle.Vehicle2': ['highVoltageStorageInfoToExternal'],
            'de.bmw.infrastructure.VehicleInformation': ['statusGearboxDrive', 'DataPowerTrain2'],
            'de.bmw.infotainment.misc.MDrive': ['dataDisplayGearbox'],
            'de.bmw.infrastructure.analytics.BasicDataSet': ['basicDataSet'],
            'de.bmw.infrastructure.EnvironmentalInformation': ['ExteriorTemperature'],
            'de.bmw.infotainment.lsc.LSCDataSink': ['statusHighVoltageStorage'],
            'de.bmw.infrastructure.VehicleCondition': ['VehicleCondition', 'vehicleConditionNoCrc'],
            'de.bmw.body.Light': ['IndicatorSteeringColumn', 'IndicatorSteeringColumnComplete', 'StatusFunctionsIndicators'],
            'de.bmw.dass.GapVehicleAhead': ['GapVehicleDrivingAhead', 'DataFrontVehicle', 'DataFrontVehicleExtended'],
        };
        Object.keys(EVENT_ONLY).forEach((iface) => {
            const group = sigs[iface] || {};
            EVENT_ONLY[iface].forEach((field) => {
                if (field in group) {
                    assert.strictEqual(group[field], 's', iface + '.' + field + ' has no getter on MGU and must be "s"');
                }
            });
        });

        // When the local G30 master SOME/IP catalog dump is present (gitignored), audit every single
        // interface, instance, attribute (r/w/s), method, and broadcast in app.json against it!
        const g30CatPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatPath)) {
            const rawLines = fs.readFileSync(g30CatPath, 'utf8').split(/\r?\n/);
            const jsonLine = rawLines.find((l) => l.trim().indexOf('{') === 0);
            const cat = JSON.parse(jsonLine);
            const ifaces = cat.interfaces || {};
            const instMap = cat.instanceIDs || {};
            Object.keys(sigs).forEach((iname) => {
                const inf = ifaces[iname];
                assert(inf, 'G30 catalog missing interface ' + iname);
                const spec = sigs[iname];
                const wantInst = spec._instances || '1';
                const availInsts = instMap[iname] || {};
                if (wantInst !== '*') {
                    const wantList = Array.isArray(wantInst) ? wantInst : [wantInst];
                    wantList.forEach((wi) => {
                        if (wi !== '*') assert(wi in availInsts, iname + ' instance "' + wi + '" missing in G30 catalog: ' + JSON.stringify(availInsts));
                    });
                } else {
                    assert(Object.keys(availInsts).length > 0, iname + ' has no instances in G30 catalog');
                }
                const catFields = inf.fields || {};
                const catMethods = inf.methods || {};
                const catEvents = inf.events || {};
                Object.keys(spec).forEach((k) => {
                    if (k === '_optional' || k === '_instances') return;
                    if (k === '_methods') {
                        spec._methods.forEach((m) => {
                            const md = catMethods[m];
                            assert(md && (md.id || md.methodId), iname + ' missing or zero-ID method ' + m);
                        });
                        return;
                    }
                    if (k === '_broadcasts') {
                        spec._broadcasts.forEach((b) => {
                            const ev = catEvents[b];
                            assert(ev && (ev.id || ev.eventId), iname + ' missing or zero-ID broadcast ' + b);
                        });
                        return;
                    }
                    const cf = catFields[k];
                    assert(cf, iname + ' missing field ' + k);
                    const flags = String(spec[k]);
                    // CRITICAL: MainApp's generateSomeipInterfaces treats { id: 0 } as NO getter/notifier/setter!
                    if (flags.indexOf('r') >= 0) {
                        assert(cf.getter && cf.getter.id, iname + '.' + k + ' requested "r" but getter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('s') >= 0) {
                        assert(cf.notifier && cf.notifier.id, iname + '.' + k + ' requested "s" but notifier.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('w') >= 0) {
                        assert(cf.setter && cf.setter.id, iname + '.' + k + ' requested "w" but setter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                });
            });

            // Also audit the built source/manifest.json (with ${userId} -> 12252) exactly as MainApp's generateSomeipInterfaces does
            const builtManPath = path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'manifest.json');
            if (fs.existsSync(builtManPath)) {
                const rawMan = fs.readFileSync(builtManPath, 'utf8').split('${userId}').join('12252');
                const builtMan = JSON.parse(rawMan);
                ['proxies', 'services'].forEach((sec) => {
                    const map = builtMan[sec] || {};
                    Object.keys(map).forEach((iname) => {
                        const inf = ifaces[iname];
                        assert(inf, 'built manifest ' + sec + ' missing interface in G30 catalog: ' + iname);
                        const spec = map[iname];
                        if (spec === '*') return;
                        const insts = Array.isArray(spec.instances) ? spec.instances : (spec.instances ? [spec.instances] : []);
                        insts.forEach((inst) => {
                            if (inst === '*') return;
                            assert(instMap[iname] && (inst in instMap[iname]), 'built manifest bad instance ' + iname + '[' + inst + ']');
                        });
                        Object.keys(spec.attributes || {}).forEach((attr) => {
                            const f = inf.fields && inf.fields[attr];
                            assert(f, 'built manifest missing field ' + iname + '.' + attr);
                            const fl = String(spec.attributes[attr]);
                            if (fl.indexOf('r') >= 0) assert(f.getter && f.getter.id, 'built manifest zero/missing getter.id on ' + iname + '.' + attr);
                            if (fl.indexOf('s') >= 0) assert(f.notifier && f.notifier.id, 'built manifest zero/missing notifier.id on ' + iname + '.' + attr);
                            if (fl.indexOf('w') >= 0) assert(f.setter && f.setter.id, 'built manifest zero/missing setter.id on ' + iname + '.' + attr);
                        });
                    });
                });
            }
        }
    });

    /* 13. HUD Navigation Re-Renderer + Non-Distance Intersection Mini-Map Auto-Yield */
    await test('HUD navigation re-renderer draws maneuvers/lanes in HUD_WINDOW and yields ONLY on mini-map (never distance)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-nav-test-'));
        const crFile = path.join(tmpDir, 'status.txt');
        const wazeFile = path.join(tmpDir, 'waze.json');
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n'); // standard arrow scene, NOT mini-map
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));

        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 0 map 1\n').miniMapScene, false);
        // Critical real-car fix #1: cached unmapped `0x1000200 ... map 0` beside active arrow `0x1000210 ... map 1` must NEVER trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 1024 map 1, 0x1000200 class 1024 map 0\n').miniMapScene, false,
            'unmapped map 0 0x1000200 row alongside active arrow must NOT false-trigger dcsm_0x1000200');
        assert.strictEqual(parseHudStatusText('slot 0x300 status 0: 0x1000211 class 1024 map 0, 0x1000200 class 1024 map 0\n').miniMapScene, false);
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000200 class 0 map 1\n').miniMapScene, true);
        // While 0x323 is shown on KOMBI4, parked mini-map scene with `map 3` (parked/invisible) DOES trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 1: 0x01000200 class 0 map 3\nslot 0x323 status 2: 0x010004f9 class 1 map 1\n').miniMapScene, true,
            'parked map 3 mini-map scene behind 0x323 must yield immediately');
        assert.strictEqual(parseHudStatusText('slot 0x330 status 2: 0x01000201 class 0 map 3\n').miniMapScene, true);

        // Verify startup order where conclusiveDart arrives before guidingProvider settles into 'BMW' preserves dart (no "waiting for turn")
        // AND passiveManeuver/nextIntersection decode cleanly, plus 5s noTurnFallback triggers if a BMW route truly lacks maneuver data!
        const ntBmw = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntBmw.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntBmw.feedField('guidance', 'conclusiveDart', { maneuver: { intersection: { direction: 'SLIGHT_RIGHT', formattedDistance: { distance: '500', unit: 'FEET' } } } }, 1050);
        ntBmw.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1100);
        ntBmw.feedField('guidance', 'guidingProvider', 'NONE', 1150);
        const snapPreserved = ntBmw.snapshot(20000, 1200);
        assert(snapPreserved.show && snapPreserved.show.dir === 'SLIGHT_RIGHT', 'conclusiveDart must survive guidingProvider settling to BMW');

        const ntFallback = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntFallback.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntFallback.feedField('guidance', 'guidingProvider', 'NONE', 1050);
        ntFallback.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [{ passiveManeuver: { passiveManeuverType: 'JUNCTION', formattedDistance: { distance: '1.4', unit: 'MILE_US' }, description: { elements: [{ text: 'I-280 South' }] } } }] }],
        }, 1200, 1180);
        const snapPassive = ntFallback.snapshot(20000, 1250);
        assert(snapPassive.show && snapPassive.show.dir === 'STRAIGHT_ON' && snapPassive.show.road === 'South' &&
            Array.isArray(snapPassive.show.shields) && snapPassive.show.shields[0] &&
            snapPassive.show.shields[0].kind === 'interstate' && snapPassive.show.shields[0].num === '280',
            'passiveManeuver on highway must extract Interstate shield and draw straight guidance instead of waiting');

        // Empty route on BMW for >=5s triggers bmw_nav_fallback so stock HUD arrow takes over cleanly
        ntFallback.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 1500, 1480);
        assert.strictEqual(ntFallback.snapshot(25000, 7000).noTurnFallback, true, 'empty BMW turn list after 5s must trigger bmw_nav_fallback');
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'hud' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'idle', target: 'map', hud: 1, hud_state: 'idle' })), false);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map' })), false);
        assert.strictEqual(HUD_NAV_W, 264);
        assert.strictEqual(HUD_NAV_H, 232);
        assert.strictEqual(HUD_ROAD_W, 544);
        assert.strictEqual(HUD_ROAD_H, 38);

        // Verify 544x38 full-width top road banner + Highway Green [14B] exit square + 264x232 maneuver/lane card
        const roadCv = new Canvas(HUD_ROAD_W, HUD_ROAD_H);
        assert.strictEqual(drawHudRoadBanner(roadCv, { exitBadge: '14B', road: 'San Tomas Expressway Northbound toward US-101' }), true);
        let greenExitPixels = 0, rightHalfRoadPixels = 0;
        for (let py = 0; py < HUD_ROAD_H; py++) {
            for (let px = 0; px < HUD_ROAD_W; px++) {
                const o = (py * HUD_ROAD_W + px) * 4;
                if (roadCv.d[o + 3] === 0) continue;
                if (px < 80 && roadCv.d[o + 1] > 110 && roadCv.d[o + 1] > roadCv.d[o] + 50 && roadCv.d[o + 1] > roadCv.d[o + 2] + 35) {
                    greenExitPixels++;
                }
                if (px > 300) rightHalfRoadPixels++;
            }
        }
        assert(greenExitPixels > 250, 'highway exit badge must paint authentic green square (#15803d), got ' + greenExitPixels);
        assert(rightHalfRoadPixels > 200, 'long road name must span across full 544px top row');

        const navCv = new Canvas(HUD_NAV_W, HUD_NAV_H);
        const samples = [
            { kind: 'turn', dir: 'LEFT', dist: '350', unit: 'ft', road: 'El Camino Real', lanes: { lanes: [{ follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'NONE' }, { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] } },
            { kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', exitBadge: '14B', geom: 'EXIT_RIGHT_TWO_WAY_FORK_TAKE_RIGHT_LEFT', dist: '0.4', unit: 'mi', road: 'CA-85 North', then: { kind: 'turn', dir: 'RIGHT', gap: 90 } },
            { kind: 'roundabout', exit: 3, exitAngle: 270, side: 'right', dist: '120', unit: 'm', road: 'Civic Ring' },
            { kind: 'destination', dir: 'RIGHT', flag: true, dist: '50', unit: 'ft', road: 'Destination' },
        ];
        samples.forEach((m) => {
            assert.strictEqual(drawHudNav(navCv, m, { hideRoad: true }), true);
            assert(hudNavKey(m).length > 5 && hudRoadKey(m).length >= 3);
            let midBand = 0, botBand = 0;
            for (let py = 0; py < HUD_NAV_H; py++) {
                for (let px = 0; px < HUD_NAV_W; px++) {
                    if (navCv.d[(py * HUD_NAV_W + px) * 4 + 3] > 0) {
                        if (py < 145) midBand++;
                        else botBand++;
                    }
                }
            }
            assert(midBand > 400 && botBand > 200,
                'HUD nav card must paint hero glyph and bottom distance/lanes for ' + m.kind);
        });

        // Trace NavTracker lifecycle (including DescriptionIcon highway exit extraction):
        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        let mNow = 10000, wNow = 50000;
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', mNow);
        nt.feedField('guidance', 'guidingProvider', 'NONE', mNow);
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    branch: {
                        uid: '10',
                        distanceToDestination: 1200,
                        branchType: 'HIGHWAY_OUT_RIGHT',
                        formattedDistance: { distance: '40', unit: 'FEET' }, // Very close distance alone must NOT trigger hide!
                        description: { elements: [{ icon: { text: '14B', iconHandle: 1 } }, { text: 'De Anza Blvd / Sunnyvale Saratoga Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);

        const r = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: 10.2, soc: 70, stage: 'D', program: 'D', gear: 4, hudNav: nt.snapshot(wNow, mNow) },
        };
        assert.strictEqual(baseModel.telemetry.hudNav.show.exitBadge, '14B', 'DescriptionElement.icon.text must extract highway exit number 14B');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, '40 ft turn without mini-map must NOT hide HUD');
        assert.strictEqual(r.lastSummary.showHudRoad, true, 'active road + exitBadge must enable full-width top hud_road banner');
        assert.strictEqual(r.layers.hud_road.visible, true);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert.strictEqual(r.layers.hud_road.rect.w, 544);
        // Verify hud_main shifts compact metrics strictly into Row 2 (py >= 38) below hud_road AND strictly <= 202 ACC!
        let hudMainRow1Pixels = 0, hudMainRow2Pixels = 0;
        for (let py = 0; py < r.layers.hud_main.rect.h; py++) {
            for (let px = 0; px < r.layers.hud_main.rect.w; px++) {
                if (r.layers.hud_main.cv.d[(py * r.layers.hud_main.rect.w + px) * 4 + 3] > 0) {
                    if (py < 38) hudMainRow1Pixels++;
                    else hudMainRow2Pixels++;
                }
            }
        }
        assert.strictEqual(hudMainRow1Pixels, 0, 'hud_main top 38px must stay clear for full-width hud_road banner');
        assert(hudMainRow2Pixels > 250, 'hud_main Row 2 must render compact telemetry metrics');
        assert(r.layers.hud_main.rect.y + r.layers.hud_main.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main must stay above Assisted Driving / ACC');
        assert(r.layers.hud_nav.rect.y > r.layers.hud_road.rect.y + r.layers.hud_road.rect.h - 1, 'hud_nav sits cleanly below hud_road');
        assert(r.layers.hud_nav.rect.x >= visible.HUD_WINDOW.x &&
            r.layers.hud_nav.rect.y >= visible.HUD_WINDOW.y &&
            r.layers.hud_nav.rect.x + r.layers.hud_nav.rect.w <= visible.HUD_WINDOW.x + visible.HUD_WINDOW.w &&
            r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= visible.HUD_WINDOW.y + visible.HUD_WINDOW.h,
            'hud_nav inside HUD_WINDOW');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_ACC_ASSIST), false, 'hud_nav clear of left-side ACC');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_BMW), false, 'hud_nav clear of left-side HUD_BMW');
        assert(r.layers.hud_main.rect.x + r.layers.hud_main.rect.w < r.layers.hud_nav.rect.x, 'hud_main and hud_nav must not overlap');

        // Feed active BMW lane guidance for this intersection (dtd=1210 ~ 1200) -> still draws our HUD + 6-lane box!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', {
            rows: [{
                distanceToDestination: 1210,
                lanes: [
                    { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false },
                    { directionToFollow: 'RIGHT', directionsToFollow: ['RIGHT'], otherDirections: [], isHighlighted: true },
                ],
                laneMarkers: ['SOLID', 'DASHED', 'SOLID'],
                recommendedCarPositionLaneIndex: 1,
            }],
        }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.hasLanes, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false);
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Now BMW swaps lane guidance to empty while the exact same RIGHT turn is active -> mini-map detected!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [] }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'lanes_to_minimap');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(r.layers.hud_main.visible, false, 'HUD metrics must yield for intersection mini-map');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'HUD nav must yield for intersection mini-map');

        // Turn completes (next maneuver arrives) -> HUD metrics + own HUD nav immediately return!
        mNow += 500; wNow += 600;
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    intersection: {
                        uid: '11',
                        distanceToDestination: 400,
                        direction: 'LEFT',
                        formattedDistance: { distance: '0.8', unit: 'MILE_US' },
                        description: { elements: [{ text: 'Homestead Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'mini-map state must clear after turn completes');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Live DCSM2 HUD mini-map scene 0x1000200 in status.txt -> yields immediately even without prior lane guidance!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000200 class 0 map 1\n');
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'dcsm_0x1000200');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        // First-party BMW GuidanceRenderedContent (service 64284):
        //   - IC/Cluster mini-map (targetUI: 'IC' / 2) must NOT hide HUD!
        //   - HUD HIGH_GUIDING / JUNCTION_VIEW (targetUI: 'HUD' / 3) MUST yield HUD immediately!
        //   - HUD NONE (0) restores HUD immediately and suppresses false lane-drop triggers!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        nt.feedRenderedConfig('view_ic', { viewConfig: { targetUI: 'IC' } });
        nt.feedRenderedConfig('view_hud', { viewConfig: { targetUI: 3 } }); // 3 = HUD
        nt.feedRenderedContent('view_ic', { ramsesSceneId: 0x01000300, type: { contentType: 'HIGH_GUIDING' } });
        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000210, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'IC mini-map must not hide HUD when HUD contentType=NONE');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000200, type: { contentType: 1 } }); // 1 = HIGH_GUIDING
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_high_guiding');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false, 'GuidanceRenderedContent HIGH_GUIDING must yield HUD');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000201, type: { contentType: 'JUNCTION_VIEW' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_junction_view');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'contentType=NONE must immediately restore HUD');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);

        // Waze-on-Cluster HUD projection active -> overlays hud_main on top of Waze's 0x323 HUD map and hides only hud_nav!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' }));
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.wocHudShowing, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'Waze HUD shares 0x323 and must not trigger 0x300 mini-map yield');
        r.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false);
        assert.strictEqual(r.lastSummary.wocHudOverlay, true);
        assert.strictEqual(r.layers.hud_main.visible, true, 'hud_main must stay visible overlaid on Waze HUD projection');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'hud_nav must hide when Waze HUD map already shows turns');

        // Explicit yield_route mode still hides HUD metrics during Waze HUD if user asked to hide during route
        r.render(baseModel, { enabled: true, hudNavMode: 'yield_route' }, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 14. DSC 0x29 Hydraulic Brake Pressure UDS (DBE5 / DB29 / DBF5 / DBF6), 0 mph Floor Pedal & 30s Probe Log */
    await test('DSC 0x29 hydraulic brake UDS separates pedal EV regen from caliper friction, fills 20/20 at 0 mph & writes probe log', async () => {
        // Unit-check SGBD DSC_G30N 0xDBE5 (6x s16 * 0.1 bar), 0xDBF5 (pedal mm), and 0xDBF6 (regen Nm)
        // K1 = 12.0 bar (120 = 0x0078), K2 = 11.8 bar (0x0076), VA(@4) = 0.0 bar (0xFFFF = -0.1 noise -> 0), HA(@8) = 0.0 bar
        const regenOnlyFrame = [0x62, 0xDB, 0xE5, 0x00, 0x78, 0x00, 0x76, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        const decRegen = decodeDscPressure(0xDBE5, regenOnlyFrame);
        assert.strictEqual(decRegen.k1, 12.0);
        assert.strictEqual(decRegen.wheelMax, 0, 'negative zero-offset noise 0xFFFF (-0.1 bar) must clamp to 0 bar');

        // Hard stop / floor pedal: K1 = 52.0 bar (520 = 0x0208), VA(@4) = 50.0 bar (500 = 0x01F4), HA(@8) = 38.0 bar (380 = 0x017C)
        const hardClampFrame = [0x62, 0xDB, 0xE5, 0x02, 0x08, 0x02, 0x08, 0x01, 0xF4, 0x00, 0x00, 0x01, 0x7C, 0x00, 0x00];
        const decClamp = decodeDscPressure(0xDBE5, hardClampFrame);
        assert.strictEqual(decClamp.wheelMax, 50.0);

        const pedDec = decodeDscPedal([0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x32, 0x03, 0xE8]); // 25.00mm, null=0.50mm, leer=10.00mm
        assert(Math.abs(pedDec.wegIstMm - 25.0) < 0.01 && Math.abs(pedDec.wegLeerMm - 10.0) < 0.01);
        const regDec = decodeDscRegen([0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A]); // -400 Nm, -390 Nm
        assert.strictEqual(regDec.regenSollNm, -400);
        assert.strictEqual(regDec.regenIstNm, -390);

        // Live SignalHub + OverlayRenderer test:
        //   Step 1: Stopped at 0 mph pressing brake to floor (50 bar) -> fills 20/20 segments and renders "50 bar"
        //   Step 2: Moving at 55 km/h pressing brake lightly in Eco Pro (K1=12 bar simulator, VA=0 bar, EV regen -18 kW) -> 0/20 segments!
        //   Step 3: Pressing deeper past regen limit (VA=18 bar) -> lights 8/20 segments + "18 bar"!
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-probe-test-'));
        const probeFile = path.join(tmpDir, 'probe.log');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let currentDbe5 = hardClampFrame;

        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: () => false,
            wake: () => {},
            cancel: () => {},
            async physical(ecu, sid, payload) {
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid !== 0x22) return null;
                const did = ((payload[0] << 8) | payload[1]);
                if (ecu === 0x29 && did === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x28, 0x50]; // DSC_G30N = 0F2850
                if (ecu === 0x29 && did === 0xDBE5) return currentDbe5;
                if (ecu === 0x29 && did === 0xDBF5) return [0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x00, 0x03, 0xE8];
                if (ecu === 0x29 && did === 0xDBF6) return [0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A];
                if (ecu === 0x07 && did === 0xDDBC) return [0x62, 0xDD, 0xBC, 0x02, 0xBC]; // 70.0%
                if (ecu === 0x07 && did === 0xDDB4) return [0x62, 0xDD, 0xB4, 0x8C, 0xA0]; // 360.0V
                if (ecu === 0x07 && did === 0xDD69) return [0x62, 0xDD, 0x69, 0x00, 0x00, 0x13, 0x88]; // +50.0A => -18.0 kW regen
                return null;
            },
        };

        const ctxStub = {
            dataDir: tmpDir,
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'phev' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'phev')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(tmpDir, 'no-ipc'),
            edriveWantedPath: path.join(tmpDir, 'wanted.json'),
            probeLogPath: probeFile,
        });
        hub.live.stage = 'D';
        hub.live.gear = 1;
        hub.live.speedKmh = 0;
        hub.live.driverBraking = true;
        hub.start();
        await hub.pollNow();

        const r = new OverlayRenderer({ allowPanel: true });
        const prof = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        const eff = { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false };

        // Step 1: 0 mph stopped in D, pedal to floor (50 bar) -> 20/20 segments lit!
        const snapFloor = hub.snapshot(Date.now());
        assert.strictEqual(snapFloor.dscBrake.sgbd, '0F2850');
        assert.strictEqual(snapFloor.brakeBar, 50.0);
        assert.strictEqual(snapFloor.brakeHold, false, '50 bar floor press must show full hydraulic bar, not 1-seg hold');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapFloor }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 20, 'depressing brake to floor at 0 mph (50 bar) must fill all 20/20 segments');

        // Step 2: Moving at 55 km/h, pure brake-pedal EV regen (K1=12 bar simulator, wheel VA=0 bar, -18 kW) -> 0/20 segments!
        hub.live.speedKmh = 55;
        hub.live.gear = 4;
        currentDbe5 = regenOnlyFrame;
        await hub.startProbe(180);
        await new Promise((res) => setTimeout(res, 220));
        const snapPurePedalRegen = hub.snapshot(Date.now());
        assert.strictEqual(snapPurePedalRegen.probeRemainingSec, 0, 'probe must be finished before Step 3');
        assert.strictEqual(snapPurePedalRegen.brakeBar, 0, 'decoupled wheel caliper 0 bar during pedal EV regen must report 0 bar');
        assert.strictEqual(snapPurePedalRegen.frictionG, 0, 'pure brake-pedal EV regen must keep frictionG = 0');
        assert.strictEqual(snapPurePedalRegen.pureRegen, true);
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapPurePedalRegen }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 0, 'pure brake-pedal EV regen must light 0 friction segments');

        // Step 3: Pressing deeper past regen limit at 55 km/h WITH driverBraking=false & NO probe running ->
        // dedicated 260ms dscTimer reads VA = 18.0 bar = 0x00B4 automatically and lights friction segments!
        hub.live.driverBraking = false;
        hub.live.pedalPct = 0;
        currentDbe5 = [0x62, 0xDB, 0xE5, 0x00, 0xDC, 0x00, 0xDC, 0x00, 0xB4, 0x00, 0x00, 0x00, 0x78, 0x00, 0x00];
        await new Promise((res) => setTimeout(res, 380));
        const snapBlend = hub.snapshot(Date.now());
        assert.strictEqual(snapBlend.brakeBar, 18.0, 'dedicated 260ms dscTimer must update brakeBar at 55 km/h even when driverBraking=false');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapBlend }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert(r.lastSummary.brakeLit >= 7 && r.lastSummary.brakeLit <= 9, '18 bar blended braking expected ~8/20 segments, got ' + r.lastSummary.brakeLit);

        // Step 4: Stepping back onto accelerator pedal (pedalPct = 12%) immediately clears caliperBar to 0!
        hub.live.pedalPct = 12;
        await new Promise((res) => setTimeout(res, 300));
        assert.strictEqual(hub.snapshot(Date.now()).brakeBar, 0, 'accelerating must zero caliperBar immediately');

        // Verify probe log file was written to both /tmp path and dataDir/brake-probe.log
        const logTxt = fs.readFileSync(probeFile, 'utf8');
        assert(logTxt.indexOf('0F2850') >= 0 && logTxt.indexOf('"regenIstNm":-390') >= 0, 'probe log must contain SGBD + DSC channels');
        assert(fs.existsSync(path.join(tmpDir, 'brake-probe.log')), 'probe log must also mirror to dataDir/brake-probe.log');

        hub.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 15. TPMS Display-Unit Scaling (No "FL 479psi"), Pure-JS PNG Cover Art, Right-Wing Media Widget & BC Stalk Cycling */
    await test('TPMS PSI raw 330/360 decodes to ~2.28/2.48 bar (never 479psi), PNG cover art decodes, and BC stalk cycles right_widget', async () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', unitSystem: 'us' }, get: (k) => (k === 'demo' ? 'off' : 'us') },
            signals: null,
        }, { diagLink: { available: false, stats: {} }, ipcDir: path.join(os.tmpdir(), 'no-ipc-' + process.pid) });

        // Simulate G30 US car reporting TPMS raw 330 (33.0 psi) & target 360 (36.0 psi)
        hub._updateTpms('pressure', {
            actualValuePressureTyreFLH: 330, actualValuePressureTyreFRH: 340,
            actualValuePressureTyreRLH: 350, actualValuePressureTyreRRH: 350,
        });
        hub._updateTpms('target', {
            targetPressureTyreFLH: 360, targetPressureTyreFRH: 360,
            targetPressureTyreRLH: 380, targetPressureTyreRRH: 380,
        });
        hub._updateTpms('temp', { actualValueTemperatureTyreFLH: 78 + 40 }); // 78F -> ~25.6C
        const fl = hub.live.tpms.FL;
        assert(fl.pressureBar > 2.20 && fl.pressureBar < 2.35, '330 raw in PSI mode must decode to ~2.28 bar, got ' + fl.pressureBar);
        assert(fl.targetBar > 2.42 && fl.targetBar < 2.55, '360 raw in PSI mode must decode to ~2.48 bar, got ' + fl.targetBar);
        assert(fl.tempC > 22 && fl.tempC < 29, '78F tire temp must convert to ~25.6C, got ' + fl.tempC);
        const ast = { _v12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: hub.live.tpms }, unitsMod.US_PRESET, ast, 1000), null,
            '33 psi vs 36 psi target (3 psi diff) must NEVER trigger false "FL 479psi" red alert');

        // Verify pure-JS PNG decoder + full-wing gauge-edge backdrop + multi-chunk HmiMediaState.coverArt + 3-row title + pagination
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        const thumb = decodeCoverThumb(iconPng, 144);
        assert(thumb && thumb.w === 144 && thumb.h === 144 && thumb.d.length === 144 * 144 * 4, 'PNG cover must decode to 144x144 RGBA');
        const bg = buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 });
        assert(bg && bg.length === 536 * 516 * 4, 'stock gauge-edge backdrop must render across 536x516 widget canvas');
        assert.strictEqual(buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 }), bg, 'backdrop must be cached per track');
        // Verify backdrop reaches right-wing outer bezel (world 1700, 355 -> local 448, 267) at uniform translucency without darkened border!
        const wingSampleOff = (267 * 536 + 448) * 4;
        assert(bg[wingSampleOff + 3] >= 65, 'right-wing cover backdrop must extend smoothly to outer gauge edge, got alpha=' + bg[wingSampleOff + 3]);

        // BMW 3-row podcast/song PlayerMetadata: firstLineType=ARTIST, secondLineType=ALBUM, threeRowText=Episode Title
        const parsedPodcast = parseHmiPlayerMetadata({
            firstLineText: 'Freakonomics Radio',
            firstLineType: 1, // ARTIST
            secondLineText: 'October 16',
            secondLineType: 2, // ALBUM
            threeRowText: 'Freakonomics Radio\nOctober 16\n691. Is This What a Healthy Economy Looks Like?',
            uiType: 2,
        });
        assert.strictEqual(parsedPodcast.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(parsedPodcast.artist, 'Freakonomics Radio');
        assert.strictEqual(parsedPodcast.explicitTitle, true);

        const mt = new MediaTracker();
        // When HmiMediaState omits threeRowText (ARTIST + ALBUM only) while CarPlayMedia has TITLE, snapshot must pick CarPlay TITLE!
        mt.feedMediaPlayerState('PLAYER_STATE_PLAY', 9900);
        mt.feedMediaPlayerMetadata([
            { key: 3, value: { stringValue: '691. Is This What a Healthy Economy Looks Like?' } },
            { key: 5, value: { stringValue: 'Freakonomics Radio' } },
        ], 9950);
        mt.feedHmiMetadata({ firstLineText: 'Freakonomics Radio', secondLineText: 'October 16', firstLineType: 1, secondLineType: 2 }, 10000);
        mt.feedHmiProgress({ elapsed: 84000, total: 230000, hasProgress: true }, 10000);
        // Split PNG into 2 chunks to exercise multi-chunk CoverArt reassembly
        const half = Math.floor(iconPng.length / 2);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: 0, coverArt: iconPng.slice(0, half) }, true), false);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: half, coverArt: iconPng.slice(half) }, true), true);

        let mSnap = mt.snapshot(12000, false);
        assert.strictEqual(mSnap.active, true);
        assert.strictEqual(mSnap.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(mSnap.artist, 'Freakonomics Radio');
        assert(mSnap.cover && mSnap.cover.w === 176);
        assert.strictEqual(mSnap.page, 'media');

        // Verify long title shrinks to 22px min and paginates smoothly over time (never truncating permanently)
        const testCv = new Canvas(456, 396);
        const pg0 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 500);
        const pg1 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 4200);
        assert.strictEqual(pg0.size, 22);
        assert(pg0.pages >= 2 && pg0.page === 0 && pg1.page === 1, 'long title must paginate cleanly across segments');
        assert(pg0.text !== pg1.text && pg1.text.indexOf('Looks') >= 0);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 60, rpm: 0, hvKw: 12.4, soc: 76, erangeKm: 28, frangeKm: 310, tripDistKm: 19.4, gearboxOilC: 84, battTempC: 25, v12: 14.1, stage: 'D', program: 'D', gear: 5, frictionG: 0.24, brakeBar: 20, media: mSnap },
        };
        r.render(model, { enabled: true, rightWidgetMode: 'cycle', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.layers.right_widget.visible, true);

        // Verify non-shifting HUD Line 1 Efficiency + Gear alignment (uniform Row-2 band y=38..62):
        //   - Changing efficiency value ("3.8" -> "12.0" -> "--") keeps Gear "D5" pixel slice (x=110..146) identical!
        //   - Changing Stage P (no gear) <-> D5 keeps Efficiency pixel slice (x=0..108) identical!
        const grabHudSlice = (cv, x0, x1) => {
            const chunks = [];
            for (let y = 38; y < 62; y++) chunks.push(Buffer.from(cv.d.slice((y * cv.w + x0) * 4, (y * cv.w + x1) * 4)));
            return Buffer.concat(chunks);
        };
        const gearSliceA = grabHudSlice(r.layers.hud_main.cv, 110, 146);
        const effSliceA = grabHudSlice(r.layers.hud_main.cv, 0, 108);

        model.efficiency.evKmPerKwh = 21.5; // "12.0 mi/kWh" (wider digits)
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12050);
        assert.strictEqual(Buffer.compare(gearSliceA, grabHudSlice(r.layers.hud_main.cv, 110, 146)), 0,
            'Gear D5 on HUD Row 1 must NOT shift when efficiency changes width');

        model.efficiency.evKmPerKwh = 6.1;
        model.telemetry.stage = 'P';
        model.telemetry.gear = null;
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12100);
        assert.strictEqual(Buffer.compare(effSliceA, grabHudSlice(r.layers.hud_main.cv, 0, 108)), 0,
            'Efficiency on HUD Row 1 must NOT shift when Gear disappears in Park');
        model.telemetry.stage = 'D';
        model.telemetry.gear = 5;

        // Cycle 1: KombiIF.statusKombiSelection change -> flips page 'media' -> 'efficiency'
        mt.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 10 }, 12000); // baseline
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 11 }, 12500), true);
        mSnap = mt.snapshot(12500, false);
        assert.strictEqual(mSnap.page, 'efficiency');
        model.telemetry.media = mSnap;
        const twoPageSet = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: false, widgetHealth: false };
        r.render(model, twoPageSet, 12500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency');
        assert.strictEqual(r.layers.right_widget.visible, true);

        // Cycle 2: Left-stalk BC button bit 0x40 pulse (0 -> 0x40 -> 0) -> flips 'efficiency' -> 'off'
        mt.feedStalk({ operationColumnStalks: 0 }, 13000); // baseline rest
        mt.feedStalk({ operationColumnStalks: 0x40 }, 13100); // press BC bit
        assert.strictEqual(mt.feedStalk({ operationColumnStalks: 0 }, 13220), true); // release
        mSnap = mt.snapshot(13220, false);
        assert.strictEqual(mSnap.page, 'performance');
        model.telemetry.media = mSnap;
        r.render(model, twoPageSet, 13220);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.layers.right_widget.visible, false);

        // Cycle 3: Quick double-tap of left-stalk HBA button must NOT cycle right_widget; genuine BC click cycles back to 'media'
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14000);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14080);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14200);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14280);
        await new Promise((res) => setTimeout(res, 700));
        mSnap = mt.snapshot(15100, false);
        assert.strictEqual(mSnap.bcStep, 2, 'double-tap HBA button fallback must be removed');
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 12 }, 15150), true);
        mSnap = mt.snapshot(15150, false);
        model.telemetry.media = mSnap;
        r.render(model, twoPageSet, 15150);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '3rd genuine BC click must cycle right_widget back to media');

        // Cycle 4: Hardware-verified 0x40 BC bitmask reliability regression checks:
        const mtRel = new MediaTracker();
        mtRel.feedStalk({ operationColumnStalks: 0 }, 1000, 'stalk');
        // 4a. BC bit 0x40 short tap during BLINKEN_AUS & staggered Complete frame registers on release
        mtRel.feedTurnSignal({ controlIndicateDirection: 'BLINKEN_AUS', activeFunctionIndicateDirection: 'BLINKEN_AUS' }, 1050);
        mtRel.feedStalk({ operationColumnStalks: 0x40 }, 1100, 'stalk');
        mtRel.feedTurnSignal({ controlIndicateDirection: 0, activeFunctionIndicateDirection: 0 }, 1130);
        assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0 }, 1140, 'stalk_complete'), false);
        assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0 }, 1180, 'stalk'), true,
            'BC press (0x40) during BLINKEN_AUS heartbeat & staggered Complete frame must register on release');
        assert.strictEqual(mtRel.bcClicks, 1);

        // 4b. Cross-source delayed KombiIF status update within 650ms must NOT double-count,
        //     and PackContent-only popup changes must NOT trigger once PackBC is seen!
        mtRel.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 1 }, 1000);
        assert.strictEqual(mtRel.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 2 }, 1450), false,
            'delayed KombiIF update 270ms after stalk_bc must not double-count');
        assert.strictEqual(mtRel.feedKombiSelection({ statusActivationInstrumentPackContent: 9, statusActivationInstrumentPackBC: 2 }, 3000), false,
            'PackContent-only popup change without PackBC change must not trigger BC cycle');
        assert.strictEqual(mtRel.bcClicks, 1);

        // 4c. Long press (> 1200ms trip reset) must NOT trigger BC page cycle!
        mtRel.feedStalk({ operationColumnStalks: 0x40 }, 3500, 'stalk');
        assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0x40 }, 4200, 'stalk'), false, 'held BC does not fire early');
        assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0 }, 4900, 'stalk'), false, 'long-press (>1200ms) trip reset must not cycle widget');
        assert.strictEqual(mtRel.bcClicks, 1);

        // 4d. High-beam flash (0x04), steady high-beam (0x08), turn signals (0x01/0x02), and HBA must NEVER trigger BC
        [0x01, 0x02, 0x04, 0x08, 0x05].forEach((bits, idx) => {
            const t0 = 5500 + idx * 300;
            assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: bits }, t0, 'stalk'), false);
            assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0 }, t0 + 100, 'stalk'), false,
                'non-BC stalk bits 0x' + bits.toString(16) + ' must never trigger BC');
        });
        // Simultaneous turn signal + BC press (0x41 -> 0x01) still detects BC bit cleanly!
        mtRel.feedStalk({ operationColumnStalks: 0x41 }, 7500, 'stalk');
        assert.strictEqual(mtRel.feedStalk({ operationColumnStalks: 0x01 }, 7620, 'stalk'), true,
            'BC tap while turn indicator is active (0x41 -> 0x01) must still register');
        assert.strictEqual(mtRel.bcClicks, 2);

        // Fallback rendering when audio source has no cover art or is inactive
        model.telemetry.media = { active: true, title: 'FM 88.5 KQED', artist: 'Live Radio', cover: null, playing: true, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15200);
        assert.strictEqual(r.layers.right_widget.visible, true, 'right_widget visible for no-cover active media');
        model.telemetry.media = { active: false, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15300);
        assert.strictEqual(r.layers.right_widget.visible, true, 'right_widget visible for inactive media standby');
        mt.stop();
    });

    /* 16. v0.7.1: Int64 CoverArt Update (Never Stuck), CJK Title/Artist Rendering, Widget Checkboxes & Charging Finish Time + Power Meter */
    await test('v0.7.1: Int64 coverArt updates across tracks, mid-track cover recovery, Chinese/Japanese titles & Charging power meter', async () => {
        // A. Cover art must NEVER stick when BMW sends Int64 object coverArtId ({ high: 0, low: 1 }) or reuses IDs!
        const mt = new MediaTracker();
        const cvBlue = new Canvas(64, 64);
        cvBlue.clear('#1d4ed8');
        const pngBlue = cvBlue.png();
        const cvRed = new Canvas(64, 64);
        cvRed.clear('#dc2626');
        const pngRed = cvRed.png();

        mt.feedHmiMetadata({ firstLineText: 'Blue Track', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1 }, 1000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngBlue.length, offset: 0, coverArt: pngBlue }, true), true);
        let snap1 = mt.snapshot(1050, false);
        assert(snap1.cover && snap1.cover.d[2] > snap1.cover.d[0], 'first cover must be blue');

        mt.feedHmiMetadata({ firstLineText: 'Red Track', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1 }, 2000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, true), true);
        let snap2 = mt.snapshot(2050, false);
        assert(snap2.coverRev > snap1.coverRev && snap2.cover.id !== snap1.cover.id, 'second track cover must invalidate Int64 collision cache');
        assert(snap2.cover.d[0] > snap2.cover.d[2], 'second cover must update to red artwork');

        // A2. Mid-track initial connect recovery: initial empty totalSize=0 frame must NOT poison refetch,
        //     and bounded retry must pull coverArt automatically when already playing mid-track on connect!
        const mtMid = new MediaTracker();
        let coverQueries = 0;
        mtMid.start({
            signals: {
                watch(iface, _inst, handlers) {
                    if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') {
                        // Simulate mid-track connect where metadata arrives before coverArt is ready
                        handlers.playerMetadata({ firstLineText: 'Mid-Track Song', firstLineType: 3, secondLineText: 'Mid Artist', secondLineType: 1 });
                        handlers.coverArt({ coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] });
                        return Promise.resolve({
                            proxy: {
                                getValue(field) {
                                    if (field === 'coverArt') {
                                        coverQueries++;
                                        if (coverQueries === 1) return Promise.resolve({ coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] });
                                        return Promise.resolve({ coverArtId: 9, totalSize: pngBlue.length, offset: 0, coverArt: pngBlue });
                                    }
                                    return Promise.resolve(null);
                                },
                            },
                            shutdown() {},
                        });
                    }
                    return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                },
            },
        }, { info() {}, warn() {} }, { skipStalk: true, coverRetryDelaysMs: [60, 120, 240] });
        await new Promise((res) => setTimeout(res, 450));
        assert(coverQueries >= 2, 'mid-track connect must retry coverArt automatically after initial empty frame, got queries=' + coverQueries);
        assert(mtMid.cover && mtMid.cover.d[2] > mtMid.cover.d[0], 'mid-track connect must decode recovered album art without skipping tracks');
        assert.strictEqual(mtMid._coverRefetchTimer, null, 'cover retry timer must stop immediately once album art loads');

        // A3. Failing CarPlay COVER_FILE path must NEVER cancel an in-flight SOME/IP coverArt decode
        mtMid.feedHmiMetadata({ firstLineText: 'Race Track', firstLineType: 3, secondLineText: 'Race Artist', secondLineType: 1 }, 5000);
        mtMid.feedHmiCoverArt({ coverArtId: 10, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, false);
        mtMid._loadCoverFile('/nonexistent/cluster-metrics-missing-cover.jpg');
        await new Promise((res) => setTimeout(res, 110));
        assert(mtMid.cover && mtMid.cover.d[0] > mtMid.cover.d[2], 'failed COVER_FILE lookup must never cancel in-flight SOME/IP coverArt decode');
        mtMid.stop();

        // B. Chinese & Japanese title/artist preservation (never "[Track]") + Canvas glyph rendering + CJK pagination
        const jpTitle = '\u591c\u306b\u99c6\u3051\u308b'; // "Yoru ni Kakeru"
        const cnTitle = '\u4e03\u91cc\u9999'; // "Qilixiang"
        const cnArtist = '\u5468\u6770\u502b'; // "Jay Chou" (TC)
        mt.feedHmiMetadata({ firstLineText: jpTitle, firstLineType: 3, secondLineText: 'YOASOBI', secondLineType: 1 }, 3000);
        const jpSnap = mt.snapshot(3050, false);
        assert.strictEqual(jpSnap.title, jpTitle, 'Japanese Hiragana/Kanji title must be preserved');
        assert.strictEqual(jpSnap.artist, 'YOASOBI');

        mt.feedHmiMetadata({ firstLineText: cnTitle + ' - ' + cnArtist, firstLineType: 3, secondLineText: cnArtist, secondLineType: 1 }, 4000);
        const cnSnap = mt.snapshot(4050, false);
        assert(cnSnap.title.indexOf(cnTitle) >= 0 && cnSnap.title.indexOf('[Track]') === -1, 'Chinese SC+TC title must never degrade to [Track]');
        assert.strictEqual(cnSnap.artist, cnArtist);

        const cjkTestCv = new Canvas(536, 516);
        const longJp = '\u3053\u308c\u306f\u3068\u3066\u3082\u9577\u3044\u65e5\u672c\u8a9e\u306e\u66f2\u540d\u30c6\u30b9\u30c8\u3067\u3059\u5168\u90e8\u8868\u793a\u3055\u308c\u307e\u3059';
        const cjkPg0 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 500);
        const cjkPg1 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 4200);
        assert(cjkPg0.pages >= 2 && cjkPg0.text !== cjkPg1.text, 'long CJK title must paginate cleanly across character boundaries');

        // Render Chinese/Japanese track onto right_widget and verify non-empty painted glyph pixels in title & artist rows!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: 0.4, soc: 68, erangeKm: 26, frangeKm: 390,
                stage: 'P', program: 'D', gear: 0, frictionG: 0, brakeBar: 0,
                media: Object.assign({}, snap2, { title: jpTitle + ' (' + cnTitle + ')', artist: cnArtist + ' / YOASOBI' }),
                charging: { active: false, plugConnected: false },
            },
        };
        r.render(model, { enabled: true, widgetMedia: true, widgetTrip: true }, 4100);
        assert.strictEqual(r.layers.right_widget.rect.x, 1244, 'right_widget shifted to x=1244 (cover top-left at world 1376,164)');
        let titleGlyphPixels = 0;
        let artistGlyphPixels = 0;
        const rwCv = r.layers.right_widget.cv;
        for (let y = 308; y <= 346; y++) {
            for (let x = 90; x <= 340; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 210 && rwCv.d[o + 1] > 210 && rwCv.d[o + 2] > 210 && rwCv.d[o + 3] > 200) titleGlyphPixels++;
            }
        }
        for (let y = 354; y <= 390; y++) {
            for (let x = 90; x <= 340; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 165 && rwCv.d[o + 1] > 170 && rwCv.d[o + 3] > 200) artistGlyphPixels++;
            }
        }
        assert(titleGlyphPixels > 120 && artistGlyphPixels > 80,
            'Chinese & Japanese glyphs must draw crisp bright pixels (title=' + titleGlyphPixels + ', artist=' + artistGlyphPixels + ')');

        // C. Checkbox cycling + Charge detection + Charging widget lock + Charging speed hero meter
        const allWidgetsOff = { enabled: true, widgetMedia: false, widgetEfficiency: false, widgetPerformance: false, widgetHealth: false };
        r.render(model, allWidgetsOff, 4200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'all widget checkboxes unchecked -> right_widget off when not charging');
        assert.strictEqual(r.layers.right_widget.visible, false);

        const chgRaw = {
            wirePlugged: true, lscStatus: 'active',
            endHour: 23, endMin: 45, residualMin: 95, maxAmps: 16, targetSoc: 100, _shorePowerSince: 0,
        };
        const chgOn = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 68, stage: 'P' }, 5000);
        assert.strictEqual(chgOn.active, true);
        assert.strictEqual(chgOn.finishTimeText, '23:45');
        assert.strictEqual(chgOn.remainText, '1h 35m');
        assert.strictEqual(chgOn.chargeKw, 3.5);

        model.telemetry.hvKw = -3.5;
        model.telemetry.charging = chgOn;
        // Even with all normal widgets off, charging forces rightWidgetPage='charging'!
        r.render(model, allWidgetsOff, 5100);
        assert.strictEqual(r.lastSummary.isCharging, true);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging widget must auto-activate and cannot be turned off while charging');
        assert.strictEqual(r.layers.right_widget.visible, true);
        assert.strictEqual(r.lastSummary.hero.value, '+3.5', 'below_speed must replace -- mi/kWh with charging speed +kW');
        assert.strictEqual(r.lastSummary.hero.bolt, true, 'charging speed hero must display lightning bolt');
        assert.strictEqual(r.lastSummary.hero.unit, 'kW');
        assert.strictEqual(r.lastSummary.subText, 'CHARGING 16A');

        // When car finishes/unplugs (not charging), charging widget automatically disables
        const chgOff = computeChargingState({ wirePlugged: false, lscStatus: 'done', _shorePowerSince: 0 }, { speedKmh: 0, rpm: 0, hvKw: 0.1, soc: 100, stage: 'P' }, 6000);
        assert.strictEqual(chgOff.active, false);
        model.telemetry.charging = chgOff;
        model.telemetry.hvKw = 0.2;
        r.render(model, allWidgetsOff, 6100);
        assert.strictEqual(r.lastSummary.isCharging, false);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'charging widget must disable automatically when not charging');
        mt.stop();
    });

    /* 17. Lead-Car Headway HUD, 12V Battery SoC %, PHEV-Only HV Gauge SoC, Cabin Temp Car-Box & On-Demand Signal Gating */
    await test('Lead-car headway HUD, 12V SoC %, PHEV-only HV gauge SoC, cabin temp car-box, and dynamic on-demand signal teardown', async () => {
        // A. Pure signal decoders: 12V SoC %, Cabin Temp, and LeadVehicleTracker
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 86 }), 86);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 0 }), 0);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 255 }), null, '255 invalid must return null');

        assert.strictEqual(decodeCabinTemp({ temperatureInside: 160 }), 22.0); // 160 * 0.1 + 6.0 = 22.0C (72F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 146 }), 20.6); // Real G30 road-test raw=146 -> 20.6C (69F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 154 }), 21.4); // Real G30 road-test raw=154 -> 21.4C (71F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 0 }), 6.0);
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 255 }), null, '255 invalid must return null');

        const lt = new LeadVehicleTracker();
        assert.strictEqual(lt.snapshot(100, 1000).active, false);
        // Feed DataFrontVehicle: 576 * 0.0625 = 36.0m at 72 km/h (20 m/s) -> 1.80s headway
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 576, qualifierEventDataFunctionFrontVehicle: 0 }, 1000);
        let lSnap = lt.snapshot(72, 1050);
        assert.strictEqual(lSnap.active, true);
        assert(Math.abs(lSnap.gapM - 36.0) < 0.01);
        assert(Math.abs(lSnap.headwaySec - 1.8) < 0.02);

        // 500ms later, gap closes from 36.0m -> 31.0m (-5.0m in 0.5s = -10 m/s = -36 km/h closing)
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 496, qualifierEventDataFunctionFrontVehicle: 0 }, 1500);
        lSnap = lt.snapshot(72, 1520);
        assert(lSnap.relSpeedKmh < -20, 'closing gap must yield negative relSpeedKmh, got ' + lSnap.relSpeedKmh);
        const hwFmt = formatLeadHeadwayParts(lSnap, unitsMod.US_PRESET, 'full');
        assert.strictEqual(hwFmt.primaryStr, '1.6s');
        assert(hwFmt.secDistStr.indexOf('ft') > 0);
        assert(hwFmt.deltaStr.indexOf('-') === 0 && hwFmt.deltaStr.indexOf('mph') > 0, 'closing speed must format in mph');

        // Below 12 km/h creep: headwaySec is null so primary readout shows distance cleanly instead of 9.9s noise
        const creepSnap = lt.snapshot(5, 1600);
        assert.strictEqual(creepSnap.headwaySec, null);
        const creepFmt = formatLeadHeadwayParts(creepSnap, unitsMod.METRIC_PRESET, 'compact');
        assert.strictEqual(creepFmt.primaryStr, '31 m');
        assert.strictEqual(creepFmt.secDistStr, '');
        assert.strictEqual(creepFmt.deltaStr, '');

        // Staleness > 2.5s or explicit EVENT_DATA_NOT_AVAILABLE clears lead vehicle immediately
        assert.strictEqual(lt.snapshot(72, 4200).active, false, 'stale radar data >2.5s must auto-hide');
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 400, qualifierEventDataFunctionFrontVehicle: 0 }, 4500);
        assert.strictEqual(lt.snapshot(72, 4550).active, true);
        lt.feedDataFront({ frontVehicleObjectID: 255, frontVehicleGapX: 4095, qualifierEventDataFunctionFrontVehicle: 2 }, 4600);
        assert.strictEqual(lt.snapshot(72, 4620).active, false, 'EVENT_DATA_NOT_AVAILABLE must clear lead vehicle immediately');

        // B. OverlayRenderer: PHEV-only hv_soc_gauge, cabin_temp toggle, and hud_headway geometry across nudges
        const r = new OverlayRenderer({ allowPanel: true });
        const phevModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: 0, hvKw: 14.0, soc: 68, soc12: 86, v12: 14.0, cabinTempC: 22.0,
                stage: 'D', program: 'D', gear: 6,
                leadVehicle: { active: true, gapM: 32.0, headwaySec: 1.2, relSpeedKmh: -11.0, status: 'ok' },
            },
        };

        [-40, 0, 40].forEach((nudge) => {
            r.render(phevModel, { enabled: true, hudHeadway: 'full', hudNudgeX: nudge, hudNudgeY: nudge }, 5000);
            const hwL = r.layers.hud_headway;
            assert(hwL && hwL.visible, 'hud_headway must be visible when leadVehicle.active=true');
            const hudIssues = visible.check([{ id: 'hud_headway', x: hwL.rect.x, y: hwL.rect.y, w: hwL.rect.w, h: hwL.rect.h }], 'hud');
            assert.strictEqual(hudIssues.length, 0, 'hud_headway must pass visible.check at nudge=' + nudge + ': ' + hudIssues.join(', '));
            assert(hwL.rect.y + hwL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_headway must stay strictly above ACC y=202');
            assert(hwL.rect.x + hwL.rect.w < visible.HUD_STOCK_NAV[0], 'hud_headway must stay strictly left of HUD nav x=405');
        });

        // Turning off hudHeadway or having no lead car hides hud_headway
        r.render(phevModel, { enabled: true, hudHeadway: 'off' }, 5100);
        assert.strictEqual(r.layers.hud_headway.visible, false, 'hudHeadway=off must hide hud_headway');

        // PHEV vs ICE: hv_soc_gauge MUST be hidden on ICE cars even if soc were present!
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must show hv_soc_gauge');
        const iceModel = Object.assign({}, phevModel, {
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
        });
        r.render(iceModel, { enabled: true, hvSocGauge: true }, 5200);
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'ICE cars must NEVER render hv_soc_gauge over their oil-temp gauge');

        // Turning off cabinTempDisplay hides cabin_temp
        r.render(phevModel, { enabled: true, cabinTempDisplay: false, hvSocGauge: false }, 5300);
        assert.strictEqual(r.layers.cabin_temp.visible, false, 'cabinTempDisplay=false must hide cabin_temp');
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'hvSocGauge=false must hide hv_soc_gauge');

        // C. Strict On-Demand Subscription Gating (`SignalHub.syncDemand` tears down disabled SOME/IP watchers)
        const watched = {};
        const shutdownCounts = {};
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const fakeSignals = {
            watch(iface) {
                watched[iface] = (watched[iface] || 0) + 1;
                return Promise.resolve({
                    iface,
                    available: true,
                    shutdown() {
                        shutdownCounts[iface] = (shutdownCounts[iface] || 0) + 1;
                        return Promise.resolve();
                    },
                });
            },
        };
        const settingsValues = {
            enabled: true,
            demo: 'off',
            displayTarget: 'both',
            hudHeadway: 'full',
            cabinTempDisplay: true,
            widgetMedia: true,
            widgetTrip: true,
        };
        const demandHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: settingsValues, get: (k) => settingsValues[k] },
            signals: fakeSignals,
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'no-ipc-demand-' + process.pid) });

        demandHub.start();
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(demandHub.activeWatchers().media, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1);

        // Turn OFF hudHeadway, cabinTempDisplay, and right-wing widgets -> proxies MUST shut down!
        settingsValues.hudHeadway = 'off';
        settingsValues.cabinTempDisplay = false;
        settingsValues.widgetMedia = false;
        settingsValues.widgetTrip = false;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, false);
        assert.strictEqual(demandHub.activeWatchers().climate, false);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, false);
        assert.strictEqual(demandHub.activeWatchers().media, false);
        assert.strictEqual(shutdownCounts['de.bmw.dass.GapVehicleAhead'], 1, 'GapVehicleAhead proxy must be shut down when hudHeadway=off');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.Climate2'], 1, 'Climate2 proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1, 'ClimateMaster proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.hmi.hmimediastate.HmiMediaState'], 1, 'HmiMediaState proxy must be shut down when right widgets are off');

        // Re-enabling hudHeadway & cabinTempDisplay cleanly re-subscribes
        settingsValues.hudHeadway = 'compact';
        settingsValues.cabinTempDisplay = true;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 2);

        demandHub.stop();
    });

    /* 18. BMW MainApp & MGU Store OAP Package Manifest + JS Entry Validation */
    await test('OAP package manifest, RHMI XML/JSON parity, and JS entry validation (MainApp installer rules)', () => {
        const srcDir = path.join(ROOT, 'dist', 'cluster_metrics', 'source');
        assert(fs.existsSync(srcDir), 'dist/cluster_metrics/source must exist (run npm run build first)');

        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));

        // MainApp package.json manifest schema & JS entry point requirements
        assert.strictEqual(pkg.name, 'cluster_metrics');
        assert.strictEqual(pkg.version, appSpec.version);
        assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json version must be strict x.y.z semver');
        assert.strictEqual(pkg.main, 'javascript/app.js', 'package.json MUST declare main: "javascript/app.js" for MainApp');
        assert(fs.statSync(path.join(srcDir, pkg.main)).isFile(), 'package.json main entry file must exist in package');
        assert.strictEqual(pkg.private, false, 'package.json must set private: false');
        assert(typeof pkg.author === 'string' && pkg.author.length > 0, 'package.json must carry string author');
        assert(typeof pkg.license === 'string' && pkg.license.length > 0, 'package.json must carry string license');
        assert(pkg.engines && typeof pkg.engines.node === 'string', 'package.json must carry engines.node');
        assert.strictEqual(pkg.mguAppStartType, 'autostart', 'cluster_metrics must declare mguAppStartType: "autostart"');
        assert.deepStrictEqual(pkg.mguHmi, ['ID7']);

        const oap = pkg.oapAppSettings;
        assert(oap && typeof oap === 'object', 'oapAppSettings must be present');
        assert.strictEqual(oap.someipManifest, 'manifest.json');
        assert(/^[A-Z0-9]{4}$/.test(oap.loggingId), 'oapAppSettings.loggingId must be 4 uppercase chars');

        // permissions.json & npm-shrinkwrap.json
        const perms = JSON.parse(fs.readFileSync(path.join(srcDir, 'permissions.json'), 'utf8'));
        assert(Array.isArray(perms.masterAccessTable) && Array.isArray(perms.masterRegistrationTable),
            'permissions.json must define masterAccessTable and masterRegistrationTable');
        const shrink = JSON.parse(fs.readFileSync(path.join(srcDir, 'npm-shrinkwrap.json'), 'utf8'));
        assert.strictEqual(shrink.name, pkg.name);
        assert.strictEqual(shrink.version, pkg.version);

        // SOME/IP manifest.json (+ local G30 interface catalog check when available)
        const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
        assert(manifest.proxies && typeof manifest.proxies === 'object');
        assert(manifest.services && typeof manifest.services === 'object');

        const g30CatalogPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatalogPath)) {
            const rawCat = fs.readFileSync(g30CatalogPath, 'utf8');
            const db = JSON.parse(rawCat.slice(rawCat.indexOf('{')));
            const problems = [];
            const members = (ifData, key, depth) => {
                const base = ifData.extends && depth < 20 ? db.interfaces[ifData.extends] : null;
                return Object.assign({}, base ? members(base, key, depth + 1) : {}, ifData[key]);
            };
            Object.keys(manifest.proxies).forEach((id) => {
                const ifData = db.interfaces[id];
                if (!ifData) { problems.push(id + ': missing interface'); return; }
                const cfg = manifest.proxies[id];
                if (cfg === '*') return;
                const inst = cfg.instances;
                if (inst && inst !== '*') {
                    (Array.isArray(inst) ? inst : [inst]).forEach((n) => {
                        if (!/\$\{userId\}/.test(n) && !(db.instanceIDs[id] && db.instanceIDs[id][n])) {
                            problems.push(id + ': missing instance ' + n);
                        }
                    });
                }
                const fields = members(ifData, 'fields', 0);
                Object.keys(cfg.attributes || {}).forEach((fn) => {
                    const fd = fields[fn];
                    if (!fd) { problems.push(id + ': missing field ' + fn); return; }
                    const mode = String(cfg.attributes[fn]);
                    [['r', 'getter'], ['w', 'setter'], ['s', 'notifier']].forEach((pair) => {
                        if (mode.indexOf(pair[0]) >= 0 && !fd[pair[1]]) {
                            problems.push(id + '.' + fn + ': missing ' + pair[1]);
                        }
                    });
                });
                const methods = members(ifData, 'methods', 0);
                (cfg.methods || []).forEach((mn) => { if (!methods[mn]) problems.push(id + ': missing method ' + mn); });
                const events = members(ifData, 'events', 0);
                (cfg.broadcasts || []).forEach((bn) => { if (!events[bn]) problems.push(id + ': missing broadcast ' + bn); });
            });
            assert.deepStrictEqual(problems, [], 'SOME/IP manifest problems against G30 catalog: ' + problems.join('; '));
        }

        // RHMI application.xml <-> uiDescription.json parity
        const id7Dir = path.join(srcDir, 'rhmiData', 'uiDescriptions', 'ID7');
        const xml = fs.readFileSync(path.join(id7Dir, 'application.xml'), 'utf8');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(id7Dir, 'uiDescription.json'), 'utf8'));
        assert.strictEqual(uiDesc.schemaVersion, '1.3.0');
        assert(xml.indexOf('<property id="1"') < 0, 'application.xml should not emit custom property id="1" on stock widgets');

        // Compile-check every packaged .js file as a CommonJS module (as oap_link.nodeCheck does)
        const walkJs = (dir, acc) => {
            fs.readdirSync(dir).forEach((n) => {
                const p = path.join(dir, n);
                if (fs.statSync(p).isDirectory()) walkJs(p, acc);
                else if (n.endsWith('.js')) acc.push(p);
            });
            return acc;
        };
        const packagedJs = walkJs(srcDir, []);
        assert(packagedJs.length >= 20);
        packagedJs.forEach((f) => {
            const text = fs.readFileSync(f, 'utf8');
            new vm.Script(Module.wrap(text), { filename: f });
        });
    });

    /* 19. v0.8.2: Cabin Temp Option A + HVAC Mode Color Coding & Non-Redundant Charging Widget */
    await test('v0.8.2: Cabin Temp Option A + HVAC color coding (AC blue, Fan white, Heating orange) & de-duplicated Charging widget', () => {
        // A. HVAC thermal mode classifier (Climate2 + ClimateMaster)
        let hs = createHvacState();
        assert.strictEqual(resolveHvacMode(hs, 22.0), null, 'empty HVAC state must return null (white fallback)');

        // Summer AC cooling: ClimateMaster ON + AC ON + target 20C while cabin is 25C
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: true }]);
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: true }]);
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 20.0 }]);
        assert.strictEqual(resolveHvacMode(hs, 25.0), 'cooling');

        // Winter AUTO cabin warming: AC dehumidifier button stays ON, but cabin is 15.5C and target is 21.5C -> MUST be 'heating' (orange)!
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 21.5 }]);
        assert.strictEqual(resolveHvacMode(hs, 15.5), 'heating', 'winter AUTO heating with AC dehumidifier on must classify as heating');

        // Fan-only ventilation: AC button OFF, target near cabin temp -> 'fan' (white)
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: false }]);
        feedHvacClimate2(hs, 'statusAirConditionDRStatus', { statusBlowerSettingDR: 4, statusAirInjectionManifoldProgramDR: 'VENT' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'fan');

        // Front Defrost / HI override -> 'heating'; MAX AC override -> 'cooling'; System OFF -> 'off'
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_EIN' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'heating');
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_AUS' });
        feedHvacClimateMaster(hs, 'statusAirCondMaxAC', [{ operationZone: 'DRIVER', maxAirConditioning: true }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'cooling');
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: false }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'off');

        // B. Cabin Temp Option A pixel colors (Blue for cooling, White for fan/unknown, Orange for heating)
        assert.strictEqual(cabinHvacPalette('cooling').val, '#5bc8ff');
        assert.strictEqual(cabinHvacPalette('heating').val, '#ff9f43');
        assert.strictEqual(cabinHvacPalette('fan').val, '#f2f5fa');
        assert.strictEqual(cabinHvacPalette(null).val, '#f2f5fa');

        const r = new OverlayRenderer({ allowPanel: true });
        const countValuePixels = (cv) => {
            let blue = 0, orange = 0, white = 0;
            for (let y = 24; y <= 45; y++) {
                for (let x = 4; x < cv.w - 2; x++) {
                    const o = (y * cv.w + x) * 4;
                    const pr = cv.d[o], pg = cv.d[o + 1], pb = cv.d[o + 2], pa = cv.d[o + 3];
                    if (pa < 200) continue;
                    if (pb > pr + 60 && pg > 140) blue++;
                    else if (pr > pb + 90 && pg > 110) orange++;
                    else if (pr > 220 && pg > 220 && pb > 220) white++;
                }
            }
            return { blue, orange, white };
        };

        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, hvVolts: 364, soc: 68, soc12: 86, v12: 14.0,
                cabinTempC: 22.0, cabinHvacMode: 'cooling', stage: 'D', program: 'D', gear: 6,
            },
        };

        r.render(baseModel, { enabled: true }, 7000);
        const pxCool = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxCool.blue > 40 && pxCool.orange === 0, 'AC cooling must render blue cabin temp value pixels, got ' + JSON.stringify(pxCool));

        baseModel.telemetry.cabinHvacMode = 'heating';
        r.render(baseModel, { enabled: true }, 7100);
        const pxHeat = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxHeat.orange > 40 && pxHeat.blue === 0, 'Heating must render orange cabin temp value pixels, got ' + JSON.stringify(pxHeat));

        baseModel.telemetry.cabinHvacMode = 'fan';
        r.render(baseModel, { enabled: true }, 7200);
        const pxFan = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxFan.white > 40 && pxFan.blue === 0 && pxFan.orange === 0, 'Fan-only must render white cabin temp value pixels, got ' + JSON.stringify(pxFan));

        // C. Session addedKwh integration & Non-Redundant Charging Widget clearance above world y = 550
        const chgRaw = { wirePlugged: true, plugLocked: true, phases: 1, lscStatus: 'active', endHour: 16, endMin: 35, residualMin: 129, targetSoc: 100 };
        let cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 70, stage: 'P' }, 10000);
        assert.strictEqual(cState.active, true);
        assert.strictEqual(cState.plugLocked, true);
        assert.strictEqual(cState.phases, 1);
        // 10 seconds later at 3.6 kW = +0.01 kWh; plus SoC rising 70 -> 80% (~1.08 kWh)
        cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 80, stage: 'P' }, 20000);
        assert(cState.addedKwh > 1.0, 'session addedKwh must track charging energy, got ' + cState.addedKwh);

        const chgModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -3.6, hvVolts: 396, battTempC: 24.5, soc: 80, soc12: 91,
                cabinTempC: 21.0, cabinHvacMode: null, stage: 'P', program: 'D', gear: 0,
                charging: cState,
            },
        };
        r.render(chgModel, { enabled: true }, 20100);
        const rwCv = r.layers.right_widget.cv;
        let heroClockPixels = 0;
        let lowerGridPixels = 0;
        let belowSafeZonePixels = 0;
        for (let y = 170; y <= 232; y++) {
            for (let x = 60; x <= 312; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) heroClockPixels++;
            }
        }
        for (let y = 298; y <= 416; y++) {
            for (let x = 28; x <= 346; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) lowerGridPixels++;
            }
        }
        // World y = 550 corresponds to ry = 550 - 88 = 462; verify ry >= 428 has ZERO pixels!
        for (let y = 428; y < rwCv.h; y++) {
            for (let x = 0; x < rwCv.w; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 0) belowSafeZonePixels++;
            }
        }
        assert(heroClockPixels > 800, 'enlarged 68px finish clock must paint substantial hero pixels, got ' + heroClockPixels);
        assert(lowerGridPixels > 500, 'non-redundant 2x2 charging grid must populate lower deck, got ' + lowerGridPixels);
        assert.strictEqual(belowSafeZonePixels, 0, 'charging widget must leave ry >= 428 (world y >= 516) 100% clear of stock range labels');

        // Unplugging resets session addedKwh cleanly
        chgRaw.wirePlugged = false;
        chgRaw.plugLocked = false;
        chgRaw.lscStatus = 'done';
        const cUnplugged = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: 0, soc: 80, stage: 'P' }, 25000);
        assert.strictEqual(cUnplugged.active, false);
        assert.strictEqual(cUnplugged.addedKwh, null);
    });

    /* 20. v0.8.3: Local Timezone Finish Clock, Smoothed Charging ETA, BC Cycling While Charging, Larger Media & Alert Preview */
    await test('v0.8.3: Local timezone Est. Finish (PST vs UTC), smoothed ETA, BC cycling while charging & alert preview', () => {
        // A. Timezone offset from car clock (13:44 PST when UTC is 21:44 -> -480 min)
        const utc2144 = Date.UTC(2026, 10, 19, 21, 44, 0); // Nov 19, 2026 21:44 UTC = 13:44 PST
        assert.strictEqual(calcCarClockOffsetMin(13, 44, utc2144), -480);
        assert.strictEqual(calcCarClockOffsetMin(22, 44, utc2144), 60);

        // With 85 min remaining at 13:44 PST (21:44 UTC), Est. Finish MUST be 15:09 (NEVER 23:09 UTC!)
        const tzRaw = { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 85, targetSoc: 100 };
        const tzState = computeChargingState(tzRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        assert.strictEqual(tzState.remainText, '1h 25m');
        assert.strictEqual(tzState.finishTimeText, '15:09', 'Est. Finish must use car local timezone (15:09 PST, not 23:09 UTC)');

        // B. Fallback ETA smoothing: brief 1-second dip from 2.8 kW -> 1.4 kW must NOT double remainMin!
        const smRaw = { wirePlugged: true, lscStatus: 'active', targetSoc: 100 };
        const s0 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        const s1 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -1.4, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144 + 1000);
        assert(Math.abs(s1.remainMin - s0.remainMin) <= 4,
            'brief 1s kW dip must be smoothed in ETA (s0=' + s0.remainMin + ', s1=' + s1.remainMin + ')');

        // C. BC button cycles Charging -> Media -> Trip -> Off -> Charging while plugged in!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -2.8, hvVolts: 396, battTempC: 24.0, soc: 72, soc12: 91,
                cabinTempC: 20.0, stage: 'P', program: 'D', gear: 0,
                media: { active: true, playing: true, title: 'Finally, a Vaccine for...', artist: 'The Daily - Subscriber Feed', elapsedSec: 120, totalSec: 723, remainSec: 603, frac: 0.17, bcStep: 5 },
                charging: tzState,
            },
        };
        const opts = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: false, widgetHealth: false };
        r.render(model, opts, 1000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging must auto-open on charging widget');
        model.telemetry.media.bcStep = 6;
        r.render(model, opts, 1200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '1st BC click while charging must switch to media');
        model.telemetry.media.bcStep = 7;
        r.render(model, opts, 1400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency', '2nd BC click while charging must switch to efficiency');
        model.telemetry.media.bcStep = 8;
        r.render(model, opts, 1600);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', '3rd BC click while charging must hide right widget');
        model.telemetry.media.bcStep = 9;
        r.render(model, opts, 1800);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', '4th BC click must cycle back to charging');

        // D. Smart alert preview auto-switches right_widget to temporary 'alert:tpms' pin & HUD (and NEVER draws tiny text on brake_rail)
        model.previewAlert = {
            id: 'tpms', severity: 'red', corner: 'FL', seq: 1,
            label: 'FL 21psi', hudText: 'Tire Pressure Critical', title: 'TIRE FLAT - CRITICAL',
            detail: 'Front Left: 21 psi (Target 35 psi)',
        };
        r.render(model, opts, 2000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:tpms', 'previewAlert must auto-switch right_widget to alert:tpms pin');
        assert(!r.layers.brake_rail || r.layers.brake_rail.visible === false, 'brake_rail must stay hidden in Park without tiny alert text');
    });

    /* 21. v0.8.5: Highway Shields (US-101, I-880, CA-85) in HUD Nav + Calibrated Right-Wing Gauge Backdrop */
    await test('v0.8.5: HUD highway shield extraction (US-101, I-880, CA-85), vector shield rendering & calibrated gauge backdrop', () => {
        const { decodeDescription } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudRoadBanner, ROAD_W, ROAD_H } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        // A. Text extraction: Exit + US-101
        const d1 = decodeDescription({ description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] } }, true);
        assert.strictEqual(d1.exitBadge, '399A');
        assert.deepStrictEqual(d1.shields, [{ kind: 'us', num: '101' }]);
        assert.strictEqual(d1.road, 'N Bayshore Fwy');

        // B. Text extraction: Interstate + State Route interchange
        const d2 = decodeDescription({ description: { elements: [{ text: 'I-880 N / CA-237 W' }] } }, false);
        assert.deepStrictEqual(d2.shields, [{ kind: 'interstate', num: '880' }, { kind: 'state', num: '237' }]);

        // C. Native BMW el.icon objects (Exit icon + Interstate icon + street text)
        const d3 = decodeDescription({
            description: {
                elements: [
                    { icon: { text: '12B' } },
                    { icon: { type: 'INTERSTATE', text: '280' } },
                    { text: 'North / Wolfe Rd' },
                ],
            },
        }, true);
        assert.strictEqual(d3.exitBadge, '12B');
        assert.deepStrictEqual(d3.shields, [{ kind: 'interstate', num: '280' }]);
        assert.strictEqual(d3.road, 'North / Wolfe Rd');

        // D. Must NOT false-trigger on plain street addresses
        const d4 = decodeDescription({ description: { elements: [{ text: '101 Main St' }] } }, false);
        assert.deepStrictEqual(d4.shields, []);
        assert.strictEqual(d4.road, '101 Main St');

        // E. Vector shield rendering produces red/blue Interstate pixels + white US shield pixels + green State pixels
        const cv = new Canvas(ROAD_W, ROAD_H);
        const ok = drawHudRoadBanner(cv, {
            exitBadge: '399A',
            shields: [{ kind: 'interstate', num: '880' }, { kind: 'us', num: '101' }],
            road: 'N Bayshore Fwy',
        });
        assert.strictEqual(ok, true);
        let redPx = 0, bluePx = 0, greenPx = 0, whitePx = 0;
        for (let i = 0; i < cv.d.length; i += 4) {
            if (cv.d[i + 3] < 200) continue;
            const r0 = cv.d[i], g0 = cv.d[i + 1], b0 = cv.d[i + 2];
            if (r0 > 180 && g0 < 80 && b0 < 80) redPx++;
            else if (b0 > 180 && r0 < 70 && g0 < 120) bluePx++;
            else if (g0 > 110 && r0 < 60 && b0 < 90) greenPx++;
            else if (r0 > 220 && g0 > 220 && b0 > 220) whitePx++;
        }
        assert(redPx > 40 && bluePx > 120, 'Interstate shield must paint red crown + royal blue body (red=' + redPx + ', blue=' + bluePx + ')');
        assert(greenPx > 120, 'Exit badge must paint green body');
        assert(whitePx > 200, 'US shield + road text must paint bright white pixels');

        // F. Homography-calibrated G30 right-wing backdrop covers pointed top-left eyebrow tip (1248, 96),
        //    trims top-right bezel purple zone (1560, 122), fills mid-right cyan bezel (1755, 355),
        //    and trims bottom '100 %' / 'Power %' strip (1560, 610 === 0 while 1560, 592 > 20).
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 220) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 252 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert(alphaAt(1248, 94) > 20, 'backdrop must fill calibrated top-left eyebrow tip at (1248, 94)');
        assert.strictEqual(alphaAt(1560, 122), 0, 'backdrop must NOT exceed top-right bezel at (1560, 122)');
        assert(alphaAt(1767, 355) > 20, 'backdrop must fill calibrated mid-right bezel curve out to (1767, 355)');
        assert.strictEqual(alphaAt(1776, 355), 0, 'backdrop must NOT spill past outer-right bezel at (1776, 355)');
        assert.strictEqual(alphaAt(1400, 600), 0, 'backdrop must NOT spill onto bottom-left map at (1400, 600)');
        assert(alphaAt(1560, 592) > 20, 'backdrop must reach bottom-right gauge curve at (1560, 592)');
        assert.strictEqual(alphaAt(1560, 606), 0, 'backdrop must stop cleanly above Power % / 100% strip at y>=604');
    });

    /* 22. v0.8.6: Two-Level Stacked HUD Lane Guidance & Promotion Slide-Down Animation */
    await test('v0.8.6: Two-level stacked HUD lane guidance (rows[0]+rows[1]), dtd ordering & promotion animation', () => {
        const { NavTracker, decodeLanes } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudNav, hudNavKey, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        const rowImmediate = {
            uid: '10',
            distanceToDestination: 5200,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: [], isHighlighted: false, additionalLaneInfo: 'HOV' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: ['RIGHT'], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'SOLID', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 2,
        };
        const rowUpcoming = {
            uid: '11',
            distanceToDestination: 4700,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'SLIGHT_RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 3,
        };

        // A. Multi-row decoding self-orders by distanceToDestination (larger dtd = immediate lower row) & decodes carPositionLaneIndex
        const decReversed = decodeLanes({ rows: [rowUpcoming, rowImmediate], carPositionLaneIndex: 2 });
        assert(decReversed && decReversed.uid === '10' && decReversed.next && decReversed.next.uid === '11',
            'decodeLanes must place larger dtd row in primary lower slot and smaller dtd row in upper next slot');
        assert.strictEqual(decReversed.carPos, 2, 'carPositionLaneIndex=2 must decode to carPos=2');
        const decUnknownCarPos = decodeLanes({ rows: [rowImmediate], carPositionLaneIndex: 255 });
        assert.strictEqual(decUnknownCarPos.carPos, null, 'carPositionLaneIndex=255 (unavailable) must decode to carPos=null');

        // A2. Ego-lane blue chevron draws ONLY under carPos (no redundant blue bar under highlighted lanes)
        const { windowLanes } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const laneTestCv = new Canvas(NW, NH);
        const countBlueUnder = (cv, x0, x1) => {
            let n = 0;
            for (let y = 219; y < NH; y++) {
                for (let x = x0; x < x1; x++) {
                    const o = (y * NW + x) * 4;
                    if (cv.d[o + 3] > 180 && cv.d[o + 2] > 200 && cv.d[o + 2] > cv.d[o] + 100) n++;
                }
            }
            return n;
        };
        const baseTurnNoCar = {
            kind: 'turn', dir: 'RIGHT', dist: '500', unit: 'ft',
            lanes: {
                lanes: [
                    { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' },
                    { follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follow: 'RIGHT', follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                rec: 2,
                carPos: null,
                markers: ['SOLID', 'DASHED', 'DASHED', 'SOLID'],
            },
        };
        drawHudNav(laneTestCv, baseTurnNoCar, { hideRoad: true });
        assert.strictEqual(countBlueUnder(laneTestCv, 0, NW), 0,
            'when carPos is null, NO redundant blue underline bar may appear under highlighted lanes');

        const baseTurnWithCar = Object.assign({}, baseTurnNoCar, {
            lanes: Object.assign({}, baseTurnNoCar.lanes, { carPos: 1 }),
        });
        assert.notStrictEqual(hudNavKey(baseTurnNoCar), hudNavKey(baseTurnWithCar), 'hudNavKey must change when carPos changes');
        drawHudNav(laneTestCv, baseTurnWithCar, { hideRoad: true });
        // 3 lanes of width 40 centered at x=132 -> x = 72..192: lane 0 [72..112], lane 1 [112..152], lane 2 [152..192]
        assert(countBlueUnder(laneTestCv, 112, 152) > 35, 'ego-lane blue chevron must draw centered beneath lane 1 (carPos=1)');
        assert.strictEqual(countBlueUnder(laneTestCv, 72, 112), 0, 'no blue chevron under unoccupied lane 0');
        assert.strictEqual(countBlueUnder(laneTestCv, 152, 192), 0, 'no blue chevron under unoccupied highlighted lane 2');

        // A3. 8-lane windowing preserves and offsets carPos cleanly
        const eightLanes = {
            lanes: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ follow: i >= 5 ? 'RIGHT' : 'NONE', follows: i >= 5 ? ['RIGHT'] : [], others: ['STRAIGHT_ON'], hi: i >= 5, info: 'NONE' })),
            rec: 6,
            carPos: 4,
            markers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'DASHED', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
        };
        const w8 = windowLanes(eightLanes);
        assert.strictEqual(w8.lanes.length, 6);
        assert.strictEqual(w8.carPos, 2, '8-lane window [2..7] must remap carPos=4 -> 2');

        // B. NavTracker tracks 2 stacked rows and fires promotion animation when upper row promotes into lower row
        const nt = new NavTracker({ crStatusPath: '/nonexistent/cr', wazeStatusPath: '/nonexistent/woc' });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'conclusiveDart', {
            maneuver: {
                branch: {
                    branchType: 'HIGHWAY_OUT_RIGHT',
                    formattedDistance: { distance: '0.4', unit: 'MILE_US' },
                    description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] },
                },
            },
        }, 1050);
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowImmediate, rowUpcoming] }, 1100);
        const snapStacked = nt.snapshot(20000, 1150);
        assert.strictEqual(snapStacked.hasStackedLanes, true);
        assert.strictEqual(snapStacked.laneAnimating, false);
        assert(snapStacked.summary.indexOf('[4+4 lanes]') >= 0, 'summary should note stacked lane counts, got ' + snapStacked.summary);

        // Drive past first split: rowImmediate disappears, rowUpcoming promotes to rows[0]!
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowUpcoming] }, 2000);
        const snapAnimMid = nt.snapshot(20200, 2210);
        assert.strictEqual(snapAnimMid.laneAnimating, true, 'promotion must trigger laneAnimating=true');
        assert(snapAnimMid.show.lanes.anim && snapAnimMid.show.lanes.anim.t > 0.4 && snapAnimMid.show.lanes.anim.t < 0.6);
        assert(snapAnimMid.show.lanes.anim.droppedRow && snapAnimMid.show.lanes.anim.droppedRow.lanes.length === 4);

        // After 420 ms, promotion animation finishes cleanly
        const snapAnimDone = nt.snapshot(20600, 2500);
        assert.strictEqual(snapAnimDone.laneAnimating, false, 'promotion animation must finish cleanly after 420ms');
        assert.strictEqual(snapAnimDone.hasStackedLanes, false);

        // C. Stacked renderer paints both upper tucked tier (y=137..167) and lower primary tier (y=175..225)
        const cvStacked = new Canvas(NW, NH);
        drawHudNav(cvStacked, snapStacked.show, { hideRoad: true });
        let upperLit = 0, lowerLit = 0;
        for (let py = 136; py <= 167; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 80) upperLit++;
            }
        }
        for (let py = 175; py <= 226; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 140) lowerLit++;
            }
        }
        assert(upperLit > 80, 'upper tucked lane row must render visible pixels (got ' + upperLit + ')');
        assert(lowerLit > 200, 'lower primary lane row must render visible pixels (got ' + lowerLit + ')');

        // D. Animation frames produce distinct hudNavKey values & render cleanly
        const kMid = hudNavKey(snapAnimMid.show);
        const kDone = hudNavKey(snapAnimDone.show);
        assert.notStrictEqual(kMid, kDone, 'mid-animation and steady-state must produce distinct hudNavKey');
        const cvAnim = new Canvas(NW, NH);
        drawHudNav(cvAnim, snapAnimMid.show, { hideRoad: true });
        assert(cvAnim.d.some((v, idx) => idx % 4 === 3 && v > 120), 'mid-animation frame must render visible pixels');
    });

    /* 23. Timezone UTC-1.5 Fix (KombiIF/AutoTime/HMIContext), Right-Wing TPMS+Alert Auto-Switch & BC Dismiss, and Stock BMW TTF */
    await test('Timezone UTC-1.5 fix (17:36 PST + 2h 3m = 19:39), Right-Wing TPMS/Alert widget + BC HUD dismiss & BMW TTF rasterizer', () => {
        const {
            calcAutoTimeOffsetMin, calcKombiShowTimeOffsetMin, parseHmiTimeZoneOffsetMin, computeChargingState,
        } = require(path.join(APP_DIR, 'signals'));
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { parseTtf, bakeSizeAtlas } = require(path.join(APP_DIR, 'bmw_font'));

        // A. Exact reproduction & fix of user's 17:36 PST (01:36 UTC) + 2h 03m remaining bug:
        //    - Uninitialized AutoTime.current { year: 0, month: 0, day: 0, hour: 0, minute: 0 } MUST return null (NEVER -90 / UTC-1.5!)
        const utc0136 = Date.UTC(2026, 10, 22, 1, 36, 10); // Nov 21, 2026 17:36:10 PST = Nov 22, 2026 01:36:10 UTC
        assert.strictEqual(
            calcAutoTimeOffsetMin({ time: { hour: 0, minute: 0, second: 0 }, date: { year: 0, month: 0, day: 0 } }, utc0136),
            null,
            'uninitialized zero AutoTime.current struct must NEVER produce UTC-1.5 (-90 min)'
        );
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({ displayHour: 255, displayMinute: 255, displayDateYear: 65535, statusDisplayClockTimeDate: 15 }, utc0136),
            null,
            'uninitialized 0xFF KombiIF.statusShowTimeDate struct must return null'
        );

        // Valid KombiIF.statusShowTimeDate (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({
                displayDateYear: 2026, displayDateMonth: 11, displayDateDay: 21,
                displayHour: 17, displayMinute: 36, displaySecond: 10, statusDisplayClockTimeDate: 1,
            }, utc0136),
            -480
        );
        // Valid AutoTime.current (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcAutoTimeOffsetMin({
                date: { year: 2026, month: 11, day: 21 },
                time: { hour: 17, minute: 36, second: 10 },
            }, utc0136),
            -480
        );
        // Valid HMIContext.currentTimeZone (string & numeric enum)
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_MINUS_0800_1'), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(4), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_PLUS_0530'), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(64), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UNKNOWN'), null);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(0), null);

        // Verify 17:36 PST + 123 min (2h 3m) = 19:39!
        const chg1736 = computeChargingState(
            { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 123, targetSoc: 100 },
            { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 44, stage: 'P', localOffsetMin: -480 },
            utc0136
        );
        assert.strictEqual(chg1736.remainText, '2h 3m');
        assert.strictEqual(chg1736.finishTimeText, '19:39', '17:36 PST + 2h 3m must equal 19:39');

        // B. Readable HUD alert strings & detailed Right-Wing TPMS / Alert auto-switch + BC dismissal
        const aState = { _v12LowSince: 0, _soc12LowSince: 0 };
        const aTpms = detectAnomaly({
            tpms: { FL: { pressureBar: 2.05, targetBar: 2.41, tempC: 24 }, FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 } },
        }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aTpms.hudText, 'Tire Pressure Low');
        assert.strictEqual(aTpms.title, 'TIRE PRESSURE LOW');
        assert(aTpms.detail.indexOf('Front Left') >= 0 && aTpms.detail.indexOf('Target 35 psi') >= 0);

        const aGbx = detectAnomaly({ gearboxOilC: 118 }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aGbx.hudText, 'Gearbox Critical');
        assert.strictEqual(aGbx.severity, 'red');

        detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 1000);
        const aV12 = detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 6500);
        assert.strictEqual(aV12.hudText, '12V Battery Critical');

        // Verify normal Vehicle Health (4-wheel Tires + Vitals) + temporary alert pin auto-switch + BC dismiss!
        const r = new OverlayRenderer({ allowPanel: true });
        const settingsObj = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: false, widgetHealth: true };
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.2, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, soc: 74, stage: 'D', program: 'D', gear: 5, frictionG: 0,
                oilTempC: 90, coolantTempC: 88, gearboxOilC: 82, battTempC: 27, hvVolts: 364, v12: 14.1, soc12: 88,
                tpms: {
                    FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 26 },
                    FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 27 },
                    RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 25 },
                    RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 26 },
                },
                media: { active: true, playing: true, title: 'The Daily', artist: 'NYT', bcStep: 2 },
            },
        };
        // Step 2 in ['media', 'efficiency', 'health', 'off'] -> frameless Vehicle Health view!
        r.render(m, settingsObj, 3000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'health');
        let belowSafe = 0;
        for (let y = 456; y < r.layers.right_widget.cv.h; y++) {
            for (let x = 0; x < r.layers.right_widget.cv.w; x++) {
                if (r.layers.right_widget.cv.d[(y * r.layers.right_widget.cv.w + x) * 4 + 3] > 0) belowSafe++;
            }
        }
        assert.strictEqual(belowSafe, 0, 'frameless Vehicle Health widget must keep ry >= 456 clear above locked page dots');

        // Driver is on 'efficiency' (bcStep = 1), then TPMS Low Alert fires -> auto-switches to 'alert:tpms' pin + shows HUD alert!
        m.telemetry.media.bcStep = 1;
        r.render(m, settingsObj, 3200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency');

        m.profile.alert = aTpms;
        r.render(m, settingsObj, 3400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:tpms', 'alert must auto-switch right_widget to temporary alert:tpms pin');
        assert(r.lastSummary.activeAlert && r.lastSummary.activeAlert.hudText === 'Tire Pressure Low');
        let hudRow3Lit = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3Lit++;
            }
        }
        assert(hudRow3Lit > 120, 'HUD Row 3 must render readable "Tire Pressure Low" message');

        // Driver presses BC once (bcStep 1 -> 2): HUD alert MUST dismiss AND right_widget MUST switch to 'media' (NOT stay on alert!)
        m.telemetry.media.bcStep = 2;
        r.render(m, settingsObj, 3600);
        assert.strictEqual(r.lastSummary.alertDismissed, true, 'BC press must dismiss active alert');
        assert.strictEqual(r.lastSummary.activeAlert, null, 'HUD activeAlert must clear on BC press');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'BC dismiss must switch right_widget away from tpms to media');
        let hudRow3AfterDismiss = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3AfterDismiss++;
            }
        }
        assert.strictEqual(hudRow3AfterDismiss, 0, 'HUD Row 3 alert text must clear immediately after BC dismiss');

        // C. Stock BMW TrueType rasterizer + CJK NFC & 1:1 vector Gothic check (incl. '季節は次々死んでいく', SC/TC/KR)
        const { cleanMediaText } = require(path.join(APP_DIR, 'media_tracker'));
        const jpFixed = cleanMediaText('季節は次々死んでいく');
        assert.strictEqual(jpFixed, '季節は次々死んでいく', 'cleanMediaText must keep voiced kana (で U+3067) NFC-composed');
        assert.strictEqual(jpFixed.indexOf('\u3099'), -1, 'cleanMediaText must never leave dangling NFD combining dakuten U+3099');
        assert.strictEqual(cleanMediaText('밤편지 - 아이유'), '밤편지 - 아이유', 'cleanMediaText must preserve NFC Korean Hangul');
        assert.strictEqual(cleanMediaText('Caf\u00E9 R\u00E9sum\u00E9'), 'Caf\u00E9 R\u00E9sum\u00E9', 'cleanMediaText must preserve European Latin diacritics');
        assert.strictEqual(cleanMediaText('Se\u00F1or \u00DCber Stra\u00DFe \u0391\u0392\u0393 \u041F\u0440\u0438\u0432\u0435\u0442'), 'Se\u00F1or \u00DCber Stra\u00DFe \u0391\u0392\u0393 \u041F\u0440\u0438\u0432\u0435\u0442', 'cleanMediaText must preserve Latin-1, Greek & Cyrillic');

        const fontsMod = require(path.join(APP_DIR, 'lib', 'fonts'));
        const { getFontStatus } = require(path.join(APP_DIR, 'bmw_font'));
        const fSt = getFontStatus();
        assert(fSt.source === 'bmw_stock_ttf' || fSt.source === 'bundled_vector_sans',
            'font engine must activate 1:1 vector Latin (BMW TTF or bundled Vector Sans), got ' + fSt.source);
        const f42 = fontsMod.get('bold', 42, jpFixed);
        assert.strictEqual(f42.size, 42, 'vector font handle must match exact requested pixel size (1:1 scale, zero bilinear blur)');
        for (const ch of '季節は次々死んでいく七里香周杰伦밤편지') {
            const rg = fontsMod.resolveGlyph(f42, ch.codePointAt(0));
            assert(rg && rg.g && rg.g[2] >= 12 && rg.g[3] >= 12 && rg.font.size === 42, 'vector CJK must rasterize exact 1:1 glyph for ' + ch);
        }

        const localFontRg = path.resolve(ROOT, '..', 'mgu-fonts', 'mnt-dataro-dataro2-hmi-common-font', 'BMWTARG.ttf');
        if (fs.existsSync(localFontRg)) {
            const parsedRg = parseTtf(fs.readFileSync(localFontRg));
            assert(parsedRg && parsedRg.numGlyphs > 200, 'BMWTARG.ttf must parse cleanly');
            const atlas = bakeSizeAtlas(parsedRg, 36, '19:39 Tire Pressure Low', 0.016);
            assert(atlas.atlasW > 64 && atlas.glyphs[57] && atlas.glyphs[57][2] > 10, 'BMWTARG.ttf must rasterize crisp glyphs');
        }
    });

    /* 24. DME 0x5656 SGBD fuel factor, 16-bit injection counter wraparound, '/' slant bar & white HUD gas mode */
    await test('DME 0x5656 SGBD fuel factor (0.00429153), 16-bit injection wrap, "/" slant bar & white HUD gas mode', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const did5656 = appSpec.config.dids.dme.fuelRate.find((c) => c.did === '5656');
        assert(did5656 && Math.abs(did5656.factor - 0.00429153) < 1e-6,
            'DME DID 5656 must use SGBD factor 0.00119209 * 3.6 = 0.00429153 L/h (never 2.33x inflated 0.01)');

        const { bcToL100 } = require(path.join(APP_DIR, 'signals'));
        assert(Math.abs(bcToL100(35.0, 3) - (235.214583 / 35.0)) < 0.01, 'bcToL100 must decode numeric enum 3 as MPG_US');
        assert(Math.abs(bcToL100(42.0, 2) - (282.480936 / 42.0)) < 0.01, 'bcToL100 must decode numeric enum 2 as MPG_UK');
        assert.strictEqual(bcToL100(35.0, 7), null, 'bcToL100 must reject SIGNAL_UNGUELTIG = 7');

        // 16-bit statusInjectionVolume wraparound (65400 -> 136 = +272 counts over 0.5s = 544 counts/s)
        // must calibrate cleanly against DME L/h and NOT decay toward 0 on unchanged 100ms render ticks!
        const et = new EfficiencyTracker();
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1000);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1100);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1500);
        const rWrap = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1600);
        assert(et.injCalibrated && Math.abs(rWrap.lPerHour - 4.30) < 0.15,
            'calibrated 16-bit wrapped injection counter must match 4.30 L/h (~35 MPG at 40 mph), got ' + rWrap.lPerHour);

        // Verify '/' forward-slash media progress bar (top row extends further right than bottom row) & white HUD gas mode
        const r = new OverlayRenderer({ allowPanel: true });
        const cov176 = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 180) };
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 1850, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 58, coolantTempC: 65,
                stage: 'D', program: 'D', gear: 6, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5000);

        assert.strictEqual(r.lastSummary.heroCol, '#f2f5fa', 'Gas mode MPG hero value must be white (never blue)');
        assert.strictEqual(r.lastSummary.heroUnitCol, '#f2f5fa', 'Gas mode MPG unit must be white (never blue)');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Gas mode Line 2 must be white (never blue)');
        assert.strictEqual(r.lastSummary.subText, '1850 / 3800 RPM', 'Cold gas mode must show Live RPM / Cold Rev Ceiling');

        // Warm gas mode switches Line 2 to Live RPM + Turbo Boost Pressure in white
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 88, rpm: 2143, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 92, coolantTempC: 89,
                stage: 'D', program: 'D', gear: 7, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5200);
        assert.strictEqual(r.lastSummary.subText, '2143 RPM  +5.1 PSI', 'Warm gas mode must show raw Live RPM + Turbo Boost PSI');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Warm gas mode Line 2 must stay white');

        // Check '/' forward-slash right end of cyan progress fill bar at barY=440 (top row y=440 vs bottom row y=451)
        const rw = r.layers.right_widget.cv;
        const maxCyanX = (py) => {
            let mx = -1;
            for (let x = 52; x < 395; x++) {
                const o = (py * rw.w + x) * 4;
                if (rw.d[o + 1] > 190 && rw.d[o + 2] > 235 && rw.d[o + 3] === 255) mx = x;
            }
            return mx;
        };
        const topBarRight = maxCyanX(440);
        const botBarRight = maxCyanX(451);
        assert(topBarRight > botBarRight + 8,
            'Media progress bar must slant "/" (top-right > bottom-right), got top=' + topBarRight + ' vs bot=' + botBarRight);
    });

    /* 25. Option D: Idle Brake-Rail Engine Battery-Charge Bar (PHEV), FastKw ICE Gate & Instant Brake Yield */
    await test('Option D: Idle brake_rail shows ICE -> HV battery charging, rejects DFCO/regen, keeps RPM+Boost & Media intact, and yields 0ms on brake', async () => {
        // 1. decodeIceStartReason handles numeric codes and BMW enum strings
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 3 }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'VM_LAEUFT_WEGEN_BATTERIELADEZUSTAND' }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'KEIN_ENGOFFPROHIBITOR' }), 'NONE');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 255 }), null);

        // 2. computeIceBatteryCharge unit matrix
        const st = {};
        // Pure EV regen (rpm=0) -> rejected
        let c = computeIceBatteryCharge({ speedKmh: 65, rpm: 0, engineOn: false, hvKw: -18.0, pedalPct: 0, torqueNm: 0 }, st, 1000);
        assert.strictEqual(c.active, false);

        // Manual-throttle low-SoC cruise charging -> active!
        c = computeIceBatteryCharge({ speedKmh: 102, rpm: 1780, engineOn: true, hvKw: -6.0, pedalPct: 24, torqueNm: 138, isDfco: false }, st, 2000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Brief 400ms 8HP upshift dip while still running & unbraked -> held smoothly without blinking
        c = computeIceBatteryCharge({ speedKmh: 103, rpm: 1420, engineOn: true, hvKw: -0.1, pedalPct: 22, torqueNm: 60, isDfco: false }, st, 2400);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Highway lift-off DFCO wheel regen with spinning ICE (rpm=1750, hvKw=-16.5, torqueNm=-24, isDfco=true) -> immediately rejected!
        c = computeIceBatteryCharge({ speedKmh: 98, rpm: 1750, engineOn: true, hvKw: -16.5, pedalPct: 0, torqueNm: -24, isDfco: true }, st, 2500);
        assert.strictEqual(c.active, false);

        // Off-throttle coasting without torque proof (pedalPct=0, torqueNm=null) -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 90, rpm: 1600, engineOn: true, hvKw: -11.0, pedalPct: 0, torqueNm: null, isDfco: false }, st, 3000);
        assert.strictEqual(c.active, false);

        // Hands-free ACC highway cruise (pedalPct=0, positive DME torqueNm=132, recupPct=0, gLong=0.0) -> active!
        c = computeIceBatteryCharge({ speedKmh: 108, rpm: 1680, engineOn: true, hvKw: -5.8, pedalPct: 0, torqueNm: 132, recupPct: 0, gLong: 0.0, isDfco: false }, st, 4000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 5.8) < 0.05);

        // Stationary red-light idle generation (speedKmh=0, rpm=1050, hvKw=-3.2, unplugged) -> active!
        const stIdle = {};
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.2, pedalPct: 0, torqueNm: 38, plugConnected: false }, stIdle, 5000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 3.2) < 0.05);

        // Plug-in shore charging -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.5, plugConnected: true }, stIdle, 5200);
        assert.strictEqual(c.active, false);

        // 3. FastKw ICE gate in SignalHub: steady-throttle ICE charging (needle 0/0, udsKw=-6.4) must NOT be masked by FastKw!
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', vehicle: 'phev', iceChargeBar: true }, get(k) { return this.values[k]; } },
            signals: null,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-no-ipc-' + process.pid), edriveSharedPath: '' });
        const now0 = Date.now();
        hub.lastRealSignalT = now0;
        // Pre-train FastKw in pure EV mode so fastKw.now() would return ~+0.6 kW at needle [0, 0]
        for (let k = 0; k < 6; k++) {
            hub.fastKw.needle(20, 0, now0 - 1500 + k * 100);
            hub.fastKw.reading(17.6, now0 - 1480 + k * 100);
        }
        hub.fastKw.needle(0, 0, now0);
        const thetaRestBefore = hub.fastKw.theta[2];
        assert(hub.fastKw.now(now0) !== null, 'FastKw must be primed in EV mode');

        // Switch to ICE running (rpm=1780) with SME udsKw = -6.4 kW
        hub.live.stage = 'D';
        hub.live.speedKmh = 102;
        hub.live.rpm = 1780;
        hub.live.udsKw = -6.4;
        hub.live.udsKwT = now0;
        const snapIce = hub.snapshot(now0);
        assert.strictEqual(snapIce.hvKw, -6.4, 'snapshot() must report raw SME udsKw (-6.4 kW) instead of FastKw when ICE is running');
        assert.strictEqual(hub.fastKw.theta[2], thetaRestBefore, 'EV resting offset theta[2] must stay uncorrupted');

        // Demand gating of Efficiencytainment (effReason) when iceChargeBar is toggled off
        hub._started = true;
        hub.ctx.signals = {
            watch() {
                let closed = false;
                return Promise.resolve({ shutdown() { closed = true; }, get closed() { return closed; } });
            },
        };
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: true, widgetConsumption: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must watch when iceChargeBar is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetConsumption: true }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must stay active while Efficiency widget is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetConsumption: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, false, 'effReason must tear down when iceChargeBar and Efficiency widget are both disabled');
        hub.stop();

        // 4. OverlayRenderer Option D visual rendering, layout isolation & 0ms brake priority
        const r = new OverlayRenderer({ allowPanel: true });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: 10.8, isDfco: false },
            telemetry: {
                speedKmh: 102, rpm: 1780, boostBar: 0.14, hvKw: -6.0, soc: 11, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 24, torqueNm: 140, gLong: 0.02,
                stage: 'D', program: 'D', gear: 7, frictionG: 0, driverBraking: false,
                media: { active: true, playing: true, title: 'Night Drive', artist: 'amazarashi', totalSec: 200, elapsedSec: 80, remainSec: 120, frac: 0.4, bcStep: 0 },
            },
        };
        r.render(baseModel, { enabled: true, widgetMedia: true, brakeIndicator: 'bar_num', iceChargeBar: true, hudLine3: 'brake' }, 10000);

        assert.strictEqual(r.lastSummary.iceChargeActive, true);
        assert.strictEqual(r.lastSummary.iceChargeLit, 8, '6.0 / 15.0 kW must light 8/20 left-to-right segments');
        assert.strictEqual(r.lastSummary.subText, '1780 RPM  +2.0 PSI', 'Line 2 RPM + Boost must stay 100% untouched');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'Now Playing media card must remain active on right wing');

        const brCv = r.layers.brake_rail.cv;
        // Leftmost segment (x=6, y=24) must be bright cyan (#38c7ff -> R=56, G=199, B=255), while rightmost (x=288, y=24) stays dim
        const leftOff = (24 * brCv.w + 6) * 4;
        const rightOff = (24 * brCv.w + 288) * 4;
        assert(brCv.d[leftOff + 1] > 180 && brCv.d[leftOff + 2] > 240 && brCv.d[leftOff + 3] === 255, 'Leftmost brake_rail segment must be lit cyan');
        assert(brCv.d[rightOff + 3] < 160, 'Rightmost brake_rail segment must stay dim at 8/20');

        // Top half (y=0..18): 'CHG +6.0 kW' text + bolt sits strictly on left (x < 160), leaving KOMBI4 'Power %' (x >= 195) 100% clear!
        let leftLabelPx = 0;
        let powerPctZonePx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) {
                    if (px < 165) leftLabelPx++;
                    if (px >= 195) powerPctZonePx++;
                }
            }
        }
        assert(leftLabelPx > 80, 'expected bolt + CHG +6.0 kW label in left half of brake_rail');
        assert.strictEqual(powerPctZonePx, 0, 'CHG label must stay 100% clear of stock Power % label on right');

        // HUD Line 3 ('brake') must also render cyan charge bar + '+6.0 kW'
        const hudCv = r.layers.hud_main.cv;
        let hudRow3Cyan = 0;
        for (let py = 74; py < 98; py++) {
            for (let px = 4; px < hudCv.w; px++) {
                const o = (py * hudCv.w + px) * 4;
                if (hudCv.d[o + 1] > 180 && hudCv.d[o + 2] > 240 && hudCv.d[o + 3] > 200) hudRow3Cyan++;
            }
        }
        assert(hudRow3Cyan > 60, 'HUD Line 3 brake slot must render cyan ICE charge bar & kW');

        // bar_only mode hides text above segments while keeping cyan segments lit
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_only', iceChargeBar: true }, 10200);
        let barOnlyTopPx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) barOnlyTopPx++;
            }
        }
        assert.strictEqual(barOnlyTopPx, 0, 'bar_only must omit CHG +kW text above segments');

        // Touching the brake yields in 0 ms to right-to-left Amber/Orange/Red friction brake!
        const brakedModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { pedalPct: 0, driverBraking: true, frictionG: 0.24, brakeBar: 18 }),
        });
        r.render(brakedModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: true }, 10250);
        assert.strictEqual(r.lastSummary.iceChargeActive, false, 'ICE charge bar must yield in 0ms when braking');
        assert(r.lastSummary.brakeLit >= 8, 'Friction brake segments must light immediately');
        assert(brCv.d[rightOff + 0] > 220 && brCv.d[rightOff + 3] === 255, 'Rightmost segment must immediately switch to amber/orange brake color');

        // Disabling iceChargeBar turns Option D off completely
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: false }, 11000);
        assert.strictEqual(r.lastSummary.iceChargeActive, false);
        assert.strictEqual(r.lastSummary.iceChargeLit, 0);
    });

    /* 26. Road-Test Feedback Fixes: Raw Telemetry (No Smoothing), Uniform HUD & Zero Headway Overlap, Right-to-Left HUD Brake, Bolt/+ Consistency, Cabin Temp & Bold/Tall Lane Arrows */
    await test('Road-test fixes: zero telemetry smoothing, uniform non-overlapping HUD, R->L HUD brake, bolt/+ power, IHKA cabin temp & bold tall lane arrows', () => {
        // 1. Zero smoothing: immediate step response for EV eff, fuel eff, injection flow, and ICE charging kW
        const et = new EfficiencyTracker();
        let res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, 1000);
        assert(Math.abs(res.evKmPerKwh - 6.0) < 0.01, 'instant EV eff must read 6.0 km/kWh on first moving sample');
        res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 24.0 }, 1200);
        assert(Math.abs(res.evKmPerKwh - 3.0) < 0.01, 'step change 12->24 kW must jump immediately to 3.0 km/kWh with zero smoothing');
        res = et.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.2 }, 1500);
        assert.strictEqual(res.evKmPerKwh, null, 'stopping at 0 mph must return null so UI displays --- mi/kWh');
        res = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.9 }, 1600);
        assert.strictEqual(res.fuelLPer100km, null, 'stopping at 0 mph in gas mode must return null so UI displays --- MPG');

        res = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30 }, 2000);
        const l100A = (4.30 / 64.37) * 100;
        assert(Math.abs(res.fuelLPer100km - l100A) < 0.05, 'instant fuel eff must match raw DME L/h immediately');
        res = et.update({ speedKmh: 64.37, rpm: 2400, engineOn: true, dmeFuelLh: 8.60 }, 2200);
        assert(Math.abs(res.fuelLPer100km - l100A * 2) < 0.05, 'step change in fuel rate must respond 100% immediately with zero lag');

        const iceSt = {};
        let c1 = computeIceBatteryCharge({ speedKmh: 90, rpm: 1800, engineOn: true, hvKw: -4.2, pedalPct: 20, torqueNm: 120 }, iceSt, 1000);
        assert(Math.abs(c1.chargeKw - 4.2) < 0.01);
        let c2 = computeIceBatteryCharge({ speedKmh: 90, rpm: 2100, engineOn: true, hvKw: -11.4, pedalPct: 35, torqueNm: 180 }, iceSt, 1200);
        assert(Math.abs(c2.chargeKw - 11.4) < 0.01, 'ICE charging kW must jump immediately from 4.2 to raw 11.4 kW (zero EMA lag), got ' + c2.chargeKw);

        // 2. Uniform HUD font/layout across nav & headway states + ZERO overlap with hud_headway
        const r = new OverlayRenderer({ allowPanel: true });
        const navRoad = {
            routeActive: true, guide: 'BMW', hasLanes: false, miniMapActive: false, wocHudShowing: false,
            show: { kind: 'turn', dir: 'RIGHT', dist: '0.4', unit: 'mi', exitBadge: '14B', road: 'I-280 North' },
        };
        const leadOn = { active: true, gapM: 32.0, headwaySec: 1.3, relSpeedKmh: -9.0, status: 'ok' };
        const makeHudModel = (withRoad, withLead, isEv, hvKw, frictionG, brakeBar) => ({
            units: unitsMod.US_PRESET,
            profile: isEv
                ? { vehicleType: 'phev', engineOn: false, mode: hvKw < -0.5 ? 'ev_regen' : 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null }
                : { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: isEv ? 0 : 2143, boostBar: 0.35, hvKw, soc: 45, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 22, torqueNm: 140,
                stage: 'D', program: 'D', gear: 7, frictionG: frictionG || 0, brakeBar: brakeBar || 0,
                leadVehicle: withLead ? leadOn : { active: false },
                hudNav: withRoad ? navRoad : { routeActive: false, show: null },
            },
        });
        const hudOpts = { enabled: true, hudNavMode: 'own_nav_minimap', hudHeadway: 'full', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' };

        r.render(makeHudModel(false, false, false, 0, 0, 0), hudOpts, 1000);
        const hudBufNoNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(false, true, false, 0, 0, 0), hudOpts, 1100);
        const hudBufNoNavWithLead = Buffer.from(r.layers.hud_main.cv.d);
        const hwRect = r.layers.hud_headway.rect;
        r.render(makeHudModel(true, false, false, 0, 0, 0), hudOpts, 1200);
        const hudBufNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(true, true, false, 0, 0, 0), hudOpts, 1300);
        const hudBufNavWithLead = Buffer.from(r.layers.hud_main.cv.d);

        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNoNavWithLead), 0, 'hud_main must stay pixel-identical when lead vehicle appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavNoLead), 0, 'hud_main must stay pixel-identical when hud_road appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavWithLead), 0, 'hud_main must stay pixel-identical with both hud_road and hud_headway');

        // Verify ZERO painted hud_main pixels fall inside hud_headway bounding box in world space!
        const hudRect = r.layers.hud_main.rect;
        let hwOverlapPx = 0;
        for (let py = 0; py < hudRect.h; py++) {
            const wy = hudRect.y + py;
            if (wy < hwRect.y || wy >= hwRect.y + hwRect.h) continue;
            for (let px = 0; px < hudRect.w; px++) {
                const wx = hudRect.x + px;
                if (wx < hwRect.x || wx >= hwRect.x + hwRect.w) continue;
                if (hudBufNavWithLead[(py * hudRect.w + px) * 4 + 3] > 0) hwOverlapPx++;
            }
        }
        assert.strictEqual(hwOverlapPx, 0, 'hud_main must have 0 pixels overlapping hud_headway, got ' + hwOverlapPx);

        // 3. HUD brake meter grows RIGHT-to-LEFT while HUD ICE charging grows LEFT-to-RIGHT
        r.render(makeHudModel(false, false, false, 0, 0.14, 12), hudOpts, 2000); // ~3/12 brake segments
        const hCv = r.layers.hud_main.cv;
        const leftSegX = 10;                  // i=0 (leftmost segment center)
        const rightSegX = 6 + 11 * 14 + 4;    // i=11 (rightmost segment center)
        const segMidY = 89;
        const leftOff = (segMidY * hCv.w + leftSegX) * 4;
        const rightOff = (segMidY * hCv.w + rightSegX) * 4;
        assert(hCv.d[rightOff] > 220 && hCv.d[rightOff + 3] === 255, 'HUD brake light pressure must light RIGHTMOST segment amber');
        assert(hCv.d[leftOff] < 80 && hCv.d[leftOff + 1] < 90, 'HUD brake light pressure must leave LEFTMOST segment dim (right-to-left growth)');

        r.render(makeHudModel(false, false, false, -5.0, 0, 0), hudOpts, 2200); // ~4/12 ICE charge segments
        assert(hCv.d[leftOff + 1] > 180 && hCv.d[leftOff + 2] > 240 && hCv.d[leftOff + 3] === 255, 'HUD ICE charge must light LEFTMOST segment cyan');
        assert(hCv.d[rightOff + 1] < 90 && hCv.d[rightOff + 2] < 130, 'HUD ICE charge must leave RIGHTMOST segment dim (left-to-right growth)');

        // 4. Consumption has NO '+' sign; Charging/Regen consistently shows bolt + '+' everywhere
        assert.strictEqual(unitsMod.formatPowerKw(12.4).text, '12.4 kW');
        assert.strictEqual(unitsMod.formatPowerKw(12.4).charging, false);
        assert.strictEqual(unitsMod.formatPowerKw(0.0).text, '0.0 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).text, '+18.5 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).charging, true);

        r.render(makeHudModel(false, false, true, 12.4, 0, 0), hudOpts, 2400);
        assert.strictEqual(r.lastSummary.subText, '12.4 kW');
        assert.strictEqual(r.lastSummary.subBolt, false);

        r.render(makeHudModel(false, false, true, -18.5, 0, 0), hudOpts, 2600);
        assert.strictEqual(r.lastSummary.subText, '+18.5 kW');
        assert.strictEqual(r.lastSummary.subBolt, true);
        // Verify cyan bolt pixels exist left of '+18.5 kW' on HUD Line 2 (x=6..14, y=60..72)
        let hudRegenBoltPx = 0;
        for (let py = 60; py <= 72; py++) {
            for (let px = 6; px <= 14; px++) {
                const o = (py * hCv.w + px) * 4;
                if (hCv.d[o + 1] > 180 && hCv.d[o + 2] > 240 && hCv.d[o + 3] === 255) hudRegenBoltPx++;
            }
        }
        assert(hudRegenBoltPx >= 20, 'EV regen on HUD Line 2 must draw cyan lightning bolt before +18.5 kW, got ' + hudRegenBoltPx);

        // 5. Bold, full-height HUD lane guidance arrows (turning height matches straight; straight stem >= 7px wide)
        const { drawHudNav, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
        const laneCv = new Canvas(NW, NH);
        drawHudNav(laneCv, {
            kind: 'turn', dir: 'RIGHT', dist: '500', unit: 'ft', road: '',
            lanes: {
                lanes: [
                    { follows: ['LEFT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON', 'RIGHT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                markers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
                rec: 3,
            },
        }, { hideRoad: true });
        // 4 lanes * 40px = 160px centered in 264px -> x = 52..212 (Lane 0: 52..92, Lane 1: 92..132, Lane 3: 172..212), cy = 194 (y = 169..219)
        const spanY = (x0, x1) => {
            let lo = 999, hi = -1;
            for (let y = 166; y <= 220; y++) {
                for (let x = x0; x <= x1; x++) {
                    const o = (y * NW + x) * 4;
                    if (laneCv.d[o] > 200 && laneCv.d[o + 1] > 200 && laneCv.d[o + 2] > 200 && laneCv.d[o + 3] > 200) {
                        if (y < lo) lo = y;
                        if (y > hi) hi = y;
                    }
                }
            }
            return hi - lo + 1;
        };
        const leftTurnH = spanY(56, 88);
        const straightH = spanY(96, 128);
        const rightTurnH = spanY(176, 208);
        assert(leftTurnH >= 36 && rightTurnH >= 36,
            'Turning lane arrows must be tall (>=36px, not stubby 14px), got left=' + leftTurnH + ', right=' + rightTurnH + ', straight=' + straightH);

        // Straight arrow stem thickness at y = 204 (mid-stem well below arrowhead) in Lane 1 (x = 96..128)
        let stemWidthPx = 0;
        for (let x = 96; x <= 128; x++) {
            const o = (204 * NW + x) * 4;
            if (laneCv.d[o] > 200 && laneCv.d[o + 3] > 200) stemWidthPx++;
        }
        assert(stemWidthPx >= 7, 'Straight lane arrow stem must be bold (>=7px wide), got ' + stemWidthPx + 'px');
    });

    /* 27. Stopped '---' Efficiency, KombiIF Trip km->mi Fix, Media Wing Calibration (+22px & Middle-Right Curve), and Cluster Below-Speed Per-Line Off */
    await test('Stopped --- MPG/mi/kWh, KombiIF trip km decoding, calibrated media backdrop & per-line belowSpeed Off toggles', async () => {
        // 1. Stopped at red light: '--- MPG' (Gas) and '--- mi/kWh' (EV)
        assert.strictEqual(unitsMod.formatEvEff(null, unitsMod.US_PRESET).value, '---');
        assert.strictEqual(unitsMod.formatFuelEff(null, false, unitsMod.US_PRESET).value, '---');

        const et = new EfficiencyTracker();
        assert(Math.abs(et.update({ speedKmh: 60, rpm: 1800, engineOn: true, dmeFuelLh: 5.0, bcFuelLPer100km: 8.5 }, 1000).fuelLPer100km - 8.333) < 0.05);
        const gasStopped = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.8, bcFuelLPer100km: 8.5 }, 1500);
        assert.strictEqual(gasStopped.fuelLPer100km, null, 'stopped gas engine must NOT fall back to bcFuelLPer100km');
        assert.strictEqual(gasStopped.isDfco, false);

        // 2. KombiIF.statusBordcomputerTravelData.wayPassed uses car display unit (mi on US cars, km on metric)
        //    and rejects BMW BN2020 unavailable/invalid sentinels (0xFFFD=65533..0xFFFF=65535; speed 4093..4095)
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const watchHandlers = {};
        const fakeSigs = {
            watch(iface, inst, handlers) {
                watchHandlers[iface] = handlers;
                return Promise.resolve({ shutdown() {} });
            },
        };
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', unitSystem: 'us' }, get(k) { return this.values[k]; } },
            signals: fakeSigs,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-trip-test-' + process.pid), edriveSharedPath: '' });
        hub.start();
        await new Promise((res) => setTimeout(res, 20));
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({
            wayPassed: 291, rideDurationHours: 1, rideDurationMinutes: 25,
        });
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerAverage({
            speedAverage1BC1: 298, statusUnitOfMeasurementSpeedBC: 'MPH',
        });
        const snapTrip = hub.snapshot(Date.now());
        assert(Math.abs(snapTrip.tripDistKm * 0.6213711922 - 291) < 0.05,
            'US car wayPassed=291 must display as 291.0 mi (not double-converted to 180.8 mi), got ' + (snapTrip.tripDistKm * 0.6213711922));
        assert.strictEqual(snapTrip.rawWayPassed, 291);
        assert.strictEqual(snapTrip.tripMinutes, 85);
        assert.strictEqual(unitsMod.formatSpeed(snapTrip.bcAvgSpeedKmh, unitsMod.US_PRESET).value, '30',
            'speedAverage1BC1=298 MPH must display as 30 mph');

        // Freshly unplugged "Since Charging": wayPassed=65533 (0xFFFD) & speedAverage=4094 (0xFFE) must clear to null (never 40720.3 mi / 409 mph!)
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({
            wayPassed: 65533, rideDurationHours: 4095, rideDurationMinutes: 255,
        });
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerAverage({
            speedAverage1BC1: 4094, statusUnitOfMeasurementSpeedBC: 'MPH',
        });
        const snapReset = hub.snapshot(Date.now());
        assert.strictEqual(snapReset.tripDistKm, null, 'wayPassed=65533 (0xFFFD) must clear tripDistKm to null (never 40720.3 mi)');
        assert.strictEqual(snapReset.bcAvgSpeedKmh, null, 'speedAverage1BC1=4094 (0xFFE) must clear bcAvgSpeedKmh to null (never 409 mph)');
        assert.strictEqual(snapReset.tripMinutes, null, 'invalid rideDuration must clear tripMinutes to null');

        // Metric car: UnitBN2020 distance=KM -> wayPassed=100 stays 100 km
        watchHandlers['de.bmw.infrastructure.EnvironmentalInformation'].UnitBN2020({ distance: 1 });
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({
            wayPassed: 100, rideDurationHours: 1, rideDurationMinutes: 10,
        });
        const snapMetricTrip = hub.snapshot(Date.now());
        assert.strictEqual(snapMetricTrip.tripDistKm, 100, 'metric car wayPassed=100 must stay 100 km');

        // ResetLogic3: reject 12-bit speedAverage sentinel 4094/4095, fall back to US miles when tachoDigital=0 (DEFAULT),
        // and clear stale trip/avgSpeed when switching from Refueling to freshly unplugged Charging!
        const { decodeResetLogicData } = require(path.join(APP_DIR, 'signals'));
        const rlRefuel = decodeResetLogicData({
            bcUnits: { tachoDigital: 0, averageConsumptionCombustion: 3, averageConsumptionElectric: 2 },
            activeResetLogic: 2,
            bcData3: [
                { resetOption: 'REFUEL', counterDistance: 2908, speedAverage: 298, consumptionCombustionAverageDigit: 310, consumptionElectricAverageDigit: 36 },
                { resetOption: 'CHARGE', counterDistance: 0, speedAverage: 4094, consumptionCombustionAverageDigit: 4094, consumptionElectricAverageDigit: 4094 },
            ],
        }, unitsMod.US_PRESET);
        assert(Math.abs(rlRefuel.tripDistKm * 0.6213711922 - 290.8) < 0.05, 'ResetLogic3 tachoDigital=0 on US car must keep 290.8 mi');
        assert.strictEqual(unitsMod.formatSpeed(rlRefuel.avgSpeedKmh, unitsMod.US_PRESET).value, '30');
        const rlCharge = decodeResetLogicData({
            bcUnits: { tachoDigital: 2, averageConsumptionCombustion: 3, averageConsumptionElectric: 2 },
            activeResetLogic: 3,
            bcData3: [
                { resetOption: 'REFUEL', counterDistance: 2908, speedAverage: 298 },
                { resetOption: 'CHARGE', counterDistance: 0, speedAverage: 4094 },
            ],
        }, unitsMod.US_PRESET);
        assert.strictEqual(rlCharge.tripDistKm, 0, 'freshly reset CHARGE counterDistance=0 must decode to 0');
        assert.strictEqual(rlCharge.avgSpeedKmh, null, 'ResetLogic3 speedAverage=4094 (0xFFE) must decode to null (never 409 mph)');
        hub.stop();

        // 3. Media wing backdrop calibration (direct 112-intersection grid homography against live 530e KOMBI4)
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 210) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 274 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        const redAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4];
        assert.strictEqual(alphaAt(1300, 90), 0, 'top edge must stay inset cleanly below y=90');
        assert.strictEqual(alphaAt(1520, 600), 0, 'bottom edge must stay inset cleanly above y=600');
        assert(alphaAt(1766, 356) > 35, 'middle-right backdrop must reach inner cyan arc at (1766, 356), got alpha=' + alphaAt(1766, 356));
        assert(alphaAt(1650, 200) > 35, 'upper-right backdrop must reach cyan arc at (1650, 200), got alpha=' + alphaAt(1650, 200));
        assert.strictEqual(alphaAt(1736, 455), 0, 'lower-right backdrop must NOT extrude past cyan rim at (1736, 455)');
        assert.strictEqual(alphaAt(1698, 515), 0, 'lower-right backdrop must NOT extrude past cyan rim at (1698, 515)');
        assert.strictEqual(alphaAt(1602, 598), 0, 'bottom-right corner must round inside cyan rim at (1602, 598)');
        assert.strictEqual(alphaAt(1380, 160), 0, 'upper-left backdrop must NOT extrude left of faint gray boomerang at (1380, 160)');
        assert(redAt(1440, 250) < 15, 'mid-left album art must NOT extrude left of faint gray boomerang at (1440, 250), got r=' + redAt(1440, 250));
        assert(redAt(1505, 355) < 15, 'inner elbow album art must stay inside faint gray boomerang vertex at (1505, 355), got r=' + redAt(1505, 355));
        assert(redAt(1555, 355) > 120, 'inside boomerang right of elbow at (1555, 355) must render album art, got r=' + redAt(1555, 355));

        // 4. Cluster below_speed & map_speed per-line Off settings
        const r = new OverlayRenderer({ allowPanel: true });
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 12.4, soc: 68, soc12: 88, stage: 'D', program: 'D', gear: 5, frictionG: 0 },
        };
        const countBandPx = (cv, y0, y1) => {
            let n = 0;
            for (let y = y0; y < y1; y++) {
                for (let x = 0; x < cv.w; x++) if (cv.d[(y * cv.w + x) * 4 + 3] > 180) n++;
            }
            return n;
        };

        // Line 1 ON, Line 2 OFF -> top band painted, bottom band empty
        r.render(m, { enabled: true, belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5000);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 4, 52) > 200, 'Line 1 ON must paint top band');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 55, 84), 0, 'Line 2 OFF must leave bottom band completely empty');

        // Line 1 OFF, Line 2 ON -> Line 2 shifts cleanly up to y=44
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'power', gearDisplay: 'next_to_d' }, 5100);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 20, 52) > 100, 'Line 1 OFF + Line 2 ON must draw power line cleanly up at y=44');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 56, 84), 0, 'bottom band must stay clean when Line 2 shifts up');

        // BOTH OFF -> below_speed hidden completely (and HUD stays visible!)
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5200);
        assert.strictEqual(r.layers.below_speed.visible, false, 'both lines OFF must hide below_speed layer completely');
        assert.strictEqual(r.lastSummary.showBelowSpeed, false);
        assert.strictEqual(r.layers.hud_main.visible, true, 'disabling cluster below_speed must not hide HUD');

        // Map-Only mode customizes Left & Right readouts and X/Y offsets independently (and keeps bezel-clipped map_speed off)
        const tmpWaze = path.join(os.tmpdir(), 'cm-waze-test27-' + process.pid + '.json');
        fs.writeFileSync(tmpWaze, JSON.stringify({ state: 'showing', target: 'map' }));
        const rMap = new OverlayRenderer({ allowPanel: true, wazeStatusPath: tmpWaze });
        rMap.render(m, {
            enabled: true, clusterSlotMode: 'map_only',
            mapLeftDisplay: 'eff_power', mapRightDisplay: 'cabin',
            mapLeftX: -20, mapLeftY: 16, mapRightX: 24, mapRightY: -12,
        }, 5300);
        assert.strictEqual(rMap.layers.map_left.visible, true, 'map_left must render in eff_power mode');
        assert.strictEqual(rMap.layers.map_right.visible, true, 'map_right must render in cabin mode');
        assert.strictEqual(rMap.layers.map_left.rect.x, 186 - 20, 'mapLeftX must move map_left independently');
        assert.strictEqual(rMap.layers.map_left.rect.y, 380 + 16, 'mapLeftY must move map_left independently');
        assert.strictEqual(rMap.layers.map_right.rect.x, 680 + 24, 'mapRightX must move map_right independently');
        assert.strictEqual(rMap.layers.map_right.rect.y, 374 - 12, 'mapRightY must move map_right independently');
        assert(countBandPx(rMap.layers.map_left.cv, 0, 68) > 120, 'eff_power map_left must draw non-zero efficiency & power pixels');
        rMap.render(m, {
            enabled: true, clusterSlotMode: 'map_only',
            mapLeftDisplay: 'off', mapRightDisplay: 'off', mapRightGear: false, mapRightBrake: 'off',
        }, 5350);
        assert.strictEqual(rMap.layers.map_left.visible, false, 'mapLeftDisplay=off must hide map_left');
        assert.strictEqual(rMap.layers.map_right.visible, false, 'all map_right elements off must hide map_right');
        fs.unlinkSync(tmpWaze);
    });

    /* 28. HUD Road/Nav Alerts, Unseen Alert Auto-Yield, JSONL Logging & Dynamic HUD Contend */
    await test('HUD road/nav alert recreation, unseen-alert auto-yield, JSONL logging, and dynamic HUD contend', async () => {
        const {
            HudAlertTracker,
            decodeDisplayForesight,
            decodeWbkWarning,
            decodeTrafficPopupArgs,
            decodeConnectedRoadCondition,
        } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const {
            NavTracker,
            decodeEvents,
            decodeRenderedContent,
            parseHudStatusText,
        } = require(path.join(APP_DIR, 'nav_tracker'));
        const {
            NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
            drawHudAlertCard, drawHudAlertBanner, shortAlertLabel,
        } = require(path.join(APP_DIR, 'hud_nav_renderer'));

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hud-alerts-'));
        const logPath = path.join(tmpDir, 'hud-alerts.jsonl');
        const tracker = new HudAlertTracker({ alertLogPath: logPath, maxLogBytes: 4096 });
        const unitsUs = unitsMod.US_PRESET;
        const unitsMetric = unitsMod.METRIC_PRESET;
        let tNow = 100000;

        // 1. GuidanceEventList: maneuvers stay in events[], alerts decode cleanly into alerts[], unseen union kinds into unknownEvents[]
        const elReply = {
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [
                    {
                        intersection: {
                            uid: 10,
                            formattedDistance: { distance: '0.4', unit: 'MILE_US' },
                            description: { elements: [{ text: 'El Camino Real' }] },
                            direction: 'RIGHT',
                        },
                    },
                    {
                        speedCamera: {
                            uid: 21,
                            formattedDistance: { distance: '200', unit: 'METER' },
                            description: { elements: [] },
                        },
                    },
                    {
                        dangerousCurve: {
                            uid: 22,
                            formattedDistance: { distance: '350', unit: 'METER' },
                            dangerousCurveDirection: 'LEFT',
                        },
                    },
                    {
                        schoolZone: {
                            uid: 23,
                            formattedDistance: { distance: '3000', unit: 'METER' }, // beyond 800m horizon
                        },
                    },
                    {
                        brandNewHazardType: {
                            uid: 99,
                            formattedDistance: { distance: '300', unit: 'METER' },
                            severityCode: 7,
                        },
                    },
                ],
            }],
        };
        const decEl = decodeEvents(elReply);
        assert.strictEqual(decEl.ok, true);
        assert.strictEqual(decEl.events.length, 1, 'only turn maneuver should land in events[]');
        assert.strictEqual(decEl.alerts.length, 3, 'known alert kinds should land in alerts[]');
        assert.strictEqual(decEl.alerts[0].icon, 'camera');
        assert.strictEqual(decEl.alerts[0].severity, 'red', 'speedCamera <= 250m should be red');
        assert.strictEqual(decEl.alerts[1].icon, 'curve_left');
        assert.strictEqual(decEl.alerts[1].title, 'SHARP LEFT');
        assert.strictEqual(decEl.unknownEvents.length, 1, 'unrecognized union kind must be captured in unknownEvents[]');
        assert.strictEqual(decEl.unknownEvents[0].kind, 'brandNewHazardType');
        assert.strictEqual(decEl.unknownEvents[0].shouldYield, true);

        // 2. NavTracker: GuidanceRenderedContent NOTIFY works even when routeActive === false, and 0x321 slot is parsed
        const nt = new NavTracker({ crStatusPath: path.join(tmpDir, 'cr-status.txt') });
        nt.feedRenderedConfig('hud_view', { targetUI: 'HUD' });
        nt.feedRenderedContent('hud_view', {
            ramsesSceneId: 0x01000210,
            type: { contentType: 'NOTIFY' },
        }, 1000);
        fs.writeFileSync(path.join(tmpDir, 'cr-status.txt'),
            'slot 0x321 status 2: 0x01000600 class 0 map 1\nslot 0x323 status 1: 0x01000400 class 0 map 0\n');
        const ntSnap = nt.snapshot(tNow, 1000);
        assert.strictEqual(ntSnap.routeActive, false);
        assert(ntSnap.renderedNotify && ntSnap.renderedNotify.active, 'NOTIFY must surface even with no active route');
        assert.strictEqual(ntSnap.slot321Active, true, 'active 0x321 pop-up must be detected');
        assert.strictEqual(ntSnap.slot321Content, '0x1000600');

        // 3. Tracker yields for 0x321 pop-up & NOTIFY and logs both to hud-alerts.jsonl
        const s321 = tracker.snapshot(tNow, { mode: 'show_and_yield', units: unitsUs, hudNav: ntSnap });
        assert.strictEqual(s321.yieldHud, true);
        assert.strictEqual(s321.yieldReason, 'hud_popup_0x321');
        assert(tracker.stats.unseenLogged >= 2, '0x321 + NOTIFY must both be logged as unseen');

        // Clear 0x321 & NOTIFY -> holds for 1.5s grace period, then clears cleanly
        fs.writeFileSync(path.join(tmpDir, 'cr-status.txt'),
            'slot 0x321 status 1: 0x0 class 0 map 0\nslot 0x323 status 2: 0x01000400 class 0 map 1\n');
        nt.feedRenderedContent('hud_view', { ramsesSceneId: 0, type: { contentType: 'NONE' } }, 2000);
        tNow += 1000;
        const ntClear = nt.snapshot(tNow, 2000);
        assert.strictEqual(tracker.snapshot(tNow, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, true, '0x321 grace period should hold 1.5s after clear');
        tNow += 1600;
        assert.strictEqual(tracker.snapshot(tNow, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, false);

        // 4. DisplayForesight: SPEED_BUMB recreated, routine speed-limit ignored, unknown enum yields + logs
        assert.strictEqual(decodeDisplayForesight({ dispForesightEvent: 'GESCHWINDIGKEITSBEGRENZUNG', dispSpeedForesightDistance: 200 }).kind, 'routine');
        tracker.feedDisplayForesight({ dispForesightEvent: 'SPEED_BUMB', dispSpeedForesightDistance: 180 }, tNow);
        const sBump = tracker.snapshot(tNow, { mode: 'show_and_yield', units: unitsMetric, hudNav: ntClear });
        assert.strictEqual(sBump.yieldHud, false);
        assert(sBump.activeAlert && sBump.activeAlert.icon === 'bump' && sBump.activeAlert.title === 'SPEED BUMP');
        assert.strictEqual(sBump.activeAlert.dist, '200');
        assert.strictEqual(sBump.activeAlert.unit, 'm');

        // In yield_only mode, even recreatable alerts yield to BMW
        const sBumpYieldOnly = tracker.snapshot(tNow, { mode: 'yield_only', units: unitsMetric, hudNav: ntClear });
        assert.strictEqual(sBumpYieldOnly.yieldHud, true);
        assert.strictEqual(sBumpYieldOnly.yieldReason, 'yield_alert_bump');

        // Unknown DisplayForesight road-foresight enum -> recreated as non-yielding HUD pill + logs raw code
        tracker.feedDisplayForesight({ dispForesightEvent: 99, dispSpeedForesightDistance: 250 }, tNow + 100);
        const sUnkFs = tracker.snapshot(tNow + 100, { mode: 'show_and_yield', units: unitsMetric, hudNav: ntClear });
        assert.strictEqual(sUnkFs.yieldHud, false, 'unknown DisplayForesight road event must recreate as HUD pill instead of yielding');
        assert(sUnkFs.activeAlert && sUnkFs.activeAlert.icon === 'hazard' && sUnkFs.activeAlert.presentation === 'pill_only');
        tracker.feedDisplayForesight({ dispForesightEvent: 'KEINE_ANZEIGE', dispSpeedForesightDistance: 65535 }, tNow + 200);

        // 5b. BMW NaviCommonTypes.Distance struct & DelayTime struct on "Object detected" popup -> preserves distance & clean "OBJECT" pill label
        const decObjPopup = decodeTrafficPopupArgs([true, 'CID_RECO_POPUP_WITH_SPEECH', {
            eventName: 'Object detected',
            eventTextCause: '',
            distanceToEvent: { unit: 'FEET', displayLength: 500, rawLengthMeter: 152.4 },
            eventDelay: { valid: true, timebase: 'MINUTES', duration: 4 },
        }], 'traffic_popup2');
        assert.strictEqual(decObjPopup.action, 'render');
        assert.strictEqual(decObjPopup.alert.icon, 'hazard');
        assert.strictEqual(decObjPopup.alert.dist, '500', 'NaviCommonTypes.Distance displayLength must populate dist');
        assert.strictEqual(decObjPopup.alert.unit, 'ft', 'NaviCommonTypes.Distance unit FEET must map to ft');
        assert(Math.abs(decObjPopup.alert.metres - 152.4) < 0.1, 'NaviCommonTypes.Distance rawLengthMeter must populate metres');
        assert.strictEqual(decObjPopup.alert.subtitle, '+4 min', 'DelayTime struct (MINUTES=4) must decode to +4 min');
        assert.strictEqual(shortAlertLabel(decObjPopup.alert), 'OBJECT', 'Object detected must shorten cleanly to OBJECT (never Object d)');
        assert.strictEqual(shortAlertLabel({ title: 'Pothole ahead' }), 'POTHOLE', 'unmapped multi-word alert must prefer first whole word');

        // Fallback when rawLengthMeter is 0 but displayLength + unit are valid
        const decObjNoRawM = decodeTrafficPopupArgs([true, 'INFO', {
            eventName: 'Object detected',
            distanceToEvent: { unit: 'MILE_US', displayLength: 0.4, rawLengthMeter: 0 },
        }], 'traffic_popup2');
        assert.strictEqual(decObjNoRawM.alert.dist, '0.4');
        assert.strictEqual(decObjNoRawM.alert.unit, 'mi');
        assert.strictEqual(decObjNoRawM.alert.inside, false, '0.4 mi with rawLengthMeter=0 must not be treated as inside');
        assert(decObjNoRawM.alert.metres > 600 && decObjNoRawM.alert.metres < 660);

        // 5. TrafficInformation2.warningPopup with text -> recreated as HUD alert card; DETOUR -> yields
        const decPopup = decodeTrafficPopupArgs([true, 'INFO', {
            eventName: 'Uneven road surface',
            eventTextCause: 'Rough pavement ahead',
            distanceToEvent: 320,
            eventDelay: 0,
        }], 'traffic_popup2');
        assert.strictEqual(decPopup.action, 'render');
        assert.strictEqual(decPopup.alert.icon, 'bump');
        tracker.feedTrafficPopup('traffic_popup2', [true, 'INFO', {
            eventName: 'Uneven road surface',
            eventTextCause: 'Rough pavement ahead',
            distanceToEvent: 320,
            eventDelay: 0,
        }], tNow + 300);
        const sTi = tracker.snapshot(tNow + 300, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear });
        assert.strictEqual(sTi.yieldHud, false);
        assert(sTi.activeAlert && sTi.activeAlert.title === 'Uneven road surface' && sTi.activeAlert.icon === 'bump');
        assert.strictEqual(sTi.activeAlert.unit, 'mi', '320m (~1050ft) should format cleanly in miles for US units');
        tracker.feedTrafficPopup('traffic_popup2', [false], tNow + 400);

        // 6. ConnectedForesight.backendDataRoadCondition (numeric road-hazard code) -> recreated as non-yielding HUD pill + logs raw payload
        assert.strictEqual(decodeConnectedRoadCondition([{ backendDataRoadConditionEventtype: 15, backendDataRoadConditionDistance: 1023 }]).active, false);
        tracker.feedConnectedRoadCondition([{
            backendDataRoadConditionEventtype: 4,
            backendDataRoadConditionUnit: 1,
            backendDataRoadConditionEventnr: 1,
            backendDataRoadConditionOccurProbability: 85,
            backendDataRoadConditionDistance: 240,
            backendDataRoadConditionLength: 120,
            backendDataRoadConditionIndividualProperty1: 2,
        }], tNow + 500);
        const sRc = tracker.snapshot(tNow + 500, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear });
        assert.strictEqual(sRc.yieldHud, false, 'ConnectedForesight road condition must recreate as HUD pill instead of yielding');
        assert(sRc.activeAlert && sRc.activeAlert.icon === 'hazard' && sRc.activeAlert.presentation === 'pill_only' && sRc.activeAlert.metres === 240);
        tracker.feedConnectedRoadCondition([{ backendDataRoadConditionEventtype: 0, backendDataRoadConditionDistance: 1023 }], tNow + 600);

        // 7. DisplayDataServer2 WBK active collision warning -> ALWAYS yields (even when mode='off') + 1.5s hold-off
        assert.strictEqual(decodeWbkWarning({ warnBrakeCoordinator: { wbkMode: 'PRE_WARNING', wbkSym: 'CAR' } }).active, true);
        tracker.feedWbk({ warnBrakeCoordinator: { wbkMode: 'CRITICAL_WARNING', wbkSym: 'CAR' } }, tNow + 700);
        const sWbkOff = tracker.snapshot(tNow + 700, { mode: 'off', units: unitsUs, hudNav: ntClear });
        assert.strictEqual(sWbkOff.yieldHud, true, 'WBK collision warning MUST yield even when hudNavAlerts=off');
        assert.strictEqual(sWbkOff.safetyYield, true);
        tracker.feedWbk({ warnBrakeCoordinator: { wbkMode: 'NO_WARNING', wbkSym: 'NO_WARNING' } }, tNow + 800);
        assert.strictEqual(tracker.snapshot(tNow + 1500, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, true, 'WBK must hold off 1.5s after clear');
        assert.strictEqual(tracker.snapshot(tNow + 2500, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, false);

        // 8. Incoming phone call -> yields + 2s grace; Check Control -> passive observe only (never hides HUD)
        tracker.feedCallState({ aggregatedCallState: 'INCOMING' }, tNow + 2600);
        assert.strictEqual(tracker.snapshot(tNow + 2600, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldReason, 'incoming_call');
        tracker.feedCallState({ aggregatedCallState: 'ACTIVE' }, tNow + 3000);
        assert.strictEqual(tracker.snapshot(tNow + 4000, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, true, '2s grace after ring ends');
        assert.strictEqual(tracker.snapshot(tNow + 5200, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, false);
        tracker.feedCheckControl({ numberDisplayControlCheckControlMessage: 164, displayControlCheckControlMessage: 1 }, tNow + 5300);
        assert.strictEqual(tracker.snapshot(tNow + 5300, { mode: 'show_and_yield', units: unitsUs, hudNav: ntClear }).yieldHud, false, 'persistent CC must not hide HUD');

        // 9. Verify JSONL log file contents & structure
        const logLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert(logLines.length >= 6, 'expected >= 6 structured JSONL entries, got ' + logLines.length);
        const rcEntry = logLines.find((e) => e.source === 'connected_road_condition');
        assert(rcEntry && rcEntry.unseen === true && rcEntry.raw && rcEntry.raw.backendDataRoadConditionEventtype === 4,
            'unseen road condition raw payload must be preserved in hud-alerts.jsonl');
        const wbkEntry = logLines.find((e) => e.source === 'wbk_safety');
        assert(wbkEntry && wbkEntry.action === 'yield', 'WBK safety yield must be logged');

        // 10. Vector alert card & banner rendering + OverlayRenderer dynamic HUD contend & layout routing
        const cardCv = new Canvas(HUD_NAV_W, HUD_NAV_H);
        drawHudAlertCard(cardCv, { icon: 'bump', title: 'SPEED BUMP', subtitle: 'Rough pavement', dist: '200', unit: 'm', severity: 'amber' });
        let cardPx = 0;
        for (let i = 3; i < cardCv.d.length; i += 4) if (cardCv.d[i] > 180) cardPx++;
        assert(cardPx > 1200, 'drawHudAlertCard must paint visible vector icon, title and distance, got ' + cardPx);

        const banCv = new Canvas(HUD_ROAD_W, HUD_ROAD_H);
        drawHudAlertBanner(banCv, { icon: 'camera', title: 'SPEED CAMERA', subtitle: '', dist: '250', unit: 'm', severity: 'red' });
        let banPx = 0;
        for (let i = 3; i < banCv.d.length; i += 4) if (banCv.d[i] > 180) banPx++;
        assert(banPx > 400, 'drawHudAlertBanner must paint visible icon, title and distance, got ' + banPx);

        // OverlayRenderer: dynamic contend + alert card when cruising + alert banner when navigating + full hide on yield
        const setCalls = [];
        class FakeCR {
            constructor() { this.ready = true; this.targets = 'panel hud'; this._n = 0; }
            on() {}
            connect() {}
            image(opts) { const id = ++this._n; setCalls.push({ op: 'image', id, opts }); return id; }
            set(ref, patch) { setCalls.push({ op: 'set', ref, patch }); }
            pixels() {}
            close() {}
        }
        const rHud = new OverlayRenderer({ allowPanel: true, ClusterRender: FakeCR });
        rHud.connect();
        const baseModel = {
            units: unitsUs,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 65, rpm: 0, hvKw: 10, soc: 70, soc12: 88, stage: 'D', program: 'D', gear: 4, frictionG: 0,
                hudNav: { routeActive: false, guide: 'NONE', show: null, hasLanes: false, miniMapActive: false, wocHudShowing: false },
                hudAlerts: {
                    yieldHud: false, safetyYield: false, yieldReason: '',
                    activeAlert: { icon: 'bump', title: 'UNEVEN ROAD', subtitle: '', dist: '500', unit: 'ft', severity: 'amber' },
                },
            },
        };

        // Cruising with road alert -> contend=false, alert card in hud_nav, hud_road hidden
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 10000);
        assert.strictEqual(rHud.lastSummary.hudContend, false, 'cruising HUD must use contend: false');
        assert.strictEqual(rHud.layers.hud_main.contend, false);
        assert.strictEqual(rHud.lastSummary.showHudAlertCard, true);
        assert.strictEqual(rHud.lastSummary.showHudAlertBanner, false);
        assert.strictEqual(rHud.layers.hud_nav.visible, true);

        // Active CarPlay route + road alert:
        //   Phase 1 (0..2.5s, turn > 100m): briefly flashes full alert card in hud_nav while keeping hud_road intact
        baseModel.telemetry.hudNav = {
            routeActive: true, guide: 'CAR_PLAY', hasLanes: false, miniMapActive: false, wocHudShowing: false,
            show: { kind: 'turn', dir: 'RIGHT', dist: '0.3', unit: 'mi', road: 'Main St', shields: [], exitBadge: null },
        };
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 10200);
        assert.strictEqual(rHud.lastSummary.hudContend, true, 'CarPlay own-nav HUD must switch to contend: true');
        assert.strictEqual(rHud.layers.hud_main.contend, true);
        assert(setCalls.some((c) => c.op === 'set' && c.patch && c.patch.contend === true), 'cr.set must propagate contend: true');
        assert.strictEqual(rHud.lastSummary.hudAlertFlashing, true, 'Phase 1 (0..2.5s) must flash full alert card');
        assert.strictEqual(rHud.lastSummary.showHudAlertCard, true);
        assert.strictEqual(rHud.lastSummary.showHudRoad, true, 'road banner must stay visible during flash');
        assert.strictEqual(rHud.layers.hud_road.visible, true);
        assert.strictEqual(rHud.layers.hud_nav.visible, true);

        //   Phase 2 (>= 2.5s): restores turn arrow in hud_nav WITH compact alert pill seated at top of hud_nav while hud_road stays 100% exclusive to road name!
        const roadBufPhase1 = Buffer.from(rHud.layers.hud_road.cv.d);
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 12600);
        assert.strictEqual(rHud.lastSummary.hudAlertFlashing, false, 'Phase 2 (>= 2.5s) must finish flash');
        assert.strictEqual(rHud.lastSummary.showOwnHudNav, true, 'Phase 2 must restore turn-by-turn nav');
        assert.strictEqual(rHud.lastSummary.showHudAlertCoexist, true, 'Phase 2 must seat alert pill inside hud_nav');
        assert.strictEqual(rHud.lastSummary.showHudAlertCard, false);
        assert.strictEqual(rHud.layers.hud_road.visible, true);
        assert.strictEqual(rHud.layers.hud_nav.visible, true);
        assert.strictEqual(Buffer.compare(roadBufPhase1, Buffer.from(rHud.layers.hud_road.cv.d)), 0,
            'hud_road Row 1 must stay 100% exclusive to road name/shields (unchanged during Phase 2)');
        let pillTopPx = 0;
        const navCv = rHud.layers.hud_nav.cv;
        for (let y = 2; y < 34; y++) {
            for (let x = 6; x < navCv.w - 6; x++) {
                if (navCv.d[(y * navCv.w + x) * 4 + 3] > 180) pillTopPx++;
            }
        }
        assert(pillTopPx > 1200, 'Phase 2 hud_nav must draw compact alert pill in top strip (y=2..34), got ' + pillTopPx);

        //   Phase 2 stacked 2-level lanes + then maneuver + alert pill renders cleanly
        baseModel.telemetry.hudNav.hasLanes = true;
        baseModel.telemetry.hudNav.hasStackedLanes = true;
        baseModel.telemetry.hudNav.show = {
            kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', geom: 'EXIT_RIGHT_TAKE_RIGHT',
            dist: '0.4', unit: 'mi', road: 'North / Wolfe Rd', exitBadge: '12B',
            shields: [{ kind: 'interstate', num: '280' }],
            then: { kind: 'turn', dir: 'LEFT', gap: 180 },
            lanes: {
                lanes: [
                    { follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follow: 'SLIGHT_RIGHT', follows: ['SLIGHT_RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                rec: 1,
                markers: ['SOLID', 'DASHED', 'SOLID'],
                next: {
                    lanes: [
                        { follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'NONE' },
                        { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' },
                    ],
                    rec: 0,
                    markers: ['SOLID', 'DASHED', 'SOLID'],
                },
            },
        };
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 12800);
        assert.strictEqual(rHud.lastSummary.showHudAlertCoexist, true);
        let stackedBotPx = 0;
        for (let y = navCv.h - 56; y < navCv.h; y++) {
            for (let x = 0; x < navCv.w; x++) {
                if (navCv.d[(y * navCv.w + x) * 4 + 3] > 160) stackedBotPx++;
            }
        }
        assert(stackedBotPx > 400, 'stacked lanes must render cleanly below scaled arrow + alert pill');

        //   Imminent-turn safety guard (<= 100 m): new alert must skip flash takeover and go straight to coexist!
        baseModel.telemetry.hudNav.show = { kind: 'turn', dir: 'RIGHT', dist: '80', unit: 'm', road: 'Oak Ave', shields: [], exitBadge: null };
        baseModel.telemetry.hudAlerts = {
            yieldHud: false, safetyYield: false, yieldReason: '',
            activeAlert: { id: 'new_cam', icon: 'camera', title: 'SPEED CAMERA', subtitle: '', dist: '250', unit: 'm', severity: 'red' },
        };
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 13000);
        assert.strictEqual(rHud.lastSummary.hudAlertFlashing, false, 'must NEVER flash over an imminent <= 100m turn');
        assert.strictEqual(rHud.lastSummary.showOwnHudNav, true, 'imminent turn arrow must stay visible');
        assert.strictEqual(rHud.lastSummary.showHudAlertCoexist, true, 'imminent turn shows alert pill together with road banner');

        // Active safety/unseen yield -> ALL HUD layers hide and contend drops back to false
        baseModel.telemetry.hudAlerts = { yieldHud: true, safetyYield: true, yieldReason: 'safety_wbk', activeAlert: null };
        rHud.render(baseModel, { enabled: true, hudNavMode: 'own_nav_minimap' }, 13400);
        assert.strictEqual(rHud.lastSummary.hudYieldedToAlert, true);
        assert.strictEqual(rHud.lastSummary.hudContend, false);
        assert.strictEqual(rHud.layers.hud_main.visible, false);
        assert.strictEqual(rHud.layers.hud_road.visible, false);
        assert.strictEqual(rHud.layers.hud_nav.visible, false);

        // 11. CarPlay Google Maps stub TrafficEvent regression: empty zero-struct must NEVER fabricate "TRAFFIC AHEAD 50 ft" or yield HUD
        const { formatDistanceFromMetres } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        assert.deepStrictEqual(formatDistanceFromMetres(0, unitsUs), { dist: null, unit: null },
            'formatDistanceFromMetres(0) must return null (never fabricate 50 ft)');

        const stubReply = {
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [
                    {
                        intersection: {
                            uid: 1,
                            formattedDistance: { distance: '0.2', unit: 'MILE_US', rawDistance: 320 },
                            description: { elements: [{ text: 'Stevens Creek Blvd' }] },
                            direction: 'LEFT',
                        },
                    },
                    {
                        trafficEvent: {
                            uid: 0,
                            formattedDistance: { distance: '', unit: 'NONE', rawDistance: 0 },
                            description: { elements: [] },
                            delay: 0,
                            isInsideEvent: false,
                        },
                    },
                ],
            }],
        };
        const decStub = decodeEvents(stubReply);
        assert.strictEqual(decStub.ok, true);
        assert.strictEqual(decStub.events.length, 1);
        assert.strictEqual(decStub.alerts.length, 0, 'empty zero-struct trafficEvent must not create a false TRAFFIC AHEAD alert');
        assert.strictEqual(decStub.unknownEvents.length, 0, 'filtered trafficEvent stub must never fall through to unknownEvents / yield HUD');
        assert(decStub.ignoredTraffic && decStub.ignoredTraffic.source === 'guidance_event_list', 'ignored stub should be recorded for passive observation');

        // Projected CarPlay route ignores BMW Guidance.currentTrafficSituation background traffic
        const ntCp = new NavTracker({ crStatusPath: path.join(tmpDir, 'cr-cp.txt') });
        ntCp.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        ntCp.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
        ntCp.feedField('guidance', 'currentTrafficSituation', {
            trafficFlow: 'YELLOW',
            numberOfTrafficMessages: 3,
            trafficEvent: {
                uid: 0,
                formattedDistance: { distance: '', unit: 0, rawDistance: 0 },
                description: { elements: [] },
                delay: 0,
            },
        }, 1100);
        ntCp.feedEvents(stubReply, 1150, 1100);
        const cpSnap = ntCp.snapshot(tNow + 6000, 1200);
        assert.strictEqual(cpSnap.guide, 'CAR_PLAY');
        assert.strictEqual(cpSnap.navAlerts.length, 0, 'CarPlay Google Maps must have zero spurious TRAFFIC AHEAD alerts');
        const cpAlertSnap = tracker.snapshot(tNow + 6000, { mode: 'show_and_yield', units: unitsUs, hudNav: cpSnap });
        assert.strictEqual(cpAlertSnap.yieldHud, false);
        assert.strictEqual(cpAlertSnap.activeAlert, null);

        // Genuine BMW built-in traffic alert with description + distance + delay still renders cleanly
        const ntBmw = new NavTracker({ crStatusPath: path.join(tmpDir, 'cr-bmw.txt') });
        ntBmw.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntBmw.feedField('guidance', 'guidingProvider', 'BMW', 1000);
        ntBmw.feedField('guidance', 'currentTrafficSituation', {
            trafficFlow: 'RED',
            numberOfTrafficMessages: 1,
            trafficEvent: {
                uid: 77,
                formattedDistance: { distance: '0.5', unit: 'MILE_US', rawDistance: 804 },
                description: { elements: [{ text: 'Congestion on I-280' }] },
                delay: 420,
            },
        }, 1100);
        const bmwSnap = ntBmw.snapshot(tNow + 6500, 1200);
        assert.strictEqual(bmwSnap.navAlerts.length, 1);
        assert.strictEqual(bmwSnap.navAlerts[0].title, 'Congestion on I-280');
        assert.strictEqual(bmwSnap.navAlerts[0].subtitle, '+7 min');
        assert.strictEqual(bmwSnap.navAlerts[0].dist, '0.5');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 29. Per-Domain Right-Wing Alert Widgets, Force-Enable on Active Alert & Tier-1 Zero-Cost Alerts */
    await test('Per-domain alert widgets (Tires/Thermals/Electrical/Brakes), force-enable on alert & Tier-1 zero-cost alerts', () => {
        const { VehicleProfile, detectAnomalies, createAlertState } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { OverlayRenderer, formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const unitsUs = unitsMod.US_PRESET;

        // 1. All 4 use-case widgets & alert categories default to true in app.json; alerts pin temporarily without cluttering normal BC cycle
        const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const defByKey = {};
        appJson.settings.forEach((it) => { defByKey[it.key] = it.default; });
        assert.strictEqual(defByKey.widgetMedia, true);
        assert.strictEqual(defByKey.widgetEfficiency, true);
        assert.strictEqual(defByKey.widgetPerformance, true);
        assert.strictEqual(defByKey.widgetHealth, true);
        assert.strictEqual(defByKey.alertTires, true);
        assert.strictEqual(defByKey.alertThermals, true);
        assert.strictEqual(defByKey.alertElectrical, true);
        assert.strictEqual(defByKey.alertBrakes, true);
        assert.strictEqual(defByKey.alertColdRpm, false);

        const defaultSet = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: true, widgetHealth: true };
        const defaultPages = [0, 1, 2, 3, 4].map((st) => resolveRightWidgetPage(defaultSet, { active: true, bcStep: st }, false, 0, {}));
        assert.deepStrictEqual(defaultPages, ['media', 'efficiency', 'performance', 'health', 'off'],
            'normal BC cycle must have exactly 4 core use-case pages + off (5 stops)');

        // User disables Performance & Health -> normal BC cycle skips them cleanly
        const userDisabled = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: false, widgetHealth: false };
        const normalDisabledCycle = [0, 1, 2].map((st) => resolveRightWidgetPage(userDisabled, { active: true, bcStep: st }, false, 0, {}));
        assert.deepStrictEqual(normalDisabledCycle, ['media', 'efficiency', 'off']);

        // When Thermals alert fires, 'alert:thermals' pins temporarily at position 0 even when widgetPerformance=false!
        const forcedCycle = [0, 1, 2, 3].map((st) => resolveRightWidgetPage(userDisabled, { active: true, bcStep: st }, false, 0, { thermals: true }));
        assert.deepStrictEqual(forcedCycle, ['alert:thermals', 'media', 'efficiency', 'off'],
            'active alert must prepend temporary alert:thermals pin at index 0');

        // 2. Tier-1 Zero-Cost Alerts: Oil over-temp, Coolant high, HV temp, Slow leak, Axle imbalance, 12V charging drop, Charging fault, Downhill Brake heat, Cold RPM
        const st0 = createAlertState();
        const tBase = {
            speedKmh: 80, rpm: 2100, stage: 'D', program: 'D', gear: 6,
            oilTempC: 96, coolantTempC: 90, gearboxOilC: 82, battTempC: 26,
            v12: 14.1, soc12: 88, hvVolts: 365, ambientC: 18, frictionG: 0, frictionKw: 0,
            tpms: {
                FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
                FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
                RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
                RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
            },
        };
        assert.strictEqual(detectAnomalies(tBase, {}, unitsUs, st0, 1000, { vehicleType: 'phev', mode: 'gas_warm', brakeHeatPct: 0 }).alerts.length, 0);

        // 2a. Engine Oil Over-Temp + Axle Imbalance simultaneously -> multi-domain alertsByPage!
        const tMulti = Object.assign({}, tBase, {
            oilTempC: 128,
            tpms: Object.assign({}, tBase.tpms, { FL: { pressureBar: 2.18, targetBar: 2.41, tempC: 24 }, FR: { pressureBar: 2.49, targetBar: 2.41, tempC: 24 } }),
        });
        const detMulti = detectAnomalies(tMulti, {}, unitsUs, createAlertState(), 2000, { vehicleType: 'phev', mode: 'gas_warm', brakeHeatPct: 0 });
        assert.strictEqual(detMulti.alerts.length, 2, 'simultaneous tire + thermal alerts must both be retained');
        assert.strictEqual(detMulti.alertsByPage.tpms.id, 'tpms_imbalance');
        assert.strictEqual(detMulti.alertsByPage.thermals.id, 'oil_temp');

        // 2b. Slow tire leak (>= 0.21 bar drop in < 5 min across 2 consecutive readings)
        const stLeak = createAlertState();
        const tLeak1 = Object.assign({}, tBase, { tpms: Object.assign({}, tBase.tpms, { RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 } }) });
        detectAnomalies(tLeak1, {}, unitsUs, stLeak, 10000, { vehicleType: 'phev' });
        const tLeak2 = Object.assign({}, tBase, { tpms: Object.assign({}, tBase.tpms, { RL: { pressureBar: 2.38, targetBar: 2.62, tempC: 23 } }) });
        assert.strictEqual(detectAnomalies(tLeak2, {}, unitsUs, stLeak, 30000, { vehicleType: 'phev' }).alertsByPage.tpms, undefined, '1-sample drop waits for confirmation');
        const detLeak = detectAnomalies(tLeak2, {}, unitsUs, stLeak, 32000, { vehicleType: 'phev' });
        assert(detLeak.alertsByPage.tpms && detLeak.alertsByPage.tpms.id === 'tpms_leak', '2nd consecutive >=0.21 bar drop must flag slow leak');

        // 2c. Coolant high, HV battery hot/cold, 12V charging-system drop while driving, Plug-in charging fault
        assert.strictEqual(detectAnomalies(Object.assign({}, tBase, { coolantTempC: 110 }), {}, unitsUs, createAlertState(), 1000, { vehicleType: 'phev' }).alertsByPage.thermals.id, 'coolant_temp');
        assert.strictEqual(detectAnomalies(Object.assign({}, tBase, { battTempC: 44 }), {}, unitsUs, createAlertState(), 1000, { vehicleType: 'phev' }).alertsByPage.thermals.id, 'hv_temp');
        assert.strictEqual(detectAnomalies(Object.assign({}, tBase, { battTempC: -3 }), {}, unitsUs, createAlertState(), 1000, { vehicleType: 'phev' }).alertsByPage.thermals.id, 'hv_temp');
        assert.strictEqual(detectAnomalies(Object.assign({}, tBase, { charging: { plugConnected: true, lscStatus: 'error' } }), {}, unitsUs, createAlertState(), 1000, { vehicleType: 'phev' }).alertsByPage.electrical.id, 'chg_fault');

        const stChgDrop = createAlertState();
        const tV12Drop = Object.assign({}, tBase, { v12: 12.3, stage: 'D', speedKmh: 50 });
        assert.strictEqual(detectAnomalies(tV12Drop, {}, unitsUs, stChgDrop, 1000, { vehicleType: 'phev' }).alertsByPage.electrical, undefined);
        assert.strictEqual(detectAnomalies(tV12Drop, {}, unitsUs, stChgDrop, 12000, { vehicleType: 'phev' }).alertsByPage.electrical.id, 'v12_chg');

        // 2d. Cold-oil high-RPM guard: OFF by default, triggers only when alertColdRpm=true for >= 2s
        const stCold = createAlertState();
        const tColdRpm = Object.assign({}, tBase, { oilTempC: 30, rpm: 3800 });
        assert.strictEqual(detectAnomalies(tColdRpm, { alertColdRpm: false }, unitsUs, stCold, 1000, { vehicleType: 'phev', mode: 'gas_cold', coldCeilingRpm: 3200 }).alertsByPage.thermals, undefined);
        detectAnomalies(tColdRpm, { alertColdRpm: true }, unitsUs, stCold, 1000, { vehicleType: 'phev', mode: 'gas_cold', coldCeilingRpm: 3200 });
        assert.strictEqual(detectAnomalies(tColdRpm, { alertColdRpm: true }, unitsUs, stCold, 3500, { vehicleType: 'phev', mode: 'gas_cold', coldCeilingRpm: 3200 }).alertsByPage.thermals.id, 'cold_rpm');

        // 2e. Downhill Brake Thermal Load via VehicleProfile (sustained 95 kW hydraulic braking heats up -> triggers brake_heat!)
        const vp = new VehicleProfile();
        let lastProf = null;
        for (let ms = 1000; ms <= 60000; ms += 1000) {
            lastProf = vp.evaluate(Object.assign({}, tBase, { frictionKw: 95, frictionG: 0.25, speedKmh: 65 }), {}, unitsUs, ms);
        }
        assert(lastProf.brakeHeatPct >= 65, 'sustained downhill braking must raise brakeHeatPct >= 65, got ' + lastProf.brakeHeatPct);
        assert(lastProf.alertsByPage.brakes && lastProf.alertsByPage.brakes.id === 'brake_heat', 'must trigger brake_heat alert on brakes domain');
        assert(/^\d+%$/.test(lastProf.alertsByPage.brakes.heroVal), 'brake_heat alert must always show exact numeric % heroVal, got ' + lastProf.alertsByPage.brakes.heroVal);
        assert(lastProf.alertsByPage.brakes.detail.indexOf('%') >= 0, 'brake_heat detail must include exact threshold %');
        // Verify critical >=85% also keeps exact numeric % heroVal (never hiding behind text-only label)
        const critBrk = detectAnomalies(tBase, {}, unitsUs, createAlertState(), 2000, { vehicleType: 'phev', mode: 'gas_warm', brakeHeatPct: 91 });
        assert.strictEqual(critBrk.alertsByPage.brakes.severity, 'red');
        assert.strictEqual(critBrk.alertsByPage.brakes.heroVal, '91%');
        assert(critBrk.alertsByPage.brakes.detail.indexOf('85%') >= 0);

        // Per-category muting (alertBrakes=false silences brakes while keeping other categories active)
        const mutedProf = vp.evaluate(Object.assign({}, tBase, { frictionKw: 95, oilTempC: 128 }), { alertBrakes: false, alertThermals: true }, unitsUs, 61000);
        assert.strictEqual(mutedProf.alertsByPage.brakes, undefined, 'alertBrakes=false must mute brake_heat');
        assert(mutedProf.alertsByPage.thermals && mutedProf.alertsByPage.thermals.id === 'oil_temp', 'other categories stay active');

        // 3. OverlayRenderer: Engine Oil alert pins 'alert:thermals' (with amber dot!), BC dismiss steps cleanly to 'media', and alert vanishes once cleared!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsUs,
            profile: {
                vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null,
                brakeHeatPct: 24,
                alert: detMulti.alertsByPage.thermals,
                alerts: [detMulti.alertsByPage.thermals],
                alertsByPage: { thermals: detMulti.alertsByPage.thermals },
            },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 9.2, isDfco: false },
            telemetry: Object.assign({}, tBase, { oilTempC: 128, media: { active: true, title: 'Track', artist: 'Artist', bcStep: 0 } }),
        };
        r.render(model, userDisabled, 10000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:thermals', 'Oil over-temp must auto-switch to temporary alert:thermals pin');
        assert.strictEqual(r.lastSummary.activeAlert.id, 'oil_temp');
        assert.strictEqual(r.layers.right_dots.visible, true, 'temporary alert pin must briefly show colored page dots on trigger');
        assert.strictEqual(r.lastSummary.pageDotsCount, 4, 'cycle has alert:thermals + media + efficiency + off');

        // Press BC -> dismisses HUD alert, jumps straight to 'media', and cycling wraps cleanly back to 'alert:thermals' while active!
        model.telemetry.media.bcStep = 1;
        r.render(model, userDisabled, 10500);
        assert.strictEqual(r.lastSummary.alertDismissed, true);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        model.telemetry.media.bcStep = 2; // media(1) -> efficiency(2)
        r.render(model, userDisabled, 11000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency');
        model.telemetry.media.bcStep = 4; // off(3) -> alert:thermals(4) (stays pinned while active!)
        r.render(model, userDisabled, 11500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:thermals', 'temporary alert pin stays reachable via BC while alert is active');

        // 4. Pixel safety check on all 4 core pages + all 4 alert cards: ry >= 456 MUST stay 100% clear (above locked dots & Power %)
        const checkSafeBottom = (label) => {
            const cv = r.layers.right_widget.cv;
            let below = 0, lit = 0;
            for (let y = 0; y < cv.h; y++) {
                for (let x = 0; x < cv.w; x++) {
                    if (cv.d[(y * cv.w + x) * 4 + 3] > 0) {
                        lit++;
                        if (y >= 456) below++;
                    }
                }
            }
            assert(lit > 2000, label + ' must render visible content, got ' + lit);
            assert.strictEqual(below, 0, label + ' must keep ry >= 456 completely clear, got ' + below);
        };
        checkSafeBottom('thermals alert pin');
        // Clear alert -> temporary pin vanishes cleanly; verify Efficiency, Performance, Vehicle Health!
        model.profile.alert = null;
        model.profile.alerts = [];
        model.profile.alertsByPage = {};
        model.telemetry.media.bcStep = 1; r.render(model, defaultSet, 12000); assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency'); checkSafeBottom('efficiency');
        model.telemetry.media.bcStep = 2; r.render(model, defaultSet, 12200); assert.strictEqual(r.lastSummary.rightWidgetPage, 'performance'); checkSafeBottom('performance');
        model.telemetry.media.bcStep = 3; r.render(model, defaultSet, 12400); assert.strictEqual(r.lastSummary.rightWidgetPage, 'health'); checkSafeBottom('vehicle health');
        assert.strictEqual(r.lastSummary.pageDotsCount, 5, 'cleared alert vanishes -> back to 4 core pages + off');
        // Electrical & Brake alerts auto-pin cleanly with glowing red indicator dot
        model.profile.alerts = [{ id: 'v12', page: 'electrical', severity: 'red', title: '12V VOLTAGE CRITICAL', heroVal: '11.5 V', detail: '12V Aux Voltage < 11.7 V', advice: 'Check charging system' }];
        model.profile.alertsByPage = { electrical: model.profile.alerts[0] };
        r.render(model, defaultSet, 12600); assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:electrical'); checkSafeBottom('electrical alert pin');
        model.profile.alerts = [{ id: 'brake_heat', page: 'brakes', severity: 'red', title: 'BRAKES HOT', heroVal: '88%', detail: 'Estimated rotor heat > 85%', advice: 'Use lower gear / coast to cool' }];
        model.profile.alertsByPage = { brakes: model.profile.alerts[0] };
        r.render(model, defaultSet, 12800); assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:brakes'); checkSafeBottom('brakes alert pin');
        let redDotPx = 0;
        const dCv = r.layers.right_dots.cv;
        for (let i = 0; i < dCv.d.length; i += 4) {
            if (dCv.d[i + 3] > 200 && dCv.d[i] > 210 && dCv.d[i + 2] < 100) redDotPx++;
        }
        assert(redDotPx > 15, 'critical red alert pin must render glowing red indicator dot, got ' + redDotPx);
    });

    /* 30. Powertrain-Aware Stock Consumption Gauge Widget & ResetLogic3 Car Status Range Selection */
    await test('Powertrain-aware consumption widget (ResetLogic3 Car Status ranges, EV/Fuel auto-switch & chevron gauge)', () => {
        const { decodeResetLogicData, bcEvToKmPerKwh, decodeResetOption } = require(path.join(APP_DIR, 'signals'));
        const { OverlayRenderer, formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));

        // 1. app.json default & all 5 Car Status range options decode cleanly
        const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const effSetting = appJson.settings.find((it) => it.key === 'widgetEfficiency');
        assert(effSetting && effSetting.default === true, 'widgetEfficiency must default to true in app.json');

        assert.strictEqual(decodeResetOption(4).label, 'SINCE START');
        assert.strictEqual(decodeResetOption('CHARGE').label, 'SINCE CHARGE');
        assert.strictEqual(decodeResetOption(2).label, 'SINCE REFUEL');
        assert.strictEqual(decodeResetOption('INDIVIDUAL').label, 'INDIVIDUAL');
        assert.strictEqual(decodeResetOption(5).label, 'SINCE FACTORY');

        // 2. ResetLogic3 BCDataAll3 decoding selects the activeResetLogic entry accurately
        const rl3Sample = {
            activeResetLogic: 3, // CHARGE ("Since last charge")
            bcUnits: {
                tachoDigital: 'MILES',
                averageConsumptionCombustion: 'CONSUMPTION_US', // MPG US
                averageConsumptionElectric: 'MI',               // mi/kWh
            },
            bcData3: [
                { resetOption: 'STARTOFDRIVING', consumptionCombustionAverageDigit: 310, consumptionElectricAverageDigit: 38, counterDistanceEDrive: 124 },
                { resetOption: 'CHARGE', consumptionCombustionAverageDigit: 285, consumptionElectricAverageDigit: 34, counterDistanceEDrive: 191 },
                { resetOption: 'REFUEL', consumptionCombustionAverageDigit: 262, consumptionElectricAverageDigit: 31, counterDistanceEDrive: 840 },
                { resetOption: 'INDIVIDUAL', consumptionCombustionAverageDigit: 294, consumptionElectricAverageDigit: 35, counterDistanceEDrive: 410 },
                { resetOption: 'LONGTERM', consumptionCombustionAverageDigit: 278, consumptionElectricAverageDigit: 33, counterDistanceEDrive: 2150 },
            ],
        };
        const decCharge = decodeResetLogicData(rl3Sample, unitsMod.US_PRESET);
        assert.strictEqual(decCharge.resetOption, 'charge');
        assert.strictEqual(decCharge.resetLabel, 'SINCE CHARGE');
        assert(Math.abs((235.214583 / decCharge.avgFuelL100) - 28.5) < 0.05, 'fuel avg must decode 28.5 MPG US');
        assert(Math.abs((decCharge.avgEvKmPerKwh * 0.6213711922) - 3.4) < 0.05, 'electric avg must decode 3.4 mi/kWh');
        assert(Math.abs(decCharge.edriveDistKm - (19.1 * 1.609344)) < 0.1, 'eDrive miles counter must convert cleanly to km');

        // Switching Car Status selection to LONGTERM (5 = Since factory) updates average immediately
        const decFactory = decodeResetLogicData(Object.assign({}, rl3Sample, { activeResetLogic: 5 }), unitsMod.US_PRESET);
        assert.strictEqual(decFactory.resetOption, 'factory');
        assert.strictEqual(decFactory.resetLabel, 'SINCE FACTORY');
        assert(Math.abs((235.214583 / decFactory.avgFuelL100) - 27.8) < 0.05);

        // Bitfield / zero activeResetLogic without ConsumptionHistory3 or KombiIF match must NEVER fabricate 'SINCE START'
        const decBitfield = decodeResetLogicData(Object.assign({}, rl3Sample, { activeResetLogic: 31, availableResetLogic: 31 }), unitsMod.US_PRESET);
        assert.strictEqual(decBitfield.resetLabel, '', 'bitfield activeResetLogic must omit label cleanly rather than inventing SINCE START');
        assert.strictEqual(decBitfield.resetOption, null);

        // Explicit ConsumptionHistory3.resetOption (preferredResetOption) locks exact label & bucket even over bitfield activeResetLogic
        const decCh3 = decodeResetLogicData(Object.assign({}, rl3Sample, { activeResetLogic: 31 }), unitsMod.US_PRESET, { preferredResetOption: 'REFUEL' });
        assert.strictEqual(decCh3.resetOption, 'refuel');
        assert.strictEqual(decCh3.resetLabel, 'SINCE REFUEL');
        assert(Math.abs((235.214583 / decCh3.avgFuelL100) - 26.2) < 0.05);

        // Stale activeResetLogic=4 contradicted by live KombiIF BC1 matching REFUEL (26.2 MPG / 3.1 mi/kWh) re-locks to SINCE REFUEL;
        // ambiguous mismatch omits the label cleanly so wrong 'SINCE START' is never shown
        const decKombiMatch = decodeResetLogicData(
            Object.assign({}, rl3Sample, { activeResetLogic: 4 }),
            unitsMod.US_PRESET,
            { kombiFuelL100: 235.214583 / 26.2, kombiEvKmPerKwh: 3.1 * 1.609344 }
        );
        assert.strictEqual(decKombiMatch.resetLabel, 'SINCE REFUEL');
        const decKombiAmbig = decodeResetLogicData(
            Object.assign({}, rl3Sample, { activeResetLogic: 4 }),
            unitsMod.US_PRESET,
            { kombiFuelL100: 235.214583 / 44.0, kombiEvKmPerKwh: 6.2 * 1.609344 }
        );
        assert.strictEqual(decKombiAmbig.resetLabel, '', 'contradicted stale activeResetLogic with no unique bucket match must omit label');
        assert.strictEqual(decKombiAmbig.avgEvKmPerKwh, null, 'unconfirmed ResetLogic bucket must defer to live KombiIF BC1 average');

        // Metric L/100km + kWh/100km + KombiIF commaPositionValueBC
        const decMetric = decodeResetLogicData({
            activeResetLogic: 4,
            bcUnits: { tachoDigital: 'KILOMETERS', averageConsumptionCombustion: 1, averageConsumptionElectric: 1 },
            bcData3: [{ resetOption: 4, consumptionCombustionAverageDigit: 78, consumptionElectricAverageDigit: 185, counterDistanceEDrive: 191 }],
        }, unitsMod.METRIC_PRESET);
        assert(Math.abs(decMetric.avgFuelL100 - 7.8) < 0.05);
        assert(Math.abs((100 / decMetric.avgEvKmPerKwh) - 18.5) < 0.05);
        assert(Math.abs(bcEvToKmPerKwh(340, 2, 2, false) - (3.4 * 1.609344)) < 0.05, 'KombiIF commaPos=2 must decode 340 -> 3.40 mi/kWh');

        // 3. BC cycle placement & powertrain-aware rendering (switches EV <-> Fuel by profile.isEv, NOT driveMode!)
        const cSet = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: true, widgetHealth: true };
        assert.strictEqual(resolveRightWidgetPage(cSet, { active: true, bcStep: 1 }, false, 0, {}), 'efficiency');

        // Verify plain-English frameless hybrid/eco status line across Sailing, Regen %, ICE start reasons & DFCO
        assert.strictEqual(formatEfficiencyStatus({ sailing: true }, {}, { vehicleType: 'phev', isEv: true }, unitsMod.US_PRESET).text, 'SAILING  -  COASTING FREE');
        assert.strictEqual(formatEfficiencyStatus({ regenRecoveryPct: 74 }, {}, { vehicleType: 'phev', isEv: true }, unitsMod.US_PRESET).text, 'eDRIVE  -  74% REGEN RECOVERY');
        assert.strictEqual(formatEfficiencyStatus({ iceStartReason: 'COLD_ENG' }, {}, { vehicleType: 'phev', isEv: false }, unitsMod.US_PRESET).text, 'ENGINE ON  -  WARM-UP');
        assert.strictEqual(formatEfficiencyStatus({ iceStartReason: 'LOW_SOC' }, {}, { vehicleType: 'phev', isEv: false }, unitsMod.US_PRESET).text, 'ENGINE ON  -  LOW BATTERY');
        assert.strictEqual(formatEfficiencyStatus({}, { isDfco: true }, { vehicleType: 'ice', isEv: false }, unitsMod.US_PRESET).text, 'COASTING  -  FUEL CUT');

        const r = new OverlayRenderer({ allowPanel: true });
        const evModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.76, fuelLPer100km: null, isDfco: false }, // 4.2 mi/kWh
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 10.6, soc: 68, stage: 'D', program: 'D', gear: 5, driveMode: 'sport',
                avgFuelL100: 8.25, avgEvKmPerKwh: 5.47, bcResetOption: 'charge', bcResetLabel: 'SINCE CHARGE',
                bcEdriveKm: 22.8, bcCoastingKm: 5.5, tripDistKm: 29.6, regenRecoveryPct: 74,
                media: { active: true, title: 'Song', artist: 'Art', bcStep: 1 },
            },
        };
        r.render(evModel, cSet, 1000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency');
        const cv = r.layers.right_widget.cv;
        let evCyan = 0, evCyanHigh = 0, evBelow = 0;
        for (let y = 0; y < cv.h; y++) {
            for (let x = 0; x < cv.w; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 0) {
                    if (y >= 456) evBelow++;
                    if (y >= 98 && y <= 324 && cv.d[o + 2] > 210 && cv.d[o + 2] > cv.d[o] + 90) {
                        evCyan++;
                        if (y < 230) evCyanHigh++;
                    }
                }
            }
        }
        assert(evCyan > 800, 'EV mode (even in Sport driveMode!) must render cyan EV boomerang fill, got ' + evCyan);
        assert.strictEqual(evCyanHigh, 0, '4.2 mi/kWh on wide 0..20 mi/kWh scale must stay below mid-scale (y>=230), got high=' + evCyanHigh);
        assert.strictEqual(evBelow, 0, 'efficiency widget must keep ry >= 456 completely clear above locked page dots');

        // Switch active powertrain to Gas (profile.isEv=false) with ICE warm-up reason -> silver-white Gas boomerang + wide 0..90 MPG!
        const gasModel = Object.assign({}, evModel, {
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4, isDfco: false },
            telemetry: Object.assign({}, evModel.telemetry, { rpm: 1950, hvKw: 0.5, driveMode: 'comfort', iceStartReason: 'COLD_ENG' }),
        });
        r.render(gasModel, cSet, 1500);
        let gasCyanInBar = 0, gasSilverInBar = 0;
        for (let y = 98; y <= 324; y++) {
            for (let x = 228; x <= 324; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200) {
                    if (cv.d[o + 2] > cv.d[o] + 80) gasCyanInBar++;
                    else if (cv.d[o] > 150 && cv.d[o + 1] > 155 && cv.d[o + 2] > 165) gasSilverInBar++;
                }
            }
        }
        assert(gasSilverInBar > 800, 'Gas mode must render brushed silver-white fuel chevron fill, got ' + gasSilverInBar);
        assert.strictEqual(gasCyanInBar, 0, 'Gas mode chevron bar must not use EV cyan fill');

        // EV regen lights blue charge segment below 0 (y = 308..340)
        const regenModel = Object.assign({}, evModel, {
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_regen', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 19.0, fuelLPer100km: null, isDfco: false },
            telemetry: Object.assign({}, evModel.telemetry, { hvKw: -24.0 }),
        });
        r.render(regenModel, cSet, 2000);
        let regenBlue = 0;
        for (let y = 308; y <= 340; y++) {
            for (let x = 165; x <= 270; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 2] > 220 && cv.d[o + 2] > cv.d[o] + 100) regenBlue++;
            }
        }
        assert(regenBlue > 200, 'EV regen must light blue charge pocket below 0, got ' + regenBlue);
    });

    /* 31. Auto-Fading iOS-Style Right-Wing Widget Page Indicator Dots on BC Switch */
    await test('Auto-fading iOS-style widget page indicator dots on BC switch (hold, smooth fade, off slot & hide)', () => {
        const { OverlayRenderer, formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));
        const r = new OverlayRenderer({ allowPanel: true });
        const pSet = { enabled: true, widgetMedia: true, widgetEfficiency: true, widgetPerformance: true, widgetHealth: true };
        const makeModel = (bcStep) => ({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 70, rpm: 0, hvKw: 11.5, soc: 72, stage: 'D', program: 'D', gear: 5,
                avgFuelL100: 7.8, avgEvKmPerKwh: 5.5, bcResetLabel: 'SINCE START',
                media: { active: true, playing: true, title: 'Midnight City', artist: 'M83', bcStep },
            },
        });

        // 1. Initial render (no BC press yet): dots stay hidden
        r.render(makeModel(0), pSet, 10000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.lastSummary.pageDotsAlpha, 0, 'dots must not flash on initial startup before BC press');
        assert(!r.layers.right_dots || r.layers.right_dots.visible === false);

        // 2. Press BC (0 -> 1 = efficiency): dots appear at full opacity on index 1 of 5 (media/efficiency/performance/health/off)
        r.render(makeModel(1), pSet, 11000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'efficiency');
        assert.strictEqual(r.lastSummary.pageDotsCount, 5);
        assert.strictEqual(r.lastSummary.pageDotsIdx, 1);
        assert.strictEqual(r.lastSummary.pageDotsAlpha, 1);
        assert.strictEqual(r.layers.right_dots.visible, true);
        const effDotsX = r.layers.right_dots.rect.x;
        const effDotsY = r.layers.right_dots.rect.y;
        const maxAlpha = (cv) => {
            let m = 0;
            for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > m) m = cv.d[i];
            return m;
        };
        assert(maxAlpha(r.layers.right_dots.cv) >= 245, 'full-opacity active dot must render bright white');

        // 3. Mid-fade (+2600ms -> 50% fade): alpha smoothly drops and isPageDotsFading() returns true
        r.render(makeModel(1), pSet, 13600);
        assert.strictEqual(r.isPageDotsFading(13600), true);
        assert(r.lastSummary.pageDotsAlpha > 0.45 && r.lastSummary.pageDotsAlpha < 0.55);
        const midA = maxAlpha(r.layers.right_dots.cv);
        assert(midA >= 130 && midA <= 185, 'fading dot alpha (dot over pill) must smoothly drop at 50% fade, got ' + midA);
        r.render(makeModel(1), pSet, 13880); // 85% through fade
        const lateA = maxAlpha(r.layers.right_dots.cv);
        assert(lateA > 10 && lateA < 90, 'late-fade alpha must drop smoothly below 90, got ' + lateA);

        // 4. After 3.0s (+3100ms): completely faded out and layer hidden
        r.render(makeModel(1), pSet, 14100);
        assert.strictEqual(r.lastSummary.pageDotsAlpha, 0);
        assert.strictEqual(r.layers.right_dots.visible, false);
        assert.strictEqual(r.isPageDotsFading(14100), false);

        // 5. Cycle to 'off' (bcStep = 4): right_widget hides immediately while right_dots briefly shows final 'off' dot, then hides
        r.render(makeModel(4), pSet, 15000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.layers.right_widget.visible, false, 'right_widget must hide on off page');
        assert.strictEqual(r.layers.right_dots.visible, true, 'page indicator must briefly show landing on off dot');
        assert.strictEqual(r.lastSummary.pageDotsIdx, 4);
        r.render(makeModel(4), pSet, 18200);
        assert.strictEqual(r.layers.right_dots.visible, false, 'page indicator must hide after fading on off page');

        // 6. Cycle back to 'media' (bcStep = 5): dots MUST stay locked at the exact same (x, y) across every page!
        r.render(makeModel(5), pSet, 19000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.layers.right_dots.visible, true);
        assert.strictEqual(r.layers.right_dots.rect.x, effDotsX, 'page dots X must stay locked across media & non-media pages');
        assert.strictEqual(r.layers.right_dots.rect.y, effDotsY, 'page dots Y must stay locked across media & non-media pages');
    });

    /* 32. Customizable Right-Wing Widget Order (Cycle Logic + WIDGET_ORDER RHMI Screen Persistence) */
    await test('Customizable right-wing widget order in Cluster settings (normalize, move, BC cycle & RHMI UI)', async () => {
        const {
            DEFAULT_WIDGET_ORDER, normalizeWidgetOrder, moveWidgetInOrder, buildRightWidgetCycle, resolveRightWidgetPage,
        } = require(path.join(APP_DIR, 'media_tracker'));

        // 1. normalizeWidgetOrder & moveWidgetInOrder edge cases (including legacy alias migration!)
        assert.deepStrictEqual(normalizeWidgetOrder(undefined), DEFAULT_WIDGET_ORDER);
        assert.deepStrictEqual(normalizeWidgetOrder('tpms,bogus,tpms,consumption'), [
            'health', 'efficiency', 'media', 'performance',
        ], 'must map legacy aliases (tpms->health, consumption->efficiency), deduplicate, drop unknown, and append remaining');
        assert.deepStrictEqual(moveWidgetInOrder(DEFAULT_WIDGET_ORDER, 3, 0), [
            'health', 'media', 'efficiency', 'performance',
        ]);
        assert.deepStrictEqual(moveWidgetInOrder(DEFAULT_WIDGET_ORDER, 0, 2), [
            'efficiency', 'performance', 'media', 'health',
        ]);

        // 2. buildRightWidgetCycle & resolveRightWidgetPage honor custom widgetOrder + temporary alert pins
        const customSet = {
            enabled: true,
            widgetMedia: true, widgetEfficiency: true, widgetPerformance: false, widgetHealth: true,
            widgetOrder: 'efficiency,health,media,performance',
        };
        assert.deepStrictEqual(buildRightWidgetCycle(customSet, false, {}), ['efficiency', 'health', 'media']);
        // Active alert prepends a temporary pin without mutating user order
        assert.deepStrictEqual(buildRightWidgetCycle(customSet, false, { thermals: true }), ['alert:thermals', 'efficiency', 'health', 'media']);
        // Charging auto-focuses first while plugged in (when no alert)
        assert.deepStrictEqual(buildRightWidgetCycle(customSet, true, {})[0], 'charging');
        // BC step 0 -> 'efficiency', step 1 -> 'health', step 2 -> 'media'
        assert.strictEqual(resolveRightWidgetPage(customSet, { active: true, bcStep: 0 }, false, 0, {}), 'efficiency');
        assert.strictEqual(resolveRightWidgetPage(customSet, { active: true, bcStep: 1 }, false, 0, {}), 'health');
        assert.strictEqual(resolveRightWidgetPage(customSet, { active: true, bcStep: 2 }, false, 0, {}), 'media');

        // Inactive media at #1 stays on 'media' instead of secretly jumping to #2 ('efficiency')
        const noMediaStaySet = Object.assign({}, customSet, { widgetOrder: 'media,efficiency,performance,health' });
        assert.strictEqual(resolveRightWidgetPage(noMediaStaySet, { active: false, bcStep: 0 }, false, 0, {}), 'media');

        // 3. End-to-end WIDGET_ORDER RHMI screen in hu_mock.js (4 clean positions!)
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-worder-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });
        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const hu = headUnit(builtRoot, {
            live: true, dataDir, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        try {
            hu.start();
            await wait(120);

            hu.ui.comp('TAB_CLUSTER').emit('action', {});
            await wait(30);
            hu.ui.comp('BTN_WIDGET_ORDER').emit('action', {});
            await wait(30);
            assert(hu.stack.includes('WIDGET_ORDER'), 'BTN_WIDGET_ORDER must open WIDGET_ORDER screen');

            // Select slot 1 ('efficiency') and tap Move Selected Up -> becomes slot 0!
            hu.ui.comp('WO_SLOT_1').emit('action', {});
            await wait(20);
            hu.ui.comp('WO_MOVE_UP').emit('action', {});
            await wait(20);
            assert.strictEqual(hu.settings.get('widgetOrder').split(',')[0], 'efficiency', 'Move Up must place efficiency at #1');
            assert.strictEqual(hu.settings.get('widgetOrder').split(',')[1], 'media');
            let saved = JSON.parse(fs.readFileSync(hu.settings.file, 'utf8'));
            assert.strictEqual(saved.widgetOrder, hu.settings.get('widgetOrder'), 'widgetOrder must persist to settings.json');

            // Tap slot 0 again to deselect, then tap slot 3 ('health') and tap slot 1 -> direct move to #2!
            hu.ui.comp('WO_SLOT_0').emit('action', {});
            await wait(20);
            hu.ui.comp('WO_SLOT_3').emit('action', {});
            await wait(20);
            hu.ui.comp('WO_SLOT_1').emit('action', {});
            await wait(20);
            saved = JSON.parse(fs.readFileSync(hu.settings.file, 'utf8'));
            assert.strictEqual(saved.widgetOrder.split(',')[0], 'efficiency');
            assert.strictEqual(saved.widgetOrder.split(',')[1], 'health', 'Direct slot tap must move health to #2');
            assert.strictEqual(saved.widgetOrder.split(',')[2], 'media');

            // Reset to default order
            hu.ui.comp('WO_RESET').emit('action', {});
            await wait(20);
            saved = JSON.parse(fs.readFileSync(hu.settings.file, 'utf8'));
            assert.strictEqual(saved.widgetOrder, DEFAULT_WIDGET_ORDER.join(','), 'WO_RESET must restore default order');
        } finally {
            if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            if (prevIpc !== undefined) process.env.CLUSTER_INFO_DIR = prevIpc; else delete process.env.CLUSTER_INFO_DIR;
            if (prevSock !== undefined) process.env.CLUSTER_METRICS_SOCKET = prevSock; else delete process.env.CLUSTER_METRICS_SOCKET;
            if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench; else delete process.env.CLUSTER_METRICS_BENCH;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 33. Passive ZF 8HP Gearbox, E-Motor Shaft, Sailing, BasicDataSet & Regen Recovery Telemetry */
    await test('Passive ZF 8HP gearbox engagement, shift timing, EV/ICE shaft RPM, sailing, ResetLogic3 extras & regen recovery %', () => {
        const {
            GearboxTracker, RegenTracker,
            decodePositiveEngagement, decodeSailingState, decodeSportPowertrain, decodeBasicDataSetExtras, decodeResetLogicData,
        } = require(path.join(APP_DIR, 'signals'));

        // 1. Powertrain.WheelMomentDrive4 engagement & rear-axle RPM
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 4 }).state, 'locked');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 'VOLLER_KRAFTSCHLUSS_ANTRIEB_RAD' }).state, 'locked');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 8 }).state, 'shifting');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 'TEILWEISER_KRAFTSCHLUSS_ANTRIEB_RAD__MANUELLER_SCHALTVORGANG_AKTIV' }).state, 'shifting');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 12 }).state, 'open');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 14 }).state, 'parked');
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 15 }).state, null);
        assert.strictEqual(decodePositiveEngagement({ statusPositiveEngagementPowerTrain: 4, actualValueRPMBackAxleRedundant: 720, qualifierActualValueRPMBackAxleRedundant: 1 }).rearAxleRpm, 720);
        assert.strictEqual(decodePositiveEngagement({ actualValueRPMBackAxleRedundant: 65535, qualifierActualValueRPMBackAxleRedundant: 15 }).rearAxleRpm, null);

        // 2. Efficiencytainment.statusPowerTrainSailing
        assert.strictEqual(decodeSailingState({ statusSailingDrive: 'SEGELN_AKTIV' }), true);
        assert.strictEqual(decodeSailingState({ statusSailingDrive: 5 }), true);
        assert.strictEqual(decodeSailingState({ statusSailingDrive: 0 }), false);
        assert.strictEqual(decodeSailingState({ statusSailingDrive: 15 }), null);

        // 3. FES.displaySportPowertrain & BasicDataSet extras (sentinel-safe)
        const sp = decodeSportPowertrain({ displaySportRpmEmachine: 1920, displaySportTorquePowertrain: 245, displaySportPowerPowertrain: 92 });
        assert.strictEqual(sp.emotorRpm, 1920);
        assert.strictEqual(sp.torqueNm, 245);
        assert.strictEqual(sp.powerKw, 92);
        assert.strictEqual(decodeSportPowertrain({ displaySportRpmEmachine: 65535, displaySportTorquePowertrain: 4095, displaySportPowerPowertrain: 4095 }), null);

        const bds = decodeBasicDataSetExtras({
            qualifierRpmEmETractSys1ActualValue: 1,
            rpmEmETractSys1ActualValue: 32768 + 1850,
            torquerpmEmETractSys1ActualValue: 2547, // 2547*0.5 - 1023.5 = 250 Nm
            mueEstimatedTyresStreet: 92,
            statusVoltageIntelligentBoardnetSensor: 142,
            qualifierValueDistributionLongitudinalTorqueRearAxisFrontAxis: 1,
            valueDistributionLongitudinalTorqueRearAxisFrontAxis: 30,
        });
        assert.strictEqual(bds.emotorRpm, 1850);
        assert.strictEqual(bds.emotorTorqueNm, 250);
        assert.strictEqual(bds.roadGripMu, 0.92);
        assert(Math.abs(bds.ibsV12 - 14.2) < 0.01);
        assert.strictEqual(bds.xdriveFrontPct, 30);

        // 4. Extended ResetLogic3 BCData3 fields (coasting, tripDist, avgSpeed, tripMinutes)
        const rl = decodeResetLogicData({
            activeResetLogic: 3,
            bcUnits: { tachoDigital: 'MILES', averageConsumptionElectric: 3 },
            bcData3: [{
                resetOption: 3,
                consumptionElectricAverageDigit: 36,
                counterDistance: 184,         // 18.4 mi
                counterDistanceEDrive: 142,   // 14.2 mi
                counterDistanceCoasting: 34,  // 3.4 mi
                speedAverage: 410,            // 41.0 mph
                dateTimeTrip: { hour: 1, minute: 12 },
            }],
        }, unitsMod.US_PRESET);
        assert(Math.abs(rl.tripDistKm / 1.609344 - 18.4) < 0.05);
        assert(Math.abs(rl.edriveDistKm / 1.609344 - 14.2) < 0.05);
        assert(Math.abs(rl.coastingDistKm / 1.609344 - 3.4) < 0.05);
        assert(Math.abs(rl.avgSpeedKmh / 1.609344 - 41.0) < 0.1);
        assert.strictEqual(rl.tripMinutes, 72);

        // 5. GearboxTracker: EV bellhousing RPM, hardware shift timing, torque & peak G
        const gt = new GearboxTracker();
        // Steady locked EV cruise in 6th gear (1.000:1) at 80 km/h with e-motor at 1835 rpm
        const s1 = gt.update({ gear: 6, stage: 'D', speedKmh: 80, iceRpm: 0, emotorRpm: 1835, hvKw: 22, engagement: 'locked', gLat: 0.45, gLong: -0.20 }, 1000);
        assert.strictEqual(s1.clutchState, 'locked');
        assert.strictEqual(s1.shaftSource, 'emotor');
        assert.strictEqual(s1.shaftRpm, 1835);
        assert.strictEqual(s1.ratioText, '1.00:1');
        assert(s1.inputTorqueNm > 80 && s1.inputTorqueNm < 130, 'EV physics torque fallback expected ~103 Nm, got ' + s1.inputTorqueNm);
        assert(s1.peakG >= 0.49, 'peakG should capture hypot(0.45, -0.20)');

        // Downshift 6 -> 4 via hardware engagement shifting -> locked over 165ms
        gt.update({ gear: 6, stage: 'D', speedKmh: 80, iceRpm: 3100, torqueNm: 385, engagement: 'shifting' }, 2000);
        gt.update({ gear: 4, stage: 'D', speedKmh: 80, iceRpm: 3250, torqueNm: 385, engagement: 'shifting' }, 2080);
        const s2 = gt.update({ gear: 4, stage: 'D', speedKmh: 80, iceRpm: 3060, torqueNm: 385, engagement: 'locked' }, 2165);
        assert(s2.lastShift && s2.lastShift.from === 6 && s2.lastShift.to === 4, 'must record 6->4 shift');
        assert.strictEqual(s2.lastShift.durationMs, 165, 'must time hardware shift precisely (165ms)');
        assert.strictEqual(s2.ratioText, '1.67:1');
        assert.strictEqual(s2.inputTorqueNm, 385);

        // Sub-250ms hardware event-edge shift (completed between render ticks) must still record exact duration
        const sHw = gt.update({
            gear: 8, stage: 'D', speedKmh: 110, iceRpm: 0, emotorRpm: null, hvKw: 14,
            engagement: 'locked', hwShift: { from: 7, to: 8, durationMs: 145, atMs: 3200 },
        }, 3250);
        assert(sHw.lastShift && sHw.lastShift.from === 7 && sHw.lastShift.to === 8 && sHw.lastShift.durationMs === 145,
            'event-edge hwShift must preserve sub-250ms hardware shift timing (145ms)');

        // Sailing overrides to 'sailing'
        const s3 = gt.update({ gear: 7, stage: 'D', speedKmh: 90, iceRpm: 0, sailing: true, engagement: 'open' }, 3000);
        assert.strictEqual(s3.clutchState, 'sailing');

        // Slip detection (+220 rpm above locked shaft speed)
        const s4 = gt.update({ gear: 4, stage: 'D', speedKmh: 80, iceRpm: 3320, engagement: 'locked' }, 4000);
        assert.strictEqual(s4.clutchState, 'slip', 'expected slip when measured shaft exceeds locked RPM by >120');

        // 6. RegenTracker: integrates EV regen vs hydraulic friction braking
        const rt = new RegenTracker();
        assert.strictEqual(rt.update(-20, 0, 50, 'D', 1000), null, 'first tick establishes baseline');
        rt.update(-30, 0, 45, 'D', 2000); // +30 kJ regen
        const pct = rt.update(0, 10, 40, 'D', 3000); // +10 kJ friction -> 30/(30+10) = 75%
        assert.strictEqual(pct, 75, 'regen recovery % must equal 75%');
    });

    /* 34. Drive-Mode-Matched Frameless Performance Widget (ZF 8HP EV/ICE Gearbox + G-Force + Limiters) */
    await test('Drive-mode-matched frameless Performance widget (Sport/Eco/Comfort palettes, EV/ICE gearbox & clearance)', () => {
        const { OverlayRenderer, performanceDrivePalette } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        // 1. Verify drive-mode palettes match BMW cluster themes & preserve neutral nominal thermal bars in Sport
        const pSport = performanceDrivePalette('sport', false, false);
        assert.strictEqual(pSport.mode, 'sport');
        assert(pSport.accentRgba[0] > 230 && pSport.accentRgba[2] < 90, 'Sport accent must be crimson-red');
        assert(pSport.nominalBar[0] > 190 && pSport.nominalBar[2] > 210, 'Sport nominal thermal bars must stay neutral silver so amber/red warnings pop');

        const pEco = performanceDrivePalette('eco', false, false);
        assert.strictEqual(pEco.mode, 'eco');
        assert(pEco.accentRgba[2] > 230 && pEco.accentRgba[0] < 90, 'Eco accent must be electric cyan-blue');

        const pComfEv = performanceDrivePalette('comfort', true, false);
        assert.strictEqual(pComfEv.mode, 'comfort_ev');
        assert(pComfEv.accentRgba[2] > 230, 'Comfort EV accent must use eDrive cyan');

        const pComfGas = performanceDrivePalette('comfort', false, false);
        assert.strictEqual(pComfGas.mode, 'comfort_gas');
        assert(pComfGas.accentRgba[0] > 220 && pComfGas.accentRgba[1] > 130 && pComfGas.accentRgba[2] < 90, 'Comfort Gas accent must use warm bronze-amber');

        // 2. Render Sport Red, Eco Cyan, Comfort Gas, Pure EV, and Cold Start states and verify colors + ry < 428
        const r = new OverlayRenderer({ allowPanel: true });
        const cv = new Canvas(536, 520);
        const baseT = {
            stage: 'D', program: 'M', gear: 4, driveMode: 'sport',
            rpm: 2840, oilTempC: 100, gearboxOilC: 90, battTempC: 31, iatC: 34,
            boostBar: 0.25, gLat: 0.56, gLong: -0.28, peakG: 0.78,
            brakeBar: 0, frictionG: 0, xdriveFrontPct: 30, roadGripMu: 0.94,
            tpms: { FL: { tempC: 48 }, FR: { tempC: 47 }, RL: { tempC: 44 }, RR: { tempC: 45 } },
            gearbox: {
                gear: 4, ratio: 1.667, ratioText: '1.67:1', shaftRpm: 2840, shaftSource: 'ice',
                slipRpm: 15, clutchState: 'locked', inputTorqueNm: 385,
                lastShift: { from: 6, to: 4, durationMs: 165, atMs: 1000 }, peakG: 0.78,
            },
        };
        const checkClear = (label) => {
            let below = 0, lit = 0;
            for (let y = 0; y < cv.h; y++) {
                for (let x = 0; x < cv.w; x++) {
                    const a = cv.d[(y * cv.w + x) * 4 + 3];
                    if (a > 0) {
                        lit++;
                        if (y >= 456) below++;
                    }
                }
            }
            assert(lit > 6000, label + ' must draw rich non-empty content, got ' + lit);
            assert.strictEqual(below, 0, label + ' must keep ry >= 456 completely clear above locked page dots, got ' + below);
        };

        // Sport Red (torque bar y=224..233 must render crimson-red pixels!)
        r._paintRightPerformance(cv, baseT, { vehicleType: 'phev', isEv: false, isCold: false, brakeHeatPct: 28 }, unitsMod.US_PRESET, 75);
        checkClear('Performance Sport');
        let sportRedBar = 0;
        for (let y = 224; y <= 233; y++) {
            for (let x = 26; x <= 280; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 220 && cv.d[o + 2] < 100) sportRedBar++;
            }
        }
        assert(sportRedBar > 600, 'Sport mode torque bar must render crimson-red fill, got ' + sportRedBar);

        // Eco / Pure EV (torque bar y=224..233 must render electric cyan pixels!)
        const evT = Object.assign({}, baseT, {
            driveMode: 'eco', program: 'D', gear: 6, rpm: 0, xdriveFrontPct: 0, roadGripMu: 0.94,
            gearbox: Object.assign({}, baseT.gearbox, { gear: 6, ratioText: '1.00:1', shaftRpm: 1920, shaftSource: 'emotor', inputTorqueNm: 245 }),
        });
        r._paintRightPerformance(cv, evT, { vehicleType: 'phev', isEv: true, isCold: false, brakeHeatPct: 12 }, unitsMod.METRIC_PRESET, 75);
        checkClear('Performance EV/Eco (RWD Grip)');
        let ecoCyanBar = 0;
        for (let y = 224; y <= 233; y++) {
            for (let x = 26; x <= 220; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 2] > 220 && cv.d[o] < 100) ecoCyanBar++;
            }
        }
        assert(ecoCyanBar > 600, 'Eco/EV mode torque bar must render cyan fill, got ' + ecoCyanBar);

        // Non-xDrive without roadGripMu falls back to live Throttle % bar (0% = empty track, 68% = active crimson bar)
        const rwdNoGrip = Object.assign({}, baseT, { xdriveFrontPct: 0, roadGripMu: null, pedalPct: 0 });
        r._paintRightPerformance(cv, rwdNoGrip, { vehicleType: 'phev', isEv: false, isCold: false, brakeHeatPct: 14 }, unitsMod.US_PRESET, 75);
        checkClear('Performance RWD Throttle 0%');
        let pedLit0 = 0;
        for (let y = 342; y <= 350; y++) {
            for (let x = 232; x <= 394; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 200 && cv.d[o + 2] < 100) pedLit0++;
            }
        }
        assert.strictEqual(pedLit0, 0, 'RWD fallback must show empty throttle track at 0% pedal (never static RWD 100% bar), got ' + pedLit0);

        r._paintRightPerformance(cv, Object.assign({}, rwdNoGrip, { pedalPct: 68 }), { vehicleType: 'phev', isEv: false, isCold: false, brakeHeatPct: 14 }, unitsMod.US_PRESET, 75);
        let pedLit68 = 0;
        for (let y = 342; y <= 350; y++) {
            for (let x = 232; x <= 394; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 200 && cv.d[o + 2] < 100) pedLit68++;
            }
        }
        assert(pedLit68 > 400, 'RWD fallback must illuminate live throttle bar at 68% pedal, got ' + pedLit68);

        // Cold Start Warm-Up (icy-blue ceiling in top pocket) + ICE turbo pushing hard (Boost + Caliper + Slip)
        r._paintRightPerformance(cv, Object.assign({}, baseT, { driveMode: 'comfort', oilTempC: 44, gearboxOilC: 36 }),
            { vehicleType: 'ice', isEv: false, isCold: true, coldCeilingRpm: 3500, brakeHeatPct: 4 }, unitsMod.US_PRESET, 75);
        checkClear('Performance Cold Warm-Up');

        r._paintRightPerformance(cv, Object.assign({}, baseT, {
            driveMode: 'sport', boostBar: 1.2, brakeBar: 44, frictionG: 0.45, oilTempC: 122, gearboxOilC: 108,
            gearbox: Object.assign({}, baseT.gearbox, { clutchState: 'slip', slipRpm: 190 }),
        }), { vehicleType: 'ice', isEv: false, isCold: false, brakeHeatPct: 64 }, unitsMod.US_PRESET, 75);
        checkClear('Performance ICE At-The-Limit');
    });

    await test('MGU Store offline on-unit build contract (mgu-repo.json, standalone mgu_build.py, upstream.json & Node 8 guard)', async () => {
        const crypto = require('crypto');
        const cp = require('child_process');
        const sha256 = (fp) => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');

        // 1. mgu-repo.json must declare a self-contained offline build with zero network access
        const repoCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
        assert.strictEqual(repoCfg.schema, 1);
        const buildCfg = repoCfg.apps && repoCfg.apps.build;
        assert(buildCfg && buildCfg.python === 'scripts/mgu_build.py', 'mgu-repo.json must use scripts/mgu_build.py');
        assert(fs.existsSync(path.join(ROOT, buildCfg.python)), 'scripts/mgu_build.py must exist in repo');
        assert(!buildCfg.network, 'mgu-repo.json must NOT require network for self-contained offline builds');
        assert(Array.isArray(buildCfg.args) && buildCfg.args.includes('--omit-sdk') && buildCfg.args.includes('{id}'),
            'mgu-repo.json args must pass --omit-sdk and {id}');
        assert(Array.isArray(buildCfg.shared) && buildCfg.shared.includes('vendor/mgu-kit') &&
            buildCfg.shared.includes('LICENSE'),
            'mgu-repo.json shared must include vendor/mgu-kit and LICENSE');
        buildCfg.shared.forEach((rel) => {
            assert(fs.existsSync(path.join(ROOT, ...rel.split('/'))), 'mgu-repo.json shared path missing: ' + rel);
        });

        // 2. upstream.json provenance hashes must match all vendored files on disk
        const upstreamManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'upstream.json'), 'utf8'));
        assert.strictEqual(upstreamManifest.schema, 1);
        assert(Array.isArray(upstreamManifest.vendored) && upstreamManifest.vendored.length >= 4);
        upstreamManifest.vendored.forEach((ent) => {
            const absPath = path.join(ROOT, ...ent.localPath.split('/'));
            assert(fs.existsSync(absPath), 'vendored upstream file missing: ' + ent.localPath);
            assert.strictEqual(sha256(absPath), ent.sha256,
                'upstream.json sha256 mismatch for ' + ent.localPath + ' — update via scripts/upstream.py');
        });

        // 2b. Verify truly isolated offline MGU Store on-unit build (copy ONLY app + build script + shared paths)
        const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mgu-offline-'));
        const copyTree = (srcPath, dstPath) => {
            const st = fs.statSync(srcPath);
            if (st.isDirectory()) {
                fs.mkdirSync(dstPath, { recursive: true });
                fs.readdirSync(srcPath).forEach((entry) => {
                    copyTree(path.join(srcPath, entry), path.join(dstPath, entry));
                });
            } else {
                fs.mkdirSync(path.dirname(dstPath), { recursive: true });
                fs.copyFileSync(srcPath, dstPath);
            }
        };
        try {
            copyTree(APP_DIR, path.join(isoDir, 'apps', 'cluster_metrics'));
            copyTree(path.join(ROOT, buildCfg.python), path.join(isoDir, buildCfg.python));
            buildCfg.shared.forEach((rel) => copyTree(path.join(ROOT, ...rel.split('/')), path.join(isoDir, ...rel.split('/'))));
            cp.execFileSync('python3', [buildCfg.python, '--omit-sdk', 'cluster_metrics'], {
                cwd: isoDir,
                env: Object.assign({}, process.env, { MGU_OUT: '1' }),
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            const ver = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')).version;
            const isoTgz = path.join(isoDir, 'dist', 'cluster_metrics@' + ver + '.tgz');
            assert(fs.existsSync(isoTgz), 'isolated offline MGU Store build must emit .tgz');
            assert(!fs.existsSync(path.join(isoDir, 'dist', 'cluster_metrics')), 'MGU_OUT build must clean staging tree');
        } finally {
            const rmTree = (p) => {
                if (!fs.existsSync(p)) return;
                if (fs.statSync(p).isDirectory()) {
                    fs.readdirSync(p).forEach((e) => rmTree(path.join(p, e)));
                    fs.rmdirSync(p);
                } else {
                    fs.unlinkSync(p);
                }
            };
            rmTree(isoDir);
        }

        // 3. Node 8.16.2 compatibility guard across lib/**/*.js, mgu-kit runtime, and oapgen
        const builtJsDir = path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'javascript');
        if (fs.existsSync(builtJsDir)) {
            const kitOut = path.join(builtJsDir, 'kit');
            assert(fs.existsSync(path.join(kitOut, 'mgu.js')), 'built package must bundle slim mgu-kit runtime');
            assert(!fs.existsSync(path.join(kitOut, 'gauges.js')) && !fs.existsSync(path.join(kitOut, 'renderd.js')),
                'built package must not bundle unrelated upstream kit bloat');
        }
        const node8Files = [];
        const collectJs = (dir, prefix) => {
            if (!fs.existsSync(dir)) return;
            fs.readdirSync(dir).forEach((entry) => {
                const full = path.join(dir, entry);
                const st = fs.statSync(full);
                if (st.isDirectory()) collectJs(full, prefix + entry + '/');
                else if (entry.endsWith('.js')) node8Files.push([prefix + entry, full]);
            });
        };
        collectJs(path.join(APP_DIR, 'lib'), 'lib/');
        collectJs(path.join(KIT_DIR, 'runtime'), 'mgu-kit/runtime/');
        node8Files.push(['mgu-kit/tools/oapgen/gen.js', path.join(KIT_DIR, 'tools', 'oapgen', 'gen.js')]);
        node8Files.forEach((pair) => {
            const label = pair[0], fp = pair[1];
            const src = fs.readFileSync(fp, 'utf8');
            new vm.Script(src, { filename: label });
            const codeNoComments = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ');
            assert(!/\\[pP]\{/.test(codeNoComments), label + ' uses Node 10+ RegExp Unicode property escape');
            assert(!/\(\?<(?![=!])[A-Za-z_$]/.test(codeNoComments), label + ' uses Node 10+ RegExp named capture group');
            assert(!/\bcatch\s*\{/.test(codeNoComments), label + ' uses Node 10.3+ optional catch binding');
            const stripped = stripCommentsAndStrings(src);
            assert(!/\?\.(?!\d)/.test(stripped), label + ' uses forbidden optional chaining ?.');
            assert(!/\?\?/.test(stripped), label + ' uses forbidden nullish coalescing ??');
            assert(!/\.finally\s*\(/.test(stripped), label + ' uses Node 10+ Promise.prototype.finally');
            assert(!/Object\.fromEntries\b/.test(stripped), label + ' uses Node 12+ Object.fromEntries');
            assert(!/\.(?:flat|flatMap)\s*\(/.test(stripped), label + ' uses Node 11+ Array.flat/flatMap');
            assert(!/mkdirSync\s*\([^;\n]*recursive/.test(stripped), label + ' uses Node 10.12+ mkdirSync recursive');
            assert(!/\bfs\.(?:rmSync|promises)\b/.test(stripped), label + ' uses Node 10+/14+ fs.rmSync/promises');
        });

        // 4. ReadOnlyDiag sleep-guard & vehicleConditionNoCrc lock/wake check
        const { ReadOnlyDiag } = require(path.join(KIT_DIR, 'runtime', 'readonly-diag'));
        const watches = {};
        const roSig = {
            calls: 0,
            proxy: async () => ({}),
            on: async () => {},
            onAvailable: async (_p, fn) => fn(true),
            call: async () => { roSig.calls++; return 'NO_ERROR'; },
            watch: async (iface, inst, handlers) => { watches[iface + '@' + inst] = handlers; return { shutdown() {} }; },
        };
        const roLog = { info() {}, warn() {}, error() {} };
        const realNow = Date.now;
        const realHrtime = process.hrtime;
        let fakeNow = realNow();
        let fakeMonoSec = 1000;
        Date.now = () => fakeNow;
        process.hrtime = () => [fakeMonoSec, 0];
        try {
            const ro = await new ReadOnlyDiag(roSig, roLog, { gapMs: 1, silentAfter: 3 }).init();
            watches['de.bmw.infrastructure.VehicleCondition@1'].vehicleConditionNoCrc({ statusConditionVehicle: 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG' });
            // Wall-clock jump (+3 years at cold boot) must NOT trip parked() prematurely
            fakeNow += 3 * 365 * 86400 * 1000;
            assert.strictEqual(ro.parked, false, 'ReadOnlyDiag.parked must ignore wall-clock RTC jumps');
            // Real monotonic 61s elapsed DOES activate parked()
            fakeMonoSec += 61;
            assert.strictEqual(ro.parked, true, 'ReadOnlyDiag.parked must activate after 60s monotonic on vehicleConditionNoCrc');
            for (let i = 0; i < 5; i++) await ro.read(0x07, 0x4304, 10);
            assert.strictEqual(ro.stats.sent, 0, 'sleep-guard holds must not increment ReadOnlyDiag stats.sent');
            assert.strictEqual(ro.stats.missed, 0, 'sleep-guard holds must not increment ReadOnlyDiag stats.missed');
            assert.strictEqual(ro.silent(0x07), false, 'sleep-guard holds must never mark healthy ECUs silent');
        } finally {
            Date.now = realNow;
            process.hrtime = realHrtime;
        }
    });

    /* 29. v0.9.9: Album art anti-wipe protection on BMW MGU track switches, empty getValue polls, multi-chunk & CarPlay COVER_FILE */
    await test('v0.9.9: Album art survives empty MGU getValue polls, pre-metadata push, multi-chunk & CarPlay COVER_FILE races', async () => {
        const cvOrange = new Canvas(64, 64);
        cvOrange.clear('#f97316');
        const pngOrange = cvOrange.png();
        const cvGreen = new Canvas(64, 64);
        cvGreen.clear('#16a34a');
        const pngGreen = cvGreen.png();
        const cvPurple = new Canvas(64, 64);
        cvPurple.clear('#9333ea');
        const pngPurple = cvPurple.png();

        // 1. Pre-metadata track switch + empty getValue('coverArt') replies must NEVER wipe valid artwork!
        const mt = new MediaTracker();
        let hmiHandlers = null;
        let mpHandlers = null;
        let emptyPolls = 0;
        mt.start({
            signals: {
                watch(iface, _inst, handlers) {
                    if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') {
                        hmiHandlers = handlers;
                        return Promise.resolve({
                            proxy: {
                                getValue(field) {
                                    if (field === 'coverArt') {
                                        emptyPolls++;
                                        return Promise.resolve({ sink: 0, coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] });
                                    }
                                    return Promise.resolve(null);
                                },
                            },
                            shutdown() {},
                        });
                    }
                    if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') {
                        mpHandlers = handlers;
                    }
                    return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                },
            },
        }, { info() {}, warn() {} }, { skipStalk: true, coverRetryDelaysMs: [50, 120, 220] });
        await new Promise((res) => setTimeout(res, 20));

        // Track 1 active with orange cover
        hmiHandlers.playerMetadata({ firstLineText: 'Track One', firstLineType: 3, secondLineText: 'Artist One', secondLineType: 1 });
        hmiHandlers.coverArt({ sink: 0, coverArtId: 1, totalSize: pngOrange.length, offset: 0, coverArt: pngOrange });
        await new Promise((res) => setTimeout(res, 110));
        assert(mt.cover && mt.cover.d[0] > 200 && mt.cover.d[1] > 90 && mt.cover.d[2] < 60, 'Track 1 orange cover must decode');

        // Track 2: BMW pushes coverArt BEFORE playerMetadata updates!
        const pollsBefore = emptyPolls;
        hmiHandlers.coverArt({ sink: 0, coverArtId: 2, totalSize: pngGreen.length, offset: 0, coverArt: pngGreen });
        hmiHandlers.playerMetadata({ firstLineText: 'Track Two', firstLineType: 3, secondLineText: 'Artist Two', secondLineType: 1 });
        await new Promise((res) => setTimeout(res, 280));
        assert(mt.cover && mt.cover.d[1] > mt.cover.d[0] && mt.cover.d[1] > mt.cover.d[2],
            'Track 2 green cover pushed before playerMetadata must NEVER be wiped out');
        assert.strictEqual(emptyPolls, pollsBefore, 'pre-metadata cover arrival must not even trigger redundant getValue polls');

        // 2. Empty poll reply during active multi-chunk transfer & after decode must NEVER abort chunks or wipe artwork!
        const half = Math.floor(pngPurple.length / 2);
        mt.feedHmiMetadata({ firstLineText: 'Track Three', firstLineType: 3, secondLineText: 'Artist Three', secondLineType: 1 }, Date.now());
        assert.strictEqual(mt.feedHmiCoverArt({ sink: 0, coverArtId: 3, totalSize: pngPurple.length, offset: 0, coverArt: pngPurple.slice(0, half) }, true), false);
        assert.strictEqual(mt.feedHmiCoverArt({ sink: 0, coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] }, false, { fromPoll: true }), false);
        assert(mt._chunkState && mt._chunkState.written === half, 'empty poll reply must NEVER abort in-flight multi-chunk cover transfer');
        assert.strictEqual(mt.feedHmiCoverArt({ sink: 0, coverArtId: 3, totalSize: pngPurple.length, offset: half, coverArt: pngPurple.slice(half) }, true), true);
        assert(mt.cover && mt.cover.d[2] > 180 && mt.cover.d[0] > 100 && mt.cover.d[1] < 90, 'multi-chunk purple cover must finish decoding cleanly');
        // Another empty poll must leave decoded purple cover untouched!
        mt.feedHmiCoverArt({ sink: 0, coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] }, false, { fromPoll: true });
        assert(mt.cover && mt.cover.d[2] > 180, 'empty getValue(coverArt) poll must NEVER wipe decoded cover');

        // 3. Genuine coverless radio switch (old cover > 10s ago, live push totalSize=0) clears stale HMI cover
        mt._startedAt = Date.now() - 20000;
        mt._coverBytesAt = Date.now() - 20000;
        mt.feedHmiMetadata({ firstLineText: 'FM 98.7', firstLineType: 3, secondLineText: 'Live Radio', secondLineType: 1 }, Date.now());
        mt.feedHmiCoverArt({ sink: 0, coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] }, false);
        assert.strictEqual(mt.cover, null, 'genuine live totalSize=0 push on coverless track must clear old HMI art');

        // 4. CarPlay COVER_FILE (with file:// prefix & delayed disk write) survives empty HmiMediaState fetchAll()!
        const tmpCover = path.join(os.tmpdir(), 'cluster-metrics-test-cover-' + Date.now() + '.png');
        try {
            const mtCp = new MediaTracker();
            mtCp.start({
                signals: {
                    watch(iface, _inst, handlers) {
                        if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') hmiHandlers = handlers;
                        if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') mpHandlers = handlers;
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            }, { info() {}, warn() {} }, { skipStalk: true, coverRetryDelaysMs: [120, 300] });
            await new Promise((res) => setTimeout(res, 15));

            // CarPlay announces COVER_FILE slightly BEFORE file is flushed to disk
            mpHandlers.currentItemMetadata([
                { key: 'TITLE', value: { stringValue: 'CarPlay Mid-Track' } },
                { key: 'ARTIST', value: { stringValue: 'CarPlay Artist' } },
                { key: 'COVER_FILE', value: { stringValue: 'file://' + tmpCover } },
            ]);
            setTimeout(() => { try { fs.writeFileSync(tmpCover, pngOrange); } catch (e) {} }, 80);
            await new Promise((res) => setTimeout(res, 520));
            const snapCp = mtCp.snapshot(Date.now(), false);
            assert(snapCp.cover && snapCp.cover.d[0] > 200, 'delayed CarPlay COVER_FILE with file:// prefix must load on retry');
            assert.strictEqual(snapCp.coverSource, 'file', 'snapshot must report file cover source');

            // Even after startup window passes, an empty HmiMediaState.coverArt frame must NOT wipe valid CarPlay COVER_FILE!
            mtCp._startedAt = Date.now() - 20000;
            mtCp._coverBytesAt = Date.now() - 20000;
            hmiHandlers.coverArt({ sink: 0, coverArtId: 0, totalSize: 0, offset: 0, coverArt: [] });
            assert(mtCp.cover && mtCp.cover.d[0] > 200, 'empty HmiMediaState.coverArt must NOT wipe valid CarPlay COVER_FILE');

            // 5. End-to-end OverlayRenderer._paintRightMedia renders non-zero colored album art + translucent backdrop
            const r = new OverlayRenderer({ allowPanel: true });
            const model = {
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                efficiency: { instantEff: null, heroText: '---', unit: 'mi/kWh', isEv: true, isDfco: false, isCoasting: false },
                telemetry: { speedKmh: 40, hvSoc: 60, gear: 3, stage: 'D', program: 'D', driveMode: 'hybrid', media: snapCp },
                summary: { rightWidgetPage: 'media', rightWidgetCycle: ['media', 'efficiency', 'off'] },
            };
            r.render(model, { enabled: true, rightWidgetMode: 'media', widgetMedia: true }, Date.now());
            const rw = r.layers.right_widget && r.layers.right_widget.cv;
            assert(rw, 'right_widget layer must be rendered');
            const cOff = ((98 + 88) * rw.w + (132 + 88)) * 4;
            assert(rw.d[cOff] > 200 && rw.d[cOff + 3] === 255, 'foreground 176x176 album art square must show orange pixels');
            // Outer wing backdrop (world 1660, 340 -> local 416, 252) must show translucent orange art backdrop
            const bOff = ((340 - 88) * rw.w + (1660 - 1244)) * 4;
            assert(rw.d[bOff] > 180 && rw.d[bOff + 3] > 60, 'translucent right-wing backdrop must show orange album glow');

            mtCp.stop();
        } finally {
            try { fs.unlinkSync(tmpCover); } catch (e) {}
        }
        mt.stop();
    });

    /* 30. Multi-source MediaSource routing (Bluetooth / USB / CarPlay switching, in-place COVER_FILE overwrite & album-vs-title fix) */
    await test('Multi-source MediaSource routes BT/USB MediaPlayer covers, clears stale CarPlay cover on switch & fixes BT album-as-title', async () => {
        const cvCp = new Canvas(64, 64);
        cvCp.clear('#2563eb');
        const pngCp = cvCp.png();
        const cvBt = new Canvas(64, 64);
        cvBt.clear('#16a34a');
        const pngBt = cvBt.png();
        const cvUsb1 = new Canvas(64, 64);
        cvUsb1.clear('#ea580c');
        const pngUsb1 = cvUsb1.png();
        const cvUsb2 = new Canvas(64, 64);
        cvUsb2.clear('#dc2626');
        const pngUsb2 = cvUsb2.png();

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mediasrc-'));
        const cpFile = path.join(tmpDir, 'cp_cover.png');
        const btFile = path.join(tmpDir, 'bt_cover.png');
        const usbFile = path.join(tmpDir, 'usb_shared_cover.png');
        fs.writeFileSync(cpFile, pngCp);
        fs.writeFileSync(btFile, pngBt);
        fs.writeFileSync(usbFile, pngUsb1);

        try {
            const mt = new MediaTracker();
            const watchedInsts = [];
            const shutdownInsts = [];
            let srcHandlers = null;
            let hmiHandlers = null;
            const mpHandlersByInst = {};

            mt.start({
                signals: {
                    watch(iface, inst, handlers) {
                        if (iface === 'de.bmw.infotainment.entertainment.mediasource.MediaSource') {
                            srcHandlers = handlers;
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') {
                            hmiHandlers = handlers;
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') {
                            watchedInsts.push(inst);
                            mpHandlersByInst[inst] = handlers;
                            return Promise.resolve({
                                proxy: { getValue: () => Promise.resolve(null) },
                                shutdown() { shutdownInsts.push(inst); },
                            });
                        }
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            }, { info() {}, warn() {} }, { skipStalk: true, coverRetryDelaysMs: [200, 500] });
            await new Promise((res) => setTimeout(res, 20));

            srcHandlers.sources([
                { sourceId: 'SRC_CP', displayText: 'Apple CarPlay', playerType: 8, instanceId: 'CarPlayMedia' },
                { sourceId: 'SRC_BT', displayText: 'iPhone Bluetooth', playerType: 'MEDIA_PLAYER', instanceId: 'ExternalDeviceBtA' },
                { sourceId: 'SRC_USB', displayText: 'USB Drive', playerType: { name: 'MEDIA_PLAYER', value: 8 }, instanceId: 'ExternalDeviceUsbFrontA' },
                { sourceId: 'SRC_FM', displayText: 'FM Radio', playerType: 1, instanceId: '' },
            ]);

            // 1. Start on CarPlay with blue artwork
            srcHandlers.activeSourceId('SRC_CP');
            mpHandlersByInst.CarPlayMedia.currentItemMetadata([
                { key: 'TITLE', value: { stringValue: 'CarPlay Song' } },
                { key: 'ARTIST', value: { stringValue: 'CP Artist' } },
                { key: 'COVER_FILE', value: { stringValue: cpFile } },
            ]);
            await new Promise((res) => setTimeout(res, 60));
            let s = mt.snapshot(Date.now(), false);
            assert(s.cover && s.cover.d[2] > 200, 'CarPlay blue cover must load');
            assert.strictEqual(s.activeMpInstance, 'CarPlayMedia');

            // 2. Switch to Bluetooth: must shut down CarPlayMedia, CLEAR stale CarPlay cover, open ExternalDeviceBtA,
            //    load green BT cover, AND show real track title even when HmiMediaState sends ALBUM in line 1!
            srcHandlers.activeSourceId('SRC_BT');
            assert.strictEqual(mt.cover, null, 'switching from CarPlay to BT must immediately clear old CarPlay cover');
            await new Promise((res) => setTimeout(res, 25));
            assert(shutdownInsts.indexOf('CarPlayMedia') >= 0, 'CarPlayMedia proxy must shut down on source switch');
            assert(watchedInsts.indexOf('ExternalDeviceBtA') >= 0, 'ExternalDeviceBtA must be watched when BT is active');

            hmiHandlers.playerMetadata({
                firstLineText: 'Greatest Hits Album', firstLineType: { name: 'ALBUM', value: 2 },
                secondLineText: 'BT Singer', secondLineType: { name: 'ARTIST', value: 1 },
            });
            hmiHandlers.mainMenuMetadata({
                firstLineText: 'Real BT Track', secondLineText: 'BT Singer', thirdLineText: 'Greatest Hits Album',
            });
            mpHandlersByInst.ExternalDeviceBtA.currentItemMetadata([
                { key: 3, value: { stringValue: 'Real BT Track' } },
                { key: 5, value: { stringValue: 'BT Singer' } },
                { key: 7, value: { stringValue: 'Greatest Hits Album' } },
                { key: 17, value: { stringValue: btFile } },
            ]);
            await new Promise((res) => setTimeout(res, 60));
            s = mt.snapshot(Date.now(), false);
            assert.strictEqual(s.title, 'Real BT Track', 'BT title must show actual track title, NOT album name');
            assert.strictEqual(s.artist, 'BT Singer', 'BT artist must be preserved');
            assert(s.cover && s.cover.d[1] > 140 && s.cover.d[2] < 100, 'BT green cover must load via ExternalDeviceBtA COVER_FILE');
            assert.strictEqual(s.activeMpInstance, 'ExternalDeviceBtA');

            // 3. Switch to USB audio with in-place overwritten COVER_FILE across two tracks
            srcHandlers.activeSourceId('SRC_USB');
            await new Promise((res) => setTimeout(res, 25));
            assert(watchedInsts.indexOf('ExternalDeviceUsbFrontA') >= 0, 'ExternalDeviceUsbFrontA must be watched on USB');
            mpHandlersByInst.ExternalDeviceUsbFrontA.currentItemMetadata([
                { key: 'TITLE', value: { stringValue: 'USB Song 1' } },
                { key: 'ARTIST', value: { stringValue: 'USB Band' } },
                { key: 'COVER_FILE', value: { stringValue: usbFile } },
            ]);
            await new Promise((res) => setTimeout(res, 60));
            s = mt.snapshot(Date.now(), false);
            assert(s.cover && s.cover.d[0] > 200 && s.cover.d[1] > 70, 'USB Track 1 orange cover must load');

            // USB Track 2 reuses the SAME file path and overwrites it 100ms after metadata arrives!
            mpHandlersByInst.ExternalDeviceUsbFrontA.currentItemMetadata([
                { key: 'TITLE', value: { stringValue: 'USB Song 2' } },
                { key: 'ARTIST', value: { stringValue: 'USB Band' } },
                { key: 'COVER_FILE', value: { stringValue: usbFile } },
            ]);
            setTimeout(() => { try { fs.writeFileSync(usbFile, pngUsb2); } catch (e) {} }, 100);
            await new Promise((res) => setTimeout(res, 560));
            s = mt.snapshot(Date.now(), false);
            assert(s.cover && s.cover.d[0] > 190 && s.cover.d[1] < 50, 'USB Track 2 overwritten in-place COVER_FILE must refresh to red art');

            // 4. Pure HmiMediaState fallback (no MediaPlayer): mainMenuMetadata [Title, Artist, Album] must NOT promote Album into Title,
            //    and DOES populate snapshot().album cleanly!
            const mtHmiOnly = new MediaTracker();
            mtHmiOnly.feedHmiMetadata({ firstLineText: 'Song Name', firstLineType: 0, secondLineText: 'Band Name', secondLineType: 1 }, Date.now());
            mtHmiOnly.feedHmiMainMenuMetadata({ firstLineText: 'Song Name', secondLineText: 'Band Name', thirdLineText: 'Album Name' });
            const sh = mtHmiOnly.snapshot(Date.now(), false);
            assert.strictEqual(sh.title, 'Song Name', 'mainMenuMetadata thirdLineText album must NEVER overwrite Song Name');
            assert.strictEqual(sh.artist, 'Band Name');
            assert.strictEqual(sh.album, 'Album Name', 'snapshot.album must capture album cleanly from mainMenuMetadata');

            // 5. Real-car bug repro: Start on CarPlay with art loaded, MediaSource SILENT, then switch live to Bluetooth!
            //    5a. Via HmiMediaState.menu + menuEntry change -> switches to ExternalDeviceBtA, loads BT cover & true title (NOT album!)
            const mtLiveSwitch = new MediaTracker();
            let swHmi = null;
            const swWatched = [];
            mtLiveSwitch.start({
                signals: {
                    watch(iface, inst, handlers) {
                        if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') {
                            swHmi = handlers;
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') {
                            swWatched.push(inst);
                            if (inst === 'CarPlayMedia') {
                                setTimeout(() => handlers.currentItemMetadata([
                                    { key: 'TITLE', value: { stringValue: 'CP Track' } },
                                    { key: 'ARTIST', value: { stringValue: 'CP Artist' } },
                                    { key: 'ALBUM', value: { stringValue: 'CP Album' } },
                                    { key: 'COVER_FILE', value: { stringValue: cpFile } },
                                ]), 10);
                            } else if (inst === 'ExternalDeviceBtA') {
                                // Emit playerState(PLAY=1) BEFORE currentItemMetadata (real MGU getValue order!)
                                setTimeout(() => handlers.playerState && handlers.playerState(1), 5);
                                setTimeout(() => handlers.currentItemMetadata([
                                    { key: 'TITLE', value: { stringValue: 'BT Real Track' } },
                                    { key: 'ARTIST', value: { stringValue: 'BT Real Artist' } },
                                    { key: 'ALBUM', value: { stringValue: 'BT Real Album' } },
                                    { key: 'COVER_FILE', value: { stringValue: btFile } },
                                ]), 15);
                            }
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            }, { info() {}, warn() {} }, { skipStalk: true, probeStepMs: 40, mismatchDelayMs: 60 });

            await new Promise((res) => setTimeout(res, 70));
            swHmi.menu({
                selectedEntryId: 101,
                menuEntries: [
                    { id: 101, name: 'Apple CarPlay', iconKind: 16 },
                    { id: 202, name: 'iPhone BT', iconKind: 14 },
                ],
            });
            swHmi.playerMetadata({
                menuEntry: 101, firstLineText: 'CP Track', firstLineType: 3, secondLineText: 'CP Artist', secondLineType: 1,
            });
            let sSw = mtLiveSwitch.snapshot(Date.now(), false);
            assert.strictEqual(sSw.source, 'CarPlay');
            assert(sSw.cover && sSw.cover.d[2] > 200, 'initial CarPlay art loaded');

            // Switch live from CarPlay -> Bluetooth without MediaSource firing!
            // Simulate CarPlay emitting PLAYER_STATE_PAUSE (3) right as audio focus shifts away!
            mtLiveSwitch.feedMediaPlayerState(3, Date.now());
            assert.strictEqual(mtLiveSwitch.snapshot(Date.now(), false).playing, false, 'CarPlay pause sets playing=false');
            swHmi.menu({ selectedEntryId: 202 });
            swHmi.playerMetadata({
                menuEntry: 202, firstLineText: 'BT Real Album', firstLineType: 2, secondLineText: 'BT Real Artist', secondLineType: 1,
            });
            await new Promise((res) => setTimeout(res, 120));
            sSw = mtLiveSwitch.snapshot(Date.now(), false);
            assert.strictEqual(sSw.source, 'Bluetooth', 'source must switch from CarPlay to Bluetooth immediately');
            assert.strictEqual(sSw.playing, true, 'stale CarPlay PAUSED state must NEVER stick after switching to playing Bluetooth');
            assert.strictEqual(sSw.activeMpInstance, 'ExternalDeviceBtA', 'must probe and lock onto ExternalDeviceBtA');
            assert.strictEqual(sSw.title, 'BT Real Track', 'BT title must be real track, NOT album name');
            assert.strictEqual(sSw.album, 'BT Real Album', 'BT album must be preserved in snapshot.album');
            assert(sSw.cover && sSw.cover.d[1] > 140 && sSw.cover.d[2] < 100, 'BT green cover must replace CarPlay blue cover');

            // Verify delayed trackProgress NEVER prematurely clears an explicit PAUSE from the active player
            mtLiveSwitch.feedMediaPlayerState(3, 10000, 'ExternalDeviceBtA');
            mtLiveSwitch.feedHmiProgress({ elapsed: 40, total: 210, hasProgress: true }, 10000);
            assert.strictEqual(mtLiveSwitch.snapshot(10100, false).playing, false);
            mtLiveSwitch.feedHmiProgress({ elapsed: 42, total: 210, hasProgress: true }, 12000);
            assert.strictEqual(mtLiveSwitch.snapshot(12100, false).playing, false,
                'delayed trackProgress tick must NOT clear an explicit PAUSED state');
            // PLAYER_STATE_UNKNOWN (0) also leaves explicit PAUSED intact; only explicit PLAY (1) resumes
            mtLiveSwitch.feedMediaPlayerState(0, 12200, 'ExternalDeviceBtA');
            assert.strictEqual(mtLiveSwitch.snapshot(12250, false).playing, false, 'PLAYER_STATE_UNKNOWN must not override PAUSED');
            mtLiveSwitch.feedMediaPlayerState(1, 12300, 'ExternalDeviceBtA');
            assert.strictEqual(mtLiveSwitch.snapshot(12350, false).playing, true, 'explicit PLAYER_STATE_PLAY resumes playing=true');
            // Stale CarPlayMedia instance emitting PAUSE must be ignored once Bluetooth is active
            mtLiveSwitch.feedMediaPlayerState(3, 12400, 'CarPlayMedia');
            assert.strictEqual(mtLiveSwitch.snapshot(12450, false).playing, true, 'late PAUSE from outgoing CarPlayMedia must be ignored');
            mtLiveSwitch.stop();

            // 5b. Even when BOTH MediaSource AND HmiMediaState.menu are completely silent, live CarPlay -> BT mismatch re-probes!
            const mtNoMenu = new MediaTracker();
            let nmHmi = null;
            mtNoMenu.start({
                signals: {
                    watch(iface, inst, handlers) {
                        if (iface === 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState') {
                            nmHmi = handlers;
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') {
                            if (inst === 'CarPlayMedia') {
                                setTimeout(() => handlers.currentItemMetadata([
                                    { key: 'TITLE', value: { stringValue: 'CP Only' } },
                                    { key: 'ARTIST', value: { stringValue: 'CP Singer' } },
                                    { key: 'COVER_FILE', value: { stringValue: cpFile } },
                                ]), 10);
                            } else if (inst === 'ExternalDeviceBtA') {
                                // Emit playerState(PLAY=1) BEFORE currentItemMetadata (real MGU getValue order!)
                                setTimeout(() => handlers.playerState && handlers.playerState(1), 5);
                                setTimeout(() => handlers.currentItemMetadata([
                                    { key: 'TITLE', value: { stringValue: 'BT Rescue Song' } },
                                    { key: 'ARTIST', value: { stringValue: 'BT Rescue Artist' } },
                                    { key: 'ALBUM', value: { stringValue: 'BT Rescue Album' } },
                                    { key: 'COVER_FILE', value: { stringValue: btFile } },
                                ]), 15);
                            }
                            return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                        }
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            }, { info() {}, warn() {} }, { skipStalk: true, probeStepMs: 40, mismatchDelayMs: 60 });
            await new Promise((res) => setTimeout(res, 70));
            nmHmi.playerMetadata({ firstLineText: 'CP Only', firstLineType: 3, secondLineText: 'CP Singer', secondLineType: 1 });
            // Simulate switching to Bluetooth track 2.5s later without MediaSource or menu updates
            mtNoMenu.mpUpdatedAt = Date.now() - 5000;
            nmHmi.playerMetadata({ firstLineText: 'BT Rescue Album', firstLineType: 2, secondLineText: 'BT Rescue Artist', secondLineType: 1 });
            await new Promise((res) => setTimeout(res, 180));
            const sNm = mtNoMenu.snapshot(Date.now(), false);
            assert.strictEqual(sNm.source, 'Bluetooth', 'mismatch re-probe must update source to Bluetooth even without menu/MediaSource');
            assert.strictEqual(sNm.title, 'BT Rescue Song', 'mismatch re-probe must recover true BT title');
            assert.strictEqual(sNm.album, 'BT Rescue Album');
            assert(sNm.cover && sNm.cover.d[1] > 140 && sNm.cover.d[2] < 100, 'mismatch re-probe must load BT cover art');
            mtNoMenu.stop();

            // 6. Optional Media widget album name line (mediaShowAlbum disabled by default in app.json; resized layout when enabled)
            const appCfg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
            const albumSetting = (appCfg.settings || []).find((st) => st.key === 'mediaShowAlbum');
            assert(albumSetting && albumSetting.default === false, 'mediaShowAlbum setting must exist and default to false');
            const mr = new OverlayRenderer({ allowPanel: true });
            const demoCov = require(path.join(APP_DIR, 'media_tracker')).getDemoCover();
            const mediaModel = {
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                efficiency: { instantEff: null, heroText: '---', unit: 'mi/kWh', isEv: true, isDfco: false, isCoasting: false },
                telemetry: {
                    speedKmh: 0, hvSoc: 60, gear: 0, stage: 'P', program: 'D', driveMode: 'hybrid',
                    media: {
                        active: true, playing: true, source: 'CarPlay',
                        title: 'Midnight City', artist: 'M83', album: "Hurry Up, We're Dreaming",
                        elapsedSec: 75, totalSec: 208, remainSec: 133, frac: 75 / 208,
                        cover: demoCov, coverRev: 1, bcStep: 0,
                    },
                },
                summary: {},
            };
            mr.render(mediaModel, { enabled: true, widgetMedia: true, mediaShowAlbum: false }, 1000);
            const bufNoAlbum = Buffer.from(mr.layers.right_widget.cv.d);
            mr.render(mediaModel, { enabled: true, widgetMedia: true, mediaShowAlbum: true }, 1050);
            const bufWithAlbum = Buffer.from(mr.layers.right_widget.cv.d);
            assert(!bufNoAlbum.equals(bufWithAlbum), 'enabling mediaShowAlbum must render the resized 3-line Media widget layout');
            // Verify resized 156x156 cover art top edge at y=86..94 is opaque (vs translucent backdrop in default y=98 layout)
            const topCoverOff = (90 * 536 + 220) * 4;
            assert.strictEqual(bufWithAlbum[topCoverOff + 3], 255, 'album-enabled layout must raise resized 156x156 cover to y=86');
            assert(bufNoAlbum[topCoverOff + 3] < 200, 'default layout keeps cover starting at y=98 (translucent backdrop at y=90)');

            mt.stop();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 31. Live Backdrop Curve Calibration UI (control point nudge, add/remove, live cluster preview & file save/reload) */
    await test('Live Backdrop Calibration UI nudges/adds/removes points, renders live contour preview & saves JSON file', async () => {
        const imgMod = require(path.join(APP_DIR, 'image_decode'));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cal-'));
        const calPath = path.join(tmpDir, 'backdrop_calibration.json');
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        try {
            imgMod.resetWingGeometry();
            const base = imgMod.getWingGeometry();
            const origOuterLen = base.outer.length;
            const origOuter0 = base.outer[0].slice();
            const origInner0 = base.inner[0].slice();
            const origHandleBotLen = base.handleBottom.length;
            const origHandleBot3 = base.handleBottom[3].slice();

            // 1. Live renderer preview on right_widget when backdropCal.active is true
            const r = new OverlayRenderer({ allowPanel: true });
            const baseModel = {
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                efficiency: { instantEff: null, heroText: '---', unit: 'mi/kWh', isEv: true, isDfco: false, isCoasting: false },
                telemetry: { speedKmh: 0, hvSoc: 50, gear: 0, stage: 'P', program: 'D', driveMode: 'hybrid', media: { active: false, bcStep: 0 } },
                summary: {},
                backdropCal: { active: true, curve: 'outer', pointIdx: 0, step: 5, saved: false },
            };
            r.render(baseModel, { enabled: true }, Date.now());
            assert.strictEqual(r.lastSummary.rightWidgetPage, 'backdrop_cal', 'backdropCal.active must switch right_widget to backdrop_cal');
            const rw = r.layers.right_widget && r.layers.right_widget.cv;
            assert(rw, 'backdrop_cal must render right_widget canvas');
            // Verify slim open-center crosshair ring (r~5) and tick (dx=+9) around point 0 (world 1445, 108 -> local 201, 20)
            const ptLx = origOuter0[1] - 1244;
            const ptLy = origOuter0[0] - 88;
            const ringOff = (ptLy * rw.w + (ptLx + 5)) * 4;
            const tickOff = (ptLy * rw.w + (ptLx + 9)) * 4;
            assert(rw.d[ringOff + 3] > 180 && rw.d[ringOff] > 200 && rw.d[ringOff + 1] > 180,
                'slim open yellow target ring must be visible at radius 5');
            assert(rw.d[tickOff + 3] > 220 && rw.d[tickOff] > 220,
                'slim 1px white crosshair tick must be visible outside the open ring');
            // Verify high-transparency fallback tint so stock gauge border stays clearly visible behind mask
            const midOff = ((350 - 88) * rw.w + (1620 - 1244)) * 4;
            assert(rw.d[midOff + 3] >= 30 && rw.d[midOff + 3] <= 55,
                'calibration fallback mask must be highly transparent (<=55 alpha), got ' + rw.d[midOff + 3]);

            // Verify live currently playing album art is used as translucent calibration backdrop when available
            const redCover = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4) };
            for (let i = 0; i < 176 * 176; i++) {
                redCover.d[i * 4] = 230; redCover.d[i * 4 + 1] = 45; redCover.d[i * 4 + 2] = 40; redCover.d[i * 4 + 3] = 255;
            }
            const artCalModel = Object.assign({}, baseModel, {
                telemetry: Object.assign({}, baseModel.telemetry, {
                    media: { active: true, title: 'Test', artist: 'Band', cover: redCover, coverRev: 2, bcStep: 0 },
                }),
            });
            r.render(artCalModel, { enabled: true }, Date.now() + 50);
            assert(rw.d[midOff + 3] >= 40 && rw.d[midOff + 3] <= 64 && rw.d[midOff] > 180 && rw.d[midOff + 2] < 80,
                'live album art must render as translucent calibration backdrop inside wing mask');

            // Verify 5-edge pan-handle & neck seam mask math (no seam dip at x=1384, y=110; filled handle at 1310,103; clear below at 1310,130)
            const maskCv = new Canvas(536, 520);
            imgMod.paintWingMaskPreview(maskCv, 1244, 88, [56, 189, 248, 200]);
            const maskAlphaAt = (wx, wy) => maskCv.d[((wy - 88) * maskCv.w + (wx - 1244)) * 4 + 3];
            assert(maskAlphaAt(1310, 103) >= 180, 'pan handle interior must be filled cleanly');
            assert.strictEqual(maskAlphaAt(1310, 130), 0, 'area below pan handle must remain completely transparent');
            assert(maskAlphaAt(1384, 110) >= 190, 'pan handle to main wing seam must have zero alpha dip');

            // Verify flat horizontal pan-handle underside editing works without X/Y clamping fights
            const flatGeom = imgMod.getWingGeometry();
            flatGeom.handleBottom[3][1] = 118;
            flatGeom.handleBottom[4][1] = 118;
            const normFlat = imgMod.setWingGeometry(flatGeom, true);
            assert.strictEqual(normFlat.handleBottom[3][1], 118, 'horizontal pan handle point 3 Y must stay exact');
            assert.strictEqual(normFlat.handleBottom[4][1], 118, 'horizontal pan handle point 4 Y must stay exact');

            // Verify legacy v0.9.10 calibration JSON without WING_HANDLE_BOTTOM_Y upgrades cleanly
            const legacy = imgMod.normalizeWingGeometry({
                WING_TOP_Y: base.top,
                WING_OUTER_X: base.outer,
                WING_INNER_X: [[92, 1246], [100, 1249], [111, 1304], [122, 1384], [358, 1533], [599, 1429]],
                WING_BOTTOM_Y: 599,
            });
            assert(legacy.handleBottom.length >= 4 && legacy.inner[0][0] === 122,
                'legacy JSON without WING_HANDLE_BOTTOM_Y must auto-split pan-handle underside');
            imgMod.resetWingGeometry();

            // 2. End-to-end BACKDROP_CAL RHMI screen inside hu_mock.js
            const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
            Object.keys(require.cache).forEach((k) => {
                if (k.indexOf(builtRoot) === 0) delete require.cache[k];
            });
            process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'nosock.sock');
            process.env.CLUSTER_METRICS_BENCH = '1';
            const wait = (ms) => new Promise((res) => setTimeout(res, ms));
            const hu = headUnit(builtRoot, {
                live: true, dataDir: tmpDir, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
            });
            try {
                hu.start();
                await wait(120);
                hu.ui.comp('TAB_CLUSTER').emit('action', {});
                await wait(25);
                hu.ui.comp('BTN_BACKDROP_CAL').emit('action', {});
                await wait(25);
                assert(hu.stack.includes('BACKDROP_CAL'), 'BTN_BACKDROP_CAL must open BACKDROP_CAL screen');

                // Nudge X+5, Y+5 on Outer Right Pt 1
                hu.ui.comp('CAL_X_PLUS').emit('action', {});
                hu.ui.comp('CAL_Y_PLUS').emit('action', {});
                // Add a control point, then remove it
                hu.ui.comp('CAL_ADD_PT').emit('action', {});
                hu.ui.comp('CAL_DEL_PT').emit('action', {});
                // Switch to Inner Left (outer -> inner) and nudge X-5 on Inner Left Pt 1
                hu.ui.comp('CAL_CURVE').emit('action', {});
                hu.ui.comp('CAL_X_MINUS').emit('action', {});
                // Switch to Top & Handle Top (inner -> top), then Pan Handle Bottom (top -> handleBottom)
                hu.ui.comp('CAL_CURVE').emit('action', {});
                hu.ui.comp('CAL_CURVE').emit('action', {});
                // Advance to Pt 4 (index 3) of Pan Handle Bottom and nudge Y+5
                hu.ui.comp('CAL_PT_NEXT').emit('action', {});
                hu.ui.comp('CAL_PT_NEXT').emit('action', {});
                hu.ui.comp('CAL_PT_NEXT').emit('action', {});
                hu.ui.comp('CAL_Y_PLUS').emit('action', {});
                // Cycle step size (5 -> 15)
                hu.ui.comp('CAL_STEP').emit('action', {});
                // Save calibration JSON file into dataDir
                hu.ui.comp('CAL_SAVE').emit('action', {});
                await wait(60);

                assert(fs.existsSync(calPath), 'CAL_SAVE must write backdrop_calibration.json to dataDir');
                const savedJson = JSON.parse(fs.readFileSync(calPath, 'utf8'));
                assert(Array.isArray(savedJson.WING_OUTER_X) && savedJson.WING_OUTER_X.length === origOuterLen,
                    'saved WING_OUTER_X must preserve count after add+delete');
                assert.strictEqual(savedJson.WING_OUTER_X[0][1], origOuter0[1] + 5, 'saved outer point X must reflect +5 nudge');
                assert.strictEqual(savedJson.WING_OUTER_X[0][0], origOuter0[0] + 5, 'saved outer point Y must reflect +5 nudge');
                assert.strictEqual(savedJson.WING_INNER_X[0][1], origInner0[1] - 5, 'saved inner-left point X must reflect -5 nudge');
                assert(Array.isArray(savedJson.WING_HANDLE_BOTTOM_Y) && savedJson.WING_HANDLE_BOTTOM_Y.length === origHandleBotLen,
                    'saved JSON must include WING_HANDLE_BOTTOM_Y array');
                assert.strictEqual(savedJson.WING_HANDLE_BOTTOM_Y[3][1], origHandleBot3[1] + 5,
                    'saved pan-handle underside point Y must reflect +5 nudge');

                // Reload test: reset in memory, then load from file and verify exact coordinates restored
                imgMod.resetWingGeometry();
                assert.strictEqual(imgMod.getWingGeometry().isCustom, false);
                const reloaded = imgMod.loadWingGeometryFile(calPath);
                assert(reloaded && reloaded.isCustom === true, 'loadWingGeometryFile must restore custom flag');
                assert.strictEqual(reloaded.outer[0][1], origOuter0[1] + 5, 'reloaded outer X must match saved file');
                assert.strictEqual(reloaded.inner[0][1], origInner0[1] - 5, 'reloaded inner-left X must match saved file');
                assert.strictEqual(reloaded.handleBottom[3][1], origHandleBot3[1] + 5, 'reloaded pan-handle underside Y must match saved file');

                // Reset button restores defaults
                hu.ui.comp('CAL_RESET').emit('action', {});
            } finally {
                if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            }
        } finally {
            imgMod.resetWingGeometry();
            if (prevSock !== undefined) process.env.CLUSTER_METRICS_SOCKET = prevSock; else delete process.env.CLUSTER_METRICS_SOCKET;
            if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench; else delete process.env.CLUSTER_METRICS_BENCH;
            try { fs.unlinkSync('/tmp/cluster_metrics_backdrop.json'); } catch (e) {}
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 32. HUD Navigation Alert Tiers, Waze-Style Segmented Traffic Pill & Sanitized Duration Readout */
    await test('HUD alerts sanitize 10k/100k ms/sentinel delays, enforce pill_only for traffic & render Waze-style segmented traffic pill', () => {
        const haMod = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const navMod = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudTrafficPill, measureHudTrafficPillHeight, measureHudTrafficPillWidth, drawHudAlertStandalonePill, drawHudNav } = require(path.join(APP_DIR, 'hud_nav_renderer'));

        // 1. Duration decoder: fixes 10k/100k ms & UInt32 sentinel readouts!
        assert.strictEqual(haMod.decodeNaviDelaySec({ timebase: { name: 'MILLISECONDS', value: 1 }, duration: 600000 }), 600,
            'enum-object MILLISECONDS 600000 must decode to 600s (+10 min), NOT +10000 min');
        assert.strictEqual(haMod.decodeNaviDelaySec(600000), 600, 'raw unlabeled 600000 ms must auto-scale to 600s');
        assert.strictEqual(haMod.decodeNaviDelaySec(6000000), 6000, 'raw unlabeled 6000000 ms must auto-scale to 6000s (1h 40m)');
        assert.strictEqual(haMod.decodeNaviDelaySec(0xFFFFFFFF), 0, 'UInt32 invalid sentinel 0xFFFFFFFF must be rejected');
        assert.strictEqual(haMod.decodeNaviDelaySec(65535), 0, 'UInt16 invalid sentinel 65535 must be rejected');
        assert.strictEqual(haMod.formatDelayMin(420, true), '+7m');
        assert.strictEqual(haMod.formatDelayMin(4500, true), '+1h 15m');
        assert.strictEqual(haMod.formatDelayMin(600000, false), '', 'implausible >4h duration must never format');

        // 2. Presentation tiers across all navigation alert types
        ['traffic', 'roadwork', 'slippery', 'bump', 'toll', 'yield'].forEach((ic) => {
            assert.strictEqual(haMod.classifyAlertPresentation(ic, 'amber', ic), 'pill_only', ic + ' must be pill_only');
        });
        ['accident', 'hazard', 'stop', 'rail', 'camera', 'school', 'pedestrian', 'curve_left', 'curve_right', 'curve_s'].forEach((ic) => {
            assert.strictEqual(haMod.classifyAlertPresentation(ic, 'amber', ic), 'flash_then_pill', ic + ' must be flash_then_pill');
        });
        assert.strictEqual(haMod.classifyAlertPresentation('roadwork', 'red', 'Road closed ahead'), 'flash_then_pill',
            'road closed must elevate to flash_then_pill');

        // 3. GuidanceEventList trafficEvent + TrafficFlowItem + ms-delay decoding
        const evReply = {
            GuidanceEventListError: 0,
            viewContent: [{
                eventsInView: [
                    {
                        trafficEvent: {
                            uid: 901,
                            distanceToDestination: 5000,
                            length: 2900,
                            isInsideEvent: true,
                            delay: 480000, // 8 min erroneously in ms!
                            formattedDistance: { distance: '0', unit: 'MILE_US', rawDistance: 0 },
                            formattedLength: { distance: '1.8', unit: 'MILE_US', rawDistance: 2900 },
                            description: { elements: [{ text: 'Traffic jam on I-280 N' }] },
                        },
                    },
                    { trafficFlowItem: { distanceToDestination: 4800, length: 700, flowStatus: 'ORANGE' } },
                    { trafficFlowItem: { distanceToDestination: 4100, length: 900, flowStatus: 'RED' } },
                    { trafficFlowItem: { distanceToDestination: 3200, length: 800, flowStatus: 'RED' } },
                    { trafficFlowItem: { distanceToDestination: 2400, length: 500, flowStatus: 'YELLOW' } },
                ],
            }],
        };
        const decEv = navMod.decodeEvents(evReply);
        assert.strictEqual(decEv.alerts.length, 1);
        const ta = decEv.alerts[0];
        assert.strictEqual(ta.icon, 'traffic');
        assert.strictEqual(ta.presentation, 'pill_only', 'traffic jam must be pill_only');
        assert.strictEqual(ta.subtitle, '+8 min', '480000ms delay must normalize to +8 min');
        assert(ta.traffic && ta.traffic.delayText === '+8m' && ta.traffic.lengthDist === '1.8' && ta.traffic.lengthUnit === 'mi');
        assert.deepStrictEqual(ta.traffic.segments, [
            { flow: 'orange', weight: 700 },
            { flow: 'red', weight: 900 },
            { flow: 'red', weight: 800 },
            { flow: 'yellow', weight: 500 },
        ], 'TrafficFlowItem sequence must preserve real BMW per-section lengths & colors');

        // 3b. Summary-only TrafficEvent (no TrafficFlowItem) must NOT fabricate fake 6 segments -> text-only pill!
        const summaryEvReply = {
            GuidanceEventListError: 0,
            viewContent: [{
                eventsInView: [{
                    trafficEvent: {
                        uid: 902,
                        distanceToDestination: 5000,
                        length: 2400,
                        isInsideEvent: false,
                        delay: 420,
                        formattedDistance: { distance: '0.4', unit: 'MILE_US', rawDistance: 640 },
                        formattedLength: { distance: '1.5', unit: 'MILE_US', rawDistance: 2400 },
                        description: { elements: [{ text: 'Traffic ahead' }] },
                    },
                }],
            }],
        };
        const decSummary = navMod.decodeEvents(summaryEvReply);
        assert.strictEqual(decSummary.alerts.length, 1);
        assert.strictEqual(decSummary.alerts[0].traffic.segments, null,
            'summary traffic event without TrafficFlowItem must NOT fabricate fake segments');
        assert.strictEqual(measureHudTrafficPillHeight(decSummary.alerts[0]), 42,
            'summary traffic alert without per-section flow must use compact 42px text-only pill');
        assert.strictEqual(measureHudTrafficPillHeight({
            icon: 'traffic', title: 'TRAFFIC', dist: '0.5', unit: 'mi', metres: 800, severity: 'amber', inside: false, traffic: {},
        }), 30, 'minimal distance-only traffic alert must use ultra-compact 30px 1-row text pill');

        // 3c. TrafficWidget.trafficLineForActiveGuidedRoute enriches summary alert with real length-weighted spans
        const hat = new haMod.HudAlertTracker({ disableFileLog: true });
        hat.feedTrafficLine({
            ccpDistanceToHorizont: 10000,
            length: 12000,
            items: [
                { trafficFlow: { startDistanceToHorizont: 10000, endDistanceToHorizont: 9360, levelOfService: 'FREE_TRAFFIC_FLOW' } },
                { trafficFlow: { startDistanceToHorizont: 9360, endDistanceToHorizont: 9000, levelOfService: 'HEAVY_TRAFFIC' } },
                { trafficFlow: { startDistanceToHorizont: 9000, endDistanceToHorizont: 7600, levelOfService: 'STATIONARY_TRAFFIC' } },
                { trafficFlow: { startDistanceToHorizont: 7600, endDistanceToHorizont: 7000, levelOfService: 'SLOW_TRAFFIC' } },
            ],
        }, 50000);
        const snapEnriched = hat.snapshot(50100, {
            units: unitsMod.US_PRESET,
            hudNav: { routeActive: true, navAlerts: [decSummary.alerts[0]], unknownEvents: [], hudSlots: '' },
        });
        assert(snapEnriched.activeAlert && snapEnriched.activeAlert.traffic && Array.isArray(snapEnriched.activeAlert.traffic.segments),
            'TrafficWidget.trafficLineForActiveGuidedRoute must enrich summary alert with real flow spans');
        assert.deepStrictEqual(snapEnriched.activeAlert.traffic.segments, [
            { flow: 'yellow', weight: 360 },
            { flow: 'dark_red', weight: 1400 },
            { flow: 'orange', weight: 600 },
        ], 'matched TrafficWidget flow spans must trim leading green and keep exact meter weights');
        assert.strictEqual(measureHudTrafficPillHeight(snapEnriched.activeAlert), 54,
            'enriched per-section traffic alert must use 54px continuous ribbon bar pill');

        // 4. OverlayRenderer: traffic jam NEVER shows large alert card (cruising OR nav); critical alert collapses to pill after 2.5s!
        const r = new OverlayRenderer({ allowPanel: true });
        const mkModel = (alert, hasTurn) => ({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { instantEff: null, heroText: '---', unit: 'mi/kWh', isEv: true, isDfco: false, isCoasting: false },
            telemetry: {
                speedKmh: 35, hvSoc: 60, gear: 3, stage: 'D', program: 'D', driveMode: 'hybrid',
                media: { active: false, bcStep: 0 },
                hudNav: hasTurn ? {
                    routeActive: true, guide: 'BMW', miniMapActive: false, wocHudShowing: false,
                    show: { kind: 'branch', dir: 'RIGHT', dist: '1.2', unit: 'mi', road: 'Page Mill Rd', exitBadge: '20', shields: [{ kind: 'interstate', num: '280' }] },
                } : { routeActive: false, guide: 'NONE', miniMapActive: false, wocHudShowing: false, show: null },
                hudAlerts: { yieldHud: false, safetyYield: false, activeAlert: alert },
            },
            summary: {},
        });

        // 4a. Traffic jam while cruising (no route): pill ONLY, NEVER large card!
        const jamAlert = Object.assign({}, ta, { traffic: Object.assign({}, ta.traffic, { progressFrac: 0.35 }) });
        r.render(mkModel(jamAlert, false), { enabled: true, hudEnabled: true }, 10000);
        assert.strictEqual(r.lastSummary.showHudAlertCard, false, 'traffic jam must NEVER trigger large alert card while cruising');
        assert.strictEqual(r.lastSummary.showHudAlertPillOnly, true, 'traffic jam while cruising must render standalone compact traffic pill');
        // Verify bottom half of hud_nav (y > 60) is completely transparent (only top pill drawn!)
        const hudCv = r.layers.hud_nav.cv;
        let lowerLit = 0;
        for (let y = 70; y < hudCv.h; y++) {
            for (let x = 0; x < hudCv.w; x++) {
                if (hudCv.d[(y * hudCv.w + x) * 4 + 3] > 0) lowerLit++;
            }
        }
        assert.strictEqual(lowerLit, 0, 'standalone traffic pill must leave lower HUD completely clear');
        // Verify neutral pill has zero bright red/amber border pixels along top rim (y = 3)
        let brightRim = 0;
        for (let x = 18; x < hudCv.w - 18; x++) {
            const o = (3 * hudCv.w + x) * 4;
            if (hudCv.d[o] > 180 && hudCv.d[o + 2] < 90) brightRim++;
        }
        assert.strictEqual(brightRim, 0, 'informational traffic pill must use neutral borderless background');
        // Verify segmented bar has colored pixels along y = 28..32
        let barRed = 0;
        for (let x = 20; x < hudCv.w - 20; x++) {
            const o = (30 * hudCv.w + x) * 4;
            if (hudCv.d[o + 3] > 200 && hudCv.d[o] > 200 && hudCv.d[o + 1] < 100) barRed++;
        }
        assert(barRed >= 20, 'Waze-style traffic bar must paint vivid red congestion section pixels');

        // Verify approaching traffic with advance warning starts with GREEN lead-in, continuous ribbon has ZERO dark seams,
        // and weights are genuinely length-proportional (200m yellow vs 1800m red -> red far wider than yellow)
        const appCv = new Canvas(264, 232);
        drawHudAlertStandalonePill(appCv, {
            icon: 'traffic', title: 'TRAFFIC', dist: '0.4', unit: 'mi', metres: 640, severity: 'amber', inside: false, presentation: 'pill_only',
            traffic: {
                lengthM: 2000, lengthDist: '1.2', lengthUnit: 'mi', delayText: '7 min',
                segments: [{ flow: 'yellow', weight: 200 }, { flow: 'red', weight: 1800 }],
                progressFrac: 0,
            },
        });
        let leadGreen = 0;
        for (let x = 24; x < 54; x++) {
            const o = (30 * appCv.w + x) * 4;
            if (appCv.d[o + 3] > 200 && appCv.d[o + 1] > 180 && appCv.d[o] < 100) leadGreen++;
        }
        assert(leadGreen >= 18, 'approaching traffic pill with advance warning must start ribbon with green lead-in');
        let darkSeams = 0, propYel = 0, propRed = 0;
        for (let x = 26; x < 240; x++) {
            const o = (30 * appCv.w + x) * 4;
            const rr = appCv.d[o], gg = appCv.d[o + 1], bb = appCv.d[o + 2];
            if (rr < 50 && gg < 50 && bb < 60) darkSeams++;
            if (rr > 200 && gg > 170 && bb < 70) propYel++;
            if (rr > 200 && gg < 90 && bb < 90) propRed++;
        }
        assert.strictEqual(darkSeams, 0, 'continuous traffic ribbon must have zero artificial 1px dark divider gaps');
        assert(propRed > propYel * 5, 'proportional ribbon must render 1800m red section >5x wider than 200m yellow section');

        // Verify compact text-only pill (no segments) auto-fits snug width (<200px) and stays <= 42px tall (zero pixels below y=45)
        const txtAlert = {
            icon: 'traffic', title: 'TRAFFIC', dist: '0.4', unit: 'mi', metres: 640, severity: 'amber', inside: false, presentation: 'pill_only',
            traffic: { lengthM: 2400, lengthDist: '1.5', lengthUnit: 'mi', delayText: '7 min', segments: null, severityLevel: 'orange' },
        };
        const txtCv = new Canvas(264, 232);
        const txtW = measureHudTrafficPillWidth(txtCv, txtAlert, 252);
        assert(txtW >= 136 && txtW < 200, 'text-only traffic pill should auto-fit compact width (got ' + txtW + ')');
        assert.strictEqual(measureHudTrafficPillWidth(txtCv, jamAlert, 252), 252, 'ribbon traffic pill must keep full 252px width');
        drawHudAlertStandalonePill(txtCv, txtAlert);
        let belowTextPill = 0;
        for (let y = 46; y < 80; y++) {
            for (let x = 0; x < txtCv.w; x++) {
                if (txtCv.d[(y * txtCv.w + x) * 4 + 3] > 0) belowTextPill++;
            }
        }
        assert.strictEqual(belowTextPill, 0, 'text-only traffic pill must be compact 42px high with zero pixels below y=45');

        const noDistCv = new Canvas(264, 232);
        drawHudAlertStandalonePill(noDistCv, {
            icon: 'traffic', title: 'TRAFFIC', dist: null, unit: null, metres: null, severity: 'red', inside: false, presentation: 'pill_only',
            traffic: { lengthM: 2000, lengthDist: '1.2', lengthUnit: 'mi', delayText: '6 min', segments: ['orange', 'red', 'dark_red', 'red'], progressFrac: 0 },
        });
        let noDistGreen = 0;
        for (let x = 24; x < 54; x++) {
            const o = (30 * noDistCv.w + x) * 4;
            if (noDistCv.d[o + 3] > 200 && noDistCv.d[o + 1] > 180 && noDistCv.d[o] < 100) noDistGreen++;
        }
        assert.strictEqual(noDistGreen, 0, 'traffic pill without advance warning must start directly in jam color (no fake green)');

        // 4b. Traffic jam during active turn nav: coexists cleanly above turn arrow (NEVER large card!)
        r.render(mkModel(jamAlert, true), { enabled: true, hudEnabled: true }, 10200);
        assert.strictEqual(r.lastSummary.showHudAlertCard, false, 'traffic jam must NEVER take over active turn navigation');
        assert.strictEqual(r.lastSummary.showHudAlertCoexist, true, 'traffic jam must coexist cleanly above turn arrow');

        // 4c. Critical speed camera while cruising: flashes large card at t=0, collapses to compact pill at t=3000ms!
        const camAlert = {
            id: 'gel:cam:77', source: 'guidance_event_list', icon: 'camera', title: 'SPEED CAMERA',
            subtitle: '', dist: '400', unit: 'ft', metres: 120, severity: 'red', presentation: 'flash_then_pill', inside: false, priority: 94,
        };
        r.render(mkModel(camAlert, false), { enabled: true, hudEnabled: true }, 20000);
        assert.strictEqual(r.lastSummary.showHudAlertCard, true, 'speed camera must flash large alert card initially');
        r.render(mkModel(camAlert, false), { enabled: true, hudEnabled: true }, 23000);
        assert.strictEqual(r.lastSummary.showHudAlertCard, false, 'speed camera must collapse after 2.5s even while cruising');
        assert.strictEqual(r.lastSummary.showHudAlertPillOnly, true, 'collapsed cruising speed camera must show compact pill');
    });

    await test('Health & TPMS widgets render abstract top-down vehicle schematic cleanly with clear front/rear cues and safe bounds', () => {
        const { getCarTopSchematic, CAR_SCHEMATIC_W, CAR_SCHEMATIC_H } = require(path.join(APP_DIR, 'car_schematic'));
        const sprite = getCarTopSchematic();
        assert(sprite && sprite.d && sprite.d.length === CAR_SCHEMATIC_W * CAR_SCHEMATIC_H * 4, 'car_schematic must render full RGBA buffer');
        assert.strictEqual(sprite.w, 108);
        assert.strictEqual(sprite.h, 216);
        assert.strictEqual(getCarTopSchematic(), sprite, 'getCarTopSchematic must cache rendered schematic across frames');

        // Transparent exterior corners + solid interior roof canopy
        const alphaAt = (x, y) => sprite.d[(y * sprite.w + x) * 4 + 3];
        assert.strictEqual(alphaAt(0, 0), 0, 'top-left corner must be transparent');
        assert.strictEqual(alphaAt(sprite.w - 1, 0), 0, 'top-right corner must be transparent');
        assert.strictEqual(alphaAt(0, sprite.h - 1), 0, 'bottom-left corner must be transparent');
        assert.strictEqual(alphaAt(sprite.w - 1, sprite.h - 1), 0, 'bottom-right corner must be transparent');
        assert(alphaAt(54, 120) >= 235, 'center roof of abstract vehicle schematic must be opaque');

        // Verify distinct visual front (cool-white headlight arcs at nose) vs rear (crimson taillight arcs at tail)
        let brightFront = 0;
        for (let y = 6; y <= 30; y++) {
            for (let x = 10; x < sprite.w - 10; x++) {
                const o = (y * sprite.w + x) * 4;
                if (sprite.d[o + 3] > 200 && sprite.d[o] > 195 && sprite.d[o + 1] > 205 && sprite.d[o + 2] > 215) brightFront++;
            }
        }
        let redRear = 0;
        for (let y = sprite.h - 28; y < sprite.h - 4; y++) {
            for (let x = 10; x < sprite.w - 10; x++) {
                const o = (y * sprite.w + x) * 4;
                if (sprite.d[o + 3] > 200 && sprite.d[o] > 140 && sprite.d[o] > sprite.d[o + 1] * 2.0 && sprite.d[o] > sprite.d[o + 2] * 2.0) redRear++;
            }
        }
        assert(brightFront >= 35, 'front nose must show bright cool-white headlight cues (got ' + brightFront + ')');
        assert(redRear >= 25, 'rear tail must show distinct red taillight cues (got ' + redRear + ')');

        const { OverlayRenderer: HealthRenderer, RIGHT_WIDGET_BASE: RW_BASE } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { Canvas: HealthCanvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
        const r = new HealthRenderer({ log: () => {} });
        const cv = new HealthCanvas(RW_BASE.w, RW_BASE.h);
        const checkBounds = (label) => {
            let belowCut = 0;
            for (let y = 456; y < cv.h; y++) {
                for (let x = 0; x < cv.w; x++) {
                    if (cv.d[(y * cv.w + x) * 4 + 3] > 0) belowCut++;
                }
            }
            assert.strictEqual(belowCut, 0, label + ' must keep y >= 456 completely transparent for page dots');
            assert(cv.d[(224 * cv.w + 212) * 4 + 3] >= 235, label + ' must blit opaque vehicle schematic center at (212, 224)');
        };

        const tpmsNominal = {
            FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 25 },
            FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 25 },
            RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 24 },
            RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 24 },
        };
        // 1. Nominal PHEV health: top-left CHECK pocket stays calm/empty, and healthy wheels stay monochrome (no neon cyan!)
        r._paintRightHealth(cv, { v12: 14.2, soc12: 88, hvVolts: 364, battTempC: 31, gearboxOilC: 90, tpms: tpmsNominal },
            { vehicleType: 'phev' }, unitsMod.US_PRESET);
        checkBounds('Health PHEV Nominal');
        let greenAllOkPx = 0;
        for (let y = 76; y <= 98; y++) {
            for (let x = 20; x <= 115; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 1] > 180 && cv.d[o] < 100) greenAllOkPx++;
            }
        }
        assert.strictEqual(greenAllOkPx, 0, 'nominal Health view must omit redundant green ALL OK badge');
        let neonCyanWheelPx = 0;
        for (let y = 132; y <= 172; y++) {
            for (let x = 160; x <= 176; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 2] > 220 && cv.d[o] < 90) neonCyanWheelPx++;
            }
        }
        assert.strictEqual(neonCyanWheelPx, 0, 'healthy wheel indicators must stay calm monochrome (no neon cyan)');

        // 2. Low-tire warning PHEV health: amber CHECK dot & warning glow appear
        r._paintRightHealth(cv, {
            v12: 14.1, soc12: 86, hvVolts: 362, battTempC: 30, gearboxOilC: 88,
            tpms: Object.assign({}, tpmsNominal, { FL: { pressureBar: 1.93, targetBar: 2.41, tempC: 27 } }),
        }, { vehicleType: 'phev' }, unitsMod.US_PRESET);
        checkBounds('Health PHEV Tire Warning');
        let amberCheckPx = 0;
        for (let y = 76; y <= 98; y++) {
            for (let x = 20; x <= 115; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 220 && cv.d[o + 1] > 140 && cv.d[o + 2] < 110) amberCheckPx++;
            }
        }
        assert(amberCheckPx >= 25, 'Health view with low tire must surface amber CHECK badge in top-left pocket');

        // 3. ICE metric health + parked no-TPMS fallback
        r._paintRightHealth(cv, { v12: 13.9, soc12: 92, oilTempC: 58, gearboxOilC: 72, tpms: tpmsNominal },
            { vehicleType: 'ice' }, unitsMod.METRIC_PRESET);
        checkBounds('Health ICE Metric');
        r._paintRightHealth(cv, { v12: 12.6, soc12: 80, hvVolts: 360 }, { vehicleType: 'phev' }, unitsMod.US_PRESET);
        checkBounds('Health Parked No-TPMS');

        // 4. Critical TPMS alert view shares identical schematic anchor and safe bottom
        r._paintRightTpmsAlerts(cv, {
            tpms: Object.assign({}, tpmsNominal, { FL: { pressureBar: 1.31, targetBar: 2.41, tempC: 32 } }),
        }, { id: 'tpms', severity: 'red', corner: 'FL', title: 'FRONT LEFT TIRE LOW', detail: '19 psi (target 35 psi)' },
        unitsMod.US_PRESET, {});
        checkBounds('TPMS Critical Alert');
    });

    await test('HUD special-lane badges (HOV, BUS, BIKE, SCOOTER, TOLL_*) render across straight, turn, combo, hard-turn, standalone, and stacked rows', () => {
        const {
            NW,
            NH,
            drawHudNav,
            drawBoldLaneArrows,
            hasSpecialLaneBadge,
            hudNavKey,
        } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas: LaneCanvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        const BADGES = ['HOV', 'BUS', 'BIKE', 'SCOOTER', 'TOLL_ETC', 'TOLL_CASH', 'TOLL_ETC_CASH'];
        BADGES.forEach((b) => assert.strictEqual(hasSpecialLaneBadge(b), true, b + ' must be recognized as special lane badge'));
        ['NONE', 'ELLIPSIS', 'BLOCKED', '', null, undefined].forEach((b) => {
            assert.strictEqual(hasSpecialLaneBadge(b), false, String(b) + ' must not be treated as special lane badge');
        });

        const COL = [245, 249, 255, 255];
        const DIM = [96, 126, 158, 255];
        const cellW = 42, cellH = 54, W = 72, H = 72, cx = 36, cy = 36;
        const renderCell = (lane) => {
            const cv = new LaneCanvas(W, H);
            drawBoldLaneArrows(cv, lane, cx, cy, cellW, cellH, COL, DIM);
            return cv;
        };
        const countLit = (cv, x0, y0, x1, y1) => {
            let n = 0;
            for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(cv.h - 1, Math.ceil(y1)); y++) {
                for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(cv.w - 1, Math.ceil(x1)); x++) {
                    if (cv.d[(y * cv.w + x) * 4 + 3] > 60) n++;
                }
            }
            return n;
        };
        const diffPixels = (a, b, x0, y0, x1, y1) => {
            let n = 0;
            for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(a.h - 1, Math.ceil(y1)); y++) {
                for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(a.w - 1, Math.ceil(x1)); x++) {
                    const o = (y * a.w + x) * 4;
                    if (Math.abs(a.d[o + 3] - b.d[o + 3]) > 40) n++;
                }
            }
            return n;
        };

        // 1. Straight HOV lane: shorter upper arrow + hollow diamond below (regression for old !hasArrows bypass)
        const regularStr = renderCell({ follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' });
        const hovStr = renderCell({ follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'HOV' });
        assert(Buffer.compare(Buffer.from(regularStr.d), Buffer.from(hovStr.d)) !== 0, 'HOV straight lane must differ from regular straight lane');
        assert(countLit(hovStr, cx - 14, cy - 28, cx + 14, cy - 2) >= 60, 'HOV straight lane must keep upper straight arrow visible');
        assert(countLit(hovStr, cx - 12, cy + 5, cx + 12, cy + 28) >= 24, 'HOV straight lane must draw diamond below arrow');
        // Center of hollow diamond at (cx, cy + 21*s) where s = min(54/78, 42/60) = 0.6923 -> y = 36 + 14.5 = 50..51 must stay hollow
        const sCell = Math.min(cellH / 78, cellW / 60);
        const dCy = Math.round(cy + 21 * sCell);
        assert(hovStr.d[(dCy * W + cx) * 4 + 3] < 40, 'HOV diamond interior must remain hollow');

        // 2. One-sided 90/45 turns & combos tuck badge on the turning side beside the stem
        const leftReg = renderCell({ follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'NONE' });
        const leftHov = renderCell({ follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'HOV' });
        assert(diffPixels(leftReg, leftHov, cx - 18, cy + 2, cx - 1, cy + 26) >= 18,
            'HOV LEFT turn must tuck diamond into the left-side pocket below the turn arm');

        const rightReg = renderCell({ follow: 'SLIGHT_RIGHT', follows: ['SLIGHT_RIGHT'], others: [], hi: true, info: 'NONE' });
        const rightHov = renderCell({ follow: 'SLIGHT_RIGHT', follows: ['SLIGHT_RIGHT'], others: [], hi: true, info: 'HOV' });
        assert(diffPixels(rightReg, rightHov, cx + 1, cy + 2, cx + 18, cy + 26) >= 18,
            'HOV SLIGHT_RIGHT turn must tuck diamond into the right-side pocket beside the stem');

        const comboReg = renderCell({ follow: 'RIGHT', follows: ['RIGHT', 'STRAIGHT_ON'], others: [], hi: true, info: 'NONE' });
        const comboHov = renderCell({ follow: 'RIGHT', follows: ['RIGHT', 'STRAIGHT_ON'], others: [], hi: true, info: 'HOV' });
        assert(diffPixels(comboReg, comboHov, cx + 1, cy + 4, cx + 19, cy + 27) >= 18,
            'HOV STRAIGHT+RIGHT combo must tuck diamond below the right branch');

        // 3. Hard turn / U-turn lifts arrow and centers compact diamond cleanly below
        const hardReg = renderCell({ follow: 'HARD_LEFT', follows: ['HARD_LEFT'], others: [], hi: true, info: 'NONE' });
        const hardHov = renderCell({ follow: 'HARD_LEFT', follows: ['HARD_LEFT'], others: [], hi: true, info: 'HOV' });
        assert(diffPixels(hardReg, hardHov, cx - 12, cy + 8, cx + 12, cy + 28) >= 16,
            'HOV HARD_LEFT must place diamond cleanly below lifted turn arrow');

        // 4. All international special-lane badges render non-empty, bounded, and distinct glyphs (both standalone & with straight arrow)
        const straightBufs = {};
        BADGES.forEach((badge) => {
            const solo = renderCell({ follow: 'NONE', follows: [], others: [], hi: true, info: badge });
            assert(countLit(solo, cx - 18, cy - 22, cx + 18, cy + 22) >= 24, badge + ' standalone badge must render crisp pixels');
            // Must stay within lane divider clearance
            assert.strictEqual(countLit(solo, 0, 0, cx - cellW / 2 - 2, H - 1), 0, badge + ' standalone must not overflow left lane divider');
            assert.strictEqual(countLit(solo, cx + cellW / 2 + 2, 0, W - 1, H - 1), 0, badge + ' standalone must not overflow right lane divider');

            const withStr = renderCell({ follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: badge });
            assert(Buffer.compare(Buffer.from(regularStr.d), Buffer.from(withStr.d)) !== 0,
                badge + ' straight lane must render visibly different from regular straight lane');
            straightBufs[badge] = Buffer.from(withStr.d);
        });
        // Distinct badge designs (BIKE and SCOOTER intentionally share the universal bicycle silhouette)
        const distinctSet = ['HOV', 'BUS', 'BIKE', 'TOLL_ETC', 'TOLL_CASH', 'TOLL_ETC_CASH'];
        for (let i = 0; i < distinctSet.length; i++) {
            for (let j = i + 1; j < distinctSet.length; j++) {
                assert(Buffer.compare(straightBufs[distinctSet[i]], straightBufs[distinctSet[j]]) !== 0,
                    distinctSet[i] + ' and ' + distinctSet[j] + ' must render distinct pictograms');
            }
        }

        // 5. Full drawHudNav integration + stacked upper HOV row + hudNavKey cache invalidation
        const mkNav = (infoPrimary, infoNext) => ({
            kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', dist: '0.4', unit: 'mi',
            exitBadge: '20', road: 'Page Mill Rd',
            lanes: {
                lanes: [
                    { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: infoPrimary },
                    { follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follow: 'SLIGHT_RIGHT', follows: ['SLIGHT_RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                markers: ['SOLID', 'SOLID', 'DASHED', 'SOLID'],
                carPos: 1,
                next: {
                    lanes: [
                        { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: infoNext },
                        { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' },
                        { follow: 'RIGHT', follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                    ],
                    markers: ['SOLID', 'SOLID', 'DASHED', 'SOLID'],
                },
            },
        });
        const navPlain = mkNav('NONE', 'NONE');
        const navHov = mkNav('HOV', 'HOV');
        assert.notStrictEqual(hudNavKey(navPlain), hudNavKey(navHov), 'hudNavKey must invalidate when lane info changes to HOV');
        const cvPlain = new LaneCanvas(NW, NH);
        const cvHov = new LaneCanvas(NW, NH);
        drawHudNav(cvPlain, navPlain);
        drawHudNav(cvHov, navHov);
        assert(diffPixels(cvPlain, cvHov, 40, 175, 130, 226) >= 20, 'primary foreground HOV lane must render diamond in drawHudNav');
        assert(diffPixels(cvPlain, cvHov, 60, 136, 130, 172) >= 12, 'stacked upper HOV lane must render compact diamond in drawHudNav');

        // 6. nav_tracker.decodeLanes decodes both numeric & string AdditionalLaneInfo values cleanly
        const { decodeLanes } = require(path.join(APP_DIR, 'nav_tracker'));
        const decLanes = decodeLanes({
            carPositionLaneIndex: 1,
            rows: [{
                uid: 'hov-test',
                recommendedCarPositionLaneIndex: 1,
                laneMarkers: ['SOLID', 'SOLID', 'DASHED', 'SOLID'],
                lanes: [
                    { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 3 },
                    { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'BUS' },
                    { directionToFollow: 'RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 6 },
                ],
            }],
        });
        assert(decLanes && decLanes.lanes && decLanes.lanes.length === 3, 'decodeLanes must expose decoded lane row');
        assert.deepStrictEqual(decLanes.lanes.map((l) => l.info), ['HOV', 'BUS', 'TOLL_ETC'],
            'decodeLanes must decode both numeric (3->HOV, 6->TOLL_ETC) and string (BUS) AdditionalLaneInfo values');
    });

    await test('SignalHub watches vehicleConditionNoCrc and pauses eDrive wanted IPC & UDS timers while sleep guard is parked', async () => {
        const tmpWanted = path.join(os.tmpdir(), 'cm-sleep-wanted-' + process.pid + '.json');
        try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }
        const watched = {};
        let wokeCount = 0;
        const fakeDiag = {
            available: true,
            busy: 0,
            parked: false,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: () => false,
            wake: () => { wokeCount++; },
            cancel: () => {},
            async physical() { fakeDiag.stats.sent++; return null; },
        };
        const hub = new SignalHub({
            log: { info() {}, warn() {}, error() {} },
            spec: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')),
            settings: { values: { demo: 'off', vehicle: 'auto' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'auto')) },
            signals: {
                watch: async (iface, _inst, handlers) => { watched[iface] = handlers; return { shutdown() {} }; },
            },
        }, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-ipc-sleep-' + process.pid),
            edriveWantedPath: tmpWanted,
        });
        try {
            hub.start();
            const vc = watched['de.bmw.infrastructure.VehicleCondition'];
            assert(vc && typeof vc.VehicleCondition === 'function' && typeof vc.vehicleConditionNoCrc === 'function',
                'SignalHub must watch both VehicleCondition and vehicleConditionNoCrc');
            try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }

            // Lock via vehicleConditionNoCrc alone -> carLocked=true, no wanted file written
            vc.vehicleConditionNoCrc({ statusConditionVehicle: 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG' });
            assert.strictEqual(hub.live.carLocked, true, 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG on vehicleConditionNoCrc must set carLocked=true');
            hub._lastWantedWrite = 0;
            hub._scanIpc();
            assert(!fs.existsSync(tmpWanted), 'must not write /tmp/mgu-edrive-wanted.json while carLocked');

            // Unlock via vehicleConditionNoCrc (WOHNEN), but ReadOnlyDiag.parked=true (head unit screen off) -> still suppressed
            const wokeBefore = wokeCount;
            fakeDiag.parked = true;
            vc.vehicleConditionNoCrc({ statusConditionVehicle: 'WOHNEN' });
            assert.strictEqual(hub.live.carLocked, false, 'WOHNEN on vehicleConditionNoCrc must clear carLocked');
            assert(wokeCount > wokeBefore, 'unlocking via vehicleConditionNoCrc must wake UDS');
            hub._lastWantedWrite = 0;
            hub._scanIpc();
            assert(!fs.existsSync(tmpWanted), 'must not write /tmp/mgu-edrive-wanted.json while ReadOnlyDiag.parked is true');

            // Sleep guard lifts -> wanted file resumes
            fakeDiag.parked = false;
            hub._lastWantedWrite = 0;
            hub._scanIpc();
            assert(fs.existsSync(tmpWanted), 'must resume writing /tmp/mgu-edrive-wanted.json once car and head unit are awake');
        } finally {
            hub.stop();
            try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }
        }
    });

    await test('i18n.js decodes CommonTypes.Language enums, resolves auto/manual overrides & loads locales.pack + Spanish TTF glyphs', () => {
        const i18n = require(path.join(APP_DIR, 'i18n'));
        const esCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'es.json'), 'utf8'));

        const spEs = i18n.parseHmiLanguage('SPANISCH');
        assert(spEs && spEs.valid && spEs.locale === 'es-ES' && spEs.sdkFile === 'es_ES' && spEs.appLang === 'es');
        const spMx = i18n.parseHmiLanguage('SPANISCH__US');
        assert(spMx && spMx.valid && spMx.locale === 'es-MX' && spMx.sdkFile === 'es_MX' && spMx.appLang === 'es');
        const spMxNum = i18n.parseHmiLanguage(16);
        assert(spMxNum && spMxNum.valid && spMxNum.enumName === 'SPANISCH__US' && spMxNum.locale === 'es-MX' && spMxNum.appLang === 'es');
        const spMxObj = i18n.parseHmiLanguage({ value: 4 });
        assert(spMxObj && spMxObj.valid && spMxObj.enumName === 'SPANISCH' && spMxObj.sdkFile === 'es_ES');

        const enUk = i18n.parseHmiLanguage('ENGLISCH__UK');
        assert(enUk && enUk.valid && enUk.locale === 'en-GB' && enUk.appLang === 'en');
        const enUs = i18n.parseHmiLanguage('ENGLISCH__US');
        assert(enUs && enUs.valid && enUs.locale === 'en-US' && enUs.appLang === 'en');
        const de = i18n.parseHmiLanguage('DEUTSCH');
        assert(de && de.valid && de.locale === 'de-DE' && de.appLang === 'en');
        const inv = i18n.parseHmiLanguage('KEINE_SPRACHE');
        assert(inv && inv.valid === false && inv.appLang === '');
        assert.strictEqual(i18n.parseHmiLanguage(255).valid, false);

        assert.strictEqual(i18n.resolveLanguage('auto', spMx), 'es');
        assert.strictEqual(i18n.resolveLanguage('auto', enUs), 'en');
        assert.strictEqual(i18n.resolveLanguage('en', spMx), 'en');
        assert.strictEqual(i18n.resolveLanguage('es', enUs), 'es');
        assert.strictEqual(i18n.resolveLanguage('auto', null), 'en');

        assert.strictEqual(i18n.tr('es', 'ov.noMedia', 'No Media Playing'), esCat.runtime['ov.noMedia']);
        assert.strictEqual(i18n.tr('en', 'ov.noMedia', 'No Media Playing'), 'No Media Playing');
        assert.strictEqual(i18n.trRhmi('es', 'Display Language'), esCat.rhmi['Display Language']);

        const dWait = i18n.formatDiagLanguage(null, 'auto', 'en');
        assert(dWait.title.includes('Display Language') && dWait.detail.includes('Waiting for HMIContext'));
        const dMx = i18n.formatDiagLanguage(Object.assign({ source: 'HMIContext' }, spMx), 'auto', 'es');
        assert(dMx.detail.includes('SPANISCH__US -> es-MX') && dMx.detail.includes('HMIContext'));

        // Built locales/es.json loads directly & matches source locales/es.json (no locales.pack / kit/pack needed)
        const builtJsDir = path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'javascript');
        const builtEsPath = path.join(builtJsDir, 'locales', 'es.json');
        assert(fs.existsSync(builtEsPath), 'built javascript/locales/es.json must exist');
        assert(!fs.existsSync(path.join(builtJsDir, 'locales.pack')), 'built package must not ship redundant locales.pack');
        const packedEs = JSON.parse(fs.readFileSync(builtEsPath, 'utf8'));
        assert.deepStrictEqual(packedEs, esCat, 'built locales/es.json must equal apps/cluster_metrics/locales/es.json');

        // Bundled latin_auto.pack TTF supports every Spanish diacritic/punctuation natively (zero new fonts added)
        const packBuf = fs.readFileSync(path.join(APP_DIR, 'latin_auto.pack'));
        assert.strictEqual(packBuf.toString('ascii', 0, 5), 'LAUT1');
        const ttf = require(path.join(APP_DIR, 'bmw_font')).parseTtf(zlib.inflateSync(packBuf.slice(12)));
        assert(ttf, 'latin_auto.pack must decode as valid TTF');
        const esChars = 'áéíóúüñÁÉÍÓÚÜÑ¿¡°';
        for (let i = 0; i < esChars.length; i++) {
            const cp = esChars.charCodeAt(i);
            assert(ttf.cmapLookup(cp) !== 0, 'latin_auto.pack missing native TTF glyph for U+' + cp.toString(16));
        }
        assert.deepStrictEqual(
            fs.readdirSync(path.join(APP_DIR)).filter((f) => /\.(ttf|otf|pack)$/i.test(f)).sort(),
            ['cjk_gothic.pack', 'latin_auto.pack'],
            'cluster_metrics must not ship extra font files beyond existing bundled packs'
        );
    });

    await test('Built multilingual package ships es_ES.json & es_MX.json with identical StringIds (<= 1024) and compact size inside .tgz', () => {
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        assert(!/-\w+\.\d+$/.test(spec.version), 'multilingual MGU Store version must remain plain x.y.z semver: ' + spec.version);
        const esCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'es.json'), 'utf8'));
        const distStage = path.join(ROOT, 'dist', 'cluster_metrics');
        const enStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'en_GB.json'), 'utf8'));
        const esEsStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'es_ES.json'), 'utf8'));
        const esMxStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'es_MX.json'), 'utf8'));
        const enPkgTexts = JSON.parse(fs.readFileSync(path.join(distStage, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'en_GB.json'), 'utf8'));
        const esEsPkgTexts = JSON.parse(fs.readFileSync(path.join(distStage, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'es_ES.json'), 'utf8'));
        const esMxPkgTexts = JSON.parse(fs.readFileSync(path.join(distStage, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'es_MX.json'), 'utf8'));

        const enKeys = Object.keys(enStrings).sort();
        assert(enKeys.length <= 1024, 'RHMI StringId table exceeds 1024 limit: ' + enKeys.length);
        assert.deepStrictEqual(Object.keys(esEsStrings).sort(), enKeys, 'es_ES strings keys must match en_GB');
        assert.deepStrictEqual(Object.keys(esMxStrings).sort(), enKeys, 'es_MX strings keys must match en_GB');
        assert.deepStrictEqual(esEsPkgTexts, esEsStrings, 'package variantGroups es_ES must match installed rhmiData');
        assert.deepStrictEqual(esMxPkgTexts, esMxStrings, 'package variantGroups es_MX must match installed rhmiData');
        assert.deepStrictEqual(Object.keys(enPkgTexts).sort(), enKeys);

        // Every non-empty non-offset string has Spanish translation matching locales/es.json
        for (let i = 0; i < enKeys.length; i++) {
            const k = enKeys[i];
            if (k.indexOf('SID_CN_DYNAMIC_') === 0 || !enStrings[k]) continue;
            if (/^-?\d+\s*px$/i.test(enStrings[k])) continue;
            if (/^Cluster\+\s+v\d+\.\d+\.\d+$/.test(enStrings[k])) {
                assert.strictEqual(esEsStrings[k], enStrings[k]);
                assert.strictEqual(esMxStrings[k], enStrings[k]);
                continue;
            }
            assert(Object.prototype.hasOwnProperty.call(esCat.rhmi, enStrings[k]),
                'Missing Spanish rhmi translation for app.json string: ' + JSON.stringify(enStrings[k]));
            assert.strictEqual(esEsStrings[k], esCat.rhmi[enStrings[k]]);
            assert.strictEqual(esMxStrings[k], esCat.rhmi[enStrings[k]]);
        }

        // Verify .tgz archive itself (what MGU Store installs) carries es_ES.json, es_MX.json, locales.pack & fits << 20 MB maxDiskUsage
        const tgzPath = path.join(ROOT, 'dist', 'cluster_metrics@' + spec.version + '.tgz');
        assert(fs.existsSync(tgzPath), 'Expected MGU Store archive: ' + tgzPath);
        const tarBuf = zlib.gunzipSync(fs.readFileSync(tgzPath));
        const entries = Object.create(null);
        let extractedBytes = 0;
        let off = 0;
        while (off + 512 <= tarBuf.length) {
            const hdr = tarBuf.subarray(off, off + 512);
            if (hdr.every((b) => b === 0)) break;
            const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
            const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
            const fullName = prefix ? (prefix + '/' + rawName) : rawName;
            const sizeStr = hdr.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
            const size = sizeStr ? parseInt(sizeStr, 8) : 0;
            const typeFlag = String.fromCharCode(hdr[156] || 48);
            off += 512;
            const data = tarBuf.subarray(off, off + size);
            off += Math.ceil(size / 512) * 512;
            if (typeFlag === '0' || typeFlag === '\0') {
                extractedBytes += size;
                entries[fullName] = data;
            }
        }
        assert(extractedBytes < 20 * 1024 * 1024, 'Uncompressed .tgz footprint must stay well below 20 MB: ' + extractedBytes);
        assert(entries['package/rhmiData/variantGroups/Common/texts/es_ES.json'], '.tgz must contain es_ES.json');
        assert(entries['package/rhmiData/variantGroups/Common/texts/es_MX.json'], '.tgz must contain es_MX.json');
        assert(entries['package/javascript/locales/es.json'], '.tgz must contain javascript/locales/es.json');
        assert(!entries['package/javascript/locales.pack'], '.tgz must not contain redundant locales.pack');
        assert.deepStrictEqual(
            JSON.parse(entries['package/rhmiData/variantGroups/Common/texts/es_MX.json'].toString('utf8')),
            esMxStrings
        );
    });

    await test('End-to-end hu_mock.js language auto-detection (SPANISCH__US / HMIContext2), live switcher, StringBundle & DIAG_LANG', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-i18n-e2e-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'on', enabled: true, language: 'auto' },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        const cellWrites = {};
        const textWrites = {};
        const bundlePatches = [];
        const origCells = hu.ui.cells;
        const origText = hu.ui.text;
        hu.ui.cells = (n, row, obj) => {
            cellWrites[n + ':' + row] = Object.assign({}, obj);
            return origCells(n, row, obj);
        };
        hu.ui.text = (n, txt, row, cell) => {
            textWrites[n + (row ? (':' + row) : '')] = txt;
            return origText(n, txt, row, cell);
        };
        const origBundle = hu.bundle;
        hu.ui.comp('SYSTEM').getStringBundle = () => ({
            setStrings: (patch) => {
                bundlePatches.push(Object.assign({}, patch));
                return origBundle.setStrings(patch);
            },
        });

        try {
            hu.start();
            await wait(120);
            await hu.ui.open('DIAG');
            await wait(40);

            // Initial default before HMIContext arrives: fallback en
            let diagLang = cellWrites['DIAG_LANG:0'];
            assert(diagLang && diagLang.Text2ndRow.includes('Waiting for HMIContext'),
                'Initial DIAG_LANG must report waiting state, got: ' + JSON.stringify(diagLang));

            // Feed North America BMW Spanish (SPANISCH__US -> es-MX) on HMIContext
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'SPANISCH__US');
            await wait(60);
            diagLang = cellWrites['DIAG_LANG:0'];
            assert(diagLang && diagLang.Text1stRow.includes('Idioma de pantalla') && diagLang.Text2ndRow.includes('SPANISCH__US -> es-MX'),
                'SPANISCH__US must trigger Spanish DIAG_LANG with es-MX detail, got: ' + JSON.stringify(diagLang));
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Activar alertas inteligentes',
                'SET_ALERTSENABLED checkbox label must switch live to Spanish');
            assert(bundlePatches.some((p) => Object.keys(p).some((k) => p[k] === 'Cuadro de instrumentos' || p[k] === 'Idioma')),
                'StringBundle.setStrings must receive Spanish RHMI strings');

            // Fallback to HMIContext2 ('1') when HMIContext yields KEINE_SPRACHE
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'KEINE_SPRACHE');
            hu.feed('de.bmw.infotainment.hmi.hmicontext2.HMIContext2', 'currentDisplayLanguage', 4);
            await wait(60);
            diagLang = cellWrites['DIAG_LANG:0'];
            assert(diagLang && diagLang.Text2ndRow.includes('SPANISCH -> es-ES') && diagLang.Text2ndRow.includes('HMIContext2'),
                'HMIContext2 fallback must detect SPANISCH -> es-ES, got: ' + JSON.stringify(diagLang));

            // Manual override to English via SET_LANGUAGE row 1 even while iDrive stays Spanish
            bundlePatches.length = 0;
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 1 });
            await wait(60);
            assert.strictEqual(hu.settings.get('language'), 'en');
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Enable smart alerts');
            diagLang = cellWrites['DIAG_LANG:0'];
            assert(diagLang && diagLang.Text1stRow.includes('Display Language (Manual: English)'),
                'Manual EN override must show Manual: English, got: ' + JSON.stringify(diagLang));
            assert(bundlePatches.some((p) => Object.keys(p).some((k) => p[k] === 'Instrument Cluster')),
                'Manual EN override must restore English StringBundle entries');

            // Feed car back to ENGLISCH__US, then manually switch SET_LANGUAGE row 2 ('es')
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'ENGLISCH__US');
            await wait(40);
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 2 });
            await wait(60);
            assert.strictEqual(hu.settings.get('language'), 'es');
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Activar alertas inteligentes');
            diagLang = cellWrites['DIAG_LANG:0'];
            assert(diagLang && diagLang.Text1stRow.includes('Idioma de pantalla (Manual: Español)') && diagLang.Text2ndRow.includes('ENGLISCH__US -> en-US'),
                'Manual ES override must show Español UI while still reporting car ENGLISCH__US -> en-US, got: ' + JSON.stringify(diagLang));

            // Direct runtime dropdown localization: HeaderText + every ItemText must be written via static StringId (0 dynamic slots)
            const ddTarget = hu.ui.comp('SET_HUDMODE');
            const ddLang = hu.ui.comp('SET_LANGUAGE');
            assert.strictEqual(ddTarget.cellTypes.HeaderText, 'StringId');
            assert.strictEqual(ddTarget.cellTypes['1:ItemText'], 'StringId');
            assert.strictEqual(ddTarget.resolveCell('HeaderText'), 'Modo Head-Up Display');
            assert.strictEqual(ddTarget.resolveCell('1:ItemText'), 'Desactivado (HUD BMW original)');
            assert.strictEqual(ddLang.resolveCell('HeaderText'), 'Idioma');
            assert.strictEqual(ddLang.resolveCell('0:ItemText'), 'Auto (seguir iDrive)');
            assert.strictEqual(hu.hmiText.slots.size, 0, 'Static dropdown localization must consume 0 dynamic StringId slots');
            assert.strictEqual(hu.settings.item('alertsEnabled').label, 'Enable smart alerts',
                'settings.schema English labels must remain immutable');

            // Switch back to English and verify dropdown HeaderText + ItemText restore live
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 1 });
            await wait(60);
            assert.strictEqual(ddTarget.resolveCell('HeaderText'), 'Head-Up Display mode');
            assert.strictEqual(ddTarget.resolveCell('1:ItemText'), 'Off (stock BMW HUD)');
            assert.strictEqual(ddLang.resolveCell('HeaderText'), 'Language');
            assert.strictEqual(hu.hmiText.slots.size, 0, 'Restoring English dropdowns must consume 0 dynamic slots');

            // Back to Auto (row 0) follows ENGLISCH__US -> English, then SPANISCH__US -> Spanish
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 0 });
            await wait(60);
            assert.strictEqual(hu.settings.get('language'), 'auto');
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Enable smart alerts');
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'SPANISCH__US');
            await wait(60);
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Activar alertas inteligentes');
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    await test('OverlayRenderer, VehicleProfile & hud_nav_renderer render Spanish overlays, alerts & HUD cards with zero errors', () => {
        const {
            detectAnomalies,
        } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { formatEfficiencyStatus, performanceDrivePalette } = require(path.join(APP_DIR, 'overlay_renderer'));
        const {
            drawHudAlertPill, drawHudTrafficPill, drawHudAlertStandalonePill, drawHudAlertCard,
        } = require(path.join(APP_DIR, 'hud_nav_renderer'));

        // 1. VehicleProfile & detectAnomalies emit Spanish copy across alert domains
        const vp = new VehicleProfile();
        const tpmsSettings = { tpmsAlert: true, thermalAlert: true, electricalAlert: true, brakeAlert: true, coldRpmAlert: true };
        const alertSample = {
            speedKmh: 72, rpm: 0, engineTorqueNm: 0, edrivePowerKw: 12,
            oilTempC: 75, coolantTempC: 85, battTempC: 25,
            tpms: { FL: { pressureBar: 1.4, targetBar: 2.3, tempC: 35 } },
            gearboxOilC: 118,
            soc12: 32,
            v12: 11.4,
        };
        vp.evaluate(alertSample, tpmsSettings, unitsMod.US_PRESET, 1000, 'es');
        const evResp = vp.evaluate(alertSample, tpmsSettings, unitsMod.US_PRESET, 7000, 'es');
        assert(evResp.alerts.some((a) => a.title === 'NEUMÁTICO DESINFLADO'), 'TPMS critical alert must be translated to Spanish');
        assert(evResp.alerts.some((a) => a.title === 'TEMP. CAMBIO CRÍTICA'), 'Gearbox critical alert must be translated to Spanish');
        assert(evResp.alerts.some((a) => a.title === 'VOLTAJE 12V CRÍTICO'), '12V critical alert must be translated to Spanish');

        const brakeDet = detectAnomalies(
            { speedKmh: 65, oilTempC: 90, coolantTempC: 90, gearboxOilC: 70 },
            tpmsSettings,
            unitsMod.US_PRESET,
            { tpmsHist: {}, tpmsCooldown: {}, alertSince: {} },
            5000,
            { lang: 'es', vehicleType: 'ice', isCold: false, brakeHeatPct: 90 }
        );
        assert(brakeDet.alerts.some((a) => a.title === 'FRENOS MUY CALIENTES'), 'Brake alert must be translated to Spanish');

        // 2. Helper exports formatEfficiencyStatus & performanceDrivePalette
        assert.strictEqual(
            formatEfficiencyStatus({ sailing: true }, {}, { vehicleType: 'phev', isEv: true }, unitsMod.US_PRESET, 'es').text,
            'VELA  -  INERCIA LIBRE'
        );
        assert.strictEqual(
            performanceDrivePalette('sport', false, false, 'es').headerText,
            'RENDIMIENTO  -  SPORT'
        );

        // 3. HUD road alert cards & pills render in Spanish without errors
        const countPix = (cv) => {
            let n = 0;
            for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 10) n++;
            return n;
        };
        const cvCard = new Canvas(HUD_NAV_W, HUD_NAV_H);
        drawHudAlertCard(cvCard, { kind: 'speedcam', label: 'MOBILE SPEED CAMERA', severity: 'amber', distanceM: 120 }, { lang: 'es' });
        assert(countPix(cvCard) > 100, 'Spanish HUD alert card must draw pixels');

        const cvPill = new Canvas(HUD_NAV_W, HUD_NAV_H);
        drawHudAlertStandalonePill(cvPill, { kind: 'traffic', isTraffic: true, severity: 'amber', distanceM: 350, delaySec: 240, lang: 'es' }, { lang: 'es' });
        assert(countPix(cvPill) > 60, 'Spanish HUD traffic pill must draw pixels');

        const cvRoadPill = new Canvas(220, 44);
        drawHudAlertPill(cvRoadPill, { kind: 'hazard', label: 'ANIMAL ON ROAD', severity: 'amber', distanceM: 50 }, 10, 4, { lang: 'es' });
        assert(countPix(cvRoadPill) > 30, 'Spanish inline HUD alert pill must draw pixels');

        // 4. OverlayRenderer paints all right widgets, corners, map overlays & alert views in Spanish
        const r = new OverlayRenderer({ allowPanel: true });
        const baseTel = {
            speedKmh: 84, rpm: 2400, hvKw: 12.5, soc: 64, stage: 'D', program: 'D', gear: 4, driveMode: 'sport',
            oilTempC: 92, coolantTempC: 88, gearboxOilC: 76, battTempC: 28, iatC: 24, cabinTempC: 21.5, ambientC: 19,
            v12: 12.6, soc12: 88, hvVolts: 372, erangeKm: 28, frangeKm: 410, tripDistKm: 42.3,
            bcResetLabel: 'SINCE CHARGE', bcEdriveKm: 18.2, bcCoastingKm: 4.1, bcAvgSpeedKmh: 58,
            tpms: {
                FL: { pressureBar: 2.3, targetBar: 2.3, tempC: 31 },
                FR: { pressureBar: 2.3, targetBar: 2.3, tempC: 31 },
                RL: { pressureBar: 2.4, targetBar: 2.4, tempC: 30 },
                RR: { pressureBar: 2.4, targetBar: 2.4, tempC: 30 },
            },
            gearbox: { gear: 4, clutchState: 'locked', shaftRpm: 2400, inputTorqueNm: 310, lastShift: { from: 3, to: 4, durationMs: 180 } },
            charging: { active: false, connected: false },
            media: { active: true, playing: false, source: 'FM Radio', title: 'Canción de Prueba', artist: 'Artista', bcStep: 0 },
        };
        const pages = ['media', 'efficiency', 'performance', 'health', 'trip', 'charging', 'tpms', 'thermals', 'electrical', 'brakes'];
        for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            const tel = Object.assign({}, baseTel, {
                charging: p === 'charging' ? { active: true, connected: true, plugLocked: true, remainText: '1h 15m', finishTimeText: '20:30', currentAmps: 16 } : baseTel.charging,
                media: Object.assign({}, baseTel.media, { bcStep: i }),
            });
            const alertObj = (p === 'tpms' || p === 'thermals' || p === 'electrical' || p === 'brakes') ? evResp.alerts[0] : null;
            r.render({
                lang: 'es',
                units: unitsMod.US_PRESET,
                profile: {
                    vehicleType: 'phev', engineOn: p !== 'efficiency', mode: p === 'efficiency' ? 'ev_drive' : 'hybrid',
                    isEv: p === 'efficiency', isCold: false, coldCeilingRpm: null, alert: alertObj, alerts: alertObj ? [alertObj] : [],
                },
                efficiency: { evKmPerKwh: 6.4, fuelLPer100km: 7.2, isDfco: false },
                telemetry: tel,
            }, {
                enabled: true,
                displayTarget: 'both',
                clusterSlotMode: 'panel_only',
                clusterWidget: p,
                widgetOrder: pages.join(','),
                belowSpeedLine1: 'efficiency',
                belowSpeedLine2: 'power',
                gearDisplay: 'bottom',
                cornerLeft: 'oil_coolant',
                cornerRight: 'v12_pct',
                cabinTemp: true,
                hvGaugeSoc: true,
                brakeBar: 'bar_num',
                hudLine1: 'efficiency_gear',
                hudLine2: 'temps',
                hudLine3: 'soc12',
            }, 2000 + i * 200);
            assert(r.layers.right_widget && countPix(r.layers.right_widget.cv) > 80,
                'Spanish right_widget ' + p + ' must draw non-zero pixels');
            assert(r.layers.hud_main && countPix(r.layers.hud_main.cv) > 40,
                'Spanish hud_main must draw non-zero pixels');
            assert(r.layers.corner_left && countPix(r.layers.corner_left.cv) > 40,
                'Spanish corner_left must draw non-zero pixels');
            assert(r.layers.corner_right && countPix(r.layers.corner_right.cv) > 40,
                'Spanish corner_right must draw non-zero pixels');
            assert(r.layers.cabin_temp && countPix(r.layers.cabin_temp.cv) > 40,
                'Spanish cabin_temp must draw non-zero pixels');
        }

        // Also verify Center Map Area Only mode (map_left + map_right) renders in Spanish
        const tmpWaze = path.join(os.tmpdir(), 'cm-waze-i18n-' + process.pid + '.json');
        fs.writeFileSync(tmpWaze, JSON.stringify({ state: 'showing', target: 'map' }));
        try {
            const rMap = new OverlayRenderer({ allowPanel: true, wazeStatusPath: tmpWaze });
            rMap.render({
                lang: 'es',
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'ice', engineOn: true, mode: 'ice', isEv: false, isCold: false, coldCeilingRpm: null, alert: null, alerts: [] },
                efficiency: { evKmPerKwh: null, fuelLPer100km: 8.1, isDfco: false },
                telemetry: baseTel,
            }, {
                enabled: true,
                displayTarget: 'cluster',
                clusterSlotMode: 'map_only',
                belowSpeedLine1: 'efficiency',
                belowSpeedLine2: 'power',
                cornerLeft: 'oil_coolant',
                cornerRight: 'v12_pct',
                gearDisplay: 'next_to_d',
                brakeBar: 'bar_num',
            }, 5000);
            assert(rMap.layers.map_left && countPix(rMap.layers.map_left.cv) > 40,
                'Spanish map_left must draw non-zero pixels');
            assert(rMap.layers.map_right && countPix(rMap.layers.map_right.cv) > 40,
                'Spanish map_right must draw non-zero pixels');
        } finally {
            try { fs.unlinkSync(tmpWaze); } catch (e) { /* ignore */ }
        }
    });

    await test('MediaTracker recovers cold-boot cover art when CarPlayMedia queues late or HmiMediaState needs one-shot re-subscribe', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        const tmpCover = path.join(os.tmpdir(), 'cm-coldboot-cover-' + process.pid + '.png');
        fs.writeFileSync(tmpCover, iconPng);
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));

        try {
            // Case A: Cold-boot slow-queue CarPlayMedia — HmiMediaState metadata arrives BEFORE CarPlayMedia resolves,
            // mismatch timer fires while CarPlayMedia is still connecting; CarPlayMedia must NOT be killed or excluded!
            const mtA = new MediaTracker();
            let carplayShutdowns = 0;
            let carplayReady = null;
            const ctxA = {
                signals: {
                    watch(iface, inst, handlers) {
                        if (iface.indexOf('HmiMediaState') >= 0) {
                            const sub = { proxy: { getValue: () => Promise.resolve({ totalSize: 0 }) }, shutdown() {} };
                            setTimeout(() => {
                                handlers.playerMetadata({ firstLineText: 'Cold Boot Song', firstLineType: 'TITLE', secondLineText: 'The Artist', secondLineType: 'ARTIST' });
                            }, 5);
                            return Promise.resolve(sub);
                        }
                        if (iface.indexOf('MediaPlayer') >= 0 && inst === 'CarPlayMedia') {
                            return new Promise((resolve) => {
                                carplayReady = () => {
                                    const sub = {
                                        proxy: {
                                            getValue: (field) => {
                                                if (field === 'currentItemMetadata') {
                                                    return Promise.resolve([
                                                        { key: 3, value: 'Cold Boot Song' },
                                                        { key: 5, value: 'The Artist' },
                                                        { key: 17, value: tmpCover },
                                                    ]);
                                                }
                                                if (field === 'playerState') return Promise.resolve('PLAYER_STATE_PLAY');
                                                return Promise.resolve(null);
                                            },
                                        },
                                        shutdown() { carplayShutdowns++; },
                                    };
                                    resolve(sub);
                                };
                            });
                        }
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            };
            mtA.start(ctxA, null, { skipStalk: true, mismatchDelayMs: 30, probeStepMs: 25, coverRetryDelaysMs: [40, 80, 120] });
            await wait(70); // let mismatchDelayMs fire while CarPlayMedia is still queued (!this._mpSub)
            assert.strictEqual(carplayShutdowns, 0, 'cold-boot CarPlayMedia still connecting must NOT be killed by mismatch timer');
            assert.strictEqual(mtA.activeMpInstance, 'CarPlayMedia', 'CarPlayMedia must remain active while connecting');
            carplayReady();
            await wait(120);
            const snapA = mtA.snapshot(Date.now(), false);
            assert(snapA.cover && snapA.cover.w > 0, 'cold-boot CarPlayMedia COVER_FILE must load automatically once proxy resolves');
            assert.strictEqual(snapA.coverSource, 'file');
            mtA.stop();

            // Case B: HmiMediaState pushes empty coverArt on initial cold-boot subscribe and poll:empty on getValue,
            // then pushes real PNG cover bytes on fresh second subscription (mirrors manual off->on widget toggle)
            const mtB = new MediaTracker();
            let hmiWatchCount = 0;
            let hmiShutdownCount = 0;
            const ctxB = {
                signals: {
                    watch(iface, inst, handlers) {
                        if (iface.indexOf('HmiMediaState') >= 0) {
                            const n = ++hmiWatchCount;
                            const sub = {
                                proxy: { getValue: () => Promise.resolve({ totalSize: 0 }) },
                                shutdown() { hmiShutdownCount++; },
                            };
                            setTimeout(() => {
                                handlers.playerMetadata({ firstLineText: 'Bluetooth Jam', firstLineType: 'TITLE', secondLineText: 'BT Artist', secondLineType: 'ARTIST' });
                                if (n === 1) {
                                    handlers.coverArt({ totalSize: 0, offset: 0, coverArt: [] });
                                } else {
                                    handlers.coverArt({ totalSize: iconPng.length, offset: 0, coverArtId: 99, coverArt: iconPng });
                                }
                            }, 5);
                            return Promise.resolve(sub);
                        }
                        return Promise.resolve({ proxy: { getValue: () => Promise.resolve(null) }, shutdown() {} });
                    },
                },
            };
            mtB.start(ctxB, null, { skipStalk: true, mismatchDelayMs: 500, probeStepMs: 20, coverRetryDelaysMs: [25, 35, 80, 140] });
            await wait(240);
            const snapB = mtB.snapshot(Date.now(), false);
            assert.strictEqual(hmiWatchCount, 2, 'MediaTracker must perform exactly one silent HmiMediaState re-subscribe for missing cold-boot art');
            assert.strictEqual(hmiShutdownCount, 1, 'old HmiMediaState subscription must be cleanly shut down before re-subscribe');
            assert(snapB.cover && snapB.cover.w > 0, 'one-shot silent re-subscribe must recover HmiMediaState coverArt');
            assert.strictEqual(snapB.title, 'Bluetooth Jam', 'silent re-subscribe must never wipe visible track metadata');
            mtB.stop();
        } finally {
            try { fs.unlinkSync(tmpCover); } catch (e) { /* ignore */ }
        }

        // Paused state in media widget must render neutral silver (zero orange/amber pixels in label & progress bar)
        const { OverlayRenderer: PausedMediaRenderer, RIGHT_WIDGET_BASE: PM_BASE } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { Canvas: PMCanvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
        const pmr = new PausedMediaRenderer({ log: () => {} });
        const pmCv = new PMCanvas(PM_BASE.w, PM_BASE.h);
        pmr._paintRightMedia(pmCv, {
            active: true, playing: false, source: 'CarPlay', title: 'Midnight City', artist: 'M83',
            elapsedSec: 75, totalSec: 200, remainSec: 125, frac: 0.375, cover: null,
        }, null, 1244, 88, { lang: 'en', showAlbum: false });
        let orangePx = 0;
        let neutralBarPx = 0;
        for (let y = 402; y <= 454; y++) {
            for (let x = 40; x <= 402; x++) {
                const o = (y * pmCv.w + x) * 4;
                const rr = pmCv.d[o], gg = pmCv.d[o + 1], bb = pmCv.d[o + 2], aa = pmCv.d[o + 3];
                if (aa > 120 && rr > 210 && gg > 120 && bb < 110) orangePx++;
                if (y >= 440 && y <= 451 && aa > 180 && rr >= 135 && gg >= 155 && bb >= 175 && Math.abs(rr - bb) <= 55) neutralBarPx++;
            }
        }
        assert.strictEqual(orangePx, 0, 'paused media widget must use neutral color (zero orange/amber pixels)');
        assert(neutralBarPx >= 200, 'paused progress bar must render neutral cool-silver fill (got ' + neutralBarPx + ')');
    });

    await test('HUD traffic segments survive >30s RTTI gaps, 2nd-half route ccp, single-span jams & fallback time in traffic', () => {
        const {
            HudAlertTracker,
            decodeTrafficLine,
            matchTrafficLineDetails,
            decodeTrafficPopupArgs,
            decodeNaviDelaySec,
        } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const { measureHudTrafficPillHeight } = require(path.join(APP_DIR, 'hud_nav_renderer'));

        // 1. decodeNaviDelaySec handles 30..59s (1 min), wrapped {value}, and rejects 0xFFFFFF/0xFFFD sentinels
        assert.strictEqual(decodeNaviDelaySec(45), 45);
        assert.strictEqual(decodeNaviDelaySec({ value: 240 }), 240);
        assert.strictEqual(decodeNaviDelaySec(16777215), 0);
        assert.strictEqual(decodeNaviDelaySec(65533), 0);

        // 2. Second half of route (ccp=6000 <= totalLen*0.5=10000) countdown spans + TrafficWidgetPanel wrapper + tf.delay
        const panelLine = decodeTrafficLine({
            activeGuidedRoute: {
                trafficLine: {
                    ccpDistanceToHorizont: 6000,
                    length: 20000,
                    items: [
                        { trafficFlow: { startDistanceToHorizont: 6000, endDistanceToHorizont: 5300, levelOfService: 'FREE_TRAFFIC_FLOW' } },
                        {
                            trafficFlow: {
                                startDistanceToHorizont: 5300,
                                endDistanceToHorizont: 3800,
                                levelOfService: 'QUEUING_TRAFFIC',
                                delay: { valid: true, timebase: 'MINUTES', duration: 5 },
                            },
                        },
                        { trafficFlow: { startDistanceToHorizont: 3800, endDistanceToHorizont: 1000, levelOfService: 'FREE_TRAFFIC_FLOW' } },
                    ],
                },
            },
        });
        assert(panelLine && panelLine.spans.length === 3, '2nd-half countdown TrafficWidgetPanel must decode all 3 spans ahead');
        const singleDet = matchTrafficLineDetails(panelLine, 700, 1500);
        assert(singleDet && singleDet.segments.length === 1 && singleDet.segments[0].flow === 'red',
            'single-section real BMW jam must keep 1 red weighted segment instead of dropping <2');
        assert.strictEqual(singleDet.delaySec, 300, 'TrafficWidget TrafficFlow.delay must extract 5 min (300s)');

        // 3. TrafficWidget survives >30s RTTI gap (e.g. 2 min later) and enriches alert with ribbon + delay, then clears when route ends
        const hat = new HudAlertTracker({ logPath: '' });
        hat.feedTrafficLine({
            activeGuidedRoute: {
                trafficLine: {
                    ccpDistanceToHorizont: 6000,
                    length: 20000,
                    items: [
                        { trafficFlow: { startDistanceToHorizont: 5300, endDistanceToHorizont: 3800, levelOfService: 'QUEUING_TRAFFIC', delay: { valid: true, timebase: 'SECONDS', duration: 300 } } },
                    ],
                },
            },
        }, 10000);
        const rawSummaryAlert = {
            id: 'gel:traffic:I-280', source: 'guidance_traffic', icon: 'traffic', title: 'TRAFFIC AHEAD',
            dist: '0.4', unit: 'mi', metres: 640, severity: 'amber', presentation: 'pill_only', inside: false,
            traffic: { lengthM: 1500, lengthDist: '0.9', lengthUnit: 'mi', delaySec: 0, delayText: '', segments: null },
        };
        const snap2MinLater = hat.snapshot(130000, {
            units: unitsMod.US_PRESET,
            hudNav: { routeActive: true, navAlerts: [rawSummaryAlert], unknownEvents: [], hudSlots: '' },
        });
        assert(snap2MinLater.activeAlert && snap2MinLater.activeAlert.traffic.segments && snap2MinLater.activeAlert.traffic.segments.length === 1,
            'TrafficWidget data must remain valid 2 minutes later while route stays active');
        assert.strictEqual(snap2MinLater.activeAlert.traffic.delayText, '+5 min',
            'TrafficWidget TrafficFlow.delay must populate missing delayText');
        assert.strictEqual(measureHudTrafficPillHeight(snap2MinLater.activeAlert), 54,
            'single-span real BMW flow data must render 54px progress ribbon pill');

        // Ending route clears cached TrafficWidget line cleanly
        hat.snapshot(131000, { units: unitsMod.US_PRESET, hudNav: { routeActive: false, navAlerts: [], unknownEvents: [], hudSlots: '' } });
        const snapNoLine = hat.snapshot(132000, {
            units: unitsMod.US_PRESET,
            hudNav: {
                routeActive: true,
                navAlerts: [rawSummaryAlert],
                trafficMessageCount: 1,
                routeTrafficDelaySec: 360,
                unknownEvents: [],
                hudSlots: '',
            },
        });
        assert.strictEqual(snapNoLine.activeAlert.traffic.segments, null, 'cleared TrafficWidget falls back cleanly to text-only pill');
        assert.strictEqual(measureHudTrafficPillHeight(snapNoLine.activeAlert), 42, 'fallback text-only pill remains compact 42px');
        assert.strictEqual(snapNoLine.activeAlert.traffic.delayText, '+6 min',
            'single-jam fallback pill must pull estimated time from Guidance.nextDestinationInfo.delayTime');

        // 4. TrafficInformation2 computes remaining time from precise eventLength + averageSpeed (incl. BMW MI_P_H_US / KM_P_H enums)
        const popEstKmh = decodeTrafficPopupArgs([{
            showPopup: true,
            popupType: 'WARNING',
            trafficMessage: {
                eventName: 'Traffic jam',
                distanceToEvent: { rawDistance: 800, displayLength: 0.5, unit: 'MILE_US' },
                eventLength: { rawDistance: 1600, displayLength: 1.0, unit: 'MILE_US' },
                eventDelay: { valid: false, duration: 0 },
                averageSpeed: { valid: true, value: 12, unit: 'KM_P_H' },
            },
        }], 'traffic_popup2');
        assert(popEstKmh && popEstKmh.alert && popEstKmh.alert.traffic && popEstKmh.alert.traffic.delaySec === 480,
            'TrafficInformation2 must compute 480s (8 min) from 1.6 km @ 12 KM_P_H when eventDelay is missing');

        const popInsideMph = decodeTrafficPopupArgs([{
            showPopup: true,
            popupType: 'WARNING',
            trafficMessage: {
                eventName: 'Traffic jam',
                distanceToEvent: { rawDistance: 0, displayLength: 0, unit: 'MILE_US' },
                eventLength: { rawLengthMeter: 1609.344, displayLength: 1.0, unit: 'MILE_US' },
                eventDelay: { valid: true, timebase: 'SECONDS', duration: 180 },
                averageSpeed: { valid: true, value: 12, unit: 'MI_P_H_US' },
            },
        }], 'traffic_popup2');
        assert(popInsideMph && popInsideMph.alert && popInsideMph.alert.inside === true &&
            popInsideMph.alert.traffic && popInsideMph.alert.traffic.delaySec === 300,
            'Inside traffic with MI_P_H_US must compute remaining time 300s (5 min) from 1.0 mi @ 12 mph');
        assert.strictEqual(popInsideMph.alert.traffic.lengthDist, '1');
        assert.strictEqual(popInsideMph.alert.traffic.lengthUnit, 'mi');

        const popNoAvgSpd = decodeTrafficPopupArgs([{
            showPopup: true,
            popupType: 'WARNING',
            trafficMessage: {
                eventName: 'Traffic jam',
                distanceToEvent: { rawDistance: 0, displayLength: 0, unit: 'MILE_US' },
                eventLength: { rawDistance: 1600, displayLength: 1.0, unit: 'MILE_US' },
                eventDelay: { valid: false, duration: 0 },
                averageSpeed: { valid: false, value: 0, unit: 'MI_P_H_US' },
            },
        }], 'traffic_popup2');
        assert(popNoAvgSpd && popNoAvgSpd.alert && popNoAvgSpd.alert.traffic && popNoAvgSpd.alert.traffic.delaySec === 0,
            'Without valid averageSpeed or eventDelay, remaining time must stay 0');

        // 5. NavTracker exposes flowItems & nextDestinationInfo.delayTime for currentTrafficSituation enrichment
        const nt = new NavTracker({ log: () => {} });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'guidingProvider', 'BMW', 1000);
        nt.feedField('guidance', 'nextDestinationInfo', { delayTime: 420 }, 1000);
        nt.feedField('guidance', 'currentTrafficSituation', {
            numberOfTrafficMessages: 1,
            trafficFlow: 'RED',
            trafficEvent: {
                uid: 77,
                distanceToDestination: 8000,
                formattedDistance: { rawDistance: 500, distance: '0.3', unit: 'MILE_US' },
                formattedLength: { rawDistance: 1200, distance: '0.7', unit: 'MILE_US' },
                length: 1200,
                description: { elements: [{ text: 'Traffic jam' }] },
                delay: 0,
            },
        }, 1050);
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [
                    { trafficFlowItem: { distanceToDestination: 8000, length: 700, flowStatus: 'YELLOW' } },
                    { trafficFlowItem: { distanceToDestination: 7300, length: 500, flowStatus: 'RED' } },
                ],
            }],
        }, 1060, 1055);
        const navSnap = nt.snapshot(1100, 1100);
        assert.strictEqual(navSnap.trafficMessageCount, 1);
        assert.strictEqual(navSnap.routeTrafficDelaySec, 420);
        assert.strictEqual(navSnap.flowItems.length, 2, 'NavTracker must expose live GuidanceEventList flowItems');

        const hatFlow = new HudAlertTracker({ disableFileLog: true });
        const snapEnriched = hatFlow.snapshot(1100, { units: unitsMod.US_PRESET, hudNav: navSnap });
        assert(snapEnriched.activeAlert && snapEnriched.activeAlert.traffic &&
            Array.isArray(snapEnriched.activeAlert.traffic.segments) && snapEnriched.activeAlert.traffic.segments.length === 2,
            'currentTrafficSituation alert must be enriched with GuidanceEventList flowItems segments');
        assert.strictEqual(snapEnriched.activeAlert.traffic.delayText, '+7 min',
            'currentTrafficSituation alert without per-event delay must fall back to nextDestinationInfo.delayTime');
        assert.strictEqual(measureHudTrafficPillHeight(snapEnriched.activeAlert), 54,
            'enriched currentTrafficSituation alert must render 54px segmented progress pill');
    });

    /* 49. Shared mgu-kit runtime, HmiText, carclock, SafeBoot & slim kit/* contract */
    await test('Shared mgu-kit runtime (Settings, HmiText, carclock, SafeBoot) works cleanly with slim kit/* imports', async () => {
        const appFiles = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        appFiles.forEach((f) => {
            const code = fs.readFileSync(path.join(APP_DIR, f), 'utf8');
            assert(!/require\(['"]\.\/kit\/(?:gauges|renderd|qrlog|sheet|themes|display)['"]/.test(code),
                f + ' must not require bloated legacy upstream kit modules');
        });

        const { HmiText, SLOT_COUNT } = require(path.join(KIT_DIR, 'runtime', 'hmi_text'));
        assert.strictEqual(SLOT_COUNT, 128);
        const written = [];
        const bundleStrings = {};
        const fakeComp = {
            getStringBundle: () => ({ setStrings: (s) => { Object.assign(bundleStrings, s); return Promise.resolve(); } }),
            setValue: (a, b, c, d) => { written.push([a, b, c, d]); return Promise.resolve(); },
        };
        const ht = new HmiText();
        await ht.set(fakeComp, 'ROW1', 0, 'Text', 'Plain ASCII');
        await ht.set(fakeComp, 'ROW2', 0, 'Text', 'Español 中文');
        await ht.set(fakeComp, 'DD1', null, 'HeaderText', 'Idioma');
        assert.deepStrictEqual(written[0], [0, 'Text', 'Plain ASCII', 'Text']);
        assert.strictEqual(written[1][3], 'StringId');
        assert.strictEqual(bundleStrings[written[1][2]], 'Español 中文');
        assert.deepStrictEqual(written[2], ['HeaderText', 'Idioma', 'Text', undefined]);

        const carclock = require(path.join(KIT_DIR, 'runtime', 'carclock'));
        assert.strictEqual(carclock.tzOf(-480), 'CAR8');
        assert.strictEqual(carclock.tzOf(120), 'CAR-2');
        assert.strictEqual(carclock.tzOf(330), 'CAR-5:30');
        const utcNoon = Date.UTC(2026, 5, 1, 12, 0, 0);
        assert.strictEqual(carclock.offsetOf({ statusDisplayClockTimeDate: 1, displayHour: 5, displayMinute: 0, displaySecond: 0 }, utcNoon), -420);
        assert.strictEqual(carclock.offsetOf({ statusDisplayClockTimeDate: 15, displayHour: 5, displayMinute: 0 }, utcNoon), null);

        const { SafeBoot } = require(path.join(KIT_DIR, 'runtime', 'safeboot'));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-lib-rt-'));
        try {
            const sb = new SafeBoot(tmpDir);
            assert.strictEqual(sb.begin().safe, false);
            sb.fail(new Error('boom 1'));
            assert.strictEqual(sb.begin().safe, false);
            sb.fail(new Error('boom 2'));
            assert.strictEqual(sb.begin().safe, true);
            sb.retry();
            assert.strictEqual(sb.ok(), true);
            assert.strictEqual(sb.begin().safe, false);
            sb.stopped();
            assert.strictEqual(sb.begin().fails, 0);

            const { Settings } = require(path.join(KIT_DIR, 'runtime', 'mgu'));
            const st = new Settings([
                { key: 'a', type: 'bool', default: true },
                { key: 'b', type: 'choice', default: 'x', options: [['x', 'X'], ['y', 'Y']], aliases: { old: 'y' } },
            ], tmpDir, { info: () => {}, warn: () => {}, error: () => {} });
            assert.strictEqual(st.get('a'), true);
            st.set('b', 'y', 'user');
            const st2 = new Settings(st.schema, tmpDir, { info: () => {}, warn: () => {}, error: () => {} });
            assert.strictEqual(st2.get('b'), 'y');
        } finally {
            fs.readdirSync(tmpDir).forEach((f) => { try { fs.unlinkSync(path.join(tmpDir, f)); } catch (e) {} });
            try { fs.rmdirSync(tmpDir); } catch (e) {}
        }
    });

    /* 50. Native BMW iDrive 7 RHMI Sliders (LT_Slider_LeftJustified_Fill_Steps) */
    await test('Native RHMI sliders build cleanly, respond to step turns, format live units & localize cleanly', async () => {
        const id7Dir = path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'rhmiData', 'uiDescriptions', 'ID7');
        const xml = fs.readFileSync(path.join(id7Dir, 'application.xml'), 'utf8');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(id7Dir, 'uiDescription.json'), 'utf8'));

        const sliderMatches = xml.match(/type="slider" widget="LT_Slider_LeftJustified_Fill_Steps"/g) || [];
        assert.strictEqual(sliderMatches.length, 9, 'Expected all 9 numeric settings as native LT_Slider_LeftJustified_Fill_Steps');

        const byName = {};
        Object.values(uiDesc.containers).forEach((cont) => {
            Object.values(cont.components || {}).forEach((c) => { byName[c.name] = c; });
        });
        [
            ['SET_COLDOILC', 4, false],
            ['SET_OILWARNC', 7, false],
            ['SET_COOLANTWARNC', 6, false],
            ['SET_GEARBOXWARNC', 7, false],
            ['SET_HUDNUDGEX', 8, true],
            ['SET_HUDNUDGEY', 8, true],
            ['SET_CLUSTERNUDGEX', 6, true],
            ['SET_CLUSTERNUDGEY', 6, true],
            ['SET_GEARDIGITX', 34, false],
        ].forEach((row) => {
            const c = byName[row[0]];
            assert(c && c.type === 'slider', row[0] + ' must be native slider in uiDescription.json');
            assert.strictEqual(c.rows[0].MinValue.value, 0);
            assert.strictEqual(c.rows[0].MaxValue.value, row[1]);
            assert.strictEqual(c.rows[0].NumberOfSteps.value, row[1]);
            assert.strictEqual(c.rows[0].MiddleIndicatorVisible.value, row[2]);
            assert.strictEqual(c.rows[0].TextDescriptionVisible.value, true);
        });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-slider-e2e-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';

        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'on', enabled: true, unitSystem: 'us', language: 'en' },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        try {
            hu.start();
            await wait(120);

            // Initial US-unit coldOilC slider (75°C -> 167°F, step 2) and centered HUD offset (0 px, step 4)
            const oilComp = hu.ui.comp('SET_COLDOILC');
            const hudXComp = hu.ui.comp('SET_HUDNUDGEX');
            const clusXComp = hu.ui.comp('SET_CLUSTERNUDGEX');
            assert.strictEqual(oilComp.cells['0:Value'], 2, 'coldOilC default 75C must map to step 2');
            assert.strictEqual(oilComp.cells['0:TextDescription'], 'Warm oil threshold: 167\u00b0F');
            assert.strictEqual(hudXComp.cells['0:Value'], 4, 'hudNudgeX default 0 must map to center step 4');
            assert.strictEqual(hudXComp.cells['0:TextDescription'], 'HUD horizontal offset: 0 px');
            assert.strictEqual(clusXComp.cells['0:Value'], 3, 'clusterNudgeX default 0 must map to center step 3');

            // Turn HUD horizontal slider right (+10 px -> step 5) and left twice (-10 px -> step 3)
            hudXComp.turn(+1);
            await wait(30);
            assert.strictEqual(hu.settings.get('hudNudgeX'), 10);
            assert.strictEqual(hudXComp.cells['0:TextDescription'], 'HUD horizontal offset: +10 px');
            hudXComp.turn(-1);
            hudXComp.turn(-1);
            await wait(30);
            assert.strictEqual(hu.settings.get('hudNudgeX'), -10);
            assert.strictEqual(hudXComp.cells['0:TextDescription'], 'HUD horizontal offset: -10 px');

            // Switch units to Metric and turn warm oil threshold slider to 80°C (step 3)
            hu.ui.comp('SET_UNITSYSTEM').emit('action', { row: 2 }); // metric
            await wait(30);
            assert.strictEqual(oilComp.cells['0:TextDescription'], 'Warm oil threshold: 75\u00b0C');
            oilComp.turn(+1);
            await wait(30);
            assert.strictEqual(hu.settings.get('coldOilC'), 80);
            assert.strictEqual(oilComp.cells['0:TextDescription'], 'Warm oil threshold: 80\u00b0C');

            // Switch language to Spanish -> slider TextDescription updates live to Spanish
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 2 }); // es
            await wait(50);
            assert.strictEqual(oilComp.cells['0:TextDescription'], 'Umbral de aceite caliente: 80\u00b0C');
            assert.strictEqual(hudXComp.cells['0:TextDescription'], 'Desplazamiento horizontal HUD: -10 px');
        } finally {
            if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
        }
    });

    await test('BasicDataSet gearbox temp applies -48C BN2020 offset, ignores 255 sentinel, and prioritizes fresh EGS UDS', async () => {
        const watchers = {};
        const fakeSignals = {
            watch(iface, _inst, handlers) {
                watchers[iface] = handlers;
                return { close() {} };
            },
        };
        let egsReply = [0x62, 0x60, 0x00, 122]; // 82C
        const fakeDiag = {
            available: true,
            busy: 0,
            parked: false,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            init: async () => {},
            silent: () => false,
            wake: () => {},
            cancel: () => {},
            physical: async (ecu, sid, data) => {
                if (ecu === 24 && sid === 0x22 && data[0] === 0x60 && data[1] === 0x00) return egsReply;
                return null;
            },
        };
        const appSpecGbx = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const ctxStub = {
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpecGbx,
            settings: { values: { demo: 'off', vehicle: 'auto' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'auto')) },
            signals: fakeSignals,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-gbx-ipc-' + process.pid),
            edriveWantedPath: path.join(os.tmpdir(), 'nonexistent-gbx-wanted-' + process.pid + '.json'),
        });
        hub.start();
        try {
            const bds = watchers['de.bmw.infrastructure.analytics.BasicDataSet'];
            assert(bds && typeof bds.basicDataSet === 'function', 'BasicDataSet watcher must be registered');

            // Sentinel 255 must be ignored
            bds.basicDataSet({ valueTemperatureTransmissionOil: 255 });
            assert.strictEqual(hub.snapshot(Date.now()).gearboxOilC, null, '255 sentinel must not populate gearboxOilC');

            // Raw 128 -> 128 - 48 = 80C when EGS has not answered yet
            bds.basicDataSet({ valueTemperatureTransmissionOil: 128 });
            assert.strictEqual(hub.snapshot(Date.now()).gearboxOilC, 80, 'raw 128 must decode to 80C (raw - 48)');

            // Fresh EGS UDS (82C) overrides BDS (even when BDS updates to 138 -> 90C)
            await hub.pollNow();
            bds.basicDataSet({ valueTemperatureTransmissionOil: 138 });
            assert.strictEqual(hub.snapshot(Date.now()).gearboxOilC, 82, 'fresh EGS UDS reading must take priority over BDS');

            // Once EGS goes stale (> 20s) and BDS has moved, BDS fallback (90C) applies
            assert.strictEqual(hub.snapshot(Date.now() + 25000).gearboxOilC, 90, 'moving BDS fallback must apply after EGS ages out');
        } finally {
            hub.stop();
        }
    });

    await test('Issue #11 charging sleep guard: VehicleCondition=15 never wakes UDS, Lifecycle *_USER_OFF & locked charging release cluster/HUD layers', async () => {
        const watchers = {};
        const logs = [];
        const fakeSignals = {
            watch(iface, inst, handlers) {
                watchers[iface + '@' + inst] = handlers;
                return { close() {} };
            },
        };
        let udsSent = 0;
        let wakeCalls = 0;
        const fakeDiag = {
            available: true,
            busy: 0,
            parked: false,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            init: async () => {},
            silent: () => false,
            wake: () => { wakeCalls++; },
            cancel: () => {},
            physical: async () => { udsSent++; return null; },
        };
        const tmpWanted = path.join(os.tmpdir(), 'sleep-issue11-wanted-' + process.pid + '.json');
        try { fs.unlinkSync(tmpWanted); } catch (e) {}
        const appSpecSleep = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const ctxStub = {
            log: { info: (m) => logs.push(String(m)), warn: () => {}, error: () => {} },
            spec: appSpecSleep,
            settings: { values: { demo: 'off', vehicle: 'phev', enabled: true }, get: (k) => (k === 'demo' ? 'off' : (k === 'vehicle' ? 'phev' : true)) },
            signals: fakeSignals,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-sleep-ipc-' + process.pid),
            edriveWantedPath: tmpWanted,
        });
        let sleepCallbacks = 0;
        hub.onSleepStateChange = () => { sleepCallbacks++; };
        hub.start();
        await new Promise((res) => setTimeout(res, 20)); // allow watchPower Promise to attach

        const r = new OverlayRenderer({
            allowPanel: false,
            confDir: path.join(os.tmpdir(), 'nonexistent-sleep-conf-' + process.pid),
            log: { info: (m) => logs.push(String(m)), warn: () => {}, error: () => {} },
        });
        const eff = { evKmPerKwh: null, fuelLPer100km: null, isDfco: false };
        const prof = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };

        try {
            const vc = watchers['de.bmw.infrastructure.VehicleCondition@1'];
            const lc = watchers['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle@Front'];
            assert(vc && typeof vc.VehicleCondition === 'function', 'VehicleCondition watcher must exist');
            assert(lc && typeof lc.powerStateDetailed === 'function', 'Lifecycle powerStateDetailed watcher must exist');

            // 1. Driver inside car while plugged in (WOHNEN = 5, FULL_ON_USER_ON): active & rendering
            vc.VehicleCondition({ statusConditionVehicle: 5 });
            lc.powerStateDetailed({ powerStateDetailed: 'FULL_ON_USER_ON' });
            const snapAwake = hub.snapshot(Date.now());
            assert.strictEqual(snapAwake.sleepActive, false);
            r.render({ telemetry: snapAwake, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true }, Date.now());
            assert.strictEqual(r.lastSummary.panelAllowed, true, 'panel 0x203 active while user is in car');
            assert.strictEqual(r.lastSummary.showHud, true, 'HUD active while user is in car');

            // 2. Driver locks car during PHEV charging (STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG = 3, COMMUNICATION_MODE_USER_OFF)
            try { fs.unlinkSync(tmpWanted); } catch (e) {}
            udsSent = 0;
            wakeCalls = 0;
            vc.VehicleCondition({ statusConditionVehicle: 3 });
            lc.powerStateDetailed({ powerStateDetailed: 'COMMUNICATION_MODE_USER_OFF' });
            const snapChgLocked = hub.snapshot(Date.now());
            assert.strictEqual(snapChgLocked.carLocked, true);
            assert.strictEqual(snapChgLocked.huOff, true);
            assert.strictEqual(snapChgLocked.sleepActive, true);
            await hub.pollNow();
            hub._scanIpc();
            assert.strictEqual(udsSent, 0, 'no UDS requests may be sent while locked/charging');
            assert.strictEqual(fs.existsSync(tmpWanted), false, 'edrive wanted IPC must not be written while locked/charging');

            r.render({ telemetry: snapChgLocked, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true }, Date.now());
            assert.strictEqual(r.lastSummary.panelAllowed, false, 'panel 0x203 MUST be released while locked/charging so KOMBI can sleep');
            assert.strictEqual(r.lastSummary.showHud, false, 'HUD 0x323 MUST be released while locked/charging');
            assert.strictEqual(r.lastSummary.sleepYield, true);
            Object.keys(r.layers).forEach((name) => {
                assert.strictEqual(r.layers[name].visible, false, 'layer ' + name + ' must be hidden during sleep');
            });

            // 3. Body bus shuts down and sends VehicleCondition = 15 (SIGNAL_UNBEFUELLT) -> MUST NOT unlock or call wakeUds!
            vc.VehicleCondition({ statusConditionVehicle: 15 });
            vc.vehicleConditionNoCrc({ statusConditionVehicle: 'SIGNAL_UNBEFUELLT' });
            assert.strictEqual(wakeCalls, 0, 'VehicleCondition=15 MUST NEVER call wakeUds()');
            const snapShuttingDown = hub.snapshot(Date.now());
            assert.strictEqual(snapShuttingDown.carLocked, true, 'VehicleCondition=15 must keep carLocked=true');
            assert.strictEqual(snapShuttingDown.sleepActive, true, 'VehicleCondition=15 must keep sleepActive=true');

            // 4. Ignition ending (12) + huOff -> both copies go 15 -> ignition expires after 3001ms -> sleepActive flips true!
            vc.VehicleCondition({ statusConditionVehicle: 12 });
            vc.vehicleConditionNoCrc({ statusConditionVehicle: 12 });
            const tIgn = Date.now();
            assert.strictEqual(hub.isSleepActive(tIgn), false, 'state 12 keeps awake briefly while ignition ending');
            vc.VehicleCondition({ statusConditionVehicle: 15 });
            vc.vehicleConditionNoCrc({ statusConditionVehicle: 15 });
            assert.strictEqual(hub.isSleepActive(tIgn + 3500), true, 'stale ignition=12 must expire after 3001ms once unavailable');

            // 5. Driver returns and unlocks (WOHNEN = 5, WELCOME_SCREEN) -> immediately restores!
            vc.VehicleCondition({ statusConditionVehicle: 5 });
            lc.powerStateDetailed({ powerStateDetailed: 'WELCOME_SCREEN' });
            const snapWake = hub.snapshot(Date.now());
            assert.strictEqual(snapWake.sleepActive, false);
            r.render({ telemetry: snapWake, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true }, Date.now());
            assert.strictEqual(r.lastSummary.panelAllowed, true, 'panel 0x203 must restore immediately when driver unlocks');
            assert(sleepCallbacks >= 2, 'onSleepStateChange should fire on sleep/wake transitions');
            assert(logs.some((l) => l.indexOf('[sleep-diag]') >= 0), 'transition-only [sleep-diag] logs must be emitted');
        } finally {
            hub.stop();
            try { fs.unlinkSync(tmpWanted); } catch (e) {}
        }
    });

    /* 53. Optional cluster phone-call yield (disabled by default, 2s post-call hold, shared call watcher) */
    await test('Optional cluster phone-call yield defaults off, yields cluster when enabled, and preserves HUD call yield', () => {
        const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const callYieldDef = (appJson.settings || []).find((s) => s.key === 'clusterCallYield');
        assert(callYieldDef && callYieldDef.type === 'bool' && callYieldDef.default === false,
            'clusterCallYield setting must exist and default to false');

        const { decodeCallState } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        assert.strictEqual(decodeCallState({ aggregatedCallState: 'INCOMING' }), 1);
        assert.strictEqual(decodeCallState({ callState: 'RINGING' }), 1);
        assert.strictEqual(decodeCallState({ value: 'CONNECTED' }), 2);
        assert.strictEqual(decodeCallState('OUTGOING'), 3);
        assert.strictEqual(decodeCallState('ON_HOLD'), 4);
        assert.strictEqual(decodeCallState('IDLE'), 0);

        const watchers = {};
        let callSubCount = 0;
        const settingsValues = { enabled: true, displayTarget: 'cluster', demo: 'off', clusterCallYield: false };
        const fakeCtx = {
            log: { info() {}, warn() {}, error() {}, debug() {} },
            settings: { values: settingsValues, get: (k) => settingsValues[k] },
            signals: {
                watch: (iface, inst, handlers) => {
                    if (iface.indexOf('ConnectivityAggregator') !== -1) callSubCount++;
                    watchers[iface] = handlers;
                    return { stop: () => {}, shutdown: () => {} };
                },
                proxy: () => Promise.resolve(null),
                on: () => {},
            },
        };
        const hub = new SignalHub(fakeCtx, { disableFileLog: true });
        let callEvents = 0;
        hub.onCallStateChange = () => { callEvents++; };
        try {
            hub.start();
            // Cluster-only with clusterCallYield=false -> zero ConnectivityAggregator subscription
            hub.syncDemand(settingsValues);
            assert.strictEqual(hub.activeWatchers().callState, false, 'callState watcher stays off when HUD off and clusterCallYield=false');
            assert.strictEqual(callSubCount, 0);

            // Enable HUD + clusterCallYield -> exactly ONE shared ConnectivityAggregator subscription
            settingsValues.displayTarget = 'both';
            settingsValues.clusterCallYield = true;
            hub.syncDemand(settingsValues);
            assert.strictEqual(hub.activeWatchers().callState, true);
            assert.strictEqual(callSubCount, 1, 'must share a single ConnectivityAggregator watcher between SignalHub and HudAlertTracker');

            const r = new OverlayRenderer({ info() {}, warn() {} }, { isBench: false });
            const prof = new VehicleProfile().evaluate({ speedKmh: 50, rpm: 0, hvKw: 12, soc: 70, smeAnswered: true, stage: 'D', gear: 4 }, {}, unitsMod.US_PRESET, 10000);
            const eff = { evKmPerKwh: 5.5, fuelLPer100km: null, isDfco: false };

            // Incoming call -> snapshot reports callActive + callHoldActive + HUD alert yield
            hub.feedCallState({ aggregatedCallState: 'INCOMING' }, 10000);
            assert.strictEqual(callEvents, 1);
            const snapRing = hub.snapshot(10000);
            assert.strictEqual(snapRing.callActive, true);
            assert.strictEqual(snapRing.callRinging, true);
            assert.strictEqual(snapRing.callHoldActive, true);
            assert.strictEqual(snapRing.hudAlerts.yieldHud, true, 'HUD incoming-call yield still works via shared watcher');

            // Default (clusterCallYield=false) MUST NOT hide cluster panel during call
            r.render({ telemetry: snapRing, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true, clusterCallYield: false }, 10000);
            assert.strictEqual(r.lastSummary.phoneCallYield, false);
            assert.strictEqual(r.lastSummary.panelAllowed, true, 'default clusterCallYield=false keeps cluster panel visible');

            // Opt-in (clusterCallYield=true) yields cluster panel during ringing & active call + 2s hold after hangup
            r.render({ telemetry: snapRing, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true, clusterCallYield: true }, 10000);
            assert.strictEqual(r.lastSummary.phoneCallYield, true);
            assert.strictEqual(r.lastSummary.panelAllowed, false, 'clusterCallYield=true yields cluster panel during call');

            hub.feedCallState({ aggregatedCallState: 'ACTIVE' }, 12000);
            r.render({ telemetry: hub.snapshot(15000), units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true, clusterCallYield: true }, 15000);
            assert.strictEqual(r.lastSummary.panelAllowed, false, 'clusterCallYield=true yields during active call');

            // Hang up -> holds for 2s, then restores cleanly
            hub.feedCallState({ aggregatedCallState: 'DISCONNECTED' }, 20000);
            const snapHold = hub.snapshot(21500);
            assert.strictEqual(snapHold.callActive, false);
            assert.strictEqual(snapHold.callHoldActive, true, '2s post-call hold keeps cluster yielded while BMW clears call card');
            r.render({ telemetry: snapHold, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true, clusterCallYield: true }, 21500);
            assert.strictEqual(r.lastSummary.panelAllowed, false);

            const snapAfter = hub.snapshot(22500);
            assert.strictEqual(snapAfter.callHoldActive, false);
            r.render({ telemetry: snapAfter, units: unitsMod.US_PRESET, profile: prof, efficiency: eff }, { enabled: true, clusterCallYield: true }, 22500);
            assert.strictEqual(r.lastSummary.panelAllowed, true, 'cluster panel restores after 2s post-call hold');

            // Stale ringing guard (>120s stuck INCOMING) clears automatically
            hub.feedCallState({ aggregatedCallState: 'INCOMING' }, 30000);
            assert.strictEqual(hub.snapshot(30000 + 125000).callActive, false, 'stale ringing >120s must auto-clear');
        } finally {
            hub.stop();
        }
    });

    /* 54. Cached left-trim gear digit next to D, BEV hide & M-cluster guard */
    await test('Gear digit left-trims flush to x=1461 with 1-time per-digit cache, hides on BEV, and guards M-clusters cleanly', () => {
        const { decodeMDriveGearbox } = require(path.join(APP_DIR, 'signals'));
        assert.strictEqual(decodeMDriveGearbox({ displayProgramGearbox: 'D_PROGRAMM' }).drivelogicActive, false);
        assert.strictEqual(decodeMDriveGearbox({ displayProgramGearbox: 'S_MINUS_PROGRAMM', displayDriveLogicGearbox: 'DUNKELSCHALTUNG' }).drivelogicActive, false);
        assert.strictEqual(decodeMDriveGearbox({ displayProgramGearbox: 0, displayDriveLogicGearbox: 15 }).drivelogicActive, false);
        assert.strictEqual(decodeMDriveGearbox({ displayProgramGearbox: 'S_MINUS_PROGRAMM', displayDriveLogicGearbox: '_2' }).drivelogicActive, true);
        assert.strictEqual(decodeMDriveGearbox({ displayProgramGearbox: 1, displayDriveLogicGearbox: 3 }).drivelogicActive, true);

        const r = new OverlayRenderer({ allowPanel: true });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 65, rpm: 0, hvKw: 12, soc: 70, soc12: 86, cabinTempC: 22, oilTempC: 50, coolantTempC: 72, stage: 'D', program: 'D', gear: 1, mdriveActive: false },
        };

        // 1. All digits 1..8 left-trim flush to local x=0 (world x=1461) and cache once per digit
        for (let pass = 0; pass < 3; pass++) {
            for (let g = 1; g <= 8; g++) {
                baseModel.telemetry.gear = g;
                r.render(baseModel, { enabled: true, gearDisplay: 'next_to_d', clusterLayout: 'auto' }, 1000 + pass * 100 + g);
                assert.strictEqual(r.layers.gear_d.visible, true);
                assert.strictEqual(r.layers.gear_d.rect.x, 1461);
                const d = r.layers.gear_d.cv.d;
                const w = r.layers.gear_d.rect.w;
                const h = r.layers.gear_d.rect.h;
                let minPx = w;
                for (let py = 0; py < h; py++) {
                    for (let px = 0; px < minPx; px++) {
                        if (d[(py * w + px) * 4 + 3] > 0) {
                            minPx = px;
                            break;
                        }
                    }
                }
                assert.strictEqual(minPx, 0, 'digit ' + g + ' must have first inked pixel flush at local x=0 (world 1461), got ' + minPx);
            }
        }
        assert.strictEqual(r._gearDigitCacheStats.misses, 8, 'must rasterize & alpha-trim each digit 1..8 exactly once');
        assert.strictEqual(r._gearDigitCacheStats.hits, 16, 'repeated renders must hit cached digit bitmaps');

        // 2. BEV automatically hides gear_d and suppresses gear display
        baseModel.telemetry.gear = 4;
        const bevModel = Object.assign({}, baseModel, {
            profile: Object.assign({}, baseModel.profile, { vehicleType: 'bev' }),
        });
        r.render(bevModel, { enabled: true, gearDisplay: 'next_to_d', clusterLayout: 'auto' }, 2000);
        assert.strictEqual(r.layers.gear_d.visible, false, 'BEV must hide gear_d');
        assert.strictEqual(r.lastSummary.gearDisplay, 'off');

        // 3. Real M Drivelogic (mdriveActive=true) in auto mode moves gear from next_to_d -> below_speed
        const mModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { mdriveActive: true }),
        });
        r.render(mModel, { enabled: true, gearDisplay: 'next_to_d', clusterLayout: 'auto' }, 2100);
        assert.strictEqual(r.lastSummary.mClusterSafe, true);
        assert.strictEqual(r.lastSummary.gearDisplay, 'below_speed');
        assert.strictEqual(r.layers.gear_d.visible, false, 'M-cluster guard must hide gear_d to protect GEAR_WIN');
        assert.strictEqual(r.layers.below_speed.visible, true, 'gear moves cleanly to below_speed');

        // 4. Explicit 'standard' overrides auto M-guard; explicit 'm_compat' enables M-guard on non-M cars (e.g. coded M gauges)
        r.render(mModel, { enabled: true, gearDisplay: 'next_to_d', clusterLayout: 'standard' }, 2200);
        assert.strictEqual(r.lastSummary.mClusterSafe, false);
        assert.strictEqual(r.layers.gear_d.visible, true);

        r.render(baseModel, { enabled: true, gearDisplay: 'next_to_d', clusterLayout: 'm_compat' }, 2300);
        assert.strictEqual(r.lastSummary.mClusterSafe, true);
        assert.strictEqual(r.lastSummary.gearDisplay, 'below_speed');
        assert.strictEqual(r.layers.gear_d.visible, false);
    });

    /* 55. Adaptive 3-pocket Cabin Temp placement (US PHEV stays 1488, Metric PHEV/M-guard -> 1170, ICE & standard BEV -> 1712) */
    await test('Adaptive cabin_temp placement keeps US PHEV at 1488, moves Metric PHEV/M-guard to 1170 & ICE/BEV to 1712', () => {
        const { resolveCabinTempX } = require(path.join(APP_DIR, 'overlay_renderer'));
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'phev', tempUnit: 'F', mClusterSafe: false }), 1488);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'phev', tempUnit: 'C', mClusterSafe: false }), 1170);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'phev', tempUnit: 'F', mClusterSafe: true }), 1170);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'bev', tempUnit: 'F', mClusterSafe: false }), 1712);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'bev', tempUnit: 'C', mClusterSafe: false }), 1712);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'bev', tempUnit: 'F', mClusterSafe: true }), 1170);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'ice', tempUnit: 'C', mClusterSafe: false }), 1712);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'ice', tempUnit: 'F', mClusterSafe: false }), 1712);
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'ice', tempUnit: 'C', mClusterSafe: true }), 1712);

        const r = new OverlayRenderer({ allowPanel: true });
        const mkModel = (vt, unitsObj, mdriveActive) => ({
            units: unitsObj,
            profile: { vehicleType: vt, engineOn: vt === 'ice', mode: vt === 'ice' ? 'gas_warm' : 'ev_drive', isEv: vt !== 'ice', isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 7.4, isDfco: false },
            telemetry: { speedKmh: 60, rpm: vt === 'ice' ? 1800 : 0, hvKw: 10, soc: 65, soc12: 86, cabinTempC: 21.5, cabinHvacMode: 'cooling', oilTempC: 90, coolantTempC: 88, stage: 'D', program: 'D', gear: 4, mdriveActive: Boolean(mdriveActive) },
        });

        // 1. US °F PHEV stays at 1488..1539
        r.render(mkModel('phev', unitsMod.US_PRESET, false), { enabled: true }, 1000);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1488, 'US PHEV cabin_temp must stay at x=1488');

        // 2. Metric °C PHEV moves to 1170..1221 (left of COMFORT/HYBRID at 1230+, clear of +15.0 °C)
        r.render(mkModel('phev', unitsMod.METRIC_PRESET, false), { enabled: true }, 1100);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'Metric PHEV cabin_temp must sit at x=1170');
        assert(r.layers.cabin_temp.rect.x + r.layers.cabin_temp.rect.w < visible.DRIVE_MODE_STOCK_D[0],
            '1170..1221 must stay strictly left of DRIVE_MODE_STOCK_D (1230)');

        // 3. Standard BEV sits in open right pocket 1712..1763; M-cluster PHEV & BEV move to 1170..1221
        r.render(mkModel('bev', unitsMod.US_PRESET, false), { enabled: true }, 1200);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1712, 'Standard BEV cabin_temp must sit at x=1712');
        r.render(mkModel('bev', unitsMod.US_PRESET, true), { enabled: true, clusterLayout: 'auto' }, 1250);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'M-cluster BEV cabin_temp must sit at x=1170');
        r.render(mkModel('phev', unitsMod.US_PRESET, true), { enabled: true, clusterLayout: 'auto' }, 1300);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'M-cluster PHEV cabin_temp must sit at x=1170');

        // 4. ICE (both °C and °F) moves to 1712..1763 (open pocket right of ambient temp & left of 12V)
        r.render(mkModel('ice', unitsMod.METRIC_PRESET, false), { enabled: true }, 1400);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1712, 'Metric ICE cabin_temp must sit at x=1712');
        assert(r.layers.cabin_temp.rect.x > visible.AMBIENT_TEMP[2], '1712 must clear AMBIENT_TEMP right edge');
        assert(r.layers.cabin_temp.rect.x + r.layers.cabin_temp.rect.w < 1816, '1712..1763 must clear 12V corner_right (1816)');

        r.render(mkModel('ice', unitsMod.US_PRESET, false), { enabled: true }, 1500);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1712, 'US ICE cabin_temp must sit at x=1712');

        // 5. Cabin temp X follows iDrive's carTempUnit, NOT Cluster+'s overridden tempUnit!
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'phev', carTempUnit: 'F', tempUnit: 'C', mClusterSafe: false }), 1488,
            'US iDrive (°F) PHEV with Cluster+ overridden to °C must keep cabin_temp at 1488');
        assert.strictEqual(resolveCabinTempX({ vehicleType: 'phev', carTempUnit: 'C', tempUnit: 'F', mClusterSafe: false }), 1170,
            'Metric iDrive (°C) PHEV with Cluster+ overridden to °F must keep cabin_temp at 1170 clear of +17.5°C');
        const usCarOverriddenToC = unitsMod.resolveUnits({ unitSystem: 'metric', tempUnit: 'C' }, { tempUnit: 'F' });
        r.render(mkModel('phev', usCarOverriddenToC, false), { enabled: true }, 1600);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1488, 'US iDrive PHEV overridden to °C must render cabin_temp at x=1488');
        const metricCarOverriddenToF = unitsMod.resolveUnits({ unitSystem: 'us', tempUnit: 'F' }, { tempUnit: 'C' });
        r.render(mkModel('phev', metricCarOverriddenToF, false), { enabled: true }, 1700);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'Metric iDrive PHEV overridden to °F must render cabin_temp at x=1170');
    });

    /* 56. Bottom-right cold-start clearance (all corner_right modes stay strictly in lower half py >= 33) */
    await test('Bottom-right corner_right keeps upper half transparent across all modes to clear ICE cold-start label', () => {
        const r = new OverlayRenderer({ allowPanel: true });
        const modes = ['soc12', 'soc', 'v12', 'batt', 'gbx', 'iat'];
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 8.1, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 1600, soc: 100, soc12: 100, v12: 14.2, battTempC: 24, gearboxOilC: 92, iatC: 39, cabinTempC: 22, oilTempC: 55, coolantTempC: 52, stage: 'D', program: 'D', gear: 3 },
        };
        for (let i = 0; i < modes.length; i++) {
            const m = modes[i];
            r.render(model, { enabled: true, cornerRightDisplay: m }, 1000 + i * 100);
            const cr = r.layers.corner_right;
            assert(cr && cr.visible, 'corner_right visible for ' + m);
            let upper = 0;
            let lower = 0;
            for (let py = 0; py < cr.rect.h; py++) {
                for (let px = 0; px < cr.rect.w; px++) {
                    if (cr.cv.d[(py * cr.rect.w + px) * 4 + 3] > 0) {
                        if (py < 33) upper++; else lower++;
                    }
                }
            }
            assert.strictEqual(upper, 0, 'corner_right mode ' + m + ' must keep py < 33 transparent (got ' + upper + ' px)');
            assert(lower > 80, 'corner_right mode ' + m + ' must paint legible lower row (got ' + lower + ' px)');
        }
    });

    /* 57. Async CJK pack pre-warming & true LRU glyph cache promotion */
    await test('bmw_font async CJK pre-warming resolves cleanly and glyph cache uses true LRU eviction', async () => {
        const bf = require(path.join(APP_DIR, 'bmw_font'));
        assert.strictEqual(typeof bf.warmupCjkAsync, 'function');

        // 1. Async CJK warmup resolves cleanly and is idempotent
        const cjkRes = await new Promise((resolve) => {
            bf.warmupCjkAsync({ info() {}, warn() {} }, (ttf) => resolve(ttf));
        });
        const packExists = fs.existsSync(path.join(APP_DIR, bf.CJK_PACK_FILENAME));
        if (packExists) {
            assert(cjkRes && cjkRes.numGlyphs > 1000, 'warmupCjkAsync must parse bundled CJK pack asynchronously');
            const cjkSrc = bf.getFontStatus().cjk;
            assert(cjkSrc === 'disk_cjk' || cjkSrc === 'vector_cjk' || cjkSrc.indexOf('stock_disk_cjk') === 0,
                'unexpected cjk font source: ' + cjkSrc);
            const cjkRes2 = await new Promise((resolve) => {
                bf.warmupCjkAsync(null, (ttf) => resolve(ttf));
            });
            assert.strictEqual(cjkRes2, cjkRes, 'repeat warmupCjkAsync calls must return cached TTF immediately');
        }

        // 2. True LRU promotion: accessing oldest key moves it to tail so next eviction drops the 2nd key
        const cache = bf._glyphCache;
        const saved = Array.from(cache.entries());
        try {
            cache.clear();
            const fakeTtf = {
                unitsPerEm: 1000, ascent: 800, descent: -200,
                cmapLookup: () => 0, advanceUnits: () => 500, decodeContours: () => [],
            };
            const firstKey = 'lru_t:20:65';
            const secondKey = 'lru_t:20:66';
            cache.set(firstKey, { font: { size: 20 }, g: [0, 0, 0, 0, 0, 0, 10] });
            cache.set(secondKey, { font: { size: 20 }, g: [0, 0, 0, 0, 0, 0, 10] });
            for (let i = 2; i < bf.GLYPH_CACHE_MAX; i++) {
                cache.set('lru_fill:20:' + i, { font: { size: 20 }, g: [0, 0, 0, 0, 0, 0, 10] });
            }
            assert.strictEqual(cache.size, bf.GLYPH_CACHE_MAX);

            // Touch firstKey via getOrRasterizeGlyph -> promotes it to most-recent tail!
            bf._getOrRasterizeGlyph(fakeTtf, 'lru_t', 20, 0, 65);
            // Insert one new glyph -> must evict secondKey (oldest untouched), NOT firstKey!
            bf._getOrRasterizeGlyph(fakeTtf, 'lru_new', 20, 0, 67);
            assert.strictEqual(cache.size, bf.GLYPH_CACHE_MAX);
            assert.strictEqual(cache.has(firstKey), true, 'recently promoted glyph must survive LRU eviction');
            assert.strictEqual(cache.has(secondKey), false, 'least-recently-used glyph must be evicted');
        } finally {
            cache.clear();
            for (let i = 0; i < saved.length; i++) cache.set(saved[i][0], saved[i][1]);
        }
    });

    /* 58. Customizable oil / coolant / gearbox warning temperature thresholds */
    await test('Custom oilWarnC, coolantWarnC & gearboxWarnC sliders drive cluster colors, thermal alerts & unit formatting', () => {
        const { resolveTempThresholds, detectAnomalies, createAlertState } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { formatCornerRightMetric } = require(path.join(APP_DIR, 'overlay_renderer'));

        assert.deepStrictEqual(resolveTempThresholds({}), { coldOilC: 75, oilWarnC: 118, coolantWarnC: 108, gearboxWarnC: 105 });
        assert.deepStrictEqual(resolveTempThresholds({ coldOilC: 10, oilWarnC: 200, coolantWarnC: 50, gearboxWarnC: 200 }),
            { coldOilC: 50, oilWarnC: 145, coolantWarnC: 90, gearboxWarnC: 130 });

        // 1. Custom thresholds shift thermal anomaly triggers & format limit text in °C and °F
        const baseT = { speedKmh: 90, rpm: 2200, oilTempC: 115, coolantTempC: 102, gearboxOilC: 96, soc12: 88, v12: 14.2 };
        assert.strictEqual(detectAnomalies(baseT, {}, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' }).alerts.length, 0,
            'default thresholds should not alert at oil=115, cool=102, gbx=96');

        // Lower gearbox threshold to 95C -> triggers amber gbox alert at 96C with "95°C" / "203°F"
        const detGbxC = detectAnomalies(baseT, { gearboxWarnC: 95 }, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert(detGbxC.alertsByPage.thermals && detGbxC.alertsByPage.thermals.id === 'gbox' && detGbxC.alertsByPage.thermals.severity === 'amber');
        assert(detGbxC.alertsByPage.thermals.detail.indexOf('95\u00B0C') >= 0, 'expected 95°C in detail: ' + detGbxC.alertsByPage.thermals.detail);

        const detGbxF = detectAnomalies(baseT, { gearboxWarnC: 95 }, unitsMod.US_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert(detGbxF.alertsByPage.thermals.detail.indexOf('203\u00B0F') >= 0, 'expected 203°F in detail: ' + detGbxF.alertsByPage.thermals.detail);

        // Lower coolant threshold to 100C -> triggers amber coolant_temp at 102C, red at 106C
        const detCool = detectAnomalies(baseT, { coolantWarnC: 100 }, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert(detCool.alertsByPage.thermals && detCool.alertsByPage.thermals.id === 'coolant_temp' && detCool.alertsByPage.thermals.severity === 'amber');
        const detCoolRed = detectAnomalies(Object.assign({}, baseT, { coolantTempC: 106 }), { coolantWarnC: 100 }, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert.strictEqual(detCoolRed.alertsByPage.thermals.severity, 'red');

        // Lower oil threshold to 105C -> oilAlertC = 112C triggers oil_temp at 115C; raising oilWarnC to 130C suppresses alert at 128C
        const detOilLow = detectAnomalies(baseT, { oilWarnC: 105 }, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert(detOilLow.alertsByPage.thermals && detOilLow.alertsByPage.thermals.id === 'oil_temp');
        const detOilHigh = detectAnomalies(Object.assign({}, baseT, { oilTempC: 128 }), { oilWarnC: 130 }, unitsMod.METRIC_PRESET, createAlertState(), 1000, { vehicleType: 'ice' });
        assert.strictEqual(detOilHigh.alertsByPage.thermals, undefined, 'raising oilWarnC to 130C must suppress alert at 128C');

        // 2. Corner-right GBX & corner-left OIL/CL colors obey custom thresholds
        const gbxWhite = formatCornerRightMetric({ gearboxOilC: 98 }, unitsMod.METRIC_PRESET, 'gbx', 'en', resolveTempThresholds({ gearboxWarnC: 105 }));
        const gbxAmber = formatCornerRightMetric({ gearboxOilC: 98 }, unitsMod.METRIC_PRESET, 'gbx', 'en', resolveTempThresholds({ gearboxWarnC: 95 }));
        const gbxRed = formatCornerRightMetric({ gearboxOilC: 106 }, unitsMod.METRIC_PRESET, 'gbx', 'en', resolveTempThresholds({ gearboxWarnC: 95 }));
        assert.strictEqual(gbxWhite.col, '#f2f5fa');
        assert.strictEqual(gbxAmber.col, '#ffb347');
        assert.strictEqual(gbxRed.col, '#ef4444');

        // Verify corner_left renders amber vs white pixels when oilWarnC is lowered below 110C
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 8.0, isDfco: false },
            telemetry: { speedKmh: 80, rpm: 2200, oilTempC: 112, coolantTempC: 98, gearboxOilC: 90, soc12: 88, stage: 'D', program: 'D', gear: 5 },
        };
        const countWarmTop = (cv) => {
            let n = 0;
            for (let py = 0; py < 30; py++) {
                for (let px = 0; px < cv.w; px++) {
                    const o = (py * cv.w + px) * 4;
                    if (cv.d[o + 3] > 180 && cv.d[o] > 200 && (cv.d[o] - cv.d[o + 2]) > 80) n++;
                }
            }
            return n;
        };
        r.render(model, { enabled: true, oilWarnC: 118, coolantWarnC: 108 }, 1000);
        assert.strictEqual(countWarmTop(r.layers.corner_left.cv), 0, 'oil=112C stays white at oilWarnC=118');
        r.render(model, { enabled: true, oilWarnC: 110, coolantWarnC: 108 }, 1100);
        assert(countWarmTop(r.layers.corner_left.cv) > 40, 'oil=112C turns amber/warm when oilWarnC=110');
    });

    await test('Simplified Chinese (zh-CN) catalog parity, 100% CJK glyph coverage & .tgz RHMI bundles (zh_CN + zh_yue_Hans_CN)', () => {
        const i18n = require(path.join(APP_DIR, 'i18n'));
        const fontsMod = require(path.join(APP_DIR, 'lib', 'fonts'));
        const { installStockBmwFonts } = require(path.join(APP_DIR, 'bmw_font'));
        const esCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'es.json'), 'utf8'));
        const zhCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'zh-CN.json'), 'utf8'));

        // 1. Enum & ISO decoding + active-language resolution
        const zhSimple = i18n.parseHmiLanguage('CHINESISCH_SIMPLE');
        assert(zhSimple && zhSimple.valid && zhSimple.locale === 'zh-CN' && zhSimple.sdkFile === 'zh_CN' && zhSimple.appLang === 'zh-CN');
        const zhNum = i18n.parseHmiLanguage(11);
        assert(zhNum && zhNum.valid && zhNum.enumName === 'CHINESISCH_SIMPLE' && zhNum.appLang === 'zh-CN');
        const yueSimple = i18n.parseHmiLanguage('KANTONESISCH_SIMPLE');
        assert(yueSimple && yueSimple.valid && yueSimple.sdkFile === 'zh_yue_Hans_CN' && yueSimple.appLang === 'zh-CN');
        const yueNum = i18n.parseHmiLanguage(26);
        assert(yueNum && yueNum.valid && yueNum.enumName === 'KANTONESISCH_SIMPLE' && yueNum.appLang === 'zh-CN');
        const zhIso = i18n.parseHmiLanguage('zh-Hans');
        assert(zhIso && zhIso.valid && zhIso.appLang === 'zh-CN');
        const zhTw = i18n.parseHmiLanguage('zh-TW');
        assert(zhTw && zhTw.valid && zhTw.appLang === 'en');

        assert.strictEqual(i18n.normalizeActiveLang('zh-cn'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguageSetting('zh_CN'), 'zh-CN');
        assert.strictEqual(i18n.resolveLanguage('auto', zhSimple), 'zh-CN');
        assert.strictEqual(i18n.resolveLanguage('auto', yueSimple), 'zh-CN');
        assert.strictEqual(i18n.resolveLanguage('zh-CN', i18n.parseHmiLanguage('ENGLISCH__US')), 'zh-CN');
        assert.strictEqual(i18n.tr('zh-CN', 'ov.noMedia', 'No Media Playing'), zhCat.runtime['ov.noMedia']);
        assert.strictEqual(i18n.trRhmi('zh-CN', 'Enable Cluster+'), zhCat.rhmi['Enable Cluster+']);

        const diagZh = i18n.formatDiagLanguage(Object.assign({ source: 'HMIContext' }, zhSimple), 'auto', 'zh-CN');
        assert(diagZh.title.includes('显示语言') && diagZh.title.includes('简体中文'), 'DIAG_LANG title must localize to zh-CN: ' + diagZh.title);
        assert(diagZh.detail.includes('CHINESISCH_SIMPLE -> zh-CN'), 'DIAG_LANG detail must report CHINESISCH_SIMPLE: ' + diagZh.detail);

        // 2. 100% key parity with es.json & 100% glyph coverage in bundled latin_auto.pack + cjk_gothic.pack
        assert.deepStrictEqual(Object.keys(zhCat.rhmi).sort(), Object.keys(esCat.rhmi).sort(), 'zh-CN rhmi keys must match es.json');
        assert.deepStrictEqual(Object.keys(zhCat.runtime).sort(), Object.keys(esCat.runtime).sort(), 'zh-CN runtime keys must match es.json');

        installStockBmwFonts(fontsMod, {});
        const f = fontsMod.get('bold', 22);
        const qg = fontsMod.resolveGlyph(f, 63);
        const missing = [];
        ['rhmi', 'runtime'].forEach((sec) => {
            Object.keys(zhCat[sec]).forEach((k) => {
                const str = zhCat[sec][k];
                for (const ch of str) {
                    const cp = ch.codePointAt(0);
                    const rg = fontsMod.resolveGlyph(f, cp);
                    if (!rg || !rg.g || (cp !== 63 && qg && rg.g === qg.g)) {
                        missing.push(sec + '.' + k + ':' + ch + '(U+' + cp.toString(16) + ')');
                    }
                }
            });
        });
        assert.strictEqual(missing.length, 0, 'Every zh-CN glyph must resolve in bundled font packs; missing: ' + missing.slice(0, 10).join(', '));
        assert.deepStrictEqual(
            fs.readdirSync(APP_DIR).filter((fn) => /\.(ttf|otf|pack)$/i.test(fn)).sort(),
            ['cjk_gothic.pack', 'latin_auto.pack'],
            'zh-CN must reuse existing bundled font packs with zero new font files'
        );

        // 3. Built RHMI bundles & .tgz package carry zh_CN.json, zh_yue_Hans_CN.json & locales/zh-CN.json
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const distStage = path.join(ROOT, 'dist', 'cluster_metrics');
        const enStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'en_GB.json'), 'utf8'));
        const zhStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'zh_CN.json'), 'utf8'));
        const yueStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'zh_yue_Hans_CN.json'), 'utf8'));
        const enKeys = Object.keys(enStrings).sort();
        assert(enKeys.length <= 1024, 'RHMI StringId table exceeds 1024 limit: ' + enKeys.length);
        assert.deepStrictEqual(Object.keys(zhStrings).sort(), enKeys, 'zh_CN StringIds must match en_GB');
        assert.deepStrictEqual(Object.keys(yueStrings).sort(), enKeys, 'zh_yue_Hans_CN StringIds must match en_GB');
        assert.deepStrictEqual(yueStrings, zhStrings, 'zh_yue_Hans_CN must match zh_CN');

        for (let i = 0; i < enKeys.length; i++) {
            const k = enKeys[i];
            if (k.indexOf('SID_CN_DYNAMIC_') === 0 || !enStrings[k]) continue;
            if (/^-?\d+\s*px$/i.test(enStrings[k])) continue;
            if (/^Cluster\+\s+v\d+\.\d+\.\d+$/.test(enStrings[k])) {
                assert.strictEqual(zhStrings[k], enStrings[k]);
                continue;
            }
            assert(Object.prototype.hasOwnProperty.call(zhCat.rhmi, enStrings[k]),
                'Missing zh-CN rhmi translation for app.json string: ' + JSON.stringify(enStrings[k]));
            assert.strictEqual(zhStrings[k], zhCat.rhmi[enStrings[k]]);
        }

        const tgzPath = path.join(ROOT, 'dist', 'cluster_metrics@' + spec.version + '.tgz');
        const tarBuf = zlib.gunzipSync(fs.readFileSync(tgzPath));
        const entries = Object.create(null);
        let off = 0;
        while (off + 512 <= tarBuf.length) {
            const hdr = tarBuf.subarray(off, off + 512);
            if (hdr.every((b) => b === 0)) break;
            const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
            const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
            const fullName = prefix ? (prefix + '/' + rawName) : rawName;
            const sizeStr = hdr.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
            const size = sizeStr ? parseInt(sizeStr, 8) : 0;
            const typeFlag = String.fromCharCode(hdr[156] || 48);
            off += 512;
            const data = tarBuf.subarray(off, off + size);
            off += Math.ceil(size / 512) * 512;
            if (typeFlag === '0' || typeFlag === '\0') entries[fullName] = data;
        }
        assert(entries['package/rhmiData/variantGroups/Common/texts/zh_CN.json'], '.tgz must contain zh_CN.json');
        assert(entries['package/rhmiData/variantGroups/Common/texts/zh_yue_Hans_CN.json'], '.tgz must contain zh_yue_Hans_CN.json');
        assert(entries['package/javascript/locales/zh-CN.json'], '.tgz must contain javascript/locales/zh-CN.json');
        assert.deepStrictEqual(JSON.parse(entries['package/rhmiData/variantGroups/Common/texts/zh_CN.json'].toString('utf8')), zhStrings);
    });

    await test('End-to-end hu_mock.js zh-CN auto-detect, manual switcher, static dropdowns, sliders & CJK HUD/Cluster rendering', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-zh-e2e-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'on', enabled: true, language: 'auto', units: 'metric' },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        const cellWrites = {};
        const textWrites = {};
        const origCells = hu.ui.cells;
        const origText = hu.ui.text;
        hu.ui.cells = (n, row, obj) => {
            cellWrites[n + ':' + row] = Object.assign({}, obj);
            return origCells(n, row, obj);
        };
        hu.ui.text = (n, txt, row, cell) => {
            textWrites[n + (row ? (':' + row) : '')] = txt;
            return origText(n, txt, row, cell);
        };

        try {
            hu.start();
            await wait(120);
            await hu.ui.open('DIAG');
            await wait(40);

            // Auto-detect CHINESISCH_SIMPLE (11) -> live zh-CN across checkboxes, dropdowns (0 dynamic slots), sliders & DIAG_LANG
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 11);
            await wait(60);
            assert.strictEqual(textWrites.SET_ALERTSENABLED, '开启智能预警', 'CHINESISCH_SIMPLE must switch SET_ALERTSENABLED to zh-CN');
            const ddTarget = hu.ui.comp('SET_HUDMODE');
            const ddLang = hu.ui.comp('SET_LANGUAGE');
            assert.strictEqual(ddTarget.resolveCell('HeaderText'), '抬头显示模式');
            assert.strictEqual(ddTarget.resolveCell('1:ItemText'), '关闭 (原车 BMW HUD)');
            assert.strictEqual(ddLang.resolveCell('HeaderText'), '界面语言');
            assert.strictEqual(ddLang.resolveCell('3:ItemText'), '简体中文');
            assert(hu.ui.comp('SET_COLDOILC').resolveCell('0:TextDescription').indexOf('机油暖机阈值: ') === 0,
                'Slider TextDescription must localize to zh-CN: ' + hu.ui.comp('SET_COLDOILC').resolveCell('0:TextDescription'));
            assert(cellWrites['DIAG_LANG:0'] && cellWrites['DIAG_LANG:0'].Text1stRow.includes('显示语言 (自动 -> 简体中文)'),
                'DIAG_LANG must report zh-CN auto-detect: ' + JSON.stringify(cellWrites['DIAG_LANG:0']));

            // Switch iDrive to ENGLISCH__US, then manually select SET_LANGUAGE row 3 ('zh-CN')
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'ENGLISCH__US');
            await wait(50);
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Enable smart alerts');
            hu.ui.comp('SET_LANGUAGE').emit('action', { row: 3 });
            await wait(60);
            assert.strictEqual(hu.settings.get('language'), 'zh-CN');
            assert.strictEqual(textWrites.SET_ALERTSENABLED, '开启智能预警');
            assert.strictEqual(ddTarget.resolveCell('HeaderText'), '抬头显示模式');
            assert(cellWrites['DIAG_LANG:0'].Text1stRow.includes('显示语言 (手动: 简体中文)')
                && cellWrites['DIAG_LANG:0'].Text2ndRow.includes('ENGLISCH__US -> en-US'),
                'Manual zh-CN on US English car must show Chinese UI while reporting ENGLISCH__US: ' + JSON.stringify(cellWrites['DIAG_LANG:0']));
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }

        // Render & CJK preservation verification across VehicleProfile, hud_nav_renderer & OverlayRenderer
        const { detectAnomalies } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { formatEfficiencyStatus, performanceDrivePalette } = require(path.join(APP_DIR, 'overlay_renderer'));
        const {
            prepareHudText, shortAlertLabel, drawHudRoadBanner, drawHudAlertCard, drawHudAlertStandalonePill, drawHudAlertPill,
        } = require(path.join(APP_DIR, 'hud_nav_renderer'));

        assert.strictEqual(prepareHudText('延安高架路（东段）'), '延安高架路(东段)', 'prepareHudText must preserve CJK characters');
        assert.strictEqual(shortAlertLabel({ title: 'SPEED CAMERA' }, 'zh-CN'), '测速');
        assert.strictEqual(shortAlertLabel({ title: '前方道路施工' }, 'zh-CN'), '前方道路施工');

        const vp = new VehicleProfile();
        const alertSettings = { tpmsAlert: true, thermalAlert: true, electricalAlert: true, brakeAlert: true, coldRpmAlert: true };
        const sample = {
            speedKmh: 72, rpm: 0, engineTorqueNm: 0, edrivePowerKw: 12,
            oilTempC: 75, coolantTempC: 85, battTempC: 25,
            tpms: { FL: { pressureBar: 1.4, targetBar: 2.3, tempC: 35 } },
            gearboxOilC: 118, soc12: 32, v12: 11.4,
        };
        vp.evaluate(sample, alertSettings, unitsMod.METRIC_PRESET, 1000, 'zh-CN');
        const evResp = vp.evaluate(sample, alertSettings, unitsMod.METRIC_PRESET, 7000, 'zh-CN');
        assert(evResp.alerts.some((a) => a.title === '胎压严重过低'), 'TPMS critical alert must render in zh-CN');
        assert(evResp.alerts.some((a) => a.title === '变速箱温度过高'), 'Gearbox critical alert must render in zh-CN');
        assert(evResp.alerts.some((a) => a.title === '12V 蓄电池电压过低'), '12V voltage alert must render in zh-CN');

        const socState = { tpmsHist: {}, tpmsCooldown: {}, alertSince: {} };
        detectAnomalies(
            { speedKmh: 60, soc12: 30, v12: 12.7 },
            alertSettings, unitsMod.METRIC_PRESET, socState,
            1000, { lang: 'zh-CN', vehicleType: 'ice', isCold: false, brakeHeatPct: 0 }
        );
        const socOnly = detectAnomalies(
            { speedKmh: 60, soc12: 30, v12: 12.7 },
            alertSettings, unitsMod.METRIC_PRESET, socState,
            7000, { lang: 'zh-CN', vehicleType: 'ice', isCold: false, brakeHeatPct: 0 }
        );
        assert(socOnly.alerts.some((a) => a.title === '12V 蓄电池电量严重不足'), '12V SoC critical alert must distinguish SoC from voltage');

        assert.strictEqual(
            formatEfficiencyStatus({ sailing: true }, {}, { vehicleType: 'phev', isEv: true }, unitsMod.METRIC_PRESET, 'zh-CN').text,
            '滑行模式 - 空挡滑行'
        );
        assert.strictEqual(performanceDrivePalette('sport', false, false, 'zh-CN').headerText, '性能 - SPORT');

        const countPix = (cv) => {
            let n = 0;
            for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 10) n++;
            return n;
        };
        const cvRoad = new Canvas(HUD_ROAD_W, HUD_ROAD_H);
        drawHudRoadBanner(cvRoad, { road: '中山北路', exitBadge: '出口 14B' });
        assert(countPix(cvRoad) > 120, 'Chinese HUD road banner must render crisp CJK pixels');
        const cvCard = new Canvas(HUD_NAV_W, HUD_NAV_H);
        drawHudAlertCard(cvCard, { id: 'foresight:SPEED_BUMB', icon: 'bump', title: 'SPEED BUMP', severity: 'amber', dist: '200', unit: 'm' }, { lang: 'zh-CN' });
        assert(countPix(cvCard) > 100, 'Chinese HUD alert card must draw pixels');
        const cvPill = new Canvas(HUD_NAV_W, HUD_NAV_H);
        drawHudAlertStandalonePill(cvPill, { icon: 'traffic', severity: 'amber', dist: '500', unit: 'm', traffic: { lengthDist: '1.2', lengthUnit: 'km', delayText: '+5 min' } }, { lang: 'zh-CN' });
        assert(countPix(cvPill) > 60, 'Chinese HUD traffic pill must draw pixels');
        const cvRoadPill = new Canvas(220, 44);
        drawHudAlertPill(cvRoadPill, { icon: 'camera', title: 'SPEED CAMERA', severity: 'amber', dist: '300', unit: 'm' }, 10, 4, { lang: 'zh-CN' });
        assert(countPix(cvRoadPill) > 30, 'Chinese inline HUD alert pill must draw pixels');

        // OverlayRenderer paints all 10 right-wing widgets + outer layers in zh-CN
        const r = new OverlayRenderer({ allowPanel: true });
        const baseTel = {
            speedKmh: 84, rpm: 2400, hvKw: 12.5, soc: 64, stage: 'D', program: 'D', gear: 4, driveMode: 'sport',
            oilTempC: 92, coolantTempC: 88, gearboxOilC: 76, battTempC: 28, iatC: 24, cabinTempC: 21.5, ambientC: 19,
            v12: 12.6, soc12: 88, hvVolts: 372, erangeKm: 28, frangeKm: 410, tripDistKm: 42.3,
            bcResetLabel: 'SINCE CHARGE', bcEdriveKm: 18.2, bcCoastingKm: 4.1, bcAvgSpeedKmh: 58,
            tpms: {
                FL: { pressureBar: 2.3, targetBar: 2.3, tempC: 31 },
                FR: { pressureBar: 2.3, targetBar: 2.3, tempC: 31 },
                RL: { pressureBar: 2.4, targetBar: 2.4, tempC: 30 },
                RR: { pressureBar: 2.4, targetBar: 2.4, tempC: 30 },
            },
            gearbox: { gear: 4, clutchState: 'locked', shaftRpm: 2400, inputTorqueNm: 310, lastShift: { from: 3, to: 4, durationMs: 180 } },
            charging: { active: false, connected: false },
            media: { active: true, playing: true, source: 'FM Radio', title: '夜曲', artist: '周杰伦', bcStep: 0 },
        };
        const pages = ['media', 'efficiency', 'performance', 'health', 'trip', 'charging', 'tpms', 'thermals', 'electrical', 'brakes'];
        for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            const tel = Object.assign({}, baseTel, {
                charging: p === 'charging' ? { active: true, connected: true, plugLocked: true, remainText: '1h 15m', finishTimeText: '20:30', currentAmps: 16 } : baseTel.charging,
                media: Object.assign({}, baseTel.media, { bcStep: i }),
            });
            const alertObj = (p === 'tpms' || p === 'thermals' || p === 'electrical' || p === 'brakes') ? evResp.alerts[0] : null;
            r.render({
                lang: 'zh-CN',
                units: unitsMod.METRIC_PRESET,
                profile: {
                    vehicleType: 'phev', engineOn: p !== 'efficiency', mode: p === 'efficiency' ? 'ev_drive' : 'hybrid',
                    isEv: p === 'efficiency', isCold: false, coldCeilingRpm: null, alert: alertObj, alerts: alertObj ? [alertObj] : [],
                },
                efficiency: { evKmPerKwh: 6.4, fuelLPer100km: 7.2, isDfco: false },
                telemetry: tel,
            }, {
                enabled: true, displayTarget: 'both', clusterSlotMode: 'panel_only', clusterWidget: p,
                widgetOrder: pages.join(','), belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
                gearDisplay: 'bottom', cornerLeft: 'oil_gbx', cornerRight: 'v12_pct',
                cabinTemp: true, hvGaugeSoc: true, brakeBar: 'bar_num',
                hudLine1: 'efficiency_gear', hudLine2: 'temps', hudLine3: 'soc12',
            }, 2000 + i * 200);
            assert(r.layers.right_widget && countPix(r.layers.right_widget.cv) > 80, 'zh-CN right_widget ' + p + ' must draw non-zero pixels');
            assert(r.layers.hud_main && countPix(r.layers.hud_main.cv) > 40, 'zh-CN hud_main must draw non-zero pixels');
            assert(r.layers.corner_left && countPix(r.layers.corner_left.cv) > 40, 'zh-CN corner_left must draw non-zero pixels');
            assert(r.layers.corner_right && countPix(r.layers.corner_right.cv) > 40, 'zh-CN corner_right must draw non-zero pixels');
            assert(r.layers.cabin_temp && countPix(r.layers.cabin_temp.cv) > 40, 'zh-CN cabin_temp must draw non-zero pixels');
        }
    });

    /* 63. 1px gearDigitX adjustment: safe default 1461 + explicit 1px calibration + first-time warning modal */
    await test('Gear digit defaults safely to 1461 px, supports 1px gearDigitX adjustment, and gates CID UI behind first-time warning modal', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const gdSet = appSpec.settings.find((x) => x.key === 'gearDigitX');
        assert(gdSet && gdSet.default === 1461 && gdSet.steps.length === 35 && gdSet.steps[0] === 1429 && gdSet.steps[1] === 1430,
            'gearDigitX must use 1px steps from 1429 to 1463 with default 1461');
        assert(!appSpec.settings.some((x) => x.key === 'gaugeCalGrid'), 'gaugeCalGrid must be removed from settings');

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 0, rpm: 0, hvKw: 0, soc: 70, soc12: 86, cabinTempC: 22, oilTempC: 50, coolantTempC: 72, stage: 'D', program: 'D', gear: 1 },
        };
        // Default 1461 never drifts below 1461 on general clusterNudgeX=-12
        r.render(model, { enabled: true, gearDisplay: 'next_to_d', gearDigitX: 1461, clusterNudgeX: -12 }, 1000);
        assert.strictEqual(r.layers.gear_d.rect.x, 1461, 'default gearDigitX=1461 must never drift left on clusterNudgeX=-12');
        // Explicit 1px gearDigitX adjustment moves smoothly by 1px
        r.render(model, { enabled: true, gearDisplay: 'next_to_d', gearDigitX: 1445, clusterNudgeX: 0 }, 1500);
        assert.strictEqual(r.layers.gear_d.rect.x, 1445, 'explicit gearDigitX=1445 must position gear_d at x=1445');
        r.render(model, { enabled: true, gearDisplay: 'next_to_d', gearDigitX: 1444, clusterNudgeX: 0 }, 2000);
        assert.strictEqual(r.layers.gear_d.rect.x, 1444, '1px step from 1445 to 1444 must shift by exactly 1px');

        // First-time warning modal in CID UI gates slider until confirmed
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: { system: 'us', tempUnit: 'F', pressUnit: 'psi' }, profile: { vehicleType: 'phev', alerts: [] } }),
        });
        cid.openView('cluster');
        cid.setClusterSub('style');
        cid.renderToSurface(cid._rec);
        assert.strictEqual(cid._isGearDigitUnlocked(), false, 'Gear digit slider must be locked until warning confirmed');
        assert(!cid.hits.some((h) => h.slider && h.slider.key === 'gearDigitX'), 'Locked state must not expose gearDigitX slider yet');
        cid.openGearDigitWarning('en');
        cid.renderToSurface(cid._rec);
        assert(cid.confirmModal && cid.confirmModal.dontShowAgain === true, 'Warning modal must be open with dontShowAgain option');
        const confirmHit = cid.hits.find((h) => h.overlay && h.selected && typeof h.action === 'function');
        assert(confirmHit, 'Confirm button hit must exist inside warning modal');
        confirmHit.action();
        assert.strictEqual(cid.confirmModal, null, 'Confirming warning must close modal');
        assert.strictEqual(vals.gearDigitWarnAck, true, 'Confirming with dontShowAgain checked must persist gearDigitWarnAck=true');
        assert.strictEqual(cid._isGearDigitUnlocked(), true, 'Gear digit slider must unlock after confirmation');
        cid.renderToSurface(cid._rec);
        const gearSliderHit = cid.hits.find((h) => h.slider && h.slider.key === 'gearDigitX');
        assert(gearSliderHit && gearSliderHit.slider.step === 1 && gearSliderHit.slider.min === 1429 && gearSliderHit.slider.max === 1463,
            'Unlocked gearDigitX slider must have 1px step across 1429..1463');
    });

    /* 64. BC widget cycling from empty 'off' page to Media uploads pixels BEFORE visible=true (zero stale-page flash) */
    await test('BC cycling from empty off page to Media uploads fresh pixels before setting visible=true (including under backpressure)', () => {
        const ops = [];
        const mockSock = new EventEmitter();
        let nextId = 1;
        const fakeLayers = new Map();
        const fakeCr = {
            ready: true,
            targets: 'panel hud',
            sock: mockSock,
            layers: fakeLayers,
            blocked: false,
            image(opts) {
                const ref = nextId++;
                fakeLayers.set(ref, { whole: false, dirty: [], opts: Object.assign({}, opts) });
                ops.push({ op: 'image', ref, visible: opts.visible });
                return ref;
            },
            set(ref, patch) {
                ops.push({ op: 'set', ref, patch: Object.assign({}, patch) });
            },
            pixels(ref, rects) {
                const l = fakeLayers.get(ref);
                if (this.blocked && l) {
                    l.whole = true;
                } else if (l) {
                    l.whole = false;
                    l.dirty = [];
                }
                ops.push({ op: 'pixels', ref, whole: !rects, blocked: this.blocked });
            },
            close() {},
        };

        const r = new OverlayRenderer({ allowPanel: true });
        r.cr = fakeCr;
        const baseSettings = {
            enabled: true,
            displayTarget: 'cluster',
            widgetOrder: 'media,efficiency,performance,health',
            widgetMedia: true,
            widgetEfficiency: true,
            widgetPerformance: true,
            widgetHealth: true,
        };
        const mkModel = (bcStep) => ({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 60, rpm: 0, hvKw: 10, soc: 70, soc12: 88, v12: 14.2,
                cabinTempC: 22, oilTempC: 60, coolantTempC: 75, stage: 'D', program: 'D', gear: 4,
                media: { active: true, playing: true, title: 'Midnight City', artist: 'M83', coverRev: 1, elapsedSec: 30, totalSec: 200, remainSec: 170, frac: 0.15, bcStep },
            },
        });

        // 1. Start on health (step 3)
        r.render(mkModel(3), baseSettings, 1000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'health');
        const rwRef = r.layers.right_widget.ref;
        assert.strictEqual(r.layers.right_widget.visible, true);

        // 2. Cycle to empty 'off' page (step 4) -> right_widget hidden
        r.render(mkModel(4), baseSettings, 1500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.layers.right_widget.visible, false);

        // 3. Cycle from empty 'off' page to first 'media' page (step 5) -> pixels MUST upload BEFORE visible=true!
        ops.length = 0;
        r.render(mkModel(5), baseSettings, 2000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        const rwOps = ops.filter((e) => e.ref === rwRef);
        const pxIdx = rwOps.findIndex((e) => e.op === 'pixels');
        const visIdx = rwOps.findIndex((e) => e.op === 'set' && e.patch.visible === true);
        assert(pxIdx >= 0 && visIdx >= 0, 'right_widget must upload pixels and become visible on off->media');
        assert(pxIdx < visIdx, 'pixels must be written strictly BEFORE set(visible:true) to prevent stale-page flash, got ' + JSON.stringify(rwOps));

        // 4. Repeat health -> off -> media under socket backpressure: visible=true must wait until drain flushes Media frame
        r.render(mkModel(8), baseSettings, 2500); // health (GPU now holds health)
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'health');
        r.render(mkModel(9), baseSettings, 3000); // off
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.layers.right_widget.visible, false);
        ops.length = 0;
        fakeCr.blocked = true;
        r.render(mkModel(10), baseSettings, 3500); // media while blocked -> pixels queued, stay hidden!
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.layers.right_widget.visible, false, 'right_widget must stay hidden while Media pixels are still queued on blocked socket');
        // Simulate ClusterRender drain flushing queued frame then firing drain
        fakeCr.blocked = false;
        fakeLayers.get(rwRef).whole = false;
        mockSock.emit('drain');
        assert.strictEqual(r.layers.right_widget.visible, true, 'right_widget must become visible immediately after drain flushes Media frame');
    });

    /* 65. Max regen & light cruise EV efficiency hit full per-unit BMW scales (20.0 mi/kWh, 0.0 kWh/100km, 0 Wh/mi) */
    await test('EV efficiency hits full per-unit BMW max/min ranges during regen, light cruise & heavy accel', () => {
        const eff = new EfficiencyTracker();
        // 1. Max regen while moving: mi/kWh hits 20.0 (not 11.8!), kWh/100km hits 0.0, Wh/mi hits 0
        const regen = eff.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: -28.0 }, 200000);
        assert.strictEqual(regen.isEvRegen, true, 'negative hvKw while moving must flag isEvRegen');
        assert.strictEqual(unitsMod.formatEvEff(regen.evKmPerKwh, { evEffUnit: 'mi_kwh' }, regen.isEvRegen).value, '20.0',
            'max regen in mi/kWh must reach stock 20.0 (never capped at 11.8)');
        assert.strictEqual(unitsMod.formatEvEff(regen.evKmPerKwh, { evEffUnit: 'kwh_100km' }, regen.isEvRegen).value, '0.0',
            'max regen in kWh/100km must drop to 0.0');
        assert.strictEqual(unitsMod.formatEvEff(regen.evKmPerKwh, { evEffUnit: 'wh_mi' }, regen.isEvRegen).value, '0',
            'max regen in Wh/mi must drop to 0');
        assert.strictEqual(unitsMod.formatEvEff(regen.evKmPerKwh, { evEffUnit: 'km_kwh' }, regen.isEvRegen).value, '30.0',
            'max regen in km/kWh must reach 30.0');

        // 2. Light highway cruise (100 km/h @ 4.0 kW = 25 km/kWh = 15.5 mi/kWh = 4.0 kWh/100km = 64 Wh/mi)
        const light = eff.update({ speedKmh: 100, rpm: 0, engineOn: false, hvKw: 4.0 }, 201000);
        assert.strictEqual(light.isEvRegen, false);
        assert.strictEqual(unitsMod.formatEvEff(light.evKmPerKwh, { evEffUnit: 'mi_kwh' }, light.isEvRegen).value, '15.5');
        assert.strictEqual(unitsMod.formatEvEff(light.evKmPerKwh, { evEffUnit: 'kwh_100km' }, light.isEvRegen).value, '4.0');
        assert.strictEqual(unitsMod.formatEvEff(light.evKmPerKwh, { evEffUnit: 'wh_mi' }, light.isEvRegen).value, '64');

        // 3. Very gentle downhill (100 km/h @ 2.0 kW = 50 km/kWh -> 20.0 mi/kWh cap, 2.0 kWh/100km, 32 Wh/mi)
        const gentle = eff.update({ speedKmh: 100, rpm: 0, engineOn: false, hvKw: 2.0 }, 202000);
        assert.strictEqual(unitsMod.formatEvEff(gentle.evKmPerKwh, { evEffUnit: 'mi_kwh' }, gentle.isEvRegen).value, '20.0');
        assert.strictEqual(unitsMod.formatEvEff(gentle.evKmPerKwh, { evEffUnit: 'kwh_100km' }, gentle.isEvRegen).value, '2.0');
        assert.strictEqual(unitsMod.formatEvEff(gentle.evKmPerKwh, { evEffUnit: 'wh_mi' }, gentle.isEvRegen).value, '32');

        // 4. Heavy low-speed acceleration hits lower mi/kWh and upper kWh/100km & Wh/mi bounds cleanly
        const hard = eff.update({ speedKmh: 8, rpm: 0, engineOn: false, hvKw: 50.0 }, 203000);
        assert.strictEqual(unitsMod.formatEvEff(hard.evKmPerKwh, { evEffUnit: 'mi_kwh' }, hard.isEvRegen).value, '0.1');
        assert.strictEqual(unitsMod.formatEvEff(hard.evKmPerKwh, { evEffUnit: 'kwh_100km' }, hard.isEvRegen).value, '99.9');
        assert.strictEqual(unitsMod.formatEvEff(hard.evKmPerKwh, { evEffUnit: 'wh_mi' }, hard.isEvRegen).value, '1999');

        // 5. OverlayRenderer hero readout & Efficiency widget both show 20.0 mi/kWh during max regen
        const r = new OverlayRenderer({ allowPanel: true });
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_regen', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: regen,
            telemetry: { speedKmh: 72, rpm: 0, hvKw: -28.0, soc: 70, soc12: 88, stage: 'D', program: 'D', gear: 4 },
        }, { enabled: true, widgetEfficiency: true, widgetMedia: false }, 204000);
        assert.strictEqual(r.lastSummary.hero.value, '20.0');
        assert.strictEqual(r.lastSummary.hero.unit, 'mi/kWh');
    });

    /* 66. Stock BMW 6x6 equalizer default cover art, drive-mode accent & crisp unblurred album backdrop */
    await test('Stock BMW 6x6 equalizer default cover art, drive-mode accent & crisp unblurred album backdrop', () => {
        const { OverlayRenderer: PlaceRenderer, RIGHT_WIDGET_BASE: PL_BASE } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { buildStockDefaultCover, buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const { Canvas: PLCanvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
        const pr = new PlaceRenderer({ log: () => {} });
        const checkNeutralPlaceholder = (media, label) => {
            const cv = new PLCanvas(PL_BASE.w, PL_BASE.h);
            pr._paintRightMedia(cv, media, null, 1244, 88, { lang: 'en', showAlbum: false, driveMode: 'comfort' });
            let bluePx = 0;
            let neutralTilePx = 0;
            let eqLitPx = 0;
            // Inspect placeholder tile + surrounding wing area (x=70..370, y=30..310)
            for (let y = 30; y <= 310; y++) {
                for (let x = 70; x <= 370; x++) {
                    const o = (y * cv.w + x) * 4;
                    const rr = cv.d[o], gg = cv.d[o + 1], bb = cv.d[o + 2], aa = cv.d[o + 3];
                    if (aa < 8) continue;
                    if ((bb - rr) > 22) bluePx++;
                    if (x >= 134 && x <= 306 && y >= 100 && y <= 272 && aa > 200) {
                        if (rr >= 20 && rr <= 44 && Math.abs(bb - rr) <= 12) neutralTilePx++;
                        if (rr >= 110 && gg >= 115 && bb >= 120 && Math.abs(bb - rr) <= 22) eqLitPx++;
                    }
                }
            }
            assert.strictEqual(bluePx, 0, label + ': comfort placeholder cover art must have zero blue-tinted pixels (got ' + bluePx + ')');
            assert(neutralTilePx >= 15000, label + ': placeholder tile must render dark neutral graphite fill (got ' + neutralTilePx + ')');
            assert(eqLitPx >= 1400, label + ': placeholder 6x6 equalizer must render crisp neutral silver bars (got ' + eqLitPx + ')');
        };
        checkNeutralPlaceholder({
            active: true, playing: true, source: 'Bluetooth', title: 'Track Without Art', artist: 'Artist',
            elapsedSec: 30, totalSec: 180, remainSec: 150, frac: 0.167, cover: null,
        }, 'active-no-cover');
        checkNeutralPlaceholder(null, 'standby-no-media');

        // Verify 6x6 equalizer grid centering & drive-mode accents (eco cyan, sport red)
        const defEco = buildStockDefaultCover('eco', true);
        const defSport = buildStockDefaultCover('sport', true);
        assert.strictEqual(defEco.w, 176);
        assert.strictEqual(defEco.h, 176);
        assert(defEco.bg && defEco.bgW === 256, 'default cover must also generate matching equalizer wing backdrop');
        // Hero column 1 at cell (1,1) -> x = 24 + 22 = 46..64, y = 46..64
        const ecoOff = (54 * 176 + 54) * 4;
        assert(defEco.d[ecoOff + 2] > defEco.d[ecoOff] + 80, 'eco default cover hero column must be BMW cyan');
        const sportOff = (54 * 176 + 54) * 4;
        assert(defSport.d[sportOff] > defSport.d[sportOff + 2] + 80, 'sport default cover hero column must be BMW red');
        // Equal 24px outer margins around centered 128x128 grid (pixels at x=10 & x=165 must be background graphite)
        const leftMarginOff = (88 * 176 + 10) * 4;
        const rightMarginOff = (88 * 176 + 165) * 4;
        assert(defEco.d[leftMarginOff] < 45 && defEco.d[rightMarginOff] < 45, 'equalizer grid must have symmetric outer margins');

        // Verify crisp unblurred backdrop preserves sharp vertical luminance step (no 3x3 blur smear)
        const stepW = 256;
        const stepBg = Buffer.alloc(stepW * stepW * 3);
        const stepD = Buffer.alloc(176 * 176 * 4, 255);
        for (let y = 0; y < stepW; y++) {
            for (let x = 0; x < stepW; x++) {
                const v = x < 128 ? 20 : 240;
                const o = (y * stepW + x) * 3;
                stepBg[o] = v; stepBg[o + 1] = v; stepBg[o + 2] = v;
            }
        }
        const sharpCover = { w: 176, h: 176, d: stepD, bg: stepBg, bgW: stepW, bgH: stepW };
        const bd = buildStockBackdrop(sharpCover, PL_BASE.w, PL_BASE.h, { ox: 1244, oy: 88, noVignette: true });
        // Boundary sits at world x=1552 -> local x = 1552 - 1244 = 308, local y = 240 (world y=328, cleanly inside wing)
        const lOff = (240 * PL_BASE.w + 305) * 4;
        const rOff = (240 * PL_BASE.w + 311) * 4;
        assert(bd[rOff] - bd[lOff] >= 120, 'crisp unblurred backdrop must preserve sharp edge transition within 6px (got ' + (bd[rOff] - bd[lOff]) + ')');
    });

    /* 67. Per-display modes (clusterSlotMode='off', hudMode='off'), alertsEnabled master switch & strict zero-demand gating */
    await test('Per-display modes, alertsEnabled master switch & strict signal-demand shutdown', () => {
        const { resolveDisplayModes, migrateLegacyDisplayModes } = require(path.join(APP_DIR, 'lib', 'modes'));

        // 1. Direct per-surface modes + legacy compatibility
        assert.deepStrictEqual(resolveDisplayModes({ clusterSlotMode: 'off', hudMode: 'off' }), {
            clusterMode: 'off', hudMode: 'off', hudAvailable: true, forceHud: false, alertsEnabled: true,
            wantCluster: false, wantPanel: false, wantMap: false, wantHud: false, anyDisplayOn: false,
        });
        assert.strictEqual(resolveDisplayModes({ clusterSlotMode: 'map_only', hudMode: 'on' }).wantMap, true);
        assert.strictEqual(resolveDisplayModes({ clusterSlotMode: 'map_only', hudMode: 'on' }).wantPanel, false);
        assert.strictEqual(resolveDisplayModes({ enabled: false }).anyDisplayOn, false);
        assert.strictEqual(resolveDisplayModes({ displayTarget: 'cluster' }).wantHud, false);
        assert.strictEqual(resolveDisplayModes({ displayTarget: 'hud' }).wantCluster, false);
        assert.strictEqual(resolveDisplayModes({ alertsEnabled: false, alertTires: true }).alertsEnabled, false);

        // 2. Legacy settings.json migration preserves user state cleanly
        const mkFakeSettings = (vals) => {
            const o = { values: Object.assign({}, vals), saved: 0, _save() { this.saved++; } };
            return o;
        };
        const mig1 = mkFakeSettings({ enabled: false, displayTarget: 'both', clusterSlotMode: 'panel_only' });
        assert.strictEqual(migrateLegacyDisplayModes(mig1), true);
        assert.strictEqual(mig1.values.clusterSlotMode, 'off');
        assert.strictEqual(mig1.values.hudMode, 'off');
        assert.strictEqual('enabled' in mig1.values, false);
        assert.strictEqual('displayTarget' in mig1.values, false);

        const mig2 = mkFakeSettings({ enabled: true, displayTarget: 'cluster', smartAlerts: false });
        migrateLegacyDisplayModes(mig2);
        assert.strictEqual(mig2.values.clusterSlotMode, 'panel_only');
        assert.strictEqual(mig2.values.hudMode, 'off');
        assert.strictEqual(mig2.values.alertsEnabled, false);

        const mig3 = mkFakeSettings({ enabled: true, displayTarget: 'hud' });
        migrateLegacyDisplayModes(mig3);
        assert.strictEqual(mig3.values.clusterSlotMode, 'off');
        assert.strictEqual(mig3.values.hudMode, 'on');

        // 3. SignalHub zero-demand when clusterSlotMode='off' & hudMode='off' (and granular drop when features disabled)
        const fakeHub = new SignalHub({ settings: { values: {}, get: () => undefined }, log: { info: () => {}, warn: () => {}, debug: () => {} } }, { noDiag: true });
        const dOff = fakeHub.syncDemand({ clusterSlotMode: 'off', hudMode: 'off', alertsEnabled: true }, { diagVisible: false });
        assert.strictEqual(dOff.anyActive, false);
        assert.strictEqual(dOff.tpms, false);
        assert.strictEqual(dOff.media, false);
        assert.strictEqual(dOff.nav, false);
        assert.strictEqual(dOff.climate, false);
        assert.strictEqual(dOff.hvUds, false);
        assert.strictEqual(dOff.brakeUds, false);
        assert.strictEqual(dOff.v12Uds, false);
        assert.strictEqual(dOff.gbxUds, false);
        assert.strictEqual(dOff.fuelUds, false);

        // When only Map-Only is on with alerts muted and left/right heavy sensors off, heavy UDS/TPMS/Media/Nav stay off!
        const dMin = fakeHub.syncDemand({
            clusterSlotMode: 'map_only', hudMode: 'off', alertsEnabled: false,
            mapLeftDisplay: 'oil_cool', mapRightDisplay: 'off', mapRightBrake: 'off',
            widgetMedia: true, widgetHealth: true, widgetPerformance: true, widgetEfficiency: true,
        }, { diagVisible: false });
        assert.strictEqual(dMin.anyActive, true);
        assert.strictEqual(dMin.media, false, 'map_only must not monitor media');
        assert.strictEqual(dMin.tpms, false, 'map_only + alertsEnabled=false must not poll TPMS');
        assert.strictEqual(dMin.nav, false, 'hudMode=off must not monitor HUD nav');
        assert.strictEqual(dMin.hvUds, false, 'map_only with oil_cool & alerts muted must not poll HV UDS');
        assert.strictEqual(dMin.brakeUds, false, 'map_only with mapRightBrake=off & alerts muted must not poll brake UDS');
        const dMapRich = fakeHub.syncDemand({
            clusterSlotMode: 'map_only', hudMode: 'off', alertsEnabled: false,
            mapLeftDisplay: 'eff_power', mapRightDisplay: 'cabin', mapRightBrake: 'bar_num',
        }, { diagVisible: false });
        assert.strictEqual(dMapRich.hvUds, true, 'mapLeftDisplay=eff_power must request HV UDS');
        assert.strictEqual(dMapRich.climate, true, 'mapRightDisplay=cabin must request cabin climate');
        assert.strictEqual(dMapRich.brakeUds, true, 'mapRightBrake=bar_num must request brake UDS');

        // 4. VehicleProfile & OverlayRenderer respect alertsEnabled=false while preserving individual alert flags
        const vp = new VehicleProfile();
        const hotTel = {
            speedKmh: 80, rpm: 2400, oilTempC: 132, coolantTempC: 118, gearboxOilC: 116,
            tpms: { FL: { pressureBar: 1.4, targetBar: 2.4, tempC: 28 } },
        };
        const pOn = vp.evaluate(hotTel, { alertsEnabled: true, alertTires: true, alertThermals: true }, unitsMod.US_PRESET, 1000, 'en');
        assert(pOn.alerts.length >= 2, 'alertsEnabled=true must emit active tire + thermal alerts');
        const pOff = vp.evaluate(hotTel, { alertsEnabled: false, alertTires: true, alertThermals: true }, unitsMod.US_PRESET, 2000, 'en');
        assert.strictEqual(pOff.alerts.length, 0, 'alertsEnabled=false must suppress all alerts without altering individual category toggles');

        // OverlayRenderer hides both cluster & HUD when clusterSlotMode='off' & hudMode='off'
        const r = new OverlayRenderer({ allowPanel: true });
        r.render({
            units: unitsMod.US_PRESET, profile: pOn, efficiency: {},
            telemetry: { speedKmh: 60, rpm: 1500, stage: 'D', program: 'D', gear: 4 },
        }, { clusterSlotMode: 'off', hudMode: 'off' }, 3000);
        assert.strictEqual(r.lastSummary.panelAllowed, false);
        assert.strictEqual(r.lastSummary.showHud, false);
    });

    await test('Stock-BMW mgu-render/1 CID UI (Home Hub, cascading drawers, credits popup, touch, CCU & neutral palette)', async () => {
        const net = require('net');
        const { Settings } = require(path.join(KIT_DIR, 'runtime', 'mgu'));
        const { M, X, E, CAPS } = require(path.join(APP_DIR, 'lib', 'mgu_render'));
        const { CidUi, W, H, OPEN_SOURCE_CREDITS } = require(path.join(APP_DIR, 'cid_ui'));
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cid-ui-sock-'));
        const sockPath = path.join(sockDir, 'mgu-render.sock');
        const received = [];
        let serverConn = null;

        function sendMsg(sock, type, payload) {
            const len = payload ? payload.length : 0;
            const b = Buffer.alloc(8 + len);
            b.writeUInt32LE(type >>> 0, 0);
            b.writeUInt32LE(len >>> 0, 4);
            if (len) payload.copy(b, 8);
            sock.write(b);
        }

        const server = net.createServer((c) => {
            serverConn = c;
            let chunks = [];
            let total = 0;
            let hdr = null;
            const consume = (n) => {
                const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
                const out = full.slice(0, n);
                const rest = full.slice(n);
                chunks = rest.length ? [rest] : [];
                total = rest.length;
                return out;
            };
            c.on('data', (chunk) => {
                chunks.push(chunk);
                total += chunk.length;
                while (true) {
                    if (!hdr) {
                        if (total < 8) break;
                        const hb = consume(8);
                        hdr = { type: hb.readUInt32LE(0), len: hb.readUInt32LE(4) };
                    }
                    if (total < hdr.len) break;
                    const type = hdr.type;
                    const len = hdr.len;
                    const p = consume(len);
                    hdr = null;
                    received.push({ type, len, p: len <= 256 ? p : p.slice(0, 64) });
                    if (type === M.HELLO) {
                        // Send X_READY (52 bytes) offering layer-only mode with real iDrive 7 appArea (108,82,1790,638)
                        const xr = Buffer.alloc(52);
                        xr.writeUInt32LE(1, 0); // version
                        xr.writeUInt32LE(1, 4); // modes: layer
                        xr.writeUInt32LE(CAPS.touch | CAPS.controller, 8);
                        xr.writeInt32LE(108, 28); xr.writeInt32LE(82, 32);
                        xr.writeInt32LE(1790, 36); xr.writeInt32LE(638, 40);
                        xr.writeUInt32LE(2048, 44);
                        xr.writeUInt32LE(60000, 48);
                        sendMsg(c, X.READY, xr);

                        const rd = Buffer.alloc(16);
                        rd.writeUInt32LE(4, 0);
                        rd.writeUInt32LE(1920, 4);
                        rd.writeUInt32LE(720, 8);
                        rd.writeUInt32LE(1, 12);
                        sendMsg(c, E.READY, rd);
                    } else if (type === M.FRAME || (type === M.SHOW && p.length >= 4 && p.readUInt32LE(0) === 1)) {
                        const tk = Buffer.alloc(8);
                        tk.writeUInt32LE(received.length, 0);
                        tk.writeUInt32LE(Date.now() & 0xffff, 4);
                        sendMsg(c, E.TICK, tk);
                    }
                }
            });
        });

        await new Promise((resolve) => server.listen(sockPath, resolve));

        const settings = new Settings(spec.settings, null, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }, { memoryOnly: true });
        let diagState = false;
        let calActive = false;
        let lastMode = null;
        const cid = new CidUi({
            settings,
            spec,
            socket: sockPath,
            version: spec.version,
            getModel: () => ({
                telemetry: { driveMode: 'comfort', demo: false, charging: { active: false }, probeRemainingSec: 0 },
                units: { system: 'us', tempUnit: 'F' },
                profile: { vehicleType: 'phev', mode: 'ev', alerts: [] },
            }),
            getLang: () => 'en',
            getDiagGroups: () => [{ title: 'System & Display', rows: [{ title: 'Renderer', detail: 'Connected' }] }],
            actions: {
                hasEmbedHost: true,
                onModeChange: (m) => { lastMode = m; },
                onDiagVisible: (on) => { diagState = on; },
                setCalActive: (on) => { calActive = on; },
            },
        });

        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const sendTouch = (phaseNum, x, y) => {
            const p = Buffer.alloc(12);
            p.writeUInt32LE(phaseNum, 0);
            p.writeFloatLE(x, 4);
            p.writeFloatLE(y, 8);
            sendMsg(serverConn, E.TOUCH, p);
        };
        const tap = async (x, y) => {
            sendTouch(1, x, y);
            await wait(10);
            sendTouch(3, x, y);
            await wait(25);
        };
        const sendCcu = (knob, press, tilt) => {
            const p = Buffer.alloc(5);
            p[0] = 1;
            p.writeUInt16BE(knob & 0xffff, 1);
            p[3] = press;
            p[4] = tilt;
            sendMsg(serverConn, X.CCU, p);
        };

        try {
            cid.start();
            await wait(120);
            assert(received.some((m) => m.type === M.HELLO && m.p.toString('utf8').includes('proto=mgu-render/1')), 'Must send mgu-render/1 HELLO');
            assert(received.some((m) => m.type === X.MODE && m.p.readUInt32LE(0) === 1), 'Must select layer mode when embed not offered');
            assert.strictEqual(lastMode, 'layer', 'onModeChange must report layer mode');
            // Must expand layer mode width edge-to-edge (1920 - 108 = 1812) at exact scale=1, ox=0, oy=0 (no white/blue edge bars!)
            const placeMsg = received.find((m) => m.type === M.PLACE);
            assert(placeMsg, 'Must send PLACE');
            assert.strictEqual(placeMsg.p.readInt32LE(0), 108);
            assert.strictEqual(placeMsg.p.readInt32LE(4), 82);
            assert.strictEqual(placeMsg.p.readInt32LE(8), 1812, 'Layer mode must cover right edge (1920-108=1812) so no white RHMI scrollbar peeks out');
            assert.strictEqual(placeMsg.p.readInt32LE(12), 638, 'Layer mode must cover full height (720-82=638) so no bottom blue bar peeks out');
            assert.strictEqual(placeMsg.p.readFloatLE(16), 1, 'Must render at exact 1:1 native scale (no letterbox)');
            assert.strictEqual(placeMsg.p.readFloatLE(20), 0, 'ox must be 0');
            assert.strictEqual(placeMsg.p.readFloatLE(24), 0, 'oy must be 0');
            assert(received.some((m) => m.type === M.FPS && m.p.readUInt32LE(0) === 60), 'Must request 60 FPS VSync pacing');
            // Zero-canvas GPU architecture: no 4.54 MB pixmap/Canvas allocated while driving/idle!
            assert.strictEqual(cid.canvas, null, 'CID UI must NOT allocate a 4.54 MB software Canvas in live GPU mode');
            assert(!received.some((m) => m.type === X.PIXMAP || m.type === X.PIXELS), 'CID UI must use native GPU draw ops instead of X_PIXMAP/X_PIXELS');
            assert(!received.some((m) => m.type === M.ATLAS || m.type === M.FRAME), 'CID UI must defer atlas/frame upload until settings is opened (0 MB idle overhead)');
            // Autostart safety: hostVisible starts false -> must NOT show or grab controller!
            assert.strictEqual(cid.isActive(), false, 'CID UI must stay hidden while host is not visible');
            assert(!received.some((m) => m.type === M.SHOW && m.p.readUInt32LE(0) === 1), 'Must NOT show before setHostVisible(true)');

            // Show CID UI (user opens Cluster+ in BMW Apps)
            cid.setHostVisible(true);
            await wait(120);
            assert.strictEqual(cid.isActive(), true, 'CID UI must activate on setHostVisible(true)');
            const atlasIdx = received.findIndex((m) => m.type === M.ATLAS);
            const frameIdx = received.findIndex((m) => m.type === M.FRAME);
            const showIdx = received.findIndex((m) => m.type === M.SHOW && m.p.readUInt32LE(0) === 1);
            assert(atlasIdx >= 0 && frameIdx > atlasIdx && showIdx > frameIdx,
                'Must upload M_ATLAS then compact M_FRAME strictly before M_SHOW(1)');
            assert(received[frameIdx].len > 200 && received[frameIdx].len < 40000,
                'GPU vector Home frame must be compact (<40 KB, got ' + received[frameIdx].len + ' B)');
            assert(received.some((m) => m.type === M.CLAIM && m.p.readUInt32LE(0) === 1), 'Must claim logical touch area when shown');
            assert(received.some((m) => m.type === X.GRAB && m.p.readUInt32LE(0) === 1), 'Must grab iDrive controller when info.controller=true');
            assert.strictEqual(cid.canvas, null, 'CID UI must stay zero-canvas after rendering live GPU frames');

            // No-op tap on blank top margin must send a 20-byte M_CLAIM ACK (zero GPU redraw) so mgu-render 4-input watchdog never hides UI!
            const claimsBeforeAck = received.filter((m) => m.type === M.CLAIM).length;
            const framesBeforeAck = received.filter((m) => m.type === M.FRAME).length;
            await tap(10, 10);
            const ackClaims = received.filter((m) => m.type === M.CLAIM).slice(claimsBeforeAck);
            assert(ackClaims.length >= 1 && ackClaims[ackClaims.length - 1].len === 20,
                'No-op tap must emit 20-byte M_CLAIM ACK to keep mgu-render deaf watchdog reset');
            assert.strictEqual(received.filter((m) => m.type === M.FRAME).length, framesBeforeAck,
                'No-op tap ACK must not trigger an unnecessary full-frame redraw');

            // Verify zero blue tint in neutral obsidian background (via offline throwaway Canvas render)
            const { Canvas: CheckCanvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
            const checkCv = new CheckCanvas(cid.w, cid.h);
            cid.renderToCanvas(checkCv);
            const bgR = checkCv.d[0], bgG = checkCv.d[1], bgB = checkCv.d[2];
            assert(bgB - bgR <= 4 && bgR < 24 && bgG < 24 && bgB < 28,
                'Background must stay neutral obsidian charcoal without blue cast, got rgb(' + bgR + ',' + bgG + ',' + bgB + ')');
            assert.strictEqual(cid.canvas, null, 'Passing target canvas to renderToCanvas must not retain a canvas on CidUi');

            // Inline Home Hub touch: tap Cluster "Map Only" segment (card 1 bar)
            await tap(315, 144);
            assert.strictEqual(settings.get('clusterSlotMode'), 'map_only', 'Inline Home Hub touch must set clusterSlotMode=map_only');
            await tap(140, 144);
            assert.strictEqual(settings.get('clusterSlotMode'), 'panel_only', 'Inline Home Hub touch must restore panel_only');
            await tap(1610, 144);
            assert.strictEqual(settings.get('alertsEnabled'), false, 'Inline Home Hub Alerts Off must set alertsEnabled=false');
            await tap(1370, 144);
            assert.strictEqual(settings.get('alertsEnabled'), true, 'Inline Home Hub Alerts On must restore alertsEnabled=true');

            // Tap Units, Language & Vehicle bottom card -> opens Detail View 'system'
            await tap(300, 520);
            assert.strictEqual(cid.view, 'system', 'Bottom-left card must open Units & System view');

            // Open-Source Credits popup: verify all 4 third-party attributions (no self-entry) & tap outside scrim to close
            cid.openCredits();
            assert.strictEqual(cid.creditsOpen, true);
            assert.strictEqual(OPEN_SOURCE_CREDITS.length, 4);
            assert(!OPEN_SOURCE_CREDITS.some((c) => c.name === 'Cluster+'), 'Open-Source Credits must not include Cluster+ itself');
            await tap(120, 300); // outside credits drawer scrim
            assert.strictEqual(cid.creditsOpen, false, 'Tapping outside credits drawer must close it');

            // Open HUD cascading choice drawer & pick option via touch
            cid.openView('hud');
            cid.openPicker('hudLine1', 'HUD Line 1 (top)');
            assert(cid.picker && cid.picker.opts.length >= 8 && cid.picker.opts[0][1] === 'Efficiency + Gear',
                'Cascading picker must populate localized choice labels from app.json array options');
            await tap(cid.w - 300, 88 + 74 + 35); // 2nd option ('efficiency')
            assert.strictEqual(settings.get('hudLine1'), 'efficiency', 'Tapping drawer option must persist setting');
            assert.strictEqual(cid.picker, null, 'Picking option must dismiss drawer');

            // Verify iDrive rotary CCU enters detail views focused on right-side content (NOT left nav rail!)
            cid.goHome();
            cid.ccuActive = true;
            cid.openView('hud');
            await wait(20);
            const hudFoc = cid._focusableHits();
            assert(cid.focusIdx >= 0 && cid.focusIdx < hudFoc.length, 'CCU openView must auto-focus a control');
            assert.strictEqual(hudFoc[cid.focusIdx].rail, false, 'CCU entry into detail view must focus right-side content, not left rail');
            // Tilt East from left rail jumps focus straight onto right-side content
            cid.focusIdx = 0; // ‹ Home on left rail
            sendCcu(99, 0, 0); await wait(10);
            sendCcu(99, 0, 4); await wait(20);
            sendCcu(99, 0, 0); await wait(10);
            assert.strictEqual(hudFoc[cid.focusIdx].rail, false, 'CCU tilt East from left rail must jump focus to right-side content');

            // Verify HUD during navigation picker drawer includes explanation banner + exact 4 options & focuses active choice
            cid.openPicker('hudNavMode', 'HUD during navigation', "Cluster+ HUD cannot appear alongside BMW's stock navigation display, and intersection mini-maps cannot be rebuilt on Cluster+ HUD.");
            await wait(20);
            assert(cid.picker && cid.picker.desc && cid.picker.desc.indexOf('mini-map') >= 0, 'hudNavMode picker must include explanation banner');
            assert.strictEqual(cid.picker.opts.length, 4, 'hudNavMode must present 4 concise options');
            assert.strictEqual(cid.picker.opts[0][0], 'own_nav_keep');
            assert.strictEqual(cid.picker.opts[1][0], 'own_nav_minimap');
            assert.strictEqual(cid.picker.opts[2][0], 'yield_lanes');
            assert.strictEqual(cid.picker.opts[3][0], 'yield_route');
            const pkFoc = cid._focusableHits();
            assert.strictEqual(pkFoc[cid.focusIdx].selected, true, 'CCU focus in picker drawer must start on the currently selected option');
            cid.closeOverlay();

            // Verify visual HUD Lead-Car Headway preview cards select Compact on tap
            const hwHits = cid.hits.filter((h) => !h.rail && h.w >= 190 && h.w <= 240 && h.h === 192);
            assert.strictEqual(hwHits.length, 3, 'HUD screen must render 3 visual Lead-car headway preview cards');
            hwHits[1].action();
            assert.strictEqual(cid._getSetting('hudHeadway'), 'compact', 'Optimistic UI state must reflect compact immediately');
            await wait(15);
            assert.strictEqual(settings.get('hudHeadway'), 'compact', 'Tapping middle headway preview card must select compact');

            // Verify Diagnostics lifecycle hook
            cid.openView('diag');
            assert.strictEqual(diagState, true, 'Entering Diagnostics must notify onDiagVisible(true)');

            // Verify Backdrop Calibrator active flag lifecycle
            cid.openView('cluster');
            assert.strictEqual(diagState, false, 'Leaving Diagnostics must notify onDiagVisible(false)');
            cid.setClusterSub('cal');
            assert.strictEqual(calActive, true, 'Entering Calibrator must activate live cluster contour');

            // Verify iDrive rotary controller X_CCU: knob steps focus, tilt West backs out cal -> style -> Home Hub
            sendCcu(100, 0, 0); await wait(15);
            sendCcu(101, 0, 0); await wait(20);
            assert.strictEqual(cid.ccuActive, true, 'CCU knob must activate rotary focus ring');
            sendCcu(101, 0, 10); await wait(20); // tilt West: cal -> style
            sendCcu(101, 0, 0); await wait(10);
            assert.strictEqual(cid.clusterSub, 'style', 'CCU tilt West must exit calibrator back to style');
            assert.strictEqual(calActive, false, 'Exiting calibrator must clear live cluster contour');
            sendCcu(101, 0, 10); await wait(20); // tilt West: cluster -> Home Hub
            sendCcu(101, 0, 0); await wait(10);
            assert.strictEqual(cid.view, null, 'CCU tilt West from detail view must return to Home Hub');

            // Verify server CLOSED event temporarily hides layer & auto-reshows after 700ms if host is still open!
            sendMsg(serverConn, E.CLOSED, Buffer.alloc(0));
            await wait(30);
            assert.strictEqual(cid.isActive(), false, 'CLOSED from mgu-render must immediately hide CID UI');
            assert.strictEqual(cid.gpu.grabbing, false, 'CLOSED must release controller grab');
            await wait(760);
            assert.strictEqual(cid.isActive(), true, 'If host state stays visible, CID UI must auto-reshow after CLOSED_RESHOW_MS');

            // Verify embed mode selection when server offers embed (modes = layer|embed, embedBox = 104,88,1796,632)
            const xrEmb = Buffer.alloc(52);
            xrEmb.writeUInt32LE(1, 0);
            xrEmb.writeUInt32LE(3, 4); // layer | embed
            xrEmb.writeUInt32LE(CAPS.touch | CAPS.pixmap, 8);
            xrEmb.writeInt32LE(104, 12); xrEmb.writeInt32LE(88, 16);
            xrEmb.writeInt32LE(1796, 20); xrEmb.writeInt32LE(632, 24);
            xrEmb.writeInt32LE(108, 28); xrEmb.writeInt32LE(82, 32);
            xrEmb.writeInt32LE(1790, 36); xrEmb.writeInt32LE(638, 40);
            xrEmb.writeUInt32LE(2048, 44);
            xrEmb.writeUInt32LE(60000, 48);
            const rdEmb = Buffer.alloc(16);
            rdEmb.writeUInt32LE(4, 0); rdEmb.writeUInt32LE(1920, 4); rdEmb.writeUInt32LE(720, 8); rdEmb.writeUInt32LE(1, 12);
            sendMsg(serverConn, X.READY, xrEmb);
            sendMsg(serverConn, E.READY, rdEmb);
            await wait(120);
            assert.strictEqual(cid.mode, 'embed', 'CID UI must prefer native embed mode when offered');
            assert.strictEqual(lastMode, 'embed', 'onModeChange must report embed mode');
            assert.strictEqual(cid.w, 1796);
            assert.strictEqual(cid.h, 632);
            assert(received.some((m) => m.type === X.MODE && m.p.readUInt32LE(0) === 2), 'Must send X_MODE(2) for embed');
        } finally {
            cid.stop();
            await new Promise((resolve) => server.close(resolve));
            try { fs.rmSync(sockDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* 69. Switching from a track WITH album art to a track WITHOUT clears stale art cleanly */
    await test('Switching from track with cover art to track without clears stale cover while keeping same-album covers', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const { Canvas: MTCanvas } = require(path.join(APP_DIR, 'lib/canvas'));
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const mkPng = (hex) => {
            const c = new MTCanvas(64, 64);
            c.fillRect(0, 0, 64, 64, hex);
            return c.png(1);
        };
        const pngA = mkPng('#e86420');

        // 1. Silent MGU switch: Track A (with HMI art) -> Track B (no art pushed) clears after stale timeout
        const mt1 = new MediaTracker();
        mt1._staleCoverMs = 80;
        mt1.feedHmiMetadata({
            sink: 'CID',
            firstLineType: 'TITLE', firstLineText: 'Track With Art',
            secondLineType: 'ARTIST', secondLineText: 'Artist A',
            threeRowText: 'Album A',
        }, 1000);
        mt1.feedHmiCoverArt({ sink: 'CID', totalSize: pngA.length, offset: 0, coverArt: pngA }, true);
        assert(mt1.cover !== null, 'Track A must have decoded cover art');
        mt1._coverBytesAt = Date.now() - 5000;
        mt1.feedHmiMetadata({
            sink: 'CID',
            firstLineType: 'TITLE', firstLineText: 'Artless Track B',
            secondLineType: 'ARTIST', secondLineText: 'Artist B',
            threeRowText: 'Album B',
        }, 2000);
        await wait(130);
        assert.strictEqual(mt1.cover, null, 'Stale Track A cover must clear when Track B has no art');
        mt1.stop();

        // 2. Explicit empty HmiMediaState.coverArt (totalSize=0) after track switch clears immediately even within 2.5s
        const mt2 = new MediaTracker();
        mt2.feedHmiMetadata({
            sink: 'CID',
            firstLineType: 'TITLE', firstLineText: 'Song 1',
            secondLineType: 'ARTIST', secondLineText: 'Band 1',
        }, 1000);
        mt2.feedHmiCoverArt({ sink: 'CID', totalSize: pngA.length, offset: 0, coverArt: pngA }, true);
        assert(mt2.cover !== null);
        mt2._coverBytesAt = Date.now() - 2000;
        mt2.feedHmiMetadata({
            sink: 'CID',
            firstLineType: 'TITLE', firstLineText: 'Song 2 (No Art)',
            secondLineType: 'ARTIST', secondLineText: 'Band 2',
        }, 2000);
        mt2.feedHmiCoverArt({ sink: 'CID', totalSize: 0, offset: 0, coverArt: Buffer.alloc(0) }, true);
        assert.strictEqual(mt2.cover, null, 'Explicit totalSize=0 after track switch must immediately clear stale art');
        mt2.stop();

        const mpMetaObj = (t, a, al, cf) => ([
            { key: 'TITLE', value: { stringValue: t } },
            { key: 'ARTIST', value: { stringValue: a } },
            { key: 'ALBUM', value: { stringValue: al } },
            { key: 'COVER_FILE', value: { stringValue: cf || '' } },
        ]);

        // 3. CarPlay/BT Track A -> Track B (empty COVER_FILE) clears immediately even if cover came from HMI
        const mt3 = new MediaTracker();
        mt3.feedMediaPlayerMetadata(mpMetaObj('CP Song A', 'Artist A', 'Album A', ''), 1000, 'CarPlayMedia');
        mt3.feedHmiCoverArt({ sink: 'CID', totalSize: pngA.length, offset: 0, coverArt: pngA }, true);
        assert(mt3.cover !== null);
        mt3._coverBytesAt = Date.now() - 5000;
        mt3.feedMediaPlayerMetadata(mpMetaObj('CP Song B', 'Artist B', 'Album B', ''), 2000, 'CarPlayMedia');
        assert.strictEqual(mt3.cover, null, 'Empty COVER_FILE on different-album Track B must clear prior cover');
        mt3.stop();

        // 4. Stale unchanged COVER_FILE left on disk on different-album switch clears instead of re-binding old cover
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stale-cover-'));
        const coverPath = path.join(tmpDir, 'cover.png');
        fs.writeFileSync(coverPath, pngA);
        const mt4 = new MediaTracker();
        mt4._staleCoverMs = 80;
        try {
            mt4.feedMediaPlayerMetadata(mpMetaObj('File Song A', 'Artist A', 'Album A', coverPath), 1000, 'CarPlayMedia');
            await wait(80);
            assert(mt4.cover !== null, 'File cover for Track A must load');
            mt4._coverBytesAt = Date.now() - 5000;
            // Track B has different album, CarPlay left old coverPath untouched on disk
            mt4.feedMediaPlayerMetadata(mpMetaObj('File Song B', 'Artist B', 'Album B', coverPath), 2000, 'CarPlayMedia');
            await wait(140);
            assert.strictEqual(mt4.cover, null, 'Unchanged COVER_FILE from previous album must clear after stale grace');
        } finally {
            mt4.stop();
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }

        // 5. Same-album consecutive track switch preserves shared cover cleanly
        const mt5 = new MediaTracker();
        mt5._staleCoverMs = 60;
        mt5.feedMediaPlayerMetadata(mpMetaObj('One More Time', 'Daft Punk', 'Discovery', ''), 1000, 'CarPlayMedia');
        mt5.feedHmiCoverArt({ sink: 'CID', totalSize: pngA.length, offset: 0, coverArt: pngA }, true);
        assert(mt5.cover !== null);
        mt5._coverBytesAt = Date.now() - 5000;
        mt5.feedMediaPlayerMetadata(mpMetaObj('Aerodynamic', 'Daft Punk', 'Discovery', ''), 2000, 'CarPlayMedia');
        await wait(100);
        assert(mt5.cover !== null, 'Same non-empty album track switch must preserve shared album artwork');
        mt5.stop();
    });

    /* 70. GPU vector CID UI: VSync E.TICK scroll coalescing, bytecode grammar validation, CJK atlases & buffer release */
    await test('GPU vector CID UI coalesces rapid touch scrolls on E.TICK, validates all opcodes & releases buffers on hide', async () => {
        const net = require('net');
        const { Settings } = require(path.join(KIT_DIR, 'runtime', 'mgu'));
        const { M, X, E, CAPS, OP } = require(path.join(APP_DIR, 'lib', 'mgu_render'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cid-gpu-pace-'));
        const sockPath = path.join(sockDir, 'mgu-render.sock');
        const uploadedAtlases = new Map();
        const frames = [];
        let autoTick = true;
        let serverConn = null;
        let tickSeq = 0;

        function sendMsg(sock, type, payload) {
            const len = payload ? payload.length : 0;
            const b = Buffer.alloc(8 + len);
            b.writeUInt32LE(type >>> 0, 0);
            b.writeUInt32LE(len >>> 0, 4);
            if (len) payload.copy(b, 8);
            sock.write(b);
        }

        function sendTick(sock) {
            const tk = Buffer.alloc(8);
            tk.writeUInt32LE(++tickSeq, 0);
            tk.writeUInt32LE(Date.now() & 0xffff, 4);
            sendMsg(sock, E.TICK, tk);
        }

        function validateFrameBytes(buf) {
            assert.strictEqual(buf.length % 4, 0, 'M_FRAME payload must be 4-byte aligned');
            const nw = buf.length / 4;
            const u = new Uint32Array(nw);
            const f = new Float32Array(u.buffer);
            for (let k = 0; k < nw; k++) u[k] = buf.readUInt32LE(k * 4);
            let i = 0;
            let glyphQuads = 0;
            while (i < nw) {
                const op = u[i++];
                if (op === OP.CLEAR) { assert(i + 1 <= nw); i += 1; }
                else if (op === OP.RECT) { assert(i + 5 <= nw); i += 5; }
                else if (op === OP.GRAD) {
                    assert(i + 5 <= nw);
                    const k = u[i + 4];
                    i += 5;
                    assert(k >= 1 && k <= 64 && i + k * 2 <= nw, 'OP_GRAD bad stop count ' + k);
                    i += k * 2;
                } else if (op === OP.RRECT) { assert(i + 6 <= nw); i += 6; }
                else if (op === OP.RSTROKE) { assert(i + 7 <= nw); i += 7; }
                else if (op === OP.ARC) { assert(i + 11 <= nw); i += 11; }
                else if (op === OP.LINE) { assert(i + 6 <= nw); i += 6; }
                else if (op === OP.TRIS) {
                    assert(i + 1 <= nw);
                    const k = u[i++];
                    assert(k <= 1000 && i + k * 9 <= nw, 'OP_TRIS bad triangle count ' + k);
                    i += k * 9;
                } else if (op === OP.CLIP) { assert(i + 4 <= nw); i += 4; }
                else if (op === OP.NOCLIP) { /* 0 args */ }
                else if (op === OP.GLYPHS) {
                    assert(i + 3 <= nw);
                    const aid = u[i];
                    const k = u[i + 2];
                    i += 3;
                    assert(i + k * 8 <= nw, 'OP_GLYPHS truncated');
                    const at = uploadedAtlases.get(aid);
                    assert(at, 'OP_GLYPHS must reference an already-uploaded M_ATLAS id=' + aid);
                    for (let g = 0; g < k; g++) {
                        const b = i + g * 8;
                        const u0 = f[b + 4], v0 = f[b + 5], u1 = f[b + 6], v1 = f[b + 7];
                        assert(u0 >= 0 && v0 >= 0 && u1 > u0 && v1 > v0 && u1 <= at.w && v1 <= at.h,
                            'OP_GLYPHS UV out of atlas bounds: ' + [u0, v0, u1, v1] + ' in ' + at.w + 'x' + at.h);
                        glyphQuads++;
                    }
                    i += k * 8;
                } else {
                    assert.fail('Unexpected GPU opcode ' + op + ' at word ' + (i - 1));
                }
            }
            return glyphQuads;
        }

        const server = net.createServer((c) => {
            serverConn = c;
            let inBuf = Buffer.alloc(0);
            c.on('data', (chunk) => {
                inBuf = inBuf.length ? Buffer.concat([inBuf, chunk]) : chunk;
                while (inBuf.length >= 8) {
                    const type = inBuf.readUInt32LE(0);
                    const len = inBuf.readUInt32LE(4);
                    if (inBuf.length < 8 + len) break;
                    const p = Buffer.from(inBuf.slice(8, 8 + len));
                    inBuf = inBuf.slice(8 + len);
                    if (type === M.HELLO) {
                        const xr = Buffer.alloc(52);
                        xr.writeUInt32LE(1, 0);
                        xr.writeUInt32LE(3, 4); // layer | embed
                        xr.writeUInt32LE(CAPS.touch | CAPS.controller | CAPS.zeroCopy, 8);
                        xr.writeInt32LE(124, 12); xr.writeInt32LE(88, 16);
                        xr.writeInt32LE(1796, 20); xr.writeInt32LE(632, 24);
                        xr.writeInt32LE(108, 28); xr.writeInt32LE(82, 32);
                        xr.writeInt32LE(1790, 36); xr.writeInt32LE(638, 40);
                        xr.writeUInt32LE(2048, 44); xr.writeUInt32LE(60000, 48);
                        sendMsg(c, X.READY, xr);
                        const rd = Buffer.alloc(16);
                        rd.writeUInt32LE(4, 0); rd.writeUInt32LE(1920, 4); rd.writeUInt32LE(720, 8); rd.writeUInt32LE(1, 12);
                        sendMsg(c, E.READY, rd);
                    } else if (type === M.ATLAS) {
                        const aid = p.readUInt32LE(0);
                        const aw = p.readUInt32LE(4);
                        const ah = p.readUInt32LE(8);
                        assert(aw >= 1 && aw <= 1024 && ah >= 1 && ah <= 4096, 'M_ATLAS dimensions within mgu-render limits');
                        assert(p.length >= 12 + aw * ah, 'M_ATLAS payload must contain full alpha sheet');
                        uploadedAtlases.set(aid, { w: aw, h: ah });
                    } else if (type === M.FRAME) {
                        const q = validateFrameBytes(p);
                        frames.push({ bytes: p.length, glyphs: q });
                        if (autoTick) sendTick(c);
                    } else if (type === M.SHOW && p.length >= 4 && p.readUInt32LE(0) === 1) {
                        if (autoTick) sendTick(c);
                    }
                }
            });
        });

        await new Promise((resolve) => server.listen(sockPath, resolve));
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const settings = new Settings(spec.settings, null, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }, { memoryOnly: true });
        let curLang = 'en';
        const cid = new CidUi({
            settings,
            spec,
            socket: sockPath,
            version: spec.version,
            getLang: () => curLang,
            getDiagGroups: () => [{ title: 'System & Display', rows: [{ title: 'Media', detail: '僕らだけの等身大 · Goose house' }] }],
        });

        try {
            cid.start();
            await wait(80);
            assert.strictEqual(cid.mode, 'embed', 'Must select embed mode even without CAP_PIXMAP');
            assert.strictEqual(cid.canvas, null, 'Must never allocate software Canvas');
            assert.strictEqual(uploadedAtlases.size, 0, 'Must upload 0 atlases while settings stays closed');

            cid.setHostVisible(true);
            await wait(60);
            assert.strictEqual(uploadedAtlases.size, 1, 'English Home Hub must upload exactly 1 compact atlas');
            assert(frames.length >= 1 && frames[0].bytes < 30000 && frames[0].glyphs > 200,
                'Initial GPU Home frame must be compact and contain glyphs');

            // Open a long scrollable picker drawer (hudLine1 has 10+ options) and test VSync E.TICK coalescing
            cid.openView('hud');
            cid.openPicker('hudLine1', 'HUD Line 1 (top)');
            await wait(40);
            assert(cid.drawerMaxScroll > 100, 'hudLine1 picker must be scrollable (maxScroll=' + cid.drawerMaxScroll + ')');

            // Hold E.TICK and fire 30 rapid touch moves (simulating 60-100Hz finger drag while GPU is presenting)
            autoTick = false;
            const beforeBurst = frames.length;
            cid.handleTouch('down', 1500, 520);
            for (let i = 1; i <= 30; i++) {
                cid.handleTouch('move', 1500, 520 - i * 8);
            }
            await wait(40);
            const sentDuringBurst = frames.length - beforeBurst;
            assert.strictEqual(sentDuringBurst, 1,
                '30 rapid touch moves while waiting for E.TICK must coalesce to exactly 1 in-flight M_FRAME (got ' + sentDuringBurst + ')');
            assert.strictEqual(cid._dirty, true, 'Latest drag scroll position must remain queued for next E.TICK');
            const expectedFinalScroll = cid.drawerScroll;
            assert(expectedFinalScroll > 100, 'Final drawer scroll offset must advance to dragged position');

            // Compositor sends E.TICK -> must flush ONE final frame at the exact settled scroll offset!
            autoTick = true;
            sendTick(serverConn);
            await wait(40);
            assert.strictEqual(frames.length - beforeBurst, 2, 'E.TICK must flush exactly 1 coalesced frame');
            assert.strictEqual(cid._dirty, false);
            assert.strictEqual(cid.drawerScroll, expectedFinalScroll);

            // Switch to Spanish + Simplified Chinese + Japanese diagnostics and verify supplemental atlases validate cleanly
            curLang = 'es';
            cid.closeOverlay();
            cid.goHome();
            await wait(30);
            curLang = 'zh-CN';
            cid.openView('hud');
            cid.openPicker('hudNavMode', '导航期间 HUD 显示', 'Cluster+ 抬头显示无法与宝马原厂导航同时显示。');
            await wait(40);
            cid.closeOverlay();
            cid.openView('diag');
            await wait(40);
            assert(uploadedAtlases.size >= 3 && uploadedAtlases.size <= 10,
                'EN+ES+ZH+JP must use only a handful of compact GPU atlases (got ' + uploadedAtlases.size + ')');
            assert(frames.every((fr) => fr.bytes < 48000), 'Every GPU vector frame across all views/languages must stay <48 KB');

            // Closing settings must release transient command buffer memory immediately
            cid.setHostVisible(false);
            assert.strictEqual(cid._rec.buf, null, 'Hiding CID UI must release GpuRecorder ArrayBuffer');
            assert.strictEqual(cid.canvas, null, 'Canvas must remain null throughout entire live GPU session');
        } finally {
            cid.stop();
            await new Promise((resolve) => server.close(resolve));
            try { fs.rmSync(sockDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* 69. Memory footprint guards: per-layer paintKey skip, single shared backdrop buffer, idle layer reclaim & bounded caches */
    await test('Memory footprint guards: paintKey skip, shared backdrop slot, idle buffer reclaim & bounded caches', () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const bf = require(path.join(APP_DIR, 'bmw_font'));

        assert(bf.GLYPH_CACHE_MAX <= 640, 'GLYPH_CACHE_MAX must stay <= 640 (got ' + bf.GLYPH_CACHE_MAX + ')');

        // 1. Single shared backdrop buffer (never pins 1.11 MB onto every cached cover object)
        const c1 = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 40), bg: Buffer.alloc(256 * 256 * 3, 50), bgW: 256, bgH: 256 };
        const c2 = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 90), bg: Buffer.alloc(256 * 256 * 3, 100), bgW: 256, bgH: 256 };
        const b1 = buildStockBackdrop(c1, 536, 520);
        const b2 = buildStockBackdrop(c2, 536, 520);
        assert.strictEqual(b1, b2, 'Different covers must reuse the single shared backdrop buffer in place');
        assert.strictEqual(c1._backdrop, undefined, 'Cover objects must not retain private 1.11 MB _backdrop buffers');
        assert.strictEqual(c2._backdrop, undefined, 'Cover objects must not retain private 1.11 MB _backdrop buffers');

        // 2. MediaTracker coverCache capped to 3
        const mt = new MediaTracker({ log: { info() {}, warn() {}, debug() {} } });
        for (let i = 0; i < 6; i++) mt._cachePut('k' + i, { w: 176, h: 176, d: Buffer.alloc(4) });
        assert.strictEqual(mt.coverCache.length, 3, 'coverCache must stay capped at 3 entries');

        // 3. Per-layer paintKey skip prevents redundant repaints & idle hidden layers reclaim pixel buffers
        const fakeCr = {
            layers: new Map(),
            image(o) { const ref = this.layers.size + 1; this.layers.set(ref, { opts: o }); return ref; },
            set() {},
            pixels() {},
            close() {},
        };
        const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {} } });
        r.cr = fakeCr;
        const s = {
            clusterSlotMode: 'panel_only', hudMode: 'on', widgetMedia: true,
            belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power', gearDisplay: 'next_to_d',
            cabinTempDisplay: true, hvSocGauge: true, brakeIndicator: 'bar_num',
            cornerLeftDisplay: 'oil_cool', cornerRightDisplay: 'auto',
        };
        const m = {
            telemetry: {
                speedKmh: 72, rpm: 1800, gear: 4, stage: 'D', program: 'D',
                oilTempC: 96, coolantTempC: 90, gearboxOilC: 84, cabinTempC: 22,
                soc: 65, soc12: 88, v12: 14.2, brakeBar: 0, frictionG: 0, driveMode: 'comfort',
                media: { active: true, playing: true, title: 'Song', artist: 'Artist', coverRev: 1, remainSec: 120, totalSec: 200 },
            },
            units: { system: 'us', speedUnit: 'mph', tempUnit: 'F', pressUnit: 'psi', distUnit: 'mi', fuelEffUnit: 'mpg', evEffUnit: 'mi_kwh' },
            profile: { vehicleType: 'phev', isEv: false, engineOn: true, mode: 'ice', alerts: [], alertsByPage: {} },
            efficiency: { instMpg: 34.2, instEvMiKwh: 3.6 },
            lang: 'en',
        };
        r.render(m, s, 1000);
        let paintCalls = 0;
        const origPaintCl = r._paintCornerLeft.bind(r);
        r._paintCornerLeft = function () { paintCalls++; return origPaintCl.apply(this, arguments); };
        for (let i = 1; i <= 5; i++) r.render(m, s, 1000 + i * 250);
        assert.strictEqual(paintCalls, 0, 'Unchanged corner_left must not repaint across identical ticks');

        // Hide cluster for > 10s -> idle layer pixel buffers must be reclaimed!
        const sOff = Object.assign({}, s, { clusterSlotMode: 'off', hudMode: 'off' });
        r.render(m, sOff, 3000);
        r.render(m, sOff, 14000);
        assert.strictEqual(r.layers.right_widget.cv, null, 'Hidden right_widget Canvas must be reclaimed after 10s idle');
        assert.strictEqual(r.layers.right_widget.prevBuf, null, 'Hidden right_widget prevBuf must be reclaimed after 10s idle');

        // Turning cluster back on lazily recreates Canvas cleanly
        r.render(m, s, 15000);
        assert(r.layers.right_widget.cv && r.layers.right_widget.visible, 'Re-enabling cluster must lazily restore right_widget Canvas');
    });

    /* 70. Settings cleanup: Map-Only notice, Bar only wording, belowSpeedLine choice toggle & native language autonyms */
    await test('Settings cleanup: Map-Only notice, Bar only wording, belowSpeedLine choice toggle & native language autonyms', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Native language autonyms across EN, ES, ZH-CN, RU
        const langSet = appSpec.settings.find((x) => x.key === 'language');
        const langOpts = new Map(langSet.options);
        assert.strictEqual(langOpts.get('en'), 'English');
        assert.strictEqual(langOpts.get('es'), 'Español');
        assert.strictEqual(langOpts.get('zh-CN'), '简体中文');
        assert.strictEqual(langOpts.get('ru'), 'Русский');

        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        let curLang = 'en';
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => curLang,
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: { system: 'us', tempUnit: 'F', pressUnit: 'psi' }, profile: { vehicleType: 'phev', alerts: [] } }),
        });
        ['en', 'es', 'zh-CN', 'ru'].forEach((l) => {
            const choices = cid._settingChoices('language', l);
            const map = new Map(choices);
            assert.strictEqual(map.get('en'), 'English', 'en option must stay English in ' + l);
            assert.strictEqual(map.get('es'), 'Español', 'es option must stay Español in ' + l);
            assert.strictEqual(map.get('zh-CN'), '简体中文', 'zh-CN option must stay 简体中文 in ' + l);
            assert.strictEqual(map.get('ru'), 'Русский', 'ru option must stay Русский in ' + l);
        });

        // 2. Consistent "Bar only" wording on both brakeIndicator & mapRightBrake
        ['brakeIndicator', 'mapRightBrake'].forEach((k) => {
            const st = appSpec.settings.find((x) => x.key === k);
            const mOpt = new Map(st.options);
            assert.strictEqual(mOpt.get('bar_only'), 'Bar only', k + ' bar_only must say Bar only');
        });

        // 3. belowSpeedLine1/2 CID toggles must write 'off'/'efficiency' and 'off'/'power' (never boolean)
        cid.openView('cluster');
        cid.setClusterSub('readouts');
        cid.renderToSurface(cid._rec);
        const bs1Hit = cid.hits.find((h) => h.action && !h.rail && h.x >= 360 && h.x < 900 && h.y >= 120 && h.y <= 220);
        assert(bs1Hit, 'belowSpeedLine1 toggle row must have hit target');
        bs1Hit.action();
        assert.strictEqual(vals.belowSpeedLine1, 'off', 'Toggling belowSpeedLine1 off in CID must store string "off"');
        cid.renderToSurface(cid._rec);
        const bs1Hit2 = cid.hits.find((h) => h.action && !h.rail && h.x >= 360 && h.x < 900 && h.y >= 120 && h.y <= 220);
        bs1Hit2.action();
        assert.strictEqual(vals.belowSpeedLine1, 'efficiency', 'Toggling belowSpeedLine1 back on must store "efficiency"');

        // OverlayRenderer must also tolerate legacy corrupted boolean false as off
        const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {} } });
        const model = {
            telemetry: { speedKmh: 50, rpm: 1800, gear: 3, stage: 'D', program: 'D', driveMode: 'comfort' },
            units: { system: 'us', speedUnit: 'mph', tempUnit: 'F', pressUnit: 'psi', distUnit: 'mi', fuelEffUnit: 'mpg', evEffUnit: 'mi_kwh' },
            profile: { vehicleType: 'phev', isEv: false, engineOn: true, mode: 'ice', alerts: [], alertsByPage: {} },
            efficiency: { instMpg: 30 },
            lang: 'en',
        };
        r.render(model, { clusterSlotMode: 'panel_only', belowSpeedLine1: false, belowSpeedLine2: false, gearDisplay: 'next_to_d' }, 5000);
        assert.strictEqual(r.lastSummary.showBelowSpeed, false, 'Legacy corrupted boolean false on belowSpeedLine1/2 must hide below_speed');
    });

    await test('71. Multi-alert detection, 4s automatic cycling (Cluster + HUD) & multi-alert preview', () => {
        const { detectAnomalies, createAlertState } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { OverlayRenderer, ALERT_CYCLE_MS } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        // 1. Same-domain + cross-domain simultaneous anomalies must ALL be kept in alerts[]
        const unitsUs = unitsMod.US_PRESET;
        const tSimult = {
            oilTempC: 128,      // thermals: oil_temp (amber)
            gearboxOilC: 110,   // thermals: gbox (amber)
            tpms: {
                FL: { pressureBar: 1.85, targetBar: 2.41, tempC: 24 }, // tpms: low (red)
                FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 88 }, // tpms: hot (amber)
                RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
                RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
            },
        };
        const det = detectAnomalies(tSimult, {}, unitsUs, createAlertState(), 2000, { vehicleType: 'phev', mode: 'gas_warm', brakeHeatPct: 0 });
        assert.strictEqual(det.alerts.length, 4, 'Must retain all 4 simultaneous alerts (2 TPMS + 2 Thermals), got ' + det.alerts.length);
        assert.strictEqual(det.alerts[0].id, 'tpms', 'Red flat-tire alert must sort first');
        assert(det.alerts.some((a) => a.id === 'tpms_temp'), 'Same-domain hot tire alert must be retained');
        assert(det.alerts.some((a) => a.id === 'oil_temp'), 'Oil over-temp must be retained');
        assert(det.alerts.some((a) => a.id === 'gbox'), 'Same-domain gearbox oil hot must be retained');
        assert.strictEqual(det.alertsByPage.tpms.id, 'tpms', 'alertsByPage.tpms keeps highest severity');
        assert.strictEqual(det.alertsByPage.thermals.id, 'oil_temp', 'alertsByPage.thermals keeps higher priority');

        // 2. OverlayRenderer must cycle through all active alerts every ALERT_CYCLE_MS (4s) on Cluster + HUD
        const r = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
        const model = {
            units: unitsUs,
            lang: 'en',
            profile: {
                vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null,
                brakeHeatPct: 0,
                alert: det.alerts[0],
                alerts: det.alerts,
                alertsByPage: det.alertsByPage,
            },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 9.0, isDfco: false },
            telemetry: Object.assign({}, tSimult, { speedKmh: 60, rpm: 2000, stage: 'D', media: { active: true, title: 'T', artist: 'A', bcStep: 0 } }),
        };
        const cfg = { clusterSlotMode: 'panel_only', hudMode: 'on', alertsEnabled: true };
        const t0 = 10000;
        r.render(model, cfg, t0);
        assert.strictEqual(r.lastSummary.totalAlertCount, 4);
        assert.strictEqual(r.lastSummary.activeAlertIndex, 0);
        assert.strictEqual(r.lastSummary.activeAlertBadge, '1/4');
        assert.strictEqual(r.lastSummary.activeAlert.id, 'tpms');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:tpms');
        const hudKey0 = r.layers.hud_main.paintKey;

        r.render(model, cfg, t0 + ALERT_CYCLE_MS);
        assert.strictEqual(r.lastSummary.activeAlertIndex, 1);
        assert.strictEqual(r.lastSummary.activeAlertBadge, '2/4');
        assert.strictEqual(r.lastSummary.activeAlert.id, 'tpms_temp');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:tpms');
        assert.notStrictEqual(r.layers.hud_main.paintKey, hudKey0, 'HUD must repaint on alert cycle transition');

        r.render(model, cfg, t0 + ALERT_CYCLE_MS * 2);
        assert.strictEqual(r.lastSummary.activeAlertIndex, 2);
        assert.strictEqual(r.lastSummary.activeAlertBadge, '3/4');
        assert.strictEqual(r.lastSummary.activeAlert.id, 'oil_temp');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:thermals');

        r.render(model, cfg, t0 + ALERT_CYCLE_MS * 3);
        assert.strictEqual(r.lastSummary.activeAlertIndex, 3);
        assert.strictEqual(r.lastSummary.activeAlertBadge, '4/4');
        assert.strictEqual(r.lastSummary.activeAlert.id, 'gbox');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:thermals');

        // Wraps back to 0 at 4 * ALERT_CYCLE_MS
        r.render(model, cfg, t0 + ALERT_CYCLE_MS * 4);
        assert.strictEqual(r.lastSummary.activeAlertIndex, 0);
        assert.strictEqual(r.lastSummary.activeAlertBadge, '1/4');

        // 3. Multi-alert previewAlerts array also cycles cleanly across domains and inside same domain
        const previewModel = Object.assign({}, model, {
            profile: Object.assign({}, model.profile, { alert: null, alerts: [], alertsByPage: {} }),
            previewAlerts: [
                { id: 'tpms', page: 'tpms', previewKey: 'tpms_low', seq: 5, severity: 'amber', corner: 'FL', hudText: 'Tire Pressure Low', title: 'TIRE PRESSURE LOW' },
                { id: 'gbox', page: 'thermals', previewKey: 'gbx_warn', seq: 5, severity: 'amber', hudText: 'Gearbox Hot', title: 'GEARBOX OIL HOT' },
                { id: 'brake_heat', page: 'brakes', previewKey: 'brake_hot', seq: 5, severity: 'red', hudText: 'Brakes Hot - Downshift', title: 'BRAKES HOT' },
            ],
        });
        r.render(previewModel, cfg, t0 + 30000);
        assert.strictEqual(r.lastSummary.totalAlertCount, 3);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:tpms');
        assert.strictEqual(r.lastSummary.activeAlertBadge, '1/3');
        r.render(previewModel, cfg, t0 + 30000 + ALERT_CYCLE_MS);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:thermals');
        assert.strictEqual(r.lastSummary.activeAlertBadge, '2/3');
        r.render(previewModel, cfg, t0 + 30000 + ALERT_CYCLE_MS * 2);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'alert:brakes');
        assert.strictEqual(r.lastSummary.activeAlertBadge, '3/3');

        // 4. CidUi Alert Previews tab supports activating multiple preview alerts simultaneously
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        const activePreviewKeys = [];
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: unitsUs,
                profile: { vehicleType: 'phev', alerts: [] },
                alertPreviewRemSec: activePreviewKeys.length ? 25 : 0,
                activePreviewKeys: activePreviewKeys.slice(),
                activePreviewKey: activePreviewKeys[0] || null,
                previewAlerts: activePreviewKeys.map((k) => ({ previewKey: k, hudText: k, label: k })),
                previewAlert: activePreviewKeys.length ? { previewKey: activePreviewKeys[0], hudText: activePreviewKeys[0], label: activePreviewKeys[0] } : null,
            }),
            actions: {
                triggerAlertPreview: (k) => {
                    const idx = activePreviewKeys.indexOf(k);
                    if (idx >= 0) activePreviewKeys.splice(idx, 1);
                    else activePreviewKeys.push(k);
                },
                clearAlertPreview: () => { activePreviewKeys.length = 0; },
            },
        });
        cid.openView('alerts');
        cid.setAlertsSub('previews');
        cid.renderToSurface(cid._rec);
        const rowHits = cid.hits.filter((h) => !h.rail && h.x >= 360 && h.y >= 170);
        assert(rowHits.length >= 10, 'All 10 preview rows must be clickable');
        rowHits[0].action();
        rowHits[3].action();
        rowHits[9].action();
        assert.strictEqual(activePreviewKeys.length, 3, 'Must allow 3 preview alerts active at once');
        // Tapping an already-active alert toggles only that one off
        rowHits[3].action();
        assert.strictEqual(activePreviewKeys.length, 2, 'Tapping an active preview must toggle only that alert off');
        // Re-render and tap Clear Active Preview button
        cid.renderToSurface(cid._rec);
        const clearHit = cid.hits.find((h) => !h.rail && h.x >= 1000 && h.y >= 90 && h.y <= 170);
        assert(clearHit, 'Clear Active Preview button must be enabled when previews are active');
        clearHit.action();
        assert.strictEqual(activePreviewKeys.length, 0, 'Clear Active Preview must clear all active previews');
    });

    await test('72. Stock BMW iDrive slider rotary edit mode & clickable Diagnostics detail popup', () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        vals.gearDigitWarnAck = true;
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        const longDetail = 'file:ok(24KB)|hmi=2/22|MediaPlayer:active|BT_AVRCP:connected|CarPlay:idle|path=/var/opt/cluster_metrics/cover_cache/track_99182.png';
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', alerts: [] },
            }),
            getDiagGroups: () => [{
                title: 'Media & Cover Art',
                rows: [
                    { title: 'Cover Art Pipeline Telemetry & Cache Path', detail: longDetail },
                    { title: 'Active Source', detail: 'Bluetooth Audio (AVRCP)' },
                ],
            }],
        });

        // 1. Slider CCU rotary interaction on HUD view (hudNudgeX: -40..40 step 10, hudNudgeY: -40..40 step 10)
        cid.openView('hud');
        cid.renderToSurface(cid._rec);
        const focusables = cid._focusableHits();
        const hudXIdx = focusables.findIndex((h) => h.sliderRow && h.sliderRow.key === 'hudNudgeX');
        const hudYIdx = focusables.findIndex((h) => h.sliderRow && h.sliderRow.key === 'hudNudgeY');
        assert(hudXIdx >= 0 && hudYIdx >= 0, 'Both HUD sliders must appear as single focusable rows');
        assert.strictEqual(hudYIdx, hudXIdx + 1, 'No separate focusable +/- buttons between consecutive slider rows');

        // Focus hudNudgeX via CCU, initialize knob baseline, press to enter slider edit mode
        cid.ccuActive = true;
        cid.focusIdx = hudXIdx;
        cid.handleCcu({ knob: 100, press: 0, tilt: 0 });
        cid.handleCcu({ knob: 100, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 100, press: 0, tilt: 0 });
        assert(cid.editingSlider && cid.editingSlider.key === 'hudNudgeX', 'Pressing CCU on focused slider row must enter slider edit mode');

        // Rotate knob +2 clicks -> hudNudgeX jumps 0 -> +20 without moving focusIdx
        cid.handleCcu({ knob: 102, press: 0, tilt: 0 });
        assert.strictEqual(vals.hudNudgeX, 20, 'Rotating knob +2 in edit mode must step hudNudgeX to +20');
        assert.strictEqual(cid.focusIdx, hudXIdx, 'Focus must stay on slider row while rotating in edit mode');

        // Rotate knob -1 click -> hudNudgeX drops +20 -> +10
        cid.handleCcu({ knob: 101, press: 0, tilt: 0 });
        assert.strictEqual(vals.hudNudgeX, 10, 'Rotating knob -1 in edit mode must step hudNudgeX to +10');

        // Press knob again -> exits slider edit mode, next rotation advances focus to hudNudgeY!
        cid.handleCcu({ knob: 101, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 101, press: 0, tilt: 0 });
        assert.strictEqual(cid.editingSlider, null, 'Second press must exit slider edit mode');
        cid.handleCcu({ knob: 102, press: 0, tilt: 0 });
        assert.strictEqual(cid.focusIdx, hudYIdx, 'Rotating knob after exiting edit mode must cycle to next UI item (hudNudgeY)');

        // Tilt West also exits edit mode without leaving view
        cid.handleCcu({ knob: 102, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 102, press: 0, tilt: 0 });
        assert(cid.editingSlider && cid.editingSlider.key === 'hudNudgeY');
        cid.handleCcu({ knob: 102, press: 0, tilt: 10 });
        cid.handleCcu({ knob: 102, press: 0, tilt: 0 });
        assert.strictEqual(cid.editingSlider, null, 'Tilt West must exit slider edit mode');
        assert.strictEqual(cid.view, 'hud', 'Tilt West from slider edit mode must keep current view open');

        // 2. 1px gearDigitX slider also steps by 1px per knob click & responds to touch track drag
        cid.openView('cluster');
        cid.setClusterSub('style');
        cid.renderToSurface(cid._rec);
        const stFocus = cid._focusableHits();
        const gdIdx = stFocus.findIndex((h) => h.sliderRow && h.sliderRow.key === 'gearDigitX');
        assert(gdIdx >= 0, 'Unlocked gearDigitX must be a single focusable slider row');
        cid.ccuActive = true;
        cid.focusIdx = gdIdx;
        cid.handleCcu({ knob: 102, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 102, press: 0, tilt: 0 });
        cid.handleCcu({ knob: 101, press: 0, tilt: 0 });
        assert.strictEqual(vals.gearDigitX, 1460, '1px gearDigitX slider must step by 1px per CCU rotation click');
        // Touch drag on track exits edit mode and updates value directly
        const trackHit = cid.hits.find((h) => h.slider && h.slider.key === 'gearDigitX');
        assert(trackHit, 'Touch drag hit must exist on slider track');
        cid.handleTouch('down', trackHit.slider.trackX, trackHit.y + 10);
        cid.handleTouch('up', trackHit.slider.trackX, trackHit.y + 10);
        assert.strictEqual(cid.editingSlider, null, 'Touch interaction must clear CCU slider edit mode');
        assert.strictEqual(vals.gearDigitX, 1429, 'Touch tap on left edge of gearDigitX track must set min (1429)');

        // 3. Diagnostics rows are clickable/focusable and open full-entry detail popup
        cid.openView('diag');
        cid.renderToSurface(cid._rec);
        const diagRowHits = cid.hits.filter((h) => !h.rail && h.x >= 360 && h.y >= 120);
        assert(diagRowHits.length >= 2, 'Diagnostics rows must be clickable & focusable');
        diagRowHits[0].action();
        assert(cid.diagModal, 'Clicking a diagnostics row must open diagModal');
        assert.strictEqual(cid.diagModal.group, 'Media & Cover Art');
        assert.strictEqual(cid.diagModal.title, 'Cover Art Pipeline Telemetry & Cache Path');
        assert.strictEqual(cid.diagModal.detail, longDetail, 'diagModal must preserve full untruncated detail text');
        // Render modal to canvas cleanly and dismiss via CCU Press on default-focused Close button
        cid.renderToCanvas();
        const modalFocus = cid._focusableHits();
        assert.strictEqual(modalFocus.length, 1, 'diagModal must trap CCU focus onto Close button');
        cid.ccuActive = true;
        cid.focusIdx = cid._defaultFocusIndex(modalFocus);
        cid.handleCcu({ knob: 101, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 101, press: 0, tilt: 0 });
        assert.strictEqual(cid.diagModal, null, 'Pressing Close must dismiss diagModal');
    });

    await test('73. Compact corner_left oil/coolant clearance & non-yielding BMW foresight HUD hazard pills', () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { HudAlertTracker, decodeItsPopup, decodeAdasHazard, decodeConnectedRoadCondition } = require(path.join(APP_DIR, 'hud_alert_tracker'));

        // 1. corner_left top line stays compact with clean right margin clear of the fuel gauge curve across EN, ES & ZH-CN
        const r = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
        const maxPaintedX = (cv, yEnd) => {
            let mx = -1;
            for (let py = 0; py < yEnd; py++) {
                for (let px = 0; px < cv.w; px++) {
                    if (cv.d[(py * cv.w + px) * 4 + 3] > 60 && px > mx) mx = px;
                }
            }
            return mx;
        };
        const langs = ['en', 'es', 'zh-CN', 'ru'];
        for (let i = 0; i < langs.length; i++) {
            const lang = langs[i];
            const model = {
                lang,
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', isEv: false, engineOn: true, mode: 'gas_warm', alerts: [], alertsByPage: {} },
                efficiency: { instMpg: 28 },
                telemetry: { speedKmh: 70, rpm: 2100, oilTempC: 100, coolantTempC: 96, gearboxOilC: 88, stage: 'D', program: 'D', gear: 4 },
            };
            r.render(model, { clusterSlotMode: 'panel_only', cornerLeftDisplay: 'oil_cool' }, 1000 + i * 100);
            const cv = r.layers.corner_left.cv;
            const topRight = maxPaintedX(cv, 32);
            assert(topRight > 30 && topRight <= cv.w - 8,
                lang + ' corner_left top line must stay well clear of fuel gauge (maxX=' + topRight + ', w=' + cv.w + ')');
        }

        // 2. Foresight road-hazard feeds recreate as HUD pills even alongside concurrent stock slot 0x321 popup
        const tracker = new HudAlertTracker({ disableFileLog: true });
        const hudNavWith321 = { routeActive: false, slot321Active: true, slot321Content: '0x1000600', hudSlots: '0x321:2' };
        const hudNavClear = { routeActive: false, slot321Active: false, slot321Content: '', hudSlots: '' };

        // 2a. ConnectedForesight.backendDataRoadCondition + concurrent 0x321 -> shows recreated HAZARD pill (no yield!)
        const rcDec = decodeConnectedRoadCondition([{ backendDataRoadConditionEventtype: 6, backendDataRoadConditionUnit: 0, backendDataRoadConditionDistance: 180, backendDataRoadConditionOccurProbability: 90 }]);
        assert.strictEqual(rcDec.active, true);
        assert.strictEqual(rcDec.metres, 180);
        tracker.feedConnectedRoadCondition([{ backendDataRoadConditionEventtype: 6, backendDataRoadConditionUnit: 0, backendDataRoadConditionDistance: 180, backendDataRoadConditionOccurProbability: 90 }], 5000);
        const sRc321 = tracker.snapshot(5000, { mode: 'show_and_yield', units: unitsMod.METRIC_PRESET, hudNav: hudNavWith321 });
        assert.strictEqual(sRc321.yieldHud, false, 'Concurrent 0x321 must NOT yield away recreated ConnectedForesight road hazard');
        assert(sRc321.activeAlert && sRc321.activeAlert.icon === 'hazard' && sRc321.activeAlert.presentation === 'pill_only');
        assert.strictEqual(sRc321.activeAlert.dist, '200');
        // yield_only mode still yields cleanly
        assert.strictEqual(tracker.snapshot(5000, { mode: 'yield_only', units: unitsMod.METRIC_PRESET, hudNav: hudNavWith321 }).yieldHud, true);
        tracker.feedConnectedRoadCondition([{ backendDataRoadConditionEventtype: 0, backendDataRoadConditionDistance: 1023 }], 5100);

        // 2b. Standalone 0x321 (unrelated stock HUD popup like Media list) with NO road hazard -> still yields safely!
        const sOnly321 = tracker.snapshot(5200, { mode: 'show_and_yield', units: unitsMod.METRIC_PRESET, hudNav: hudNavWith321 });
        assert.strictEqual(sOnly321.yieldHud, true, 'Standalone 0x321 without road-hazard feed must still yield');
        assert.strictEqual(sOnly321.yieldReason, 'hud_popup_0x321');

        // 2c. ITSTraffic.popupMessage decodes TRAFFIC, SAFETY & EMERGENCY into HUD pills instead of yielding
        assert.strictEqual(decodeItsPopup([true, { popupType: 'TRAFFIC' }]).icon, 'traffic');
        assert.strictEqual(decodeItsPopup([true, { popupType: 'EMERGENCY' }]).severity, 'red');
        tracker.feedItsPopup([true, { popupType: 'SAFETY' }], 7000);
        const sIts = tracker.snapshot(7000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: hudNavClear });
        assert.strictEqual(sIts.yieldHud, false);
        assert(sIts.activeAlert && sIts.activeAlert.icon === 'hazard' && sIts.activeAlert.presentation === 'pill_only');
        tracker.feedItsPopup([false], 7100);

        // 2d. ADAS.navGraphSpeedHazardEvent decodes distance band & recreates as non-yielding pill
        const adasDec = decodeAdasHazard({ iDHazardEvent1: 'HAZARD_EVENT_ID3', offsetHazardEvent1: 'WERT_145_BIS_182' });
        assert.strictEqual(adasDec.active, true);
        assert.strictEqual(adasDec.metres, 163);
        tracker.feedAdasHazard({ iDHazardEvent1: 'HAZARD_EVENT_ID3', offsetHazardEvent1: 'WERT_145_BIS_182' }, 7200);
        const sAdas = tracker.snapshot(7200, { mode: 'show_and_yield', units: unitsMod.METRIC_PRESET, hudNav: hudNavClear });
        assert.strictEqual(sAdas.yieldHud, false);
        assert(sAdas.activeAlert && sAdas.activeAlert.icon === 'hazard' && sAdas.activeAlert.metres === 163);
        tracker.feedAdasHazard({ iDHazardEvent1: 'CURRENTLY_NO_HAZARD_EVENT_AVAILABLE' }, 7300);

        // 2e. DisplayForesight driver takeover still ALWAYS yields unconditionally even when a road hazard is active
        tracker.feedDisplayForesight({ dispForesightEvent: 'SPEED_BUMB', dispSpeedForesightDistance: 120, dispTakeOverRequestReason: 2 }, 7400);
        const sTo = tracker.snapshot(7400, { mode: 'show_and_yield', units: unitsMod.METRIC_PRESET, hudNav: hudNavClear });
        assert.strictEqual(sTo.yieldHud, true);
        assert.strictEqual(sTo.safetyYield, true);
        assert.strictEqual(sTo.yieldReason, 'safety_takeover');
    });

    await test('74. Overview CCU focus skips top cards (switch + bottom link only) & 1-line compact HUD headway', () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const { OverlayRenderer, formatLeadHeadwayParts } = require(path.join(APP_DIR, 'overlay_renderer'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', alerts: [] },
            }),
        });

        // 1. Overview (Home Hub) CCU focus order: skip top card containers; focus ONE whole toggle + bottom settings link per card + 2 bottom cards
        cid.goHome();
        cid.renderToSurface(cid._rec);
        const fHits = cid._focusableHits();
        // Card 1: 1 whole toggle + 1 footer = 2; Card 2: 2; Card 3: 2; Bottom row: 2 => 8 total
        assert.strictEqual(fHits.length, 8, 'Overview must have 8 CCU focus targets (whole toggle + bottom link per card + 2 utility cards), got ' + fHits.length);
        // None of the 3 top cards' full-height container (h > 250) may be focusable
        assert(!fHits.some((h) => h.h > 250), 'Top shelf card containers must NOT be focusable via iDrive CCU');
        // Pressing CCU on whole 3-option Cluster toggle (index 0) cycles panel_only -> map_only -> off -> panel_only
        assert.strictEqual(fHits[0].segmentBar, true, 'Index 0 must be whole Cluster mode toggle');
        fHits[0].action();
        assert.strictEqual(vals.clusterSlotMode, 'map_only', 'Pressing whole Cluster toggle once must cycle Full -> Map Only');
        cid.renderToSurface(cid._rec);
        cid._focusableHits()[0].action();
        assert.strictEqual(vals.clusterSlotMode, 'off', 'Pressing whole Cluster toggle again must cycle Map Only -> Off');
        // Touching the first segment directly still picks Full immediately (touch hits remain per-cell!)
        const segBar = cid._focusableHits()[0];
        cid.handleTouch('down', segBar.x + 20, segBar.y + 20);
        cid.handleTouch('up', segBar.x + 20, segBar.y + 20);
        assert.strictEqual(vals.clusterSlotMode, 'panel_only', 'Direct touch tap on Full cell must still select Full directly');
        // Pressing CCU on whole 2-option HUD toggle (index 2) toggles on -> off -> on in a single click
        cid.renderToSurface(cid._rec);
        const f2 = cid._focusableHits();
        assert.strictEqual(f2[2].segmentBar, true, 'Index 2 must be whole HUD On/Off toggle');
        f2[2].action();
        assert.strictEqual(vals.hudMode, 'off', 'Pressing whole HUD toggle must switch On -> Off');
        cid.renderToSurface(cid._rec);
        cid._focusableHits()[2].action();
        assert.strictEqual(vals.hudMode, 'on', 'Pressing whole HUD toggle again must switch Off -> On');
        // Card 1 footer link is index 1 (right after whole Cluster toggle), and clicking it opens 'cluster'
        assert(f2[1].h <= 80 && f2[1].y >= 300, 'Index 1 must be Card 1 bottom settings link');
        f2[1].action();
        assert.strictEqual(cid.view, 'cluster', 'Activating Card 1 bottom settings link must open Cluster view');
        // Touching the top card header area still opens the view even though card container is non-focusable
        cid.goHome();
        cid.renderToSurface(cid._rec);
        cid.handleTouch('down', 120, 60);
        cid.handleTouch('up', 120, 60);
        assert.strictEqual(cid.view, 'cluster', 'Touch tap on top card body must still open Cluster view');

        // 2. HUD Lead-Car Headway compact mode is strictly 1 line (time only; no second line)
        const lead = { active: true, gapM: 36, headwaySec: 1.8, relSpeedKmh: -10 };
        const fullParts = formatLeadHeadwayParts(lead, unitsMod.US_PRESET, 'full');
        const compParts = formatLeadHeadwayParts(lead, unitsMod.US_PRESET, 'compact');
        assert.strictEqual(fullParts.primaryStr, '1.8s');
        assert(fullParts.secDistStr.indexOf('ft') > 0 && fullParts.deltaStr.indexOf('mph') > 0, 'Full mode must show distance + closing speed');
        assert.strictEqual(fullParts.singleLine, false);
        assert.strictEqual(compParts.primaryStr, '1.8s');
        assert.strictEqual(compParts.secDistStr, '', 'Compact mode must omit second-line distance');
        assert.strictEqual(compParts.deltaStr, '', 'Compact mode must omit closing speed');
        assert.strictEqual(compParts.singleLine, true);

        // Verify _paintHudHeadway compact leaves bottom rows (y >= 34) completely clear vs full drawing Row 2 at y=36
        const r = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
        const model = {
            lang: 'en',
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', isEv: true, engineOn: false, mode: 'ev_drive', alerts: [], alertsByPage: {} },
            efficiency: { evKmPerKwh: 5.5 },
            telemetry: { speedKmh: 72, rpm: 0, stage: 'D', gear: 4, leadVehicle: lead },
        };
        const countBottomRows = (cv) => {
            let n = 0;
            for (let py = 33; py < cv.h; py++) {
                for (let px = 0; px < cv.w; px++) {
                    if (cv.d[(py * cv.w + px) * 4 + 3] > 60) n++;
                }
            }
            return n;
        };
        r.render(model, { clusterSlotMode: 'off', hudMode: 'on', hudHeadway: 'full' }, 1000);
        const fullBot = countBottomRows(r.layers.hud_headway.cv);
        assert(fullBot > 40, 'Full headway mode must render Row 2 in bottom rows, got ' + fullBot);
        r.render(model, { clusterSlotMode: 'off', hudMode: 'on', hudHeadway: 'compact' }, 1250);
        const compBot = countBottomRows(r.layers.hud_headway.cv);
        assert.strictEqual(compBot, 0, 'Compact 1-line headway mode must leave bottom rows empty, got ' + compBot);

        // 3. HUD headway preview cards in CID UI have no green ACC car icon inside preview area
        cid.openView('hud');
        const hudCv = cid.renderToCanvas();
        let greenAccPx = 0;
        // Scan left column preview cards area (x=340..1080, y=320..520) for green ACC car rgb(52,211,153)
        for (let py = 320; py < Math.min(540, hudCv.h); py++) {
            for (let px = 340; px < Math.min(1080, hudCv.w); px++) {
                const o = (py * hudCv.w + px) * 4;
                if (hudCv.d[o + 1] > 100 && hudCv.d[o + 1] > hudCv.d[o] + 40 && hudCv.d[o + 1] > hudCv.d[o + 2] + 15) {
                    greenAccPx++;
                }
            }
        }
        assert.strictEqual(greenAccPx, 0, 'Headway preview cards must not draw green ACC car icon, found ' + greenAccPx + ' green px');
    });

    await test('75. CPU optimizations: textOutlined 2-pass cache, partial Media progress strip & row-band diffing', () => {
        const { Canvas } = require(path.join(APP_DIR, 'lib/canvas'));
        const { OverlayRenderer, changes } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
        const { buildStockDefaultCover } = require(path.join(APP_DIR, 'image_decode'));

        // 1. Canvas.textOutlined renders crisp foreground + dark outline halo cleanly for left/center/right align
        const cv = new Canvas(220, 64);
        const wOut = cv.textOutlined('4.8 mi/kWh', 110, 40, 22, '#38c7ff', [0, 0, 0, 215], 1, { font: 'bold', align: 'center' });
        assert(wOut > 50, 'textOutlined must return measured text width');
        let fgPx = 0, darkPx = 0;
        for (let i = 0; i < cv.d.length; i += 4) {
            if (cv.d[i + 3] > 100) {
                if (cv.d[i + 2] > 150) fgPx++;
                else if (cv.d[i] < 40 && cv.d[i + 1] < 40 && cv.d[i + 2] < 40) darkPx++;
            }
        }
        assert(fgPx > 80 && darkPx > 80, 'textOutlined must paint both foreground glyph pixels and dark outline halo');

        // 2. changes() row-band diffing only scans rows [y0, y1)
        const bA = Buffer.alloc(100 * 100 * 4);
        const bB = Buffer.alloc(100 * 100 * 4);
        bB[(10 * 100 + 20) * 4 + 3] = 255; // change at row 10 (outside band 50..80)
        bB[(65 * 100 + 40) * 4 + 3] = 255; // change at row 65 (inside band 50..80)
        const bandRect = changes(bA, bB, 100, 100, 50, 80);
        assert.deepStrictEqual(bandRect, { x: 40, y: 65, w: 1, h: 1 }, 'Row-band changes() must isolate changes inside [y0, y1)');

        // 3. paginateTitle caches split layout on cv._titlePageCache
        const pCv = new Canvas(400, 60);
        const p0 = paginateTitle(pCv, 'Bohemian Rhapsody - Remastered 2011 Extended Edition', 260, [36, 32, 28], 28, 0);
        const p1 = paginateTitle(pCv, 'Bohemian Rhapsody - Remastered 2011 Extended Edition', 260, [36, 32, 28], 28, 4000);
        assert(p0.pages > 1 && p1.page === 1 && p0.text !== p1.text, 'Paginated title must advance pages');
        assert(pCv._titlePageCache && pCv._titlePageCache.size === 1, 'paginateTitle must cache layout on Canvas');

        // 4. Media widget 1 Hz progress tick uses fast partial strip update & matches full repaint pixel-for-pixel!
        const cover = buildStockDefaultCover('comfort', true);
        class FakeCR {
            constructor() { this.ready = true; this.targets = 'panel hud'; this._id = 0; }
            on() {} connect() {} close() {}
            image() { return ++this._id; }
            set() {}
            pixels() {}
        }
        const rPart = new OverlayRenderer({ allowPanel: true, ClusterRender: FakeCR, log: { info() {}, warn() {}, error() {} } });
        rPart.connect();
        let fullCalls = 0, partCalls = 0;
        const origFull = rPart._paintRightMedia.bind(rPart);
        const origPart = rPart._paintRightMediaProgressOnly.bind(rPart);
        rPart._paintRightMedia = function () { fullCalls++; return origFull.apply(this, arguments); };
        rPart._paintRightMediaProgressOnly = function () { partCalls++; return origPart.apply(this, arguments); };

        const cfg = { clusterSlotMode: 'panel_only', hudMode: 'off', widgetMedia: true, widgetTrip: false };
        const mkModel = (elSec) => ({
            lang: 'en',
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', isEv: true, engineOn: false, mode: 'ev_drive', alerts: [], alertsByPage: {} },
            efficiency: { evKmPerKwh: 5.0 },
            telemetry: {
                speedKmh: 0, rpm: 0, stage: 'P', program: 'P', driveMode: 'comfort',
                media: {
                    active: true, playing: true, title: 'Short Track', artist: 'Artist', source: 'CarPlay',
                    cover, coverRev: 1, totalSec: 200, elapsedSec: elSec, remainSec: 200 - elSec, frac: elSec / 200, trackSinceMs: 1000, bcStep: 0,
                },
            },
        });
        rPart.render(mkModel(20), cfg, 10000);
        rPart.render(mkModel(21), cfg, 11000);
        rPart.render(mkModel(22), cfg, 12000);
        assert.strictEqual(fullCalls, 1, 'Same track must only run full _paintRightMedia once');
        assert.strictEqual(partCalls, 2, 'Subsequent 1s progress ticks must use fast _paintRightMediaProgressOnly');

        // Verify partial repaint result is 100% pixel-identical to a fresh full repaint at elapsedSec=22!
        const rRef = new OverlayRenderer({ allowPanel: true, ClusterRender: FakeCR, log: { info() {}, warn() {}, error() {} } });
        rRef.connect();
        rRef.render(mkModel(22), cfg, 12000);
        assert.strictEqual(
            Buffer.compare(Buffer.from(rPart.layers.right_widget.cv.d), Buffer.from(rRef.layers.right_widget.cv.d)),
            0,
            'Fast partial progress-strip Media repaint must be 100% pixel-identical to full repaint'
        );
    });

    /* 76. G30 GuidanceRenderedContent: live viewContentChanged HIGH_GUIDING survives always-NONE getViewContent & absorbs recalculation dips */
    await test('GuidanceRenderedContent push HIGH_GUIDING is never clobbered by always-NONE getViewContent and absorbs recalculation dips', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-grc-test-'));
        const crFile = path.join(tmpDir, 'status.txt');
        const wazeFile = path.join(tmpDir, 'waze.json');
        fs.writeFileSync(crFile, 'slot 0x323 status 2: 0x1000400 class 0 map 1\nslot 0x302 status 0: 0x0 class 0 map 0\n');

        let getViewContentCalls = 0;
        let getViewConfigCalls = 0;
        let viewContentChangedCb = null;
        let guidanceHandlers = null;
        let rcHandlers = null;
        const fakeRcProxy = { id: 'grc_proxy' };

        const fakeCtx = {
            signals: {
                watch(iface, inst, handlers) {
                    if (iface === 'de.bmw.infotainment.navigation.guiding.Guidance') {
                        guidanceHandlers = handlers;
                        return Promise.resolve({ proxy: { id: 'g_proxy' }, shutdown() {} });
                    }
                    if (iface === 'de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent') {
                        rcHandlers = handlers;
                        // Simulate initial registeredViews getter firing right before watch resolves
                        if (handlers.registeredViews) handlers.registeredViews(['HUD.RB.All', 'IC.RB.All']);
                        return Promise.resolve({ proxy: fakeRcProxy, shutdown() {} });
                    }
                    return Promise.resolve({ proxy: { id: iface }, shutdown() {} });
                },
                on(px, evName, cb) {
                    if (px === fakeRcProxy && evName === 'viewContentChanged') {
                        viewContentChangedCb = cb;
                    }
                    return Promise.resolve();
                },
                call(px, method, params) {
                    if (px === fakeRcProxy && method === 'getViewConfig') {
                        getViewConfigCalls++;
                        if (params.viewId === 'HUD.RB.All') {
                            return Promise.resolve({
                                GenericListError: 'NO_ERROR',
                                viewConfig: {
                                    targetUI: 'HUD',
                                    options: [
                                        { allowedTypes: [{ contentType: 'HIGH_GUIDING' }], sceneConfig: { possibleSceneIds: [0x01000200] } },
                                        { allowedTypes: [{ contentType: 'JUNCTION_VIEW' }], sceneConfig: { possibleSceneIds: [0x01000201] } },
                                    ],
                                },
                            });
                        }
                        return Promise.resolve({
                            GenericListError: 'NO_ERROR',
                            viewConfig: {
                                targetUI: 'IC',
                                options: [{ allowedTypes: [{ contentType: 'HIGH_GUIDING' }], sceneConfig: { possibleSceneIds: [0x01000300] } }],
                            },
                        });
                    }
                    if (px === fakeRcProxy && method === 'getViewContent') {
                        getViewContentCalls++;
                        // Exact BMW G30 ID7 quirk: getViewContent ALWAYS returns NONE / scene 0 even while HIGH_GUIDING is active!
                        return Promise.resolve({
                            GenericListError: 'NO_ERROR',
                            viewContent: {
                                ramsesSceneId: 0,
                                occurrenceId: 0,
                                type: { contentType: 'NONE', options: [] },
                            },
                        });
                    }
                    return Promise.resolve({});
                },
            },
        };

        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile, miniMapExitHoldMs: 1200 });
        nt.start(fakeCtx, { info() {}, warn() {} });
        await new Promise((r) => setTimeout(r, 40));

        assert(viewContentChangedCb, 'NavTracker must subscribe to GuidanceRenderedContent.viewContentChanged');
        assert.strictEqual(getViewConfigCalls, 2, 'Should query getViewConfig once per registered view');
        assert.strictEqual(getViewContentCalls, 1, 'Should seed getViewContent at most once for HUD view');
        assert.strictEqual(nt.hudViewSeen, true);

        // Activate BMW built-in route
        guidanceHandlers.guidanceState('ACTIVE');
        guidanceHandlers.guidingProvider('NONE');

        // Push IC HIGH_GUIDING first -> must NOT yield HUD
        viewContentChangedCb({
            viewId: 'IC.RB.All',
            viewContent: { ramsesSceneId: 0x01000300, type: { contentType: 'HIGH_GUIDING', options: ['ALWAYS_ON'] } },
        });
        let snap = nt.snapshot(Date.now());
        assert.strictEqual(snap.miniMapActive, false, 'IC.RB.All HIGH_GUIDING must never trigger HUD mini-map yield');

        // Push real G30 HUD.RB.All HIGH_GUIDING (first sentinel 0xffffffff, then 0x01000200)
        viewContentChangedCb({
            viewId: 'HUD.RB.All',
            viewContent: { ramsesSceneId: 0xffffffff, occurrenceId: 1, type: { contentType: 'HIGH_GUIDING', options: ['MINI_LABELS'] } },
        });
        viewContentChangedCb({
            viewId: 'HUD.RB.All',
            viewContent: { ramsesSceneId: 0x01000200, occurrenceId: 2, type: { contentType: 'HIGH_GUIDING', options: ['MINI_LABELS'] } },
        });

        // Wait past the 1000 ms ask() interval — previously getViewContent() ran here and wiped HIGH_GUIDING to NONE!
        await new Promise((r) => setTimeout(r, 1150));
        assert.strictEqual(getViewContentCalls, 1, 'ask() must NEVER periodically poll getViewContent() and clobber push state');
        snap = nt.snapshot(Date.now());
        assert.strictEqual(snap.miniMapActive, true, 'HUD HIGH_GUIDING must remain active past 1s ask() interval');
        assert.strictEqual(snap.miniMapReason, 'bmw_high_guiding');
        assert(/HUD\.RB\.All=HIGH_GUIDING\s*\(ev=\d+\)/.test(snap.grcDiag), 'grcDiag should expose live view state & event count: ' + snap.grcDiag);

        nt.stop();

        // Deterministic exit-hold (1200 ms) verification for recalculation / back-to-back intersection dips
        const nt2 = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile, miniMapExitHoldMs: 1200 });
        nt2.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt2.feedRenderedConfig('HUD.RB.All', { viewConfig: { targetUI: 'HUD' } });
        nt2.feedRenderedContent('HUD.RB.All', { ramsesSceneId: 0x01000200, type: { contentType: 'HIGH_GUIDING' } }, 5000);
        assert.strictEqual(nt2.snapshot(5000, 5000).miniMapActive, true);

        // Brief NONE dip at t=10000 -> stays yielded during 1200 ms hold (e.g. t=10600, 600 ms recalculation gap)
        nt2.feedRenderedContent('HUD.RB.All', { ramsesSceneId: 0x01000200, type: { contentType: 'NONE' } }, 10000);
        // IC update during the hold must not clear or extend the HUD hold
        nt2.feedRenderedContent('IC.RB.All', { ramsesSceneId: 0x01000300, type: { contentType: 'HIGH_GUIDING' } }, 10050);
        assert.strictEqual(nt2.snapshot(10600, 10600).miniMapActive, true, 'Recalculation NONE dip < 1200ms must stay yielded without flicker');
        assert.strictEqual(nt2.snapshot(10600, 10600).miniMapReason, 'bmw_high_guiding');

        // Mini-map resumes at t=10750 -> hold cancelled cleanly
        nt2.feedRenderedContent('HUD.RB.All', { ramsesSceneId: 0x01000200, type: { contentType: 'HIGH_GUIDING' } }, 10750);
        assert.strictEqual(nt2.snapshot(10750, 10750).miniMapActive, true);

        // Final NONE at t=20000 -> clears cleanly once 1200 ms hold elapses
        nt2.feedRenderedContent('HUD.RB.All', { ramsesSceneId: 0x01000200, type: { contentType: 'NONE' } }, 20000);
        assert.strictEqual(nt2.snapshot(21100, 21100).miniMapActive, true, 'Still inside 1200ms hold at +1100ms');
        assert.strictEqual(nt2.snapshot(21250, 21250).miniMapActive, false, 'Must restore HUD cleanly after 1200ms hold');

        // Ending the route clears any active mini-map or exit hold immediately
        nt2.feedRenderedContent('HUD.RB.All', { ramsesSceneId: 0x01000200, type: { contentType: 'HIGH_GUIDING' } }, 22000);
        assert.strictEqual(nt2.snapshot(22000, 22000).miniMapActive, true);
        nt2.feedField('guidance', 'guidanceState', 'INACTIVE', 22100);
        assert.strictEqual(nt2.snapshot(22100, 22100).miniMapActive, false, 'Ending route must immediately release HUD');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 77. CID UI: identical-frame skip + ackInput at slider bounds prevents mgu-render deaf watchdog */
    await test('77. CID UI skips identical GPU frames and acks no-op boundary inputs via CLAIM', () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        vals.hudNudgeX = 40; // already at max (+40)
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        let framesSent = 0;
        let acksSent = 0;
        const fakeGpu = {
            ready: true,
            native: true,
            visible: true,
            waiting: false,
            info: { modes: ['embed'], touch: true, controller: true, embedBox: { x: 108, y: 82, w: 1796, h: 632 } },
            on() {},
            connect() {},
            close() {},
            mode() {},
            place() {},
            fps() {},
            claim() {},
            show() {},
            grab() {},
            alive() {},
            atlas() {},
            frameWords() { framesSent++; },
            ackInput() { acksSent++; },
        };
        const cid = new CidUi({
            settings,
            spec: appSpec,
            gpu: fakeGpu,
            getLang: () => 'en',
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: unitsMod.US_PRESET, profile: { vehicleType: 'phev', alerts: [] } }),
        });
        cid._gpuReady = true;
        cid.mode = 'embed';
        cid.shown = true;
        cid.openView('hud');
        const initialFrames = framesSent;
        assert.strictEqual(initialFrames, 1, 'Initial openView should emit 1 GPU frame');

        // Enter slider edit mode on hudNudgeX (already at max +40) and rotate +1 four times
        const focusables = cid._focusableHits();
        const hudXIdx = focusables.findIndex((h) => h.sliderRow && h.sliderRow.key === 'hudNudgeX');
        cid.ccuActive = true;
        cid.focusIdx = hudXIdx;
        cid.handleCcu({ knob: 10, press: 0, tilt: 0 });
        cid.handleCcu({ knob: 10, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 10, press: 0, tilt: 0 });
        const beforeBoundaryFrames = framesSent;
        const beforeBoundaryAcks = acksSent;
        for (let k = 1; k <= 4; k++) {
            cid.handleCcu({ knob: 10 + k, press: 0, tilt: 0 });
        }
        assert.strictEqual(framesSent, beforeBoundaryFrames, 'No-op boundary turns must not send duplicate identical M_FRAMEs');
        assert.strictEqual(acksSent, beforeBoundaryAcks + 4, 'Every no-op boundary turn must call ackInput() to reset mgu-render deaf watchdog');
    });

    /* 78. CID UI: async optimistic setting commits + trailing slider debounce */
    await test('78. CID UI paints GPU frame before async settings commit and debounces continuous sliders', async () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        vals.hudNudgeX = 0;
        const events = [];
        let setCalls = 0;
        let cidRef = null;
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => {
                setCalls++;
                vals[k] = v;
                events.push('set:' + k + '=' + v);
                if (cidRef) cidRef.onSettingsChanged();
            },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        let framesSent = 0;
        const fakeGpu = {
            ready: true,
            native: true,
            visible: true,
            waiting: false,
            info: { modes: ['embed'], touch: true, controller: true, embedBox: { x: 108, y: 82, w: 1796, h: 632 } },
            on() {}, connect() {}, close() {}, mode() {}, place() {}, fps() {},
            claim() {}, show() {}, grab() {}, alive() {}, atlas() {}, ackInput() {},
            frameWords() {
                framesSent++;
                events.push('frame#' + framesSent);
            },
        };
        const cid = new CidUi({
            settings,
            spec: appSpec,
            gpu: fakeGpu,
            sliderDebounceMs: 60,
            getLang: () => (vals.language === 'es' ? 'es' : 'en'),
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: unitsMod.US_PRESET, profile: { vehicleType: 'phev', alerts: [] } }),
        });
        cidRef = cid;
        cid._gpuReady = true;
        cid.mode = 'embed';
        cid.shown = true;
        cid.openView('hud');
        events.length = 0;
        setCalls = 0;

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));

        // 1) Discrete toggle must flush GPU frame synchronously BEFORE settings.set() executes on the next tick,
        //    and committing a non-derived key must NOT trigger a redundant duplicate redraw.
        cid._setSetting('hudMode', 'off');
        assert.strictEqual(cid._getSetting('hudMode'), 'off', 'CID UI must reflect new toggle state immediately');
        assert.strictEqual(vals.hudMode, 'on', 'settings.set() must be deferred off the UI paint path');
        assert.strictEqual(setCalls, 0, 'Zero synchronous settings.set() calls before GPU frame');
        assert.strictEqual(events.length, 1, 'Exactly one immediate GPU frame must be emitted');
        assert(events[0].startsWith('frame#'), 'GPU frame must precede settings.set()');

        await wait(20);
        assert.strictEqual(vals.hudMode, 'off', 'Deferred toggle must persist asynchronously');
        assert.strictEqual(setCalls, 1, 'Toggle must commit exactly once');
        assert.strictEqual(events.length, 2, 'Self-commit of non-derived key must not trigger redundant redraw');
        assert.strictEqual(events[1], 'set:hudMode=off');

        // Restore HUD on for slider test
        cid._setSetting('hudMode', 'on');
        await wait(20);

        // 2) Rapid rotary slider ticks must update CID GPU frames smoothly with 0 mid-slide commits,
        //    then commit ONCE after the debounce window settles.
        const focusables = cid._focusableHits();
        const hudXIdx = focusables.findIndex((h) => h.sliderRow && h.sliderRow.key === 'hudNudgeX');
        assert(hudXIdx >= 0, 'HUD view must contain hudNudgeX slider row');
        cid.ccuActive = true;
        cid.focusIdx = hudXIdx;
        cid.handleCcu({ knob: 20, press: 0, tilt: 0 });
        cid.handleCcu({ knob: 20, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 20, press: 0, tilt: 0 });

        const framesBeforeSlide = framesSent;
        setCalls = 0;
        for (let k = 1; k <= 4; k++) {
            cid.handleCcu({ knob: 20 + k, press: 0, tilt: 0 });
        }
        assert.strictEqual(cid._getSetting('hudNudgeX'), 40, 'Optimistic slider readout must hit +40 immediately across 4 ticks');
        assert.strictEqual(framesSent, framesBeforeSlide + 4, 'Every distinct slider tick must emit an immediate GPU frame');
        assert.strictEqual(setCalls, 0, 'Rapid slider ticks must NOT call settings.set() mid-slide');
        assert.strictEqual(vals.hudNudgeX, 0, 'Underlying settings must remain untouched while sliding');

        await wait(90);
        assert.strictEqual(setCalls, 1, 'Slider must commit exactly once after debounce settles');
        assert.strictEqual(vals.hudNudgeX, 40, 'Debounced slider commit must persist final value +40');

        // 3) Rotating again and exiting edit mode via CCU click must flush immediately (well before debounceMs)
        setCalls = 0;
        cid.handleCcu({ knob: 23, press: 0, tilt: 0 }); // 40 -> 30
        cid.handleCcu({ knob: 22, press: 0, tilt: 0 }); // 30 -> 20
        assert.strictEqual(setCalls, 0, 'Still debounced before edit exit');
        cid.handleCcu({ knob: 22, press: 1, tilt: 0 }); // click exits edit mode -> reschedules flush to 0ms
        cid.handleCcu({ knob: 22, press: 0, tilt: 0 });
        await wait(15);
        assert.strictEqual(setCalls, 1, 'Exiting slider edit mode must commit final value right away');
        assert.strictEqual(vals.hudNudgeX, 20);

        // 4) Touch slider drag debounces during move and flushes immediately on touch up (scroll hudNudgeY into view first)
        cid.detailScroll = cid.detailMaxScroll;
        cid.requestRedraw();
        const hudYSlider = cid.hits.find((h) => h.slider && h.slider.key === 'hudNudgeY');
        assert(hudYSlider, 'HUD view must expose touch slider hit for hudNudgeY');
        setCalls = 0;
        const framesBeforeDrag = framesSent;
        cid.handleTouch('down', hudYSlider.slider.trackX + Math.round(hudYSlider.slider.trackW * 0.625), hudYSlider.y + 10);
        cid.handleTouch('move', hudYSlider.slider.trackX + Math.round(hudYSlider.slider.trackW * 0.75), hudYSlider.y + 10);
        cid.handleTouch('move', hudYSlider.slider.trackX + Math.round(hudYSlider.slider.trackW * 0.875), hudYSlider.y + 10);
        assert.strictEqual(cid._getSetting('hudNudgeY'), 30, 'Optimistic touch drag must track finger immediately');
        assert(framesSent >= framesBeforeDrag + 3, 'Touch slider drag must emit immediate GPU frames');
        assert.strictEqual(setCalls, 0, 'Touch slider drag must NOT call settings.set() mid-drag');
        cid.handleTouch('up', hudYSlider.slider.trackX + Math.round(hudYSlider.slider.trackW * 0.875), hudYSlider.y + 10);
        await wait(15);
        assert.strictEqual(setCalls, 1, 'Lifting finger after touch slider drag must flush immediately');
        assert.strictEqual(vals.hudNudgeY, 30);

        // 5) Derived key (language) on System screen updates row optimistically & still redraws in new locale after commit
        cid.openView('system');
        const framesBeforeLang = framesSent;
        cid._setSetting('language', 'es');
        const framesAfterOptLang = framesSent;
        assert.strictEqual(framesAfterOptLang, framesBeforeLang + 1, 'Optimistic language row update emits 1 frame');
        await wait(20);
        assert.strictEqual(vals.language, 'es');
        assert.strictEqual(framesSent, framesAfterOptLang + 1, 'Derived model key (language) must redraw once after commit');

        // 6) Hiding CID UI synchronously flushes any pending slider commit so no change is ever dropped
        cid.sliderDebounceMs = 500;
        cid._setSetting('hudNudgeY', 10, { debounceMs: 500 });
        assert.strictEqual(vals.hudNudgeY, 30);
        cid._hideNow();
        assert.strictEqual(vals.hudNudgeY, 10, '_hideNow() must flush pending debounced settings synchronously');
    });

    /* 79. NavTracker: BMW GuidingStep (GS31/GS32) mini-map yield while slot 0x323 silences HUD.RB.All */
    await test('79. NavTracker yields HUD mini-map on BMW GuidingStep GS31/GS32 when HUD.RB.All options are empty', () => {
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const nt = new NavTracker({ crStatusPath: '/nonexistent', wazeStatusPath: '/nonexistent', miniMapExitHoldMs: 1200 });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        // Simulate Pass 2 real car behavior: while Cluster+ holds 0x323, BMW sends options: [] and 0 HUD.RB.All events
        nt.feedRenderedConfig('HUD.RB.All', { viewConfig: { targetUI: 'HUD', options: [] } });

        const mkTurn = (uid, gs, dir, dist, unit) => ({
            viewContent: [{
                eventsInView: [{
                    intersection: {
                        uid: String(uid),
                        guidingStep: gs,
                        direction: dir || 'LEFT',
                        formattedDistance: { distance: String(dist || '600'), unit: unit || 'FEET', rawDistance: 180 },
                        description: { elements: [{ text: 'Main St' }] },
                    },
                }],
            }],
        });

        // GS0 / GS1 / GS2 keep Cluster+ HUD active
        nt.feedEvents(mkTurn(1, 'GS0', 'RIGHT', '4.5', 'MILE_US'), 2000, 2000);
        assert.strictEqual(nt.snapshot(2000, 2000).miniMapActive, false, 'GS0 must not yield HUD');
        nt.feedEvents(mkTurn(1, 'GS1', 'RIGHT', '1.2', 'MILE_US'), 3000, 3000);
        assert.strictEqual(nt.snapshot(3000, 3000).miniMapActive, false, 'GS1 must not yield HUD');
        nt.feedEvents(mkTurn(1, 'GS2', 'RIGHT', '0.3', 'MILE_US'), 4000, 4000);
        assert.strictEqual(nt.snapshot(4000, 4000).miniMapActive, false, 'GS2 must not yield HUD');

        // GS31 -> yields immediately even though HUD.RB.All never pushed HIGH_GUIDING
        nt.feedEvents(mkTurn(1, 'GS31', 'RIGHT', '600', 'FEET'), 5000, 5000);
        let snap = nt.snapshot(5000, 5000);
        assert.strictEqual(snap.miniMapActive, true, 'BMW GS31 must yield HUD for intersection mini-map');
        assert.strictEqual(snap.miniMapReason, 'bmw_gs31');
        assert.strictEqual(snap.guidingStep, 'GS31');
        assert(snap.grcDiag.indexOf('GS=GS31') >= 0, 'Diagnostics grcDiag must include GS=GS31: ' + snap.grcDiag);

        // GS32 continues seamlessly
        nt.feedEvents(mkTurn(1, 'GS32', 'RIGHT', '200', 'FEET'), 6000, 6000);
        snap = nt.snapshot(6000, 6000);
        assert.strictEqual(snap.miniMapActive, true, 'BMW GS32 must stay yielded');
        assert.strictEqual(snap.miniMapReason, 'bmw_gs32');

        // Brief 1s empty-list gap between consecutive turns stays yielded during 1200ms hold (no flicker)
        nt.feedEvents({ viewContent: [{ eventsInView: [] }] }, 7000, 7000);
        assert.strictEqual(nt.snapshot(7800, 7800).miniMapActive, true, '1s empty-list gap between consecutive turns must stay yielded');
        nt.feedEvents(mkTurn(2, 'GS31', 'LEFT', '400', 'FEET'), 8000, 8000);
        assert.strictEqual(nt.snapshot(8000, 8000).miniMapActive, true, 'Back-to-back GS31 turn resumes without flicker');

        // Explicit transition to GS1 after finishing turn restores Cluster+ HUD immediately
        nt.feedEvents(mkTurn(3, 'GS1', 'LEFT', '0.6', 'MILE_US'), 9000, 9000);
        assert.strictEqual(nt.snapshot(9000, 9000).miniMapActive, false, 'Explicit GS1 after turn must restore Cluster+ HUD immediately');

        // STRAIGHT_ON and CarPlay must never trigger BMW GuidingStep mini-map yield
        nt.feedEvents(mkTurn(4, 'GS31', 'STRAIGHT_ON', '200', 'FEET'), 10000, 10000);
        assert.strictEqual(nt.snapshot(10000, 10000).miniMapActive, false, 'STRAIGHT_ON must not trigger mini-map yield');

        const ntCp = new NavTracker({ crStatusPath: '/nonexistent', wazeStatusPath: '/nonexistent' });
        ntCp.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        ntCp.feedEvents(mkTurn(5, 'GS32', 'LEFT', '200', 'FEET'), 2000, 2000);
        assert.strictEqual(ntCp.snapshot(2000, 2000).miniMapActive, false, 'CarPlay must never yield on BMW GuidingStep');
    });

    await test('Startup-only BMW ID7 powertrain & gearbox detection, cache latch, override & demand gating', () => {
        const vpMod = require(path.join(APP_DIR, 'vehicle_profile'));
        const {
            decodeVehiclePartType, decodeVehicleType, decodeGearboxSecure, SignalHub,
        } = require(path.join(APP_DIR, 'signals'));

        // 1. Decoders for Vehicle2.statusVehiclePartType, VehicleInformation.VehicleType & Powertrain.dataDisplayGearboxSecure
        const specBev = decodeVehiclePartType({
            typeVehicle: 'G08',
            typeEngine: 'ELEKTROMOTOR',
            typeGearbox: 'AUTOMATIK',
            quantityGear: 'STUFENLOS',
            quantityCylinder: 'KEINE_ZYLINDER_VORHANDEN',
        });
        assert.strictEqual(specBev.chassis, 'G08');
        assert.strictEqual(specBev.engineType, 'bev');
        assert.strictEqual(specBev.gearCount, 0);
        assert.strictEqual(specBev.cylinders, 0);

        const specManualIce = decodeVehiclePartType({
            typeVehicle: 121, // G80
            typeEngine: 4,    // BENZIN_DIREKTEINSPRITZUNG
            typeGearbox: 0,   // HANDSCHALTUNG
            quantityGear: 6,
            quantityCylinder: 6,
        });
        assert.strictEqual(specManualIce.chassis, 'G80');
        assert.strictEqual(specManualIce.engineType, 'ice');
        assert.strictEqual(specManualIce.gearboxType, 'manual');
        assert.strictEqual(decodeVehicleType({ typeVehicle: 112 }).chassis, 'G08');

        const secM = decodeGearboxSecure({ dummy1: '_3_P_GANG', dummy2: 'M_MINUS_PROGRAMM', dummy4: 'D' });
        assert.strictEqual(secM.bmwShowingGear, true);
        assert.strictEqual(secM.bmwGear, 3);
        assert.strictEqual(secM.program, 'M');
        const secD = decodeGearboxSecure({ dummy1: 'DUNKELSCHALTUNG', dummy2: 'DUNKELSCHALTUNG', dummy4: 'D' });
        assert.strictEqual(secD.bmwShowingGear, false);
        assert.strictEqual(secD.program, 'D');

        // 2. Tier-1 spec latch + persistent cache reload + manual override without clobbering cache
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-cache-'));
        const cachePath = path.join(tmpDir, 'vehicle_profile.json');
        try {
            const vp1 = new vpMod.VehicleProfile({ cachePath });
            const rBev = vp1.evaluate({ vehicleSpec: specBev, hvKw: -12, speedKmh: 50 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
            assert.strictEqual(rBev.vehicleType, 'bev');
            assert.strictEqual(rBev.detectionSource, 'spec');
            assert.strictEqual(rBev.latched, true);
            assert.strictEqual(rBev.engineOn, false);
            assert.strictEqual(rBev.mode, 'ev_regen');

            // Once latched, live RPM or fuel signals never flip powertrain mid-drive
            const rStillBev = vp1.evaluate({ rpm: 3200, frangeKm: 400, oilTempC: 135, coolantTempC: 120, gearboxOilC: 125 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 10000);
            assert.strictEqual(rStillBev.vehicleType, 'bev', 'Latched vehicleType must never flip mid-drive');
            assert.strictEqual(rStillBev.alerts.length, 0, 'BEV must suppress ICE oil/coolant/gearbox thermal alerts');

            // Manual override switches immediately without erasing cached hardware identity
            const rOverride = vp1.evaluate({ oilTempC: 90 }, { vehicle: 'ice' }, unitsMod.METRIC_PRESET, 12000);
            assert.strictEqual(rOverride.vehicleType, 'ice');
            assert.strictEqual(rOverride.detectionSource, 'override');

            // Fresh instance loads persisted BEV identity on frame 1 before any SOME/IP packet arrives
            const vp2 = new vpMod.VehicleProfile({ cachePath });
            const rBoot = vp2.evaluate({}, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 2000);
            assert.strictEqual(rBoot.vehicleType, 'bev', 'Cold boot must immediately reuse cached BEV identity');
            assert.strictEqual(rBoot.detectionSource, 'cache');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        // 3. Tier-2 single-powertrain chassis map + multi-powertrain static hasEv/hasFuelTank (never live rpm)
        const vpIceChassis = new vpMod.VehicleProfile();
        const rG22 = vpIceChassis.evaluate({ vehicleSpec: { chassis: 'G22' } }, { vehicle: 'auto' }, unitsMod.US_PRESET, 1000);
        assert.strictEqual(rG22.vehicleType, 'ice');
        assert.strictEqual(rG22.detectionSource, 'chassis');
        assert.strictEqual(rG22.latched, true);

        // Multi-powertrain G30 with ONLY live rpm (no hasFuelTank, no hasEv) does NOT latch from RPM
        const vpG30 = new vpMod.VehicleProfile();
        const rRpmOnly = vpG30.evaluate({ vehicleSpec: { chassis: 'G30' }, rpm: 2500 }, { vehicle: 'auto' }, unitsMod.US_PRESET, 1000);
        assert.strictEqual(rRpmOnly.latched, false, 'Live RPM alone must not latch powertrain');
        const rRpmOnlyLater = vpG30.evaluate({ vehicleSpec: { chassis: 'G30' }, rpm: 2500 }, { vehicle: 'auto' }, unitsMod.US_PRESET, 10000);
        assert.strictEqual(rRpmOnlyLater.latched, false, 'Live RPM after 9s must still not latch powertrain');

        // Multi-powertrain G30 with hasFuelTank only latches ICE after 3s startup window
        vpG30.evaluate({ vehicleSpec: { chassis: 'G30' }, hasFuelTank: true, frangeKm: 420 }, { vehicle: 'auto' }, unitsMod.US_PRESET, 11000);
        const rG30Ice = vpG30.evaluate({ vehicleSpec: { chassis: 'G30' }, hasFuelTank: true, frangeKm: 420 }, { vehicle: 'auto' }, unitsMod.US_PRESET, 14500);
        assert.strictEqual(rG30Ice.vehicleType, 'ice');
        assert.strictEqual(rG30Ice.latched, true);

        // Multi-powertrain G30 with hasEv + hasFuelTank latches PHEV immediately
        const vpPhev = new vpMod.VehicleProfile();
        const rG30Phev = vpPhev.evaluate({ vehicleSpec: { chassis: 'G30' }, hasEv: true, hasFuelTank: true }, { vehicle: 'auto' }, unitsMod.US_PRESET, 1000);
        assert.strictEqual(rG30Phev.vehicleType, 'phev');
        assert.strictEqual(rG30Phev.latched, true);

        // 4. gear_d auto-hides when bmwShowingGear=true, manualGearbox=true, or program is M/S/B/L
        const rGear = new OverlayRenderer({ allowPanel: true });
        const baseGearModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'ice', manualGearbox: false, engineOn: true, mode: 'gas_warm', isEv: false, alerts: [], alertsByPage: {} },
            efficiency: { fuelLPer100km: 8.5, isDfco: false },
            telemetry: { speedKmh: 65, rpm: 2200, stage: 'D', program: 'D', gear: 4, bmwShowingGear: false, oilTempC: 92, coolantTempC: 90 },
        };
        rGear.render(baseGearModel, { clusterSlotMode: 'panel_only', gearDisplay: 'next_to_d' }, 1000);
        assert.strictEqual(rGear.layers.gear_d.visible, true, 'Automatic ICE in D must show gear_d');
        rGear.render(Object.assign({}, baseGearModel, { telemetry: Object.assign({}, baseGearModel.telemetry, { bmwShowingGear: true }) }), { clusterSlotMode: 'panel_only', gearDisplay: 'next_to_d' }, 1100);
        assert.strictEqual(rGear.layers.gear_d.visible, false, 'gear_d must hide when BMW itself displays a gear digit');
        rGear.render(Object.assign({}, baseGearModel, { profile: Object.assign({}, baseGearModel.profile, { manualGearbox: true }) }), { clusterSlotMode: 'panel_only', gearDisplay: 'next_to_d' }, 1200);
        assert.strictEqual(rGear.layers.gear_d.visible, false, 'gear_d must hide on 6MT manual transmission cars');

        // 5. SignalHub.syncDemand gates UDS polling on resolved vehicleType even when settings.vehicle === 'auto'
        const hub = new SignalHub({ settings: { values: {}, get: () => undefined }, log: { info() {}, warn() {}, error() {}, debug() {} } });
        const dIce = hub.syncDemand({ clusterSlotMode: 'panel_only', hudMode: 'on', vehicle: 'auto' }, { vehicleType: 'ice' });
        assert.strictEqual(dIce.hvUds, false, 'Detected ICE in auto mode must not poll HV UDS');
        assert.strictEqual(dIce.effReason, false, 'Detected ICE in auto mode must not watch PHEV ICE-start reason');
        assert.strictEqual(dIce.fuelUds, true, 'Detected ICE must still allow fuel rate polling');
        const dBev = hub.syncDemand({ clusterSlotMode: 'panel_only', hudMode: 'on', vehicle: 'auto' }, { vehicleType: 'bev' });
        assert.strictEqual(dBev.hvUds, true, 'Detected BEV must poll HV UDS');
        assert.strictEqual(dBev.fuelUds, false, 'Detected BEV must not poll DME fuel UDS');
        assert.strictEqual(dBev.oilUds, false, 'Detected BEV must not poll DME oil UDS');
        assert.strictEqual(dBev.gbxUds, false, 'Detected BEV must not poll EGS gearbox UDS');
    });

    /* 81. Powertrain-aware defaults, sub-gauge overlays (BEV mirrored HV%, ICE CL/BEV BAT), compact ICE brake rail & full turn-offability */
    await test('Powertrain-aware layouts, sub-gauge overlays, compact ICE brake rail & turning off every entry', () => {
        const ov = require(path.join(APP_DIR, 'overlay_renderer'));
        const {
            OverlayRenderer,
            resolveTempGaugeMode,
            resolveCornerLeftMode,
            resolveCornerRightMode,
            resolveBrakeIndicatorMode,
            resolveHudLine3Mode,
            HV_SOC_GAUGE_BASE,
            HV_SOC_GAUGE_BEV_BASE,
            TEMP_GAUGE_BASE,
            BRAKE_RAIL_BASE,
            BRAKE_RAIL_ICE_BASE,
        } = ov;

        // 1. Pure resolvers across PHEV / ICE / BEV
        const pPhev = { vehicleType: 'phev', manualGearbox: false, engineOn: false, mode: 'ev_drive', isEv: true, alerts: [], alertsByPage: {} };
        const pIceAuto = { vehicleType: 'ice', manualGearbox: false, engineOn: true, mode: 'gas_warm', isEv: false, alerts: [], alertsByPage: {} };
        const pIceMt = { vehicleType: 'ice', manualGearbox: true, engineOn: true, mode: 'gas_warm', isEv: false, alerts: [], alertsByPage: {} };
        const pBev = { vehicleType: 'bev', manualGearbox: false, engineOn: false, mode: 'ev_drive', isEv: true, alerts: [], alertsByPage: {} };

        assert.strictEqual(resolveTempGaugeMode('auto', pPhev), 'off', 'PHEV right gauge is HV battery, never temp_gauge');
        assert.strictEqual(resolveTempGaugeMode('auto', pIceAuto), 'coolant', 'ICE auto tempGaugeOverlay -> coolant');
        assert.strictEqual(resolveTempGaugeMode('oil', pIceAuto), 'oil', 'ICE user-selected oil tempGaugeOverlay -> oil');
        assert.strictEqual(resolveTempGaugeMode('off', pIceAuto), 'off');
        assert.strictEqual(resolveTempGaugeMode('auto', pBev), 'batt', 'BEV auto tempGaugeOverlay -> batt');
        assert.strictEqual(resolveTempGaugeMode('coolant', pBev), 'off', 'BEV coolant selection safely disables temp_gauge');

        assert.strictEqual(resolveCornerLeftMode('auto', pPhev, { oilTempC: 90, coolantTempC: 88, gearboxOilC: 72 }, 'off'), 'oil_cool');
        assert.strictEqual(resolveCornerLeftMode('auto', pIceAuto, { oilTempC: 94, coolantTempC: 90, gearboxOilC: 74 }, 'coolant'), 'oil_gbx');
        assert.strictEqual(resolveCornerLeftMode('auto', pIceAuto, { oilTempC: 94, coolantTempC: 90 }, 'coolant'), 'oil', 'ICE without GBX temp simplifies cleanly to single-line OIL');
        assert.strictEqual(resolveCornerLeftMode('auto', pIceMt, { oilTempC: 94, coolantTempC: 90, gearboxOilC: 74 }, 'coolant'), 'oil', '6MT ICE simplifies to single-line OIL');
        assert.strictEqual(resolveCornerLeftMode('auto', pIceAuto, { oilTempC: 94, coolantTempC: 90, gearboxOilC: 74 }, 'off'), 'oil_cool', 'ICE falls back to OIL+CL when right coolant overlay is off');
        assert.strictEqual(resolveCornerLeftMode('auto', pBev, { soc12: 88 }, 'batt'), 'soc12', 'BEV bottom-left auto -> 12V %');
        assert.strictEqual(resolveCornerLeftMode('auto', pBev, { v12: 14.2 }, 'batt'), 'v12', 'BEV bottom-left falls back to 12V V');

        assert.strictEqual(resolveCornerRightMode('auto', pPhev, { soc12: 88 }, true), 'soc12');
        assert.strictEqual(resolveCornerRightMode('auto', pIceAuto, { soc12: 86 }, true), 'soc12');
        assert.strictEqual(resolveCornerRightMode('auto', pBev, { hvVolts: 388, soc12: 88 }, true), 'hv_volts', 'BEV bottom-right defaults to HV pack voltage');
        assert.strictEqual(resolveCornerRightMode('auto', pBev, { soc12: 88 }, true), 'off', 'BEV bottom-right auto-hides cleanly when HV voltage unavailable');

        assert.strictEqual(resolveBrakeIndicatorMode('auto', pPhev), 'bar_num');
        assert.strictEqual(resolveBrakeIndicatorMode('auto', pBev), 'bar_num');
        assert.strictEqual(resolveBrakeIndicatorMode('auto', pIceAuto), 'off', 'ICE brake rail defaults off to clear 1/min x1000');
        assert.strictEqual(resolveBrakeIndicatorMode('bar_num', pIceAuto), 'bar_num', 'ICE user can still manually enable brake rail');

        assert.strictEqual(resolveHudLine3Mode('auto', pPhev), 'brake');
        assert.strictEqual(resolveHudLine3Mode('auto', pBev), 'brake');
        assert.strictEqual(resolveHudLine3Mode('auto', pIceAuto), 'off', 'ICE HUD Line 3 defaults off');
        assert.strictEqual(resolveHudLine3Mode('temps', pIceAuto), 'temps');

        // 2. Full render verification on ICE: temp_gauge CL on right, OIL+GBX on left, 12V on right, brake_rail off by default, compact when enabled
        const r = new OverlayRenderer({ allowPanel: true });
        const iceModel = {
            units: unitsMod.METRIC_PRESET,
            profile: pIceAuto,
            efficiency: { fuelLPer100km: 7.8, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 2100, torqueNm: 260, stage: 'D', program: 'D', gear: 5,
                oilTempC: 94, coolantTempC: 90, gearboxOilC: 74, soc12: 86, cabinTempC: 22.0, cabinHvacMode: 'cooling',
                frictionG: 0.25, brakeBar: 32, driverBraking: true,
            },
        };
        const autoSettings = {
            clusterSlotMode: 'panel_only', hudMode: 'on',
            tempGaugeOverlay: 'auto', cornerLeftDisplay: 'auto', cornerRightDisplay: 'auto',
            brakeIndicator: 'auto', hudLine3: 'auto', hvSocGauge: true, cabinTempDisplay: true,
        };
        r.render(iceModel, autoSettings, 1000);
        assert.strictEqual(Boolean(r.layers.hv_soc_gauge && r.layers.hv_soc_gauge.visible), false, 'ICE must hide hv_soc_gauge');
        assert.strictEqual(r.layers.temp_gauge.visible, true, 'ICE must show coolant temp_gauge');
        assert.strictEqual(r.layers.temp_gauge.rect.x, TEMP_GAUGE_BASE.x);
        assert.strictEqual(Boolean(r.layers.brake_rail && r.layers.brake_rail.visible), false, 'ICE auto brake_rail must default off');
        assert.strictEqual(r.lastSummary.tempGaugeMode, 'coolant');
        assert.strictEqual(r.lastSummary.cornerLeftMode, 'oil_gbx');
        assert.strictEqual(r.lastSummary.cornerRightMode, 'soc12');
        assert.strictEqual(r.lastSummary.hudLine3, 'off');
        assert(r.lastSummary.subText.indexOf('260 NM') >= 0, 'ICE warm Line 2 without boost must show RPM + Torque fallback, got: ' + r.lastSummary.subText);

        // User-customizable ICE layout: 12V % bottom-left + OIL bottom-right
        r.render(iceModel, Object.assign({}, autoSettings, { cornerLeftDisplay: 'soc12', cornerRightDisplay: 'oil' }), 1050);
        assert.strictEqual(r.lastSummary.cornerLeftMode, 'soc12');
        assert.strictEqual(r.lastSummary.cornerRightMode, 'oil');
        assert.strictEqual(r.layers.corner_left.visible, true);
        assert.strictEqual(r.layers.corner_right.visible, true);

        // Manually enabling brakeIndicator on ICE uses compact left-aligned rail clearing 1/min x1000 (x < 1410)
        r.render(iceModel, Object.assign({}, autoSettings, { brakeIndicator: 'bar_num' }), 1100);
        assert.strictEqual(r.layers.brake_rail.visible, true, 'Manual brakeIndicator=bar_num on ICE must show brake_rail');
        assert.strictEqual(r.layers.brake_rail.rect.x, BRAKE_RAIL_ICE_BASE.x, 'ICE brake_rail must shift left to compact pocket');
        assert(BRAKE_RAIL_ICE_BASE.x + BRAKE_RAIL_ICE_BASE.activeW <= 1405, 'ICE compact brake rail active area must stay strictly left of 1/min x1000 (1410)');
        // Verify no opaque pixels are drawn past activeW in the 296x31 backing buffer!
        const brBuf = r.layers.brake_rail.cv.d;
        let strayPx = 0;
        for (let py = 0; py < BRAKE_RAIL_ICE_BASE.h; py++) {
            for (let px = BRAKE_RAIL_ICE_BASE.activeW + 1; px < BRAKE_RAIL_ICE_BASE.w; px++) {
                if (brBuf[(py * BRAKE_RAIL_ICE_BASE.w + px) * 4 + 3] > 0) strayPx++;
            }
        }
        assert.strictEqual(strayPx, 0, 'ICE compact brake rail must not paint past activeW into 1/min x1000');

        // 3. Full render verification on BEV: mirrored hv_soc_gauge at x=48, temp_gauge BAT at x=1788, 12V left, HV 388V right, brake_rail full width
        const bevModel = {
            units: unitsMod.METRIC_PRESET,
            profile: pBev,
            efficiency: { evKmPerKwh: 5.8 },
            telemetry: {
                speedKmh: 65, hvKw: 18, soc: 82, hvVolts: 388, battTempC: 24, soc12: 88,
                cabinTempC: 21.5, cabinHvacMode: 'cooling', stage: 'D', program: 'D',
                frictionG: 0.15, brakeBar: 18, driverBraking: true,
            },
        };
        r.render(bevModel, autoSettings, 1200);
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'BEV must show hv_soc_gauge');
        assert.strictEqual(r.layers.hv_soc_gauge.rect.x, HV_SOC_GAUGE_BEV_BASE.x, 'BEV hv_soc_gauge must mirror to left HV battery gauge (x=48)');
        assert.strictEqual(r.layers.temp_gauge.visible, true, 'BEV must show BAT temp_gauge on right');
        assert.strictEqual(r.layers.temp_gauge.rect.x, TEMP_GAUGE_BASE.x);
        assert.strictEqual(r.layers.corner_left.visible, true, 'BEV corner_left must show 12V %');
        assert.strictEqual(r.layers.corner_right.visible, true, 'BEV corner_right must show HV pack voltage');
        assert.strictEqual(r.lastSummary.cornerLeftMode, 'soc12');
        assert.strictEqual(r.lastSummary.cornerRightMode, 'hv_volts');
        assert.strictEqual(r.layers.brake_rail.visible, true, 'BEV brake_rail defaults on at full width');
        assert.strictEqual(r.layers.brake_rail.rect.x, BRAKE_RAIL_BASE.x);
        assert.strictEqual(r.layers.gear_d.visible, false, 'BEV hides gear_d');

        // BEV without hvVolts hides corner_right cleanly
        const bevNoHvV = Object.assign({}, bevModel, { telemetry: Object.assign({}, bevModel.telemetry, { hvVolts: null }) });
        r.render(bevNoHvV, autoSettings, 1300);
        assert.strictEqual(r.layers.corner_right.visible, false, 'BEV corner_right must auto-hide when hvVolts is unavailable');

        // 4. PHEV keeps right hv_soc_gauge at x=1796 and temp_gauge hidden
        const phevModel = {
            units: unitsMod.US_PRESET,
            profile: pPhev,
            efficiency: { evKmPerKwh: 3.4 },
            telemetry: {
                speedKmh: 55, hvKw: 12, soc: 74, battTempC: 26, oilTempC: 82, coolantTempC: 85, soc12: 88,
                cabinTempC: 21.5, cabinHvacMode: 'cooling', stage: 'D', program: 'D', gear: 4,
            },
        };
        r.render(phevModel, autoSettings, 1400);
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true);
        assert.strictEqual(r.layers.hv_soc_gauge.rect.x, HV_SOC_GAUGE_BASE.x, 'PHEV hv_soc_gauge must stay on right sub-gauge (x=1796)');
        assert.strictEqual(r.layers.temp_gauge.visible, false, 'PHEV must keep temp_gauge hidden');

        // 5. Every single overlay entry can be turned Off independently
        const allOffSettings = {
            clusterSlotMode: 'panel_only', hudMode: 'on',
            widgetMedia: false, widgetEfficiency: false, widgetPerformance: false, widgetHealth: false,
            belowSpeedLine1: 'off', belowSpeedLine2: 'off',
            gearDisplay: 'off', cabinTempDisplay: false,
            hvSocGauge: false, tempGaugeOverlay: 'off',
            brakeIndicator: 'off', iceChargeBar: false,
            cornerLeftDisplay: 'off', cornerRightDisplay: 'off',
            hudHeadway: 'off', hudLine1: 'off', hudLine2: 'off', hudLine3: 'off',
        };
        r.render(bevModel, allOffSettings, 1500);
        ['below_speed', 'gear_d', 'cabin_temp', 'brake_rail', 'corner_left', 'corner_right', 'hv_soc_gauge', 'temp_gauge', 'right_widget', 'right_dots', 'hud', 'hud_headway'].forEach((ln) => {
            assert.strictEqual(Boolean(r.layers[ln] && r.layers[ln].visible), false, 'All-off must hide layer ' + ln);
        });
    });

    /* 82. Pure EV (BEV) redesigned Performance widget (fixed ROTOR, bi-directional power/regen, peaks) + BEV Efficiency/Health/Thermals */
    await test('Pure EV Performance widget keeps ROTOR fixed across drive/brake, renders bi-directional kW bar & adapts BEV widgets', () => {
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));
        const { OverlayRenderer, RIGHT_WIDGET_BASE } = require(path.join(APP_DIR, 'overlay_renderer'));
        const r = new OverlayRenderer({ allowPanel: true });
        const cv = new Canvas(RIGHT_WIDGET_BASE.w, RIGHT_WIDGET_BASE.h);

        const sliceRegion = (canvas, x0, y0, x1, y1) => {
            const out = [];
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    const o = (y * canvas.w + x) * 4;
                    out.push(canvas.d[o], canvas.d[o + 1], canvas.d[o + 2], canvas.d[o + 3]);
                }
            }
            return Buffer.from(out);
        };
        const checkSafeBounds = (label, checkTopRight40) => {
            let lit = 0, below = 0, rightOf40 = 0;
            for (let y = 0; y < cv.h; y++) {
                for (let x = 0; x < cv.w; x++) {
                    const a = cv.d[(y * cv.w + x) * 4 + 3];
                    if (a > 0) lit++;
                    if (y >= 456 && a > 0) below++;
                    if (checkTopRight40 && y < 144 && x >= 352 && a > 40) rightOf40++;
                }
            }
            assert(lit > 6000, label + ' must paint substantial EV widget content, got ' + lit);
            assert.strictEqual(below, 0, label + ' must keep y >= 456 clear above page dots, got ' + below);
            assert.strictEqual(rightOf40, 0, label + ' must stay strictly clear of right-wing "40" (x >= 352, y < 144), got ' + rightOf40);
        };

        const bevProf = { vehicleType: 'bev', isEv: true, isCold: false, brakeHeatPct: 24, alerts: [], alertsByPage: {} };
        const bevDriveT = {
            driveMode: 'sport', hvKw: 142, hvVolts: 388, battTempC: 24, v12: 14.2, soc12: 88, soc: 82,
            gLat: 0.22, gLong: 0.42, peakG: 0.64, pedalPct: 76, xdriveFrontPct: 0, roadGripMu: null,
            brakeBar: 0, frictionG: 0,
            gearbox: { shaftRpm: 7450, shaftSource: 'emotor', inputTorqueNm: 365 },
            tpms: { FL: { pressureBar: 2.5, tempC: 31 }, FR: { pressureBar: 2.5, tempC: 31 }, RL: { pressureBar: 2.7, tempC: 30 }, RR: { pressureBar: 2.7, tempC: 30 } },
        };

        // 1. Power output state: fills RIGHT half of bi-directional bar & latches session peak kW
        r._paintRightPerformance(cv, bevDriveT, bevProf, unitsMod.METRIC_PRESET, 75, 'en');
        checkSafeBounds('BEV Performance Drive', true);
        assert.strictEqual(r._evPeakKw, 142, 'BEV Performance must record session peak output kW');
        const zeroX = 26 + Math.round(310 * 0.34); // 131
        let rightLit = 0, leftCyanLit = 0;
        for (let y = 135; y <= 142; y++) {
            for (let x = zeroX + 4; x <= 320; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 180) rightLit++;
            }
            for (let x = 28; x <= zeroX - 4; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 2] > 200 && cv.d[o] < 100) leftCyanLit++;
            }
        }
        assert(rightLit > 200, 'BEV power output must illuminate right side of bi-directional kW bar, got ' + rightLit);
        assert.strictEqual(leftCyanLit, 0, 'BEV power output must leave left regen side dark, got ' + leftCyanLit);
        const bevRotorDrive = sliceRegion(cv, 230, 262, 398, 302);

        // 2. Regen + Caliper Braking state: fills LEFT cyan half of bar & keeps ROTOR top row BIT-IDENTICAL!
        const bevBrakeT = Object.assign({}, bevDriveT, {
            hvKw: -68, gLong: -0.45, brakeBar: 44, frictionG: 0.38, pedalPct: 0,
            gearbox: { shaftRpm: 4200, shaftSource: 'emotor', inputTorqueNm: -210 },
        });
        r._paintRightPerformance(cv, bevBrakeT, bevProf, unitsMod.METRIC_PRESET, 75, 'en');
        checkSafeBounds('BEV Performance Regen+Brake', true);
        assert.strictEqual(r._evPeakRegenKw, 68, 'BEV Performance must record session peak regen kW');
        let regenLeftCyan = 0;
        for (let y = 135; y <= 142; y++) {
            for (let x = 28; x <= zeroX - 4; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o + 2] > 200 && cv.d[o] < 100) regenLeftCyan++;
            }
        }
        assert(regenLeftCyan > 200, 'BEV regen must illuminate left cyan side of bi-directional bar, got ' + regenLeftCyan);
        const bevRotorBrake = sliceRegion(cv, 230, 262, 398, 302);
        assert.strictEqual(Buffer.compare(bevRotorDrive, bevRotorBrake), 0,
            'ROTOR top row (y=262..302) must remain 100% bit-identical and never shift between drive and braking on BEV');

        // Verify bottom row (y=342..350) renders amber CALIPER fill during braking
        let calAmber = 0;
        for (let y = 342; y <= 350; y++) {
            for (let x = 232; x <= 394; x++) {
                const o = (y * cv.w + x) * 4;
                if (cv.d[o + 3] > 200 && cv.d[o] > 220 && cv.d[o + 1] > 140 && cv.d[o + 2] < 100) calAmber++;
            }
        }
        assert(calAmber > 200, 'Braking bottom row must render amber CALIPER bar, got ' + calAmber);

        // 3. Same fixed-ROTOR invariant holds on PHEV/ICE Performance widget too
        const iceProf = { vehicleType: 'ice', isEv: false, isCold: false, brakeHeatPct: 24 };
        const iceDriveT = Object.assign({}, bevDriveT, { stage: 'D', program: 'D', gear: 4, rpm: 3200, oilTempC: 94, gearboxOilC: 76, iatC: 30, brakeBar: 0, frictionG: 0 });
        r._paintRightPerformance(cv, iceDriveT, iceProf, unitsMod.US_PRESET, 75, 'en');
        const iceRotorDrive = sliceRegion(cv, 230, 262, 398, 302);
        r._paintRightPerformance(cv, Object.assign({}, iceDriveT, { brakeBar: 44, frictionG: 0.38, pedalPct: 0 }), iceProf, unitsMod.US_PRESET, 75, 'en');
        const iceRotorBrake = sliceRegion(cv, 230, 262, 398, 302);
        assert.strictEqual(Buffer.compare(iceRotorDrive, iceRotorBrake), 0,
            'ROTOR top row must also stay fixed between drive and braking on ICE/PHEV');

        // 4. BEV Efficiency, Health & Thermals widgets paint cleanly across EN / ES / ZH-CN / RU with zero overflow
        ['en', 'es', 'zh-CN', 'ru'].forEach((lang) => {
            r._paintRightConsumption(cv, Object.assign({}, bevDriveT, { bcAvgSpeedKmh: 58, tripDistKm: 42.5, tripMinutes: 44 }), { evKmPerKwh: 5.8 }, bevProf, unitsMod.METRIC_PRESET, lang);
            checkSafeBounds('BEV Efficiency ' + lang, false);

            r._paintRightHealth(cv, Object.assign({}, bevDriveT, { oilTempC: 140, gearboxOilC: 130 }), bevProf, unitsMod.METRIC_PRESET, lang);
            checkSafeBounds('BEV Health ' + lang, true);

            r._paintRightThermals(cv, bevDriveT, bevProf, null, unitsMod.METRIC_PRESET, { lang });
            checkSafeBounds('BEV Thermals Nominal ' + lang, true);

            const hvAlert = { id: 'hv_temp', severity: 'amber', title: 'HV BATTERY HOT', heroVal: '45°C', detail: 'HV battery temp > 42°C', advice: 'Power & regen may be reduced' };
            r._paintRightThermals(cv, Object.assign({}, bevDriveT, { battTempC: 45 }), bevProf, hvAlert, unitsMod.METRIC_PRESET, { lang });
            checkSafeBounds('BEV Thermals Alert ' + lang, true);
        });
    });

    /* 83. CID Settings UI: Vehicle type override with detected chassis subtitle, tempGaugeOverlay & cornerLeftDisplay pickers, and every readout turn-offable */
    await test('CID UI exposes vehicle model override, tempGaugeOverlay & corner pickers, and Off option on every readout', () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        let curLang = 'en';
        let curProfile = { vehicleType: 'ice', chassis: 'G20', alerts: [] };
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => curLang,
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: { system: 'metric', tempUnit: 'C', pressUnit: 'bar' },
                profile: curProfile,
            }),
        });

        // 1. Auto vehicle label shows detected powertrain + chassis; manual override switches cleanly
        assert.strictEqual(cid._vehicleDisplayLabel({ profile: { vehicleType: 'ice', chassis: 'G20' } }, vals, 'en'), 'Auto (Gas / Diesel · G20)');
        assert.strictEqual(cid._vehicleDisplayLabel({ profile: { vehicleType: 'bev', chassis: 'G08' } }, vals, 'en'), 'Auto (Pure Electric · G08)');
        assert.strictEqual(cid._vehicleDisplayLabel({ profile: { vehicleType: 'phev', chassis: 'G30' } }, vals, 'en'), 'Auto (Plug-in Hybrid · G30)');

        // Open Units & System -> open Vehicle type picker -> pick Pure Electric ('bev')
        cid.openView('system');
        cid.renderToSurface(cid._rec);
        cid.openPicker('vehicle', 'Vehicle type', 'desc');
        assert.deepStrictEqual(cid.picker.opts.map((o) => o[0]), ['auto', 'phev', 'ice', 'bev'], 'Vehicle type picker must offer Auto, PHEV, ICE & BEV');
        cid.renderToSurface(cid._rec);
        const bevHit = cid.hits.find((h) => h.overlay && h.focusable && h.y >= 400);
        assert(bevHit, 'BEV choice row must have an interactive hit in picker drawer');
        vals.vehicle = 'bev';
        assert(cid._vehicleDisplayLabel({ profile: curProfile }, vals, 'en').indexOf('Pure Electric') >= 0, 'Manual BEV override must display Pure Electric label');
        cid.closeOverlay();

        // 2. Every choice readout setting exposes an explicit 'off' option across powertrains
        ['phev', 'ice', 'bev'].forEach((vt) => {
            vals.vehicle = vt;
            ['cornerLeftDisplay', 'cornerRightDisplay', 'tempGaugeOverlay', 'brakeIndicator', 'gearDisplay',
                'belowSpeedLine1', 'belowSpeedLine2', 'mapLeftDisplay', 'mapRightDisplay', 'mapRightBrake',
                'hudLine1', 'hudLine2', 'hudLine3', 'hudHeadway', 'clusterSlotMode', 'hudMode'].forEach((k) => {
                const opts = cid._settingChoices(k, 'en').map((o) => o[0]);
                assert(opts.indexOf('off') >= 0, 'Setting ' + k + ' (' + vt + ') must include an "off" option');
            });
        });

        // Powertrain-filtered options: ICE gets coolant/oil (no batt/hv_volts/soc), BEV gets batt/hv_volts (no oil/coolant/gbx), PHEV gets all hybrid options (no tempGaugeOverlay)
        vals.vehicle = 'ice';
        assert.deepStrictEqual(cid._settingChoices('tempGaugeOverlay', 'en').map((o) => o[0]), ['auto', 'coolant', 'oil', 'off']);
        assert(cid._settingChoices('cornerLeftDisplay', 'en').map((o) => o[0]).includes('soc12'));
        assert(cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('oil'));
        assert(!cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('hv_volts'), 'ICE cornerRightDisplay must hide hv_volts');
        assert(!cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('batt'), 'ICE cornerRightDisplay must hide HV batt temp');
        assert(!cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('soc'), 'ICE cornerRightDisplay must hide HV soc');
        assert(!cid._settingChoices('hudLine1', 'en').map((o) => o[0]).includes('soc'), 'ICE hudLine1 must hide HV soc');
        assert(!cid._settingChoices('hudLine2', 'en').map((o) => o[0]).includes('soc_oil'), 'ICE hudLine2 must hide HV soc_oil');
        assert(!cid._settingChoices('hudLine3', 'en').map((o) => o[0]).includes('soc'), 'ICE hudLine3 must hide HV soc');
        assert(!cid._settingChoices('mapLeftDisplay', 'en').map((o) => o[0]).includes('hv_temp'), 'ICE mapLeftDisplay must hide hv_temp');

        vals.vehicle = 'bev';
        assert.deepStrictEqual(cid._settingChoices('tempGaugeOverlay', 'en').map((o) => o[0]), ['auto', 'batt', 'off']);
        assert.deepStrictEqual(cid._settingChoices('cornerLeftDisplay', 'en').map((o) => o[0]), ['auto', 'soc12', 'off']);
        assert(cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('hv_volts'));
        assert(!cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('oil'), 'BEV cornerRightDisplay must hide engine oil');
        assert(!cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('gbx'), 'BEV cornerRightDisplay must hide gearbox oil');
        assert(!cid._settingChoices('hudLine1', 'en').map((o) => o[0]).includes('efficiency_gear'), 'BEV hudLine1 must hide gear options');

        vals.vehicle = 'phev';
        assert.deepStrictEqual(cid._settingChoices('tempGaugeOverlay', 'en').map((o) => o[0]), ['off']);
        assert(cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('hv_volts'));
        assert(cid._settingChoices('cornerRightDisplay', 'en').map((o) => o[0]).includes('oil'));

        // 3. Render all updated CID views cleanly across EN, ES, ZH-CN, RU and ICE/PHEV/BEV without throwing
        ['en', 'es', 'zh-CN', 'ru'].forEach((l) => {
            curLang = l;
            ['phev', 'ice', 'bev'].forEach((vt) => {
                vals.vehicle = vt;
                cid.goHome();
                cid.renderToSurface(cid._rec);
                cid.openView('cluster');
                cid.setClusterSub('widgets');
                cid.renderToSurface(cid._rec);
                cid.setClusterSub('readouts');
                cid.renderToSurface(cid._rec);
                cid.setClusterSub('style');
                cid.renderToSurface(cid._rec);
                vals.clusterSlotMode = 'map_only';
                cid.renderToSurface(cid._rec);
                vals.clusterSlotMode = 'panel_only';
                cid.openView('hud');
                cid.renderToSurface(cid._rec);
                cid.openView('alerts');
                cid.setAlertsSub('monitors');
                cid.renderToSurface(cid._rec);
                cid.setAlertsSub('previews');
                cid.renderToSurface(cid._rec);
                cid.openView('system');
                cid.renderToSurface(cid._rec);
            });
        });
    });

    /* 84. Powertrain-adaptive settings UI & fallback option resolution across ICE, PHEV, BEV & manual gearbox */
    await test('Powertrain-adaptive settings hide inapplicable HV/ICE/gear controls in CID UI, RHMI fallback & renderer', () => {
        const vs = require(path.join(APP_DIR, 'lib/vehicle_settings'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        // 1. Visibility matrix across ICE, PHEV, BEV, and manual-gearbox ICE
        assert.strictEqual(vs.isSettingVisibleForVehicle('hvSocGauge', 'ice'), false, 'ICE must hide hvSocGauge');
        assert.strictEqual(vs.isSettingVisibleForVehicle('iceChargeBar', 'ice'), false, 'ICE must hide iceChargeBar');
        assert.strictEqual(vs.isSettingVisibleForVehicle('evEffUnit', 'ice'), false, 'ICE must hide evEffUnit');
        assert.strictEqual(vs.isSettingVisibleForVehicle('tempGaugeOverlay', 'ice'), true, 'ICE must show tempGaugeOverlay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('fuelEffUnit', 'ice'), true, 'ICE must show fuelEffUnit');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearDisplay', 'ice'), true, 'Auto ICE must show gearDisplay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearDisplay', 'ice', { manualGearbox: true }), false, 'Manual ICE must hide gearDisplay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearboxWarnC', 'ice', { manualGearbox: true }), false, 'Manual ICE must hide gearboxWarnC');

        assert.strictEqual(vs.isSettingVisibleForVehicle('hvSocGauge', 'phev'), true, 'PHEV must show hvSocGauge');
        assert.strictEqual(vs.isSettingVisibleForVehicle('tempGaugeOverlay', 'phev'), false, 'PHEV must hide tempGaugeOverlay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('iceChargeBar', 'phev'), true, 'PHEV must show iceChargeBar');
        assert.strictEqual(vs.isSettingVisibleForVehicle('evEffUnit', 'phev'), true, 'PHEV must show evEffUnit');
        assert.strictEqual(vs.isSettingVisibleForVehicle('fuelEffUnit', 'phev'), true, 'PHEV must show fuelEffUnit');

        assert.strictEqual(vs.isSettingVisibleForVehicle('hvSocGauge', 'bev'), true, 'BEV must show hvSocGauge');
        assert.strictEqual(vs.isSettingVisibleForVehicle('tempGaugeOverlay', 'bev'), true, 'BEV must show tempGaugeOverlay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('iceChargeBar', 'bev'), false, 'BEV must hide iceChargeBar');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearDisplay', 'bev'), false, 'BEV must hide gearDisplay');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearDigitX', 'bev'), false, 'BEV must hide gearDigitX');
        assert.strictEqual(vs.isSettingVisibleForVehicle('mapRightGear', 'bev'), false, 'BEV must hide mapRightGear');
        assert.strictEqual(vs.isSettingVisibleForVehicle('alertColdRpm', 'bev'), false, 'BEV must hide alertColdRpm');
        assert.strictEqual(vs.isSettingVisibleForVehicle('oilWarnC', 'bev'), false, 'BEV must hide oilWarnC');
        assert.strictEqual(vs.isSettingVisibleForVehicle('coolantWarnC', 'bev'), false, 'BEV must hide coolantWarnC');
        assert.strictEqual(vs.isSettingVisibleForVehicle('gearboxWarnC', 'bev'), false, 'BEV must hide gearboxWarnC');
        assert.strictEqual(vs.isSettingVisibleForVehicle('fuelEffUnit', 'bev'), false, 'BEV must hide fuelEffUnit');
        assert.strictEqual(vs.isSettingVisibleForVehicle('evEffUnit', 'bev'), true, 'BEV must show evEffUnit');

        // Alert preview filtering & monitor counts
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('hv_hot', 'ice'), false, 'ICE must hide HV Battery Hot preview');
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('hv_hot', 'phev'), true, 'PHEV must show HV Battery Hot preview');
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('hv_hot', 'bev'), true, 'BEV must show HV Battery Hot preview');
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('oil_hot', 'bev'), false, 'BEV must hide Oil Hot preview');
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('gbx_warn', 'bev'), false, 'BEV must hide Gearbox Warm preview');
        assert.strictEqual(vs.isAlertPreviewVisibleForVehicle('gbx_crit', 'bev'), false, 'BEV must hide Gearbox Hot preview');
        assert.strictEqual(vs.countActiveAlertMonitors({ alertTires: true, alertThermals: true, alertElectrical: true, alertBrakes: true, alertColdRpm: true }, 'bev').total, 4);
        assert.strictEqual(vs.countActiveAlertMonitors({ alertTires: true, alertThermals: true, alertElectrical: true, alertBrakes: true, alertColdRpm: true }, 'ice').total, 5);

        // 2. CID UI captures rendered texts across ICE, PHEV, BEV to prove zero leaked HV settings on ICE or ICE settings on BEV
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        const cid = new CidUi({
            settings, spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: { system: 'us', tempUnit: 'F', pressUnit: 'psi' },
                profile: { vehicleType: 'phev', chassis: 'G30', alerts: [] },
            }),
        });
        function captureStrings(renderFn) {
            const texts = [];
            const spy = {
                clearClip() {}, setClip() {}, fillGradV() {}, fillGradH() {}, fillRect() {}, strokeRect() {},
                line() {}, polyline() {}, arc() {}, circle() {},
                textWidth(s, sz) { return String(s || '').length * (sz || 24) * 0.55; },
                wrapText(s) { const str = String(s || ''); texts.push(str); return [str]; },
                text(s) { texts.push(String(s || '')); },
                textClipped(s) { texts.push(String(s || '')); },
            };
            renderFn(spy);
            return texts.join('\n');
        }

        // Override PHEV car -> ICE: HV settings & previews must disappear immediately!
        vals.vehicle = 'ice';
        vals.cornerRightDisplay = 'batt'; // stale HV setting stored while in PHEV
        vals.hudLine1 = 'soc';
        const iceReadouts = captureStrings((spy) => { cid.openView('cluster'); cid.setClusterSub('readouts'); cid.renderToSurface(spy); });
        assert(!iceReadouts.includes('HV battery % on gauge'), 'ICE Cluster Readouts must not show HV battery % on gauge');
        assert(!iceReadouts.includes('Engine battery-charge bar'), 'ICE Cluster Readouts must not show PHEV charge bar');
        assert(iceReadouts.includes('Temperature on gauge'), 'ICE Cluster Readouts must show Temperature on gauge');
        assert(iceReadouts.includes('Auto (12V battery %)'), 'Stale HV cornerRightDisplay must fall back cleanly to Auto (12V battery %) on ICE');

        const iceSystem = captureStrings((spy) => { cid.openView('system'); cid.renderToSurface(spy); });
        assert(!iceSystem.includes('Electric efficiency unit'), 'ICE Units & System must hide Electric efficiency unit');
        assert(iceSystem.includes('Fuel efficiency unit'), 'ICE Units & System must show Fuel efficiency unit');

        const icePreviews = captureStrings((spy) => { cid.openView('alerts'); cid.setAlertsSub('previews'); cid.renderToSurface(spy); });
        assert(!icePreviews.includes('HV Battery Hot'), 'ICE Alert Previews must hide HV Battery Hot');

        const iceHud = captureStrings((spy) => { cid.openView('hud'); cid.renderToSurface(spy); });
        assert(!iceHud.includes('HV Battery %'), 'ICE HUD must fall back stale HV Battery % line cleanly');

        // Override -> BEV: engine/gear/fuel settings must disappear & EV copy must appear
        vals.vehicle = 'bev';
        const bevWidgets = captureStrings((spy) => { cid.openView('cluster'); cid.setClusterSub('widgets'); cid.renderToSurface(spy); });
        assert(bevWidgets.includes('EV Performance'), 'BEV Right Widgets must title Performance as EV Performance');
        const bevReadouts = captureStrings((spy) => { cid.setClusterSub('readouts'); cid.renderToSurface(spy); });
        assert(!bevReadouts.includes('Current gear'), 'BEV Readouts must hide Current gear');
        assert(!bevReadouts.includes('Engine battery-charge bar'), 'BEV Readouts must hide PHEV charge bar');
        assert(bevReadouts.includes('HV battery % on gauge'), 'BEV Readouts must show HV battery % on gauge');
        assert(bevReadouts.includes('Temperature on gauge'), 'BEV Readouts must show Temperature on gauge');
        const bevStyle = captureStrings((spy) => { cid.setClusterSub('style'); cid.renderToSurface(spy); });
        assert(!bevStyle.includes('Gear digit position'), 'BEV Style must hide Gear digit position');
        const bevAlerts = captureStrings((spy) => { cid.openView('alerts'); cid.setAlertsSub('monitors'); cid.renderToSurface(spy); });
        assert(!bevAlerts.includes('Cold engine high-RPM'), 'BEV Alerts must hide Cold engine high-RPM');
        assert(!bevAlerts.includes('Oil warning temperature'), 'BEV Alerts must hide engine oil threshold');
        assert(bevAlerts.includes('BATTERY THERMAL LIMITS'), 'BEV Alerts must show Battery Thermal Limits info panel');
        const bevPreviews = captureStrings((spy) => { cid.setAlertsSub('previews'); cid.renderToSurface(spy); });
        assert(bevPreviews.includes('HV Battery Hot'), 'BEV Alert Previews must show HV Battery Hot');
        assert(!bevPreviews.includes('Oil Hot'), 'BEV Alert Previews must hide Oil Hot');
        assert(!bevPreviews.includes('Gearbox Warm'), 'BEV Alert Previews must hide Gearbox Warm');
        const bevSystem = captureStrings((spy) => { cid.openView('system'); cid.renderToSurface(spy); });
        assert(bevSystem.includes('Electric efficiency unit'), 'BEV Units & System must show Electric efficiency unit');
        assert(!bevSystem.includes('Fuel efficiency unit'), 'BEV Units & System must hide Fuel efficiency unit');
        assert(bevSystem.includes('Tire pressure unit'), 'BEV Units & System must label pressure unit as Tire pressure unit');

        // 3. OverlayRenderer helpers must safely resolve stale HV options when overridden to ICE (even if PHEV telemetry is present!)
        const orMod = require(path.join(APP_DIR, 'overlay_renderer'));
        const phevT = { soc: 62, battTempC: 28, soc12: 84, oilTempC: 96, coolantTempC: 90, gearboxOilC: 74, v12: 14.2 };
        assert.strictEqual(
            orMod.resolveCornerRightMode('batt', { vehicleType: 'ice' }, phevT, false),
            'soc12',
            'Stale cornerRightDisplay=batt must fall back to soc12 when overridden to ICE even with PHEV telemetry present'
        );
        assert.strictEqual(
            orMod.resolveCornerRightMode('auto', { vehicleType: 'ice' }, { soc: 62, battTempC: 28 }, false),
            'iat',
            'Auto cornerRightDisplay on ICE override without 12V must never pick HV batt/soc'
        );
        assert.strictEqual(
            orMod.resolveCornerLeftMode('oil_cool', { vehicleType: 'bev' }, phevT, 'batt'),
            'soc12',
            'Stale cornerLeftDisplay=oil_cool must fall back to soc12 on BEV'
        );
        assert.strictEqual(
            orMod.resolveHudLine3Mode('soc_oil', { vehicleType: 'ice' }),
            'temps',
            'Stale hudLine3=soc_oil must fall back to temps on ICE'
        );
        assert.strictEqual(
            orMod.resolveHudLine3Mode('soc_oil', { vehicleType: 'bev' }),
            'soc',
            'Stale hudLine3=soc_oil must fall back to soc on BEV'
        );
    });

    /* 85. End-to-end hu_mock.js RHMI fallback visibility adapts when switching Vehicle type (PHEV -> ICE -> BEV) */
    await test('End-to-end hu_mock.js RHMI fallback hides inapplicable HV/ICE/gear items on vehicle switch', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-veh-rhmi-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'phev', vehicle: 'phev', clusterSlotMode: 'panel_only', alertsEnabled: true },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        const vis = {};
        const origVis = hu.ui.visible;
        hu.ui.visible = (n, on) => {
            vis[n] = Boolean(on);
            return origVis(n, on);
        };

        try {
            hu.start();
            await wait(120);
            await hu.ui.open('CLUSTER');
            await wait(40);
            assert.strictEqual(vis.SET_HVSOCGAUGE, true, 'PHEV RHMI CLUSTER shows SET_HVSOCGAUGE');
            assert.strictEqual(vis.SET_TEMPGAUGEOVERLAY, false, 'PHEV RHMI CLUSTER hides SET_TEMPGAUGEOVERLAY');
            assert.strictEqual(vis.SET_ICECHARGEBAR, true, 'PHEV RHMI CLUSTER shows SET_ICECHARGEBAR');

            // Switch Vehicle type -> ICE (row 2)
            await hu.ui.open('SYSTEM');
            await wait(30);
            hu.ui.comp('SET_VEHICLE').emit('action', { row: 2 });
            await wait(60);
            assert.strictEqual(hu.settings.get('vehicle'), 'ice');
            assert.strictEqual(vis.SET_EVEFFUNIT, false, 'ICE RHMI SYSTEM hides SET_EVEFFUNIT');
            assert.strictEqual(vis.SET_FUELEFFUNIT, true, 'ICE RHMI SYSTEM shows SET_FUELEFFUNIT');
            await hu.ui.open('CLUSTER');
            await wait(30);
            assert.strictEqual(vis.SET_HVSOCGAUGE, false, 'ICE RHMI CLUSTER hides SET_HVSOCGAUGE');
            assert.strictEqual(vis.SET_TEMPGAUGEOVERLAY, true, 'ICE RHMI CLUSTER shows SET_TEMPGAUGEOVERLAY');
            assert.strictEqual(vis.SET_ICECHARGEBAR, false, 'ICE RHMI CLUSTER hides SET_ICECHARGEBAR');
            await hu.ui.open('ALERT_PREVIEWS');
            await wait(30);
            assert.strictEqual(vis.ALERT_HV_HOT, false, 'ICE RHMI ALERT_PREVIEWS hides ALERT_HV_HOT');

            // Switch Vehicle type -> BEV (row 3)
            await hu.ui.open('SYSTEM');
            await wait(30);
            hu.ui.comp('SET_VEHICLE').emit('action', { row: 3 });
            await wait(60);
            assert.strictEqual(hu.settings.get('vehicle'), 'bev');
            assert.strictEqual(vis.SET_EVEFFUNIT, true, 'BEV RHMI SYSTEM shows SET_EVEFFUNIT');
            assert.strictEqual(vis.SET_FUELEFFUNIT, false, 'BEV RHMI SYSTEM hides SET_FUELEFFUNIT');
            await hu.ui.open('CLUSTER');
            await wait(30);
            assert.strictEqual(vis.SET_GEARDISPLAY, false, 'BEV RHMI CLUSTER hides SET_GEARDISPLAY');
            assert.strictEqual(vis.SET_GEARDIGITX, false, 'BEV RHMI CLUSTER hides SET_GEARDIGITX');
            assert.strictEqual(vis.SET_HVSOCGAUGE, true, 'BEV RHMI CLUSTER shows SET_HVSOCGAUGE');
            assert.strictEqual(vis.SET_TEMPGAUGEOVERLAY, true, 'BEV RHMI CLUSTER shows SET_TEMPGAUGEOVERLAY');
            await hu.ui.open('ALERTS');
            await wait(30);
            assert.strictEqual(vis.SET_ALERTCOLDRPM, false, 'BEV RHMI ALERTS hides SET_ALERTCOLDRPM');
            assert.strictEqual(vis.SET_OILWARNC, false, 'BEV RHMI ALERTS hides SET_OILWARNC');
            await hu.ui.open('ALERT_PREVIEWS');
            await wait(30);
            assert.strictEqual(vis.ALERT_HV_HOT, true, 'BEV RHMI ALERT_PREVIEWS shows ALERT_HV_HOT');
            assert.strictEqual(vis.ALERT_OIL_HOT, false, 'BEV RHMI ALERT_PREVIEWS hides ALERT_OIL_HOT');
            assert.strictEqual(vis.ALERT_GBX_WARN, false, 'BEV RHMI ALERT_PREVIEWS hides ALERT_GBX_WARN');
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* 86. Cold-boot startup optimizations: PRIO_MEDIUM/150, tiered deduped watches, monotonic clock-jump guard & onReady hook */
    await test('Cold-boot startup uses PRIO_MEDIUM/150, tiered deduped SOME/IP watches, monotonic sleep guard & onReady hook', async () => {
        const builtPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'package.json'), 'utf8'));
        assert.strictEqual(builtPkg.mguAppStartType, 'autostart', 'cluster_metrics must stay autostart');
        assert.strictEqual(builtPkg.oapAppSettings.priority, 'PRIO_MEDIUM', 'cluster_metrics must request PRIO_MEDIUM');
        assert.strictEqual(builtPkg.oapAppSettings.backgroundPriority, 150, 'cluster_metrics must request backgroundPriority 150');

        // 1. Tiered startup watch order + deduplication (zero duplicate FES/Powertrain/Efficiencytainment proxies)
        const { SignalHub } = require(path.join(APP_DIR, 'signals'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const watchedOrder = [];
        const watchHandlers = {};
        const mockSignals = {
            watch(iface, inst, handlers) {
                watchedOrder.push(iface);
                watchHandlers[iface] = handlers;
                return Promise.resolve({ shutdown: () => Promise.resolve() });
            },
        };
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const defVals = {};
        appSpec.settings.forEach((x) => { defVals[x.key] = x.default; });
        const settingsMock = { values: defVals, get: (k) => defVals[k] };
        let firstLiveFired = 0;
        const hub = new SignalHub(
            { signals: mockSignals, settings: settingsMock, spec: appSpec, log: { info() {}, warn() {}, error() {}, debug() {} } },
            { deferSecondaryMs: 35, noDiag: true, onFirstLiveSignal: () => { firstLiveFired++; } }
        );
        try {
            hub.start();
            await Promise.resolve();
            // Sleep guard (VehicleCondition + Lifecycle) & core Tier-1 MUST queue immediately on cold boot
            assert.strictEqual(watchedOrder[0], 'de.bmw.infrastructure.VehicleCondition', 'VehicleCondition must be first watch at boot');
            assert(watchedOrder.indexOf('de.bmw.infotainment.lifecycle.lifecycle.Lifecycle') >= 0, 'Lifecycle powerStateDetailed must queue in Tier-1 at boot');
            // Tier-2 watches must NOT flood queue ahead of Tier-1 while deferSecondaryMs is active
            assert(watchedOrder.indexOf('de.bmw.infotainment.vehicle.CDS') >= 0, 'Tier-1 CDS must queue immediately');
            assert(watchedOrder.indexOf('de.bmw.infrastructure.analytics.BasicDataSet') < 0, 'Tier-2 BasicDataSet must wait for secondary stagger');
            assert(watchedOrder.indexOf('de.bmw.powertrain.Powertrain') < 0, 'Tier-2 Powertrain must wait for secondary stagger');

            // Wait for Tier-2 stagger to fire
            await new Promise((r) => setTimeout(r, 60));
            assert(watchedOrder.indexOf('de.bmw.infrastructure.analytics.BasicDataSet') >= 0, 'Tier-2 BasicDataSet must start after stagger');
            const countOf = (name) => watchedOrder.filter((x) => x === name).length;
            assert.strictEqual(countOf('de.bmw.infotainment.drivingexcitement.FES'), 1, 'FES must open exactly 1 proxy (no duplicate sportPt proxy)');
            assert.strictEqual(countOf('de.bmw.powertrain.Powertrain'), 1, 'Powertrain must open exactly 1 shared proxy (gearSecure + engagement)');
            assert.strictEqual(countOf('de.bmw.infotainment.drivingexcitement.Efficiencytainment'), 1, 'Efficiencytainment must open exactly 1 shared proxy (reason + sailing)');

            // First live signal callback fires exactly once
            watchHandlers['de.bmw.infotainment.vehicle.CDS'].statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 3200 });
            watchHandlers['de.bmw.infotainment.vehicle.CDS'].statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 3600 });
            assert.strictEqual(firstLiveFired, 1, 'onFirstLiveSignal must fire once on first real SOME/IP signal');

            // 2. Monotonic ignition grace survives +3 year cold-boot RTC jump (2023 -> 2026)
            const vc = watchHandlers['de.bmw.infrastructure.VehicleCondition'];
            const lc = watchHandlers['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'];
            const realDateNow = Date.now;
            try {
                Date.now = () => Date.UTC(2023, 0, 18, 8, 42, 21);
                vc.VehicleCondition({ statusConditionVehicle: 10 });
                lc.powerStateDetailed(50); // brief USER_OFF while ignition active
                vc.VehicleCondition({ statusConditionVehicle: 15 }); // enters 3001ms monotonic grace
                assert.strictEqual(hub.isSleepActive(), false, 'ignition grace must hold initially');
                // Jump wall clock forward 3 years (BMW MGU cold-boot GPS/KOMBI sync)
                Date.now = () => Date.UTC(2026, 11, 18, 8, 42, 21);
                assert.strictEqual(hub.isSleepActive(Date.now()), false, '+3 year RTC jump must NOT expire monotonic ignition grace');
            } finally {
                Date.now = realDateNow;
            }
        } finally {
            hub.stop();
        }

        // 3. OverlayRenderer.onReady invokes immediate callback on cluster-render ready
        const EventEmitter = require('events');
        let readyCalls = 0;
        class FakeCr extends EventEmitter {
            connect() { this.targets = 'panel,hud'; this.emit('ready'); }
            close() {}
        }
        const rr = new OverlayRenderer({ ClusterRender: FakeCr, onReady: () => { readyCalls++; } });
        rr.connect();
        assert.strictEqual(readyCalls, 1, 'OverlayRenderer.onReady must fire on cluster-render ready');
        rr.close();
    });

    await test('Road hazard alerts (Uneven Surface / 2000 ft / TrafficWidget / ADAS / TrafficSignDisplayControl) redraw on HUD without yielding', () => {
        const {
            HudAlertTracker,
            decodeTrafficWidgetHazards,
            decodeDisplayForesight,
            HORIZON_FORESIGHT_M,
        } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const { drawHudAlertStandalonePill, drawHudAlertCard } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        assert(HORIZON_FORESIGHT_M >= 1000, 'HORIZON_FORESIGHT_M must cover 2000 ft (610m) foresight warnings');

        // 1. TrafficWidget cruising trafficSituationAroundPosition ("Uneven road surface" at 2000 ft) redraws on HUD & overrides concurrent 0x321
        const cruisingPanel = {
            trafficSituationAroundPosition: {
                trafficEvents: [{
                    messageID: 9012,
                    eventTextCause: 'Uneven road surface',
                    isWarning: true,
                    formattedDistance: { rawLengthMeter: 610, displayLength: 2000, unit: 'FEET' },
                }],
            },
        };
        const twHaz = decodeTrafficWidgetHazards(cruisingPanel);
        assert.strictEqual(twHaz.length, 1);
        assert.strictEqual(twHaz[0].icon, 'bump');
        assert.strictEqual(twHaz[0].presentation, 'pill_only');
        assert.strictEqual(twHaz[0].dist, '2000');
        assert.strictEqual(twHaz[0].unit, 'ft');

        const tracker = new HudAlertTracker({ disableFileLog: true });
        const hudNavWith321 = { routeActive: false, slot321Active: true, slot321Content: '0x1000600', hudSlots: '0x321:2' };
        tracker.feedTrafficWidgetPanel(cruisingPanel, 10000);
        const snapCruising = tracker.snapshot(10000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: hudNavWith321 });
        assert.strictEqual(snapCruising.yieldHud, false, 'Uneven surface hazard from TrafficWidget must redraw on Cluster+ HUD instead of yielding on 0x321');
        assert(snapCruising.activeAlert && snapCruising.activeAlert.icon === 'bump' && snapCruising.activeAlert.dist === '2000');

        // Clearing TrafficWidget events clears the hazard
        tracker.feedTrafficWidgetPanel({ trafficSituationAroundPosition: { trafficEvents: [] } }, 10500);
        assert.strictEqual(tracker.snapshot(10500, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: { routeActive: false } }).activeAlert, null);

        // 2. DisplayForesight / TrafficSignDisplayControl at 650m (~2130 ft) is kept (not dropped at 600m) and redraws as pill
        const dfUneven = decodeDisplayForesight({ dispForesightEvent: 'UNEVEN_ROAD', dispSpeedForesightDistance: 650 });
        assert.strictEqual(dfUneven.kind, 'render');
        assert.strictEqual(dfUneven.spec.icon, 'bump');
        tracker.feedDisplayForesight({ dispForesightEvent: 'UNEVEN_ROAD', dispSpeedForesightDistance: 650 }, 11000);
        const snapFs = tracker.snapshot(11000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: hudNavWith321 });
        assert.strictEqual(snapFs.yieldHud, false, 'UNEVEN_ROAD at 650m must NOT yield HUD');
        assert(snapFs.activeAlert && snapFs.activeAlert.icon === 'bump' && snapFs.activeAlert.title === 'UNEVEN SURFACE');

        // 3. start() subscribes to TrafficSignDisplayControl AND TrafficWidget
        const watchedIfaces = [];
        const mockCtx = {
            signals: {
                watch(iface) { watchedIfaces.push(iface); return Promise.resolve({ shutdown() {} }); },
                proxy(iface) { watchedIfaces.push(iface); return Promise.resolve({ shutdown() {} }); },
                on() {},
            },
        };
        const t2 = new HudAlertTracker({ disableFileLog: true });
        t2.start(mockCtx, { info() {}, warn() {} }, { skipCallState: true });
        assert(watchedIfaces.indexOf('de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl') >= 0, 'must watch TrafficSignDisplayControl');
        assert(watchedIfaces.indexOf('de.bmw.infotainment.navigation.trafficwidget.TrafficWidget') >= 0, 'must watch TrafficWidget');
        t2.stop();

        // 4. Smoke render Uneven Surface pill & flash card across EN, ES, ZH-CN, RU
        const cv = new Canvas(264, 232);
        ['en', 'es', 'zh-CN', 'ru'].forEach((lang) => {
            assert.strictEqual(drawHudAlertStandalonePill(cv, snapFs.activeAlert, { lang }), true);
            assert.strictEqual(drawHudAlertCard(cv, snapFs.activeAlert, { lang }), true);
        });
    });

    await test('hudNavAlerts options are ordered intuitively (always_show -> show_and_yield -> yield_only) with legacy off alias', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const item = appSpec.settings.find((x) => x.key === 'hudNavAlerts');
        assert(item && Array.isArray(item.options), 'hudNavAlerts setting must exist');
        assert.deepStrictEqual(item.options.map((o) => o[0]), ['always_show', 'show_and_yield', 'yield_only'],
            'hudNavAlerts options must start with always_show, then show_and_yield, then yield_only');
        assert.strictEqual(item.options[1][1], 'Hide Cluster+ HUD only for immediate alerts',
            'hudNavAlerts 2nd option must describe hiding only for immediate alerts');
        assert.strictEqual(item.aliases && item.aliases.off, 'always_show', 'legacy off value must alias to always_show');

        const { HudAlertTracker } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const tracker = new HudAlertTracker({ disableFileLog: true });
        const nav321 = { routeActive: false, slot321Active: true, slot321Content: '0x1000600', hudSlots: '0x321:2' };
        // Standalone 0x321 does NOT yield in always_show (or legacy off), DOES yield in show_and_yield
        assert.strictEqual(tracker.snapshot(1000, { mode: 'always_show', units: unitsMod.US_PRESET, hudNav: nav321 }).yieldHud, false);
        assert.strictEqual(tracker.snapshot(1000, { mode: 'off', units: unitsMod.US_PRESET, hudNav: nav321 }).yieldHud, false);
        assert.strictEqual(tracker.snapshot(1000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: nav321 }).yieldHud, true);

        // Recreated hazard alert STILL shows on Cluster+ HUD in always_show, yields in yield_only
        tracker.feedDisplayForesight({ dispForesightEvent: 'UNEVEN_ROAD', dispSpeedForesightDistance: 500 }, 2000);
        const sAlways = tracker.snapshot(2000, { mode: 'always_show', units: unitsMod.US_PRESET, hudNav: nav321 });
        assert.strictEqual(sAlways.yieldHud, false);
        assert(sAlways.activeAlert && sAlways.activeAlert.icon === 'bump', 'always_show must still redraw recreated hazard alerts on Cluster+ HUD');
        assert.strictEqual(tracker.snapshot(2000, { mode: 'yield_only', units: unitsMod.US_PRESET, hudNav: nav321 }).yieldHud, true);

        // Active safety WBK & incoming call still yield even in always_show
        tracker.feedWbk({ warnBrakeCoordinator: { wbkMode: 'CRITICAL_WARNING', wbkSym: 'CAR' } }, 2100);
        assert.strictEqual(tracker.snapshot(2100, { mode: 'always_show', units: unitsMod.US_PRESET, hudNav: nav321 }).safetyYield, true);
        tracker.feedWbk({ warnBrakeCoordinator: { wbkMode: 'NO_WARNING', wbkSym: 'NO_WARNING' } }, 2200);
        tracker.feedCallState({ aggregatedCallState: 'INCOMING' }, 4500);
        assert.strictEqual(tracker.snapshot(4500, { mode: 'always_show', units: unitsMod.US_PRESET, hudNav: nav321 }).yieldReason, 'incoming_call');
    });

    await test('Navigation & road hazard alerts can be previewed from Alert Previews and rendered on HUD', () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const prevScreen = appSpec.screens.find((sc) => sc.name === 'ALERT_PREVIEWS');
        const btnNames = (prevScreen.items || []).map((it) => it[1]);
        ['ALERT_NAV_TRAFFIC', 'ALERT_NAV_UNEVEN', 'ALERT_NAV_CAMERA', 'ALERT_NAV_CURVE'].forEach((bn) => {
            assert(btnNames.indexOf(bn) >= 0, 'ALERT_PREVIEWS must include ' + bn);
        });

        // 1. CID UI Alert Previews tab renders both Vehicle Alerts and Navigation & Road Alerts (HUD) sections & triggers nav previews
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = {
            values: vals,
            get: (k) => vals[k],
            set: (k, v) => { vals[k] = v; },
            item: (k) => appSpec.settings.find((x) => x.key === k),
        };
        const triggered = [];
        const cid = new CidUi({
            settings,
            spec: appSpec,
            getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', alerts: [] },
                previewHudNavAlert: { id: 'preview:nav_uneven:1', icon: 'bump', title: 'UNEVEN SURFACE', hudText: 'Uneven Surface' },
                previewHudNavAlerts: [{ id: 'preview:nav_uneven:1', icon: 'bump', title: 'UNEVEN SURFACE', hudText: 'Uneven Surface' }],
                activePreviewKeys: ['nav_uneven'],
                alertPreviewRemSec: 25,
            }),
            actions: { triggerAlertPreview: (k) => triggered.push(k), clearAlertPreview: () => triggered.push(null) },
        });
        cid.openView('alerts');
        cid.setAlertsSub('previews');
        const seenText = [];
        cid._rec.reset();
        const spy = Object.create(cid._rec);
        spy.text = function (s) { seenText.push(String(s || '')); return cid._rec.text.apply(cid._rec, arguments); };
        spy.textClipped = function (s) { seenText.push(String(s || '')); return cid._rec.textClipped.apply(cid._rec, arguments); };
        cid.renderToSurface(spy);
        assert(seenText.some((t) => /Navigation & Road Alerts/i.test(t)), 'Alert Previews must show Navigation & Road Alerts (HUD) section');
        assert(seenText.some((t) => /Traffic Jam Ahead/i.test(t)), 'Alert Previews must list Traffic Jam Ahead (HUD)');
        assert(seenText.some((t) => /Uneven Surface/i.test(t)), 'Alert Previews must list Uneven Surface (HUD)');
        assert(seenText.some((t) => /Speed Camera/i.test(t)), 'Alert Previews must list Speed Camera (HUD)');
        assert(seenText.some((t) => /Sharp Curve Ahead/i.test(t)), 'Alert Previews must list Sharp Curve Ahead (HUD)');

        // 2. OverlayRenderer renders previewHudNavAlert directly on hud_nav layer (even when hudNavAlerts='yield_only')
        const r = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
        const navPreview = {
            id: 'preview:nav_uneven:1',
            source: 'preview',
            icon: 'bump',
            title: 'UNEVEN SURFACE',
            dist: '2000',
            unit: 'ft',
            metres: 610,
            severity: 'amber',
            presentation: 'pill_only',
            inside: false,
        };
        r.render({
            lang: 'en',
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', mode: 'ev', alerts: [], alertsByPage: {} },
            efficiency: {},
            previewHudNavAlert: navPreview,
            telemetry: {
                speedKmh: 50,
                hudAlerts: { yieldHud: false, safetyYield: false, activeAlert: null },
            },
        }, { hudMode: 'on', hudNavAlerts: 'yield_only' }, 2000);
        assert.strictEqual(r.layers.hud_nav.visible, true, 'hud_nav layer must render active HUD nav alert preview');
        let painted = 0;
        for (let i = 3; i < r.layers.hud_nav.cv.d.length; i += 4) {
            if (r.layers.hud_nav.cv.d[i] > 40) painted++;
        }
        assert(painted > 200, 'HUD nav alert preview must paint visible pixels on hud_nav canvas');

        // Active safety WBK yield STILL overrides nav alert preview!
        r.render({
            lang: 'en',
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', mode: 'ev', alerts: [], alertsByPage: {} },
            efficiency: {},
            previewHudNavAlert: navPreview,
            telemetry: {
                speedKmh: 50,
                hudAlerts: { yieldHud: true, safetyYield: true, yieldReason: 'safety_wbk', activeAlert: null },
            },
        }, { hudMode: 'on', hudNavAlerts: 'always_show' }, 2500);
        assert.strictEqual(r.layers.hud_nav.visible, false, 'Active safety WBK yield must ALWAYS override HUD nav preview');
    });

    await test('Physical HUD auto-detection disables HUD menus, rendering & watchers when absent; Force HUD overrides cleanly', async () => {
        const { SignalHub, decodeHudHardware } = require(path.join(APP_DIR, 'signals'));
        const { VehicleProfile } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { resolveDisplayModes } = require(path.join(APP_DIR, 'lib', 'modes'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));

        // 1. decodeHudHardware handles equipped, dimmed/turned-off HUD, unequipped, and empty boot structs cleanly
        assert.strictEqual(decodeHudHardware(null, null, null).hasHud, null, 'Empty boot state must remain unknown');
        assert.strictEqual(decodeHudHardware({ displayRadioButton: 255, displayCheckbox: 2147483647 }, null, null).hasHud, null, 'Sentinel-only config must remain unknown');
        assert.strictEqual(decodeHudHardware({ displayRadioButton: 1, displayCheckbox: 31 }, null, null).hasHud, true, 'Non-zero configurationHUD proves physical HUD');
        assert.strictEqual(decodeHudHardware(null, null, { statusBacklightHUD3: 'HUD_ANZEIGEBEREIT' }).hasHud, true, 'HUD_ANZEIGEBEREIT proves physical HUD');
        assert.strictEqual(decodeHudHardware(null, null, { statusBacklightHUD3: 'HUD_NICHT_ANZEIGEBEREIT', statusBrightnessOffsetHUD3: 'HELLIGKEITSSTUFE_0' }).hasHud, true, 'Turned-off HUD with valid brightness step still proves physical HUD');
        assert.strictEqual(decodeHudHardware({ displayRadioButton: 0, displaySlideController: 0, displayLink: 0, displayCheckbox: 0, listRegisterSportDisplayHUD: 0 }, { listEntryAdditionalDisplayHUD: 0 }, { statusBacklightHUD3: 'SIGNAL_UNBEFUELLT', statusBrightnessOffsetHUD3: 31, statusHeightAdjustmentHUD3: 31, statusRotationAdjustmentHUD: 31 }).hasHud, false, 'Explicit zero configurationHUD + unfilled status proves no HUD');

        // 2. resolveDisplayModes gates HUD when hudAvailable=false, overridden by forceHud=true
        assert.strictEqual(resolveDisplayModes({ hudMode: 'on', forceHud: false }, { hudAvailable: false }).wantHud, false);
        assert.strictEqual(resolveDisplayModes({ hudMode: 'on', forceHud: false }, { hudAvailable: false }).hudAvailable, false);
        assert.strictEqual(resolveDisplayModes({ hudMode: 'on', forceHud: true }, { hudAvailable: false }).wantHud, true);
        assert.strictEqual(resolveDisplayModes({ hudMode: 'on', forceHud: true }, { hudAvailable: false }).hudAvailable, true);

        // 3. VehicleProfile persists hasHud=false in vehicle_profile.json and restores it on cold boot
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hud-det-'));
        const cachePath = path.join(tmpDir, 'vehicle_profile.json');
        const vp1 = new VehicleProfile({ cachePath });
        const pNoHud = vp1.evaluate({ hudDetected: false, hudDetectSource: 'kombi_cfg', speedKmh: 0, rpm: 0 }, { vehicle: 'auto', forceHud: false }, unitsMod.US_PRESET, 1000);
        assert.strictEqual(pNoHud.hasHud, false, 'VehicleProfile must report hasHud=false when detected absent');
        assert.strictEqual(pNoHud.detectedHasHud, false);
        const vp2 = new VehicleProfile({ cachePath });
        assert.strictEqual(vp2.cachedIdentity && vp2.cachedIdentity.hasHud, false, 'hasHud=false must persist across restarts');
        // Force HUD overrides cached false without overwriting detectedHasHud
        const pForced = vp2.evaluate({ speedKmh: 0, rpm: 0 }, { vehicle: 'auto', forceHud: true }, unitsMod.US_PRESET, 2000);
        assert.strictEqual(pForced.hasHud, true, 'forceHud=true must override absent HUD');
        assert.strictEqual(pForced.detectedHasHud, false);

        // 4. SignalHub never starts NavTracker / HudAlertTracker / GapVehicleAhead when HUD is absent (even with diagVisible=true)
        const watched = [];
        const watchHandlers = {};
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const defVals = {};
        appSpec.settings.forEach((x) => { defVals[x.key] = x.default; });
        const hub = new SignalHub({
            signals: {
                watch(iface, inst, handlers) {
                    watched.push(iface);
                    watchHandlers[iface] = handlers;
                    return Promise.resolve({ shutdown() {} });
                },
                proxy(iface) { watched.push(iface); return Promise.resolve({ shutdown() {} }); },
                on() {},
            },
            settings: { values: defVals, get: (k) => defVals[k] },
            spec: appSpec,
            log: { info() {}, warn() {}, error() {}, debug() {} },
        }, { deferSecondaryMs: 0, noDiag: true, initialDemand: { diagVisible: true, hudAvailable: false } });
        try {
            hub.start();
            await new Promise((r) => setTimeout(r, 30));
            assert.strictEqual(hub.activeWatchers().nav, false, 'NavTracker must stay OFF when car has no HUD');
            assert.strictEqual(hub.activeWatchers().hudAlerts, false, 'HudAlertTracker must stay OFF when car has no HUD');
            assert.strictEqual(hub.activeWatchers().gapAhead, false, 'GapVehicleAhead must stay OFF when car has no HUD');
            assert(watched.indexOf('de.bmw.dass.GapVehicleAhead') < 0, 'Must never subscribe to GapVehicleAhead on non-HUD car');
            assert(watched.indexOf('de.bmw.infotainment.navigation.guiding.Guidance') < 0, 'Must never subscribe to Guidance on non-HUD car');
            // SignalHub.snapshot skips HUD tracker polling & returns null hudNav / hudAlerts
            watchHandlers['de.bmw.infotainment.KombiIF'].configurationHUD({ displayRadioButton: 0, displaySlideController: 0, displayLink: 0, displayCheckbox: 0, listRegisterSportDisplayHUD: 0 });
            const snap = hub.snapshot(Date.now());
            assert.strictEqual(snap.hudDetected, false);
            assert.strictEqual(snap.hudNav, null, 'Must skip NavTracker.snapshot() when HUD is absent');
            assert.strictEqual(snap.hudAlerts, null, 'Must skip HudAlertTracker.snapshot() when HUD is absent');

            // Enabling forceHud immediately starts HUD trackers
            defVals.forceHud = true;
            hub.syncDemand(defVals, { diagVisible: false, hudAvailable: true });
            assert.strictEqual(hub.activeWatchers().nav, true, 'Force HUD must start NavTracker');
            assert.strictEqual(hub.activeWatchers().hudAlerts, true, 'Force HUD must start HudAlertTracker');
        } finally {
            hub.stop();
        }

        // 5. OverlayRenderer hides HUD layers completely when profile.hasHud === false
        const r = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
        r.render({
            lang: 'en',
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', hasHud: false, detectedHasHud: false, mode: 'ev', alerts: [], alertsByPage: {} },
            efficiency: {},
            telemetry: { speedKmh: 50, rpm: 0 },
        }, { hudMode: 'on', forceHud: false }, 3000);
        assert.strictEqual(r.lastSummary.showHud, false, 'OverlayRenderer must disable HUD when profile.hasHud=false');
        assert(!r.layers.hud_metrics || r.layers.hud_metrics.visible === false, 'hud_metrics layer must stay hidden without HUD');

        // 6. CID UI hides HUD Home card, HUD rail item & HUD nav alert previews when absent, and exposes Force HUD in System
        const vals = Object.assign({}, defVals, { forceHud: false });
        const settings = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
        const cid = new CidUi({
            settings, spec: appSpec, getLang: () => 'en',
            getModel: () => ({
                telemetry: { driveMode: 'comfort' },
                units: unitsMod.US_PRESET,
                profile: { vehicleType: 'phev', hasHud: vals.forceHud === true, detectedHasHud: false, alerts: [] },
            }),
        });
        const collectText = () => {
            const out = [];
            cid._rec.reset();
            const spy = Object.create(cid._rec);
            spy.text = function (s) { out.push(String(s || '')); return cid._rec.text.apply(cid._rec, arguments); };
            spy.textClipped = function (s) { out.push(String(s || '')); return cid._rec.textClipped.apply(cid._rec, arguments); };
            cid.renderToSurface(spy);
            return out;
        };
        cid.goHome();
        const homeNoHud = collectText();
        assert(!homeNoHud.some((t) => /Head-Up Display/i.test(t)), 'Home Hub must omit Head-Up Display card when HUD is absent');
        // 2 top cards (2 focusables each) + 2 bottom cards = 6 focusables
        assert.strictEqual(cid._focusableHits().length, 6, 'No-HUD Home Hub must have 6 focus targets (2 top cards + 2 bottom cards)');
        cid.openView('system');
        const sysNoHud = collectText();
        assert(sysNoHud.some((t) => /Force Head-Up Display/i.test(t)), 'Units & System must expose Force Head-Up Display toggle');
        assert(!sysNoHud.some((t) => t === 'HUD'), 'Left rail must omit HUD tab when HUD is absent');
        cid.openView('alerts');
        cid.setAlertsSub('previews');
        const prevNoHud = collectText();
        assert(!prevNoHud.some((t) => /Navigation & Road Alerts/i.test(t)), 'Alert Previews must hide HUD nav alert previews when HUD is absent');

        // Turning Force HUD ON restores HUD card, rail item & previews immediately!
        vals.forceHud = true;
        cid.goHome();
        const homeForced = collectText();
        assert(homeForced.some((t) => /Head-Up Display/i.test(t)), 'Force Head-Up Display must restore HUD card on Home Hub');
        assert.strictEqual(cid._focusableHits().length, 8, 'Forced-HUD Home Hub must restore all 8 focus targets');
    });

    await test('Stock BMW left-edge return button steps back from CID detail/overlay to Home Hub instead of exiting app', () => {
        const uiDesc = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'rhmiData', 'uiDescriptions', 'ID7', 'uiDescription.json'), 'utf8'));
        const byName = {};
        Object.keys(uiDesc.containers).forEach((id) => {
            byName[uiDesc.containers[id].name] = { id: Number(id), c: uiDesc.containers[id] };
        });

        // 1. 2-level host states exist with exact BMW RHMI parent chain (no Depth-3 *_OVL state pushes for drawers/modals):
        //    CID_EMBED <- CID_EMBED_SUB, and CID_LAYER <- CID_LAYER_SUB
        ['CID_EMBED', 'CID_EMBED_SUB', 'CID_LAYER', 'CID_LAYER_SUB'].forEach((n) => {
            assert(byName[n], 'Built uiDescription must include host state ' + n);
        });
        assert(!byName.CID_EMBED_OVL && !byName.CID_LAYER_OVL, 'Unused Depth-3 *_OVL host states must not exist');
        assert.strictEqual(byName.CID_EMBED_SUB.c.properties.ParentState.value, byName.CID_EMBED.id, 'CID_EMBED_SUB parent must be CID_EMBED');
        assert.strictEqual(byName.CID_LAYER_SUB.c.properties.ParentState.value, byName.CID_LAYER.id, 'CID_LAYER_SUB parent must be CID_LAYER');

        // 2. CidUi tracks navDepth 1 <-> 2 (drawers/modals stay in-page at Depth 2 with zero RHMI transitions!)
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settings = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
        const depthTransitions = [];
        const cid = new CidUi({
            settings, spec: appSpec, getLang: () => 'en',
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: unitsMod.US_PRESET, profile: { vehicleType: 'phev', hasHud: true, alerts: [] } }),
            actions: { onNavDepthChange: (next, prev) => depthTransitions.push([prev, next]) },
        });

        assert.strictEqual(cid.navDepth(), 1);
        cid.openView('cluster');
        assert.strictEqual(cid.navDepth(), 2);
        assert.deepStrictEqual(depthTransitions, [[1, 2]], 'Opening detail view must push RHMI depth 1 -> 2');

        // Switching sibling detail views keeps depth at 2 (no extra stack push!)
        cid.openView('hud');
        assert.strictEqual(cid.navDepth(), 2);
        assert.strictEqual(depthTransitions.length, 1, 'Switching detail rail tabs must stay at depth 2');

        // Opening and closing a right-side "Select Option" drawer keeps depth at 2 (zero RHMI flicker / title refresh!)
        cid.ccuActive = true;
        cid.renderToCanvas();
        cid.focusIdx = 4;
        cid.openPicker('hudNavAlerts', 'Road & hazard alerts');
        assert.strictEqual(cid.navDepth(), 2, 'Right-side picker drawer must stay at Depth 2 with zero RHMI push');
        assert.strictEqual(depthTransitions.length, 1, 'Opening right-side option drawer must emit zero onNavDepthChange calls');
        cid.closeOverlay();
        assert.strictEqual(cid.picker, null);
        assert.strictEqual(cid.focusIdx, 4, 'Closing picker drawer must restore prior iDrive focus index');
        assert.strictEqual(depthTransitions.length, 1, 'Closing right-side option drawer must emit zero onNavDepthChange calls');

        // Stock BMW `<` back from depth 2 (even with drawer open) pops back to depth 1 (Home Hub instead of exiting app!)
        cid.openPicker('hudNavAlerts', 'Road & hazard alerts');
        const beforeBack = depthTransitions.length;
        cid.handleHostBackToDepth(1);
        assert.strictEqual(cid.picker, null, 'Stock back to depth 1 must close active drawer');
        assert.strictEqual(cid.view, null, 'Stock back from depth 2 must return to Home Hub');
        assert.strictEqual(cid.navDepth(), 1);
        assert.strictEqual(depthTransitions.length, beforeBack, 'Host-driven back to Home Hub must NOT double-close');

        // In-app navigation back (goHome) DOES emit depth 2 -> 1 so main.js closes CID_EMBED_SUB cleanly
        cid.openView('system');
        assert.deepStrictEqual(depthTransitions[depthTransitions.length - 1], [1, 2]);
        cid.goHome();
        assert.deepStrictEqual(depthTransitions[depthTransitions.length - 1], [2, 1], 'In-app Home button must close depth 2 -> 1');

        // Redundant setHostVisible(true) across CID_EMBED -> CID_EMBED_SUB handoff must not tear down or re-show GPU
        let showCalls = 0;
        cid.gpu = { ready: true, native: true, visible: true, info: { controller: true }, show: () => { showCalls++; }, claim: () => {}, grab: () => {}, ackInput: () => {}, frameWords: () => true };
        cid._gpuReady = true;
        cid.mode = 'embed';
        cid.hostVisible = true;
        cid.shown = true;
        cid.setHostVisible(true);
        assert.strictEqual(showCalls, 0, 'Already-visible host handoff must not re-call gpu.show()');
    });

    await test('Rough road hazard alert redraws without yielding and supports approach vs inside remaining-length (↔) modes', () => {
        const {
            HudAlertTracker,
            decodeTrafficPopupArgs,
            decodeConnectedRoadCondition,
        } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const { decodeGuidanceAlert } = require(path.join(APP_DIR, 'nav_tracker'));
        const {
            resolveAlertDistanceDisplay,
            shortAlertLabel,
            drawHudAlertPill,
            measureHudAlertPill,
            drawHudAlertCard,
            drawHudAlertBanner,
            hudAlertKey,
        } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        // 1. TrafficInformation2 "Rough road": approaching mode (2000 ft) then inside-segment length mode (↔ 400 ft)
        const popApproach = decodeTrafficPopupArgs([true, 'WARNING', {
            eventName: 'Rough road',
            distanceToEvent: { unit: 'FEET', displayLength: 2000, rawLengthMeter: 610 },
            eventLength: { unit: 'FEET', displayLength: 400, rawLengthMeter: 122 },
        }], 'traffic_popup2');
        assert.strictEqual(popApproach.action, 'render');
        assert.strictEqual(popApproach.alert.icon, 'bump');
        assert.strictEqual(popApproach.alert.presentation, 'pill_only');
        assert.strictEqual(popApproach.alert.inside, false);
        assert.strictEqual(popApproach.alert.lengthDist, '400');
        assert.strictEqual(popApproach.alert.lengthUnit, 'ft');
        assert.strictEqual(shortAlertLabel(popApproach.alert, 'en'), 'ROUGH ROAD');
        assert.strictEqual(resolveAlertDistanceDisplay(popApproach.alert, 'en').mode, 'approach');
        assert.strictEqual(resolveAlertDistanceDisplay(popApproach.alert, 'en').text, '2000 ft');

        const popInside = decodeTrafficPopupArgs([true, 'WARNING', {
            eventName: 'Rough road',
            distanceToEvent: { unit: 'FEET', displayLength: 0, rawLengthMeter: 0 },
            eventLength: { unit: 'FEET', displayLength: 400, rawLengthMeter: 122 },
        }], 'traffic_popup2');
        assert.strictEqual(popInside.alert.inside, true);
        assert.strictEqual(popInside.alert.lengthDist, '400');
        assert.strictEqual(resolveAlertDistanceDisplay(popInside.alert, 'en').mode, 'length');
        assert.strictEqual(resolveAlertDistanceDisplay(popInside.alert, 'en').text, '400 ft');

        // 2. GuidanceEventList trafficEvent "Rough road" carries remaining length & does NOT yield on concurrent 0x321
        const gelRough = decodeGuidanceAlert({
            trafficEvent: {
                uid: 9101,
                description: { elements: [{ text: 'Rough road' }] },
                formattedDistance: { distance: '0', unit: 'FEET', rawDistance: 0 },
                formattedLength: { distance: '400', unit: 'FEET', rawDistance: 122 },
                length: 122,
                isInsideEvent: true,
            },
        }, 'guidance_event_list');
        assert(gelRough && gelRough.icon === 'bump' && gelRough.presentation === 'pill_only' && gelRough.inside === true);
        assert.strictEqual(gelRough.lengthDist, '400');
        assert.strictEqual(gelRough.lengthUnit, 'ft');

        const tracker = new HudAlertTracker({ disableFileLog: true });
        const navWith321 = { routeActive: true, slot321Active: true, slot321Content: '0x1000600', hudSlots: '0x321:2', navAlerts: [gelRough] };
        const snapGel = tracker.snapshot(5000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: navWith321 });
        assert.strictEqual(snapGel.yieldHud, false, 'Rough road from GuidanceEventList must NOT yield on concurrent 0x321');
        assert(snapGel.activeAlert && snapGel.activeAlert.lengthDist === '400' && snapGel.activeAlert.inside === true);

        // 3. ConnectedForesight inside segment (distance sentinel 1023, valid remaining length 122m) stays active & formats ↔ 400 ft
        const rcInside = decodeConnectedRoadCondition([{
            backendDataRoadConditionEventtype: 4,
            backendDataRoadConditionUnit: 0,
            backendDataRoadConditionOccurProbability: 90,
            backendDataRoadConditionDistance: 1023,
            backendDataRoadConditionLength: 122,
        }]);
        assert.strictEqual(rcInside.active, true, 'ConnectedForesight must stay active when distance is sentinel 1023 but remaining length > 0');
        assert.strictEqual(rcInside.lengthM, 122);
        const tRc = new HudAlertTracker({ disableFileLog: true });
        tRc.feedConnectedRoadCondition([{
            backendDataRoadConditionEventtype: 4,
            backendDataRoadConditionUnit: 0,
            backendDataRoadConditionOccurProbability: 90,
            backendDataRoadConditionDistance: 1023,
            backendDataRoadConditionLength: 122,
        }], 6000);
        const snapRc = tRc.snapshot(6000, { mode: 'show_and_yield', units: unitsMod.US_PRESET, hudNav: { routeActive: false, slot321Active: true, slot321Content: '0x1000600' } });
        assert.strictEqual(snapRc.yieldHud, false, 'Inside-segment ConnectedForesight must NOT yield on 0x321');
        assert(snapRc.activeAlert && snapRc.activeAlert.inside === true && snapRc.activeAlert.lengthDist === '400' && snapRc.activeAlert.lengthUnit === 'ft');

        // 4. hudAlertKey changes when remaining length ticks down, and pill/card/banner render cleanly with ↔ arrow across EN/ES/ZH-CN
        const inside350 = Object.assign({}, popInside.alert, { lengthDist: '350' });
        assert.notStrictEqual(hudAlertKey(popInside.alert), hudAlertKey(inside350), 'hudAlertKey must reflect remaining length changes');
        const cv = new Canvas(264, 232);
        const bcv = new Canvas(544, 38);
        ['en', 'es', 'zh-CN', 'ru'].forEach((lang) => {
            const wApp = measureHudAlertPill(cv, popApproach.alert, 248, lang);
            const wLen = measureHudAlertPill(cv, popInside.alert, 248, lang);
            assert(wApp > 90 && wApp <= 248 && wLen > 90 && wLen <= 248, lang + ' Rough road pill widths must stay within 248px');
            assert(drawHudAlertPill(cv, popApproach.alert, 8, 4, { maxW: 248, lang }) > 90);
            assert(drawHudAlertPill(cv, popInside.alert, 8, 40, { maxW: 248, lang }) > 90);
            assert.strictEqual(drawHudAlertCard(cv, popInside.alert, { lang }), true);
            assert.strictEqual(drawHudAlertBanner(bcv, popInside.alert, { lang }), true);
        });
    });

    await test('Navigation destination arrival clears stale renderedTurn/dart fallbacks and promotes destination over passed or passive turns', () => {
        const { NavTracker, decodeEvents } = require(path.join(APP_DIR, 'nav_tracker'));

        // 1. Stale renderedTurn (captured on previous mini-map), conclusiveDart & nextIntersection MUST NOT resurrect
        //    once GuidanceEventList freshly reports empty eventsInView at destination arrival
        const nt = new NavTracker({ crStatusPath: '/nonexistent', wazeStatusPath: '/nonexistent' });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'guidingProvider', 'NONE', 1000);
        nt.feedRenderedConfig('HUD.RB.All', { targetUI: 'HUD' });
        nt.feedRenderedContent('HUD.RB.All', {
            ramsesSceneId: 0x01000200,
            type: { contentType: 'HIGH_GUIDING' },
            associatedEvent: {
                intersection: {
                    uid: 9001,
                    direction: 'LEFT',
                    distanceToDestination: 250,
                    guidingStep: 'GS32',
                    formattedDistance: { distance: '100', unit: 'FEET', rawDistance: 30 },
                    description: { elements: [{ text: 'Oak Ave' }] },
                },
            },
        }, 1100);
        nt.feedField('guidance', 'conclusiveDart', {
            maneuver: {
                intersection: {
                    uid: 9001,
                    direction: 'LEFT',
                    distanceToDestination: 250,
                    formattedDistance: { distance: '100', unit: 'FEET', rawDistance: 30 },
                    description: { elements: [{ text: 'Oak Ave' }] },
                },
            },
        }, 1100);
        nt.feedField('guidance', 'nextIntersection', {
            intersection: { elements: [{ text: 'Oak Ave' }] },
            distance: { distance: '100', unit: 'FEET', rawDistance: 30 },
        }, 1100);
        // While before fresh empty reply, maneuver shows Oak Ave
        assert(nt.currentManeuver(1200) && nt.currentManeuver(1200).road === 'Oak Ave');

        // GuidanceEventList now advances to empty eventsInView right at destination while guidanceState is still ACTIVE
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [] }],
        }, 2000, 1950);
        assert.strictEqual(nt.currentManeuver(2100), null,
            'Fresh empty GuidanceEventList at destination must NOT resurrect stale renderedTurn, conclusiveDart, or nextIntersection');

        // 2. Already-passed leading intersection (unit=NONE, rawDistance=0) before destinationManeuver is skipped cleanly
        const decPassed = decodeEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [
                    {
                        intersection: {
                            uid: 9001,
                            direction: 'RIGHT',
                            distanceToDestination: 120,
                            formattedDistance: { distance: '', unit: 'NONE', rawDistance: 0 },
                            description: { elements: [{ text: 'Vista Montana' }] },
                        },
                    },
                    {
                        destinationManeuver: {
                            uid: 9002,
                            position: 'RIGHT',
                            isCheckeredFlag: true,
                            distanceToDestination: 0,
                            formattedDistance: { distance: '100', unit: 'FEET', rawDistance: 30 },
                            description: { elements: [{ text: 'Destination' }] },
                        },
                    },
                ],
            }],
        });
        assert.strictEqual(decPassed.ok, true);
        assert.strictEqual(decPassed.events[0].kind, 'destination',
            'Already-passed turn with unit=NONE & rawDistance=0 must advance immediately to destinationManeuver');
        assert.strictEqual(decPassed.events[0].dir, 'RIGHT');

        // 3. Leading passiveManeuver before an arrival destinationManeuver (empty distance at destination) promotes destination
        const decPassive = decodeEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [
                    {
                        passiveManeuver: {
                            uid: 9010,
                            distanceToDestination: 0,
                            formattedDistance: { distance: '50', unit: 'FEET', rawDistance: 15 },
                            description: { elements: [{ text: 'Oak Ave' }] },
                        },
                    },
                    {
                        destinationManeuver: {
                            uid: 9011,
                            position: 'LEFT',
                            isCheckeredFlag: true,
                            distanceToDestination: 0,
                            formattedDistance: { distance: '', unit: 'NONE', rawDistance: 0 },
                            description: { elements: [{ text: 'Home' }] },
                        },
                    },
                ],
            }],
        });
        assert.strictEqual(decPassive.events[0].kind, 'destination',
            'Arrival destinationManeuver with empty distance must take precedence over passiveManeuver');

        // 4. Stale fallback turn whose dtd > current nextDestinationInfo distance (+60m) is behind the car and suppressed
        const nt2 = new NavTracker({ crStatusPath: '/nonexistent', wazeStatusPath: '/nonexistent' });
        nt2.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt2.feedField('guidance', 'conclusiveDart', {
            maneuver: {
                intersection: {
                    uid: 9020,
                    direction: 'LEFT',
                    distanceToDestination: 400,
                    formattedDistance: { distance: '200', unit: 'FEET', rawDistance: 60 },
                    description: { elements: [{ text: 'Old Turn St' }] },
                },
            },
        }, 1050);
        nt2.feedField('guidance', 'nextDestinationInfo', {
            distanceFromCurrentToFinalDestination: 18,
            formattedDistance: { distance: '50', unit: 'FEET', rawDistance: 18 },
        }, 1100);
        assert.strictEqual(nt2.currentManeuver(1200), null,
            'Fallback turn with dtd=400m must be suppressed when car is already 18m from final destination');
        assert.strictEqual(nt2.snapshot(1200, 1200).destDistM, 18);
    });

    /* 94. All non-hidden app.json settings map to a built RHMI component (zero wireSettings warnings) */
    await test('Non-hidden app.json settings all map to RHMI components and CID-only settings remain persisted', async () => {
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const uiDesc = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'cluster_metrics', 'source', 'rhmiData', 'uiDescriptions', 'ID7', 'uiDescription.json'), 'utf8'));
        const builtNames = new Set();
        Object.keys(uiDesc.containers || {}).forEach((cid) => {
            const c = uiDesc.containers[cid];
            if (c && c.name) builtNames.add(c.name);
            Object.keys((c && c.components) || {}).forEach((k) => {
                if (c.components[k] && c.components[k].name) builtNames.add(c.components[k].name);
            });
        });
        const missing = (spec.settings || [])
            .filter((s) => !s.hidden)
            .map((s) => 'SET_' + s.key.toUpperCase())
            .filter((name) => !builtNames.has(name));
        assert.deepStrictEqual(missing, [], 'Every non-hidden setting must exist in built RHMI uiDescription: ' + missing.join(', '));

        const cidOnlyKeys = [
            'mapLeftDisplay', 'mapRightDisplay', 'mapRightGear', 'mapRightBrake',
            'mapLeftX', 'mapLeftY', 'mapRightX', 'mapRightY', 'gearDigitWarnAck',
        ];
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hidden-sets-'));
        try {
            const { Settings } = require(path.join(ROOT, 'vendor', 'mgu-kit', 'runtime', 'mgu'));
            const st = new Settings(spec.settings, tmpDir, { warn: () => {}, error: () => {} });
            cidOnlyKeys.forEach((k) => {
                const item = st.item(k);
                assert(item && item.hidden === true, k + ' must be marked hidden: true');
                assert.strictEqual(st.get(k), item.default, k + ' must keep its default value');
            });
            st.set('mapLeftDisplay', 'eff_power', 'user');
            st.set('gearDigitWarnAck', true, 'user');
            const st2 = new Settings(spec.settings, tmpDir, { warn: () => {}, error: () => {} });
            assert.strictEqual(st2.get('mapLeftDisplay'), 'eff_power', 'Hidden CID-only setting must persist across reloads');
            assert.strictEqual(st2.get('gearDigitWarnAck'), true, 'Hidden gearDigitWarnAck must persist across reloads');
        } finally {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* 95. CID startup skips eager hidden RHMI sub-screen hydration & redundant English StringBundle/settings pushes */
    await test('Startup skips hidden RHMI sub-screen hydration and hydrates each fallback screen lazily on open', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-lazy-rhmi-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const warns = [];
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'phev', language: 'en', clusterSlotMode: 'panel_only' },
            log: { info: () => {}, warn: (...a) => warns.push(a.join(' ')), error: () => {}, debug: () => {} },
        });
        const cellWrites = {};
        const textWrites = {};
        const visWrites = {};
        let bundlePatchCount = 0;
        const origCells = hu.ui.cells;
        const origText = hu.ui.text;
        const origVis = hu.ui.visible;
        hu.ui.cells = (n, row, obj) => {
            cellWrites[n] = (cellWrites[n] || 0) + 1;
            return origCells(n, row, obj);
        };
        hu.ui.text = (n, txt, row, cell) => {
            textWrites[n] = (textWrites[n] || 0) + 1;
            return origText(n, txt, row, cell);
        };
        hu.ui.visible = (n, on) => {
            visWrites[n] = (visWrites[n] || 0) + 1;
            return origVis(n, on);
        };
        const origBundle = hu.bundle;
        hu.ui.comp('SYSTEM').getStringBundle = () => ({
            setStrings: (patch) => {
                bundlePatchCount++;
                return origBundle.setStrings(patch);
            },
        });

        try {
            hu.start();
            await wait(120);
            // Zero missing RHMI component warnings
            const missingWarns = warns.filter((w) => w.indexOf('no RHMI component') >= 0);
            assert.deepStrictEqual(missingWarns, [], 'Startup must emit zero missing RHMI component warnings');
            // English startup must NOT re-patch StringBundle or flood hidden sub-screens (DIAG, ALERT_PREVIEWS, BACKDROP_CAL, CLUSTER)
            assert.strictEqual(bundlePatchCount, 0, 'English startup must not redundantly call StringBundle.setStrings');
            assert.strictEqual(cellWrites.DIAG_LANG || 0, 0, 'Hidden DIAG screen must not be populated during startup');
            assert.strictEqual(cellWrites.CAL_STATUS || 0, 0, 'Hidden BACKDROP_CAL screen must not be populated during startup');
            assert.strictEqual(cellWrites.WO_STATUS || 0, 0, 'Hidden WIDGET_ORDER screen must not be populated during startup');
            assert.strictEqual(textWrites.ALERT_TPMS_LOW || 0, 0, 'Hidden static buttons must not be rewritten during English MAIN startup');
            assert.strictEqual(visWrites.SET_HVSOCGAUGE || 0, 0, 'Hidden CLUSTER screen visibility must not run during startup');
            // Visible MAIN screen IS hydrated
            assert((cellWrites.STATUS_SUMMARY || 0) >= 1, 'Visible MAIN screen must still hydrate STATUS_SUMMARY');

            // Opening CLUSTER lazily hydrates CLUSTER visibility & button labels once
            await hu.ui.open('CLUSTER');
            await wait(40);
            assert((visWrites.SET_HVSOCGAUGE || 0) >= 1, 'Opening CLUSTER must lazily hydrate CLUSTER controls');
            assert.strictEqual(textWrites.ALERT_TPMS_LOW, 1, 'First sub-screen open hydrates static labels once');

            // Opening HUD next in same language & unit does NOT redundantly rewrite all 40 static buttons again
            await hu.ui.open('HUD');
            await wait(40);
            assert((visWrites.SET_HUDNAVMODE || 0) >= 1, 'Opening HUD must lazily hydrate HUD controls');
            assert.strictEqual(textWrites.ALERT_TPMS_LOW, 1, 'Switching sub-screens in same language/unit must not re-push all static buttons');

            // Opening DIAG lazily hydrates DIAG rows
            await hu.ui.open('DIAG');
            await wait(40);
            assert((cellWrites.DIAG_LANG || 0) >= 1, 'Opening DIAG must lazily populate DIAG rows');
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* 96. Switching Cluster or Alerts sub-tabs via iDrive controller keeps focus on the clicked sub-tab */
    await test('Switching Cluster and Alerts sub-tabs with iDrive controller keeps focus on the active sub-tab', () => {
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        vals.clusterSlotMode = 'panel_only';
        vals.alertsEnabled = true;
        const settings = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
        const cid = new CidUi({
            settings, spec: appSpec, getLang: () => 'en',
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: unitsMod.US_PRESET, profile: { vehicleType: 'phev', hasHud: true, alerts: [] } }),
        });

        // Cluster sub-tabs: focus starts on Mode bar, step to Readouts and click -> focus stays on Readouts!
        cid.openView('cluster');
        cid.ccuActive = true;
        cid.renderToCanvas();
        let focusables = cid._focusableHits();
        assert.strictEqual(focusables[cid.focusIdx].segmentBar, true, 'Initial Cluster focus starts on Mode segment bar');

        const readoutsIdx = focusables.findIndex((h) => h.focusKey === 'subtab:readouts');
        const styleIdx = focusables.findIndex((h) => h.focusKey === 'subtab:style');
        assert(readoutsIdx > cid.focusIdx && styleIdx === readoutsIdx + 1, 'Cluster sub-tabs must follow Mode bar in focus order');

        // Press Readouts sub-tab via iDrive controller
        cid.focusIdx = readoutsIdx;
        cid.handleCcu({ knob: 0, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 0, press: 0, tilt: 0 });
        cid.renderToCanvas();
        assert.strictEqual(cid.clusterSub, 'readouts');
        focusables = cid._focusableHits();
        assert.strictEqual(focusables[cid.focusIdx].focusKey, 'subtab:readouts',
            'Clicking Readouts sub-tab via iDrive must keep focus on Readouts instead of jumping to Mode');

        // Rotate +1 click clockwise -> lands right on Style & Position, press -> stays on Style & Position!
        cid.handleCcu({ knob: 1, press: 0, tilt: 0 });
        cid.renderToCanvas();
        focusables = cid._focusableHits();
        assert.strictEqual(focusables[cid.focusIdx].focusKey, 'subtab:style');
        cid.handleCcu({ knob: 1, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 1, press: 0, tilt: 0 });
        cid.renderToCanvas();
        assert.strictEqual(cid.clusterSub, 'style');
        focusables = cid._focusableHits();
        assert.strictEqual(focusables[cid.focusIdx].focusKey, 'subtab:style',
            'Clicking Style & Position sub-tab via iDrive must keep focus on Style & Position');

        // Smart Alerts sub-tabs: switching to Preview Alerts keeps focus on Preview Alerts tab!
        cid.openView('alerts');
        cid.renderToCanvas();
        focusables = cid._focusableHits();
        const prevTabIdx = focusables.findIndex((h) => h.focusKey === 'subtab:previews');
        assert(prevTabIdx >= 0, 'Alerts screen must expose subtab:previews');
        cid.focusIdx = prevTabIdx;
        cid.handleCcu({ knob: 1, press: 1, tilt: 0 });
        cid.handleCcu({ knob: 1, press: 0, tilt: 0 });
        cid.renderToCanvas();
        assert.strictEqual(cid.alertsSub, 'previews');
        focusables = cid._focusableHits();
        assert.strictEqual(focusables[cid.focusIdx].focusKey, 'subtab:previews',
            'Clicking Preview Alerts sub-tab via iDrive must keep focus on Preview Alerts');
    });

    /* 97. Optional LocalSend log export (multi-file send + progress + close cleanup) and SSH path fallback */
    await test('Optional LocalSend log export sends logs wirelessly when available and shows SSH path fallback otherwise', async () => {
        const EventEmitter = require('events');
        const { LogExporter, collectLogFiles, friendlyLocalSendError } = require(path.join(APP_DIR, 'log_exporter'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        // LocalSend must NEVER be a hard requirement in app.json
        assert(!appSpec.requires || !appSpec.requires['mgu-localsend'],
            'mgu-localsend must remain an optional runtime integration, not in app.json requires');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-log-export-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'cluster_metrics.log'), '2026-12-20 INFO starting cluster_metrics\n');
            fs.writeFileSync(path.join(tmpDir, 'hud-alerts.jsonl'), '{"event":"Rough road"}\n');

            const scanned = collectLogFiles(tmpDir);
            assert.strictEqual(scanned.files.length, 2, 'Must collect existing log files from dataDir');
            assert.strictEqual(scanned.primaryPath, path.join(tmpDir, 'cluster_metrics.log'));

            // 1. Unavailable path: missing socket -> phase='unavailable', SSH primaryPath preserved
            const missingSock = path.join(tmpDir, 'nonexistent-localsend.sock');
            const expOff = new LogExporter({ dataDir: tmpDir, socketPath: missingSock });
            const stOff = await expOff.open();
            assert.strictEqual(stOff.phase, 'unavailable');
            assert.strictEqual(stOff.available, false);
            assert.strictEqual(stOff.primaryPath, path.join(tmpDir, 'cluster_metrics.log'));
            assert.strictEqual(stOff.files.length, 2);

            // Render Export Logs drawer in EN, ES & ZH-CN while unavailable (stays at Depth 2!)
            const vals = {};
            appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
            const settings = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
            let curLang = 'en';
            let closeCalls = 0;
            const cid = new CidUi({
                settings, spec: appSpec, getLang: () => curLang,
                getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: unitsMod.US_PRESET, profile: { vehicleType: 'phev', hasHud: true, alerts: [] } }),
                actions: {
                    getLogExportState: () => expOff.getState(),
                    openLogExport: () => {},
                    closeLogExport: () => { closeCalls++; expOff.close(); },
                    refreshLogExport: () => {},
                },
            });
            cid.openView('diag');
            cid.openLogExport();
            assert.strictEqual(cid.navDepth(), 2, 'Export Logs drawer must stay at Depth 2 with zero RHMI push');
            ['en', 'es', 'zh-CN', 'ru'].forEach((l) => {
                curLang = l;
                cid.renderToCanvas();
            });
            cid.closeOverlay();
            assert.strictEqual(cid.logExportOpen, false);
            assert.strictEqual(closeCalls, 1, 'Closing Export Logs drawer must close LogExporter');

            // 2. Available path: mock NDJSON LocalSend daemon over in-memory socket
            const seenOps = [];
            let activeSock = null;
            let destroyedCount = 0;
            const connectFn = () => {
                const s = new EventEmitter();
                s._alreadyConnected = true;
                s.setEncoding = () => {};
                s.destroy = () => {
                    if (!s._destroyed) {
                        s._destroyed = true;
                        destroyedCount++;
                        s.emit('close');
                    }
                };
                s.write = (chunk) => {
                    const req = JSON.parse(String(chunk).trim());
                    seenOps.push(req);
                    const reply = (obj) => {
                        setImmediate(() => {
                            if (!s._destroyed) s.emit('data', JSON.stringify(obj) + '\n');
                        });
                    };
                    if (req.op === 'ping') {
                        reply({ type: 'reply', rid: req.rid, ok: true, version: '0.2.3', apiVersion: 1, capabilities: ['send_multi', 'seq_state'] });
                    } else if (req.op === 'state') {
                        reply({ type: 'reply', rid: req.rid, ok: true, seq: 1, state: { seq: 1, alias: 'Fast Pine', peers: [] } });
                    } else if (req.op === 'start_discovery') {
                        activeSock = s;
                        reply({
                            type: 'reply', rid: req.rid, ok: true, seq: 2,
                            state: {
                                seq: 2, alias: 'Fast Pine', localIp: '172.16.222.97',
                                peers: [{ id: 'peer-iphone', alias: 'iPhone 16 Pro', deviceModel: 'iPhone', ip: '172.16.222.10' }],
                            },
                        });
                    } else if (req.op === 'send_multiple_files') {
                        reply({
                            type: 'reply', rid: req.rid, ok: true, transferId: 'tr_1', seq: 3,
                            state: {
                                seq: 3,
                                activeTransfer: { transferId: 'tr_1', direction: 'out', state: 'sending', peerAlias: 'iPhone 16 Pro', percent: 60, filesDone: 1, filesTotal: 2 },
                            },
                        });
                        setTimeout(() => {
                            if (!s._destroyed) {
                                s.emit('data', JSON.stringify({
                                    type: 'transfer_done', ok: true,
                                    transfer: { transferId: 'tr_1', direction: 'out', state: 'done', peerAlias: 'iPhone 16 Pro', filesDone: 2, filesTotal: 2, percent: 100 },
                                }) + '\n');
                            }
                        }, 20);
                    }
                };
                return s;
            };

            const expOn = new LogExporter({ dataDir: tmpDir, connectFn });
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            await expOn.open();
            await wait(30);
            const stDisc = expOn.getState();
            assert.strictEqual(stDisc.available, true);
            assert.strictEqual(stDisc.phase, 'discovering');
            assert.strictEqual(stDisc.alias, 'Fast Pine');
            assert.strictEqual(stDisc.peers.length, 1);
            assert.strictEqual(stDisc.peers[0].alias, 'iPhone 16 Pro');

            // Render drawer while discovering peers
            cid.actions.getLogExportState = () => expOn.getState();
            cid.openLogExport();
            cid.renderToCanvas();

            // Send logs to discovered peer -> uses send_multiple_files for both files and finishes cleanly
            await expOn.sendToPeer('peer-iphone');
            const sendReq = seenOps.find((r) => r.op === 'send_multiple_files');
            assert(sendReq && sendReq.peerId === 'peer-iphone' && sendReq.files.length === 2,
                'Must invoke send_multiple_files with both log files');
            await wait(45);
            const stDone = expOn.getState();
            assert.strictEqual(stDone.phase, 'sent');
            assert.strictEqual(stDone.lastSentPeer, 'iPhone 16 Pro');
            assert.strictEqual(stDone.lastSentCount, 2);

            // Friendly error copy translates codes cleanly without leaking raw codes
            const errTxt = friendlyLocalSendError('peer_declined', 'en');
            assert(errTxt.indexOf('declined') >= 0 && errTxt.indexOf('peer_declined') < 0);

            // Closing exporter tears down the LocalSend socket so daemon can idle-exit
            const beforeCloseDestroy = destroyedCount;
            expOn.close();
            assert(activeSock && destroyedCount > beforeCloseDestroy, 'Closing LogExporter must destroy active LocalSend socket');
            assert.strictEqual(expOn.getState().phase, 'idle');
        } finally {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* Disk-backed TTF/TTC reader parity + NFD diacritic fallback */
    await test('Disk-backed parseTtfFile matches parseTtf contours, parses TTC headers & falls back via NFD', async () => {
        const bf = require(path.join(APP_DIR, 'bmw_font'));
        const fontsMod = require(path.join(APP_DIR, 'lib', 'fonts'));
        const packBuf = fs.readFileSync(path.join(APP_DIR, bf.LATIN_PACK_FILENAME));
        const rawTtf = zlib.inflateSync(packBuf.slice(12));
        const mem = bf.parseTtf(rawTtf);
        assert(mem && mem.numGlyphs > 100, 'parseTtf must parse latin_auto.pack');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-font-test-'));
        try {
            const ttfPath = path.join(tmpDir, 'latin.ttf');
            fs.writeFileSync(ttfPath, rawTtf);
            const disk = bf.parseTtfFile(ttfPath);
            assert(disk && disk.diskBacked === true, 'parseTtfFile must open disk-backed handle');
            assert.strictEqual(disk.numGlyphs, mem.numGlyphs);
            assert.strictEqual(disk.unitsPerEm, mem.unitsPerEm);
            for (const ch of 'A8éñß') {
                const cp = ch.codePointAt(0);
                const gidMem = mem.cmapLookup(cp);
                const gidDisk = disk.cmapLookup(cp);
                assert.strictEqual(gidDisk, gidMem, 'cmap parity for ' + ch);
                assert.strictEqual(disk.advanceUnits(gidDisk), mem.advanceUnits(gidMem), 'advance parity for ' + ch);
                assert.deepStrictEqual(disk.decodeContours(gidDisk), mem.decodeContours(gidMem), 'contour parity for ' + ch);
            }
            disk.close();

            // Synthesize a 1-face TTC wrapper (table offsets shifted by 16-byte TTC header)
            const ttcHdr = Buffer.alloc(16);
            ttcHdr.write('ttcf', 0, 4, 'ascii');
            ttcHdr.writeUInt32BE(0x00010000, 4);
            ttcHdr.writeUInt32BE(1, 8);
            ttcHdr.writeUInt32BE(16, 12);
            const shifted = Buffer.from(rawTtf);
            const nTbl = shifted.readUInt16BE(4);
            for (let i = 0; i < nTbl; i++) {
                const rec = 12 + i * 16;
                shifted.writeUInt32BE(shifted.readUInt32BE(rec + 8) + 16, rec + 8);
            }
            const ttcPath = path.join(tmpDir, 'latin.ttc');
            fs.writeFileSync(ttcPath, Buffer.concat([ttcHdr, shifted]));
            const ttc = bf.parseTtfFile(ttcPath, (f) => f.cmapLookup(65) > 0);
            assert(ttc && ttc.diskBacked === true && ttc.cmapLookup(0x00e9) === mem.cmapLookup(0x00e9),
                'parseTtfFile must parse TTC collection face with absolute table offsets');
            ttc.close();

            // NFD fallback: force a font handle that lacks U+0101 ('ā') but has 'a'
            const fMock = {
                _vec: 'nfd_test',
                _ttf: {
                    unitsPerEm: mem.unitsPerEm, ascent: mem.ascent, descent: mem.descent,
                    cmapLookup(cp) { return cp === 0x0101 ? 0 : mem.cmapLookup(cp); },
                    advanceUnits(gid) { return mem.advanceUnits(gid); },
                    decodeContours(gid) { return mem.decodeContours(gid); },
                },
                _emb: 0,
                size: 24,
            };
            const rg = fontsMod.resolveGlyph(fMock, 0x0101);
            assert(rg && rg.g && rg.g[2] > 0, 'resolveGlyph must gracefully fall back from unmapped accented Latin via NFD');
        } finally {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* Cover JPEG thumbEdge scaling, single-buffer frameMessage wire parity & _upload scratch reuse */
    await test('JPEG thumbEdge downscales RGBA allocation, ClusterRender packs single wire buffer & _upload reuses prevBuf', async () => {
        const { decodeCoverThumb } = require(path.join(APP_DIR, 'image_decode'));
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. ClusterRender partial dirty-rect wire packet parity + imageStats
        const cr = new ClusterRender('test_app', '/tmp/nonexistent.sock');
        const writes = [];
        cr.sock = { write(buf) { writes.push(Buffer.from(buf)); return true; } };
        cr.ready = true;
        const ref = cr.image({ target: 'panel', x: 0, y: 0, w: 8, h: 6, iw: 8, ih: 6, visible: 1, z: 1 });
        const fullPx = Buffer.alloc(8 * 6 * 4, 0x11);
        cr.pixels(ref, null, fullPx);
        assert.strictEqual(cr.imageStats.full, 1);
        const sub = Buffer.alloc(2 * 2 * 4, 0x7a);
        cr.pixels(ref, [{ x: 2, y: 1, w: 2, h: 2 }], sub);
        assert.strictEqual(cr.imageStats.partial, 1);
        const pkt = writes[writes.length - 1];
        // 5-byte frame header + 14-byte msg header + 1*8-byte rect + 16 pixel bytes = 43 bytes
        assert.strictEqual(pkt.length, 43, 'partial frame packet length must be exact');
        assert.strictEqual(pkt.readUInt32LE(0), 39, 'wire length prefix must equal packet.length - 4');
        assert.strictEqual(pkt[4], 0x46, 'FRAME_T must be 0x46 ("F")');
        assert.strictEqual(pkt.readUInt16LE(5 + 12), 1, 'rect count must be 1');
        assert.strictEqual(pkt.readUInt16LE(5 + 14), 2, 'rect.x');
        assert.strictEqual(pkt.readUInt16LE(5 + 16), 1, 'rect.y');
        assert.strictEqual(pkt.readUInt16LE(5 + 18), 2, 'rect.w');
        assert.strictEqual(pkt.readUInt16LE(5 + 20), 2, 'rect.h');
        assert(pkt.slice(5 + 22).equals(sub), 'packed dirty pixels must match sub-rect bytes');

        // 2. OverlayRenderer._upload reuses prevBuf on forceWhole and skips identical frames
        const ov = new OverlayRenderer({ ClusterRenderCtor: ClusterRender });
        let pixelCalls = 0;
        ov.cr = {
            layers: new Map(),
            image(o) { const r = this.layers.size + 1; this.layers.set(r, { opts: o }); return r; },
            set() {},
            pixels() { pixelCalls++; },
        };
        const l = ov._ensureOrLocal('test_reuse', { target: 'panel', x: 0, y: 0, w: 16, h: 8, visible: true, z: 1 });
        l.cv.fillRect(0, 0, 16, 8, [10, 20, 30, 255]);
        ov._upload('test_reuse', true);
        const firstPrevBuf = l.prevBuf;
        assert.strictEqual(pixelCalls, 1);
        ov._upload('test_reuse', false); // identical buffer -> skipped by native Buffer.equals fast-path
        assert.strictEqual(pixelCalls, 1, 'identical buffer must skip pixel upload');
        l.cv.fillRect(2, 2, 4, 2, [200, 100, 50, 255]);
        ov._upload('test_reuse', false);
        assert.strictEqual(pixelCalls, 2);
        assert(ov._rectScratch && ov._rectScratch.length <= 65536, 'partial packRect must reuse bounded scratch buffer');
        ov._upload('test_reuse', true);
        assert.strictEqual(l.prevBuf, firstPrevBuf, 'forceWhole must copy into existing prevBuf without reallocating');
        assert.strictEqual(typeof decodeCoverThumb, 'function');
    });

    /* HUD list yield (0x322/0x371/0x372), decodeCallState negative strings, recommended lane hi & sentinel caps */
    await test('HUD yields to steering-wheel lists, decodeCallState handles NO_ACTIVE_CALL, split lanes share stem & 4090..4092 sentinels filtered', async () => {
        const { parseHudStatusText, decodeLanes } = require(path.join(APP_DIR, 'nav_tracker'));
        const { HudAlertTracker, decodeCallState } = require(path.join(APP_DIR, 'hud_alert_tracker'));
        const { drawHudNav, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { decodeResetLogicData } = require(path.join(APP_DIR, 'signals'));
        const { Canvas } = require(path.join(APP_DIR, 'lib', 'canvas'));

        // 1. Steering-wheel media/radio/phone scroll list in 0x322 / 0x371 / 0x372
        const parked = parseHudStatusText('slot 0x322 status 1: 0x00401234 class 2 map 3\nslot 0x371 status 1: 0x01000312 class 1 map 1');
        assert.strictEqual(parked.listSlot, '', 'Parked map=3 and stock guidance 0x01000312 must not trigger HUD list yield');
        const activeList = parseHudStatusText('slot 0x322 status 1: 0x00401234 class 2 map 2');
        assert.strictEqual(activeList.listSlot, '0x322', 'Active map=2 content in 0x322 must trigger HUD list yield');
        const hat = new HudAlertTracker({ logPath: path.join(os.tmpdir(), 'cm-hat-list-test.jsonl') });
        const evalRes = hat.snapshot(10000, { hudNav: { hudListSlot: '0x322', hudListContent: '0x401234' }, units: { distUnit: 'mi' }, mode: 'always_show' });
        assert.strictEqual(evalRes.yieldHud, true, 'HUD must yield to steering-wheel scroll list even in always_show mode');
        assert.strictEqual(evalRes.yieldReason, 'hud_list_0x322');

        // 2. decodeCallState negative-prefix ordering & empty values
        for (const idleVal of ['NO_ACTIVE_CALL', 'INACTIVE', 'NOT_CONNECTED', 'CALL_ENDED', false, [], {}, 0, 5, '7']) {
            assert.strictEqual(decodeCallState(idleVal), 0, 'decodeCallState must map ' + JSON.stringify(idleVal) + ' to idle 0');
        }
        assert.strictEqual(decodeCallState('INCOMING_CALL'), 1);
        assert.strictEqual(decodeCallState('ACTIVE_CALL'), 2);
        assert.strictEqual(decodeCallState('DIALING'), 3);
        assert.strictEqual(decodeCallState('ON_HOLD'), 4);

        // 3. Recommended lane highlight fallback + Left+Right split lane shared stem render
        const decL = decodeLanes({
            rows: [{
                recommendedCarPositionLaneIndex: 1,
                lanes: [
                    { directionsToFollow: [], otherDirections: ['LEFT'], isHighlighted: false },
                    { directionsToFollow: ['LEFT'], otherDirections: ['RIGHT'], isHighlighted: false },
                ],
            }],
        });
        assert(decL && decL.rec === 1 && decL.lanes[1].hi === true, 'recommended lane with follows must auto-highlight');
        const cv = new Canvas(NW, NH);
        drawHudNav(cv, { kind: 'turn', dir: 'LEFT', road: 'Main St', dist: '200', unit: 'ft', lanes: decL });
        let litPx = 0;
        for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 20) litPx++;
        assert(litPx > 200, 'Left+Right split lane must render cleanly');

        // 4. BN2020 4090..4092 sentinel rejection & upper sanity caps
        const badAvg = decodeResetLogicData({ consumptionCombustionCurrentDigit: 4091, combustionUnit: 1 });
        assert.strictEqual(badAvg.avgFuelL100, null, '4091 sentinel must be rejected on averageConsumption fallback');
        const crazyAvg = decodeResetLogicData({ consumptionCombustionCurrentDigit: 1500, combustionUnit: 1 });
        assert.strictEqual(crazyAvg.avgFuelL100, null, 'avgFuelL100 > 99.9 must be capped out');
        const crazySpd = decodeResetLogicData({
            bcData3: [{ resetOption: 1, speedAverage: 4091, counterDistance: 65533 }],
            bcUnits: { tachoDigital: 1 },
        });
        assert.strictEqual(crazySpd.avgSpeedKmh, null, '4091 speedAverage sentinel must be rejected');
        assert.strictEqual(crazySpd.tripDistKm, null, '65533 counterDistance sentinel must be rejected');
    });

    /* Per-driver BMW key fob settings persistence (DriverProfileStore) */
    await test('DriverProfileStore isolates per-key settings, reverts cleanly to shared & persists across restarts', async () => {
        const { DriverProfileStore, extractProfileId } = require(path.join(APP_DIR, 'driver_profile'));
        assert.strictEqual(extractProfileId({ currentUserAccountReference: 'driver-key-1' }), 'driver-key-1');
        assert.strictEqual(extractProfileId('  '), null);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dp-test-'));
        try {
            const settingsFile = path.join(tmpDir, 'settings.json');
            const makeSettings = (init) => ({
                file: settingsFile,
                memoryOnly: false,
                schema: [{ key: 'hudNudgeY' }, { key: 'language' }, { key: 'driverProfileOwn' }],
                values: Object.assign({ hudNudgeY: 0, language: 'auto', driverProfileOwn: false }, init),
            });

            const s1 = makeSettings();
            let appliedCount = 0;
            const dp1 = new DriverProfileStore({ settings: s1, dataDir: tmpDir, onApplied: () => { appliedCount++; } });

            // Before any driver profile is detected, enabling own settings refuses safely
            assert.strictEqual(dp1.setOwnForCurrentDriver(true), false);
            assert.strictEqual(s1.values.driverProfileOwn, false);

            // Driver A signs in -> shared by default; edit shared hudNudgeY = -10
            dp1.feedProfileEvent({ currentUserAccountReference: 'driverA' });
            s1.values.hudNudgeY = -10;
            dp1.onSettingChanged('hudNudgeY', -10);
            dp1.flushDisk();

            // Enable own settings for Driver A and set Driver A's personal hudNudgeY = 20
            assert.strictEqual(dp1.setOwnForCurrentDriver(true), true);
            assert.strictEqual(s1.values.driverProfileOwn, true);
            s1.values.hudNudgeY = 20;
            s1.values.language = 'zh-CN';
            dp1.onSettingChanged('hudNudgeY', 20);
            dp1.flushDisk();

            // Switch to Driver B (not opted into own) -> receives shared hudNudgeY = -10, own = false
            dp1.feedProfileEvent('driverB');
            assert.strictEqual(s1.values.driverProfileOwn, false);
            assert.strictEqual(s1.values.hudNudgeY, -10);
            assert.strictEqual(s1.values.language, 'auto');

            // Switch back to Driver A -> restores Driver A's own hudNudgeY = 20 & language = zh-CN
            dp1.feedProfileEvent('driverA');
            assert.strictEqual(s1.values.driverProfileOwn, true);
            assert.strictEqual(s1.values.hudNudgeY, 20);
            assert.strictEqual(s1.values.language, 'zh-CN');
            assert(appliedCount >= 3);
            dp1.stop();

            // Reload from disk in fresh instance -> Driver A still restores own settings
            const s2 = makeSettings();
            const dp2 = new DriverProfileStore({ settings: s2, dataDir: tmpDir });
            dp2.feedProfileEvent('driverA');
            assert.strictEqual(s2.values.driverProfileOwn, true);
            assert.strictEqual(s2.values.hudNudgeY, 20);
            // Reverting Driver A to shared restores -10
            dp2.setOwnForCurrentDriver(false);
            assert.strictEqual(s2.values.driverProfileOwn, false);
            assert.strictEqual(s2.values.hudNudgeY, -10);
            dp2.stop();
        } finally {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* FM / HD Radio & SiriusXM station logos and slideshow artwork */
    await test('MediaTracker displays FM/HD & SiriusXM station logos/art, isolates from CarPlay & clears on station/source switch', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        const mt = new MediaTracker({ log: { info() {}, warn() {}, debug() {} } });

        // Simulate switching HMI menu to FM Radio (iconKind = 5 = FM)
        mt.feedHmiMenu({
            sink: 0,
            selectedEntryId: 'fm_1',
            menuEntries: [
                { id: 'fm_1', name: 'FM', iconKind: 5 },
                { id: 'cp_1', name: 'CarPlay', iconKind: 16 },
                { id: 'sxm_1', name: 'SiriusXM', iconKind: 4 },
            ],
        });
        assert.strictEqual(mt.source, 'FM Radio');

        // Feed TunerFmAmDab.currentStationFmDabAm with ByteBufferData stationIconPicture
        const okFm = mt.feedTunerStation({
            stationListEntry: {
                stationLongName: 'KQED 88.5 FM',
                stationIconPicture: { format: 'PNG', data: new Uint8Array(iconPng) },
            },
        }, true, 'fm');
        assert.strictEqual(okFm, true, 'FM stationIconPicture must decode cleanly');
        assert(mt.cover && mt.cover.w === 176 && mt._coverSource === 'tuner', 'FM station logo must populate cover');

        // Switching to CarPlay clears the FM station logo so it never bleeds into CarPlay
        mt.feedHmiMenu({ sink: 0, selectedEntryId: 'cp_1' });
        assert.strictEqual(mt.cover, null, 'Switching to CarPlay must clear FM tuner logo');

        // While CarPlay is actively playing, background FM station updates must NOT hijack cover
        mt.feedMediaPlayerState('PLAY', Date.now(), 'CarPlayMedia');
        mt.feedTunerStation({
            stationListEntry: {
                stationLongName: 'KCBS 106.9 FM',
                stationIconPicture: { format: 'PNG', data: iconPng },
            },
        }, true, 'fm');
        assert.strictEqual(mt.cover, null, 'Background FM update must not overwrite active CarPlay playback');

        // Switching to SiriusXM and feeding TunerSdars stationIconPicture populates cover
        mt.feedHmiMenu({ sink: 0, selectedEntryId: 'sxm_1' });
        mt.feedTunerStation({
            stationListEntry: {
                stationLongName: 'SiriusXM Chill',
                stationIconPicture: { format: 'PNG', data: iconPng },
            },
        }, true, 'sxm');
        assert(mt.cover && mt._coverSource === 'tuner', 'SiriusXM station logo must populate cover');

        // Switching to a new SiriusXM station without artwork clears stale logo
        mt.feedTunerStation({
            stationListEntry: { stationLongName: 'No Logo Station' },
        }, true, 'sxm');
        assert.strictEqual(mt.cover, null, 'Tuning to a station without logo must clear stale previous logo');
    });

    /* Linux /proc CPU & memory sampler for Diagnostics tab (perf_sampler.js) */
    await test('perf_sampler computes machine-normalized CPU% across OAP, cluster-render- & waze-on-cluster', async () => {
        const ps = require(path.join(APP_DIR, 'perf_sampler'));
        const tmpProc = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-proc-'));
        try {
            fs.mkdirSync(path.join(tmpProc, 'self'));
            fs.mkdirSync(path.join(tmpProc, '101'));
            fs.mkdirSync(path.join(tmpProc, '202'));
            fs.writeFileSync(path.join(tmpProc, 'meminfo'), 'MemTotal: 4096000 kB\nMemAvailable: 1454080 kB\n');
            fs.writeFileSync(path.join(tmpProc, 'loadavg'), '0.82 0.75 0.68 1/300 400\n');
            fs.writeFileSync(path.join(tmpProc, 'self', 'status'), 'VmHWM:\t55296 kB\nRssAnon:\t32768 kB\n');
            fs.writeFileSync(path.join(tmpProc, '101', 'comm'), 'cluster-render-\n');
            fs.writeFileSync(path.join(tmpProc, '202', 'comm'), 'waze-on-cluster\n');

            const mkStat = (pid, comm, u, s, start) => pid + ' (' + comm + ') S 1 1 1 0 -1 0 0 0 0 0 ' + u + ' ' + s + ' 0 0 20 0 1 0 ' + start + ' 0 0';
            fs.writeFileSync(path.join(tmpProc, 'stat'), 'cpu  1000 0 500 8000 500 0 0 0\ncpu0 500 0 250 4000 250\ncpu1 500 0 250 4000 250\n');
            fs.writeFileSync(path.join(tmpProc, 'self', 'stat'), mkStat(50, 'node', 100, 20, 10));
            fs.writeFileSync(path.join(tmpProc, '101', 'stat'), mkStat(101, 'cluster-render-', 200, 40, 11));
            fs.writeFileSync(path.join(tmpProc, '202', 'stat'), mkStat(202, 'waze-on-cluster', 300, 10, 12));

            const s1 = ps.sample(null, 1000, tmpProc);
            assert(s1 && s1.data.cores === 2 && s1.data.availableMB === 1420);

            // Advance 1000 total ticks: 150 busy, 50 iowait, 800 idle; oap +20 (2.0%), render +50 (5.0%), map +10 (1.0%)
            fs.writeFileSync(path.join(tmpProc, 'stat'), 'cpu  1100 0 550 8800 550 0 0 0\ncpu0 550 0 275 4400 275\ncpu1 550 0 275 4400 275\n');
            fs.writeFileSync(path.join(tmpProc, 'self', 'stat'), mkStat(50, 'node', 115, 25, 10));
            fs.writeFileSync(path.join(tmpProc, '101', 'stat'), mkStat(101, 'cluster-render-', 240, 50, 11));
            fs.writeFileSync(path.join(tmpProc, '202', 'stat'), mkStat(202, 'waze-on-cluster', 308, 12, 12));

            const s2 = ps.sample(s1.next, 2000, tmpProc);
            assert.strictEqual(s2.data.busyPct, 15);
            assert.strictEqual(s2.data.ioWaitPct, 5);
            assert.strictEqual(s2.data.cpuPct.oap, 2);
            assert.strictEqual(s2.data.cpuPct.render, 5);
            assert.strictEqual(s2.data.cpuPct.map, 1);

            const resMem = ps.resident(tmpProc);
            assert.strictEqual(resMem.VmHWMMB, 54);
            const line = ps.formatDiagPerf(s2.data, resMem);
            assert(line.indexOf('OAP 2.0%') >= 0 && line.indexOf('Render 5.0%') >= 0 && line.indexOf('Map 1.0%') >= 0 && line.indexOf('Free 1420 MB') >= 0,
                'Formatted perf line must contain process CPUs and Free MB: ' + line);
        } finally {
            try { fs.rmSync(tmpProc, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    /* Stationary dashed position guide outlines over real live content (auto-clear on motion/exit) */
    await test('Position guide renders dashed outline over real live widgets while parked and clears when moving', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const ov = new OverlayRenderer({});
        const baseModel = {
            telemetry: { speedKmh: 0, rpm: 0, stage: 'P', gear: 0, soc: 72, cabinTempC: 21, driveMode: 'comfort' },
            units: { system: 'us', distUnit: 'mi', speedUnit: 'mph', tempUnit: 'F', pressUnit: 'psi', evEffUnit: 'mi_kwh', fuelEffUnit: 'mpg_us' },
            profile: { vehicleType: 'phev', engineOn: false, hasHud: true },
            efficiency: { instantEvKmPerKwh: null, instantFuelLPer100km: null },
            positionGuide: 'gear_d',
            lang: 'en',
        };
        const settings = { clusterSlotMode: 'panel_only', hudMode: 'on', gearDisplay: 'next_to_d', gearDigitX: 1455 };
        ov.render(baseModel, settings, 10000);
        const g0 = ov.layers.pos_guide_0;
        assert(g0 && g0.visible && g0.rect.x === 1455, 'gear_d guide must draw dashed box at gearDigitX while parked');
        // Verify border is dashed (has both lit cyan dashes and transparent gaps along top edge) and interior is completely transparent (no fake sample content)
        const d = g0.cv.d;
        let topLit = 0, topGap = 0, interiorLit = 0;
        for (let x = 0; x < g0.rect.w; x++) {
            if (d[x * 4 + 3] > 0) topLit++; else topGap++;
        }
        for (let y = 3; y < g0.rect.h - 3; y++) {
            for (let x = 3; x < g0.rect.w - 3; x++) {
                if (d[(y * g0.rect.w + x) * 4 + 3] > 0) interiorLit++;
            }
        }
        assert(topLit > 0 && topGap > 0, 'Position guide border must be dashed (lit=' + topLit + ', gap=' + topGap + ')');
        assert.strictEqual(interiorLit, 0, 'Position guide interior must remain transparent (real content only, zero fake sample)');

        // Once vehicle starts rolling (> 0.5 km/h), position guide clears immediately
        ov.render(Object.assign({}, baseModel, { telemetry: Object.assign({}, baseModel.telemetry, { speedKmh: 5 }) }), settings, 10250);
        assert.strictEqual(ov.layers.pos_guide_0, undefined, 'Position guide must clear immediately once moving');
    });

    /* Sport mode & vehicle-aware cluster theme: neutral utility labels, ICE/PHEV/BEV accent rules, de-duplication & compact brake rail */
    await test('Sport mode adapts PHEV layout (compact brake rail, Boost+Torque subline, gear hide) & vehicle-aware theme with neutral labels', async () => {
        const { driveModeOf } = require(path.join(APP_DIR, 'signals'));
        const {
            OverlayRenderer, resolveClusterAccentTheme, clusterThemePalette, BRAKE_RAIL_BASE, BRAKE_RAIL_ICE_BASE,
        } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. G30 BN2020 ActualValueModeDrivingExperience2 numeric & string enum coverage (incl. PHEV Sport & Boost)
        assert.strictEqual(driveModeOf(1), 'sport');
        assert.strictEqual(driveModeOf(15), 'sport');  // PHEV_SPORT_STANDARD
        assert.strictEqual(driveModeOf(16), 'sport');  // PHEV_SPORT_INDIVIDUAL
        assert.strictEqual(driveModeOf(23), 'sport');  // PHEV_SPORT_PLUS
        assert.strictEqual(driveModeOf(28), 'sport');  // BOOST
        assert.strictEqual(driveModeOf({ value: 'PHEV_SPORT_STANDARD' }), 'sport');
        assert.strictEqual(driveModeOf('XTRABOOST'), 'sport');
        assert.strictEqual(driveModeOf(20), 'eco');    // PHEV_ELECTRIC_STANDARD
        assert.strictEqual(driveModeOf(17), 'comfort'); // PHEV_HYBRID_STANDARD
        assert.strictEqual(driveModeOf(63), null);     // SIGNAL_UNBEFUELLT

        // Vehicle-aware BMW cluster accent theme:
        //   - ICE: Comfort/Adaptive/Comfort+ & Sport -> crimson; Eco Pro -> blue
        //   - PHEV: Hybrid/Eco/Electric -> blue; Sport -> crimson
        //   - BEV (e.g. iX3): Comfort/Eco -> blue; Sport -> crimson
        assert.strictEqual(resolveClusterAccentTheme('comfort', 'ice'), 'crimson');
        assert.strictEqual(resolveClusterAccentTheme('sport', 'ice'), 'crimson');
        assert.strictEqual(resolveClusterAccentTheme('eco', 'ice'), 'blue');
        assert.strictEqual(resolveClusterAccentTheme('comfort', 'phev'), 'blue');
        assert.strictEqual(resolveClusterAccentTheme('eco', 'phev'), 'blue');
        assert.strictEqual(resolveClusterAccentTheme('sport', 'phev'), 'crimson');
        assert.strictEqual(resolveClusterAccentTheme('comfort', 'bev'), 'blue');
        assert.strictEqual(resolveClusterAccentTheme('eco', 'bev'), 'blue');
        assert.strictEqual(resolveClusterAccentTheme('sport', 'bev'), 'crimson');

        const sportTh = clusterThemePalette('sport', 'phev');
        const iceComfTh = clusterThemePalette('comfort', 'ice');
        const phevHybTh = clusterThemePalette('comfort', 'phev');
        assert.strictEqual(sportTh.isCrimson, true);
        assert.strictEqual(iceComfTh.isCrimson, true);
        assert.strictEqual(phevHybTh.isCrimson, false);
        assert(sportTh.progFill[0] > sportTh.progFill[2] + 100, 'Sport media progress fill must be crimson-red');
        assert(iceComfTh.progFill[0] > iceComfTh.progFill[2] + 100, 'ICE Comfort media progress fill must be crimson-red');
        assert(phevHybTh.progFill[2] > phevHybTh.progFill[0] + 100, 'PHEV Hybrid media progress fill must remain cyan-blue');

        const ov = new OverlayRenderer({ allowPanel: true });
        const settings = {
            enabled: true, clusterSlotMode: 'panel_only', hudMode: 'on',
            gearDisplay: 'next_to_d', brakeIndicator: 'bar_num',
            widgetMedia: true, widgetEfficiency: true, widgetPerformance: true, widgetHealth: true,
            mediaShowAlbum: true,
        };
        const mkSportModel = (overrides) => {
            const ovr = overrides || {};
            return {
                units: unitsMod.US_PRESET,
                profile: Object.assign({
                    vehicleType: 'phev', engineOn: true, mode: 'gas_warm',
                    isEv: false, isCold: false, coldCeilingRpm: null, alert: null,
                }, ovr.profile || {}),
                efficiency: Object.assign({ evKmPerKwh: null, fuelLPer100km: 9.8, isDfco: false }, ovr.efficiency || {}),
                telemetry: Object.assign({
                    speedKmh: 96, rpm: 3200, hvKw: 2.0, soc: 52, stage: 'D', program: 'D', gear: 4,
                    driveMode: 'comfort', bmwShowingGear: false,
                    boostBar: 0.65, torqueNm: 340,
                    oilTempC: 94, coolantTempC: 90, gearboxOilC: 74, cabinTempC: 21.5, cabinHvacMode: 'fan',
                    v12: 14.1, soc12: 88, hvVolts: 382, battTempC: 26,
                    frictionG: 0, brakeBar: 0,
                    avgFuelL100: 8.5, bcResetLabel: 'SINCE START', tripDistKm: 18.2, bcEdriveKm: 6.4,
                    media: {
                        active: true, playing: true, title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun',
                        elapsedSec: 90, totalSec: 258, remainSec: 168, frac: 0.35, bcStep: 0,
                    },
                }, ovr.telemetry || {}),
                lang: 'en',
            };
        };

        // 2. Hybrid PHEV: wide brake rail at 1280, below_speed includes RPM + boost, gear visible in normal D
        ov.render(mkSportModel({ telemetry: { driveMode: 'comfort' } }), settings, 10000);
        assert.strictEqual(ov.lastSummary.sportMode, false);
        assert.strictEqual(ov.lastSummary.clusterAccentTheme, 'blue');
        assert.strictEqual(ov.lastSummary.compactBrakeRail, false);
        assert.strictEqual(ov.layers.brake_rail.rect.x, BRAKE_RAIL_BASE.x, 'Hybrid PHEV must keep wide brake rail');
        assert(ov.lastSummary.subText.indexOf('3200 RPM') >= 0, 'Hybrid gas subline must keep RPM: ' + ov.lastSummary.subText);
        assert.strictEqual(ov.layers.gear_d.visible, true, 'gear_d must show in Hybrid D');

        const samplePx = (cv, x, y) => {
            const o = (y * cv.w + x) * 4;
            return [cv.d[o], cv.d[o + 1], cv.d[o + 2], cv.d[o + 3]];
        };
        const assertBandNeutral = (cv, y0, y1, label) => {
            let maxDiff = 0, lit = 0;
            for (let y = y0; y <= y1; y++) {
                for (let x = 0; x < cv.w; x++) {
                    const p = samplePx(cv, x, y);
                    if (p[3] > 140) {
                        lit++;
                        const diff = Math.abs(p[0] - p[2]);
                        if (diff > maxDiff) maxDiff = diff;
                    }
                }
            }
            assert(lit > 10 && maxDiff <= 24, label + ' must stay neutral gray (lit=' + lit + ', max|R-B|=' + maxDiff + ')');
        };
        // Verify SOC, CABIN, 12V labels are neutral in Hybrid mode (no faint blue tint!)
        assertBandNeutral(ov.layers.hv_soc_gauge.cv, 6, 22, 'Hybrid SOC label');
        assertBandNeutral(ov.layers.cabin_temp.cv, 4, 19, 'Hybrid CABIN label');
        assertBandNeutral(ov.layers.corner_right.cv, 40, 58, 'Hybrid 12V corner_right');

        const progComfort = samplePx(ov.layers.right_widget.cv, 72, 445);
        assert(progComfort[2] > progComfort[0] + 100, 'PHEV Hybrid Media progress bar must be cyan: ' + JSON.stringify(progComfort));

        // 3. Switch to Sport mode on PHEV:
        //    - Panel stays active (NEVER auto-paused!)
        //    - Brake rail switches to compact BRAKE_RAIL_ICE_BASE (x=1226) to clear BMW's Sport '1/min x1000' tachometer label
        //    - below_speed Line 2 swaps redundant RPM for Boost + Torque
        //    - Media progress bar repaints immediately to Sport crimson red
        //    - Utility labels (SOC, CABIN, 12V, unlit brake rail) stay strictly neutral (NOT crimson!)
        ov.render(mkSportModel({ telemetry: { driveMode: 'sport' } }), settings, 10250);
        assert.strictEqual(ov.lastSummary.panelAllowed, true, 'Sport mode must keep cluster overlay active (never auto-pause)');
        assert.strictEqual(ov.lastSummary.sportMode, true);
        assert.strictEqual(ov.lastSummary.clusterAccentTheme, 'crimson');
        assert.strictEqual(ov.lastSummary.compactBrakeRail, true);
        assert.strictEqual(ov.layers.brake_rail.rect.x, BRAKE_RAIL_ICE_BASE.x, 'PHEV Sport must switch brake rail to compact ICE pocket clear of 1/min x1000');
        assert(ov.lastSummary.subText.indexOf('RPM') < 0, 'Sport warm gas subline must omit redundant RPM: ' + ov.lastSummary.subText);
        assert(ov.lastSummary.subText.indexOf('PSI') >= 0 && ov.lastSummary.subText.indexOf('LB-FT') >= 0,
            'Sport warm gas subline must show Boost + Torque: ' + ov.lastSummary.subText);
        const progSport = samplePx(ov.layers.right_widget.cv, 72, 445);
        assert(progSport[0] > progSport[2] + 100, 'Sport Media progress bar must switch to crimson red: ' + JSON.stringify(progSport));

        // Utility labels & unlit brake rail stay neutral in Sport mode (no overdone crimson!)
        assertBandNeutral(ov.layers.hv_soc_gauge.cv, 6, 22, 'Sport SOC label');
        assertBandNeutral(ov.layers.cabin_temp.cv, 4, 19, 'Sport CABIN label');
        assertBandNeutral(ov.layers.corner_right.cv, 40, 58, 'Sport 12V corner_right');
        const brCv = ov.layers.brake_rail.cv;
        let neutralRailPx = 0;
        for (let x = 2; x < BRAKE_RAIL_ICE_BASE.activeW - 2; x++) {
            const p = samplePx(brCv, x, 24);
            if (p[3] > 80 && Math.abs(p[0] - p[2]) <= 20) neutralRailPx++;
        }
        assert(neutralRailPx > 40, 'Unlit brake rail must stay neutral charcoal across drive modes, got px=' + neutralRailPx);

        // 3b. ICE car in Comfort/Adaptive mode uses crimson theme on Media progress bar (while ECO PRO uses blue)
        ov.render(mkSportModel({
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false },
            telemetry: { driveMode: 'comfort' },
        }), settings, 10350);
        assert.strictEqual(ov.lastSummary.clusterAccentTheme, 'crimson');
        const progIceComf = samplePx(ov.layers.right_widget.cv, 72, 445);
        assert(progIceComf[0] > progIceComf[2] + 100, 'ICE Comfort/Adaptive Media progress bar must use crimson theme: ' + JSON.stringify(progIceComf));
        ov.render(mkSportModel({
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false },
            telemetry: { driveMode: 'eco' },
        }), settings, 10400);
        assert.strictEqual(ov.lastSummary.clusterAccentTheme, 'blue');
        const progIceEco = samplePx(ov.layers.right_widget.cv, 72, 445);
        assert(progIceEco[2] > progIceEco[0] + 100, 'ICE Eco Pro Media progress bar must use blue theme: ' + JSON.stringify(progIceEco));

        // 4. Cold engine in Sport MUST preserve cold RPM ceiling safety readout
        ov.render(mkSportModel({
            profile: { isCold: true, coldCeilingRpm: 3500 },
            telemetry: { driveMode: 'sport', rpm: 2800 },
        }), settings, 10500);
        assert.strictEqual(ov.lastSummary.subText, '2800 / 3500 RPM', 'Cold engine in Sport must keep cold RPM ceiling warning');

        // 5. Shifter in S/M or BMW reporting bmwShowingGear=true hides gear_d automatically in Sport mode
        ov.render(mkSportModel({ telemetry: { driveMode: 'sport', program: 'S', gear: 3 } }), settings, 10750);
        assert.strictEqual(ov.layers.gear_d.visible, false, 'gear_d must hide when Sport S program shows S1..S8 natively');
        ov.render(mkSportModel({ telemetry: { driveMode: 'sport', program: 'D', gear: 3, bmwShowingGear: true } }), settings, 11000);
        assert.strictEqual(ov.layers.gear_d.visible, false, 'gear_d must hide when BMW reports bmwShowingGear=true');

        // 6. Efficiency widget in Sport gas mode uses crimson-coral bar while page dots stay clean neutral graphite
        ov.render(mkSportModel({
            telemetry: {
                driveMode: 'sport',
                media: { active: true, playing: true, title: 'Nightcall', artist: 'Kavinsky', bcStep: 1 },
            },
        }), settings, 11250);
        assert.strictEqual(ov.lastSummary.rightWidgetPage, 'efficiency');
        const effCv = ov.layers.right_widget.cv;
        let sportBarRed = 0;
        for (let y = 98; y <= 324; y++) {
            for (let x = 228; x <= 324; x++) {
                const p = samplePx(effCv, x, y);
                if (p[3] > 200 && p[0] > 180 && p[0] > p[2] + 80) sportBarRed++;
            }
        }
        assert(sportBarRed > 400, 'Sport Gas Efficiency chevron bar must render crimson-coral fill, got ' + sportBarRed);
        assert.strictEqual(ov.layers.right_dots.visible, true);
        const dotPillPx = samplePx(ov.layers.right_dots.cv, Math.round(ov.layers.right_dots.cv.w / 2) - 24, 5);
        assert(Math.abs(dotPillPx[0] - dotPillPx[2]) <= 16, 'Page-dots pill must stay clean neutral graphite: ' + JSON.stringify(dotPillPx));
    });

    await test('Russian (ru) catalog parity with es.json, placeholders, Cyrillic glyph coverage & iDrive language decoding', () => {
        const i18n = require(path.join(APP_DIR, 'i18n'));
        const fontsMod = require(path.join(APP_DIR, 'lib', 'fonts'));
        const { installStockBmwFonts } = require(path.join(APP_DIR, 'bmw_font'));
        const esCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'es.json'), 'utf8'));
        const ruCat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'ru.json'), 'utf8'));

        // 1. iDrive language enum / ISO decoding and active-language resolution
        const ruEnum = i18n.parseHmiLanguage('RUSSISCH');
        assert(ruEnum && ruEnum.valid && ruEnum.locale === 'ru-RU' && ruEnum.appLang === 'ru');
        const ruNum = i18n.parseHmiLanguage(14);
        assert(ruNum && ruNum.valid && ruNum.enumName === 'RUSSISCH' && ruNum.appLang === 'ru');
        const ruIso = i18n.parseHmiLanguage('ru-RU');
        assert(ruIso && ruIso.valid && ruIso.appLang === 'ru');
        assert.strictEqual(i18n.normalizeActiveLang('RU_ru'), 'ru');
        assert.strictEqual(i18n.normalizeLanguageSetting('ru'), 'ru');
        assert.strictEqual(i18n.resolveLanguage('auto', ruEnum), 'ru');
        assert.strictEqual(i18n.resolveLanguage('ru', i18n.parseHmiLanguage('ENGLISCH__US')), 'ru');
        assert.strictEqual(i18n.tr('ru', 'ov.noMedia', 'No Media Playing'), ruCat.runtime['ov.noMedia']);
        assert.strictEqual(i18n.trRhmi('ru', 'Enable Cluster+'), ruCat.rhmi['Enable Cluster+']);

        // 2. Exact key parity with es.json & zh-CN.json and matching {n} placeholders in every runtime string
        assert.deepStrictEqual(Object.keys(ruCat.rhmi).sort(), Object.keys(esCat.rhmi).sort(), 'ru rhmi keys must match es.json');
        assert.deepStrictEqual(Object.keys(ruCat.runtime).sort(), Object.keys(esCat.runtime).sort(), 'ru runtime keys must match es.json');
        const holes = (str) => (String(str).match(/\{\d+\}/g) || []).sort().join(',');
        const zhCatRu = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', 'zh-CN.json'), 'utf8'));
        Object.keys(esCat.runtime).forEach((k) => {
            // (es.json drops the {0} of alert.imbalance.advice; zh-CN keeps it)
            assert(holes(ruCat.runtime[k]) === holes(esCat.runtime[k]) || holes(ruCat.runtime[k]) === holes(zhCatRu.runtime[k]),
                'ru placeholders differ from es / zh-CN for ' + k);
        });

        // 3. Built package ships ru_RU.json RHMI texts and locales/ru.json matching en_GB StringIds
        const distStage = path.join(ROOT, 'dist', 'cluster_metrics');
        const builtRuPath = path.join(distStage, 'source', 'javascript', 'locales', 'ru.json');
        const builtRuRhmiPath = path.join(distStage, 'rhmiData', 'strings', 'ru_RU.json');
        const builtRuPkgPath = path.join(distStage, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'ru_RU.json');
        assert(fs.existsSync(builtRuPath), 'built javascript/locales/ru.json must exist');
        assert(fs.existsSync(builtRuRhmiPath), 'built rhmiData/strings/ru_RU.json must exist');
        assert(fs.existsSync(builtRuPkgPath), 'built variantGroups/Common/texts/ru_RU.json must exist');
        const enStrings = JSON.parse(fs.readFileSync(path.join(distStage, 'rhmiData', 'strings', 'en_GB.json'), 'utf8'));
        const ruStrings = JSON.parse(fs.readFileSync(builtRuRhmiPath, 'utf8'));
        const ruPkgStrings = JSON.parse(fs.readFileSync(builtRuPkgPath, 'utf8'));
        assert.deepStrictEqual(Object.keys(ruStrings).sort(), Object.keys(enStrings).sort(), 'ru_RU StringIds must match en_GB');
        assert.deepStrictEqual(ruPkgStrings, ruStrings, 'package variantGroups ru_RU must match rhmiData ru_RU');
        Object.keys(enStrings).forEach((k) => {
            if (k.indexOf('SID_CN_DYNAMIC_') === 0 || !enStrings[k]) return;
            if (/^-?\d+\s*px$/i.test(enStrings[k]) || /^Cluster\+\s+v\d+\.\d+\.\d+$/.test(enStrings[k])) return;
            if (Object.prototype.hasOwnProperty.call(ruCat.rhmi, enStrings[k])) {
                assert.strictEqual(ruStrings[k], ruCat.rhmi[enStrings[k]], 'ru_RU string mismatch for ' + k + ' (' + enStrings[k] + ')');
            }
        });

        // 4. Every Cyrillic / Latin glyph resolves in the bundled font set (no "?" boxes)
        installStockBmwFonts(fontsMod, {});
        const missing = [];
        ['rhmi', 'runtime'].forEach((sec) => {
            Object.keys(ruCat[sec]).forEach((k) => {
                const str = ruCat[sec][k];
                const f = fontsMod.get('bold', 22, str);
                const qg = fontsMod.resolveGlyph(f, 63);
                for (const ch of str) {
                    const cp = ch.codePointAt(0);
                    const rg = fontsMod.resolveGlyph(f, cp);
                    if (!rg || !rg.g || (cp !== 63 && qg && rg.g === qg.g)) missing.push(sec + '.' + k + ':' + ch + '(U+' + cp.toString(16) + ')');
                }
            });
        });
        assert.strictEqual(missing.length, 0, 'Every ru glyph must resolve in bundled fonts; missing: ' + missing.slice(0, 10).join(', '));
    });

    /* Sport mode + ACC detection & below_speed relocation above shifted speed/ACC zone */
    await test('ACC detection decodes TrafficSignDisplayControl/XAD/SteeringWheel, deduplicates proxy & relocates below_speed in Sport+ACC', async () => {
        const {
            SignalHub, decodeAccLongitudinal, decodeAccSteeringWheel, decodeAccXad,
        } = require(path.join(APP_DIR, 'signals'));
        const {
            OverlayRenderer, BELOW_SPEED_BASE, BELOW_SPEED_SPORT_ACC_BASE,
        } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Decoders handle both enum names & numeric values cleanly
        assert.strictEqual(decodeAccLongitudinal({
            dispXCC: { dispXCCStatus: 'NO_DISP_XCC', functionActive: false },
            activeFuncLongitudinal: 'KEINE_LAENGSDYNAMIKFUNKTION_AKTIV',
            dispRequestedSpeed: { dispRequestedSpeedStatus: 'NO_DISP_OF_REQUESTED_SPEED' },
        }).active, false);
        assert.strictEqual(decodeAccLongitudinal({
            dispXCC: { dispXCCStatus: 'DISP_ACC', functionActive: true },
            activeFuncLongitudinal: 'XCC_AKTIV',
            dispRequestedSpeed: { dispRequestedSpeedStatus: 'DISP_OF_REQUESTED_SPEED_ACTIVE' },
        }).active, true);
        assert.strictEqual(decodeAccLongitudinal({ dispXCC: { dispXCCStatus: 1, functionActive: false } }).active, true);
        assert.strictEqual(decodeAccLongitudinal({ dispXCC: { dispXCCStatus: 0, functionActive: false }, activeFuncLongitudinal: 1 }).active, true);
        assert.strictEqual(decodeAccLongitudinal({ dispRequestedSpeed: { dispRequestedSpeedStatus: 2 } }).active, true);
        assert.strictEqual(decodeAccSteeringWheel({ steeringWheelDisplay: 'DISPLAY' }).active, true);
        assert.strictEqual(decodeAccSteeringWheel({ steeringWheelDisplay: 'NO_DISPLAY' }).active, false);
        assert.strictEqual(decodeAccXad({ statusDisplayGapInformation: 'GAP_ACTIVE' }).active, true);
        assert.strictEqual(decodeAccXad({ statusDisplayGapInformation: 'GAP_AVAILABLE' }).active, false);

        // 2. SignalHub opens exactly ONE TrafficSignDisplayControl proxy, updates accDisplayActive, and shuts down cleanly when displays are off
        const watchedIfaces = [];
        const watchHandlers = {};
        const mockSignals = {
            watch(iface, inst, handlers) {
                watchedIfaces.push(iface);
                watchHandlers[iface] = handlers;
                return Promise.resolve({ shutdown: () => Promise.resolve() });
            },
        };
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const defVals = {};
        appSpec.settings.forEach((x) => { defVals[x.key] = x.default; });
        const settingsMock = { values: defVals, get: (k) => defVals[k] };
        const hub = new SignalHub(
            { signals: mockSignals, settings: settingsMock, spec: appSpec, log: { info() {}, warn() {}, error() {}, debug() {} } },
            { deferSecondaryMs: 10, noDiag: true }
        );
        try {
            hub.start();
            await new Promise((r) => setTimeout(r, 30));
            const tsdcCount = watchedIfaces.filter((n) => n === 'de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl').length;
            assert.strictEqual(tsdcCount, 1, 'TrafficSignDisplayControl must open exactly 1 shared proxy (got ' + tsdcCount + ')');
            assert.strictEqual(hub.snapshot().accDisplayActive, false);

            watchHandlers['de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl']
                .displayDriverAssistanceLongitudinal({
                    dispXCC: { dispXCCStatus: 'DISP_ACC', functionActive: true },
                    activeFuncLongitudinal: 'XCC_AKTIV',
                });
            assert.strictEqual(hub.snapshot().accDisplayActive, true, 'DISP_ACC must latch accDisplayActive=true');

            watchHandlers['de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl']
                .displayDriverAssistanceLongitudinal({
                    dispXCC: { dispXCCStatus: 'NO_DISP_XCC', functionActive: false },
                    activeFuncLongitudinal: 'KEINE_LAENGSDYNAMIKFUNKTION_AKTIV',
                });
            assert.strictEqual(hub.snapshot().accDisplayActive, false, 'NO_DISP_XCC must clear accDisplayActive');

            // Disabling cluster panel while keeping HUD keeps shared TSDC for HUD alerts but disables ACC watcher demand
            hub.syncDemand({ clusterSlotMode: 'off', hudMode: 'on' });
            assert.strictEqual(hub.activeWatchers().acc, false, 'ACC watcher demand must turn off when cluster panel is off');
            assert.strictEqual(hub.activeWatchers().hudAlerts, true, 'HUD alerts must stay active while HUD is on');

            // Disabling both displays tears down ACC & shared TSDC watchers cleanly
            hub.syncDemand({ clusterSlotMode: 'off', hudMode: 'off' });
            assert.strictEqual(hub.activeWatchers().acc, false, 'ACC watchers must shut down when displays are off');
        } finally {
            hub.stop();
        }

        // 3. OverlayRenderer relocates below_speed ONLY in Sport + ACC, clears all KOMBI4 hardware keepouts, and restores smoothly
        const ov = new OverlayRenderer({ allowPanel: true });
        const settings = { enabled: true, clusterSlotMode: 'panel_only', hudMode: 'on' };
        const mk = (driveMode, accDisplayActive) => ({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 9.2, isDfco: false },
            telemetry: {
                speedKmh: 108, rpm: 2400, hvKw: 1.5, soc: 60, stage: 'D', program: 'D', gear: 7,
                driveMode, accDisplayActive, boostBar: 0.45, torqueNm: 260,
                oilTempC: 92, coolantTempC: 89, cabinTempC: 21, soc12: 88,
            },
            lang: 'en',
        });

        // Comfort + ACC ON -> stays in normal BELOW_SPEED_BASE (ACC icon is already above speed in Comfort!)
        ov.render(mk('comfort', true), settings, 1000);
        assert.strictEqual(ov.lastSummary.sportAccShift, false);
        assert.strictEqual(ov.layers.below_speed.rect.x, BELOW_SPEED_BASE.x);
        assert.strictEqual(ov.layers.below_speed.rect.y, BELOW_SPEED_BASE.y);

        // Sport + ACC OFF -> stays in normal BELOW_SPEED_BASE
        ov.render(mk('sport', false), settings, 1250);
        assert.strictEqual(ov.lastSummary.sportAccShift, false);
        assert.strictEqual(ov.layers.below_speed.rect.x, BELOW_SPEED_BASE.x);
        assert.strictEqual(ov.layers.below_speed.rect.y, BELOW_SPEED_BASE.y);

        // Sport + ACC ON -> shifts cleanly above green ACC icon at BELOW_SPEED_SPORT_ACC_BASE (408, 236)
        ov.render(mk('sport', true), settings, 1500);
        assert.strictEqual(ov.lastSummary.sportAccShift, true);
        const bs = ov.layers.below_speed;
        assert.strictEqual(bs.visible, true);
        assert.strictEqual(bs.rect.x, BELOW_SPEED_SPORT_ACC_BASE.x);
        assert.strictEqual(bs.rect.y, BELOW_SPEED_SPORT_ACC_BASE.y);
        assert(bs.rect.y + bs.rect.h <= 325, 'Relocated below_speed must stay strictly above green ACC icon / speed slot (y<=325)');
        // Verify every painted pixel clears all KOMBI4 hardware keepouts (HOOD, SPEED_NEEDLE_FAN, MAIN_SPEED_DIGITS, CENTER_MAP, etc.)
        const sportKeepouts = [
            visible.SPEED_NEEDLE_FAN, visible.MAIN_SPEED_DIGITS, visible.TRAFFIC_LIGHT_SIGN,
            visible.CENTER_MAP, visible.LANE_CENTERING, visible.BRAKE_ABS_DSC,
        ];
        let paintedPx = 0;
        for (let py = 0; py < bs.rect.h; py++) {
            const wy = bs.rect.y + py;
            for (let px = 0; px < bs.rect.w; px++) {
                if (bs.cv.d[(py * bs.rect.w + px) * 4 + 3] === 0) continue;
                paintedPx++;
                const wx = bs.rect.x + px;
                assert(wy > visible.hoodY(wx) + 4, 'Sport+ACC below_speed hits HOOD at (' + wx + ',' + wy + ')');
                for (let k = 0; k < sportKeepouts.length; k++) {
                    assert(!inBox(wx, wy, sportKeepouts[k]), 'Sport+ACC below_speed hits keepout #' + k + ' at (' + wx + ',' + wy + ')');
                }
            }
        }
        assert(paintedPx > 200, 'Relocated below_speed must render live telemetry pixels');

        // Turning ACC OFF restores normal below_speed position immediately
        ov.render(mk('sport', false), settings, 1750);
        assert.strictEqual(ov.lastSummary.sportAccShift, false);
        assert.strictEqual(ov.layers.below_speed.rect.x, BELOW_SPEED_BASE.x);
        assert.strictEqual(ov.layers.below_speed.rect.y, BELOW_SPEED_BASE.y);
    });

    /* Startup right widget preference (last_used default vs always first) + persistence across restarts */
    await test('Startup right widget remembers last used BC widget by default, supports always-first mode & avoids inactive-media jump', async () => {
        const {
            resolveInitialWidgetIndex, isPersistableRightWidget, resolveRightWidgetPage,
        } = require(path.join(APP_DIR, 'media_tracker'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        // 1. Schema defaults: widgetStartupMode defaults to 'last_used' and lastRightWidget is hidden persistence
        const modeSet = appSpec.settings.find((x) => x.key === 'widgetStartupMode');
        const lastSet = appSpec.settings.find((x) => x.key === 'lastRightWidget');
        assert(modeSet && modeSet.default === 'last_used', 'widgetStartupMode must default to last_used');
        assert.deepStrictEqual(modeSet.options.map((o) => o[0]), ['last_used', 'first']);
        assert(lastSet && lastSet.hidden === true && lastSet.default === '', 'lastRightWidget must be hidden string setting');

        // 2. Pure helpers: resolveInitialWidgetIndex & isPersistableRightWidget
        const cycle = ['media', 'efficiency', 'performance', 'health', 'off'];
        assert.strictEqual(isPersistableRightWidget('performance'), true);
        assert.strictEqual(isPersistableRightWidget('off'), true);
        assert.strictEqual(isPersistableRightWidget('charging'), false);
        assert.strictEqual(isPersistableRightWidget('alert:tpms'), false);
        assert.strictEqual(isPersistableRightWidget('backdrop_cal'), false);

        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'last_used', lastRightWidget: 'performance' }, cycle), 2);
        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'last_used', lastRightWidget: 'off' }, cycle), 4);
        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'last_used', lastRightWidget: 'media' }, cycle), 0);
        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'last_used', lastRightWidget: 'charging' }, cycle), 0);
        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'last_used', lastRightWidget: 'performance' }, ['media', 'efficiency', 'off']), 0);
        assert.strictEqual(resolveInitialWidgetIndex({ widgetStartupMode: 'first', lastRightWidget: 'performance' }, cycle), 0);
        assert.strictEqual(resolveRightWidgetPage({ widgetMedia: true, widgetEfficiency: true }, { active: false, bcStep: 0 }, false, 0, {}), 'media');

        // 3. OverlayRenderer startup latching, zero double-jump on BC click, unplug restore & profile reset
        const mkModel = (bcStep, mediaActive, chargingActive) => ({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 4.2, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: 0, soc: 70, soc12: 88, stage: 'P', program: 'D', gear: 0,
                media: { active: mediaActive, playing: mediaActive, title: mediaActive ? 'Track' : '', bcStep },
                charging: chargingActive ? { active: true, chargeKw: 3.6, soc: 70 } : null,
            },
            lang: 'en',
        });

        // 3a. Cold boot with last_used='performance' & inactive media starts on 'performance', BC steps cleanly with zero double-jump
        const rLast = new OverlayRenderer({ allowPanel: true });
        const sLast = {
            enabled: true, clusterSlotMode: 'panel_only',
            widgetMedia: true, widgetEfficiency: true, widgetPerformance: true, widgetHealth: true,
            widgetStartupMode: 'last_used', lastRightWidget: 'performance',
        };
        rLast.render(mkModel(0, false, false), sLast, 1000);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'performance', 'Cold start must restore saved performance widget');
        // BC click 1 -> 'health' (and even after sLast.lastRightWidget is updated to 'health', next render stays 'health'!)
        rLast.render(mkModel(1, false, false), sLast, 1250);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'health');
        sLast.lastRightWidget = 'health';
        rLast.render(mkModel(1, false, false), sLast, 1500);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'health', 'Persisting lastRightWidget must not cause double-jump');
        // BC click 2 -> 'off', BC click 3 -> 'media' (stays 'media' even when media.active=false!)
        rLast.render(mkModel(2, false, false), sLast, 1750);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'off');
        rLast.render(mkModel(3, false, false), sLast, 2000);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'media', 'Inactive media must not jump to efficiency');

        // 3b. Charging -> unplugging restores saved lastRightWidget ('health') under last_used
        rLast.render(mkModel(3, false, true), sLast, 2250);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'charging');
        rLast.render(mkModel(4, false, false), sLast, 2500);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'health', 'Unplugging must restore saved lastRightWidget');

        // 3c. Driver profile reset switches immediately to new profile's widget (or first widget in 'first' mode)
        sLast.widgetStartupMode = 'first';
        rLast.resetStartupWidget(true);
        rLast.render(mkModel(4, false, false), sLast, 2750);
        assert.strictEqual(rLast.lastSummary.rightWidgetPage, 'media', 'first mode must start on 1st widget even with inactive media');

        // 4. End-to-end hu_mock.js persistence across restarts (real BC stalk 0x40 pulses -> settings.json -> reboot)
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bc-persist-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        const origIpc = process.env.CLUSTER_INFO_DIR;
        const origRenderSock = process.env.CLUSTER_METRICS_SOCKET;
        const origMguSock = process.env.MGU_RENDER_SOCK;
        const origBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'no-cr.sock');
        process.env.MGU_RENDER_SOCK = path.join(tmpDir, 'no-cid.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const pulseBc = async (hu) => {
            hu.feed('de.bmw.body.Light', 'IndicatorSteeringColumn', { operationColumnStalks: 0x40 });
            await wait(25);
            hu.feed('de.bmw.body.Light', 'IndicatorSteeringColumn', { operationColumnStalks: 0 });
            await wait(300);
        };
        const bootHu = async (sets) => {
            Object.keys(require.cache).forEach((k) => {
                if (k.indexOf(builtRoot) === 0) delete require.cache[k];
            });
            const hu = headUnit(builtRoot, {
                live: true, dataDir, sets,
                log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
            });
            hu.start();
            await wait(140);
            // Open DIAG so DIAG_MEDIA reports live rightWidgetPage
            hu.ui.comp('BTN_DIAG').emit('action', {});
            await wait(80);
            return hu;
        };
        const diagPage = (hu) => {
            const c = hu.ui.comp('DIAG_MEDIA');
            const title = c ? String(c.resolveCell('0:Text1stRow') || '') : '';
            const m = /Page:\s*([A-Z_:]+)/.exec(title);
            return m ? m[1].toLowerCase() : '';
        };
        const stopHu = (hu) => {
            if (hu && hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
        };
        try {
            // Session 1: boot on default 1st widget ('media'), press BC stalk twice -> 'performance', verify saved to settings.json
            const hu1 = await bootHu({ demo: 'off', clusterSlotMode: 'panel_only', hudMode: 'off' });
            try {
                // Establish stalk rest baseline (0)
                hu1.feed('de.bmw.body.Light', 'IndicatorSteeringColumn', { operationColumnStalks: 0 });
                await wait(40);
                assert.strictEqual(diagPage(hu1), 'media', 'Initial cold start with no saved widget must open on media');
                await pulseBc(hu1);
                assert.strictEqual(diagPage(hu1), 'efficiency');
                assert.strictEqual(hu1.settings.get('lastRightWidget'), 'efficiency');
                await pulseBc(hu1);
                assert.strictEqual(diagPage(hu1), 'performance');
                assert.strictEqual(hu1.settings.get('lastRightWidget'), 'performance');
                const disk1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
                assert.strictEqual(disk1.lastRightWidget, 'performance', 'lastRightWidget must persist to settings.json');
            } finally {
                stopHu(hu1);
            }

            // Session 2 (restart, default widgetStartupMode='last_used'): resumes directly on 'performance'!
            const hu2 = await bootHu();
            try {
                assert.strictEqual(diagPage(hu2), 'performance',
                    'Fresh app boot must restore last used BC widget (performance)');
                hu2.settings.set('widgetStartupMode', 'first', 'user');
                await wait(30);
            } finally {
                stopHu(hu2);
            }

            // Session 3 (restart with widgetStartupMode='first'): starts on 1st widget ('media'), ignoring saved 'performance'
            const hu3 = await bootHu();
            try {
                assert.strictEqual(diagPage(hu3), 'media',
                    'widgetStartupMode=first must always start on first widget');
            } finally {
                stopHu(hu3);
            }
        } finally {
            if (origIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = origIpc;
            if (origRenderSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = origRenderSock;
            if (origMguSock === undefined) delete process.env.MGU_RENDER_SOCK; else process.env.MGU_RENDER_SOCK = origMguSock;
            if (origBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = origBench;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        // 5. CID UI renders Startup right widget segmented control under Cluster -> Right Widgets across EN/ES/ZH-CN/RU
        const vals = {};
        appSpec.settings.forEach((x) => { vals[x.key] = x.default; });
        const settingsMock = { values: vals, get: (k) => vals[k], set: (k, v) => { vals[k] = v; }, item: (k) => appSpec.settings.find((x) => x.key === k) };
        let curLang = 'en';
        const cid = new CidUi({
            settings: settingsMock, spec: appSpec,
            getLang: () => curLang,
            getModel: () => ({ telemetry: { driveMode: 'comfort' }, units: { system: 'us', tempUnit: 'F', pressUnit: 'psi' }, profile: { vehicleType: 'phev', alerts: [] } }),
        });
        cid.openView('cluster');
        cid.setClusterSub('widgets');
        ['en', 'es', 'zh-CN', 'ru'].forEach((l) => {
            curLang = l;
            cid.renderToSurface(cid._rec);
        });
        // Clicking the 'first' segment toggles widgetStartupMode -> 'first'
        const firstHit = cid.hits.find((h) => h.x > 1050 && h.y > 460 && h.y < 600 && typeof h.action === 'function');
        assert(firstHit, 'Startup right widget First widget segment must have hit target');
        firstHit.action();
        assert.strictEqual(vals.widgetStartupMode, 'first');
    });

    await test('ClusterRender 0.10.0 capability flags, quarantine guard, budget pacing & counters.txt upload rate', async () => {
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const perfSampler = require(path.join(APP_DIR, 'perf_sampler'));

        // 1. Hello capability flags + quarantine _pump guard
        const cr = new ClusterRender('cluster_metrics', '/tmp/nonexistent-010.sock');
        const writes = [];
        cr.sock = { write(buf) { writes.push(Buffer.from(buf)); return true; }, destroy() {} };
        cr.connected = true;
        cr._event({
            ev: 'hello', backend: 'id7', targets: 'map:1088x480,panel:1920x720,hud:800x480', proto: 1,
            preload: 1, curves: 1, text: 1, canvas: 1, cutout: 1, host_layers: 1,
        });
        assert.strictEqual(cr.preload, true);
        assert.strictEqual(cr.curves, true);
        assert.strictEqual(cr.texts, true);
        assert.strictEqual(cr.canvases, true);
        assert.strictEqual(cr.cuts, true);
        assert.strictEqual(cr.hostLayers, true);

        const ref = cr.image({ target: 'panel', x: 0, y: 0, w: 8, h: 4, iw: 8, ih: 4, visible: true, z: 1 });
        let qEv = '';
        cr.on('quarantine', (r) => { qEv = r; });
        cr._event({ ev: 'quarantine', reason: 'loss guard active' });
        assert.strictEqual(qEv, 'loss guard active');
        const writesBefore = writes.length;
        cr.pixels(ref, null, Buffer.alloc(8 * 4 * 4, 0xaa));
        assert.strictEqual(writes.length, writesBefore, 'quarantined client must not write frames in _pump()');

        // 2. OverlayRenderer quarantine skip + budget congestion pacing on right_widget
        let mockCr = null;
        let rwUploads = 0;
        const origPixelCalls = {};
        class FakeCR extends EventEmitter {
            constructor() {
                super();
                this.layers = new Map();
                this.nextRef = 1;
                this.ready = true;
                this.targets = 'panel:1920x720';
                mockCr = this;
            }
            connect() { this.emit('ready'); }
            close() {}
            image(o) {
                const r = this.nextRef++;
                this.layers.set(r, { opts: o, whole: false, dirty: [] });
                origPixelCalls[r] = 0;
                return r;
            }
            set() {}
            pixels(r) {
                origPixelCalls[r] = (origPixelCalls[r] || 0) + 1;
                if (ov.layers.right_widget && ov.layers.right_widget.ref === r) rwUploads++;
            }
        }
        const ov = new OverlayRenderer({ ClusterRender: FakeCR, allowPanel: true });
        ov.connect();
        const mkModel = (rpm, bcStep) => ({
            units: unitsMod.US_PRESET,
            lang: 'en',
            profile: { vehicleType: 'phev', engineOn: true, mode: 'ice_drive', isEv: false, isCold: false, brakeHeatPct: 20 },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 8.5, isDfco: false },
            telemetry: {
                speedKmh: 70, rpm, hvKw: 0, soc: 65, stage: 'D', program: 'D', gear: 4,
                gearbox: { clutchState: 'locked', shaftRpm: rpm, inputTorqueNm: 200 },
                media: { active: true, playing: true, title: 'Song', artist: 'Artist', bcStep },
            },
        });
        const cfg = { enabled: true, rightWidgetMode: 'PME', widgetOrder: ['performance', 'media', 'efficiency'], hudMode: 'off', clusterMode: 'panel_only' };
        ov.render(mkModel(2000, 0), cfg, 10000);
        const initialRwUploads = rwUploads;
        assert.strictEqual(initialRwUploads, 1);

        // Constrained budget (<= 3000 KB/s): 250ms tick defers performance redraw, 500ms tick allows it
        mockCr.emit('budget', 2500, 5500, 'slow reply');
        assert.strictEqual(ov.budget.capKb, 2500);
        ov.render(mkModel(2400, 0), cfg, 10250);
        assert.strictEqual(rwUploads, initialRwUploads, 'congested budget must defer telemetry right_widget repaint at +250ms');
        ov.render(mkModel(2800, 0), cfg, 10500);
        assert.strictEqual(rwUploads, initialRwUploads + 1, 'congested budget must allow telemetry right_widget repaint at +500ms');

        // BC page switch must NEVER be deferred even within 500ms
        ov.render(mkModel(3100, 1), cfg, 10600);
        assert.strictEqual(rwUploads, initialRwUploads + 2, 'BC page switch must paint immediately despite constrained budget');

        // Quarantine event halts all rendering immediately
        mockCr.emit('quarantine', 'cluster restart guard');
        ov.render(mkModel(3500, 1), cfg, 11000);
        assert.strictEqual(ov.lastSummary.quarantined, true);
        assert.strictEqual(rwUploads, initialRwUploads + 2, 'quarantined renderer must skip painting and uploading');

        // 3. perf_sampler parses /run/cluster-render/counters.txt into formatDiagPerf()
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-perf-'));
        try {
            const procDir = path.join(tmpDir, 'proc');
            fs.mkdirSync(path.join(procDir, 'self'), { recursive: true });
            fs.writeFileSync(path.join(procDir, 'stat'), 'cpu 100 0 100 800 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0\n');
            fs.writeFileSync(path.join(procDir, 'meminfo'), 'MemAvailable: 512000 kB\n');
            fs.writeFileSync(path.join(procDir, 'loadavg'), '0.50 0.40 0.30 1/100 123\n');
            fs.writeFileSync(path.join(procDir, 'self', 'stat'), '1 (node) S 0 0 0 0 0 0 0 0 0 0 10 5 0 0 0 0 0 0 100\n');
            const cFile = path.join(tmpDir, 'counters.txt');
            fs.writeFileSync(cFile, 'upload: bytes=102400 frames=10 holds=1\n');
            const s1 = perfSampler.sample(null, 1000, procDir, cFile);
            fs.writeFileSync(path.join(procDir, 'stat'), 'cpu 140 0 120 940 0 0 0 0\ncpu0 70 0 60 470 0 0 0 0\ncpu1 70 0 60 470 0 0 0 0\n');
            fs.writeFileSync(path.join(procDir, 'self', 'stat'), '1 (node) S 0 0 0 0 0 0 0 0 0 0 14 7 0 0 0 0 0 0 100\n');
            fs.writeFileSync(cFile, 'upload: bytes=307200 frames=20 holds=3\n');
            const s2 = perfSampler.sample(s1.next, 3000, procDir, cFile);
            assert(s2 && s2.data && s2.data.crUpload, 'expected crUpload rate from counters.txt');
            assert.strictEqual(s2.data.crUpload.kbPerSec, 100);
            assert.strictEqual(s2.data.crUpload.framesPerSec, 5);
            assert.strictEqual(s2.data.crUpload.holdsDelta, 2);
            const diagLine = perfSampler.formatDiagPerf(s2.data, { rssMB: 42 });
            assert(diagLine.includes('UL 100.0 KB/s (holds +2)'), 'formatDiagPerf must include UL KB/s and holds delta, got: ' + diagLine);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await test('Multi-rect 2D dirty diffing preserves pixel parity, caps rect count & cuts widget upload bytes', async () => {
        const { OverlayRenderer, diffRects, packRects } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));

        // 1. Disjoint corner/side changes split into separate rects and reconstruct bit-identically
        const w = 160;
        const h = 120;
        const a = Buffer.alloc(w * h * 4, 0);
        const b = Buffer.from(a);
        const fill = (buf, x0, y0, rw, rh, val) => {
            for (let y = y0; y < y0 + rh; y++) {
                for (let x = x0; x < x0 + rw; x++) {
                    const o = (y * w + x) * 4;
                    buf[o] = val; buf[o + 1] = val; buf[o + 2] = val; buf[o + 3] = 255;
                }
            }
        };
        // Create 12 well-separated islands across the buffer to test maxRects cap = 8
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 3; j++) {
                fill(b, 4 + i * 40, 4 + j * 40, 6, 6, 200);
            }
        }
        const rs = diffRects(a, b, w, h, 0, h, 8, {});
        assert(rs.length > 1 && rs.length <= 8, 'expected 2..8 rects, got ' + rs.length);
        const recon = Buffer.from(a);
        rs.forEach((r) => {
            for (let y = r.y; y < r.y + r.h; y++) {
                const off = (y * w + r.x) * 4;
                b.copy(recon, off, off, off + r.w * 4);
            }
        });
        assert(recon.equals(b), 'applying diffRects must reconstruct exact destination buffer');

        // 2. Wire packet parity for multi-rect ClusterRender.pixels()
        const cr = new ClusterRender('test_multi', '/tmp/nonexistent-multi.sock');
        const writes = [];
        cr.sock = { write(buf) { writes.push(Buffer.from(buf)); return true; } };
        cr.ready = true;
        const ref = cr.image({ target: 'panel', x: 0, y: 0, w, h, iw: w, ih: h, visible: true, z: 1 });
        cr.pixels(ref, null, a);
        const packed = packRects(b, w, rs, {});
        cr.pixels(ref, rs, packed);
        const pkt = writes[writes.length - 1];
        assert.strictEqual(pkt[4], 0x46, 'FRAME_T');
        assert.strictEqual(pkt.readUInt16LE(5 + 12), rs.length, 'multi-rect wire header count must match');
        assert(pkt.slice(5 + 14 + rs.length * 8).equals(packed), 'multi-rect wire pixel bytes must match packRects output');

        // 3. Real widget bandwidth check: Media 1Hz progress < 8 KB, Performance 4Hz tick < 160 KB, prevBuf stays exact
        const bytesByLayer = {};
        class CapCR extends EventEmitter {
            constructor() {
                super();
                this.layers = new Map();
                this.nextRef = 1;
                this.ready = true;
                this.targets = 'panel:1920x720';
            }
            connect() { this.emit('ready'); }
            close() {}
            image(o) { const id = this.nextRef++; this.layers.set(id, { opts: o, whole: false, dirty: [] }); return id; }
            set() {}
            pixels(id, rects, buf) { bytesByLayer[id] = (bytesByLayer[id] || 0) + buf.length; }
        }
        const ov = new OverlayRenderer({ ClusterRender: CapCR, allowPanel: true });
        ov.connect();
        const mk = (page, i) => ({
            units: unitsMod.US_PRESET,
            lang: 'en',
            profile: { vehicleType: 'phev', engineOn: page === 'performance', mode: page === 'performance' ? 'ice_drive' : 'ev_drive', isEv: page !== 'performance', isCold: false, brakeHeatPct: 20 + (i % 5) },
            efficiency: { evKmPerKwh: 4.2, fuelLPer100km: 7.5 + (i % 10) * 0.2, isDfco: false },
            telemetry: {
                speedKmh: 65 + (i % 15), rpm: 1800 + (i % 20) * 75, hvKw: 12, soc: 68, stage: 'D', program: 'D', gear: 4,
                boostBar: 0.4 + (i % 10) * 0.08, gLat: -0.3 + (i % 10) * 0.06, gLong: -0.2 + (i % 10) * 0.05, peakG: 0.45,
                pedalPct: 15 + (i % 20) * 3, gearbox: { clutchState: 'locked', shaftRpm: 1800 + (i % 20) * 75, inputTorqueNm: 180 + (i % 20) * 10 },
                media: { active: true, playing: true, title: 'Midnight City', artist: 'M83', totalSec: 243, elapsedSec: 40 + i, remainSec: 203 - i, frac: (40 + i) / 243, bcStep: 0 },
            },
        });
        const mediaCfg = { enabled: true, rightWidgetMode: 'MP', widgetOrder: ['media', 'performance'], hudMode: 'off', clusterMode: 'panel_only' };
        ov.render(mk('media', 0), mediaCfg, 10000);
        const rwId = ov.layers.right_widget.ref;
        bytesByLayer[rwId] = 0;
        ov.render(mk('media', 1), mediaCfg, 11000);
        assert(bytesByLayer[rwId] > 0 && bytesByLayer[rwId] < 8192, 'Media 1Hz progress update must be < 8 KB, got ' + bytesByLayer[rwId]);
        assert(ov.layers.right_widget.prevBuf.equals(Buffer.from(ov.layers.right_widget.cv.d.buffer, ov.layers.right_widget.cv.d.byteOffset, ov.layers.right_widget.cv.d.length)), 'dirty-only prevBuf sync must match cv.d');

        const perfCfg = { enabled: true, rightWidgetMode: 'P', widgetOrder: ['performance'], hudMode: 'off', clusterMode: 'panel_only' };
        ov.render(mk('performance', 0), perfCfg, 12000);
        bytesByLayer[rwId] = 0;
        ov.render(mk('performance', 1), perfCfg, 12250);
        assert(bytesByLayer[rwId] > 0 && bytesByLayer[rwId] < 160 * 1024, 'Performance 4Hz tick must be < 160 KB, got ' + bytesByLayer[rwId]);
        assert(ov.layers.right_widget.prevBuf.equals(Buffer.from(ov.layers.right_widget.cv.d.buffer, ov.layers.right_widget.cv.d.byteOffset, ov.layers.right_widget.cv.d.length)), 'dirty-only prevBuf sync must stay bit-exact on Performance');
    });

    await test('Preload anchors keep hud and panel scenes loaded across temporary yields and release on sleep/off', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));

        function makeInMemCR(helloFlags) {
            const ops = [];
            class InMemCR extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    clientEnd.write = (buf) => {
                        let off = 0;
                        while (buf.length - off >= 5) {
                            const len = buf.readUInt32LE(off);
                            const type = buf[off + 4];
                            const body = buf.slice(off + 5, off + 4 + len);
                            off += 4 + len;
                            if (type === 0x4a) {
                                const msg = JSON.parse(body.toString('utf8'));
                                ops.push(msg);
                                if (msg.op === 'hello') {
                                    const ev = Buffer.from(JSON.stringify(Object.assign({
                                        ev: 'hello', backend: 'id7',
                                        targets: 'hud:800x480,panel:1920x720,map:1088x480',
                                        proto: 1,
                                    }, helloFlags)), 'utf8');
                                    const pkt = Buffer.alloc(5 + ev.length);
                                    pkt.writeUInt32LE(ev.length + 1, 0);
                                    pkt[4] = 0x4a;
                                    ev.copy(pkt, 5);
                                    setImmediate(() => clientEnd.emit('data', pkt));
                                }
                            }
                        }
                        return true;
                    };
                    clientEnd.destroy = () => setImmediate(() => clientEnd.emit('close'));
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    this.connected = true;
                    this._send({ op: 'hello', app: this.app, proto: 1 });
                }
            }
            return { InMemCR, ops };
        }

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const mkModel = (overrides) => ({
            units: unitsMod.US_PRESET,
            lang: 'en',
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false },
            efficiency: { evKmPerKwh: 5.0, fuelLPer100km: null, isDfco: false },
            telemetry: Object.assign({
                speedKmh: 70, rpm: 0, hvKw: 12, soc: 65, stage: 'D', program: 'D', gear: 5,
                sleepActive: false, callActive: false,
                hudNav: { miniMapActive: false, routeActive: false, hasLanes: false },
            }, overrides || {}),
        });

        // 1. Service with preload: 1
        const modern = makeInMemCR({ preload: 1 });
        const ov = new OverlayRenderer({ ClusterRender: modern.InMemCR, allowPanel: true });
        ov.connect();
        await wait(30);
        assert.strictEqual(ov.cr.preload, true);

        const baseCfg = { enabled: true, hudMode: 'full', clusterMode: 'panel_only', clusterCallYield: true };
        ov.render(mkModel(), baseCfg, 10000);
        assert.strictEqual(ov.layers.hud_main.preload, true, 'hud_main must be preloaded when HUD is enabled');
        assert.strictEqual(ov.layers.below_speed.preload, true, 'below_speed must be panel preload anchor');
        assert.strictEqual(ov.layers.right_widget.preload, false, 'only one panel anchor should carry preload=true');

        // HUD mini-map yield: hud_main hides but KEEPS preload=true for instant return
        ov.render(mkModel({ hudNav: { miniMapActive: true, miniMapReason: 'minimap', routeActive: true } }), baseCfg, 10250);
        assert.strictEqual(ov.layers.hud_main.visible, false);
        assert.strictEqual(ov.layers.hud_main.preload, true, 'temporary HUD yield must keep preload=true');

        // Phone call yield: panel layers hide but anchor KEEPS preload=true
        ov.render(mkModel({ callActive: true }), baseCfg, 10500);
        assert.strictEqual(ov.layers.below_speed.visible, false);
        assert.strictEqual(ov.layers.below_speed.preload, true, 'temporary call yield must keep panel preload=true');

        // Sleep yield: BOTH hud and panel release preload immediately
        const realBench = ov.isBench;
        ov.isBench = false;
        ov.render(mkModel({ sleepActive: true }), baseCfg, 10750);
        assert.strictEqual(ov.layers.hud_main.preload, false, 'sleepYield must clear HUD preload');
        assert.strictEqual(ov.layers.below_speed.preload, false, 'sleepYield must clear panel preload');
        ov.isBench = realBench;

        // Disabling HUD or switching to map_only clears preload
        ov.render(mkModel(), { enabled: true, hudMode: 'off', clusterSlotMode: 'map_only' }, 11000);
        assert.strictEqual(ov.layers.hud_main.preload, false, 'hudMode=off must clear HUD preload');
        assert.strictEqual(ov.layers.below_speed.preload, false, 'map_only must clear panel preload');
        ov.close();

        // 2. Legacy service WITHOUT preload capability never receives preload field
        const legacy = makeInMemCR({});
        const ovLeg = new OverlayRenderer({ ClusterRender: legacy.InMemCR, allowPanel: true });
        ovLeg.connect();
        await wait(30);
        assert.strictEqual(Boolean(ovLeg.cr.preload), false);
        ovLeg.render(mkModel(), baseCfg, 10000);
        ovLeg.render(mkModel({ callActive: true }), baseCfg, 10250);
        assert(!legacy.ops.some((m) => m.preload !== undefined), 'legacy daemon must never receive preload field');
        ovLeg.close();
    });

    await test('GPU-animated right_dots fade uploads 1 asset frame and uses ease_out curve when supported', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));

        function makeCR(helloFlags) {
            const ops = [];
            const frames = [];
            class InMemCR extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    clientEnd.write = (buf) => {
                        let off = 0;
                        while (buf.length - off >= 5) {
                            const len = buf.readUInt32LE(off);
                            const type = buf[off + 4];
                            const body = buf.slice(off + 5, off + 4 + len);
                            off += 4 + len;
                            if (type === 0x4a) {
                                const msg = JSON.parse(body.toString('utf8'));
                                ops.push(msg);
                                if (msg.op === 'hello') {
                                    const ev = Buffer.from(JSON.stringify(Object.assign({
                                        ev: 'hello', backend: 'id7', targets: 'panel:1920x720', proto: 1,
                                    }, helloFlags)), 'utf8');
                                    const pkt = Buffer.alloc(5 + ev.length);
                                    pkt.writeUInt32LE(ev.length + 1, 0);
                                    pkt[4] = 0x4a;
                                    ev.copy(pkt, 5);
                                    setImmediate(() => clientEnd.emit('data', pkt));
                                }
                            } else if (type === 0x46) {
                                frames.push({ ref: body.readUInt32LE(0), bytes: body.length });
                            }
                        }
                        return true;
                    };
                    clientEnd.destroy = () => setImmediate(() => clientEnd.emit('close'));
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    this.connected = true;
                    this._send({ op: 'hello', app: this.app, proto: 1 });
                }
            }
            return { InMemCR, ops, frames };
        }

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const mkModel = (bcStep) => ({
            units: unitsMod.US_PRESET,
            lang: 'en',
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false },
            efficiency: { evKmPerKwh: 5.0, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 70, rpm: 0, hvKw: 12, soc: 65, stage: 'D', program: 'D', gear: 5,
                media: { active: true, playing: true, title: 'Song', artist: 'Artist', bcStep },
            },
        });
        const cfg = { enabled: true, hudMode: 'off', clusterSlotMode: 'panel_only', rightWidgetMode: 'MEH', widgetOrder: ['media', 'efficiency', 'health'] };

        // 1. Modern daemon with curves: 1
        const modern = makeCR({ curves: 1 });
        const ov = new OverlayRenderer({ ClusterRender: modern.InMemCR, allowPanel: true });
        ov.connect();
        await wait(30);
        ov.render(mkModel(0), cfg, 10000);
        ov.render(mkModel(1), cfg, 11000); // triggers page dots
        assert.strictEqual(ov.layers.right_dots.isEffect, true);
        const dotAssetRef = ov.layers.right_dots.assetRef;
        const dotLayerRef = ov.layers.right_dots.ref;
        assert(dotAssetRef > 0 && dotLayerRef > 0);
        assert.strictEqual(ov.isPageDotsFading(13500), false, 'GPU-animated dots must not wake 20Hz laneAnimTimer');
        // Step through fade window — must upload exactly 1 asset frame total
        [13300, 13500, 13700, 13900].forEach((ts) => ov.render(mkModel(1), cfg, ts));
        const dotFrames = modern.frames.filter((f) => f.ref === dotAssetRef);
        assert.strictEqual(dotFrames.length, 1, 'GPU right_dots fade must upload asset exactly once, got ' + dotFrames.length);
        const animOps = modern.ops.filter((m) => m.op === 'animate' && m.ref === dotLayerRef);
        assert.strictEqual(animOps.length, 1);
        assert.strictEqual(animOps[0].property, 'uniform');
        assert.strictEqual(animOps[0].name, 'u_alpha');
        assert.strictEqual(animOps[0].interp, 'ease_out');
        // After 3.0s: hides right_dots and stops animation
        ov.render(mkModel(1), cfg, 14100);
        assert.strictEqual(ov.layers.right_dots.visible, false);
        assert(modern.ops.some((m) => m.op === 'stop' && m.ref === dotLayerRef), 'must stop animation when dots hide');
        ov.close();

        // 2. Legacy daemon without curves uses linear interpolation
        const legacy = makeCR({});
        const ovLeg = new OverlayRenderer({ ClusterRender: legacy.InMemCR, allowPanel: true });
        ovLeg.connect();
        await wait(30);
        ovLeg.render(mkModel(0), cfg, 10000);
        ovLeg.render(mkModel(1), cfg, 11000);
        const legAnim = legacy.ops.find((m) => m.op === 'animate' && m.ref === ovLeg.layers.right_dots.ref);
        assert(legAnim && legAnim.interp === 'linear', 'legacy daemon without curves must use linear interp');
        ovLeg.close();
    });

    await test('GPU shader brake_rail emits zero frames for bar updates and activates brake_rail_lbl on demand', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { ClusterRender } = require(path.join(APP_DIR, 'lib', 'upstream', 'cluster_render_client'));

        const ops = [];
        const frames = [];
        class InMemCR extends ClusterRender {
            _open() {
                if (this.closed || this.sock) return;
                const clientEnd = new EventEmitter();
                clientEnd.write = (buf) => {
                    let off = 0;
                    while (buf.length - off >= 5) {
                        const len = buf.readUInt32LE(off);
                        const type = buf[off + 4];
                        const body = buf.slice(off + 5, off + 4 + len);
                        off += 4 + len;
                        if (type === 0x4a) {
                            const msg = JSON.parse(body.toString('utf8'));
                            ops.push(msg);
                            if (msg.op === 'hello') {
                                const ev = Buffer.from(JSON.stringify({
                                    ev: 'hello', backend: 'id7', targets: 'panel:1920x720', proto: 1,
                                }), 'utf8');
                                const pkt = Buffer.alloc(5 + ev.length);
                                pkt.writeUInt32LE(ev.length + 1, 0);
                                pkt[4] = 0x4a;
                                ev.copy(pkt, 5);
                                setImmediate(() => clientEnd.emit('data', pkt));
                            }
                        } else if (type === 0x46) {
                            frames.push({ ref: body.readUInt32LE(0), bytes: body.length });
                        }
                    }
                    return true;
                };
                clientEnd.destroy = () => setImmediate(() => clientEnd.emit('close'));
                this.sock = clientEnd;
                this.blocked = false;
                this.connected = false;
                this.inbuf = Buffer.alloc(0);
                clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                this.connected = true;
                this._send({ op: 'hello', app: this.app, proto: 1 });
            }
        }

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const ov = new OverlayRenderer({ ClusterRender: InMemCR, allowPanel: true });
        ov.connect();
        await wait(30);

        const mkModel = (extra) => ({
            units: unitsMod.US_PRESET,
            lang: 'en',
            profile: Object.assign({ vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false }, extra && extra.profile),
            efficiency: { evKmPerKwh: 5.0, fuelLPer100km: null, isDfco: false },
            telemetry: Object.assign({
                speedKmh: 70, rpm: 0, hvKw: 12, soc: 65, stage: 'D', program: 'D', gear: 5,
                brakeBar: 0, frictionG: 0,
            }, extra && extra.telemetry),
        });

        // 1. bar_only mode: idle -> light brake -> heavy brake -> ICE charging = 0 pixel frames on brake_rail
        const barCfg = { enabled: true, hudMode: 'off', clusterSlotMode: 'panel_only', brakeIndicator: 'bar_only', iceChargeBar: true };
        ov.render(mkModel(), barCfg, 10000);
        const brLayer = ov.layers.brake_rail;
        assert.strictEqual(brLayer.isEffect, true);
        assert.strictEqual(brLayer.assetRef, 0);
        assert.strictEqual(ov.layers.brake_rail_lbl, undefined, 'bar mode must not allocate brake_rail_lbl');
        const brCreateOp = ops.find((m) => m.op === 'layer' && m.ref === brLayer.ref);
        assert.strictEqual(brCreateOp.kind, 'effect');
        const pixelsNoLbl = ov.pixelBytesTotal();

        // Check pixelBytesTotal() excludes brake_rail (0 bytes vs 296*31*8 = 73,408)
        let manualSum = 0;
        Object.keys(ov.layers).forEach((k) => {
            if (k !== 'brake_rail') manualSum += ov.layers[k].rect.w * ov.layers[k].rect.h * 8;
        });
        assert.strictEqual(pixelsNoLbl, manualSum, 'pixelBytesTotal() must count 0 bytes for shader-only brake_rail');

        ov.render(mkModel({ telemetry: { brakeBar: 18, frictionG: 0.16 } }), barCfg, 10250);
        ov.render(mkModel({ telemetry: { brakeBar: 45, frictionG: 0.42 } }), barCfg, 10500);
        ov.render(mkModel({
            profile: { engineOn: true, mode: 'ice_drive', isEv: false },
            telemetry: { rpm: 1800, hvKw: -6.0, brakeBar: 0, frictionG: 0 },
        }), barCfg, 10750);
        assert.strictEqual(frames.filter((f) => f.ref === brLayer.ref).length, 0, 'brake_rail effect must emit 0 frame uploads');
        const uBarOps = ops.filter((m) => m.op === 'uniform' && m.ref === brLayer.ref && m.name === 'u_bar');
        assert(uBarOps.length >= 4, 'expected u_bar uniform updates across idle/light/heavy/charge, got ' + uBarOps.length);
        assert.strictEqual(ov.layers.brake_rail_lbl, undefined, 'bar mode must keep brake_rail_lbl unallocated');

        // 2. bar_num mode: idle allocates no label; braking activates 174x20 label; stopping hides it
        const numCfg = { enabled: true, hudMode: 'off', clusterSlotMode: 'panel_only', brakeIndicator: 'bar_num', iceChargeBar: true };
        ov.render(mkModel({ telemetry: { brakeBar: 0, frictionG: 0 } }), numCfg, 11000);
        assert.strictEqual(ov.layers.brake_rail_lbl, undefined, 'idle bar_num must not allocate brake_rail_lbl');

        ov.render(mkModel({ telemetry: { brakeBar: 32, frictionG: 0.30 } }), numCfg, 11250);
        assert(ov.layers.brake_rail_lbl, 'active braking in bar_num must create brake_rail_lbl');
        assert.strictEqual(ov.layers.brake_rail_lbl.rect.w, 174);
        assert.strictEqual(ov.layers.brake_rail_lbl.rect.h, 20);
        assert.strictEqual(ov.layers.brake_rail_lbl.visible, true);

        ov.render(mkModel({ telemetry: { brakeBar: 0, frictionG: 0 } }), numCfg, 11500);
        assert.strictEqual(ov.layers.brake_rail_lbl.visible, false, 'stopping brake must immediately hide brake_rail_lbl');

        // 3. ICE charging activates brake_rail_lbl
        ov.render(mkModel({
            profile: { engineOn: true, mode: 'ice_drive', isEv: false },
            telemetry: { rpm: 1800, hvKw: -6.0, brakeBar: 0, frictionG: 0 },
        }), numCfg, 11750);
        assert.strictEqual(ov.layers.brake_rail_lbl.visible, true, 'ICE charging in bar_num must show brake_rail_lbl');
        ov.close();
    });

    await test('RHMI zh-CN reuses static StringIds for buttons/headers (zero Unicode slot exhaustion across all screens) and localizes TAB_SYSTEM', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-zh-slots-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const warns = [];
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'phev', language: 'zh-CN' },
            log: { info: () => {}, warn: (m) => warns.push(String(m)), error: (m) => warns.push('ERR:' + String(m)), debug: () => {} },
        });
        const { HmiText } = require(path.join(builtRoot, 'source', 'javascript', 'kit', 'hmi_text'));
        const ht = new HmiText();
        hu.ui._hmiText = ht;
        hu.ui._try = (what, p) => Promise.resolve(p).catch((e) => warns.push(what + ': ' + e.message));
        const origText = hu.ui.text;
        const origCells = hu.ui.cells;
        const origSlider = hu.ui.slider;
        const cellWrites = {};
        hu.ui.text = (n, txt, row, cell) => {
            const c = hu.ui.comp(n);
            if (c) ht.set(c, n, row || 0, cell || 'Text', txt).catch((e) => warns.push('text ' + n + ': ' + e.message));
            return origText(n, txt, row, cell);
        };
        hu.ui.cells = (n, row, obj) => {
            cellWrites[n + ':' + row] = Object.assign({}, obj);
            const c = hu.ui.comp(n);
            if (c) {
                Object.keys(obj).forEach((k) => {
                    ht.set(c, n, row, k, obj[k]).catch((e) => warns.push('cell ' + n + '.' + k + ': ' + e.message));
                });
            }
            return origCells(n, row, obj);
        };
        hu.ui.slider = (n, step, desc) => {
            const c = hu.ui.comp(n);
            if (c && desc != null) ht.set(c, n, 0, 'TextDescription', desc).catch((e) => warns.push('slider ' + n + ': ' + e.message));
            return origSlider(n, step, desc);
        };

        try {
            hu.start();
            await wait(140);
            const screens = ['MAIN', 'CLUSTER', 'WIDGET_ORDER', 'BACKDROP_CAL', 'HUD', 'ALERTS', 'ALERT_PREVIEWS', 'SYSTEM', 'CREDITS', 'DIAG'];
            for (let i = 0; i < screens.length; i++) {
                await hu.ui.open(screens[i]);
                await wait(60);
            }
            const exhausted = warns.filter((w) => w.indexOf('exhausted') >= 0);
            assert.strictEqual(exhausted.length, 0, 'Opening all RHMI screens in zh-CN must never exhaust dynamic Unicode slots: ' + exhausted.join('; '));
            assert(ht.slots.size < ht.maxSlots - 20, 'Expected >=20 free Unicode slots after visiting all screens, used ' + ht.slots.size + '/' + ht.maxSlots);
            assert(cellWrites['TAB_SYSTEM:0'] && cellWrites['TAB_SYSTEM:0'].Text2ndRow.indexOf('简体中文') >= 0
                && cellWrites['TAB_SYSTEM:0'].Text2ndRow.indexOf('自动') >= 0,
                'TAB_SYSTEM must localize unit system & language name in zh-CN, got: ' + JSON.stringify(cellWrites['TAB_SYSTEM:0']));
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    await test('--currentLanguage CLI fallback activates zh-CN before HMIContext, yields to live HMIContext, and respects manual EN override', async () => {
        const i18n = require(path.join(APP_DIR, 'i18n'));
        assert.strictEqual(i18n.parseCliLanguage(['node', 'app.js']), null);
        const cliSpaced = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'zh_CN']);
        assert(cliSpaced && cliSpaced.valid && cliSpaced.appLang === 'zh-CN' && cliSpaced.source === 'CLI' && cliSpaced.enumName === 'CHINESISCH_SIMPLE');
        const cliEq = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage=zh_yue_Hans_CN']);
        assert(cliEq && cliEq.valid && cliEq.appLang === 'zh-CN' && cliEq.source === 'CLI');
        assert.strictEqual(i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'KEINE_SPRACHE']), null);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cli-lang-'));
        const dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        const builtRoot = path.join(ROOT, 'dist', 'cluster_metrics');
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(builtRoot) === 0) delete require.cache[k];
        });

        const prevArgv = process.argv.slice();
        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.CLUSTER_METRICS_SOCKET;
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        process.argv = prevArgv.concat(['--currentLanguage', 'zh_CN']);
        process.env.CLUSTER_INFO_DIR = path.join(tmpDir, 'no-ipc');
        process.env.CLUSTER_METRICS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.CLUSTER_METRICS_BENCH = '1';
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        const hu = headUnit(builtRoot, {
            live: true, dataDir, sets: { demo: 'phev', language: 'auto' },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        const cellWrites = {};
        const textWrites = {};
        const origCells = hu.ui.cells;
        const origText = hu.ui.text;
        hu.ui.cells = (n, row, obj) => {
            cellWrites[n + ':' + row] = Object.assign({}, obj);
            return origCells(n, row, obj);
        };
        hu.ui.text = (n, txt, row, cell) => {
            textWrites[n + (row ? (':' + row) : '')] = txt;
            return origText(n, txt, row, cell);
        };

        try {
            hu.start();
            await wait(140);
            await hu.ui.open('DIAG');
            await wait(60);

            // Without any HMIContext signal, --currentLanguage zh_CN immediately activates Simplified Chinese
            assert.strictEqual(textWrites.SET_ALERTSENABLED, '开启智能预警', '--currentLanguage zh_CN must switch labels to zh-CN before HMIContext');
            assert(cellWrites['DIAG_LANG:0'] && cellWrites['DIAG_LANG:0'].Text1stRow.indexOf('显示语言 (自动 -> 简体中文)') >= 0
                && cellWrites['DIAG_LANG:0'].Text2ndRow.indexOf('(CLI)') >= 0,
                'DIAG_LANG must report CLI fallback source, got: ' + JSON.stringify(cellWrites['DIAG_LANG:0']));

            // Invalid HMIContext (KEINE_SPRACHE) must not clobber valid CLI fallback
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'KEINE_SPRACHE');
            await wait(50);
            assert.strictEqual(textWrites.SET_ALERTSENABLED, '开启智能预警', 'Invalid HMIContext must keep valid CLI zh-CN fallback');

            // Valid live HMIContext overrides CLI fallback immediately
            hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'ENGLISCH__US');
            await wait(60);
            assert.strictEqual(textWrites.SET_ALERTSENABLED, 'Enable smart alerts', 'Live HMIContext ENGLISCH__US must override CLI zh_CN');
            assert(cellWrites['DIAG_LANG:0'] && cellWrites['DIAG_LANG:0'].Text2ndRow.indexOf('(HMIContext)') >= 0,
                'DIAG_LANG must switch source to HMIContext once live signal arrives');
        } finally {
            try { await hu.stop(); } catch (e) { /* ignore */ }
            process.argv = prevArgv;
            if (prevIpc === undefined) delete process.env.CLUSTER_INFO_DIR; else process.env.CLUSTER_INFO_DIR = prevIpc;
            if (prevSock === undefined) delete process.env.CLUSTER_METRICS_SOCKET; else process.env.CLUSTER_METRICS_SOCKET = prevSock;
            if (prevBench === undefined) delete process.env.CLUSTER_METRICS_BENCH; else process.env.CLUSTER_METRICS_BENCH = prevBench;
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    });

    console.log('\nAll ' + passed + ' tests passed.');
    process.exit(0);
})().catch((err) => {
    console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
});
