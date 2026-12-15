'use strict';
/**
 * lib/runtime.js - Slim OAP runtime for Cluster+ (BMW iDrive 7 MGU).
 *
 * Replaces vendor kit/mgu.js without dragging in CID GPU canvas, gauges, renderd,
 * sheets, QR logs, themes, or home-screen widget machinery.
 *
 * Exports: { run, Settings, Ui, wireSettings, loadSpec }
 * Strict Node 8.16.2 (ES2017): zero external dependencies beyond BMW oap-sdk.
 */
const fs = require('fs');
const path = require('path');
const { HmiText } = require('./hmi_text');
const carclock = require('./carclock');
const { SafeBoot } = require('./safeboot');
const signalsMod = require('./signals');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

function resolveDataDir() {
    const d = path.join(APP_ROOT, 'data');
    return fs.existsSync(d) ? d : process.cwd();
}

function loadSpec() {
    const candidates = [
        path.join(__dirname, 'app-spec.json'),
        path.join(__dirname, '..', 'kit', 'app-spec.json'),
        path.join(__dirname, '..', 'app.json'),
    ];
    for (let i = 0; i < candidates.length; i++) {
        try {
            if (fs.existsSync(candidates[i])) {
                return JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
            }
        } catch (e) { /* try next */ }
    }
    return { id: 'cluster_metrics', title: 'Cluster+', version: '0.0.0', screens: [], settings: [], config: {} };
}

function createLogger(appId, dataDir, sdkLog) {
    const logFile = path.join(dataDir, appId + '.log');
    const fileLog = (level, msg) => {
        try {
            const st = fs.existsSync(logFile) ? fs.statSync(logFile) : null;
            if (st && st.size > 256 * 1024) fs.renameSync(logFile, logFile + '.1');
            fs.appendFileSync(logFile, new Date().toISOString() + ' ' + level + ' ' + msg + '\n');
        } catch (e) { /* read-only data dir */ }
    };

    if (sdkLog) {
        ['warn', 'error'].forEach((level) => {
            const orig = sdkLog[level];
            if (typeof orig !== 'function') return;
            sdkLog[level] = function () {
                const args = Array.prototype.slice.call(arguments);
                const message = args.map((x) => (x && x.stack) || String(x)).join(' ');
                if (message.indexOf(appId + ': ') !== 0) fileLog('SDK_' + level.toUpperCase(), message);
                return orig.apply(sdkLog, args);
            };
        });
        if (typeof sdkLog.info === 'function') {
            const origInfo = sdkLog.info;
            sdkLog.info = function () {
                const args = Array.prototype.slice.call(arguments);
                const message = args.map((x) => (x && x.stack) || String(x)).join(' ');
                if (/conditionalLoading|_createRhmiApplication/.test(message) && message.indexOf(appId + ': ') !== 0) {
                    fileLog('SDK_INFO', message);
                }
                return origInfo.apply(sdkLog, args);
            };
        }
    }

    const log = { fileLog };
    ['error', 'warn', 'info', 'debug'].forEach((lvl) => {
        log[lvl] = function () {
            const args = Array.prototype.slice.call(arguments);
            const msg = args.map((x) => (x && x.stack) ? x.stack : (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
            if (sdkLog && typeof sdkLog[lvl] === 'function') {
                try { sdkLog[lvl](appId + ': ' + msg); } catch (e) { /* ignore */ }
            }
            if (lvl !== 'debug' || process.env.MGU_DEBUG) fileLog(lvl.toUpperCase(), msg);
        };
    });
    return log;
}

class Settings {
    static writeWhole(file, text) {
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
    }

    constructor(schema, dataDir, log, opts) {
        this.schema = schema || [];
        this.dataDir = dataDir || resolveDataDir();
        this.log = log || console;
        this.file = path.join(this.dataDir, 'settings.json');
        this.histFile = path.join(this.dataDir, 'settings-history.json');
        this.memoryOnly = Boolean(opts && opts.memoryOnly);
        this.values = {};
        this.listeners = [];
        for (let i = 0; i < this.schema.length; i++) {
            this.values[this.schema[i].key] = this.schema[i].default;
        }
        if (this.memoryOnly) return;
        try {
            Object.assign(this.values, JSON.parse(fs.readFileSync(this.file, 'utf8')));
        } catch (e) { /* fresh install */ }
        for (let i = 0; i < this.schema.length; i++) {
            const s = this.schema[i];
            if (s.aliases && Object.prototype.hasOwnProperty.call(s.aliases, this.values[s.key])) {
                this.values[s.key] = s.aliases[this.values[s.key]];
            }
        }
        let changed = false;
        for (let i = 0; i < this.schema.length; i++) {
            const it = this.schema[i];
            const mark = '_reset_' + it.key;
            if (it.reset && this.values[mark] !== it.reset) {
                this.values[it.key] = it.default;
                this.values[mark] = it.reset;
                changed = true;
            }
        }
        if (changed && fs.existsSync(this.file)) {
            try { Settings.writeWhole(this.file, JSON.stringify(this.values, null, 1)); } catch (e) { /* ignore */ }
        }
    }

    get(key) { return this.values[key]; }

    load() {
        this.memoryOnly = false;
        try { Object.assign(this.values, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { /* ignore */ }
    }

    set(key, value, by) {
        const from = this.values[key];
        if (from !== value) this._remember([{ key, from, to: value }], by || 'app');
        this.values[key] = value;
        this._save();
        for (let i = 0; i < this.listeners.length; i++) {
            try { this.listeners[i](key, value); } catch (e) { if (this.log && this.log.error) this.log.error(e); }
        }
    }

    _save() {
        if (this.memoryOnly) return;
        try {
            Settings.writeWhole(this.file, JSON.stringify(this.values, null, 1));
        } catch (e) {
            if (this.log && this.log.warn) this.log.warn('settings save: ' + e);
        }
    }

    history() {
        if (this._hist) return this._hist;
        try { this._hist = JSON.parse(fs.readFileSync(this.histFile, 'utf8')); } catch (e) { this._hist = []; }
        if (!Array.isArray(this._hist)) this._hist = [];
        return this._hist;
    }

    _remember(changes, by) {
        if (this.memoryOnly) return;
        const h = this.history();
        const now = Date.now();
        const last = h[0];
        const one = changes.length === 1 && changes[0].key;
        if (by === 'app' && one && last && last.by === 'app' && last.changes.length === 1 &&
            last.changes[0].key === one && now - last.at < 600000) {
            last.changes[0].to = changes[0].to;
            last.at = now;
        } else {
            h.unshift({ at: now, by, changes, before: JSON.parse(JSON.stringify(this.values)) });
            h.splice(10);
        }
        try {
            Settings.writeWhole(this.histFile, JSON.stringify(h));
        } catch (e) {
            if (this.log && this.log.warn) this.log.warn('settings history: ' + e);
        }
    }

    onChange(fn) { this.listeners.push(fn); }
    item(key) { return this.schema.find((s) => s.key === key); }

    shown(s) {
        if (!s || s.hidden) return false;
        if (!s.when) return true;
        return Object.keys(s.when).every((k) => [].concat(s.when[k]).indexOf(this.values[k]) >= 0);
    }

    numberText(s, v) {
        if (s.labels && s.labels[String(v)] !== undefined) return s.labels[String(v)];
        const u = s.unitBy && s.units ? s.units[this.values[s.unitBy]] : null;
        if (u && typeof v === 'number') return Math.round(v * (u.mul || 1) + (u.add || 0)) + ' ' + u.unit;
        return String(v) + (s.unit ? ' ' + s.unit : '');
    }

    display(key) {
        const s = this.item(key);
        const v = this.values[key];
        if (!s) return String(v);
        if (s.type === 'choice') {
            const o = (s.options || []).find((x) => x[0] === v);
            return o ? o[1] : String(v);
        }
        if (s.type === 'number') return this.numberText(s, v) + (s.markDefault && v === s.default ? ' (default)' : '');
        if (s.type === 'bool') return v ? 'On' : 'Off';
        return String(v);
    }

    cycle(key, by) {
        const s = this.item(key);
        if (!s) return;
        if (s.type === 'bool') return this.set(key, !this.values[key], by);
        const list = s.type === 'choice' ? s.options.map((o) => o[0]) : (s.steps || []);
        if (!list.length) return;
        const idx = list.indexOf(this.values[key]);
        this.set(key, list[(idx + 1) % list.length], by);
    }
}

class Ui {
    constructor(app, log) {
        this.app = app;
        this.rhmi = app.rhmiApplication;
        this.log = log || console;
        this._visible = Object.create(null);
        this._visHandlers = [];
        this._focus = Object.create(null);
        this._focusHandlers = [];
        this._hmiText = new HmiText();
        this._sliderStep = Object.create(null);
        this._sliderDesc = Object.create(null);
        this._ddState = Object.create(null);
        this.id8 = false;
    }

    comp(name) {
        const c = this.rhmi && this.rhmi.getByName(name);
        if (!c && this.log && this.log.warn) this.log.warn('no RHMI component named ' + name);
        return c;
    }

    _try(what, p) {
        let timer;
        const slow = new Promise((res) => {
            timer = setTimeout(() => {
                if (this.log && this.log.warn) this.log.warn(what + ': no answer from HMI after 4 s');
                res();
            }, 4000);
        });
        return Promise.race([Promise.resolve(p), slow])
            .catch((e) => { if (this.log && this.log.warn) this.log.warn(what + ': ' + e); })
            .then((v) => { clearTimeout(timer); return v; });
    }

    text(name, text, row, cell) {
        const c = this.comp(name);
        return c ? this._try('text ' + name, this._hmiText.set(c, name, row || 0, cell || 'Text', text)) : Promise.resolve();
    }

    cells(name, row, obj) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        const keys = Object.keys(obj);
        return Promise.all(keys.map((k) => this._try('cell ' + name + '.' + k, this._hmiText.set(c, name, row, k, obj[k]))));
    }

    selected(name, row) {
        const c = this.comp(name);
        return c ? this._try('selected ' + name, c.setValue('SelectedItem', row, 'UInt')) : Promise.resolve();
    }

    slider(name, stepIdx, descriptionText) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        const tasks = [];
        if (descriptionText != null) {
            const desc = String(descriptionText);
            if (this._sliderDesc[name] !== desc) {
                this._sliderDesc[name] = desc;
                tasks.push(this._try('slider ' + name + '.TextDescription',
                    this._hmiText.set(c, name, 0, 'TextDescription', desc)));
            }
        }
        if (typeof stepIdx === 'number' && isFinite(stepIdx)) {
            const step = Math.round(stepIdx);
            if (this._sliderStep[name] !== step) {
                this._sliderStep[name] = step;
                const op = typeof c.setStepValue === 'function'
                    ? c.setStepValue(step)
                    : c.setValue(0, 'Value', step, 'SInt');
                tasks.push(this._try('slider ' + name + '.Value', op));
            }
        }
        return Promise.all(tasks);
    }

    onSlider(name, fn) {
        const c = this.comp(name);
        if (!c) return;
        c.on('changed', (step) => {
            if (typeof step !== 'number' || !isFinite(step)) return;
            if (step === this._sliderStep[name]) return;
            delete this._sliderStep[name];
            if (this.log && this.log.info) this.log.info('slider ' + name + ' ' + step);
            Promise.resolve().then(() => fn(step)).catch((e) => {
                if (this.log && this.log.error) this.log.error('slider ' + name, e);
            });
        });
    }

    dropdown(name, headerText, itemTexts, opts) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        const o = opts || {};
        const items = Array.isArray(itemTexts) ? itemTexts.map((x) => String(x == null ? '' : x)) : null;
        const hdr = headerText != null ? String(headerText) : null;
        const sig = (hdr == null ? '' : hdr) + '\x00' + (items ? items.join('\x00') : '');
        if (!o.force && this._ddState[name] === sig) return Promise.resolve();
        this._ddState[name] = sig;

        const setOpts = { reuseStaticSid: true, bundlePatched: Boolean(o.bundlePatched) };
        const tasks = [];
        if (hdr !== null) {
            tasks.push(this._try('dropdown ' + name + '.HeaderText',
                this._hmiText.set(c, name, null, 'HeaderText', hdr, setOpts)));
        }
        if (items) {
            for (let i = 0; i < items.length; i++) {
                tasks.push(this._try('dropdown ' + name + '.' + i,
                    this._hmiText.set(c, name, i, 'ItemText', items[i], setOpts)));
            }
        }
        return Promise.all(tasks);
    }

    rows(name, n) {
        const c = this.comp(name);
        return c ? this._try('rows ' + name, c.setRowCount(n)) : Promise.resolve();
    }

    visible(name, on) {
        const c = this.comp(name);
        return c ? this._try('visible ' + name, c.setProperty('Visible', on ? 1 : 0, 'UInt')) : Promise.resolve();
    }

    enabled(name, on) {
        const c = this.comp(name);
        return c ? this._try('enabled ' + name, c.setProperty('Enabled', on ? 1 : 0, 'UInt')) : Promise.resolve();
    }

    checked(name, on, row) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        return this._try('checked ' + name, c.setValue(row || 0, 'eParam_RowSelected', !!on, 'Bool'));
    }

    onClick(name, fn) {
        const c = this.comp(name);
        if (!c) return;
        c.on('action', (ev) => {
            if (this.log && this.log.info) this.log.info('click ' + name);
            Promise.resolve().then(() => fn(ev || {})).catch((e) => {
                if (this.log && this.log.error) this.log.error('click ' + name, e);
            });
        });
    }

    open(stateName) { return this._try('open ' + stateName, this.rhmi.openState(stateName)); }
    close(stateName) { return this._try('close ' + stateName, this.rhmi.closeState(stateName)); }
    isVisible(stateName) { return !!this._visible[stateName]; }
    hasFocus(stateName) { return this._focus[stateName] !== false; }
    onFocus(fn) { this._focusHandlers.push(fn); }
    onVisible(fn) { this._visHandlers.push(fn); }

    _setFocus(stateName, on) {
        if (this.hasFocus(stateName) === on) return;
        this._focus[stateName] = on;
        for (let i = 0; i < this._focusHandlers.length; i++) {
            try { this._focusHandlers[i](stateName, on); } catch (e) { if (this.log && this.log.error) this.log.error(e); }
        }
    }

    _setVisible(stateName, on) {
        if (this._visible[stateName] === on) return;
        this._visible[stateName] = on;
        if (on) this._focus[stateName] = true;
        if (this.log && this.log.debug) this.log.debug('state ' + stateName + (on ? ' visible' : ' hidden'));
        for (let i = 0; i < this._visHandlers.length; i++) {
            try { this._visHandlers[i](stateName, on); } catch (e) { if (this.log && this.log.error) this.log.error(e); }
        }
    }
}

function nearestStepIndex(steps, val) {
    if (!Array.isArray(steps) || !steps.length) return 0;
    const exact = steps.indexOf(val);
    if (exact >= 0) return exact;
    const num = Number(val);
    if (!isFinite(num)) return 0;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < steps.length; i++) {
        const d = Math.abs(steps[i] - num);
        if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
        }
    }
    return bestIdx;
}

function defaultSliderValueText(settings, s, val) {
    const unit = s.unit === 'degC' ? '\u00b0C' : (s.unit || '');
    const steps = s.steps || [];
    const centered = steps.length >= 2 && Math.min.apply(null, steps) < 0 && Math.max.apply(null, steps) > 0;
    if (typeof val === 'number' && isFinite(val)) {
        const prefix = centered && val > 0 ? '+' : '';
        if (unit === '\u00b0C' || unit === '\u00b0F') return prefix + val + unit;
        return prefix + val + (unit ? (' ' + unit) : '');
    }
    return settings.numberText(s, val);
}

function wireSettings(ctx) {
    const ui = ctx.ui;
    const settings = ctx.settings;
    const schema = (settings.schema || []).filter((s) => !s.hidden);
    if (!schema.length || !schema.some((s) => ui.comp('SET_' + s.key.toUpperCase()))) {
        return Promise.resolve();
    }
    const isSlider = (s) => s.type === 'number' && Array.isArray(s.steps) && s.steps.length >= 2;
    const valuesOf = (s) => (s.type === 'choice'
        ? (s.options || []).map((o) => o[0])
        : s.type === 'number'
            ? (s.steps || [])
            : null);

    const translateText = (enText) => (typeof ctx.translateLabel === 'function' ? ctx.translateLabel(enText) : enText);
    const labelOf = (s) => translateText(s._enLabel || s.label);

    const sliderTextOf = (s) => {
        const val = settings.get(s.key);
        const valText = typeof ctx.formatSettingValue === 'function'
            ? ctx.formatSettingValue(s, val)
            : defaultSliderValueText(settings, s, val);
        return labelOf(s) + ': ' + valText;
    };

    const refresh = (opts) => {
        const o = opts || {};
        return Promise.all(schema.map((s) => {
            const comp = 'SET_' + s.key.toUpperCase();
            if (!ui.comp(comp)) return null;
            if (s.when) ui.visible(comp, settings.shown(s));
            if (s.type === 'bool') {
                return Promise.all([ui.text(comp, labelOf(s)), ui.checked(comp, !!settings.get(s.key))]);
            }
            if (isSlider(s) && typeof ui.slider === 'function') {
                const idx = nearestStepIndex(s.steps, settings.get(s.key));
                return ui.slider(comp, idx, sliderTextOf(s));
            }
            const vals = valuesOf(s);
            if (vals) {
                const selIdx = Math.max(0, vals.indexOf(settings.get(s.key)));
                if (o.refreshLabels && typeof ui.dropdown === 'function' && s.type === 'choice') {
                    const itemLabels = (s.options || []).map((opt) => translateText(opt[1]));
                    return Promise.all([
                        ui.dropdown(comp, labelOf(s), itemLabels, { bundlePatched: Boolean(o.bundlePatched), force: Boolean(o.force) }),
                        ui.selected(comp, selIdx),
                    ]);
                }
                return ui.selected(comp, selIdx);
            }
            return ui.cells(comp, 0, { Text1stRow: labelOf(s), Text2ndRow: settings.display(s.key) });
        }));
    };

    for (let i = 0; i < schema.length; i++) {
        const s = schema[i];
        const comp = 'SET_' + s.key.toUpperCase();
        if (isSlider(s) && typeof ui.onSlider === 'function') {
            ui.onSlider(comp, (rawStep) => {
                const idx = Math.max(0, Math.min(s.steps.length - 1, Math.round(rawStep)));
                const v = s.steps[idx];
                if (v !== undefined && v !== settings.get(s.key)) {
                    settings.set(s.key, v, 'user');
                }
                setImmediate(() => { refresh(); });
            });
            continue;
        }
        const vals = valuesOf(s);
        if (vals) {
            ui.onClick(comp, (ev) => {
                const v = vals[ev && ev.row];
                if (v !== undefined && v !== settings.get(s.key)) settings.set(s.key, v, 'user');
            });
        } else {
            ui.onClick(comp, () => {
                settings.cycle(s.key, 'user');
                return refresh();
            });
        }
    }

    settings.onChange(() => { refresh(); });
    ctx.refreshSettings = refresh;
    return refresh();
}

async function run(impl) {
    const SPEC = loadSpec();
    const DATA_DIR = resolveDataDir();
    carclock.init(DATA_DIR);

    const { OnlineApp, logging } = require('oap-sdk');
    const sdkLog = logging.getSDKLogger();
    const log = createLogger(SPEC.id, DATA_DIR, sdkLog);

    let safeBoot = null;
    let ctxRef = null;
    process.on('uncaughtException', (e) => {
        log.fileLog('FATAL', 'uncaught: ' + ((e && e.stack) || e));
        if (safeBoot) safeBoot.fail(e);
        process.exit(1);
    });
    process.on('exit', (code) => {
        log.fileLog(code ? 'FATAL' : 'INFO', 'exit code ' + code + ' rss=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB');
    });

    try {
        return await runInner(impl, SPEC, DATA_DIR, OnlineApp, log, (sb) => { safeBoot = sb; }, (c) => { ctxRef = c; });
    } catch (e) {
        log.fileLog('FATAL', 'start failed: ' + ((e && e.stack) || e));
        throw e;
    }
}

async function runInner(impl, SPEC, DATA_DIR, OnlineApp, log, setSafeBoot, setCtxRef) {
    carclock.start(signalsMod, log);
    const app = new OnlineApp();
    const upMs = () => Math.round(process.uptime() * 1000);
    log.info('starting ' + SPEC.id + ' ' + SPEC.version + ' (node up ' + upMs() + ' ms)');

    try {
        const missPath = fs.existsSync(path.join(__dirname, 'missing-interfaces.json'))
            ? path.join(__dirname, 'missing-interfaces.json')
            : path.join(__dirname, '..', 'kit', 'missing-interfaces.json');
        const missing = JSON.parse(fs.readFileSync(missPath, 'utf8'));
        Object.keys(missing).forEach((i) => log.warn('this unit has no ' + i + ' - running without it: ' + missing[i]));
    } catch (e) { /* none missing */ }

    const safeBoot = new SafeBoot(DATA_DIR);
    setSafeBoot(safeBoot);
    let stopFn = null;

    const active = () => Promise.resolve().then(() => app.registerActive())
        .then(() => log.info('registered active (' + upMs() + ' ms)'))
        .catch((e) => log.warn('registerActive: ' + e));
    app.on('appStatusProxyReady', active);
    app.on('shutdown', () => {
        log.info('shutdown requested by MainApp');
        if (typeof stopFn === 'function') {
            try { stopFn(); } catch (e) { /* ignore */ }
        }
        safeBoot.stopped();
        setTimeout(() => process.exit(0), 200);
    });

    await app.start();
    active();

    const boot = safeBoot.begin();
    if (boot.safe) {
        log.warn('safe mode: ' + boot.fails + ' failed starts in a row (' + (boot.last && boot.last.error) + ')');
    }
    const settings = new Settings(SPEC.settings, DATA_DIR, log, { memoryOnly: boot.safe });

    const startedOk = () => {
        const t = setTimeout(() => {
            if (safeBoot.ok()) log.info('safe boot: start ok');
        }, Number(process.env.MGU_SAFE_OK_MS) || 30000);
        if (t.unref) t.unref();
    };

    let background = null;
    if (!boot.safe && impl && impl.background) {
        safeBoot.step('background');
        try {
            background = await impl.background({ app, log, settings, signals: signalsMod, spec: SPEC, dataDir: DATA_DIR });
            if (background && typeof background.cleanup === 'function') stopFn = background.cleanup;
        } catch (e) {
            safeBoot.fail(e);
            log.error('background start: ' + ((e && e.stack) || e));
        }
    }

    if (impl && impl.background && !app.rhmiApplication) {
        log.info('no screens for this start: running in the background');
        if (!boot.safe) startedOk();
        return null;
    }

    if (!app.rhmiApplication) {
        log.error('SDK created no RHMI application; staying idle until MainApp stops it');
        return null;
    }

    const ui = new Ui(app, log);
    const ctx = {
        app, ui, settings, log, spec: SPEC, dataDir: DATA_DIR, background,
        signals: signalsMod,
    };
    setCtxRef(ctx);

    const tracked = SPEC.screens || [];
    for (let i = 0; i < tracked.length; i++) {
        const s = tracked[i];
        const st = ui.comp(s.name);
        if (st && st.on) {
            st.on('visible', (ev) => ui._setVisible(s.name, !!(ev && ev.visible)));
            st.on('focus', (ev) => ui._setFocus(s.name, !(ev && ev.focus === false)));
        }
    }

    ui.rhmi.on('applicationStackChanged', (stack) => {
        const shown = Boolean(stack && Object.keys(stack).length > 0 && ('ROOT_APP' in stack));
        Promise.resolve().then(() => (shown ? app.registerHmiVisible() : app.unregisterHmiVisible()))
            .catch((e) => log.warn('hmi visible: ' + e));
        const open = [].concat.apply([], Object.keys(stack || {}).map((k) => stack[k] || []));
        for (let i = 0; i < tracked.length; i++) {
            const s = tracked[i];
            const st = ui.comp(s.name);
            if (st) ui._setVisible(s.name, open.indexOf(st.getId ? st.getId() : -1) >= 0);
            if (st && shown && ui.isVisible(s.name)) ui._setFocus(s.name, true);
        }
    });

    const mainName = (SPEC.screens && SPEC.screens[0] && SPEC.screens[0].name) || 'MAIN';
    let entryUuids = [];
    try {
        const appDesc = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'rhmiData', 'application.json'), 'utf8'));
        entryUuids = ((appDesc.application && appDesc.application.entryPoints) || []).map((e) => e.uuid);
    } catch (e) { log.warn('no rhmiData/application.json: ' + e); }

    const mainState = ui.comp(mainName);
    let entryStateName = mainName;
    let entryState = mainState;
    const mapped = {};
    const mapAllEntryUuids = () => {
        entryUuids.forEach((uuid) => {
            const st = entryState;
            const stName = entryStateName;
            if (!st) return;
            mapped[uuid] = ui.rhmi.mapEntryState(uuid, st)
                .then(() => { mapped[uuid] = stName; log.info('mapped entry ' + uuid + ' -> ' + stName + ' (' + upMs() + ' ms)'); })
                .catch((e) => { mapped[uuid] = false; log.error('map entry state', e); });
        });
    };
    mapAllEntryUuids();

    ui.setEntryState = (stateName) => {
        const next = ui.comp(stateName);
        if (!next || stateName === entryStateName) return Promise.resolve();
        entryStateName = stateName;
        entryState = next;
        const tasks = entryUuids.map((uuid) => {
            const p = ui.rhmi.mapEntryState(uuid, next)
                .then(() => { mapped[uuid] = stateName; log.info('remapped entry ' + uuid + ' -> ' + stateName); })
                .catch((e) => { mapped[uuid] = false; log.error('remap entry state ' + stateName, e); });
            mapped[uuid] = p;
            return p;
        });
        return Promise.all(tasks);
    };

    let opening = null;
    const openEntry = (uuid, tries) => {
        if (opening) return opening;
        let again = false;
        const targetName = entryStateName;
        const targetState = entryState;
        const m = mapped[uuid];
        const mapStep = m === targetName
            ? Promise.resolve()
            : m && m.then
                ? m.then(() => (mapped[uuid] === targetName ? null : ui.rhmi.mapEntryState(uuid, targetState).then(() => { mapped[uuid] = targetName; })))
                : ui.rhmi.mapEntryState(uuid, targetState).then(() => { mapped[uuid] = targetName; });
        opening = mapStep
            .then(() => (targetState && targetState.updateResources ? targetState.updateResources().catch(() => {}) : null))
            .then(() => ui.rhmi.openEntryState(uuid))
            .then(() => ui._setVisible(targetName, true))
            .catch((e) => {
                if ((tries || 1) > 1 && /INVALID/.test(String((e && e.message) || e) + ' ' + JSON.stringify(e || {}))) {
                    again = true;
                } else {
                    log.error('open entry state', e);
                }
            })
            .then(() => {
                opening = null;
                if (again) setTimeout(() => openEntry(uuid, tries - 1), 800);
            });
        return opening;
    };

    app.on('entryPointExecute', (uuid, reason, name) => {
        log.info('entry point ' + name + ' (' + reason + ')');
        openEntry(uuid);
    });

    const step = (what, p, ms) => {
        let timer;
        return Promise.race([
            Promise.resolve(p).then(() => log.info(what + ' done (' + upMs() + ' ms)')),
            new Promise((res) => { timer = setTimeout(() => { log.warn(what + ' still pending after ' + ms + ' ms'); res(); }, ms); }),
        ]).catch((e) => log.error(what, e)).then(() => clearTimeout(timer));
    };

    await step('screen resources', Promise.all(tracked
        .map((s) => ui.comp(s.name))
        .filter((st) => st && st.updateResources)
        .map((st) => st.updateResources())), 4000);
    await step('settings screen', wireSettings(ctx), 3000);

    if (!boot.safe && impl && impl.start) {
        safeBoot.step('start');
        const started = Promise.resolve().then(() => impl.start(ctx)).catch((e) => { safeBoot.fail(e); throw e; });
        await step('app start', started, 5000);
        if (typeof ctx.stop === 'function') stopFn = ctx.stop;
        startedOk();
    }

    await app.initialized();
    log.info('initialized (start reason ' + app.startReason + ', ' + upMs() + ' ms)');
    const lastEntry = app.getLastExecutedEntryPointUuid && app.getLastExecutedEntryPointUuid();
    if (lastEntry && ['ENTRY_POINT', 'BOOKMARK', 'LUM'].indexOf(String(app.startReason)) >= 0) {
        openEntry(lastEntry, 6);
    }
    process.on('unhandledRejection', (e) => log.error('unhandled', e));
    return ctx;
}

module.exports = { run, Settings, Ui, wireSettings, loadSpec };
