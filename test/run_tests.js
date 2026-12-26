#!/usr/bin/env node
'use strict';
/**
 * test/run_tests.js - Automated test suite for the thin Cluster+ OAP frontend,
 * daemon_client.js IPC v1 protocol, dual-component packaging, ES2017 gate,
 * end-user-first UI copy audit, and live cross-process cluster-plusd E2E tests.
 */

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'cluster_metrics');
const STAGE_DIR = path.join(ROOT, 'dist', 'cluster_metrics');
const KIT_DIR = path.resolve(process.env.MGU_KIT_DIR || path.join(ROOT, 'vendor', 'mgu-kit'));
const CHECK_ES2017_PATH = path.join(KIT_DIR, 'tools', 'check_es2017.js');

const { headUnit } = require('./hu_mock');
const { DaemonClient } = require(path.join(APP_DIR, 'daemon_client'));
const { CidUi } = require(path.join(APP_DIR, 'cid_ui'));
const { LogExporter, collectLogFiles, normalizeRemoteLogs, formatBytes, friendlyLocalSendError } = require(path.join(APP_DIR, 'log_exporter'));
const { resolveDisplayModes, migrateLegacyDisplayModes } = require(path.join(APP_DIR, 'lib', 'modes'));
const {
    resolveEffectiveVehicleType,
    isSettingVisibleForVehicle,
    filterOptionsForVehicle,
    resolveEffectiveOption,
    optionLabelForVehicle,
} = require(path.join(APP_DIR, 'lib', 'vehicle_settings'));
const {
    DEFAULT_WIDGET_ORDER,
    normalizeWidgetOrder,
    moveWidgetInOrder,
    isWidgetEnabled,
    isPersistableRightWidget,
} = require(path.join(APP_DIR, 'lib', 'widget_order'));
const i18n = require(path.join(APP_DIR, 'i18n'));

let passed = 0;
let skipped = 0;
let failed = 0;
const queue = [];

function test(name, fn) {
    queue.push({ name, fn });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(pred, timeoutMs, intervalMs) {
    const deadline = Date.now() + (timeoutMs || 3000);
    const step = intervalMs || 20;
    while (Date.now() < deadline) {
        if (pred()) return true;
        await sleep(step);
    }
    return Boolean(pred());
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'cluster-plus-test-'));
}

function rmDirSafe(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function createFakeSettings(overrides) {
    const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    const values = {};
    for (let i = 0; i < spec.settings.length; i++) {
        values[spec.settings[i].key] = spec.settings[i].default;
    }
    Object.assign(values, overrides || {});
    const listeners = [];
    return {
        schema: spec.settings,
        values,
        memoryOnly: true,
        get(k) { return values[k]; },
        set(k, v) {
            values[k] = v;
            for (let i = 0; i < listeners.length; i++) listeners[i](k, v);
        },
        item(k) { return spec.settings.find((s) => s.key === k) || null; },
        onChange(fn) { listeners.push(fn); },
    };
}

function createSpyCanvas() {
    const texts = [];
    const noop = () => {};
    return {
        texts,
        clearClip: noop,
        setClip: noop,
        clear: noop,
        fillRect: noop,
        strokeRect: noop,
        fillGradV: noop,
        fillGradH: noop,
        roundRect: noop,
        strokeRoundRect: noop,
        circle: noop,
        arc: noop,
        line: noop,
        polyline: noop,
        textWidth(str, size) { return String(str || '').length * (Number(size) || 20) * 0.55; },
        text(str) { texts.push(String(str == null ? '' : str)); return 0; },
        textClipped(str) { texts.push(String(str == null ? '' : str)); return 0; },
        wrapText(str) { return String(str || '').trim() ? [String(str).trim()] : []; },
    };
}

function startMockDaemonServer(sockPath, opts) {
    const o = opts || {};
    const receivedOps = [];
    const clients = new Set();
    let seq = 0;
    const settings = Object.assign({
        language: 'auto',
        clusterSlotMode: 'panel_only',
        hudMode: 'on',
        forceHud: false,
        driverProfileOwn: false,
        alertsEnabled: true,
        vehicle: 'auto',
        clusterLayout: 'auto',
        clusterCallYield: false,
        widgetMedia: true,
        mediaShowAlbum: false,
        widgetEfficiency: true,
        widgetPerformance: true,
        widgetHealth: true,
        widgetOrder: 'media,efficiency,performance,health',
        widgetStartupMode: 'last_used',
        lastRightWidget: '',
        hudNavMode: 'own_nav_minimap',
        hudNavAlerts: 'show_and_yield',
        hudLeftYield: 'auto',
        hudHeadway: 'full',
        hudRightSlot: 'auto',
        hudColorTheme: 'auto',
        hudNudgeX: 0,
        hudNudgeY: 0,
        clusterNudgeX: 0,
        clusterNudgeY: 0,
        gearDigitX: 1461,
        gearDigitWarnAck: false,
        unitSystem: 'auto',
        tempUnit: 'auto',
        evEffUnit: 'auto',
        fuelEffUnit: 'auto',
        pressUnit: 'auto',
        demo: 'auto',
    }, o.settings || {});
    let driverProfile = Object.assign({ profileId: null, shortId: '', own: false, knownProfiles: 0 }, o.driverProfile || {});
    let cal = {
        active: false, curve: 'outer', pointIdx: 0, step: 5, saved: false,
        isCustom: false, x: 1445, y: 110, count: 30, bottomY: 600,
        path: '/var/opt/cluster-plus/data/backdrop_calibration.json',
    };
    let alertPreview = { activeKeys: [], remSec: 0, dismissed: false, items: [] };

    function makeDiagRows() {
        const keys = [
            'DIAG_LANG', 'DIAG_RENDER', 'DIAG_PERF',
            'DIAG_NAV', 'DIAG_HUD_ALERTS', 'DIAG_HEADWAY', 'DIAG_MEDIA',
            'DIAG_CHARGING', 'DIAG_POWERTRAIN', 'DIAG_BATTERY', 'DIAG_TEMPS',
            'DIAG_BRAKE_ECU', 'DIAG_CHASSIS', 'DIAG_UDS',
        ];
        const rows = {};
        for (let i = 0; i < keys.length; i++) {
            rows[keys[i]] = { title: keys[i], detail: 'mock-ok-' + keys[i] };
        }
        return rows;
    }

    function makeSnapshot(mode) {
        seq += 1;
        const snap = {
            type: 'snapshot',
            seq,
            mode: mode || 'hub',
            settings: Object.assign({}, settings),
            driverProfile: Object.assign({}, driverProfile),
            units: { system: 'us', tempUnit: 'F', speedUnit: 'mph', distUnit: 'mi', fuelEffUnit: 'mpg_us', evEffUnit: 'mi_kwh', pressUnit: 'psi' },
            lang: 'en',
            displayLanguage: { valid: true, enumName: 'ENGLISCH__US', locale: 'en-US', appLang: 'en', source: 'HMIContext' },
            profile: {
                vehicleType: o.vehicleType || 'phev',
                detectedType: o.vehicleType || 'phev',
                chassis: 'G30',
                detectionSource: 'mock',
                manualGearbox: false,
                hasHud: o.hudAvailable !== false,
                detectedHasHud: o.hudAvailable !== false,
                mode: 'hybrid',
                activeAlertsCount: 0,
                topAlertLabel: null,
            },
            telemetry: {
                demo: false,
                driveMode: o.driveMode || 'comfort',
                readingUds: false,
                probeRemainingSec: 0,
                probeSavedPath: null,
                stage: 'D',
                gear: 4,
                soc: 74,
                oilTempC: 92,
            },
            renderSummary: {
                ready: true,
                connected: true,
                conflictSlot: null,
                panelSlot: '0x203',
                hero: { value: '3.8', unit: 'mi/kWh' },
                subText: '18.5 kW',
                inNormalD: true,
                isCharging: false,
                showMapOverlay: false,
                hudYieldedToNav: false,
                hudYieldReason: null,
                wocHudOverlay: false,
                showHudAlertCard: false,
                hudNavAlertTitle: null,
                showOwnHudNav: false,
                rightWidgetPage: 'media',
                alertDismissed: false,
            },
            alertPreview: Object.assign({}, alertPreview),
        };
        if (mode === 'cal') snap.cal = Object.assign({}, cal);
        if (mode === 'diag') snap.diag = { rows: makeDiagRows() };
        return snap;
    }

    const server = net.createServer((sock) => {
        clients.add(sock);
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
            buf += chunk;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                let req;
                try { req = JSON.parse(line); } catch (e) { continue; }
                receivedOps.push(req);
                const rid = req.rid || '';
                const send = (obj) => {
                    try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ }
                };
                if (req.op === 'hello') {
                    send({
                        type: 'reply', rid, ok: true, api: 1, version: '0.10.9',
                        vehicleType: o.vehicleType || 'phev',
                        detectedVehicleType: o.vehicleType || 'phev',
                        chassis: 'G30',
                        manualGearbox: false,
                        hudAvailable: o.hudAvailable !== false,
                        detectedHasHud: o.hudAvailable !== false,
                        displayLanguage: { valid: true, enumName: 'ENGLISCH__US', locale: 'en-US', appLang: 'en', source: 'HMIContext' },
                        driverProfile: Object.assign({}, driverProfile),
                        settings: Object.assign({}, settings),
                        capabilities: ['settings_v1', 'hud_v9', 'backdrop_cal', 'alert_preview', 'uds_read', 'probe_30s', 'log_export'],
                    });
                } else if (req.op === 'subscribe_ui') {
                    const m = req.mode || 'hub';
                    if (m === 'cal') cal.active = true;
                    const rep = { type: 'reply', rid, ok: true, mode: m };
                    if (m !== 'off') rep.snapshot = makeSnapshot(m);
                    send(rep);
                } else if (req.op === 'set_setting') {
                    if (req.key === 'driverProfileOwn' && req.value === true && !driverProfile.profileId) {
                        send({ type: 'reply', rid, ok: false, code: 'no_driver_profile', error: 'no active BMW driver profile' });
                    } else if (req.key === 'unknownKey') {
                        send({ type: 'reply', rid, ok: false, code: 'invalid_setting', error: 'unknown setting' });
                    } else {
                        settings[req.key] = req.value;
                        send({ type: 'reply', rid, ok: true, key: req.key, value: req.value, settings: Object.assign({}, settings), driverProfile });
                    }
                } else if (req.op === 'set_settings') {
                    Object.assign(settings, req.values || {});
                    send({ type: 'reply', rid, ok: true, settings: Object.assign({}, settings), driverProfile });
                } else if (req.op === 'reset_widget_order') {
                    settings.widgetOrder = DEFAULT_WIDGET_ORDER.join(',');
                    send({ type: 'reply', rid, ok: true, widgetOrder: settings.widgetOrder, settings: Object.assign({}, settings) });
                } else if (req.op === 'backdrop_cal') {
                    if (req.action === 'set_active') cal.active = Boolean(req.active);
                    else if (req.action === 'set_curve' && req.curve) cal.curve = req.curve;
                    else if (req.action === 'set_step' && req.step) cal.step = req.step;
                    else if (req.action === 'nudge') { cal.x += (req.dx || 0); cal.y += (req.dy || 0); }
                    else if (req.action === 'save') cal.saved = true;
                    else if (req.action === 'reset') { cal.x = 1445; cal.y = 110; cal.saved = false; }
                    send({ type: 'reply', rid, ok: true, cal: Object.assign({}, cal) });
                } else if (req.op === 'set_alert_preview') {
                    if (!req.key) {
                        alertPreview = { activeKeys: [], remSec: 0, dismissed: false, items: [] };
                    } else {
                        const idx = alertPreview.activeKeys.indexOf(req.key);
                        if (idx >= 0) alertPreview.activeKeys.splice(idx, 1);
                        else alertPreview.activeKeys.push(req.key);
                        alertPreview.remSec = alertPreview.activeKeys.length ? 30 : 0;
                        alertPreview.items = alertPreview.activeKeys.map((k) => ({
                            key: k, title: k.toUpperCase(), hudText: k, label: k,
                            severity: 'amber', isHudNav: k.indexOf('nav_') === 0,
                        }));
                    }
                    send({ type: 'reply', rid, ok: true, alertPreview: Object.assign({}, alertPreview) });
                } else if (req.op === 'trigger_uds_read') {
                    send({ type: 'reply', rid, ok: true, reading: true });
                } else if (req.op === 'start_probe_30s') {
                    send({ type: 'reply', rid, ok: true, probeRemainingSec: req.durationSec || 30, probePath: '/var/opt/cluster-plus/data/brake-probe.log' });
                } else if (req.op === 'get_logs') {
                    send({
                        type: 'reply', rid, ok: true,
                        dataDir: '/var/opt/cluster-plus/data',
                        primaryPath: '/var/opt/cluster-plus/data/cluster_plus.log',
                        files: [
                            { name: 'cluster_plus.log', path: '/var/opt/cluster-plus/data/cluster_plus.log', size: 2048, mimeType: 'text/plain' },
                        ],
                        totalBytes: 2048,
                    });
                } else if (req.op === 'clear_position_guide') {
                    send({ type: 'reply', rid, ok: true });
                } else {
                    send({ type: 'reply', rid, ok: false, code: 'unknown_op', error: 'unknown op' });
                }
            }
        });
        sock.on('close', () => clients.delete(sock));
    });

    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(sockPath, () => {
            resolve({
                server,
                receivedOps,
                settings,
                clients,
                pushSnapshot(mode) {
                    const snap = makeSnapshot(mode || 'hub');
                    const line = JSON.stringify(snap) + '\n';
                    clients.forEach((s) => { try { s.write(line); } catch (e) { /* ignore */ } });
                    return snap;
                },
                close() {
                    return new Promise((res) => {
                        clients.forEach((s) => { try { s.destroy(); } catch (e) { /* ignore */ } });
                        server.close(() => res());
                    });
                },
            });
        });
    });
}

function findCompiledDaemonBinary() {
    if (process.env.CLUSTER_PLUSD_BIN) {
        return fs.existsSync(process.env.CLUSTER_PLUSD_BIN) ? process.env.CLUSTER_PLUSD_BIN : null;
    }
    const candidates = [
        path.join(ROOT, 'daemon', 'target', 'release', 'cluster-plusd'),
        path.join(ROOT, 'daemon', 'target', 'debug', 'cluster-plusd'),
        path.join(ROOT, 'daemon', 'build', 'host', 'cluster-plusd'),
    ];
    for (let i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) return candidates[i];
    }
    return null;
}

// ============================================================================
// 1. PACKAGING, DUAL-COMPONENT MANIFEST & STRICT ES2017 GATE
// ============================================================================

test('dual-component mgu-repo.json declares cluster-plusd tool + cluster_metrics app', () => {
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
    assert.strictEqual(repo.schema, 1);
    assert(Array.isArray(repo.components), 'mgu-repo.json must use components[]');
    const tool = repo.components.find((c) => c.id === 'cluster-plusd');
    const app = repo.components.find((c) => c.id === 'cluster_metrics');
    assert(tool, 'cluster-plusd tool component missing');
    assert(app, 'cluster_metrics app component missing');
    assert.strictEqual(tool.kind, 'tool');
    assert.strictEqual(tool.path, 'daemon');
    assert.strictEqual(tool.build.node, 'scripts/pack_tool.js');
    assert.strictEqual(app.kind, 'app');
    assert.strictEqual(app.path, 'apps/cluster_metrics');
    assert.strictEqual(app.requires['cluster-render'], '0.4.0');
    assert(app.requires['cluster-plusd'], 'cluster_metrics must require cluster-plusd');
});

test('app.json is thin on-demand manifest with zero SOME/IP signals and v9 HUD settings', () => {
    const app = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    assert.strictEqual(app.startType, 'manually');
    assert.strictEqual(app.autostart, undefined);
    assert.deepStrictEqual(app.kitModules || [], []);
    assert.deepStrictEqual(app.signals || {}, {});
    assert.strictEqual(app.config, undefined);
    assert.strictEqual(app.requires['cluster-render'], '0.4.0');
    assert(app.requires['cluster-plusd'], 'app.json must require cluster-plusd');

    const keys = app.settings.map((s) => s.key);
    ['hudRightSlot', 'hudColorTheme', 'hudLeftYield', 'widgetOrder'].forEach((k) => {
        assert(keys.indexOf(k) >= 0, 'Missing setting key in app.json: ' + k);
    });
    const hudScreen = app.screens.find((s) => s.name === 'HUD');
    assert(hudScreen, 'HUD screen missing');
    assert(hudScreen.settings.indexOf('hudRightSlot') >= 0);
    assert(hudScreen.settings.indexOf('hudColorTheme') >= 0);
    assert(hudScreen.settings.indexOf('hudLeftYield') >= 0);
});

test('thin main.js has zero background runtime, SOME/IP, UDS, or cluster-render imports', () => {
    const src = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
    assert(!/\bbackground\s*\(/.test(src), 'main.js must not register mgu.run background()');
    assert(!/\bsetInterval\s*\(/.test(src), 'main.js must not create background setInterval timers');
    const forbidden = [
        './signals', './overlay_renderer', './hud_nav_renderer', './media_tracker',
        './nav_tracker', './hud_alert_tracker', './efficiency', './vehicle_profile',
        './car_schematic', './image_decode', './perf_sampler', './driver_profile',
        './units', 'cluster_render_client', 'readonly-diag', 'dids',
    ];
    for (let i = 0; i < forbidden.length; i++) {
        assert(src.indexOf(forbidden[i]) < 0, 'main.js must not reference ' + forbidden[i]);
    }
});

test('ES2017 syntax & Node 8.16.2 API gate passes on all app JS files and built .tgz', () => {
    assert(fs.existsSync(CHECK_ES2017_PATH), 'check_es2017.js missing at ' + CHECK_ES2017_PATH);
    const jsFiles = [];
    const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        const entries = fs.readdirSync(dir);
        for (let i = 0; i < entries.length; i++) {
            const p = path.join(dir, entries[i]);
            const st = fs.statSync(p);
            if (st.isDirectory()) walk(p);
            else if (entries[i].endsWith('.js')) jsFiles.push(p);
        }
    };
    walk(APP_DIR);
    assert(jsFiles.length >= 8, 'expected thin app JS files');
    cp.execFileSync(process.execPath, [CHECK_ES2017_PATH].concat(jsFiles), { stdio: 'pipe' });

    const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    const tgzPath = path.join(ROOT, 'dist', 'cluster_metrics@' + appSpec.version + '.tgz');
    assert(fs.existsSync(tgzPath), 'built package missing (run npm run build first): ' + tgzPath);

    const listing = cp.execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    const pkgRaw = cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/package.json'], { encoding: 'utf8' });
    const pkg = JSON.parse(pkgRaw);
    assert.strictEqual(pkg.mguAppStartType, 'manually');

    const manifestRaw = cp.execFileSync('tar', ['-xOzf', tgzPath, 'package/manifest.json'], { encoding: 'utf8' });
    const manifest = JSON.parse(manifestRaw);
    assert(!manifest.proxies['com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu'], 'thin OAP must not declare InternalTasu proxy');
    assert(!manifest.proxies['de.bmw.infotainment.vehicle.CDS'], 'thin OAP must not declare CDS telemetry proxy');

    // Verify dead legacy background JS modules are completely absent from apps/ and .tgz
    const deadAppModules = [
        'signals.js', 'overlay_renderer.js', 'hud_nav_renderer.js', 'media_tracker.js',
        'nav_tracker.js', 'hud_alert_tracker.js', 'efficiency.js', 'vehicle_profile.js',
        'car_schematic.js', 'image_decode.js', 'perf_sampler.js', 'driver_profile.js',
        'units.js',
    ];
    const deadUpstreamModules = [
        'cluster_render_client.js', 'redline_nav.js', 'redline_hud_nav.js', 'jpeg_decoder.js',
    ];
    for (let i = 0; i < deadAppModules.length; i++) {
        assert(!fs.existsSync(path.join(APP_DIR, deadAppModules[i])), 'dead background module still on disk: ' + deadAppModules[i]);
        assert(listing.indexOf('package/javascript/' + deadAppModules[i]) < 0, 'dead background module packed in .tgz: ' + deadAppModules[i]);
    }
    for (let i = 0; i < deadUpstreamModules.length; i++) {
        assert(!fs.existsSync(path.join(APP_DIR, 'lib', 'upstream', deadUpstreamModules[i])), 'dead upstream module still on disk: ' + deadUpstreamModules[i]);
        assert(listing.indexOf('package/javascript/lib/upstream/' + deadUpstreamModules[i]) < 0, 'dead upstream module packed in .tgz: ' + deadUpstreamModules[i]);
    }
    // Verify optional UDS/sleep kit modules are NOT bundled in thin app
    ['readonly-diag.js', 'dids.js', 'diag.js', 'condition.js'].forEach((kMod) => {
        assert(listing.indexOf('package/javascript/kit/' + kMod) < 0, 'unexpected optional kit module in thin app: ' + kMod);
    });

    // Verify every .js file packed inside .tgz passes Node 8.16.2 ES2017 check
    const tmp = makeTempDir('cm-tgz-es2017-');
    try {
        const tgzJs = listing.filter((l) => l.endsWith('.js') && l.indexOf('node_modules/') < 0);
        assert(tgzJs.length >= 10, 'expected JS entries in .tgz');
        const extracted = [];
        for (let i = 0; i < tgzJs.length; i++) {
            const content = cp.execFileSync('tar', ['-xOzf', tgzPath, tgzJs[i]], { encoding: 'utf8' });
            const outPath = path.join(tmp, tgzJs[i]);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, content, 'utf8');
            extracted.push(outPath);
        }
        cp.execFileSync(process.execPath, [CHECK_ES2017_PATH].concat(extracted), { stdio: 'pipe' });
    } finally {
        rmDirSafe(tmp);
    }
});

// ============================================================================
// 2. DAEMON CLIENT IPC v1 UNIT TESTS (MOCK UNIX SOCKET)
// ============================================================================

test('DaemonClient stays completely idle until open(), completes hello + subscribe_ui, and closes cleanly on disconnect()', async () => {
    const tmp = makeTempDir('cm-dc-');
    const sockPath = path.join(tmp, 'control.sock');
    const mock = await startMockDaemonServer(sockPath);
    const client = new DaemonClient({ socketPath: sockPath, clientVersion: '0.10.9', initialReconnectMs: 80, maxReconnectMs: 200 });
    try {
        assert.strictEqual(client.isOpen(), false);
        assert.strictEqual(client.status, 'idle');
        assert.strictEqual(mock.receivedOps.length, 0);

        client.open('hub');
        const ok = await waitFor(() => client.isConnected() && client.snapshot !== null, 2000);
        assert(ok, 'client did not complete hello + subscribe_ui');
        assert.strictEqual(client.status, 'connected');
        assert.strictEqual(client.helloInfo.api, 1);
        assert.strictEqual(client.settings.hudRightSlot, 'auto');
        assert.strictEqual(client.settings.hudColorTheme, 'auto');
        assert.strictEqual(client.settings.hudLeftYield, 'auto');

        // set_setting, set_settings, reset_widget_order
        const r1 = await client.setSetting('hudColorTheme', 'cyan');
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(client.settings.hudColorTheme, 'cyan');

        const r2 = await client.setSettings({ hudNudgeX: 10, hudNudgeY: -20 });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(client.settings.hudNudgeX, 10);
        assert.strictEqual(client.settings.hudNudgeY, -20);

        const r3 = await client.resetWidgetOrder();
        assert.strictEqual(r3.widgetOrder, 'media,efficiency,performance,health');

        // backdrop_cal
        const calR = await client.backdropCal({ action: 'set_step', step: 15 });
        assert.strictEqual(calR.cal.step, 15);

        // set_alert_preview
        const apR = await client.setAlertPreview('tpms_low');
        assert.deepStrictEqual(apR.alertPreview.activeKeys, ['tpms_low']);
        const apClr = await client.setAlertPreview(null);
        assert.deepStrictEqual(apClr.alertPreview.activeKeys, []);

        // trigger_uds_read, start_probe_30s, get_logs, clear_position_guide
        assert.strictEqual((await client.triggerUdsRead()).reading, true);
        assert.strictEqual((await client.startProbe30s(30)).probeRemainingSec, 30);
        const logs = await client.getLogs();
        assert.strictEqual(logs.primaryPath, '/var/opt/cluster-plus/data/cluster_plus.log');
        assert.strictEqual((await client.clearPositionGuide()).ok, true);

        // Switch UI mode to diag & receive diag rows
        const diagR = await client.setUiMode('diag');
        assert.strictEqual(diagR.mode, 'diag');
        assert(client.snapshot.diag && client.snapshot.diag.rows.DIAG_RENDER, 'diag rows missing');

        // Error propagation (no_driver_profile)
        let errCode = '';
        try {
            await client.setSetting('driverProfileOwn', true);
        } catch (err) {
            errCode = err.code;
        }
        assert.strictEqual(errCode, 'no_driver_profile');

        // Disconnect sends subscribe_ui mode="off" and closes cleanly
        client.disconnect();
        assert.strictEqual(client.isOpen(), false);
        assert.strictEqual(client.status, 'idle');
        const gotOff = await waitFor(() => mock.receivedOps.some((o) => o.op === 'subscribe_ui' && o.mode === 'off'), 1500);
        assert(gotOff, 'disconnect must send subscribe_ui off');
    } finally {
        client.close();
        await mock.close();
        rmDirSafe(tmp);
    }
});

test('DaemonClient transitions cleanly to unavailable when service is stopped and reconnects when started', async () => {
    const tmp = makeTempDir('cm-degraded-');
    const sockPath = path.join(tmp, 'control.sock');
    const statuses = [];
    const client = new DaemonClient({ socketPath: sockPath, initialReconnectMs: 120, maxReconnectMs: 250 });
    client.on('status', (s) => statuses.push(s));
    let mock = null;
    try {
        client.open('hub');
        const unavail = await waitFor(() => client.status === 'unavailable', 2000);
        assert(unavail, 'expected unavailable status when socket missing; got ' + statuses.join(','));
        assert(statuses.indexOf('connecting') >= 0);

        // Start daemon now and verify automatic/retry recovery
        mock = await startMockDaemonServer(sockPath);
        client.retryNow();
        const recovered = await waitFor(() => client.isConnected(), 2000);
        assert(recovered, 'client did not recover when daemon started');
        assert.strictEqual(client.status, 'connected');
    } finally {
        client.close();
        if (mock) await mock.close();
        rmDirSafe(tmp);
    }
});

// ============================================================================
// 3. v9 HUD SETTINGS, VEHICLE ADAPTATION, MODES & WIDGET ORDER
// ============================================================================

test('vehicle_settings adapts hudRightSlot cleanly across PHEV, ICE, and BEV', () => {
    const allOpts = [
        ['auto', 'Auto (Adaptive)'],
        ['power', 'Power Only'],
        ['rpm_boost', 'RPM + Boost'],
        ['rpm_torque', 'RPM + Torque'],
        ['hv_soc', 'HV Battery %'],
        ['oil_coolant', 'Oil / Coolant'],
        ['off', 'Off'],
    ];
    const phevVals = filterOptionsForVehicle('hudRightSlot', allOpts, 'phev').map((x) => x[0]);
    const iceVals = filterOptionsForVehicle('hudRightSlot', allOpts, 'ice').map((x) => x[0]);
    const bevVals = filterOptionsForVehicle('hudRightSlot', allOpts, 'bev').map((x) => x[0]);

    assert.strictEqual(phevVals.length, 7);
    assert(iceVals.indexOf('hv_soc') < 0, 'ICE must hide hv_soc');
    assert(iceVals.indexOf('rpm_boost') >= 0);
    assert(bevVals.indexOf('rpm_boost') < 0, 'BEV must hide rpm_boost');
    assert(bevVals.indexOf('oil_coolant') < 0, 'BEV must hide oil_coolant');
    assert(bevVals.indexOf('hv_soc') >= 0);

    assert.strictEqual(resolveEffectiveOption('hudRightSlot', 'hv_soc', 'ice'), 'auto');
    assert.strictEqual(resolveEffectiveOption('hudRightSlot', 'rpm_boost', 'bev'), 'auto');
    assert.strictEqual(resolveEffectiveOption('hudRightSlot', 'power', 'bev'), 'power');

    const iceLbl = optionLabelForVehicle('hudRightSlot', 'auto', 'Auto (Adaptive)', 'ice', 'en', i18n.tr, i18n.trRhmi);
    const bevLbl = optionLabelForVehicle('hudRightSlot', 'auto', 'Auto (Adaptive)', 'bev', 'en', i18n.tr, i18n.trRhmi);
    assert.strictEqual(iceLbl, 'Auto (RPM & Boost)');
    assert.strictEqual(bevLbl, 'Auto (Electric power)');
});

test('widget_order & modes helpers normalize legacy keys and resolve display states', () => {
    assert.deepStrictEqual(normalizeWidgetOrder('trip,thermals,tpms,media'), ['efficiency', 'performance', 'health', 'media']);
    assert.deepStrictEqual(moveWidgetInOrder(DEFAULT_WIDGET_ORDER, 0, 2), ['efficiency', 'performance', 'media', 'health']);
    assert.strictEqual(isWidgetEnabled('media', { widgetMedia: false }), false);
    assert.strictEqual(isPersistableRightWidget('health'), true);
    assert.strictEqual(isPersistableRightWidget('off'), false);

    const m1 = resolveDisplayModes({ clusterSlotMode: 'off', hudMode: 'on', alertsEnabled: true }, { hudAvailable: true });
    assert.strictEqual(m1.wantCluster, false);
    assert.strictEqual(m1.wantHud, true);
    assert.strictEqual(m1.anyDisplayOn, true);

    const legacy = { values: { enabled: false, displayTarget: 'cluster', smartAlerts: false } };
    assert.strictEqual(migrateLegacyDisplayModes(legacy), true);
    assert.strictEqual(legacy.values.clusterSlotMode, 'off');
    assert.strictEqual(legacy.values.hudMode, 'off');
    assert.strictEqual(legacy.values.alertsEnabled, false);
});

// ============================================================================
// 4. CID GPU UI DEGRADED BANNER, v9 HUD CONTROLS & LOG EXPORTER
// ============================================================================

test('CidUi renders calm end-user degraded service banners (starting & unavailable + Retry) across all 4 locales', () => {
    const fakeSettings = createFakeSettings();
    let svcStatus = 'connecting';
    let retryClicks = 0;
    let uiModes = [];
    const cid = new CidUi({
        settings: fakeSettings,
        version: '0.10.9',
        gpu: { on() {}, connect() {}, close() {}, ready: false, native: false },
        getServiceStatus: () => svcStatus,
        actions: {
            retryService: () => { retryClicks++; },
            onUiModeChange: (m) => uiModes.push(m),
        },
    });

    // 1. Connecting banner (EN)
    const spy1 = createSpyCanvas();
    cid.renderToSurface(spy1);
    assert(spy1.texts.some((t) => t.indexOf('Cluster+ service is starting...') >= 0), 'missing starting banner');
    assert(!spy1.texts.some((t) => /control\.sock|ENOENT|daemon|IPC/i.test(t)), 'banner leaked engineering text');

    // 2. Unavailable banner + Retry hit (EN)
    svcStatus = 'unavailable';
    const spy2 = createSpyCanvas();
    cid.renderToSurface(spy2);
    assert(spy2.texts.some((t) => t.indexOf('Cluster+ background service is not running') >= 0), 'missing unavailable banner');
    const retryHit = cid.hits.find((h) => h.w === 148 && h.h === 40);
    assert(retryHit, 'Retry button hit missing on unavailable banner');
    retryHit.action();
    assert.strictEqual(retryClicks, 1);

    // 3. Verify HUD Detail renders new v9 HUD settings and does not show legacy hudLine1/2/3
    svcStatus = 'connected';
    cid.openView('hud');
    const spyHud = createSpyCanvas();
    cid.renderToSurface(spyHud);
    assert(spyHud.texts.some((t) => t.indexOf('Right telemetry slot') >= 0), 'missing hudRightSlot row');
    assert(spyHud.texts.some((t) => t.indexOf('HUD accent color') >= 0), 'missing hudColorTheme row');
    assert(spyHud.texts.some((t) => t.indexOf('Left-side layout') >= 0), 'missing hudLeftYield row');

    // 4. Verify localized degraded banners in ES, ZH-CN, RU
    const expectedTitles = {
        es: 'El servicio en segundo plano de Cluster+ no está en ejecución',
        'zh-CN': 'Cluster+ 后台服务未运行',
        ru: 'Фоновая служба Cluster+ не запущена',
    };
    svcStatus = 'unavailable';
    Object.keys(expectedTitles).forEach((langCode) => {
        cid.getLang = () => langCode;
        const spyL = createSpyCanvas();
        cid.renderToSurface(spyL);
        assert(
            spyL.texts.some((t) => t.indexOf(expectedTitles[langCode]) >= 0),
            'missing localized unavailable banner for ' + langCode
        );
    });
});

test('CidUi routes UI mode switches, v9 HUD pickers, and atomic batch resets cleanly', () => {
    const fakeSettings = createFakeSettings();
    const uiModes = [];
    const batches = [];
    let resetOrderCalls = 0;
    const cid = new CidUi({
        settings: fakeSettings,
        version: '0.10.9',
        gpu: { on() {}, connect() {}, close() {}, ready: false, native: false },
        actions: {
            onUiModeChange: (m) => uiModes.push(m),
            setSettings: (map) => batches.push(map),
            resetWidgetOrder: () => { resetOrderCalls++; },
        },
    });
    cid.shown = true;

    // Switching views notifies exact daemon UI modes
    cid.openView('diag');
    cid.openView('cluster');
    cid.setClusterSub('cal');
    cid.setClusterSub('widgets');
    assert.deepStrictEqual(uiModes, ['diag', 'hub', 'cal', 'hub']);

    // Open HUD pickers for hudRightSlot, hudColorTheme, hudLeftYield & verify option lists
    cid.openView('hud');
    cid.openPicker('hudRightSlot', 'Right telemetry slot');
    assert.strictEqual(cid.picker.opts.length, 7);
    cid.openPicker('hudColorTheme', 'HUD accent color');
    assert.strictEqual(cid.picker.opts.length, 5);
    cid.openPicker('hudLeftYield', 'Left-side layout');
    assert.strictEqual(cid.picker.opts.length, 3);
    cid.closeOverlay();

    // Atomic batch reset helper
    cid._setSettingsBatch({ hudNudgeX: 0, hudNudgeY: 0 });
    assert.deepStrictEqual(batches, [{ hudNudgeX: 0, hudNudgeY: 0 }]);

    // Widget order reset routes through resetWidgetOrder action
    cid.openView('cluster');
    cid.setClusterSub('widgets');
    const spyW = createSpyCanvas();
    cid.renderToSurface(spyW);
    const resetHit = cid.hits.find((h) => h.y >= 90 && h.y <= 130 && h.x > 1000);
    assert(resetHit, 'Reset widget order header hit missing');
    resetHit.action();
    assert.strictEqual(resetOrderCalls, 1);
});

test('Thin OAP RHMI fallback displays calm degraded banner when daemon socket is absent', async () => {
    const tmp = makeTempDir('cm-hu-down-');
    const missingSock = path.join(tmp, 'does-not-exist.sock');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const prevSock = process.env.CLUSTER_PLUSD_SOCK;
    const prevNoCid = process.env.CLUSTER_METRICS_NO_CID_UI;
    process.env.CLUSTER_PLUSD_SOCK = missingSock;
    process.env.CLUSTER_METRICS_NO_CID_UI = '1';

    let hu = null;
    try {
        hu = headUnit(STAGE_DIR, { dataDir, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        hu.start();
        const down = await waitFor(() => hu.ctx.daemon && hu.ctx.daemon.status === 'unavailable', 2500);
        assert(down, 'expected daemon status unavailable when socket missing');
        const row1 = hu.ui.comp('STATUS_SUMMARY').cells['0:Text1stRow'] || '';
        const row2 = hu.ui.comp('STATUS_SUMMARY').cells['0:Text2ndRow'] || '';
        assert.strictEqual(row1, 'Cluster+ background service is not running');
        assert(!/control\.sock|ENOENT|daemon|IPC/i.test(row1 + ' ' + row2), 'RHMI status leaked internal error: ' + row1 + ' / ' + row2);
    } finally {
        if (hu && hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
        if (prevSock === undefined) delete process.env.CLUSTER_PLUSD_SOCK;
        else process.env.CLUSTER_PLUSD_SOCK = prevSock;
        if (prevNoCid === undefined) delete process.env.CLUSTER_METRICS_NO_CID_UI;
        else process.env.CLUSTER_METRICS_NO_CID_UI = prevNoCid;
        rmDirSafe(tmp);
    }
});

test('LogExporter fetches daemon-reported log paths via fetchLogInfo (get_logs)', async () => {
    let fetchCalls = 0;
    const exp = new LogExporter({
        dataDir: '/nonexistent/fallback',
        localsend: {
            probeService: () => Promise.resolve({ available: false, compatible: false }),
            LocalSendClient: null,
        },
        fetchLogInfo: () => {
            fetchCalls++;
            return Promise.resolve({
                dataDir: '/var/opt/cluster-plus/data',
                primaryPath: '/var/opt/cluster-plus/data/cluster_plus.log',
                files: [
                    { name: 'cluster_plus.log', path: '/var/opt/cluster-plus/data/cluster_plus.log', size: 4096, mimeType: 'text/plain' },
                    { name: 'hud-alerts.jsonl', path: '/var/opt/cluster-plus/data/hud-alerts.jsonl', size: 512, mimeType: 'text/plain' },
                ],
                totalBytes: 4608,
            });
        },
    });
    const st = await exp.open();
    assert.strictEqual(fetchCalls, 1);
    assert.strictEqual(st.phase, 'unavailable');
    assert.strictEqual(st.primaryPath, '/var/opt/cluster-plus/data/cluster_plus.log');
    assert.strictEqual(st.files.length, 2);
    assert.strictEqual(st.totalBytes, 4608);
    assert.strictEqual(formatBytes(4608), '4.5 KB');
    assert(friendlyLocalSendError('network_unavailable', 'en', i18n.tr).indexOf('Wi-Fi') >= 0);
    exp.close();
});

// ============================================================================
// 5. LOCALIZATION PARITY & END-USER-FIRST UI COPY AUDIT
// ============================================================================

test('EN/ES/ZH-CN/RU locales have complete v9 HUD & service status coverage with zero engineering leaks', () => {
    const requiredRuntime = [
        'cid.hdr.hudDisplay', 'cid.desc.hudRightSlot', 'cid.desc.hudColorTheme', 'cid.desc.hudLeftYield',
        'cid.opt.autoAdaptive', 'cid.opt.autoRpmBoost', 'cid.opt.autoEvPower',
        'cid.svc.startingTitle', 'cid.svc.startingSub', 'cid.svc.unavailableTitle',
        'cid.svc.unavailableSub', 'cid.svc.retry', 'cid.svc.unavailableToast',
    ];
    const requiredRhmi = [
        'Display & Theme', 'Right telemetry slot', 'Auto (Adaptive)', 'Power Only',
        'RPM + Boost', 'RPM + Torque', 'Oil / Coolant', 'HUD accent color',
        'Auto (Follow Driving Mode)', 'Platinum Neutral', 'Electric Cyan',
        'Classic BMW Amber', 'Racing Crimson', 'Left-side layout',
        'Always yield left', 'Always full width',
    ];
    const forbiddenNonDiagRe = /(control\.sock|\bENOENT\b|\bECONNREFUSED\b|\bdaemon\b|\bIPC\b|\bprotocol\b|\bv9\b|\brewrite\b|cluster-plusd|\bSOME\/IP\b)/i;

    ['es', 'zh-CN', 'ru'].forEach((lang) => {
        const cat = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'locales', lang + '.json'), 'utf8'));
        requiredRuntime.forEach((k) => {
            assert(cat.runtime && cat.runtime[k], lang + '.json missing runtime key ' + k);
        });
        requiredRhmi.forEach((k) => {
            assert(cat.rhmi && cat.rhmi[k], lang + '.json missing rhmi key ' + k);
        });
        Object.keys(cat.runtime).forEach((k) => {
            if (k.indexOf('ui.diag.') === 0 || k.indexOf('cid.log.') === 0) return;
            assert(!forbiddenNonDiagRe.test(cat.runtime[k]), lang + ' runtime[' + k + '] leaks internal term: ' + cat.runtime[k]);
        });
        Object.keys(cat.rhmi).forEach((k) => {
            if (/^DIAG_|DSC|UDS|GapVehicleAhead|cluster-render|mgu-render|readonly-diag/i.test(k)) return;
            assert(!forbiddenNonDiagRe.test(cat.rhmi[k]), lang + ' rhmi[' + k + '] leaks internal term: ' + cat.rhmi[k]);
        });
    });

    // Also audit non-diag app.json user-facing labels/options
    const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    appSpec.settings.forEach((s) => {
        if (s.label) assert(!forbiddenNonDiagRe.test(s.label), 'app.json setting label leaks term: ' + s.label);
        (s.options || []).forEach((o) => {
            assert(!forbiddenNonDiagRe.test(o[1]), 'app.json option leaks term: ' + o[1]);
        });
    });
});

// ============================================================================
// 6. THIN OAP APP LIFECYCLE IN hu_mock (ZERO BACKGROUND ACTIVITY + MOCK IPC)
// ============================================================================

test('Thin OAP app in hu_mock connects ONLY while visible, runs zero SOME/IP watches, and disconnects on hide', async () => {
    const tmp = makeTempDir('cm-hu-');
    const sockPath = path.join(tmp, 'control.sock');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const mock = await startMockDaemonServer(sockPath);

    const prevSock = process.env.CLUSTER_PLUSD_SOCK;
    const prevNoCid = process.env.CLUSTER_METRICS_NO_CID_UI;
    process.env.CLUSTER_PLUSD_SOCK = sockPath;
    process.env.CLUSTER_METRICS_NO_CID_UI = '1';

    let hu = null;
    try {
        hu = headUnit(STAGE_DIR, { dataDir, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        let watchCalls = 0;
        const origWatch = hu.ctx.signals.watch;
        hu.ctx.signals.watch = function () {
            watchCalls++;
            return origWatch.apply(this, arguments);
        };

        hu.start();
        const connected = await waitFor(() => hu.ctx.daemon && hu.ctx.daemon.isConnected(), 2500);
        assert(connected, 'thin app did not connect when MAIN opened');
        assert.strictEqual(watchCalls, 0, 'thin app MUST NOT watch any SOME/IP interfaces');
        assert.strictEqual(hu.ctx.settings.memoryOnly, true, 'thin app must not write local OAP settings.json');

        // Open DIAG -> verify subscribe_ui mode="diag" and all 14 DIAG rows populated
        await hu.ui.open('DIAG');
        const gotDiag = await waitFor(() => mock.receivedOps.some((o) => o.op === 'subscribe_ui' && o.mode === 'diag'), 2000);
        assert(gotDiag, 'opening DIAG must switch subscription to diag');
        await waitFor(() => hu.ui.comp('DIAG_RENDER') && hu.ui.comp('DIAG_RENDER').cells['0:Text2ndRow'] === 'mock-ok-DIAG_RENDER', 2000);
        assert.strictEqual(hu.ui.comp('DIAG_UDS').cells['0:Text2ndRow'], 'mock-ok-DIAG_UDS');

        // Change a setting -> forwarded over IPC set_setting
        hu.ctx.settings.set('hudColorTheme', 'crimson', 'user');
        const gotSet = await waitFor(() => mock.settings.hudColorTheme === 'crimson', 2000);
        assert(gotSet, 'setting change must forward to daemon via set_setting');

        // Close all UI screens -> daemon disconnects immediately with subscribe_ui off
        await hu.ui.close('DIAG');
        await hu.ui.close('MAIN');
        const disconnected = await waitFor(() => !hu.ctx.daemon.isOpen() && hu.ctx.daemon.status === 'idle', 2000);
        assert(disconnected, 'hiding all UI screens must disconnect daemon client immediately');
        assert(!fs.existsSync(path.join(dataDir, 'settings.json')), 'thin OAP must never write OAP settings.json');
    } finally {
        if (hu && hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
        if (prevSock === undefined) delete process.env.CLUSTER_PLUSD_SOCK;
        else process.env.CLUSTER_PLUSD_SOCK = prevSock;
        if (prevNoCid === undefined) delete process.env.CLUSTER_METRICS_NO_CID_UI;
        else process.env.CLUSTER_METRICS_NO_CID_UI = prevNoCid;
        await mock.close();
        rmDirSafe(tmp);
    }
});

// ============================================================================
// 7. REAL CROSS-PROCESS E2E: COMPILED cluster-plusd BINARY + NODE daemon_client.js + THIN OAP
// ============================================================================

test('Real cross-process E2E: compiled cluster-plusd binary <-> Node DaemonClient & thin OAP app', async () => {
    const bin = findCompiledDaemonBinary();
    const requireE2e = process.env.REQUIRE_DAEMON_E2E === '1' || Boolean(process.env.CLUSTER_PLUSD_BIN);
    if (!bin) {
        if (requireE2e) {
            assert.fail(
                process.env.CLUSTER_PLUSD_BIN
                    ? ('CLUSTER_PLUSD_BIN does not exist: ' + process.env.CLUSTER_PLUSD_BIN)
                    : 'Compiled cluster-plusd binary not found (REQUIRE_DAEMON_E2E=1; run cargo build --release in daemon/)'
            );
        }
        return { skipped: 'compiled cluster-plusd binary not found (set REQUIRE_DAEMON_E2E=1 to require)' };
    }

    const tmp = makeTempDir('cm-e2e-');
    const dataDir = path.join(tmp, 'data');
    const sockPath = path.join(tmp, 'control.sock');
    const renderSock = path.join(tmp, 'render.sock');
    fs.mkdirSync(dataDir, { recursive: true });

    const proc = cp.spawn(bin, [
        '--data-dir', dataDir,
        '--control-sock', sockPath,
        '--render-sock', renderSock,
        '--no-migrate',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderrOut = '';
    proc.stderr.on('data', (d) => { stderrOut += d.toString('utf8'); });

    const client = new DaemonClient({ socketPath: sockPath, clientVersion: '0.10.9' });
    let hu = null;
    const prevSock = process.env.CLUSTER_PLUSD_SOCK;
    const prevNoCid = process.env.CLUSTER_METRICS_NO_CID_UI;

    try {
        const sockReady = await waitFor(() => fs.existsSync(sockPath), 4000, 25);
        assert(sockReady, 'cluster-plusd did not bind control socket in time: ' + stderrOut);

        // 1. Direct Node DaemonClient <-> real Rust cluster-plusd IPC v1 verification
        client.open('hub');
        const connected = await waitFor(() => client.isConnected() && client.snapshot !== null, 3000);
        assert(connected, 'DaemonClient failed handshake with real cluster-plusd: ' + stderrOut);
        assert.strictEqual(client.helloInfo.api, 1);
        assert.strictEqual(client.settings.hudRightSlot, 'auto');
        assert.strictEqual(client.settings.hudColorTheme, 'auto');
        assert.strictEqual(client.settings.hudLeftYield, 'auto');

        // 2. Persist v9 HUD settings & verify on disk in dataDir/settings.json
        await client.setSetting('hudColorTheme', 'cyan');
        await client.setSetting('hudRightSlot', 'rpm_boost');
        await client.setSetting('hudLeftYield', 'always_yield');
        await client.setSettings({ hudNudgeX: 20, hudNudgeY: -10 });

        const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
        assert.strictEqual(persisted.hudColorTheme, 'cyan');
        assert.strictEqual(persisted.hudRightSlot, 'rpm_boost');
        assert.strictEqual(persisted.hudLeftYield, 'always_yield');
        assert.strictEqual(persisted.hudNudgeX, 20);
        assert.strictEqual(persisted.hudNudgeY, -10);

        // 3. Backdrop calibration, alert preview, UDS read, probe, subscribe_ui('diag'), get_logs
        const calRes = await client.backdropCal({ action: 'set_step', step: 15 });
        assert.strictEqual(calRes.cal.step, 15);

        const prevRes = await client.setAlertPreview('tpms_low');
        assert.deepStrictEqual(prevRes.alertPreview.activeKeys, ['tpms_low']);
        await client.setAlertPreview(null);

        const diagSub = await client.setUiMode('diag');
        assert.strictEqual(diagSub.mode, 'diag');
        assert(client.snapshot && client.snapshot.diag && client.snapshot.diag.rows, 'real daemon diag rows missing');
        assert.strictEqual(Object.keys(client.snapshot.diag.rows).length, 14, 'expected 14 DIAG_* rows from cluster-plusd');

        const logsRes = await client.getLogs();
        assert.strictEqual(logsRes.dataDir, dataDir);
        assert.strictEqual(path.basename(logsRes.primaryPath), 'cluster_plus.log');
        assert(logsRes.files.some((f) => f.name === 'cluster_plus.log' && f.size > 0), 'expected non-empty cluster_plus.log');

        // 4. Graceful disconnect
        client.disconnect();
        await sleep(80);
        assert.strictEqual(client.isOpen(), false);
        assert.strictEqual(proc.exitCode, null, 'daemon should remain running after client disconnect');

        // 5. Boot full thin OAP app under hu_mock against the SAME live cluster-plusd binary
        process.env.CLUSTER_PLUSD_SOCK = sockPath;
        process.env.CLUSTER_METRICS_NO_CID_UI = '1';
        const oapData = path.join(tmp, 'oap-data');
        fs.mkdirSync(oapData, { recursive: true });
        hu = headUnit(STAGE_DIR, { dataDir: oapData, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        hu.start();
        const oapConn = await waitFor(() => hu.ctx.daemon && hu.ctx.daemon.isConnected(), 3000);
        assert(oapConn, 'thin OAP app failed to connect to live cluster-plusd');
        // Verify thin OAP pulled the previously saved daemon settings!
        assert.strictEqual(hu.ctx.settings.get('hudColorTheme'), 'cyan');
        assert.strictEqual(hu.ctx.settings.get('hudRightSlot'), 'rpm_boost');

        // Open DIAG screen & verify real daemon rows render
        await hu.ui.open('DIAG');
        const diagPopulated = await waitFor(() => {
            const c = hu.ui.comp('DIAG_RENDER');
            return c && c.cells['0:Text2ndRow'] && c.cells['0:Text2ndRow'] !== '--';
        }, 3000);
        assert(diagPopulated, 'DIAG_RENDER not populated from real cluster-plusd');

        // Clean UI close disconnects from daemon
        await hu.ui.close('DIAG');
        await hu.ui.close('MAIN');
        const oapClosed = await waitFor(() => !hu.ctx.daemon.isOpen(), 2000);
        assert(oapClosed, 'thin OAP did not disconnect after closing UI');

        // Graceful SIGTERM shutdown of cluster-plusd
        proc.kill('SIGTERM');
        const exited = await waitFor(() => proc.exitCode !== null, 3000, 25);
        assert(exited, 'cluster-plusd did not exit cleanly on SIGTERM');
        assert.strictEqual(proc.exitCode, 0, 'cluster-plusd non-zero exit: ' + proc.exitCode);
    } finally {
        if (hu && hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
        if (prevSock === undefined) delete process.env.CLUSTER_PLUSD_SOCK;
        else process.env.CLUSTER_PLUSD_SOCK = prevSock;
        if (prevNoCid === undefined) delete process.env.CLUSTER_METRICS_NO_CID_UI;
        else process.env.CLUSTER_METRICS_NO_CID_UI = prevNoCid;
        client.close();
        if (proc.exitCode === null) {
            try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
        }
        rmDirSafe(tmp);
    }
});

test('CidUi renderToCanvas rasterizes Home Hub (connected & degraded) and HUD Detail using only thin-app modules', () => {
    const fakeSettings = createFakeSettings({ hudRightSlot: 'rpm_boost', hudColorTheme: 'cyan', hudLeftYield: 'always_yield' });
    let svcStatus = 'unavailable';
    const cid = new CidUi({
        settings: fakeSettings,
        version: '0.10.9',
        gpu: { on() {}, connect() {}, close() {}, ready: false, native: false },
        getServiceStatus: () => svcStatus,
    });
    const c1 = cid.renderToCanvas();
    assert(c1 && c1.w === 1796 && c1.h === 632 && c1.d && c1.d.length === 1796 * 632 * 4);
    let nonZero = 0;
    for (let i = 3; i < c1.d.length; i += 400) {
        if (c1.d[i] > 0) nonZero++;
    }
    assert(nonZero > 100, 'expected rendered CID Home Hub pixels');

    svcStatus = 'connected';
    cid.openView('hud');
    const c2 = cid.renderToCanvas();
    assert(c2 === c1);
});

test('i18n resolves HMI language enums, CLI --currentLanguage, and translations across EN/ES/ZH-CN/RU', () => {
    const zh = i18n.parseHmiLanguage(11);
    assert(zh && zh.valid && zh.appLang === 'zh-CN');
    const ru = i18n.parseHmiLanguage('RUSSISCH');
    assert(ru && ru.valid && ru.appLang === 'ru');
    const esCli = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage=es_MX']);
    assert(esCli && esCli.valid && esCli.appLang === 'es');
    assert.strictEqual(i18n.resolveLanguage('auto', zh), 'zh-CN');
    assert.strictEqual(i18n.resolveLanguage('ru', zh), 'ru');
    assert.strictEqual(i18n.tr('zh-CN', 'cid.svc.retry', 'Retry'), '重试');
    assert.strictEqual(i18n.trRhmi('es', 'HUD accent color'), 'Color de acento del HUD');
});

test('Thin OAP app stays completely idle (zero daemon connections, zero SOME/IP watches) when booted with no visible screens', async () => {
    const tmp = makeTempDir('cm-idle-boot-');
    const sockPath = path.join(tmp, 'control.sock');
    const mock = await startMockDaemonServer(sockPath);

    const prevSock = process.env.CLUSTER_PLUSD_SOCK;
    const prevNoCid = process.env.CLUSTER_METRICS_NO_CID_UI;
    process.env.CLUSTER_PLUSD_SOCK = sockPath;
    process.env.CLUSTER_METRICS_NO_CID_UI = '1';

    let ctxRef = null;
    try {
        const Module = require('module');
        const appJs = fs.realpathSync(path.join(STAGE_DIR, 'source', 'javascript', 'app.js'));
        const kitMguPath = fs.realpathSync(path.join(STAGE_DIR, 'source', 'javascript', 'kit', 'mgu.js'));
        const realMgu = require(kitMguPath);
        const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));

        const prefix = fs.realpathSync(STAGE_DIR) + path.sep;
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(prefix) === 0) delete require.cache[k];
        });

        let watchCalls = 0;
        let bgRegistered = false;
        const fakeCtx = {
            spec,
            dataDir: tmp,
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
            settings: createFakeSettings(),
            signals: {
                watch() { watchCalls++; return Promise.resolve(null); },
            },
            ui: {
                comp: () => null,
                isVisible: () => false,
                hasFocus: () => false,
                onClick: () => {},
                onVisible: () => {},
                onFocus: () => {},
                open: () => Promise.resolve(),
                close: () => Promise.resolve(),
                text: () => Promise.resolve(),
                cells: () => Promise.resolve(),
                visible: () => Promise.resolve(),
                enabled: () => Promise.resolve(),
                setEntryState: () => Promise.resolve(),
            },
        };

        let startPromise = null;
        const run = (impl) => {
            if (impl && typeof impl.background === 'function') bgRegistered = true;
            startPromise = Promise.resolve(impl.start(fakeCtx));
            return startPromise;
        };

        const realLoad = Module._load;
        Module._load = function (req, parent, isMain) {
            if (parent && parent.filename && path.resolve(parent.filename) === path.resolve(appJs) &&
                (req === './kit/mgu' || req === './kit/mgu.js')) {
                return Object.assign({}, realMgu, { run });
            }
            return realLoad.call(this, req, parent, isMain);
        };
        try {
            require(appJs);
        } finally {
            Module._load = realLoad;
        }
        await startPromise;
        ctxRef = fakeCtx;
        await sleep(120);

        assert.strictEqual(bgRegistered, false, 'thin OAP must not register background()');
        assert.strictEqual(watchCalls, 0, 'thin OAP must not call signals.watch()');
        assert(fakeCtx.daemon, 'expected daemon client on ctx');
        assert.strictEqual(fakeCtx.daemon.isOpen(), false, 'daemon client MUST NOT open while UI is hidden');
        assert.strictEqual(fakeCtx.daemon.status, 'idle');
        assert.strictEqual(mock.receivedOps.length, 0, 'zero IPC ops should be sent while UI is hidden');
    } finally {
        if (ctxRef && typeof ctxRef.stop === 'function') ctxRef.stop();
        if (prevSock === undefined) delete process.env.CLUSTER_PLUSD_SOCK;
        else process.env.CLUSTER_PLUSD_SOCK = prevSock;
        if (prevNoCid === undefined) delete process.env.CLUSTER_METRICS_NO_CID_UI;
        else process.env.CLUSTER_METRICS_NO_CID_UI = prevNoCid;
        await mock.close();
        rmDirSafe(tmp);
    }
});

// ============================================================================
// RUNNER
// ============================================================================

(async function runAll() {
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        try {
            const res = await item.fn();
            if (res && res.skipped) {
                skipped++;
                console.log('  SKIP  ' + item.name + ' (' + res.skipped + ')');
            } else {
                passed++;
                console.log('  PASS  ' + item.name);
            }
        } catch (err) {
            failed++;
            console.error('  FAIL  ' + item.name);
            console.error('        ' + ((err && err.stack) || err));
        }
    }
    const skipNote = skipped > 0 ? (', ' + skipped + ' skipped') : '';
    console.log('\nResults: ' + passed + '/' + (passed + failed) + ' passed' + skipNote);
    if (failed > 0) process.exit(1);
})();
