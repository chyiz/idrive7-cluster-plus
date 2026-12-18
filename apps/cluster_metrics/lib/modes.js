'use strict';
/**
 * lib/modes.js - Unified per-display mode & smart-alert state resolution for Cluster+.
 *
 * Replaces the legacy global `enabled` + `displayTarget` switches with direct per-surface controls:
 *   - clusterSlotMode: 'panel_only' (Full Cluster) | 'map_only' (Center Map Area Only) | 'off'
 *   - hudMode:         'on' | 'off'
 *   - alertsEnabled:   true | false (master switch preserving individual alert settings)
 *
 * Backwards-compatible with legacy settings objects passing `enabled: false`,
 * `displayTarget: 'cluster' | 'hud'`, or `smartAlerts: false`.
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */

function resolveDisplayModes(settingsObj, opts) {
    const s = settingsObj || {};
    const o = opts || {};
    const legacyOff = s.enabled === false;
    const legacyTarget = s.displayTarget;

    let clusterMode = 'panel_only';
    if (legacyOff || legacyTarget === 'hud' || s.clusterSlotMode === 'off') {
        clusterMode = 'off';
    } else if (s.clusterSlotMode === 'map_only') {
        clusterMode = 'map_only';
    }

    const forceHud = s.forceHud === true;
    const hudAvailable = forceHud ? true : (o.hudAvailable !== false);

    let hudMode = 'on';
    if (!hudAvailable || legacyOff || legacyTarget === 'cluster' || s.hudMode === 'off') {
        hudMode = 'off';
    }

    const anyExplicitCat = s.alertTires === true || s.alertThermals === true ||
        s.alertElectrical === true || s.alertBrakes === true || s.alertColdRpm === true;
    const legacyAlertsMute = s.smartAlerts === false && !anyExplicitCat;
    const alertsEnabled = s.alertsEnabled === false ? false : !legacyAlertsMute;

    const wantCluster = clusterMode !== 'off';
    const wantPanel = clusterMode === 'panel_only';
    const wantMap = clusterMode === 'map_only';
    const wantHud = hudAvailable && hudMode !== 'off';
    const anyDisplayOn = wantCluster || wantHud;

    return {
        clusterMode,
        hudMode,
        hudAvailable,
        forceHud,
        alertsEnabled,
        wantCluster,
        wantPanel,
        wantMap,
        wantHud,
        anyDisplayOn,
    };
}

/**
 * One-time migration from legacy `enabled` / `displayTarget` / `smartAlerts` keys in persisted
 * `settings.json` into `clusterSlotMode` ('panel_only'|'map_only'|'off'), `hudMode` ('on'|'off'),
 * and `alertsEnabled` (true|false), preserving the user's prior active state.
 */
function migrateLegacyDisplayModes(settings) {
    if (!settings || !settings.values) return false;
    const v = settings.values;
    let changed = false;

    const hasEnabled = Object.prototype.hasOwnProperty.call(v, 'enabled');
    const hasTarget = Object.prototype.hasOwnProperty.call(v, 'displayTarget');
    if (hasEnabled || hasTarget) {
        const legEnabled = v.enabled;
        const legTarget = v.displayTarget;
        delete v.enabled;
        delete v.displayTarget;
        changed = true;
        if (legEnabled === false) {
            v.clusterSlotMode = 'off';
            v.hudMode = 'off';
        } else if (legTarget === 'cluster') {
            v.hudMode = 'off';
            if (!v.clusterSlotMode) v.clusterSlotMode = 'panel_only';
        } else if (legTarget === 'hud') {
            v.clusterSlotMode = 'off';
            if (!v.hudMode) v.hudMode = 'on';
        }
    }

    if (Object.prototype.hasOwnProperty.call(v, 'smartAlerts')) {
        const legAlerts = v.smartAlerts;
        delete v.smartAlerts;
        changed = true;
        if (legAlerts === false) {
            v.alertsEnabled = false;
        }
    }

    if (changed && typeof settings._save === 'function') {
        settings._save();
    }
    return changed;
}

module.exports = {
    resolveDisplayModes,
    migrateLegacyDisplayModes,
};
