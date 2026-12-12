'use strict';
/**
 * lib/signals.js - Serialized SOME/IP proxy & subscription client for BMW MGU.
 *
 * Reads interface configs generated into oap_<uid>/someipInterfaces/ at install time
 * and serializes native someip binding calls on fresh setImmediate ticks across two
 * priority lanes (urgent method/diagnostic traffic vs background watch setup).
 *
 * Strict Node 8.16.2 (ES2017).
 */
const fs = require('fs');
const path = require('path');

let someip = null;
try { someip = require('someip'); } catch (e) { /* host preview / tests */ }

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = [path.join(APP_ROOT, 'someipInterfaces'), path.join(__dirname, '..', '..', 'someipdefs')];

const lanes = [[], []]; // [0] urgent (proxy/call/on), [1] watch setup
const URGENT_RUN = 4;
let running = false;
let urgentRun = 0;

function pump() {
    if (running) return;
    const setup = lanes[1].length > 0 && (!lanes[0].length || urgentRun >= URGENT_RUN);
    const job = setup ? lanes[1].shift() : lanes[0].shift();
    if (!job) return;
    urgentRun = setup ? 0 : urgentRun + 1;
    running = true;
    setImmediate(() => {
        let p;
        try { p = Promise.resolve(job.fn()); } catch (e) { p = Promise.reject(e); }
        p.then(job.resolve, job.reject).then(() => {
            running = false;
            pump();
        });
    });
}

function nativeTick(fn, urgent) {
    return new Promise((resolve, reject) => {
        lanes[urgent ? 0 : 1].push({ fn, resolve, reject });
        pump();
    });
}

function loadConfig(iface) {
    const fname = iface.replace(/\./g, '_') + '.json';
    for (let i = 0; i < DIRS.length; i++) {
        try {
            return JSON.parse(fs.readFileSync(path.join(DIRS[i], fname), 'utf8'));
        } catch (e) { /* try next */ }
    }
    throw new Error('no SOME/IP config for ' + iface + ' (add it to app.json "signals")');
}

const watched = new Map();
function watching(iface) {
    return watched.get(iface) || 0;
}

async function watch(iface, instance, handlers, log, opts) {
    const res = { iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
    if (!someip) {
        res.error = 'someip native module not available';
        return res;
    }
    let counted = true;
    const uncount = () => {
        if (counted) {
            counted = false;
            watched.set(iface, Math.max(0, (watched.get(iface) || 1) - 1));
        }
    };
    watched.set(iface, (watched.get(iface) || 0) + 1);
    try {
        const cfg = loadConfig(iface);
        const p = await nativeTick(() => someip.buildProxy(cfg, String(instance)).then((px) => px.init().then(() => px)));
        res.proxy = p;
        let poll = null;
        let down = false;
        res.shutdown = () => {
            down = true;
            uncount();
            if (poll) { clearInterval(poll); poll = null; }
            return Promise.resolve().then(() => p.shutdown && p.shutdown()).catch(() => {});
        };
        const fields = Object.keys(handlers || {});
        const fetchAll = () => {
            for (let i = 0; i < fields.length; i++) {
                const f = fields[i];
                if (cfg.fields && cfg.fields[f] && cfg.fields[f].getter) {
                    p.getValue(f, 3000).then((v) => handlers[f](v)).catch(() => {});
                }
            }
        };
        await nativeTick(() => {
            try {
                return p.subscribeToAvailability((a) => {
                    res.available = !!a;
                    if (a) setImmediate(fetchAll);
                });
            } catch (e) {
                return null;
            }
        });
        for (let i = 0; i < fields.length; i++) {
            const f = fields[i];
            try {
                await nativeTick(() => p.subscribe({
                    name: f,
                    onReceive: (v) => {
                        try { handlers[f](v); } catch (e) { if (log) log.warn(iface + '.' + f + ': ' + e); }
                    },
                }));
            } catch (e) {
                if (log) log.warn('subscribe ' + iface + '.' + f + ': ' + e);
            }
        }
        if (p.isAvailable && p.isAvailable()) {
            res.available = true;
            fetchAll();
        }
        if (opts && opts.pollMs && !down) {
            poll = setInterval(() => { if (res.available) setImmediate(fetchAll); }, opts.pollMs);
        }
    } catch (e) {
        uncount();
        res.error = String(e);
        if (log) log.warn('signals ' + iface + ': ' + e);
    }
    return res;
}

async function proxy(iface, instance) {
    if (!someip) throw new Error('someip native module not available');
    const cfg = loadConfig(iface);
    return nativeTick(() => someip.buildProxy(cfg, String(instance)).then((p) => p.init().then(() => p)), true);
}

function call(p, method, params, timeoutMs) {
    return nativeTick(() => p.callMethod(method, params || {}, timeoutMs || 5000), true);
}

function set(p, field, value, timeoutMs) {
    return nativeTick(() => p.setValue(field, value, timeoutMs || 5000), true);
}

function on(p, name, fn, log) {
    return nativeTick(() => p.subscribe({
        name,
        onReceive: function () {
            try { fn.apply(null, arguments); } catch (e) { if (log) log.warn(name + ': ' + e); }
        },
    }), true);
}

function onAvailable(p, fn) {
    return nativeTick(() => {
        try { return p.subscribeToAvailability((a) => fn(!!a)); } catch (e) { return null; }
    }, true).then(() => {
        if (p.isAvailable && p.isAvailable()) fn(true);
    });
}

module.exports = { watch, watching, proxy, call, set, on, onAvailable, loadConfig, hasNative: () => !!someip };
