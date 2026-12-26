'use strict';
/**
 * lib/vehicle_settings.js - Shared powertrain-adaptive settings visibility,
 * choice filtering, effective-option resolution, and localized copy helpers
 * for both the GPU CID UI (`cid_ui.js`) and native BMW RHMI fallback (`main.js`).
 *
 * Vehicle types: 'phev' (Plug-in Hybrid) | 'ice' (Gas / Diesel) | 'bev' (Pure Electric).
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */

function normalizeVehicleType(v) {
    return (v === 'phev' || v === 'ice' || v === 'bev') ? v : null;
}

/**
 * Resolve the active powertrain type for settings display.
 * An explicit user override (`settingsValues.vehicle`) takes immediate priority over
 * `model.profile.vehicleType` so UI changes reflect on the very next frame.
 */
function resolveEffectiveVehicleType(settingsValues, model) {
    const manual = normalizeVehicleType(settingsValues && settingsValues.vehicle);
    if (manual) return manual;
    const fromModel = normalizeVehicleType(model && model.profile && model.profile.vehicleType);
    if (fromModel) return fromModel;
    return 'phev';
}

function isManualGearbox(settingsValues, model) {
    const vt = resolveEffectiveVehicleType(settingsValues, model);
    if (vt === 'bev') return false;
    return Boolean(model && model.profile && model.profile.manualGearbox);
}

function hasMultiGear(vt, opts) {
    if (vt === 'bev') return false;
    if (opts && opts.manualGearbox) return false;
    return true;
}

const ALLOWED_OPTIONS = Object.freeze({
    tempGaugeOverlay: Object.freeze({
        phev: Object.freeze(['off']),
        ice: Object.freeze(['auto', 'coolant', 'oil', 'off']),
        bev: Object.freeze(['auto', 'batt', 'off']),
    }),
    cornerLeftDisplay: Object.freeze({
        phev: Object.freeze(['auto', 'oil_cool', 'oil_gbx', 'oil', 'soc12', 'off']),
        ice: Object.freeze(['auto', 'oil_cool', 'oil_gbx', 'oil', 'soc12', 'off']),
        bev: Object.freeze(['auto', 'soc12', 'off']),
    }),
    cornerRightDisplay: Object.freeze({
        phev: Object.freeze(['auto', 'soc12', 'batt', 'hv_volts', 'oil', 'gbx', 'v12', 'iat', 'soc', 'off']),
        ice: Object.freeze(['auto', 'soc12', 'oil', 'gbx', 'v12', 'iat', 'off']),
        bev: Object.freeze(['auto', 'soc12', 'batt', 'hv_volts', 'v12', 'soc', 'off']),
    }),
    mapLeftDisplay: Object.freeze({
        phev: Object.freeze(['auto', 'oil_cool', 'oil_gbx', 'oil', 'soc12', 'eff_power', 'hv_temp', 'off']),
        ice: Object.freeze(['auto', 'oil_cool', 'oil_gbx', 'oil', 'soc12', 'eff_power', 'off']),
        bev: Object.freeze(['auto', 'soc12', 'eff_power', 'hv_temp', 'off']),
    }),
    mapRightDisplay: Object.freeze({
        phev: Object.freeze(['auto', 'soc12', 'batt', 'hv_volts', 'oil', 'gbx', 'v12', 'iat', 'soc', 'cabin', 'off']),
        ice: Object.freeze(['auto', 'soc12', 'oil', 'gbx', 'v12', 'iat', 'cabin', 'off']),
        bev: Object.freeze(['auto', 'soc12', 'batt', 'hv_volts', 'v12', 'soc', 'cabin', 'off']),
    }),
    hudLine1: Object.freeze({
        phev: Object.freeze(['efficiency_gear', 'efficiency', 'power_gear', 'gear', 'soc', 'soc12', 'headway', 'temps', 'off']),
        ice: Object.freeze(['efficiency_gear', 'efficiency', 'power_gear', 'gear', 'soc12', 'headway', 'temps', 'off']),
        bev: Object.freeze(['efficiency', 'soc', 'soc12', 'headway', 'off']),
    }),
    hudLine2: Object.freeze({
        phev: Object.freeze(['power', 'power_gear', 'gear', 'soc', 'soc12', 'soc_oil', 'headway', 'temps', 'off']),
        ice: Object.freeze(['power', 'power_gear', 'gear', 'soc12', 'headway', 'temps', 'off']),
        bev: Object.freeze(['power', 'soc', 'soc12', 'headway', 'off']),
    }),
    hudLine3: Object.freeze({
        phev: Object.freeze(['auto', 'brake', 'soc', 'temps', 'soc_oil', 'soc12', 'headway', 'gear', 'off']),
        ice: Object.freeze(['auto', 'brake', 'temps', 'soc12', 'headway', 'gear', 'off']),
        bev: Object.freeze(['auto', 'brake', 'soc', 'soc12', 'headway', 'off']),
    }),
    hudRightSlot: Object.freeze({
        phev: Object.freeze(['auto', 'power', 'rpm_boost', 'rpm_torque', 'hv_soc', 'oil_coolant', 'off']),
        ice: Object.freeze(['auto', 'power', 'rpm_boost', 'rpm_torque', 'oil_coolant', 'off']),
        bev: Object.freeze(['auto', 'power', 'hv_soc', 'off']),
    }),
});

/**
 * Return whether an individual setting row/control applies to the given powertrain type.
 */
function isSettingVisibleForVehicle(key, vt, opts) {
    const v = normalizeVehicleType(vt) || 'phev';
    const o = opts || {};
    const multiGear = hasMultiGear(v, o);
    if (key === 'hvSocGauge') return v === 'phev' || v === 'bev';
    if (key === 'tempGaugeOverlay') return v === 'ice' || v === 'bev';
    if (key === 'iceChargeBar') return v === 'phev';
    if (key === 'gearDisplay' || key === 'gearDigitX' || key === 'mapRightGear') return multiGear;
    if (key === 'alertColdRpm' || key === 'coldOilC' || key === 'oilWarnC' || key === 'coolantWarnC') return v !== 'bev';
    if (key === 'gearboxWarnC') return v !== 'bev' && !o.manualGearbox;
    if (key === 'evEffUnit') return v !== 'ice';
    if (key === 'fuelEffUnit') return v !== 'bev';
    return true;
}

function isOptionAllowedForVehicle(key, val, vt) {
    const map = ALLOWED_OPTIONS[key];
    if (!map) return true;
    const v = normalizeVehicleType(vt) || 'phev';
    const list = map[v];
    if (!list) return true;
    return list.indexOf(val) >= 0;
}

function filterOptionsForVehicle(key, options, vt) {
    if (!Array.isArray(options)) return [];
    const map = ALLOWED_OPTIONS[key];
    if (!map) return options.slice();
    const v = normalizeVehicleType(vt) || 'phev';
    const list = map[v];
    if (!list) return options.slice();
    return options.filter((o) => {
        const val = Array.isArray(o) ? o[0] : (o && o.value);
        return list.indexOf(val) >= 0;
    });
}

/**
 * Resolve a stored option value to a valid powertrain-safe value without mutating
 * the user's saved settings (e.g. when previewing or overriding another vehicle type).
 */
function resolveEffectiveOption(key, val, vt) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (isOptionAllowedForVehicle(key, val, v)) return val;

    if (key === 'tempGaugeOverlay') return v === 'phev' ? 'off' : 'auto';
    if (key === 'cornerLeftDisplay' || key === 'cornerRightDisplay' ||
        key === 'mapLeftDisplay' || key === 'mapRightDisplay') {
        return 'auto';
    }
    if (key === 'hudLine1') {
        if (v === 'bev' && (val === 'efficiency_gear' || val === 'power_gear')) return 'efficiency';
        if (val === 'soc' || val === 'temps' || val === 'gear') return 'off';
        return v === 'bev' ? 'efficiency' : 'efficiency_gear';
    }
    if (key === 'hudLine2') {
        if (v === 'bev' && val === 'power_gear') return 'power';
        if (val === 'soc_oil') return v === 'ice' ? 'temps' : 'soc';
        if (val === 'soc' || val === 'temps' || val === 'gear') return 'off';
        return 'power';
    }
    if (key === 'hudLine3') {
        if (val === 'soc_oil') return v === 'ice' ? 'temps' : 'soc';
        return 'auto';
    }
    if (key === 'hudRightSlot') {
        return 'auto';
    }
    return val;
}

function isAlertPreviewVisibleForVehicle(previewKey, vt) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (previewKey === 'hv_hot') return v !== 'ice';
    if (previewKey === 'gbx_warn' || previewKey === 'gbx_crit' || previewKey === 'oil_hot') return v !== 'bev';
    return true;
}

function countActiveAlertMonitors(settingsValues, vt) {
    const s = settingsValues || {};
    const v = normalizeVehicleType(vt) || 'phev';
    const flags = [
        s.alertTires !== false,
        s.alertThermals !== false,
        s.alertElectrical !== false,
        s.alertBrakes !== false,
    ];
    if (isSettingVisibleForVehicle('alertColdRpm', v)) {
        flags.push(s.alertColdRpm === true);
    }
    let active = 0;
    for (let i = 0; i < flags.length; i++) {
        if (flags[i]) active++;
    }
    return { active, total: flags.length };
}

/**
 * Return powertrain-adapted option label (translated via `tr` / `trRhmi`).
 */
function optionLabelForVehicle(key, val, fallbackLabel, vt, lang, trFn, trRhmiFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    const tr = trFn;
    const trRhmi = trRhmiFn;

    if (key === 'tempGaugeOverlay' && val === 'auto') {
        if (v === 'ice') return tr(lang, 'cid.opt.autoCoolant', 'Auto (Coolant temp)');
        if (v === 'bev') return tr(lang, 'cid.opt.autoHvTemp', 'Auto (HV battery temp)');
    }
    if ((key === 'cornerLeftDisplay' || key === 'mapLeftDisplay') && val === 'auto') {
        if (v === 'phev') return tr(lang, 'cid.opt.autoOilCool', 'Auto (Oil + Coolant)');
        if (v === 'ice') return tr(lang, 'cid.opt.autoOilGbx', 'Auto (Oil + Gearbox)');
        if (v === 'bev') return tr(lang, 'cid.opt.auto12vPct', 'Auto (12V battery %)');
    }
    if ((key === 'cornerRightDisplay' || key === 'mapRightDisplay') && val === 'auto') {
        if (v === 'bev') return tr(lang, 'cid.opt.autoHvVolts', 'Auto (HV pack voltage)');
        return tr(lang, 'cid.opt.auto12vPct', 'Auto (12V battery %)');
    }
    if ((key === 'brakeIndicator' || key === 'mapRightBrake') && val === 'auto') {
        if (v === 'ice') return tr(lang, 'cid.opt.autoOff', 'Auto (Off)');
        return tr(lang, 'cid.opt.autoBarForce', 'Auto (Bar + Force)');
    }
    if (key === 'hudLine1' && val === 'efficiency') {
        if (v === 'ice') return tr(lang, 'cid.opt.fuelEff', 'Fuel efficiency');
        if (v === 'bev') return tr(lang, 'cid.opt.evEff', 'Electric efficiency');
    }
    if (key === 'hudLine2' && val === 'power') {
        if (v === 'ice') return tr(lang, 'cid.opt.rpmBoost', 'RPM & Boost');
        if (v === 'bev') return tr(lang, 'cid.opt.evPower', 'Electric power (kW)');
    }
    if (key === 'hudLine3' && val === 'auto') {
        if (v === 'ice') return tr(lang, 'cid.opt.autoOff', 'Auto (Off)');
        return tr(lang, 'cid.opt.autoBrake', 'Auto (Friction brake bar)');
    }
    if (key === 'hudRightSlot' && val === 'auto') {
        if (v === 'ice') return tr(lang, 'cid.opt.autoRpmBoost', 'Auto (RPM & Boost)');
        if (v === 'bev') return tr(lang, 'cid.opt.autoEvPower', 'Auto (Electric power)');
        return tr(lang, 'cid.opt.autoAdaptive', 'Auto (Adaptive)');
    }
    return fallbackLabel !== undefined ? fallbackLabel : trRhmi(lang, String(val == null ? '' : val));
}

function belowSpeedSubForVehicle(lineNum, vt, lang, trFn, trRhmiFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (lineNum === 1) {
        if (v === 'ice') return trFn(lang, 'cid.opt.fuelEff', 'Fuel efficiency');
        if (v === 'bev') return trFn(lang, 'cid.sub.bs1Bev', 'Electric efficiency / Charging kW');
        return trRhmiFn(lang, 'Efficiency / Charging kW');
    }
    if (v === 'ice') return trFn(lang, 'cid.opt.rpmBoost', 'RPM & Boost');
    if (v === 'bev') return trFn(lang, 'cid.opt.evPower', 'Electric power (kW)');
    return trRhmiFn(lang, 'Power / RPM & Boost');
}

function alertThermalsLabelForVehicle(vt, lang, trFn, trRhmiFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (v === 'ice') return trFn(lang, 'cid.al.thermalsIce', 'Engine & gearbox thermal alerts');
    if (v === 'bev') return trFn(lang, 'cid.al.thermalsBev', 'High-voltage battery thermal alerts');
    return trRhmiFn(lang, 'Powertrain thermal alerts (GBX/Oil/Cool/HV)');
}

function alertElectricalLabelForVehicle(vt, lang, trFn, trRhmiFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (v === 'ice') return trFn(lang, 'cid.al.elecIce', '12V battery & charging system alerts');
    return trRhmiFn(lang, '12V battery & charging fault alerts');
}

function pressUnitLabelForVehicle(vt, lang, trFn, trRhmiFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (v === 'bev') return trFn(lang, 'cid.sys.tirePressUnit', 'Tire pressure unit');
    return trRhmiFn(lang, 'Boost & pressure unit');
}

function widgetCopyForVehicle(wid, vt, lang, trFn) {
    const v = normalizeVehicleType(vt) || 'phev';
    if (wid === 'performance' && v === 'bev') {
        return {
            title: trFn(lang, 'cid.wtitle.perfBev', 'EV Performance'),
            sub: trFn(lang, 'cid.wsub.perfBev', 'Motor power, torque & brakes'),
        };
    }
    if (wid === 'health' && v === 'bev') {
        return {
            title: trFn(lang, 'widget.health.label', 'Vehicle Health'),
            sub: trFn(lang, 'cid.wsub.healthBev', 'Tires, battery temp & 12V'),
        };
    }
    return null;
}

module.exports = {
    ALLOWED_OPTIONS,
    normalizeVehicleType,
    resolveEffectiveVehicleType,
    isManualGearbox,
    hasMultiGear,
    isSettingVisibleForVehicle,
    isOptionAllowedForVehicle,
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
};
