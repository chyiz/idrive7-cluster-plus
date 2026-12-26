'use strict';
/**
 * daemon_client.js - On-demand NDJSON Unix socket client for cluster-plusd (API v1).
 *
 * Connects ONLY while the Cluster+ Settings / Diagnostics UI is open/visible.
 * On hide/close, sends `subscribe_ui { mode: "off" }` and closes the socket immediately
 * so zero background sockets, timers, or IPC pushes run while the UI is closed.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread, zero deps.
 */

const net = require('net');
const EventEmitter = require('events');

const DEFAULT_CONTROL_SOCK = process.env.CLUSTER_PLUSD_SOCK || '/run/cluster-plus/control.sock';
const DEFAULT_TIMEOUT_MS = 5000;
const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 5000;
const MAX_LINE_BUFFER_BYTES = 256 * 1024;
const VALID_UI_MODES = { hub: true, diag: true, cal: true, off: true };

function makeRid(seq) {
    return 'cm' + seq + '_' + Date.now().toString(36);
}

class DaemonClient extends EventEmitter {
    /**
     * @param {Object} [opts]
     * @param {string} [opts.socketPath]
     * @param {function(string): Object} [opts.connectFn]
     * @param {string} [opts.clientVersion]
     * @param {Object} [opts.log]
     * @param {number} [opts.timeoutMs]
     * @param {number} [opts.initialReconnectMs]
     * @param {number} [opts.maxReconnectMs]
     */
    constructor(opts) {
        super();
        const o = opts || {};
        this.socketPath = o.socketPath || DEFAULT_CONTROL_SOCK;
        this.connectFn = typeof o.connectFn === 'function' ? o.connectFn : null;
        this.clientVersion = String(o.clientVersion || '0.0.0');
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
        this.timeoutMs = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
        this.initialReconnectMs = typeof o.initialReconnectMs === 'number' && o.initialReconnectMs > 0
            ? o.initialReconnectMs
            : INITIAL_RECONNECT_MS;
        this.maxReconnectMs = typeof o.maxReconnectMs === 'number' && o.maxReconnectMs >= this.initialReconnectMs
            ? o.maxReconnectMs
            : MAX_RECONNECT_MS;

        this.sock = null;
        this.connected = false;
        this.ready = false;
        this.status = 'idle'; // 'idle' | 'connecting' | 'connected' | 'unavailable'
        this.uiMode = 'off';
        this.lastError = '';

        this.helloInfo = null;
        this.snapshot = null;
        this.settings = null;
        this.driverProfile = null;
        this.cal = null;
        this.alertPreview = null;

        this._active = false;
        this._buf = '';
        this._seq = 0;
        this._lastSnapshotSeq = 0;
        this._pending = Object.create(null);
        this._reconnectTimer = null;
        this._reconnectDelayMs = this.initialReconnectMs;
        this._connectGen = 0;
        this._errLogged = false;
    }

    isOpen() {
        return this._active;
    }

    isConnected() {
        return Boolean(this.connected && this.ready);
    }

    _setStatus(next) {
        if (this.status === next) return;
        this.status = next;
        this.emit('status', next);
    }

    /**
     * Opens the IPC session while the UI is visible and subscribes to `mode` ('hub'|'diag'|'cal').
     */
    open(mode) {
        const targetMode = (mode && VALID_UI_MODES[mode] && mode !== 'off') ? mode : 'hub';
        this._active = true;
        const modeChanged = this.uiMode !== targetMode;
        this.uiMode = targetMode;

        if (this.sock && this.connected && this.ready) {
            if (modeChanged) {
                this.subscribeUi(targetMode).catch(() => {});
            }
            return;
        }
        if (this.sock) {
            return;
        }
        this._clearReconnectTimer();
        this._reconnectDelayMs = this.initialReconnectMs;
        this._setStatus('connecting');
        this._connect();
    }

    /**
     * Updates the active subscription mode ('hub' | 'diag' | 'cal') while open.
     */
    setUiMode(mode) {
        const targetMode = (mode && VALID_UI_MODES[mode]) ? mode : 'hub';
        if (targetMode === 'off') {
            this.disconnect();
            return Promise.resolve({ ok: true, mode: 'off' });
        }
        if (!this._active) {
            this.open(targetMode);
            return Promise.resolve({ ok: true, mode: targetMode });
        }
        if (this.uiMode === targetMode && this.connected && this.ready) {
            return Promise.resolve({ ok: true, mode: targetMode });
        }
        this.uiMode = targetMode;
        if (this.connected && this.ready) {
            return this.subscribeUi(targetMode);
        }
        return Promise.resolve({ ok: false, mode: targetMode });
    }

    /**
     * Immediately triggers a fresh connection attempt when currently unavailable.
     */
    retryNow() {
        if (!this._active) return;
        if (this.sock && this.connected && this.ready) {
            this.subscribeUi(this.uiMode).catch(() => {});
            return;
        }
        this._clearReconnectTimer();
        this._destroySocketOnly();
        this._reconnectDelayMs = this.initialReconnectMs;
        this._setStatus('connecting');
        this._connect();
    }

    /**
     * Unsubscribes cleanly and closes the socket when the UI hides/closes.
     * Guarantees zero open sockets and zero active timers when UI is not visible.
     */
    disconnect(immediate) {
        this._active = false;
        this.uiMode = 'off';
        this._connectGen++;
        this._clearReconnectTimer();

        const s = this.sock;
        const wasWritable = Boolean(s && this.connected);
        this.sock = null;
        this.connected = false;
        this.ready = false;
        this._buf = '';
        this._lastSnapshotSeq = 0;

        const closeErr = new Error('client disconnected');
        closeErr.code = 'disconnected';
        this._rejectAll(closeErr);

        if (s) {
            if (wasWritable && !immediate) {
                try {
                    this._seq += 1;
                    s.write(JSON.stringify({ op: 'subscribe_ui', rid: makeRid(this._seq), mode: 'off' }) + '\n');
                } catch (e) { /* best-effort */ }
                try {
                    if (typeof s.end === 'function') s.end();
                } catch (e) { /* ignore */ }
                const killTimer = setTimeout(() => {
                    try { s.destroy(); } catch (e) { /* ignore */ }
                }, 120);
                if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
            } else {
                try { s.destroy(); } catch (e) { /* ignore */ }
            }
        }
        this._setStatus('idle');
    }

    close() {
        this.disconnect(true);
    }

    _clearReconnectTimer() {
        if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
    }

    _destroySocketOnly() {
        const s = this.sock;
        this.sock = null;
        this.connected = false;
        this.ready = false;
        this._buf = '';
        if (s) {
            try { s.destroy(); } catch (e) { /* ignore */ }
        }
    }

    _connect() {
        if (!this._active || this.sock) return;
        const gen = ++this._connectGen;
        let s;
        try {
            s = this.connectFn ? this.connectFn(this.socketPath) : net.createConnection(this.socketPath);
        } catch (err) {
            this._handleConnectFailure(err);
            return;
        }
        this.sock = s;
        this._buf = '';
        this._lastSnapshotSeq = 0;
        if (typeof s.setEncoding === 'function') {
            s.setEncoding('utf8');
        }

        const onConnect = () => {
            if (this.sock !== s || gen !== this._connectGen || !this._active) return;
            this.connected = true;
            this.lastError = '';
            this._errLogged = false;
            this._reconnectDelayMs = this.initialReconnectMs;
            this._handshake(gen);
        };

        if (s._alreadyConnected) {
            setImmediate(onConnect);
        } else {
            s.on('connect', onConnect);
        }

        s.on('data', (chunk) => {
            if (this.sock !== s || gen !== this._connectGen) return;
            this._onData(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        });

        s.on('error', (err) => {
            if (this.sock !== s || gen !== this._connectGen) return;
            this.lastError = (err && (err.code || err.message)) || 'socket_error';
            if (!this._errLogged && this.log && typeof this.log.warn === 'function') {
                this._errLogged = true;
                this.log.warn('daemon_client: socket error: ' + this.lastError);
            }
            this.emit('socketError', err);
        });

        s.on('close', () => {
            if (this.sock !== s || gen !== this._connectGen) return;
            const wasReady = this.ready;
            this.sock = null;
            this.connected = false;
            this.ready = false;
            this._buf = '';
            const dcErr = new Error(this.lastError || 'connection closed');
            dcErr.code = 'service_unavailable';
            this._rejectAll(dcErr);
            if (wasReady) {
                this.emit('disconnected');
            }
            if (this._active) {
                this._setStatus('unavailable');
                this._scheduleReconnect();
            } else {
                this._setStatus('idle');
            }
        });
    }

    _handleConnectFailure(err) {
        this.lastError = (err && (err.code || err.message)) || 'connect_error';
        if (!this._errLogged && this.log && typeof this.log.warn === 'function') {
            this._errLogged = true;
            this.log.warn('daemon_client: connect failed: ' + this.lastError);
        }
        if (this._active) {
            this._setStatus('unavailable');
            this._scheduleReconnect();
        }
    }

    _handshake(gen) {
        this.hello().then((reply) => {
            if (gen !== this._connectGen || !this._active || !this.connected) return null;
            this.ready = true;
            this._applyHello(reply);
            this._setStatus('connected');
            this.emit('connected', reply);
            const subMode = (this.uiMode && this.uiMode !== 'off') ? this.uiMode : 'hub';
            return this.subscribeUi(subMode);
        }).catch((err) => {
            if (gen !== this._connectGen || !this._active) return;
            this.lastError = (err && (err.code || err.message)) || 'handshake_failed';
            if (this.log && typeof this.log.warn === 'function') {
                this.log.warn('daemon_client: handshake failed: ' + this.lastError);
            }
            this._destroySocketOnly();
            this._setStatus('unavailable');
            this._scheduleReconnect();
        });
    }

    _scheduleReconnect() {
        if (!this._active || this._reconnectTimer) return;
        const delay = this._reconnectDelayMs;
        this._reconnectDelayMs = Math.min(this.maxReconnectMs, Math.round(this._reconnectDelayMs * 2));
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            if (this._active) {
                this._connect();
            }
        }, delay);
        if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') {
            this._reconnectTimer.unref();
        }
    }

    _onData(chunk) {
        this._buf += chunk;
        if (this._buf.length > MAX_LINE_BUFFER_BYTES) {
            this._buf = '';
            this.lastError = 'protocol_error';
            if (this.log && typeof this.log.warn === 'function') {
                this.log.warn('daemon_client: line buffer overflow; resetting connection');
            }
            if (this.sock) {
                try { this.sock.destroy(); } catch (e) { /* ignore */ }
            }
            return;
        }
        let nl;
        while ((nl = this._buf.indexOf('\n')) >= 0) {
            const line = this._buf.slice(0, nl).trim();
            this._buf = this._buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                continue;
            }
            this._handleMessage(msg);
        }
    }

    _applyHello(reply) {
        if (!reply || typeof reply !== 'object') return;
        this.helloInfo = {
            api: reply.api || 1,
            version: String(reply.version || ''),
            vehicleType: reply.vehicleType || 'phev',
            detectedVehicleType: reply.detectedVehicleType || null,
            chassis: reply.chassis || null,
            manualGearbox: Boolean(reply.manualGearbox),
            hudAvailable: reply.hudAvailable !== false,
            detectedHasHud: reply.detectedHasHud !== undefined ? reply.detectedHasHud : null,
            displayLanguage: reply.displayLanguage || null,
            capabilities: Array.isArray(reply.capabilities) ? reply.capabilities.slice() : [],
        };
        if (reply.driverProfile && typeof reply.driverProfile === 'object') {
            this.driverProfile = reply.driverProfile;
        }
        if (reply.settings && typeof reply.settings === 'object') {
            this.settings = Object.assign({}, reply.settings);
            this.emit('settings', this.settings, this.driverProfile);
        }
        this.emit('hello', this.helloInfo);
    }

    _applySnapshot(snap) {
        if (!snap || typeof snap !== 'object') return;
        const seq = typeof snap.seq === 'number' ? snap.seq : 0;
        if (seq > 0) {
            if (seq < this._lastSnapshotSeq) return;
            this._lastSnapshotSeq = seq;
        }
        if (snap.settings && typeof snap.settings === 'object') {
            this.settings = Object.assign({}, snap.settings);
            this.emit('settings', this.settings, snap.driverProfile || this.driverProfile);
        }
        if (snap.driverProfile && typeof snap.driverProfile === 'object') {
            this.driverProfile = snap.driverProfile;
        }
        if (snap.cal && typeof snap.cal === 'object') {
            this.cal = snap.cal;
        }
        if (snap.alertPreview && typeof snap.alertPreview === 'object') {
            this.alertPreview = snap.alertPreview;
        }
        this.snapshot = snap;
        this.emit('snapshot', snap);
    }

    _handleMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'reply' && msg.rid && this._pending[msg.rid]) {
            const entry = this._pending[msg.rid];
            delete this._pending[msg.rid];
            clearTimeout(entry.timer);
            if (msg.ok) {
                if (msg.settings && typeof msg.settings === 'object') {
                    this.settings = Object.assign({}, msg.settings);
                    if (msg.driverProfile && typeof msg.driverProfile === 'object') {
                        this.driverProfile = msg.driverProfile;
                    }
                    this.emit('settings', this.settings, this.driverProfile);
                } else if (msg.driverProfile && typeof msg.driverProfile === 'object') {
                    this.driverProfile = msg.driverProfile;
                }
                if (msg.cal && typeof msg.cal === 'object') {
                    this.cal = msg.cal;
                }
                if (msg.alertPreview && typeof msg.alertPreview === 'object') {
                    this.alertPreview = msg.alertPreview;
                }
                if (msg.snapshot && typeof msg.snapshot === 'object') {
                    this._applySnapshot(msg.snapshot);
                }
                entry.resolve(msg);
            } else {
                const err = new Error(msg.error || 'request failed');
                err.code = msg.code || 'internal_error';
                entry.reject(err);
            }
            return;
        }
        if (msg.type === 'snapshot') {
            this._applySnapshot(msg);
        }
    }

    _rejectAll(err) {
        const keys = Object.keys(this._pending);
        for (let i = 0; i < keys.length; i++) {
            const entry = this._pending[keys[i]];
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this._pending = Object.create(null);
    }

    request(op, params, timeoutMs) {
        return new Promise((resolve, reject) => {
            if (!this.sock || !this.connected) {
                const err = new Error('Cluster+ background service is not running');
                err.code = 'service_unavailable';
                reject(err);
                return;
            }
            this._seq += 1;
            const rid = makeRid(this._seq);
            const payload = Object.assign({}, params || {}, { op, rid });
            const timer = setTimeout(() => {
                if (this._pending[rid]) {
                    delete this._pending[rid];
                    const toErr = new Error('request timed out');
                    toErr.code = 'timeout';
                    reject(toErr);
                }
            }, timeoutMs || this.timeoutMs);
            if (timer && typeof timer.unref === 'function') timer.unref();

            this._pending[rid] = { resolve, reject, timer };
            try {
                this.sock.write(JSON.stringify(payload) + '\n');
            } catch (err) {
                clearTimeout(timer);
                delete this._pending[rid];
                reject(err);
            }
        });
    }

    // ---- IPC v1 Commands ----

    hello() {
        return this.request('hello', {
            client: 'cluster_metrics',
            clientVersion: this.clientVersion,
        });
    }

    setSetting(key, value) {
        return this.request('set_setting', { key, value });
    }

    setSettings(values) {
        return this.request('set_settings', { values: values || {} });
    }

    resetWidgetOrder() {
        return this.request('reset_widget_order');
    }

    backdropCal(params) {
        return this.request('backdrop_cal', params || { action: 'get' });
    }

    setAlertPreview(key) {
        return this.request('set_alert_preview', { key: key || null });
    }

    triggerUdsRead() {
        return this.request('trigger_uds_read');
    }

    startProbe30s(durationSec) {
        const p = {};
        if (typeof durationSec === 'number' && isFinite(durationSec)) {
            p.durationSec = Math.round(durationSec);
        }
        return this.request('start_probe_30s', p);
    }

    subscribeUi(mode) {
        const target = (mode && VALID_UI_MODES[mode]) ? mode : 'hub';
        return this.request('subscribe_ui', { mode: target });
    }

    getLogs() {
        return this.request('get_logs');
    }

    clearPositionGuide() {
        return this.request('clear_position_guide');
    }
}

module.exports = {
    DEFAULT_CONTROL_SOCK,
    DaemonClient,
};
