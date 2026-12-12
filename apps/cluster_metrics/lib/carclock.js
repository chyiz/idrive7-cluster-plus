'use strict';
/**
 * lib/carclock.js - Sync Node process.env.TZ to the instrument cluster's local clock
 * (KombiIF.statusShowTimeDate) so Date() reflects the driver's configured time zone
 * even when the MGU Linux clock runs in UTC.
 *
 * Strict Node 8.16.2 (ES2017).
 */
const fs = require('fs');
const path = require('path');

const KOMBI = 'de.bmw.infotainment.KombiIF';
const SHARED = '/tmp/mgu-car-tz.json';
const WATCH_MS = 120000;
const DAY_MS = 86400000;
const QUARTER_MS = 900000;
const UNFILLED = 15;

let file = null;
let inUse = null;

function valid(m) {
    return typeof m === 'number' && isFinite(m) && m >= -720 && m <= 840 && m % 15 === 0;
}

function tzOf(m) {
    const a = Math.abs(m);
    const h = Math.floor(a / 60);
    const mm = a % 60;
    return 'CAR' + (m > 0 ? '-' : '') + h + (mm ? ':' + (mm < 10 ? '0' : '') + mm : '');
}

function offsetOf(show, now) {
    const status = show && show.statusDisplayClockTimeDate;
    if (typeof status !== 'number' || status === UNFILLED || status % 2 !== 1) return null;
    if (!(show.displayHour < 24 && show.displayMinute < 60)) return null;
    const sec = show.displaySecond < 60 ? show.displaySecond : 0;
    const diff = ((((show.displayHour * 60 + show.displayMinute) * 60 + sec) * 1000 - now) % DAY_MS + DAY_MS) % DAY_MS;
    let m = Math.round(diff / QUARTER_MS) * 15 % 1440;
    if (m > 840) m -= 1440;
    return valid(m) ? m : null;
}

function readCached(f) {
    try {
        const m = JSON.parse(fs.readFileSync(f, 'utf8')).offsetMin;
        return valid(m) ? m : null;
    } catch (e) {
        return null;
    }
}

function apply(m) {
    inUse = m;
    process.env.TZ = tzOf(m);
}

function init(dataDir, log) {
    file = dataDir ? path.join(dataDir, 'car-tz.json') : null;
    if (process.env.TZ && process.env.TZ.indexOf('CAR') !== 0) return;
    let m = file ? readCached(file) : null;
    if (m === null) m = readCached(SHARED);
    if (m !== null) {
        apply(m);
        if (log) log.info('clock: UTC' + (m >= 0 ? '+' : '') + (m / 60) + ' (cached)');
    }
}

function save(m) {
    const text = JSON.stringify({ offsetMin: m, at: Date.now() }) + '\n';
    const targets = [file, SHARED].filter(Boolean);
    for (let i = 0; i < targets.length; i++) {
        const f = targets[i];
        try {
            fs.writeFileSync(f + '.tmp', text, { mode: 0o644 });
            fs.renameSync(f + '.tmp', f);
        } catch (e) { /* read-only target */ }
    }
}

function start(signals, log) {
    if (!signals || !signals.watch) return;
    if (process.env.TZ && process.env.TZ.indexOf('CAR') !== 0) return;
    let sub = null;
    let done = false;
    let timer = null;
    const letGo = () => {
        if (sub && sub.shutdown && !(signals.watching && signals.watching(KOMBI) > 1)) {
            sub.shutdown();
        }
    };
    const end = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        letGo();
    };
    timer = setTimeout(end, WATCH_MS);
    if (timer.unref) timer.unref();
    Promise.resolve(signals.watch(KOMBI, '1', {
        statusShowTimeDate: (v) => {
            if (done) return;
            const m = offsetOf(v, Date.now());
            if (m === null) return;
            const was = inUse;
            if (m !== inUse) {
                apply(m);
                save(m);
                if (log) {
                    log.info('clock: UTC' + (m >= 0 ? '+' : '') + (m / 60) +
                        ' from cluster' + (was === null ? '' : ', was UTC' + (was >= 0 ? '+' : '') + (was / 60)));
                }
            }
            end();
        },
    }, log)).then(
        (s) => { sub = s; if (done) letGo(); },
        (e) => { if (log) log.warn('clock: ' + ((e && e.message) || e)); end(); }
    );
}

module.exports = { init, start, offset: () => inUse, offsetOf, tzOf };
