'use strict';
/**
 * log_exporter.js - Optional LocalSend wireless log exporter with SSH path fallback.
 *
 * Uses the zero-dependency MIT client (lib/mgu_localsend_client.js) to talk to the
 * optional mgu-localsend daemon (/run/mgu-localsend/localsend.sock) when installed.
 * Never makes LocalSend a hard dependency: if the service is absent or unavailable,
 * exposes the exact on-unit log file paths so users can copy them over SSH.
 *
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */
const fs = require('fs');
const path = require('path');
const defaultLocalSend = require('./lib/mgu_localsend_client');

const LOG_CANDIDATES = [
    'cluster_plus.log',
    'cluster_plus.log.1',
    'cluster_metrics.log',
    'cluster_metrics.log.1',
    'hud-alerts.jsonl',
    'brake-probe.log',
];

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function collectLogFiles(dataDir) {
    const dir = dataDir ? String(dataDir) : '';
    const defaultName = 'cluster_plus.log';
    const primaryPath = dir ? path.join(dir, defaultName) : defaultName;
    const files = [];
    let totalBytes = 0;
    if (dir) {
        for (let i = 0; i < LOG_CANDIDATES.length; i++) {
            const name = LOG_CANDIDATES[i];
            const fullPath = path.join(dir, name);
            try {
                const st = fs.statSync(fullPath);
                if (st && st.isFile() && st.size > 0) {
                    files.push({
                        name,
                        path: fullPath,
                        size: st.size,
                        mimeType: 'text/plain',
                    });
                    totalBytes += st.size;
                }
            } catch (e) { /* file not present */ }
        }
    }
    return {
        dataDir: dir,
        primaryPath: files.length > 0 ? files[0].path : primaryPath,
        files,
        totalBytes,
    };
}

function normalizeRemoteLogs(info, fallbackDir) {
    if (!info || typeof info !== 'object') return collectLogFiles(fallbackDir);
    const dataDir = typeof info.dataDir === 'string' ? info.dataDir : String(fallbackDir || '');
    const rawFiles = Array.isArray(info.files) ? info.files : [];
    const files = [];
    let totalBytes = 0;
    for (let i = 0; i < rawFiles.length; i++) {
        const f = rawFiles[i];
        if (!f || typeof f !== 'object' || !f.path) continue;
        const size = Number(f.size) || 0;
        files.push({
            name: String(f.name || path.basename(String(f.path))),
            path: String(f.path),
            size,
            mimeType: String(f.mimeType || 'text/plain'),
        });
        totalBytes += size;
    }
    const primaryPath = typeof info.primaryPath === 'string' && info.primaryPath
        ? info.primaryPath
        : (files.length > 0 ? files[0].path : (dataDir ? path.join(dataDir, 'cluster_plus.log') : 'cluster_plus.log'));
    return {
        dataDir,
        primaryPath,
        files,
        totalBytes: typeof info.totalBytes === 'number' && info.totalBytes >= totalBytes ? info.totalBytes : totalBytes,
    };
}

function friendlyLocalSendError(errOrCode, lang, trFn) {
    const t = typeof trFn === 'function' ? trFn : (l, k, def) => def;
    const raw = typeof errOrCode === 'string'
        ? errOrCode
        : ((errOrCode && (errOrCode.code || errOrCode.errorCode)) || '');
    const code = String(raw || '').toLowerCase();
    if (code === 'no_logs') {
        return t(lang, 'cid.log.errNoLogs', 'No log files have been recorded yet.');
    }
    if (code === 'network_unavailable') {
        return t(lang, 'cid.log.errNetwork', 'Car Wi-Fi is not active. Connect your device to car Wi-Fi and retry.');
    }
    if (code === 'peer_declined') {
        return t(lang, 'cid.log.errDeclined', 'Transfer was declined on the receiving device.');
    }
    if (code === 'peer_busy') {
        return t(lang, 'cid.log.errPeerBusy', 'The receiving device is busy with another transfer.');
    }
    if (code === 'pin_required') {
        return t(lang, 'cid.log.errPin', 'Disable PIN requirement in LocalSend on the receiving device and retry.');
    }
    if (code === 'peer_unavailable' || code === 'peer_unreachable') {
        return t(lang, 'cid.log.errUnreachable', 'Could not reach that device. Refresh devices and try again.');
    }
    if (code === 'busy') {
        return t(lang, 'cid.log.errBusy', 'Another LocalSend transfer is already in progress.');
    }
    if (code === 'timeout') {
        return t(lang, 'cid.log.errTimeout', 'Transfer timed out. Keep LocalSend open on your device and retry.');
    }
    if (code === 'checksum_mismatch' || code === 'tls_mismatch') {
        return t(lang, 'cid.log.errVerify', 'Transfer verification failed. Refresh devices and try again.');
    }
    if (code === 'disk_full') {
        return t(lang, 'cid.log.errDisk', 'Not enough storage space available on the receiving device.');
    }
    if (code === 'service_unavailable' || code === 'disconnected') {
        return t(lang, 'cid.log.errUnavailable', 'LocalSend became unavailable. Check that LocalSend is running or use SSH.');
    }
    return t(lang, 'cid.log.errGeneric', 'Could not send logs. Make sure LocalSend is open on your device and try again.');
}

class LogExporter {
    constructor(opts) {
        const o = opts || {};
        this.dataDir = o.dataDir || '';
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {} };
        this.localsend = o.localsend !== undefined ? o.localsend : defaultLocalSend;
        this.socketPath = o.socketPath || undefined;
        this.connectFn = typeof o.connectFn === 'function' ? o.connectFn : undefined;
        this.fetchLogInfo = typeof o.fetchLogInfo === 'function' ? o.fetchLogInfo : null;
        this.onChange = typeof o.onChange === 'function' ? o.onChange : null;

        this._gen = 0;
        this._client = null;
        this._remoteLogs = null;
        this._state = this._makeInitialState();
    }

    _makeInitialState() {
        const scanned = collectLogFiles(this.dataDir);
        return {
            open: false,
            phase: 'idle', // 'idle' | 'probing' | 'unavailable' | 'discovering' | 'sending' | 'sent' | 'error'
            available: false,
            serviceVersion: '',
            capabilities: [],
            dataDir: scanned.dataDir,
            primaryPath: scanned.primaryPath,
            files: scanned.files,
            totalBytes: scanned.totalBytes,
            peers: [],
            alias: '',
            localIp: '',
            transfer: null,
            lastSentPeer: '',
            lastSentCount: 0,
            errorCode: '',
        };
    }

    _emit() {
        if (this.onChange) {
            try { this.onChange(this.getState()); } catch (e) { /* ignore */ }
        }
    }

    _applyScannedFiles(scanned) {
        this._state.dataDir = scanned.dataDir;
        this._state.primaryPath = scanned.primaryPath;
        this._state.files = scanned.files;
        this._state.totalBytes = scanned.totalBytes;
        return scanned;
    }

    _rescanFiles() {
        const scanned = this._remoteLogs ? this._remoteLogs : collectLogFiles(this.dataDir);
        return this._applyScannedFiles(scanned);
    }

    _refreshLogFilesAsync(gen) {
        if (!this.fetchLogInfo) {
            return Promise.resolve(this._rescanFiles());
        }
        return Promise.resolve().then(() => this.fetchLogInfo()).then((info) => {
            if (gen !== this._gen || !this._state.open) return this._rescanFiles();
            if (info && typeof info === 'object') {
                this._remoteLogs = normalizeRemoteLogs(info, this.dataDir);
                const applied = this._applyScannedFiles(this._remoteLogs);
                this._emit();
                return applied;
            }
            return this._rescanFiles();
        }).catch(() => this._rescanFiles());
    }

    getState() {
        const s = this._state;
        return {
            open: s.open,
            phase: s.phase,
            available: s.available,
            serviceVersion: s.serviceVersion,
            capabilities: s.capabilities.slice(),
            dataDir: s.dataDir,
            primaryPath: s.primaryPath,
            files: s.files.slice(),
            totalBytes: s.totalBytes,
            peers: s.peers.slice(),
            alias: s.alias,
            localIp: s.localIp,
            transfer: s.transfer ? Object.assign({}, s.transfer) : null,
            lastSentPeer: s.lastSentPeer,
            lastSentCount: s.lastSentCount,
            errorCode: s.errorCode,
        };
    }

    _closeClientOnly() {
        if (this._client) {
            const c = this._client;
            this._client = null;
            try { c.close(); } catch (e) { /* ignore */ }
        }
    }

    open() {
        this._closeClientOnly();
        const gen = ++this._gen;
        const scanned = this._rescanFiles();
        this._state = {
            open: true,
            phase: 'probing',
            available: false,
            serviceVersion: '',
            capabilities: [],
            dataDir: scanned.dataDir,
            primaryPath: scanned.primaryPath,
            files: scanned.files,
            totalBytes: scanned.totalBytes,
            peers: [],
            alias: '',
            localIp: '',
            transfer: null,
            lastSentPeer: '',
            lastSentCount: 0,
            errorCode: '',
        };
        this._emit();

        const logsReady = this._refreshLogFilesAsync(gen);

        if (!this.localsend || typeof this.localsend.probeService !== 'function' || typeof this.localsend.LocalSendClient !== 'function') {
            return logsReady.then(() => {
                if (gen !== this._gen || !this._state.open) return this.getState();
                this._state.phase = 'unavailable';
                this._state.available = false;
                this._emit();
                return this.getState();
            });
        }

        const probeOpts = { minApi: 1, timeoutMs: 1800 };
        if (this.socketPath) probeOpts.socketPath = this.socketPath;
        if (this.connectFn) probeOpts.connectFn = this.connectFn;

        const probeReady = this.localsend.probeService(probeOpts).catch(() => null);

        return Promise.all([logsReady, probeReady]).then((results) => {
            const info = results[1];
            if (gen !== this._gen || !this._state.open) return this.getState();
            if (!info || !info.available || !info.compatible) {
                this._state.phase = 'unavailable';
                this._state.available = false;
                this._emit();
                return this.getState();
            }
            this._state.available = true;
            this._state.serviceVersion = info.version || '';
            this._state.capabilities = Array.isArray(info.capabilities) ? info.capabilities.slice() : [];
            this._startClient(gen);
            return this.getState();
        }).catch(() => {
            if (gen !== this._gen || !this._state.open) return this.getState();
            this._state.phase = 'unavailable';
            this._state.available = false;
            this._emit();
            return this.getState();
        });
    }

    _startClient(gen) {
        this._closeClientOnly();
        const ClientCtor = this.localsend.LocalSendClient;
        const clientOpts = { autoReconnect: false, timeoutMs: 10000 };
        if (this.socketPath) clientOpts.socketPath = this.socketPath;
        if (this.connectFn) clientOpts.connectFn = this.connectFn;

        const client = new ClientCtor(clientOpts);
        this._client = client;

        const applyDaemonState = (st) => {
            if (!st || typeof st !== 'object') return;
            if (Array.isArray(st.capabilities) && st.capabilities.length) {
                this._state.capabilities = st.capabilities.slice();
            }
            if (st.alias) this._state.alias = String(st.alias);
            if (st.localIp) this._state.localIp = String(st.localIp);
            if (Array.isArray(st.peers)) {
                this._state.peers = st.peers.map((p) => ({
                    id: String((p && (p.id || p.peerId || p.fingerprint)) || ''),
                    alias: String((p && p.alias) || 'Device'),
                    deviceModel: String((p && p.deviceModel) || ''),
                    deviceType: String((p && p.deviceType) || ''),
                    ip: String((p && p.ip) || ''),
                    trusted: Boolean(p && p.trusted),
                })).filter((p) => Boolean(p.id));
            }
            if (st.activeTransfer && st.activeTransfer.direction === 'out') {
                const trObj = st.activeTransfer;
                this._state.phase = 'sending';
                this._state.transfer = {
                    state: String(trObj.state || 'sending'),
                    peerAlias: String(trObj.peerAlias || (this._state.transfer && this._state.transfer.peerAlias) || ''),
                    percent: Math.max(0, Math.min(100, Number(trObj.percent) || 0)),
                    filesDone: Number(trObj.filesDone) || 0,
                    filesTotal: Number(trObj.filesTotal) || (this._state.transfer && this._state.transfer.filesTotal) || this._state.files.length,
                    currentFile: String(trObj.currentFile || ''),
                };
            }
        };

        client.on('connected', () => {
            if (gen !== this._gen || this._client !== client || !this._state.open) return;
            this._state.phase = 'discovering';
            this._state.errorCode = '';
            this._emit();
            client.startDiscovery(180).then((resp) => {
                if (gen !== this._gen || this._client !== client || !this._state.open) return;
                if (resp && resp.state) applyDaemonState(resp.state);
                if (this._state.phase === 'probing') this._state.phase = 'discovering';
                this._emit();
            }).catch((err) => {
                if (gen !== this._gen || this._client !== client || !this._state.open) return;
                this.log.warn('log_exporter startDiscovery failed: ' + ((err && err.message) || err));
                this._state.phase = 'error';
                this._state.errorCode = (err && err.code) || 'network_unavailable';
                this._emit();
            });
        });

        client.on('state', (st) => {
            if (gen !== this._gen || this._client !== client || !this._state.open) return;
            applyDaemonState(st);
            this._emit();
        });

        client.on('transfer_done', (ev) => {
            if (gen !== this._gen || this._client !== client || !this._state.open) return;
            const trObj = ev && ev.transfer;
            if (!trObj || trObj.direction !== 'out') return;
            const prevAlias = (this._state.transfer && this._state.transfer.peerAlias) || '';
            const prevTotal = (this._state.transfer && this._state.transfer.filesTotal) || this._state.files.length;
            this._state.transfer = null;
            if (trObj.state === 'done' || (ev && ev.ok)) {
                this._state.phase = 'sent';
                this._state.lastSentPeer = String(trObj.peerAlias || prevAlias || 'Device');
                this._state.lastSentCount = Number(trObj.filesDone) || prevTotal || 1;
                this._state.errorCode = '';
            } else if (trObj.state === 'cancelled') {
                this._state.phase = 'discovering';
                this._state.errorCode = '';
            } else {
                this.log.warn('log_exporter transfer failed: ' + String((ev && ev.error) || trObj.error || trObj.errorCode || 'unknown'));
                this._state.phase = 'error';
                this._state.errorCode = String((ev && (ev.errorCode || ev.code)) || trObj.errorCode || 'transfer_failed');
            }
            this._emit();
        });

        client.on('socketError', (err) => {
            if (gen !== this._gen || this._client !== client || !this._state.open) return;
            this.log.warn('log_exporter socket error: ' + ((err && err.message) || err));
            this._state.transfer = null;
            this._state.phase = 'error';
            this._state.errorCode = (err && err.code) || 'service_unavailable';
            this._emit();
        });

        client.on('disconnected', () => {
            if (gen !== this._gen || this._client !== client || !this._state.open) return;
            if (this._state.phase === 'sending') {
                this._state.transfer = null;
                this._state.phase = 'error';
                this._state.errorCode = 'disconnected';
                this._emit();
            }
        });

        client.start();
    }

    refresh() {
        this._rescanFiles();
        if (!this._state.open) return this.open();
        if (this._state.phase === 'sending') return Promise.resolve(this.getState());
        if (!this._client || !this._client.connected || this._state.phase === 'unavailable') {
            return this.open();
        }
        const gen = this._gen;
        this._refreshLogFilesAsync(gen);
        this._state.errorCode = '';
        if (this._state.phase === 'error' || this._state.phase === 'sent') {
            this._state.phase = 'discovering';
        }
        this._emit();
        return this._client.refreshPeers().then((resp) => {
            if (gen !== this._gen || !this._state.open) return this.getState();
            if (resp && resp.state && Array.isArray(resp.state.peers)) {
                this._state.peers = resp.state.peers.map((p) => ({
                    id: String((p && (p.id || p.peerId || p.fingerprint)) || ''),
                    alias: String((p && p.alias) || 'Device'),
                    deviceModel: String((p && p.deviceModel) || ''),
                    deviceType: String((p && p.deviceType) || ''),
                    ip: String((p && p.ip) || ''),
                    trusted: Boolean(p && p.trusted),
                })).filter((p) => Boolean(p.id));
            }
            this._emit();
            return this.getState();
        }).catch((err) => {
            if (gen !== this._gen || !this._state.open) return this.getState();
            this.log.warn('log_exporter refreshPeers failed: ' + ((err && err.message) || err));
            return this.open();
        });
    }

    sendToPeer(peerId) {
        if (!this._state.open || this._state.phase === 'sending') {
            return Promise.resolve(this.getState());
        }
        const scanned = this._rescanFiles();
        if (!scanned.files.length) {
            this._state.phase = 'error';
            this._state.errorCode = 'no_logs';
            this._emit();
            return Promise.resolve(this.getState());
        }
        if (!this._client || !this._client.connected) {
            this._state.phase = 'error';
            this._state.errorCode = 'service_unavailable';
            this._emit();
            return Promise.resolve(this.getState());
        }

        const gen = this._gen;
        let peerAlias = 'Device';
        for (let i = 0; i < this._state.peers.length; i++) {
            if (this._state.peers[i].id === peerId) {
                peerAlias = this._state.peers[i].alias || 'Device';
                break;
            }
        }

        const canMulti = this._state.capabilities.indexOf('send_multi') >= 0 && typeof this._client.sendMultipleFiles === 'function';
        const filesToSend = canMulti ? scanned.files : [scanned.files[0]];
        this._state.phase = 'sending';
        this._state.errorCode = '';
        this._state.transfer = {
            state: 'waiting',
            peerAlias,
            percent: 0,
            filesDone: 0,
            filesTotal: filesToSend.length,
            currentFile: filesToSend[0].name,
        };
        this._emit();

        const req = filesToSend.length > 1
            ? this._client.sendMultipleFiles(peerId, filesToSend.map((f) => ({
                path: f.path,
                title: f.name,
                mimeType: f.mimeType,
            })))
            : this._client.sendFile(peerId, filesToSend[0].path, {
                title: filesToSend[0].name,
                mimeType: filesToSend[0].mimeType,
            });

        return req.then(() => this.getState()).catch((err) => {
            if (gen !== this._gen || !this._state.open) return this.getState();
            this.log.warn('log_exporter send failed: ' + ((err && err.message) || err));
            this._state.transfer = null;
            this._state.phase = 'error';
            this._state.errorCode = (err && err.code) || 'transfer_failed';
            this._emit();
            return this.getState();
        });
    }

    cancel() {
        if (!this._client || !this._client.connected || this._state.phase !== 'sending') {
            return Promise.resolve(this.getState());
        }
        return this._client.cancelTransfer().catch(() => {}).then(() => this.getState());
    }

    close() {
        this._gen++;
        const wasOpen = this._state.open;
        this._closeClientOnly();
        this._state.open = false;
        this._state.phase = 'idle';
        this._state.transfer = null;
        this._state.errorCode = '';
        if (wasOpen) this._emit();
    }
}

module.exports = {
    LOG_CANDIDATES,
    LogExporter,
    collectLogFiles,
    normalizeRemoteLogs,
    formatBytes,
    friendlyLocalSendError,
};
