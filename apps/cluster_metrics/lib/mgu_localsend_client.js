'use strict';
/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 chyiz
 *
 * mgu_localsend_client.js - Zero-dependency Node 8.16.2 client for mgu-localsend.
 *
 * Embed this single file in any BMW MGU OAP app (open-source or proprietary) to
 * integrate LocalSend wireless file sharing over car Wi-Fi.
 *
 * Strict ES2017 / Node 8 compatible: no optional chaining, no ??, no object spread.
 */
var net = require('net');
var fs = require('fs');
var EventEmitter = require('events');

var DEFAULT_SOCK = process.env.MGU_LOCALSEND_SOCK || '/run/mgu-localsend/localsend.sock';
var DEFAULT_TIMEOUT_MS = 8000;
var DEFAULT_QUICKSEND_TIMEOUT_MS = 120000;
var RECONNECT_MS = 3000;
var MAX_LINE_BUFFER_BYTES = 512 * 1024;

function makeRid(seq) {
    return 'r' + seq + '_' + Date.now().toString(36);
}

function parseSemver(v) {
    var m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
    if (!m) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

/**
 * Compares two X.Y.Z semver strings. Returns -1, 0, or 1.
 * Returns -1 if either input is not a valid semver string.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareSemver(a, b) {
    var pa = parseSemver(a);
    var pb = parseSemver(b);
    if (!pa || !pb) return -1;
    for (var i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
}

/**
 * Returns true when version >= minVersion (or when minVersion is empty).
 * @param {string} version
 * @param {string} minVersion
 * @returns {boolean}
 */
function meetsMinVersion(version, minVersion) {
    if (!minVersion) return true;
    return compareSemver(version, minVersion) >= 0;
}

/**
 * Persistent auto-reconnecting client for interactive send or receive sessions.
 * Call close() when done so the on-demand daemon can idle-exit cleanly.
 */
class LocalSendClient extends EventEmitter {
    /**
     * @param {Object} [opts]
     * @param {string} [opts.socketPath]
     * @param {function(string): Object} [opts.connectFn]
     * @param {boolean} [opts.autoReconnect=true]
     * @param {number} [opts.reconnectMs=3000]
     * @param {number} [opts.timeoutMs=8000]
     */
    constructor(opts) {
        super();
        opts = opts || {};
        this.socketPath = opts.socketPath || DEFAULT_SOCK;
        this.connectFn = typeof opts.connectFn === 'function' ? opts.connectFn : null;
        this.autoReconnect = opts.autoReconnect !== false;
        this.reconnectMs = opts.reconnectMs || RECONNECT_MS;
        this.timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

        this.sock = null;
        this.connected = false;
        this.closed = false;
        this.state = null;
        this.lastError = '';
        this._buf = '';
        this._seq = 0;
        this._lastStateSeq = 0;
        this._pending = Object.create(null);
        this._reconnectTimer = null;
    }

    /** Begins connecting to the daemon Unix socket. */
    start() {
        if (this.closed || this.sock) return;
        this._connect();
    }

    /** Closes the connection and cancels reconnect attempts and pending requests. */
    close() {
        this.closed = true;
        if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        this._rejectAll(new Error('client closed'));
        if (this.sock) {
            try { this.sock.destroy(); } catch (e) {}
            this.sock = null;
        }
        this.connected = false;
    }

    _connect() {
        if (this.closed || this.sock) return;
        var self = this;
        var s;
        try {
            s = this.connectFn ? this.connectFn(this.socketPath) : net.createConnection(this.socketPath);
        } catch (err) {
            this.lastError = (err && (err.code || err.message)) || 'connect error';
            this._scheduleReconnect();
            return;
        }
        this.sock = s;
        this._buf = '';
        this._lastStateSeq = 0;
        if (typeof s.setEncoding === 'function') {
            s.setEncoding('utf8');
        }

        var onConnect = function () {
            if (self.sock !== s) return;
            self.connected = true;
            self.lastError = '';
            self.emit('connected');
            self.request('state').catch(function () {});
        };

        if (s._alreadyConnected) {
            setImmediate(onConnect);
        } else {
            s.on('connect', onConnect);
        }

        s.on('data', function (chunk) {
            if (self.sock !== s) return;
            self._onData(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        });

        s.on('error', function (err) {
            if (self.sock !== s) return;
            self.lastError = (err && (err.code || err.message)) || 'socket error';
            self.emit('socketError', err);
        });

        s.on('close', function () {
            if (self.sock !== s) return;
            var wasConnected = self.connected;
            self.sock = null;
            self.connected = false;
            self._buf = '';
            self._rejectAll(new Error(self.lastError || 'connection closed'));
            if (wasConnected) {
                self.emit('disconnected');
            }
            self._scheduleReconnect();
        });
    }

    _scheduleReconnect() {
        if (this.closed || !this.autoReconnect || this._reconnectTimer) return;
        var self = this;
        this._reconnectTimer = setTimeout(function () {
            self._reconnectTimer = null;
            self._connect();
        }, this.reconnectMs);
        if (this._reconnectTimer.unref) {
            this._reconnectTimer.unref();
        }
    }

    _applyState(state, msgSeq) {
        if (!state || typeof state !== 'object') return;
        var seq = (typeof state.seq === 'number' && state.seq > 0)
            ? state.seq
            : ((typeof msgSeq === 'number' && msgSeq > 0) ? msgSeq : 0);
        if (seq > 0) {
            if (seq <= this._lastStateSeq) {
                return;
            }
            this._lastStateSeq = seq;
        }
        this.state = state;
        this.emit('state', this.state);
    }

    _onData(chunk) {
        this._buf += chunk;
        if (this._buf.length > MAX_LINE_BUFFER_BYTES) {
            this._buf = '';
            this.lastError = 'protocol_error';
            var protoErr = new Error('IPC frame exceeded buffer limit');
            protoErr.code = 'protocol_error';
            this.emit('socketError', protoErr);
            if (this.sock) {
                try { this.sock.destroy(); } catch (e) {}
            }
            return;
        }
        var nl;
        while ((nl = this._buf.indexOf('\n')) >= 0) {
            var line = this._buf.slice(0, nl).trim();
            this._buf = this._buf.slice(nl + 1);
            if (!line) continue;
            var msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                continue;
            }
            this._handleMessage(msg);
        }
    }

    _handleMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'reply' && msg.rid && this._pending[msg.rid]) {
            var entry = this._pending[msg.rid];
            delete this._pending[msg.rid];
            clearTimeout(entry.timer);
            if (msg.state) {
                this._applyState(msg.state, msg.seq);
            }
            if (msg.ok) {
                entry.resolve(msg);
            } else {
                var err = new Error(msg.error || 'request failed');
                err.status = msg.status || 0;
                err.code = msg.code || msg.errorCode || '';
                entry.reject(err);
            }
            return;
        }
        if (msg.type === 'state' && msg.state) {
            this._applyState(msg.state, msg.seq);
            return;
        }
        if (msg.type === 'transfer_done') {
            this.emit('transfer_done', msg);
            return;
        }
        if (msg.type === 'receive_revoked') {
            this.emit('receive_revoked', msg);
        }
    }

    _rejectAll(err) {
        var keys = Object.keys(this._pending);
        for (var i = 0; i < keys.length; i++) {
            var entry = this._pending[keys[i]];
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this._pending = Object.create(null);
    }

    /**
     * Sends one NDJSON RPC request and resolves with the matching reply message.
     * @param {string} op
     * @param {Object} [params]
     * @param {number} [timeoutMs]
     * @returns {Promise<Object>}
     */
    request(op, params, timeoutMs) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (self.closed) {
                reject(new Error('client is closed'));
                return;
            }
            if (!self.sock || !self.connected) {
                var notRunningErr = new Error('LocalSend service is not running');
                notRunningErr.code = 'service_unavailable';
                reject(notRunningErr);
                return;
            }
            self._seq += 1;
            var rid = makeRid(self._seq);
            var payload = Object.assign({}, params || {}, { op: op, rid: rid });
            var timer = setTimeout(function () {
                if (self._pending[rid]) {
                    delete self._pending[rid];
                    var toErr = new Error('request timed out');
                    toErr.code = 'timeout';
                    reject(toErr);
                }
            }, timeoutMs || self.timeoutMs);
            if (timer.unref) timer.unref();

            self._pending[rid] = { resolve: resolve, reject: reject, timer: timer };
            try {
                self.sock.write(JSON.stringify(payload) + '\n');
            } catch (err) {
                clearTimeout(timer);
                delete self._pending[rid];
                reject(err);
            }
        });
    }

    // --- Discovery & Outbound Send ---

    /** Health check returning daemon version, apiVersion, capabilities, and projected state. */
    ping() { return this.request('ping'); }

    /** Fetches a fresh projected state snapshot for this client. */
    getState() { return this.request('state'); }

    /** Acquires or renews a discovery-only lease for this client. */
    startDiscovery(durationSec) {
        var p = {};
        if (durationSec) p.durationSec = durationSec;
        return this.request('start_discovery', p);
    }

    /** Releases this client's discovery lease. */
    stopDiscovery() { return this.request('stop_discovery'); }

    /** Triggers an immediate multicast announcement and ARP neighbor probe. */
    refreshPeers() { return this.request('refresh_peers'); }

    /**
     * Starts an outbound single-file transfer to a discovered HTTPS peer.
     * Resolves when the transfer is armed (response includes transferId); listen for
     * 'transfer_done' to observe completion.
     */
    sendFile(peerId, filePath, meta) {
        meta = meta || {};
        return this.request('send_file', {
            peerId: peerId || '',
            path: filePath,
            title: meta.title || '',
            mimeType: meta.mimeType || ''
        });
    }

    /**
     * Starts an outbound multi-file transfer to a discovered HTTPS peer.
     * Resolves when the transfer is armed (response includes transferId).
     */
    sendMultipleFiles(peerId, files) {
        var list = Array.isArray(files) ? files.map(function (f) {
            if (typeof f === 'string') return { path: f, title: '', mimeType: '' };
            return {
                path: (f && f.path) || '',
                title: (f && f.title) || '',
                mimeType: (f && f.mimeType) || ''
            };
        }) : [];
        return this.request('send_multiple_files', {
            peerId: peerId || '',
            files: list
        });
    }

    /** Cancels this client's active outbound/inbound transfer or pending incoming prompt. */
    cancelTransfer() { return this.request('cancel_transfer'); }

    // --- Exclusive Per-App Receive ---

    /**
     * Acquires the exclusive Receive Lease for this client.
     * Rejects with err.status === 409 (err.code === 'busy') if another app has an active
     * transfer or unanswered incoming prompt.
     */
    startReceive(opts) {
        opts = opts || {};
        var p = {};
        if (opts.durationSec) p.durationSec = opts.durationSec;
        if (opts.destSubdir) p.destSubdir = opts.destSubdir;
        if (opts.appName) p.appName = opts.appName;
        if (Array.isArray(opts.acceptExtensions) && opts.acceptExtensions.length) {
            p.acceptExtensions = opts.acceptExtensions;
        }
        if (opts.maxFileBytes) p.maxFileBytes = opts.maxFileBytes;
        if (opts.maxFiles) p.maxFiles = opts.maxFiles;
        if (typeof opts.allowAutoAccept === 'boolean') {
            p.allowAutoAccept = opts.allowAutoAccept;
        }
        return this.request('start_receive', p);
    }

    /** Stops this client's Receive Lease (pass { ifIdle: true } to drain an active transfer). */
    stopReceive(opts) {
        opts = opts || {};
        return this.request('stop_receive', { ifIdle: !!opts.ifIdle });
    }

    /**
     * Accepts or declines a pending incoming transfer owned by this client.
     * Pass opts.trust = false for Accept Once, or opts.trust = true for Accept & Trust.
     */
    respondIncoming(transferId, accept, opts) {
        var p = {
            transferId: transferId || '',
            accept: !!accept
        };
        if (opts && typeof opts.trust === 'boolean') {
            p.trust = opts.trust;
        }
        return this.request('respond_incoming', p);
    }

    // --- Car Identity & Per-App Trust ---

    /** Sets the car's global LocalSend display alias (rate-limited by daemon). */
    setAlias(alias) { return this.request('set_alias', { alias: String(alias || '') }); }

    /** Generates a new random two-word car display alias. */
    newRandomName() { return this.request('new_random_name'); }

    /** Enables or disables auto-accept of previously trusted senders for this app only. */
    setAutoAccept(enabled) { return this.request('set_auto_accept', { autoAcceptTrusted: !!enabled }); }

    /** Removes a trusted device fingerprint (or '*' for all) from this app's trust list. */
    forgetTrusted(fingerprint) { return this.request('forget_trusted', { fingerprint: fingerprint }); }

    // --- Session Diagnostics (restricted by daemon SO_PEERCRED to standalone localsend app) ---
    debugStatus() { return this.request('debug_status'); }
    debugForceReset() { return this.request('debug_force_reset'); }
    setDebugLog(enabled) { return this.request('set_debug_log', { debugLog: !!enabled }); }
    getDebugLog() { return this.request('debug_get_log'); }
}

/**
 * One-shot helper for apps: opens a transient connection, runs a single request,
 * and closes immediately so mgu-localsend can idle-exit.
 * @param {string} op
 * @param {Object} [params]
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
function oneShot(op, params, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || 5000;
    return new Promise(function (resolve, reject) {
        var client = new LocalSendClient({
            socketPath: opts.socketPath || DEFAULT_SOCK,
            connectFn: opts.connectFn,
            autoReconnect: false,
            timeoutMs: timeoutMs
        });
        var settled = false;
        function finish(err, val) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            client.close();
            if (err) reject(err);
            else resolve(val);
        }
        var timer = setTimeout(function () {
            var toErr = new Error('LocalSend service timed out');
            toErr.code = 'timeout';
            finish(toErr);
        }, timeoutMs);
        if (timer.unref) timer.unref();

        client.on('socketError', function (err) {
            finish(err);
        });
        client.on('connected', function () {
            client.request(op, params, timeoutMs).then(function (resp) {
                finish(null, resp);
            }).catch(function (err) {
                finish(err);
            });
        });
        client.start();
    });
}

/**
 * Probes mgu-localsend availability and checks its reported version and apiVersion
 * against optional opts.minVersion and opts.minApi. Never throws.
 * @param {Object} [opts]
 * @returns {Promise<{available: boolean, version: string, apiVersion: number, capabilities: string[], compatible: boolean}>}
 */
function probeService(opts) {
    opts = opts || {};
    var minVersion = opts.minVersion || '';
    var minApi = typeof opts.minApi === 'number' ? opts.minApi : 0;
    var sockPath = opts.socketPath || DEFAULT_SOCK;
    if (!opts.connectFn) {
        try {
            if (!fs.existsSync(sockPath)) {
                return Promise.resolve({
                    available: false,
                    version: '',
                    apiVersion: 0,
                    capabilities: [],
                    compatible: false
                });
            }
        } catch (e) {
            return Promise.resolve({
                available: false,
                version: '',
                apiVersion: 0,
                capabilities: [],
                compatible: false
            });
        }
    }
    return oneShot('ping', {}, Object.assign({}, opts, { timeoutMs: opts.timeoutMs || 1500 }))
        .then(function (resp) {
            if (!resp || !resp.ok) {
                return { available: false, version: '', apiVersion: 0, capabilities: [], compatible: false };
            }
            var ver = String(resp.version || (resp.state && resp.state.version) || '');
            var apiVer = Number(resp.apiVersion || (resp.state && resp.state.apiVersion) || 0);
            var caps = Array.isArray(resp.capabilities)
                ? resp.capabilities.slice()
                : (resp.state && Array.isArray(resp.state.capabilities) ? resp.state.capabilities.slice() : []);
            var verOK = meetsMinVersion(ver, minVersion);
            var apiOK = !minApi || apiVer >= minApi;
            return {
                available: true,
                version: ver,
                apiVersion: apiVer,
                capabilities: caps,
                compatible: !!(verOK && apiOK)
            };
        })
        .catch(function () {
            return { available: false, version: '', apiVersion: 0, capabilities: [], compatible: false };
        });
}

/**
 * Checks whether mgu-localsend is installed, responsive, and satisfies optional opts.minVersion / opts.minApi.
 * Never throws; resolves to boolean.
 */
function isAvailable(opts) {
    return probeService(opts).then(function (info) {
        return !!(info.available && info.compatible);
    });
}

/**
 * Keeps a transient IPC connection open until the armed outbound transfer emits its matching
 * transfer_done event (preventing premature abort on disconnect). On timeout, sends cancel_transfer
 * before closing.
 */
function runQuickSend(op, params, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || DEFAULT_QUICKSEND_TIMEOUT_MS;
    var dispatchTimeoutMs = Math.min(timeoutMs, opts.dispatchTimeoutMs || DEFAULT_TIMEOUT_MS);
    return new Promise(function (resolve, reject) {
        var client = new LocalSendClient({
            socketPath: opts.socketPath || DEFAULT_SOCK,
            connectFn: opts.connectFn,
            autoReconnect: false,
            timeoutMs: dispatchTimeoutMs
        });
        var settled = false;
        var expectedTransferId = '';
        var armed = false;
        var bufferedDone = [];

        function finish(err, val) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            client.close();
            if (err) reject(err);
            else resolve(val);
        }

        function handleTransferDone(ev) {
            if (!ev || settled) return;
            var evId = (ev.transfer && ev.transfer.transferId) || '';
            if (expectedTransferId && evId && evId !== expectedTransferId) {
                return;
            }
            if (ev.ok) {
                finish(null, ev);
            } else {
                var err = new Error(ev.error || (ev.transfer && ev.transfer.error) || 'Transfer failed');
                err.code = ev.errorCode || ev.code || (ev.transfer && ev.transfer.errorCode) || '';
                err.transfer = ev.transfer || null;
                err.files = ev.files || null;
                finish(err);
            }
        }

        var timer = setTimeout(function () {
            if (settled) return;
            var toErr = new Error('Transfer timed out');
            toErr.code = 'timeout';
            if (armed && client.connected) {
                client.cancelTransfer().catch(function () {}).then(function () {
                    finish(toErr);
                });
            } else {
                finish(toErr);
            }
        }, timeoutMs);

        client.on('transfer_done', function (ev) {
            if (!armed) {
                bufferedDone.push(ev);
                return;
            }
            handleTransferDone(ev);
        });

        client.on('socketError', function (err) {
            finish(err);
        });

        client.on('disconnected', function () {
            if (!settled) {
                var dcErr = new Error(client.lastError || 'LocalSend connection closed before transfer completed');
                dcErr.code = 'disconnected';
                finish(dcErr);
            }
        });

        client.on('connected', function () {
            client.request(op, params, dispatchTimeoutMs).then(function (resp) {
                armed = true;
                expectedTransferId = (resp && (resp.transferId || (resp.state && resp.state.activeTransfer && resp.state.activeTransfer.transferId))) || '';
                for (var i = 0; i < bufferedDone.length; i++) {
                    handleTransferDone(bufferedDone[i]);
                    if (settled) return;
                }
                bufferedDone = [];
            }).catch(function (err) {
                finish(err);
            });
        });

        client.start();
    });
}

/**
 * Sends one file to meta.peerId and resolves once the transfer finishes (or rejects on error/timeout).
 * @param {string} filePath
 * @param {Object} meta - { peerId, title?, mimeType? }
 * @param {Object} [opts] - { timeoutMs?, socketPath?, connectFn? }
 * @returns {Promise<Object>} transfer_done event
 */
function quickSend(filePath, meta, opts) {
    meta = meta || {};
    return runQuickSend('send_file', {
        peerId: meta.peerId || '',
        path: filePath,
        title: meta.title || '',
        mimeType: meta.mimeType || ''
    }, opts);
}

/**
 * Sends multiple files to meta.peerId and resolves once the batch finishes (or rejects on error/timeout).
 * @param {Array<string|{path:string,title?:string,mimeType?:string}>} files
 * @param {Object} meta - { peerId }
 * @param {Object} [opts] - { timeoutMs?, socketPath?, connectFn? }
 * @returns {Promise<Object>} transfer_done event
 */
function quickSendMultiple(files, meta, opts) {
    meta = meta || {};
    var list = Array.isArray(files) ? files.map(function (f) {
        if (typeof f === 'string') return { path: f, title: '', mimeType: '' };
        return {
            path: (f && f.path) || '',
            title: (f && f.title) || '',
            mimeType: (f && f.mimeType) || ''
        };
    }) : [];
    return runQuickSend('send_multiple_files', {
        peerId: meta.peerId || '',
        files: list
    }, opts);
}

module.exports = {
    DEFAULT_SOCK: DEFAULT_SOCK,
    LocalSendClient: LocalSendClient,
    compareSemver: compareSemver,
    meetsMinVersion: meetsMinVersion,
    oneShot: oneShot,
    probeService: probeService,
    isAvailable: isAvailable,
    quickSend: quickSend,
    quickSendMultiple: quickSendMultiple
};
