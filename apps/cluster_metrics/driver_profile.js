'use strict';
/**
 * driver_profile.js - Per-driver-profile (BMW car key) settings persistence for Cluster+.
 *
 * Reads BMW's `de.bmw.infotainment.personalization.SessionManager`:
 *   - Field: `currentUserAccountReference` (getter-only)
 *   - Broadcast: `currentUserOnChange`
 * Persists `shared` + per-profile `own` snapshots in `<dataDir>/driver_profiles.json`.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, zero external dependencies.
 */

const fs = require('fs');
const path = require('path');

const SESSION_IFACE = 'de.bmw.infotainment.personalization.SessionManager';
const SESSION_INSTANCE = 'de.bmw.infotainment.personalization.SessionManager';
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+={}-]{0,127}$/;

function extractProfileId(v) {
    let raw = v;
    if (raw && typeof raw === 'object') {
        raw = raw.currentUserAccountReference !== undefined
            ? raw.currentUserAccountReference
            : (raw.userAccountReference !== undefined ? raw.userAccountReference
                : (raw.accountId !== undefined ? raw.accountId : raw.id));
    }
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    return PROFILE_ID_RE.test(s) ? s : null;
}

function clonePlainSettings(values) {
    const out = {};
    if (!values || typeof values !== 'object') return out;
    const keys = Object.keys(values);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'driverProfileOwn' || k.charAt(0) === '_') continue;
        const val = values[k];
        if (val !== undefined && typeof val !== 'function') {
            out[k] = val;
        }
    }
    return out;
}

class DriverProfileStore {
    constructor(opts) {
        const o = opts || {};
        this.settings = o.settings || null;
        this.dataDir = o.dataDir || process.cwd();
        this.filePath = o.filePath || path.join(this.dataDir, 'driver_profiles.json');
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {} };
        this.onApplied = typeof o.onApplied === 'function' ? o.onApplied : null;

        this.activeProfileId = null;
        this._applying = false;
        this._subs = [];
        this._retryTimer = null;
        this._saveTimer = null;
        this._saveDirty = false;
        this._saveFailures = 0;
        this._stopped = false;
        this.store = { v: 1, shared: null, profiles: {} };

        this._loadDisk();
        if (!this.store.shared && this.settings && this.settings.values) {
            this.store.shared = clonePlainSettings(this.settings.values);
        }
    }

    _loadDisk() {
        try {
            if (!fs.existsSync(this.filePath)) return;
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (raw && typeof raw === 'object') {
                this.store = {
                    v: 1,
                    shared: (raw.shared && typeof raw.shared === 'object') ? raw.shared : null,
                    profiles: (raw.profiles && typeof raw.profiles === 'object') ? raw.profiles : {},
                };
            }
        } catch (e) { /* ignore corrupt or missing file */ }
    }

    _saveDisk() {
        this._saveDirty = true;
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        if (this.settings && this.settings.memoryOnly) {
            this._saveDirty = false;
            return true;
        }
        try {
            const tmp = this.filePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2) + '\n', 'utf8');
            fs.renameSync(tmp, this.filePath);
            this._saveDirty = false;
            this._saveFailures = 0;
            return true;
        } catch (e) {
            this._saveFailures = (this._saveFailures || 0) + 1;
            if (this.log && typeof this.log.warn === 'function') {
                this.log.warn('driver_profile: save failed ' + (e.code || e.message));
            }
            if (this._saveFailures <= 3) this._scheduleSaveDisk(this._saveFailures * 1000);
            return false;
        }
    }

    _scheduleSaveDisk(delay) {
        if (!delay) this._saveFailures = 0;
        this._saveDirty = true;
        if (this._saveTimer || this._stopped) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            if (this._saveDirty) this._saveDisk();
        }, delay || 500);
        if (this._saveTimer && typeof this._saveTimer.unref === 'function') {
            this._saveTimer.unref();
        }
    }

    flushDisk() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        if (this._saveDirty) this._saveDisk();
    }

    isOwnActive(profileId) {
        const pid = profileId !== undefined ? profileId : this.activeProfileId;
        if (!pid) return false;
        const rec = this.store.profiles && this.store.profiles[pid];
        return Boolean(rec && rec.own === true && rec.values && typeof rec.values === 'object');
    }

    getStatus() {
        const id = this.activeProfileId;
        const own = this.isOwnActive(id);
        return {
            profileId: id,
            shortId: id ? (id.length > 14 ? (id.slice(0, 12) + '..') : id) : '',
            own,
            knownProfiles: Object.keys(this.store.profiles || {}).length,
        };
    }

    _applyValuesToSettings(sourceValues, ownFlag) {
        if (!this.settings || !this.settings.values) return;
        const vals = sourceValues && typeof sourceValues === 'object' ? sourceValues : {};
        this._applying = true;
        try {
            const schema = Array.isArray(this.settings.schema) ? this.settings.schema : [];
            const keys = schema.length ? schema.map((it) => it.key) : Object.keys(vals);
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                if (k === 'driverProfileOwn' || k.charAt(0) === '_') continue;
                if (Object.prototype.hasOwnProperty.call(vals, k)) {
                    this.settings.values[k] = vals[k];
                }
            }
            this.settings.values.driverProfileOwn = Boolean(ownFlag);
            if (!this.settings.memoryOnly && this.settings.file) {
                const payload = JSON.stringify(this.settings.values, null, 1);
                try {
                    const tmpSettings = this.settings.file + '.tmp';
                    fs.writeFileSync(tmpSettings, payload);
                    fs.renameSync(tmpSettings, this.settings.file);
                } catch (e) {
                    try { fs.writeFileSync(this.settings.file, payload); } catch (e2) { /* ignore */ }
                }
            }
        } finally {
            this._applying = false;
        }
        if (this.onApplied) {
            try { this.onApplied(this.getStatus()); } catch (e) { /* ignore */ }
        }
    }

    onSettingChanged(key, value) {
        if (this._applying || !this.settings || !this.settings.values) return;
        if (key === 'driverProfileOwn') {
            this.setOwnForCurrentDriver(Boolean(value));
            return;
        }
        if (this.activeProfileId && this.isOwnActive(this.activeProfileId)) {
            this.store.profiles[this.activeProfileId].values = clonePlainSettings(this.settings.values);
        } else {
            this.store.shared = clonePlainSettings(this.settings.values);
        }
        this._scheduleSaveDisk();
    }

    setOwnForCurrentDriver(own) {
        if (!this.settings || !this.settings.values) return false;
        const pid = this.activeProfileId;
        if (!pid) {
            if (own) {
                this._applying = true;
                try {
                    this.settings.values.driverProfileOwn = false;
                    if (!this.settings.memoryOnly && this.settings.file) {
                        try { fs.writeFileSync(this.settings.file, JSON.stringify(this.settings.values, null, 1)); } catch (e) { /* ignore */ }
                    }
                } finally {
                    this._applying = false;
                }
            }
            return false;
        }
        if (own) {
            if (!this.store.shared) {
                this.store.shared = clonePlainSettings(this.settings.values);
            }
            this.store.profiles[pid] = {
                own: true,
                values: clonePlainSettings(this.settings.values),
                updatedAt: Date.now(),
            };
            this._saveDisk();
            this._applyValuesToSettings(this.store.profiles[pid].values, true);
            if (this.log && typeof this.log.info === 'function') {
                this.log.info('driver_profile: enabled own settings for ' + pid);
            }
            return true;
        }
        if (this.store.profiles[pid]) {
            this.store.profiles[pid].own = false;
            this.store.profiles[pid].updatedAt = Date.now();
        }
        this._saveDisk();
        if (this.store.shared) {
            this._applyValuesToSettings(this.store.shared, false);
        } else {
            this._applyValuesToSettings(clonePlainSettings(this.settings.values), false);
        }
        if (this.log && typeof this.log.info === 'function') {
            this.log.info('driver_profile: reverted ' + pid + ' to shared settings');
        }
        return true;
    }

    feedProfileEvent(rawVal) {
        const pid = extractProfileId(rawVal);
        if (!pid) return false;
        if (pid === this.activeProfileId) return false;
        const prev = this.activeProfileId;
        this.activeProfileId = pid;
        if (this.log && typeof this.log.info === 'function') {
            this.log.info('driver_profile: active profile ' + (prev || 'none') + ' -> ' + pid +
                ' (' + (this.isOwnActive(pid) ? 'own' : 'shared') + ')');
        }
        if (this.isOwnActive(pid)) {
            this._applyValuesToSettings(this.store.profiles[pid].values, true);
        } else {
            if (!this.store.shared && this.settings && this.settings.values) {
                this.store.shared = clonePlainSettings(this.settings.values);
                this._saveDisk();
            }
            this._applyValuesToSettings(this.store.shared, false);
        }
        return true;
    }

    attach(signalsApi, log) {
        if (!signalsApi || typeof signalsApi.watch !== 'function') return;
        const l = log || this.log;
        let retryMs = 3000;
        const tryReadOnce = (px) => {
            if (this._stopped || !px || typeof px.getValue !== 'function') return;
            px.getValue('currentUserAccountReference', 2500).then((v) => {
                if (this._stopped) return;
                if (!this.feedProfileEvent(v) && !this.activeProfileId && retryMs <= 30000) {
                    this._retryTimer = setTimeout(() => {
                        this._retryTimer = null;
                        retryMs = Math.min(30000, retryMs * 2);
                        tryReadOnce(px);
                    }, retryMs);
                    if (this._retryTimer && typeof this._retryTimer.unref === 'function') {
                        this._retryTimer.unref();
                    }
                }
            }).catch(() => {});
        };
        try {
            let sessionInst = SESSION_INSTANCE;
            if (typeof signalsApi.loadConfig === 'function') {
                try {
                    const sCfg = signalsApi.loadConfig(SESSION_IFACE);
                    if (sCfg && sCfg.instances && typeof sCfg.instances === 'object') {
                        const sKeys = Object.keys(sCfg.instances);
                        if (sKeys.length) sessionInst = sKeys[0];
                    }
                } catch (e) { /* use default SESSION_INSTANCE */ }
            }
            // Subscribe only to broadcast currentUserOnChange (currentUserAccountReference is getter-only)
            const p = signalsApi.watch(
                SESSION_IFACE,
                sessionInst,
                { currentUserOnChange: (v) => this.feedProfileEvent(v) },
                l
            );
            if (p && typeof p.then === 'function') {
                p.then((sub) => {
                    if (!sub || this._stopped) {
                        if (sub && typeof sub.stop === 'function') sub.stop();
                        return;
                    }
                    this._subs.push(sub);
                    if (sub.proxy) tryReadOnce(sub.proxy);
                }).catch(() => {});
            } else if (p) {
                this._subs.push(p);
                if (p.proxy) tryReadOnce(p.proxy);
            }
        } catch (e) { /* optional */ }
    }

    stop() {
        this._stopped = true;
        this.flushDisk();
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }
        for (let i = 0; i < this._subs.length; i++) {
            try { if (this._subs[i] && typeof this._subs[i].stop === 'function') this._subs[i].stop(); } catch (e) { /* ignore */ }
        }
        this._subs = [];
    }
}

module.exports = {
    DriverProfileStore,
    extractProfileId,
    SESSION_IFACE,
    SESSION_INSTANCE,
};
