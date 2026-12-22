'use strict';
/**
 * perf_sampler.js - Zero-dependency Linux /proc CPU & memory sampler for the Diagnostics tab.
 *
 * All CPU percentages are machine-normalized (entire machine = 100%). Reads only
 * numeric counters in /proc (never command lines) and verifies PID + start-time
 * so recycled PIDs always establish a fresh baseline.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, zero external dependencies.
 */

const fs = require('fs');

function read(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}

function parseTask(stat) {
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const f = stat.slice(end + 2).trim().split(/\s+/);
    const ticks = Number(f[11]) + Number(f[12]);
    if (!f[19] || !isFinite(ticks)) return null;
    return {
        name: stat.slice(stat.indexOf('(') + 1, end),
        id: stat.split(' ')[0] + ':' + f[19],
        ticks,
    };
}

const DEFAULT_CR_COUNTERS_PATH = '/run/cluster-render/counters.txt';

function sample(prev, now, root, countersPath) {
    const dir = root || '/proc';
    const cPath = countersPath || process.env.CLUSTER_RENDER_COUNTERS_PATH || DEFAULT_CR_COUNTERS_PATH;
    const ts = typeof now === 'number' && isFinite(now) ? now : Date.now();
    const stat = read(dir + '/stat');
    const cpu = /^cpu\s+([^\n]+)/.exec(stat);
    if (!cpu) return null;
    const counts = cpu[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (counts.length < 5 || !counts.every(isFinite)) return null;
    const cores = (stat.match(/^cpu\d+\s/gm) || []).length;
    const next = {
        now: ts,
        cores,
        total: counts.reduce((a, b) => a + b, 0),
        idle: counts[3],
        wait: counts[4],
        tasks: {},
    };
    const data = {
        cores,
        cpuBasis: 'machine',
        cpuPct: {},
        intervalMs: prev ? ts - prev.now : null,
    };
    const mem = /^MemAvailable:\s+(\d+)/m.exec(read(dir + '/meminfo'));
    if (mem) data.availableMB = Math.round(Number(mem[1]) / 1024);
    const load = read(dir + '/loadavg').trim().split(/\s+/).slice(0, 3).map(Number);
    if (load.length === 3 && load.every(isFinite)) data.loadAvg = load;

    next.tasks.oap = parseTask(read(dir + '/self/stat'));

    const names = { render: 'cluster-render', map: 'waze-on-cluster' };
    // The launcher execs cluster-render-idrive7; Linux /proc/<pid>/comm truncates to 15 bytes.
    const matches = (key, name) => name === names[key] || (key === 'render' && name === 'cluster-render-');

    let scan = !prev || ts < prev.scan || ts - prev.scan >= 30000;
    next.scan = scan ? ts : prev.scan;
    const keys = Object.keys(names);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const old = prev && prev.tasks && prev.tasks[key];
        if (!old) continue;
        const p = parseTask(read(dir + '/' + old.id.split(':')[0] + '/stat'));
        if (p && matches(key, p.name)) next.tasks[key] = p;
        else scan = true;
    }
    if (scan && keys.some((key) => !next.tasks[key])) {
        next.scan = ts;
        let ids = [];
        try { ids = fs.readdirSync(dir); } catch (e) { /* restricted proc */ }
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (!/^\d+$/.test(id)) continue;
            if (next.tasks.render && next.tasks.map) break;
            const name = read(dir + '/' + id + '/comm').trim();
            for (let j = 0; j < keys.length; j++) {
                const key = keys[j];
                if (!matches(key, name)) continue;
                const p = parseTask(read(dir + '/' + id + '/stat'));
                if (p && p.name === name) next.tasks[key] = p;
            }
        }
    }

    const dt = prev ? (next.total - prev.total) : 0;
    if (dt > 0 && prev && prev.cores === cores && ts > prev.now) {
        const pct = (n) => Math.round((n * 1000) / dt) / 10;
        const wait = next.wait - prev.wait;
        const idle = next.idle - prev.idle;
        if (wait >= 0 && idle >= 0 && wait + idle <= dt) {
            data.busyPct = pct(dt - idle - wait);
            data.ioWaitPct = pct(wait);
        }
        const tKeys = Object.keys(next.tasks);
        for (let i = 0; i < tKeys.length; i++) {
            const key = tKeys[i];
            const p = next.tasks[key];
            const old = prev.tasks && prev.tasks[key];
            if (p && old && p.id === old.id && p.ticks >= old.ticks) {
                data.cpuPct[key] = pct(p.ticks - old.ticks);
            }
        }
    }
    const crText = read(cPath);
    const crMatch = /upload:\s*bytes=(\d+)\s+frames=(\d+)\s+holds=(\d+)/.exec(crText);
    if (crMatch) {
        const bytes = Number(crMatch[1]);
        const frames = Number(crMatch[2]);
        const holds = Number(crMatch[3]);
        if (isFinite(bytes) && isFinite(frames) && isFinite(holds)) {
            next.crCounters = { bytes, frames, holds };
            const prevCr = prev && prev.crCounters;
            const dtSec = prev && ts > prev.now ? (ts - prev.now) / 1000 : 0;
            if (prevCr && dtSec > 0 && bytes >= prevCr.bytes && frames >= prevCr.frames && holds >= prevCr.holds) {
                data.crUpload = {
                    kbPerSec: Math.round(((bytes - prevCr.bytes) / 1024 / dtSec) * 10) / 10,
                    framesPerSec: Math.round(((frames - prevCr.frames) / dtSec) * 10) / 10,
                    holdsDelta: holds - prevCr.holds,
                };
            }
        }
    }
    return { next, data };
}

function resident(root) {
    const dir = root || '/proc';
    const result = {};
    try {
        const mu = process.memoryUsage();
        if (mu && typeof mu.rss === 'number' && isFinite(mu.rss)) {
            result.rssMB = Math.round(mu.rss / 1048576);
        }
        if (mu && typeof mu.heapUsed === 'number' && isFinite(mu.heapUsed)) {
            result.heapMB = Math.round(mu.heapUsed / 1048576);
        }
    } catch (e) { /* ignore */ }
    const s = read(dir + '/self/status');
    s.replace(/^(VmHWM|RssAnon|RssFile|RssShmem):\s+(\d+) kB/gm, (line, k, v) => {
        result[k + 'MB'] = Math.round(Number(v) / 1024);
        return line;
    });
    return result;
}

function formatDiagPerf(perfData, mem) {
    const m = mem || resident();
    const parts = [];
    if (typeof m.rssMB === 'number') {
        const hwm = typeof m.VmHWMMB === 'number' ? (' / Peak ' + m.VmHWMMB + ' MB') : '';
        parts.push('OAP ' + m.rssMB + ' MB' + hwm);
    }
    if (perfData) {
        const cpuParts = [];
        if (perfData.cpuPct) {
            if (typeof perfData.cpuPct.oap === 'number') cpuParts.push('OAP ' + perfData.cpuPct.oap.toFixed(1) + '%');
            if (typeof perfData.cpuPct.render === 'number') cpuParts.push('Render ' + perfData.cpuPct.render.toFixed(1) + '%');
            if (typeof perfData.cpuPct.map === 'number') cpuParts.push('Map ' + perfData.cpuPct.map.toFixed(1) + '%');
        }
        if (cpuParts.length) {
            parts.push('CPU ' + cpuParts.join(' '));
        } else if (typeof perfData.busyPct === 'number') {
            parts.push('Sys ' + perfData.busyPct.toFixed(1) + '%');
        }
        if (typeof perfData.busyPct === 'number' && cpuParts.length) {
            parts.push('Sys ' + perfData.busyPct.toFixed(1) + '%');
        }
        if (typeof perfData.availableMB === 'number') {
            parts.push('Free ' + perfData.availableMB + ' MB');
        }
        if (Array.isArray(perfData.loadAvg) && perfData.loadAvg.length > 0) {
            parts.push('Load ' + perfData.loadAvg[0].toFixed(2));
        }
        if (perfData.crUpload && typeof perfData.crUpload.kbPerSec === 'number') {
            const holdsStr = perfData.crUpload.holdsDelta > 0 ? (' (holds +' + perfData.crUpload.holdsDelta + ')') : '';
            parts.push('UL ' + perfData.crUpload.kbPerSec.toFixed(1) + ' KB/s' + holdsStr);
        }
    } else if (typeof m.heapMB === 'number') {
        parts.push('Heap ' + m.heapMB + ' MB');
    }
    return parts.length ? parts.join(' | ') : '--';
}

module.exports = { sample, resident, formatDiagPerf };
