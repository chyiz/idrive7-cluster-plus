'use strict';
/**
 * lib/widget_order.js - Shared right-wing BC widget ordering helpers for Cluster+.
 *
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */

const DEFAULT_WIDGET_ORDER = ['media', 'efficiency', 'performance', 'health'];

const WIDGET_META = {
    media: { setting: 'widgetMedia', label: 'Media playback', short: 'Media' },
    efficiency: { setting: 'widgetEfficiency', label: 'Efficiency & trip', short: 'Eff' },
    performance: { setting: 'widgetPerformance', label: 'Performance & gearbox', short: 'Perf' },
    health: { setting: 'widgetHealth', label: 'Vehicle health & tires', short: 'Health' },
};

const LEGACY_WIDGET_ALIASES = {
    consumption: 'efficiency',
    trip: 'efficiency',
    thermals: 'performance',
    brakes: 'performance',
    tpms: 'health',
    electrical: 'health',
};

function normalizeWidgetOrder(raw) {
    let items = [];
    if (Array.isArray(raw)) {
        items = raw;
    } else if (typeof raw === 'string' && raw.trim()) {
        items = raw.split(',');
    }
    const out = [];
    const seen = Object.create(null);
    for (let i = 0; i < items.length; i++) {
        const rawId = String(items[i] || '').trim().toLowerCase();
        const id = WIDGET_META[rawId] ? rawId : (LEGACY_WIDGET_ALIASES[rawId] || '');
        if (id && WIDGET_META[id] && !seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    }
    for (let i = 0; i < DEFAULT_WIDGET_ORDER.length; i++) {
        const id = DEFAULT_WIDGET_ORDER[i];
        if (!seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    }
    return out;
}

function moveWidgetInOrder(order, fromIdx, toIdx) {
    const arr = normalizeWidgetOrder(order);
    if (fromIdx < 0 || fromIdx >= arr.length || toIdx < 0 || toIdx >= arr.length || fromIdx === toIdx) {
        return arr;
    }
    const item = arr.splice(fromIdx, 1)[0];
    arr.splice(toIdx, 0, item);
    return arr;
}

function isWidgetEnabled(id, settingsValues) {
    const meta = WIDGET_META[id];
    if (!meta) return false;
    const s = settingsValues || {};
    return s[meta.setting] !== false;
}

function isPersistableRightWidget(page) {
    return Boolean(page && Object.prototype.hasOwnProperty.call(WIDGET_META, page));
}

module.exports = {
    DEFAULT_WIDGET_ORDER,
    WIDGET_META,
    LEGACY_WIDGET_ALIASES,
    normalizeWidgetOrder,
    moveWidgetInOrder,
    isWidgetEnabled,
    isPersistableRightWidget,
};
