'use strict';
/**
 * lib/safeboot.js - Crash-loop protection for MGU OAP apps.
 *
 * Two consecutive starts that fail with an error put the third start into safe mode
 * (in-memory defaults only; user settings.json untouched). Normal MainApp shutdowns
 * clear the start marker without incrementing failures.
 *
 * Strict Node 8.16.2 (ES2017).
 */
const fs = require('fs');
const path = require('path');

const FAILS = 2;

class SafeBoot {
    constructor(dataDir, now) {
        this.file = path.join(dataDir, 'safeboot.json');
        this.now = now || Date.now;
        this.state = { fails: 0, last: null, starting: null };
        this.safe = false;
        this.failed = false;
    }

    _read() {
        try {
            const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (s && typeof s === 'object') return s;
        } catch (e) { /* none yet */ }
        return { fails: 0, last: null, starting: null };
    }

    _write() {
        try {
            const tmp = this.file + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.state));
            fs.renameSync(tmp, this.file);
        } catch (e) { /* data dir not writable */ }
    }

    begin() {
        const s = this._read();
        s.fails = s.fails || 0;
        if (s.starting && s.starting.error) {
            s.fails++;
            s.last = { step: s.starting.step || 'start', error: s.starting.error, at: s.starting.at };
        }
        s.starting = { at: this.now(), step: 'start', error: null };
        this.state = s;
        this.safe = s.fails >= FAILS;
        this._write();
        return { safe: this.safe, fails: s.fails, last: s.last };
    }

    step(name) {
        if (!this.state.starting) return;
        this.state.starting.step = name;
        this._write();
    }

    fail(err) {
        if (!this.state.starting) this.state.starting = { at: this.now(), step: 'running', error: null };
        const msg = String((err && err.message) || err).split('\n')[0];
        if (!this.state.starting.error) this.state.starting.error = msg;
        this.failed = true;
        this._write();
    }

    ok() {
        if (this.failed) return false;
        this.state = { fails: 0, last: null, starting: null };
        this.safe = false;
        this._write();
        return true;
    }

    stopped() {
        if (this.failed || !this.state.starting) return false;
        this.state.starting = null;
        this._write();
        return true;
    }

    retry() {
        this.state = { fails: 0, last: null, starting: { at: this.now(), step: 'start', error: null } };
        this.safe = false;
        this.failed = false;
        this._write();
    }
}

module.exports = { SafeBoot, FAILS };
