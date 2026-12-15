'use strict';
/**
 * test/hu_mock.js - Clean local head-unit RHMI & SOME/IP mock for tests and bench.
 *
 * Imports Settings & wireSettings directly from the staged app's lib/runtime.js
 * (no regex source-slicing or vendor hu-stub.js dependency).
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const EventEmitter = require('events');

function readSpecFromStage(stageDir) {
    const jsDir = path.join(stageDir, 'source', 'javascript');
    const candidates = [
        path.join(jsDir, 'lib', 'app-spec.json'),
        path.join(jsDir, 'kit', 'app-spec.json'),
    ];
    for (let i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) {
            return JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
        }
    }
    throw new Error('No app-spec.json found in staged directory: ' + stageDir);
}

function readUiDescription(stageDir) {
    const candidates = [
        path.join(stageDir, 'rhmiData', 'uiDescription', 'uiDescription.json'),
        path.join(stageDir, 'source', 'rhmiData', 'uiDescriptions', 'ID7', 'uiDescription.json'),
    ];
    for (let i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) {
            return JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
        }
    }
    return { containers: {} };
}

function createMockComponent(name, id, desc, sharedBundle) {
    const comp = new EventEmitter();
    comp._name = name;
    comp._id = id;
    comp._uiDescription = desc || null;
    comp.cells = {};
    comp.cellTypes = {};
    comp.props = {};
    comp.getId = () => id;
    comp.getName = () => name;
    comp.getStringBundle = () => sharedBundle;
    comp.setValue = (rowOrCell, cellOrVal, valOrType, maybeType) => {
        if (maybeType !== undefined) {
            comp.cells[rowOrCell + ':' + cellOrVal] = valOrType;
            comp.cellTypes[rowOrCell + ':' + cellOrVal] = maybeType;
        } else {
            comp.cells[rowOrCell] = cellOrVal;
            comp.cellTypes[rowOrCell] = valOrType;
        }
        return Promise.resolve();
    };
    comp.resolveCell = (key) => {
        const val = comp.cells[key];
        if (comp.cellTypes[key] === 'StringId' && sharedBundle && sharedBundle.strings &&
            Object.prototype.hasOwnProperty.call(sharedBundle.strings, val)) {
            return sharedBundle.strings[val];
        }
        return val;
    };
    comp.setProperty = (prop, val) => {
        comp.props[prop] = val;
        return Promise.resolve();
    };
    comp.setRowCount = (n) => {
        comp.rowCount = n;
        return Promise.resolve();
    };
    comp.updateResources = () => Promise.resolve();
    if (desc && desc.type === 'slider') {
        const row0 = (desc.rows && desc.rows[0]) || {};
        const minV = (row0.MinValue && typeof row0.MinValue.value === 'number') ? row0.MinValue.value : 0;
        const maxV = (row0.MaxValue && typeof row0.MaxValue.value === 'number') ? row0.MaxValue.value : 10;
        comp._step = minV;
        comp.cells['0:Value'] = minV;
        comp.setStepValue = (v) => {
            const clamped = Math.max(minV, Math.min(maxV, Math.round(Number(v))));
            const changed = clamped !== comp._step;
            comp._step = clamped;
            comp.cells['0:Value'] = clamped;
            if (changed) comp.emit('changed', clamped);
            return Promise.resolve();
        };
        comp.turn = (dir) => comp.setStepValue(comp._step + (dir > 0 ? 1 : -1));
        comp.on('action', (ev) => {
            if (ev && (ev.subType === 4 || ev.subType === 5)) {
                comp.setStepValue(comp._step + (ev.subType === 4 ? 1 : -1));
            }
        });
    }
    return comp;
}

function headUnit(stageDir, opts) {
    const o = opts || {};
    const out = o.dataDir;
    const jsDir = path.join(stageDir, 'source', 'javascript');
    const log = o.log || { info: console.log, warn: console.warn, error: console.error, debug: () => {} };
    const spec = readSpecFromStage(stageDir);
    const uiDesc = readUiDescription(stageDir);
    const runtimeMod = require(path.join(jsDir, 'lib', 'runtime.js'));
    const { HmiText } = require(path.join(jsDir, 'lib', 'hmi_text.js'));
    const { Settings, wireSettings } = runtimeMod;

    const hu = new EventEmitter();
    hu.spec = spec;
    hu.log = log;
    hu.handlers = {};
    hu.stack = [];

    const fresh = !fs.existsSync(path.join(out, 'settings.json'));
    const settings = hu.settings = new Settings(spec.settings, out, log);
    if (o.fresh) {
        try { fs.unlinkSync(settings.file); } catch (e) { /* ignore */ }
        settings.values = {};
        (spec.settings || []).forEach((s) => { settings.values[s.key] = s.default; });
        Object.assign(settings.values, { demo: 'on' }, o.sets);
    } else if (o.live) {
        if (fresh) settings.values.demo = 'on';
        if (o.sets) Object.assign(settings.values, o.sets);
    }

    // Build mock RHMI components from uiDescription.json
    const sharedBundle = hu.bundle = {
        strings: {},
        setStrings: (patch) => {
            Object.assign(sharedBundle.strings, patch || {});
            return Promise.resolve();
        },
    };
    try {
        const enPath = path.join(stageDir, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'en_GB.json');
        if (fs.existsSync(enPath)) Object.assign(sharedBundle.strings, JSON.parse(fs.readFileSync(enPath, 'utf8')));
    } catch (e) { /* ignore */ }
    const hmiText = hu.hmiText = new HmiText();
    const ddState = Object.create(null);
    const compsByName = Object.create(null);
    const containers = uiDesc.containers || {};
    Object.keys(containers).forEach((cid) => {
        const cont = containers[cid];
        if (cont && cont.name) {
            compsByName[cont.name] = createMockComponent(cont.name, Number(cid), cont, sharedBundle);
        }
        const sub = (cont && cont.components) || {};
        Object.keys(sub).forEach((compId) => {
            const cd = sub[compId];
            if (cd && cd.name) {
                compsByName[cd.name] = createMockComponent(cd.name, Number(compId), cd, sharedBundle);
            }
        });
    });

    const visible = Object.create(null);
    const visHandlers = [];
    const setVis = (stateName, on) => {
        if (visible[stateName] === on) return;
        visible[stateName] = on;
        const stComp = compsByName[stateName];
        if (stComp) stComp.emit('visible', { visible: on });
        visHandlers.forEach((fn) => { try { fn(stateName, on); } catch (e) { log.error(e); } });
    };

    const rhmi = new EventEmitter();
    rhmi.getByName = (name) => compsByName[name] || null;
    rhmi.openState = (stateName) => {
        const prev = hu.stack.length ? hu.stack[hu.stack.length - 1] : null;
        if (prev && prev !== stateName) setVis(prev, false);
        const idx = hu.stack.indexOf(stateName);
        if (idx >= 0) hu.stack.splice(idx, 1);
        hu.stack.push(stateName);
        setVis(stateName, true);
        return Promise.resolve();
    };
    rhmi.closeState = (stateName) => {
        const idx = hu.stack.indexOf(stateName);
        if (idx >= 0) hu.stack.splice(idx, 1);
        setVis(stateName, false);
        const top = hu.stack.length ? hu.stack[hu.stack.length - 1] : null;
        if (top) setVis(top, true);
        return Promise.resolve();
    };

    const sliderSteps = Object.create(null);
    const sliderDescs = Object.create(null);
    const ui = hu.ui = {
        rhmi,
        id8: false,
        comp: (name) => compsByName[name] || null,
        text: (name, txt, row, cell) => {
            const c = compsByName[name];
            return c ? c.setValue(row || 0, cell || 'Text', String(txt == null ? '' : txt), 'Text') : Promise.resolve();
        },
        cells: (name, row, obj) => {
            const c = compsByName[name];
            if (!c) return Promise.resolve();
            return Promise.all(Object.keys(obj).map((k) => c.setValue(row, k, obj[k], 'Text')));
        },
        selected: (name, row) => {
            const c = compsByName[name];
            return c ? c.setValue('SelectedItem', row, 'UInt') : Promise.resolve();
        },
        slider: (name, stepIdx, descriptionText) => {
            const c = compsByName[name];
            if (!c) return Promise.resolve();
            const tasks = [];
            if (descriptionText != null) {
                const desc = String(descriptionText);
                if (sliderDescs[name] !== desc) {
                    sliderDescs[name] = desc;
                    tasks.push(c.setValue(0, 'TextDescription', desc, 'Text'));
                }
            }
            if (typeof stepIdx === 'number' && isFinite(stepIdx)) {
                const step = Math.round(stepIdx);
                if (sliderSteps[name] !== step) {
                    sliderSteps[name] = step;
                    tasks.push(typeof c.setStepValue === 'function'
                        ? c.setStepValue(step)
                        : c.setValue(0, 'Value', step, 'SInt'));
                }
            }
            return Promise.all(tasks);
        },
        onSlider: (name, fn) => {
            hu.handlers[name] = fn;
            const c = compsByName[name];
            if (c) {
                c.on('changed', (step) => {
                    if (typeof step !== 'number' || !isFinite(step)) return;
                    if (step === sliderSteps[name]) return;
                    delete sliderSteps[name];
                    Promise.resolve().then(() => fn(step)).catch((e) => log.error('slider ' + name, e));
                });
            }
        },
        dropdown: (name, headerText, itemTexts, opts) => {
            const c = compsByName[name];
            if (!c) return Promise.resolve();
            const o = opts || {};
            const items = Array.isArray(itemTexts) ? itemTexts.map((x) => String(x == null ? '' : x)) : null;
            const hdr = headerText != null ? String(headerText) : null;
            const sig = (hdr == null ? '' : hdr) + '\x00' + (items ? items.join('\x00') : '');
            if (!o.force && ddState[name] === sig) return Promise.resolve();
            ddState[name] = sig;

            const setOpts = { reuseStaticSid: true, bundlePatched: Boolean(o.bundlePatched) };
            const tasks = [];
            if (hdr !== null) tasks.push(hmiText.set(c, name, null, 'HeaderText', hdr, setOpts));
            if (items) {
                items.forEach((t, i) => tasks.push(hmiText.set(c, name, i, 'ItemText', t, setOpts)));
            }
            return Promise.all(tasks);
        },
        rows: (name, n) => {
            const c = compsByName[name];
            return c ? c.setRowCount(n) : Promise.resolve();
        },
        visible: (name, on) => {
            const c = compsByName[name];
            return c ? c.setProperty('Visible', on ? 1 : 0, 'UInt') : Promise.resolve();
        },
        enabled: (name, on) => {
            const c = compsByName[name];
            return c ? c.setProperty('Enabled', on ? 1 : 0, 'UInt') : Promise.resolve();
        },
        checked: (name, on, row) => {
            const c = compsByName[name];
            return c ? c.setValue(row || 0, 'eParam_RowSelected', !!on, 'Bool') : Promise.resolve();
        },
        onClick: (name, fn) => {
            hu.handlers[name] = fn;
            const c = compsByName[name];
            if (c) {
                c.on('action', (ev) => {
                    Promise.resolve().then(() => fn(ev || {})).catch((e) => log.error('click ' + name, e));
                });
            }
        },
        open: (stateName) => rhmi.openState(stateName),
        close: (stateName) => rhmi.closeState(stateName),
        setEntryState: (stateName) => { hu.entryState = stateName; return Promise.resolve(); },
        isVisible: (stateName) => !!visible[stateName],
        hasFocus: () => true,
        onVisible: (fn) => visHandlers.push(fn),
        onFocus: () => {},
    };

    // Mock SOME/IP signals hub with hu.feed(iface, field, value)
    const watchers = [];
    const lastValues = Object.create(null);
    hu.feed = (iface, field, value) => {
        const key = iface + '::' + field;
        lastValues[key] = value;
        for (let i = 0; i < watchers.length; i++) {
            const w = watchers[i];
            if (!w.closed && w.iface === iface && w.handlers && typeof w.handlers[field] === 'function') {
                w.res.available = true;
                try { w.handlers[field](value); } catch (e) { log.warn(iface + '.' + field + ': ' + e); }
            }
        }
    };

    const signals = {
        watch: async (iface, instance, handlers) => {
            const res = { iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
            const entry = { iface, instance, handlers: handlers || {}, res, closed: false };
            res.shutdown = () => { entry.closed = true; return Promise.resolve(); };
            watchers.push(entry);
            Object.keys(entry.handlers).forEach((f) => {
                const key = iface + '::' + f;
                if (Object.prototype.hasOwnProperty.call(lastValues, key)) {
                    res.available = true;
                    try { entry.handlers[f](lastValues[key]); } catch (e) { log.warn(iface + '.' + f + ': ' + e); }
                }
            });
            return res;
        },
        watching: (iface) => watchers.filter((w) => !w.closed && w.iface === iface).length,
        proxy: async () => { throw new Error('no native someip in hu_mock'); },
        call: async () => { throw new Error('no native someip in hu_mock'); },
        on: async () => {},
        onAvailable: async () => {},
        hasNative: () => false,
    };

    const ctx = hu.ctx = {
        ui, settings, spec, dataDir: out, log, signals,
    };

    hu.start = () => {
        const mainName = (spec.screens && spec.screens[0] && spec.screens[0].name) || 'MAIN';
        const appJs = path.join(jsDir, 'app.js');
        const runtimeAbs = path.resolve(jsDir, 'lib', 'runtime.js');

        // Clear cached modules under stageDir so each test gets a clean app instance
        const prefix = path.resolve(stageDir) + path.sep;
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(prefix) === 0) delete require.cache[k];
        });

        const run = async (impl) => {
            if (impl && impl.background) {
                try { ctx.background = await impl.background(ctx); } catch (e) { log.error('background start', e); }
            }
            try { await wireSettings(ctx); } catch (e) { log.error('settings screen', e); }
            await ui.open(mainName);
            if (impl && impl.start) {
                try { await impl.start(ctx); } catch (e) { log.error('app start', e); }
            }
            return ctx;
        };

        const realLoad = Module._load;
        Module._load = function (req, parent, isMain) {
            if (parent && parent.filename && path.resolve(parent.filename) === path.resolve(appJs) &&
                (req === './lib/runtime' || req === './lib/runtime.js')) {
                return Object.assign({}, runtimeMod, { run });
            }
            if (req === runtimeAbs) {
                return Object.assign({}, runtimeMod, { run });
            }
            return realLoad.call(this, req, parent, isMain);
        };
        try {
            require(appJs);
        } finally {
            Module._load = realLoad;
        }
    };

    return hu;
}

module.exports = { headUnit };
