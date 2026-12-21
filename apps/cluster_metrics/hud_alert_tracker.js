'use strict';
/**
 * hud_alert_tracker.js - Navigation/road alert recreation, unseen-alert HUD auto-yield,
 * and bounded JSONL alert logging for BMW iDrive 7 (MGU OAP).
 *
 * Strategy:
 *   1. Recreate alerts with clean, deterministic payloads directly on the HUD:
 *        - GuidanceEventList horizon alerts (speed cameras, section cameras, sharp curves,
 *          school zones, imminent traffic events) & Guidance.currentTrafficSituation
 *        - TrafficInformation2.warningPopup / TrafficInformation.tiDisplayPopup (with text)
 *        - DisplayForesight road-hazard events (speed bumps, rail crossings, crosswalks,
 *          stop/yield/toll signs)
 *   2. Automatically yield the entire HUD (0x323) for:
 *        - Active safety warnings (DisplayDataServer2 / DisplayDataServer WBK collision /
 *          pedestrian / cross-traffic warnings & foresight takeover requests) — ALWAYS yields
 *        - Incoming phone calls (ConnectivityAggregator.aggregatedCallState)
 *        - Stock HMI HUD pop-ups in slot 0x321 (parsed from cluster-render status)
 *        - Unseen / opaque BMW alerts (ConnectedForesight.backendDataRoadCondition,
 *          ADAS.navGraphSpeedHazardEvent, GuidanceRenderedContent NOTIFY/unknown,
 *          ITSTraffic.popupMessage, unknown DisplayForesight / TrafficPopup / GuidanceEventList)
 *   3. Log every unseen/yielded (and rendered popup) alert payload to a bounded rotating JSONL
 *      file (`<dataDir>/hud-alerts.jsonl`) so newly observed car events can be recreated in
 *      future iterations.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no external dependencies.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_LOG_FALLBACK = '/tmp/cluster-metrics-hud-alerts.jsonl';
const DEFAULT_MAX_LOG_BYTES = 256 * 1024;
const LOG_DEDUPE_MS = 10000;

const POPUP_TTL_MS = 15000;
const UNSEEN_YIELD_TTL_MS = 12000;
const FORESIGHT_TTL_MS = 10000;
const WBK_HOLD_MS = 1500;
const WBK_STALE_MS = 15000;
const CALL_GRACE_MS = 2000;
const CALL_MAX_RING_MS = 90000;
const SLOT_321_GRACE_MS = 1500;

const HORIZON_ALERT_M = 1000;
const HORIZON_TRAFFIC_M = 1500;
const HORIZON_FORESIGHT_M = 1000;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isNum = (v) => typeof v === 'number' && isFinite(v);

function safeStr(v) {
    return String(v || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\s\u00a0\u2000-\u200b\u202f\u205f\u3000]+/g, ' ')
        .trim();
}

function sanitizeRaw(val, depth) {
    const d = typeof depth === 'number' ? depth : 0;
    if (val === null || val === undefined) return val;
    if (typeof val === 'boolean' || typeof val === 'number') return isFinite(val) || typeof val === 'boolean' ? val : String(val);
    if (typeof val === 'string') return val.length > 240 ? (val.slice(0, 237) + '...') : val;
    if (Buffer.isBuffer(val)) return '<Buffer len=' + val.length + '>';
    if (d >= 3) return Array.isArray(val) ? ('[Array ' + val.length + ']') : '[Object]';
    if (Array.isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length && i < 12; i++) out.push(sanitizeRaw(val[i], d + 1));
        if (val.length > 12) out.push('...+' + (val.length - 12));
        return out;
    }
    if (typeof val === 'object') {
        const out = {};
        const keys = Object.keys(val);
        for (let i = 0; i < keys.length && i < 24; i++) {
            out[keys[i]] = sanitizeRaw(val[keys[i]], d + 1);
        }
        if (keys.length > 24) out._moreKeys = keys.length - 24;
        return out;
    }
    return String(val);
}

function formatDistanceFromMetres(m, units) {
    if (!isNum(m) || m <= 0) return { dist: null, unit: null };
    const isMi = Boolean(units && units.distUnit === 'mi');
    if (isMi) {
        const ft = m * 3.28084;
        if (ft < 1000) {
            const roundedFt = Math.max(50, Math.round(ft / 50) * 50);
            return { dist: String(roundedFt), unit: 'ft' };
        }
        const mi = m / 1609.344;
        if (mi < 10) return { dist: mi.toFixed(1), unit: 'mi' };
        return { dist: String(Math.round(mi)), unit: 'mi' };
    }
    if (m < 1000) {
        const roundedM = m < 50 ? Math.max(10, Math.round(m / 10) * 10) : (Math.round(m / 50) * 50);
        return { dist: String(roundedM), unit: 'm' };
    }
    const km = m / 1000;
    if (km < 10) return { dist: km.toFixed(1), unit: 'km' };
    return { dist: String(Math.round(km)), unit: 'km' };
}

const DIST_UNIT_NAMES = {
    1: 'KM', 2: 'MILE_UK', 3: 'MILE_US', 4: 'METER', 5: 'YARD', 6: 'FEET',
    KM: 'KM', MILE_UK: 'MILE_UK', MILE_US: 'MILE_US', METER: 'METER', YARD: 'YARD', FEET: 'FEET',
};
const DIST_UNIT_LABEL = {
    KM: 'km', MILE_UK: 'mi', MILE_US: 'mi', METER: 'm', YARD: 'yd', FEET: 'ft',
};
const DIST_UNIT_METRES = {
    KM: 1000, MILE_UK: 1609.344, MILE_US: 1609.344, METER: 1, YARD: 0.9144, FEET: 0.3048,
};

function decodeNaviDistance(raw) {
    if (isNum(raw) && raw >= 0 && raw < 1e7) {
        return { metres: raw, dist: null, unit: null };
    }
    if (!isObj(raw)) return { metres: null, dist: null, unit: null };
    // NaviCommonTypes.Distance: { unit, displayLength, rawLengthMeter }
    const rawM = isNum(raw.rawLengthMeter) && raw.rawLengthMeter >= 0 && raw.rawLengthMeter < 1e7
        ? raw.rawLengthMeter
        : (isNum(raw.rawDistance) && raw.rawDistance >= 0 && raw.rawDistance < 1e7 ? raw.rawDistance : null);
    const uKey = raw.unit !== undefined && raw.unit !== null
        ? DIST_UNIT_NAMES[typeof raw.unit === 'string' ? raw.unit.toUpperCase().trim() : raw.unit]
        : null;
    const uLbl = uKey ? DIST_UNIT_LABEL[uKey] : null;

    let dispStr = null;
    let dispNum = null;
    if (isNum(raw.displayLength) && raw.displayLength >= 0 && raw.displayLength < 1e7) {
        dispNum = raw.displayLength;
        if (uLbl === 'km' || uLbl === 'mi') {
            dispStr = dispNum < 10 ? dispNum.toFixed(1).replace(/\.0$/, '') : String(Math.round(dispNum));
        } else {
            dispStr = String(Math.round(dispNum));
        }
    } else if (typeof raw.distance === 'string' && /\d/.test(raw.distance)) {
        dispStr = safeStr(raw.distance);
        const parsed = parseFloat(dispStr.replace(',', '.'));
        if (isFinite(parsed) && parsed >= 0) dispNum = parsed;
    }

    let m = (rawM !== null && rawM > 0) ? rawM : null;
    if (m === null && dispNum !== null && dispNum > 0 && uKey && DIST_UNIT_METRES[uKey]) {
        m = dispNum * DIST_UNIT_METRES[uKey];
    } else if (m === null && rawM === 0 && (dispNum === null || dispNum === 0)) {
        m = 0;
    }
    const useDisp = Boolean(dispStr && uLbl && (dispNum === null || dispNum > 0));
    return {
        metres: m,
        dist: useDisp ? dispStr : null,
        unit: useDisp ? uLbl : null,
    };
}

const MAX_PLAUSIBLE_DELAY_SEC = 4 * 3600; // 4h cap prevents raw ms / UInt32 sentinel 10k-100k readouts

function unwrapEnumVal(v) {
    if (isObj(v)) return v.name !== undefined ? v.name : v.value;
    return v;
}

function decodeNaviDelaySec(raw) {
    if (isNum(raw)) {
        if (raw <= 0) return 0;
        if (raw >= 0xFFFF0000 || raw >= 2147483640 || raw === 16777215 || (raw >= 65533 && raw <= 65535)) return 0;
        // Raw millisecond values (e.g. 600000 for 10 min) sit above 6h-in-sec (21600) up to 6h-in-ms
        const sec = (raw > 21600 && raw <= 21600000) ? (raw / 1000) : raw;
        return (sec >= 30 && sec <= MAX_PLAUSIBLE_DELAY_SEC) ? sec : 0;
    }
    if (!isObj(raw)) return 0;
    if (raw.valid === false) return 0;
    const rawNum = raw.duration !== undefined ? raw.duration : raw.value;
    const d = Number(rawNum);
    if (!isFinite(d) || d <= 0 || d >= 0xFFFF0000 || d >= 2147483640 || d === 16777215 || (d >= 65533 && d <= 65535)) return 0;
    const rawTb = unwrapEnumVal(raw.timebase);
    const tb = typeof rawTb === 'string' ? rawTb.toUpperCase().trim() : rawTb;
    let sec;
    if (tb === 1 || tb === 'MILLISECONDS' || tb === 'MS') sec = d / 1000;
    else if (tb === 2 || tb === 'SECONDS' || tb === 'SEC') sec = (d > 21600 && d <= 21600000) ? (d / 1000) : d;
    else if (tb === 3 || tb === 'MINUTES' || tb === 'MIN') sec = d * 60;
    else if (tb === 4 || tb === 'HOURS' || tb === 'HR') sec = d * 3600;
    else sec = (d > 21600 && d <= 21600000) ? (d / 1000) : d;
    return (sec >= 30 && sec <= MAX_PLAUSIBLE_DELAY_SEC) ? sec : 0;
}

function formatDelayMin(delaySec, compact) {
    if (!isNum(delaySec) || delaySec < 30 || delaySec > MAX_PLAUSIBLE_DELAY_SEC) return '';
    const mins = Math.max(1, Math.round(delaySec / 60));
    if (mins >= 60) {
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return m > 0 ? ('+' + h + 'h ' + m + 'm') : ('+' + h + 'h');
    }
    return compact ? ('+' + mins + 'm') : ('+' + mins + ' min');
}

function normalizeFlowToken(raw) {
    const u = unwrapEnumVal(raw);
    if (u === 7 || u === 6 || u === 'STATIONARY_TRAFFIC' || u === 'NO_TRAFFIC_FLOW' || u === 'DARK_RED') return 'dark_red';
    if (u === 5 || u === 'RED' || u === 'QUEUING_TRAFFIC') return 'red';
    if (u === 4 || u === 'ORANGE' || u === 'SLOW_TRAFFIC') return 'orange';
    if (u === 3 || u === 'YELLOW' || u === 'HEAVY_TRAFFIC') return 'yellow';
    if (u === 2 || u === 'GREEN' || u === 'FREE_TRAFFIC_FLOW') return 'green';
    return '';
}

function normalizeTrafficSegments(rawSegs) {
    if (!Array.isArray(rawSegs) || !rawSegs.length) return null;
    const cleaned = [];
    let hasCongestion = false;
    for (let i = 0; i < rawSegs.length; i++) {
        const entry = rawSegs[i];
        let tok = '';
        let weight = 1;
        if (isObj(entry)) {
            const f = entry.flow !== undefined ? entry.flow : (entry.flowStatus !== undefined ? entry.flowStatus : entry.levelOfService);
            tok = typeof f === 'string' && /^(?:green|yellow|orange|red|dark_red)$/.test(f) ? f : normalizeFlowToken(f);
            const wRaw = entry.weight !== undefined ? entry.weight : (entry.len !== undefined ? entry.len : entry.length);
            if (isNum(wRaw) && wRaw > 0) weight = wRaw;
        } else {
            tok = typeof entry === 'string' && /^(?:green|yellow|orange|red|dark_red)$/.test(entry)
                ? entry
                : normalizeFlowToken(entry);
        }
        if (tok) {
            if (tok !== 'green') hasCongestion = true;
            cleaned.push({ flow: tok, weight });
        }
    }
    return (cleaned.length >= 1 && hasCongestion) ? cleaned.slice(0, 14) : null;
}

function classifyTrafficSeverity(opts) {
    const o = opts || {};
    const flow = normalizeFlowToken(o.flow);
    if (flow === 'dark_red' || flow === 'red' || flow === 'orange' || flow === 'yellow') return flow;
    const delaySec = isNum(o.delaySec) ? o.delaySec : 0;
    const lenM = isNum(o.lengthM) && o.lengthM > 0 ? o.lengthM : 0;
    const avgKmh = isNum(o.avgSpeedKmh) && o.avgSpeedKmh > 0 ? o.avgSpeedKmh : null;
    const delayPerKm = (lenM >= 200 && delaySec > 0) ? (delaySec / (lenM / 1000)) : 0;

    if ((avgKmh !== null && avgKmh <= 6) || delayPerKm >= 300) return 'dark_red';
    if ((avgKmh !== null && avgKmh <= 15) || delayPerKm >= 180 || delaySec >= 600) return 'red';
    if ((avgKmh !== null && avgKmh <= 32) || delayPerKm >= 90 || delaySec >= 180) return 'orange';
    return 'yellow';
}

function buildTrafficSegments(opts) {
    const o = opts || {};
    return normalizeTrafficSegments(o.segments);
}

/**
 * Decode BMW TrafficWidget.trafficLineForActiveGuidedRoute (or TrafficWidgetPanel.activeGuidedRoute.trafficLine)
 * into ordered, length-weighted flow spans ahead of the car (startDistanceToHorizont / endDistanceToHorizont,
 * levelOfService, and per-span DelayTime).
 */
function decodeTrafficLine(v) {
    if (!isObj(v)) return null;
    let src = v;
    if (!Array.isArray(src.items)) {
        if (isObj(src.activeGuidedRoute) && isObj(src.activeGuidedRoute.trafficLine)) {
            src = src.activeGuidedRoute.trafficLine;
        } else if (isObj(src.trafficLine)) {
            src = src.trafficLine;
        }
    }
    if (!isObj(src) || !Array.isArray(src.items) || !src.items.length) return null;
    const rawCcp = isNum(src.ccpDistanceToHorizont) ? src.ccpDistanceToHorizont
        : (isNum(src.ccpDistanceToHorizon) ? src.ccpDistanceToHorizon : null);
    const totalLen = isNum(src.length) && src.length > 0 ? src.length : null;

    const rawFlows = [];
    let maxCoord = rawCcp !== null ? Math.abs(rawCcp) : 0;
    for (let i = 0; i < src.items.length; i++) {
        const it = src.items[i];
        const tf = isObj(it) && isObj(it.trafficFlow) ? it.trafficFlow : (isObj(it) && it.levelOfService !== undefined ? it : null);
        if (!tf) continue;
        const flow = normalizeFlowToken(tf.levelOfService);
        if (!flow) continue;
        const s0 = isNum(tf.startDistanceToHorizont) ? tf.startDistanceToHorizont : tf.startDistanceToHorizon;
        const e0 = isNum(tf.endDistanceToHorizont) ? tf.endDistanceToHorizont : tf.endDistanceToHorizon;
        if (!isNum(s0) || !isNum(e0)) continue;
        maxCoord = Math.max(maxCoord, Math.abs(s0), Math.abs(e0));
        rawFlows.push({ flow, s0, e0, delaySec: decodeNaviDelaySec(tf.delay) });
    }
    if (!rawFlows.length) return null;

    // Handle normalized 0..1 coordinates when TrafficLine.length provides meters
    const scale = (maxCoord <= 1.05 && totalLen !== null && totalLen > 10) ? totalLen : 1;
    const ccp = rawCcp !== null ? rawCcp * scale : null;

    // Detect coordinate orientation directly from the flow spans (never from ccp <= totalLen * 0.5,
    // which wrongly flipped sign on the second half of every route!):
    //   - Countdown toward horizon 0: spans sit at <= ccp and/or s0 > e0 -> near = ccp - max(s,e)
    //   - Increasing away from ccp:   spans sit at >= ccp and/or s0 < e0 -> near = min(s,e) - ccp
    let belowCount = 0;
    let aboveCount = 0;
    let descCount = 0;
    let ascCount = 0;
    for (let i = 0; i < rawFlows.length; i++) {
        const s = rawFlows[i].s0 * scale;
        const e = rawFlows[i].e0 * scale;
        if (s > e + 0.5) descCount++;
        else if (e > s + 0.5) ascCount++;
        if (ccp !== null) {
            const mid = (s + e) * 0.5;
            if (mid <= ccp + 1) belowCount++;
            if (mid >= ccp - 1) aboveCount++;
        }
    }
    let increasingAhead = false;
    if (ccp !== null) {
        if (aboveCount > belowCount) increasingAhead = true;
        else if (belowCount > aboveCount) increasingAhead = false;
        else increasingAhead = ascCount > descCount;
    } else {
        increasingAhead = true;
    }

    const spans = [];
    for (let i = 0; i < rawFlows.length; i++) {
        const rf = rawFlows[i];
        const s = rf.s0 * scale;
        const e = rf.e0 * scale;
        let nearM;
        let farM;
        if (ccp !== null) {
            if (increasingAhead) {
                nearM = Math.min(s, e) - ccp;
                farM = Math.max(s, e) - ccp;
            } else {
                nearM = ccp - Math.max(s, e);
                farM = ccp - Math.min(s, e);
            }
        } else {
            nearM = Math.min(s, e);
            farM = Math.max(s, e);
        }
        if (farM <= 0) continue;
        const clippedNear = Math.max(0, nearM);
        const spanLen = farM - clippedNear;
        if (spanLen < 10) continue;
        spans.push({ flow: rf.flow, nearM: clippedNear, farM, len: Math.round(spanLen), delaySec: rf.delaySec || 0 });
    }
    if (!spans.length) return null;
    spans.sort((a, b) => a.nearM - b.nearM);
    return { ccp, length: totalLen, spans };
}

function matchTrafficLineDetails(line, alertMetres, lengthM) {
    if (!line || !Array.isArray(line.spans) || !line.spans.length) return null;
    const startM = isNum(alertMetres) && alertMetres > 0 ? alertMetres : 0;
    const hasWindow = isNum(lengthM) && lengthM > 0;
    const padM = 600;
    const winStart = Math.max(0, startM - padM);
    const winEnd = hasWindow ? (startM + lengthM + padM) : (startM + 8000);
    let matched = [];
    for (let i = 0; i < line.spans.length; i++) {
        const sp = line.spans[i];
        if (sp.farM < winStart || sp.nearM > winEnd) continue;
        matched.push(sp);
    }
    // Trim leading/trailing pure-green spans outside the jam itself so the approach strip isn't duplicated
    while (matched.length > 0 && matched[0].flow === 'green') matched.shift();
    while (matched.length > 0 && matched[matched.length - 1].flow === 'green') matched.pop();

    // Fallback when car has advanced since last TrafficWidget RTTI push: pick nearest contiguous non-green jam block
    if (!matched.length) {
        const blocks = [];
        let cur = null;
        for (let i = 0; i < line.spans.length; i++) {
            const sp = line.spans[i];
            if (sp.flow === 'green') {
                if (cur) { blocks.push(cur); cur = null; }
                continue;
            }
            if (!cur) cur = { nearM: sp.nearM, farM: sp.farM, spans: [sp] };
            else {
                if (sp.nearM - cur.farM <= 400) {
                    cur.farM = Math.max(cur.farM, sp.farM);
                    cur.spans.push(sp);
                } else {
                    blocks.push(cur);
                    cur = { nearM: sp.nearM, farM: sp.farM, spans: [sp] };
                }
            }
        }
        if (cur) blocks.push(cur);
        let bestBlk = null;
        let bestDist = Infinity;
        for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i];
            const distErr = startM < b.nearM ? (b.nearM - startM) : (startM > b.farM ? (startM - b.farM) : 0);
            if (distErr <= 2500 && distErr < bestDist) {
                bestDist = distErr;
                bestBlk = b;
            }
        }
        if (bestBlk) matched = bestBlk.spans;
    }

    if (!matched.length) return null;
    let totalDelaySec = 0;
    for (let i = 0; i < matched.length; i++) {
        if (isNum(matched[i].delaySec) && matched[i].delaySec > 0) totalDelaySec += matched[i].delaySec;
    }
    const cappedDelay = (totalDelaySec >= 30 && totalDelaySec <= MAX_PLAUSIBLE_DELAY_SEC) ? totalDelaySec : 0;
    return {
        segments: matched.slice(0, 12).map((sp) => ({ flow: sp.flow, weight: Math.max(20, sp.len) })),
        delaySec: cappedDelay,
    };
}

function matchTrafficLineSegments(line, alertMetres, lengthM) {
    const det = matchTrafficLineDetails(line, alertMetres, lengthM);
    return det ? det.segments : null;
}

/**
 * Presentation tier classification across all HUD road/nav alert types:
 *   - 'flash_then_pill': immediate safety/enforcement hazards (2.5s attention card -> compact pill)
 *   - 'pill_only': persistent/non-critical road & traffic conditions (always compact pill, never large card)
 */
function classifyAlertPresentation(icon, severity, title) {
    const ic = String(icon || '').toLowerCase();
    const t = safeStr(title).toLowerCase();
    if (/wrong.?way|ghost|accident|crash|collision|stopped vehicle|stalled|road closed|blocked|emergency|fire/.test(t)) {
        return 'flash_then_pill';
    }
    if (ic === 'accident' || ic === 'hazard' || ic === 'stop' || ic === 'rail' ||
        ic === 'camera' || ic === 'school' || ic === 'pedestrian' ||
        ic === 'curve_left' || ic === 'curve_right' || ic === 'curve_s') {
        return 'flash_then_pill';
    }
    if (ic === 'traffic' || ic === 'roadwork' || ic === 'slippery' || ic === 'bump' || ic === 'toll' || ic === 'yield') {
        return 'pill_only';
    }
    return severity === 'red' ? 'flash_then_pill' : 'pill_only';
}

function inferIconFromText(text) {
    const s = safeStr(text).toLowerCase();
    if (!s) return 'traffic';
    if (/uneven|bump|pothole|rough\s*(?:road|surface|pavement)?|bad\s*road|surface|dip|hump/.test(s)) return 'bump';
    if (/slippery|ice|icy|snow|slush|aquaplan|wet road|black ice|frost/.test(s)) return 'slippery';
    if (/accident|crash|collision|breakdown|broken.?down|stopped vehicle|stalled/.test(s)) return 'accident';
    if (/roadwork|construction|lane clos|road clos|blocked|detour|maintenance/.test(s)) return 'roadwork';
    if (/camera|radar|speed trap|enforcement/.test(s)) return 'camera';
    if (/school|children|pedestrian|crosswalk/.test(s)) return 'school';
    if (/curve|bend|winding/.test(s)) return 'curve_s';
    if (/rail|train|level crossing/.test(s)) return 'rail';
    if (/wrong.?way|ghost|hazard|danger|debris|object|animal|fog|storm|flood|rock|fire|smoke/.test(s)) return 'hazard';
    return 'traffic';
}

function inferSeverityFromText(text, icon) {
    const s = safeStr(text).toLowerCase();
    if (/wrong.?way|ghost|collision|crash|accident|emergency|danger|stopped vehicle|road closed/.test(s)) return 'red';
    if (icon === 'accident' || icon === 'stop') return 'red';
    return 'amber';
}

// DisplayForesight DispForesightEvent enum (verified in G30 SOME/IP catalog)
const FORESIGHT_BY_NUM = {
    0: 'KEINE_ANZEIGE',
    1: 'GESCHWINDIGKEITSBEGRENZUNG',
    2: 'STRASSENVERLAUF',
    3: 'AUFHEBUNG',
    4: 'ABBIEGEMOEGLICHKEIT',
    5: 'KREISVERKEHR_LINKSVERKEHR',
    6: 'KREISVERKEHR_RECHTSVERKEHR',
    7: 'SPURWECHSEL_LINKS',
    8: 'SPURWECHSEL_RECHTS',
    9: 'STOPPSCHILD',
    10: 'AMPEL_OHNE_PRAEDIKTION',
    11: 'AMPEL_UNSICHER',
    12: 'AMPEL_ROT',
    13: 'AMPEL_ROT_GELB',
    14: 'AMPEL_GELB',
    15: 'AMPEL_GRUEN',
    16: 'AMPEL_GRUEN_PULSIEREND',
    17: 'AMPEL_GRUEN_SCHILD_RECHTS_OBEN',
    18: 'AMPEL_GRUEN_SCHILD_RECHTS_UNTEN',
    19: 'T_KREUZUNG',
    20: 'VORFAHRT_GEWAEHREN',
    21: 'AUSFAHRT_LINKS',
    22: 'AUSFAHRT_RECHTS',
    23: 'MAUTSTELLE',
    24: 'ANDREASKREUZ',
    25: 'ZEBRASTREIFEN',
    26: 'SPEED_BUMB',
    253: 'RESERVIERT_NICHT_VERFUEGBAR',
    254: 'RESERVIERT_FEHLER',
    255: 'SIGNAL_UNBEFUELLT',
};

const FORESIGHT_INACTIVE = {
    KEINE_ANZEIGE: true,
    RESERVIERT_NICHT_VERFUEGBAR: true,
    RESERVIERT_FEHLER: true,
    SIGNAL_UNBEFUELLT: true,
};

const FORESIGHT_NATIVE_ROUTINE = {
    GESCHWINDIGKEITSBEGRENZUNG: true,
    STRASSENVERLAUF: true,
    AUFHEBUNG: true,
    ABBIEGEMOEGLICHKEIT: true,
    KREISVERKEHR_LINKSVERKEHR: true,
    KREISVERKEHR_RECHTSVERKEHR: true,
    SPURWECHSEL_LINKS: true,
    SPURWECHSEL_RECHTS: true,
    AMPEL_OHNE_PRAEDIKTION: true,
    AMPEL_UNSICHER: true,
    AMPEL_ROT: true,
    AMPEL_ROT_GELB: true,
    AMPEL_GELB: true,
    AMPEL_GRUEN: true,
    AMPEL_GRUEN_PULSIEREND: true,
    AMPEL_GRUEN_SCHILD_RECHTS_OBEN: true,
    AMPEL_GRUEN_SCHILD_RECHTS_UNTEN: true,
    T_KREUZUNG: true,
    AUSFAHRT_LINKS: true,
    AUSFAHRT_RECHTS: true,
};

const FORESIGHT_RENDER_MAP = {
    SPEED_BUMB: { icon: 'bump', title: 'SPEED BUMP', severity: 'amber', priority: 84, presentation: 'pill_only' },
    SPEED_BUMP: { icon: 'bump', title: 'SPEED BUMP', severity: 'amber', priority: 84, presentation: 'pill_only' },
    UNEVEN_ROAD: { icon: 'bump', title: 'UNEVEN SURFACE', severity: 'amber', priority: 84, presentation: 'pill_only' },
    ROUGH_ROAD: { icon: 'bump', title: 'ROUGH ROAD', severity: 'amber', priority: 84, presentation: 'pill_only' },
    BAD_ROAD: { icon: 'bump', title: 'ROUGH ROAD', severity: 'amber', priority: 84, presentation: 'pill_only' },
    BUMP: { icon: 'bump', title: 'UNEVEN SURFACE', severity: 'amber', priority: 84, presentation: 'pill_only' },
    DIP: { icon: 'bump', title: 'UNEVEN SURFACE', severity: 'amber', priority: 84, presentation: 'pill_only' },
    SLIPPERY_ROAD: { icon: 'slippery', title: 'SLIPPERY ROAD', severity: 'amber', priority: 84, presentation: 'pill_only' },
    ICY_ROAD: { icon: 'slippery', title: 'ICY ROAD', severity: 'amber', priority: 86, presentation: 'pill_only' },
    ROAD_FLOODS: { icon: 'slippery', title: 'FLOODED ROAD', severity: 'amber', priority: 84, presentation: 'pill_only' },
    ROADWORKS: { icon: 'roadwork', title: 'ROADWORKS', severity: 'amber', priority: 80, presentation: 'pill_only' },
    FALLING_ROCKS: { icon: 'hazard', title: 'FALLING ROCKS', severity: 'amber', priority: 84, presentation: 'pill_only' },
    ANIMALS: { icon: 'hazard', title: 'ANIMALS AHEAD', severity: 'amber', priority: 84, presentation: 'pill_only' },
    FOG_AREA: { icon: 'hazard', title: 'FOG AHEAD', severity: 'amber', priority: 80, presentation: 'pill_only' },
    ANDREASKREUZ: { icon: 'rail', title: 'RAIL CROSSING', severity: 'amber', priority: 85, presentation: 'flash_then_pill' },
    LEVEL_CROSSING: { icon: 'rail', title: 'RAIL CROSSING', severity: 'amber', priority: 85, presentation: 'flash_then_pill' },
    ZEBRASTREIFEN: { icon: 'pedestrian', title: 'CROSSWALK', severity: 'amber', priority: 82, presentation: 'flash_then_pill' },
    CROSSWALK: { icon: 'pedestrian', title: 'CROSSWALK', severity: 'amber', priority: 82, presentation: 'flash_then_pill' },
    MAUTSTELLE: { icon: 'toll', title: 'TOLL BOOTH', severity: 'amber', priority: 75, presentation: 'pill_only' },
    TOLLSTATION: { icon: 'toll', title: 'TOLL BOOTH', severity: 'amber', priority: 75, presentation: 'pill_only' },
    STOPPSCHILD: { icon: 'stop', title: 'STOP AHEAD', severity: 'red', priority: 88, presentation: 'flash_then_pill' },
    STOP: { icon: 'stop', title: 'STOP AHEAD', severity: 'red', priority: 88, presentation: 'flash_then_pill' },
    VORFAHRT_GEWAEHREN: { icon: 'yield', title: 'YIELD AHEAD', severity: 'amber', priority: 80, presentation: 'pill_only' },
    RIGHT_OF_WAY: { icon: 'yield', title: 'YIELD AHEAD', severity: 'amber', priority: 80, presentation: 'pill_only' },
};

function normalizeForesightEvent(raw) {
    if (raw === null || raw === undefined) return { kind: 'inactive', name: '' };
    if (typeof raw === 'number') {
        const mapped = FORESIGHT_BY_NUM[raw];
        if (!mapped) return { kind: 'unknown', name: 'NUM_' + raw };
        raw = mapped;
    }
    const name = String(raw || '').toUpperCase().trim();
    if (!name || FORESIGHT_INACTIVE[name]) return { kind: 'inactive', name };
    if (FORESIGHT_NATIVE_ROUTINE[name]) return { kind: 'routine', name };
    if (FORESIGHT_RENDER_MAP[name]) return { kind: 'render', name, spec: FORESIGHT_RENDER_MAP[name] };
    return { kind: 'unknown', name };
}

function decodeDisplayForesight(v) {
    if (!isObj(v)) return { kind: 'inactive', takeover: false, distM: null, name: '' };
    const ev = normalizeForesightEvent(v.dispForesightEvent);
    const rawDist = v.dispSpeedForesightDistance;
    const distM = (isNum(rawDist) && rawDist > 0 && rawDist < 65535) ? rawDist : null;
    const tor = v.dispTakeOverRequestReason;
    let takeover = false;
    if (typeof tor === 'number') {
        takeover = tor > 0 && tor < 14;
    } else if (typeof tor === 'string') {
        const up = tor.toUpperCase();
        takeover = Boolean(up && up !== 'KEINE_ANZEIGE' && up !== 'NO_REQUEST' && up !== 'SIGNAL_UNBEFUELLT' && up !== 'INVALID' && !/^KEIN/.test(up));
    }
    return { kind: ev.kind, name: ev.name, spec: ev.spec || null, distM, takeover, takeoverRaw: tor };
}

// DisplayDataServer2 / DisplayDataServer warnBrakeCoordinator (WBK)
const WBK_INACTIVE_MODES = {
    '0': true, NO_WARNING: true, LDM_WBK_MODE_OFF: true, OFF: true, INVALID: true, '255': true,
};
const WBK_INACTIVE_SYMS = {
    '0': true, NO_WARNING: true, LDM_WBK_OFF: true, OFF: true, FLASH_OFF: true, '19': true, INVALID: true, '255': true,
};

function decodeWbkWarning(v) {
    if (!isObj(v)) return { active: false, critical: false, mode: 'NONE', sym: 'NONE' };
    const wbk = isObj(v.warnBrakeCoordinator) ? v.warnBrakeCoordinator : v;
    if (!isObj(wbk)) return { active: false, critical: false, mode: 'NONE', sym: 'NONE' };
    const rawMode = wbk.wbkMode !== undefined ? wbk.wbkMode : wbk.modeWBK;
    const rawSym = wbk.wbkSym !== undefined ? wbk.wbkSym : wbk.symbolWBK;
    const modeStr = (rawMode === null || rawMode === undefined) ? '0' : String(rawMode).toUpperCase().trim();
    const symStr = (rawSym === null || rawSym === undefined) ? '0' : String(rawSym).toUpperCase().trim();
    const modeActive = !WBK_INACTIVE_MODES[modeStr];
    const symActive = !WBK_INACTIVE_SYMS[symStr];
    const critical = modeStr === '2' || modeStr === 'CRITICAL_WARNING' || modeStr === 'LDM_WBK_MODE_WARNING';
    return {
        active: modeActive || symActive,
        critical,
        mode: modeStr,
        sym: symStr,
    };
}

// ConnectivityAggregator.aggregatedCallState
const CALL_NAMES = { DISCONNECTED: 0, INCOMING: 1, ACTIVE: 2, DIALING: 3, HELD: 4 };
function decodeCallState(v) {
    if (v === undefined || v === null) return null;
    if (v === false) return 0;
    if (Array.isArray(v)) {
        return v.length === 0 ? 0 : decodeCallState(v[0]);
    }
    if (isObj(v)) {
        const inner = v.aggregatedCallState !== undefined ? v.aggregatedCallState
            : (v.callState !== undefined ? v.callState
                : (v.value !== undefined ? v.value
                    : (v.state !== undefined ? v.state : undefined)));
        if (inner !== undefined && inner !== v) return decodeCallState(inner);
        const keys = Object.keys(v);
        if (keys.length === 0) return 0;
        if (keys.length === 1 && v[keys[0]] !== v) return decodeCallState(v[keys[0]]);
        return null;
    }
    if (typeof v === 'number' && isFinite(v)) {
        const n = Math.round(v);
        if (n === 0 || n >= 5) return 0;
        return (n >= 1 && n <= 4) ? n : null;
    }
    if (typeof v === 'string') {
        const s = v.toUpperCase().trim();
        if (!s) return null;
        if (CALL_NAMES[s] !== undefined) return CALL_NAMES[s];
        if (/^\d+$/.test(s)) {
            const n = Number(s);
            if (n === 0 || n >= 5) return 0;
            return (n >= 1 && n <= 4) ? n : null;
        }
        // Check negative/idle forms BEFORE 'ACTIVE' / 'CONNECT' so NO_ACTIVE_CALL / INACTIVE / NOT_CONNECTED never stick
        if (/(NO_?CALL|NO_?ACTIVE|INACTIVE|NOT_?ACTIVE|NOT_?CONNECT|DISCONNECT|IDLE|NONE|ENDED|TERMINAT|RELEASED|FINISHED|CLEARED|HANGUP|HUNG_?UP|^OFF$|_OFF$|EMPTY|UNKNOWN|INVALID|UNAVAIL)/.test(s)) {
            return 0;
        }
        if (s.indexOf('INCOMING') !== -1 || s.indexOf('RING') !== -1 || s.indexOf('ALERT') !== -1) return 1;
        if (s.indexOf('DIAL') !== -1 || s.indexOf('OUTGOING') !== -1 || s.indexOf('CALLING') !== -1) return 3;
        if (s.indexOf('HOLD') !== -1 || s.indexOf('HELD') !== -1) return 4;
        if (s.indexOf('ACTIVE') !== -1 || s.indexOf('CONNECT') !== -1 || s.indexOf('TALK') !== -1 ||
            s.indexOf('ESTABLISH') !== -1 || s.indexOf('CONVERSATION') !== -1) return 2;
    }
    return null;
}

// TrafficInformation2.warningPopup / TrafficInformation.tiDisplayPopup
function decodeTrafficPopupArgs(args, sourceName) {
    let showPopup = false;
    let popupType = '';
    let msg = null;
    let raw = null;
    if (args.length === 1 && isObj(args[0])) {
        const o = args[0];
        raw = o;
        showPopup = o.showPopup === true || o.showPopup === 1;
        popupType = o.popupType !== undefined ? String(o.popupType) : (o.interactionType !== undefined ? String(o.interactionType) : '');
        msg = isObj(o.trafficMessage) ? o.trafficMessage : (isObj(o.trafficMessageDetails) ? o.trafficMessageDetails : null);
    } else {
        raw = args;
        showPopup = args[0] === true || args[0] === 1;
        if (sourceName === 'traffic_popup') {
            popupType = args[2] !== undefined ? String(args[2]) : '';
            msg = isObj(args[3]) ? args[3] : null;
        } else {
            popupType = args[1] !== undefined ? String(args[1]) : '';
            msg = isObj(args[2]) ? args[2] : null;
        }
    }
    if (!showPopup) return { show: false, action: 'clear', raw };

    const ptUp = popupType.toUpperCase();
    // Interactive detour/route-improvement pop-ups should always yield so driver can accept/decline on BMW HUD
    if (ptUp === 'DETOUR' || ptUp === '1' || ptUp === 'IMPROVEMENT' || ptUp === '3' || ptUp === 'ONLINE_ALTERNATIVE' || ptUp === '4') {
        return { show: true, action: 'yield', reason: sourceName + '_' + ptUp.toLowerCase(), raw };
    }

    const eventName = msg ? safeStr(msg.eventName) : '';
    const cause = msg ? safeStr(msg.eventTextCause) : '';
    const loc1 = msg ? safeStr(msg.primaryLocationName) : '';
    const loc2 = msg ? safeStr(msg.secondaryLocationName) : '';
    const decDist = msg ? decodeNaviDistance(msg.distanceToEvent) : { metres: null, dist: null, unit: null };
    const decLen = msg ? decodeNaviDistance(msg.eventLength) : { metres: null, dist: null, unit: null };
    const rawDist = decDist.metres;
    const inside = rawDist !== null && rawDist <= 30;
    let delaySec = msg ? decodeNaviDelaySec(msg.eventDelay) : 0;
    const avgSpdObj = msg && isObj(msg.averageSpeed) && msg.averageSpeed.valid !== false ? msg.averageSpeed : null;
    const avgSpdRawUnit = avgSpdObj ? unwrapEnumVal(avgSpdObj.unit) : null;
    const avgSpdUnitStr = avgSpdRawUnit !== null && avgSpdRawUnit !== undefined ? String(avgSpdRawUnit).toUpperCase().trim() : '';
    const avgSpdIsMph = avgSpdRawUnit === 2 || avgSpdRawUnit === 3 ||
        avgSpdUnitStr === '2' || avgSpdUnitStr === '3' ||
        avgSpdUnitStr.indexOf('MPH') >= 0 || avgSpdUnitStr.indexOf('MI_P_H') >= 0 || avgSpdUnitStr.indexOf('MILE') >= 0;
    const avgSpdKmh = avgSpdObj && isNum(avgSpdObj.value) && avgSpdObj.value > 0 && avgSpdObj.value < 300
        ? (avgSpdIsMph ? avgSpdObj.value * 1.609344 : avgSpdObj.value)
        : null;
    const timeInTrafficSec = (decLen.metres && decLen.metres >= 150 && avgSpdKmh && avgSpdKmh >= 2)
        ? Math.round(((decLen.metres / 1000) / avgSpdKmh) * 3600)
        : 0;
    const validTimeInTraffic = (timeInTrafficSec >= 30 && timeInTrafficSec <= MAX_PLAUSIBLE_DELAY_SEC) ? timeInTrafficSec : 0;
    // When BMW navigation reports precise eventLength + averageSpeed:
    //   - Inside traffic: use remaining time through the jam (eventLength / averageSpeed)
    //   - Approaching: use eventLength / averageSpeed whenever eventDelay is omitted
    if (validTimeInTraffic && (inside || !delaySec)) {
        delaySec = validTimeInTraffic;
    }

    const title = eventName || cause;
    if (!title) {
        return { show: true, action: 'yield', reason: sourceName + '_no_text', raw };
    }
    const combined = title + ' ' + cause;
    const icon = inferIconFromText(combined);
    const severity = inferSeverityFromText(combined, icon);
    const presentation = classifyAlertPresentation(icon, severity, combined);
    const delayTxt = formatDelayMin(delaySec, false);
    const delayCompact = formatDelayMin(delaySec, true);
    let subtitle = '';
    if (eventName && cause && cause.toLowerCase() !== eventName.toLowerCase()) {
        subtitle = cause;
    } else if (loc1) {
        subtitle = loc2 ? (loc1 + ' / ' + loc2) : loc1;
    }
    if (delayTxt) {
        subtitle = subtitle ? (delayTxt + '  ' + subtitle) : delayTxt;
    }
    const traffic = icon === 'traffic' ? {
        lengthM: decLen.metres,
        lengthDist: decLen.dist,
        lengthUnit: decLen.unit,
        delaySec,
        delayText: delayCompact || delayTxt,
        segments: null,
        severityLevel: classifyTrafficSeverity({ delaySec, lengthM: decLen.metres, avgSpeedKmh: avgSpdKmh }),
        progressFrac: inside ? 0.15 : 0,
    } : null;

    return {
        show: true,
        action: 'render',
        raw,
        alert: {
            // Stable ID without mutable delay/subtitle so live updates never re-trigger the 2.5s attention flash
            id: sourceName + ':' + icon + ':' + title,
            source: sourceName,
            icon,
            title,
            subtitle,
            dist: decDist.dist,
            unit: decDist.unit,
            metres: rawDist,
            lengthM: decLen.metres,
            lengthDist: decLen.dist,
            lengthUnit: decLen.unit,
            severity,
            presentation,
            inside,
            traffic,
            priority: severity === 'red' ? 98 : (icon === 'traffic' ? 76 : 90),
        },
    };
}

// ConnectedForesight.backendDataRoadCondition (cloud road-condition foresight -> recreate as HUD pill + log raw code)
function decodeRoadConditionDistanceM(val, unit) {
    if (!isNum(val) || val < 0 || val === 1023 || val >= 65535) return null;
    const u = isNum(unit) ? unit : -1;
    if (u === 2 || u === 5) return Math.round(val * 0.9144); // yards -> m
    if (u === 6) return Math.round(val * 0.3048); // feet -> m
    return Math.round(val);
}

function decodeConnectedRoadCondition(args) {
    let o = null;
    if (args.length === 1 && isObj(args[0])) {
        o = args[0];
    } else if (args.length >= 2) {
        o = {
            backendDataRoadConditionEventtype: args[0],
            backendDataRoadConditionUnit: args[1],
            backendDataRoadConditionEventnr: args[2],
            backendDataRoadConditionOccurProbability: args[3],
            backendDataRoadConditionDistance: args[4],
            backendDataRoadConditionLength: args[5],
            backendDataRoadConditionIndividualProperty1: args[6],
            backendDataRoadConditionIndividualProperty2: args[7],
            backendDataRoadConditionIndividualProperty3: args[8],
        };
    }
    if (!isObj(o)) return { active: false, raw: args };
    const et = o.backendDataRoadConditionEventtype;
    const dist = o.backendDataRoadConditionDistance;
    const prob = o.backendDataRoadConditionOccurProbability;
    const inactiveType = et === null || et === undefined || et === 0 || et === 15 || et === 255;
    const invalidDist = dist === null || dist === undefined || dist === 1023 || dist === 65535;
    const rawLen = o.backendDataRoadConditionLength;
    const validLen = isNum(rawLen) && rawLen > 0 && rawLen !== 1023 && rawLen < 65535;
    const zeroProb = prob === 0;
    const active = !inactiveType && !zeroProb && (!invalidDist || validLen);
    const metres = active ? decodeRoadConditionDistanceM(dist, o.backendDataRoadConditionUnit) : null;
    const lengthM = active ? decodeRoadConditionDistanceM(rawLen, o.backendDataRoadConditionUnit) : null;
    return {
        active,
        eventType: et,
        distance: dist,
        unit: o.backendDataRoadConditionUnit,
        length: o.backendDataRoadConditionLength,
        metres,
        lengthM,
        prob,
        raw: o,
    };
}

const ADAS_OFFSET_METRES = {
    0: 18, WERT_0_BIS_36: 18,
    1: 54, WERT_36_BIS_72: 54,
    2: 90, WERT_72_BIS_109: 90,
    3: 127, WERT_109_BIS_145: 127,
    4: 163, WERT_145_BIS_182: 163,
    5: 200, WERT_182_BIS_218: 200,
    6: 250, WERT_AB_218: 250,
};

// ADAS.navGraphSpeedHazardEvent (HAZARD_EVENT_ID1..8 -> recreate as HUD pill with decoded distance band + log raw ID)
function decodeAdasHazard(v) {
    if (!isObj(v)) return { active: false, id: 'NONE', metres: null, raw: v };
    const rawId = v.iDHazardEvent1;
    if (rawId === null || rawId === undefined || rawId === 0 || rawId === 13 || rawId === 15 || rawId === 255) {
        return { active: false, id: 'NONE', metres: null, raw: v };
    }
    const idStr = String(rawId).toUpperCase().trim();
    if (!idStr || idStr === 'CURRENTLY_NO_HAZARD_EVENT_AVAILABLE' || idStr === 'SIGNAL_UNBEFUELLT' || idStr === 'INVALID') {
        return { active: false, id: idStr || 'NONE', metres: null, raw: v };
    }
    const offRaw = v.offsetHazardEvent1;
    let metres = null;
    if (offRaw !== null && offRaw !== undefined) {
        const key = typeof offRaw === 'number' ? offRaw : String(offRaw).toUpperCase().trim();
        if (ADAS_OFFSET_METRES[key] !== undefined) metres = ADAS_OFFSET_METRES[key];
    }
    return { active: true, id: idStr, metres, raw: v };
}

// ITSTraffic.popupMessage (TrafficITSDataTypes.PopupType: TRAFFIC=1, SAFETY=2, EMERGENCY=3)
function decodeItsPopup(args) {
    let show = false;
    let msg = null;
    let raw = args;
    if (args.length === 1 && isObj(args[0])) {
        raw = args[0];
        show = args[0].showPopup === true || args[0].showPopup === 1;
        msg = isObj(args[0].message) ? args[0].message : args[0];
    } else {
        show = args[0] === true || args[0] === 1;
        msg = isObj(args[1]) ? args[1] : null;
    }
    if (!show) return { active: false, raw };
    const pt = msg && msg.popupType !== undefined ? msg.popupType : null;
    const ptStr = pt === null || pt === undefined ? '' : String(pt).toUpperCase().trim();
    if (pt === 1 || ptStr === '1' || ptStr === 'TRAFFIC') {
        return { active: true, kind: 'traffic', icon: 'traffic', title: 'TRAFFIC', severity: 'amber', presentation: 'pill_only', priority: 76, raw };
    }
    if (pt === 3 || ptStr === '3' || ptStr === 'EMERGENCY') {
        return { active: true, kind: 'emergency', icon: 'hazard', title: 'ROAD HAZARD', severity: 'red', presentation: 'flash_then_pill', priority: 96, raw };
    }
    return { active: true, kind: 'safety', icon: 'hazard', title: 'ROAD HAZARD', severity: 'amber', presentation: 'pill_only', priority: 84, raw };
}

/**
 * Decode road-hazard / local warning TrafficEvent items from BMW TrafficWidget:
 *   - trafficWidgetPanel.trafficSituationAroundPosition.trafficEvents[] (fires even when cruising without a route)
 *   - trafficLineForActiveGuidedRoute.items[].trafficEvent / activeGuidedRoute.trafficLine.items[].trafficEvent
 * Only warning/hazard events (not routine congestion) are emitted here so traffic jams keep their
 * proportional segment ribbon pipeline intact while uneven road / slippery / roadwork / accident warnings
 * are immediately redrawn on Cluster+ HUD with live distance countdown.
 */
function decodeTrafficWidgetHazards(v) {
    if (!isObj(v)) return [];
    const rawEvents = [];
    const collectLineEvents = (line) => {
        if (!isObj(line) || !Array.isArray(line.items)) return;
        const rawCcp = isNum(line.ccpDistanceToHorizont) ? line.ccpDistanceToHorizont
            : (isNum(line.ccpDistanceToHorizon) ? line.ccpDistanceToHorizon : null);
        const totalLen = isNum(line.length) && line.length > 0 ? line.length : null;
        for (let i = 0; i < line.items.length; i++) {
            const it = line.items[i];
            const te = isObj(it) && isObj(it.trafficEvent) ? it.trafficEvent : null;
            if (te) rawEvents.push({ ev: te, ccp: rawCcp, totalLen });
        }
    };
    if (isObj(v.trafficSituationAroundPosition) && Array.isArray(v.trafficSituationAroundPosition.trafficEvents)) {
        const list = v.trafficSituationAroundPosition.trafficEvents;
        for (let i = 0; i < list.length; i++) {
            if (isObj(list[i])) rawEvents.push({ ev: list[i], ccp: null, totalLen: null });
        }
    }
    if (isObj(v.activeGuidedRoute) && isObj(v.activeGuidedRoute.trafficLine)) {
        collectLineEvents(v.activeGuidedRoute.trafficLine);
    }
    if (isObj(v.trafficLine)) collectLineEvents(v.trafficLine);
    if (Array.isArray(v.items)) collectLineEvents(v);

    const out = [];
    for (let i = 0; i < rawEvents.length; i++) {
        const te = rawEvents[i].ev;
        const cause = safeStr(te.eventTextCause || te.eventName || '');
        if (!cause) continue;
        const icon = inferIconFromText(cause);
        const isWarn = te.isWarning === true || te.isWarning === 1;
        // Skip routine traffic congestion unless explicitly flagged as a warning hazard
        if (icon === 'traffic' && !isWarn) continue;
        const finalIcon = (icon === 'traffic' && isWarn) ? 'hazard' : icon;
        const decDist = decodeNaviDistance(te.formattedDistance);
        let metres = decDist.metres;
        const dth = isNum(te.distanceToHorizont) ? te.distanceToHorizont
            : (isNum(te.distanceToHorizon) ? te.distanceToHorizon : null);
        if (metres === null && dth !== null && dth >= 0) {
            const ccp = rawEvents[i].ccp;
            const totalLen = rawEvents[i].totalLen;
            if (ccp !== null) {
                const scale = (Math.abs(ccp) <= 1.05 && Math.abs(dth) <= 1.05 && totalLen && totalLen > 10) ? totalLen : 1;
                metres = Math.round(Math.abs(ccp - dth) * scale);
            } else if (dth <= 100000) {
                metres = Math.round(dth);
            }
        }
        if (metres !== null && metres > HORIZON_ALERT_M) continue;
        const decLen = decodeNaviDistance(te.formattedLength || te.eventLength || te.length);
        const severity = inferSeverityFromText(cause, finalIcon);
        const presentation = classifyAlertPresentation(finalIcon, severity, cause);
        const inside = te.isInsideEvent === true || (metres !== null && metres <= 30);
        const idKey = (te.messageID !== undefined && te.messageID !== null && String(te.messageID) !== '0')
            ? String(te.messageID)
            : (finalIcon + ':' + cause.toLowerCase());
        out.push({
            id: 'tw_hazard:' + idKey,
            source: 'traffic_widget_hazard',
            icon: finalIcon,
            title: cause,
            subtitle: '',
            dist: decDist.dist,
            unit: decDist.unit,
            metres,
            lengthM: decLen.metres,
            lengthDist: decLen.dist,
            lengthUnit: decLen.unit,
            severity,
            presentation,
            inside,
            priority: severity === 'red' ? 94 : 84,
        });
    }
    return out;
}

// Popup/foresight sources whose active alert directly explains a concurrent stock HUD slot 0x321 popup
const POPUP_FORESIGHT_SOURCES = {
    traffic_popup2: true,
    traffic_popup: true,
    traffic_widget_hazard: true,
    display_foresight: true,
    connected_road_condition: true,
    its_traffic: true,
    adas_hazard: true,
    rendered_notify: true,
};

// KombiIF.statusActiveCCMessage (passive observation only — never yields permanently)
function decodeActiveCheckControl(v) {
    if (!isObj(v)) return { active: false, id: 0, ctrl: 0 };
    const num = Number(v.numberDisplayControlCheckControlMessage);
    const ctrl = Number(v.displayControlCheckControlMessage);
    const validNum = isFinite(num) && num > 0 && num < 65535;
    const validCtrl = isFinite(ctrl) && ctrl > 0 && ctrl < 4095;
    return {
        active: validNum || validCtrl,
        id: validNum ? num : 0,
        ctrl: validCtrl ? ctrl : 0,
    };
}

class HudAlertTracker {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || null;
        this.logPath = o.alertLogPath ||
            (o.dataDir ? path.join(o.dataDir, 'hud-alerts.jsonl') : null) ||
            process.env.CLUSTER_METRICS_HUD_ALERT_LOG ||
            DEFAULT_LOG_FALLBACK;
        this.maxLogBytes = isNum(o.maxLogBytes) && o.maxLogBytes >= 4096 ? o.maxLogBytes : DEFAULT_MAX_LOG_BYTES;
        this.disableFileLog = Boolean(o.disableFileLog);

        this._stopped = false;
        this._subs = [];
        this._proxies = [];
        this._logDedupe = Object.create(null);

        // Active safety state (ALWAYS yields HUD)
        this._wbk = { active: false, critical: false, mode: 'NONE', sym: 'NONE', clearedAt: -Infinity, lastAt: -Infinity };
        this._takeover = { active: false, raw: null, lastAt: -Infinity };

        // Incoming phone call state
        this._call = { state: null, ringAt: -Infinity, endedAt: -Infinity };

        // Recreated popup & foresight alert states
        this._trafficPopup = null;  // { alert, untilMs }
        this._trafficWidgetHazard = null; // { alert, untilMs }
        this._foresight = null;     // { alert, untilMs }
        this._roadCondition = null; // { alert, untilMs }
        this._itsAlert = null;      // { alert, untilMs }
        this._adasHazard = null;    // { alert, untilMs }
        this._trafficSpans = Object.create(null); // alertId -> max observed lengthM for live Waze-style progress

        // Unseen/opaque yield slots (each auto-expires so a missed clear can never stick!)
        this._yields = Object.create(null); // source -> { reason, untilMs, sig }

        // DCSM 0x321 pop-up state
        this._slot321 = { active: false, content: '', endedAt: -Infinity };

        // Passive Check Control observer (log-only)
        this._lastCcSig = '';
        this._lastNotifySig = '';
        this._lastUnknownNavSig = '';
        this._lastIgnoredTrafficSig = '';
        this._trafficLine = null;
        this._trafficLineAt = -Infinity;

        // Counters & summary for Diagnostics UI
        this.stats = {
            rendered: 0,
            yielded: 0,
            unseenLogged: 0,
            totalLogged: 0,
            lastEvent: '',
            lastEventAt: 0,
            watchers: Object.create(null),
        };
        this._lastContext = { routeActive: false, hudSlots: '' };
    }

    _recordFileLog(entry, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const dedupeKey = String(entry.source || '') + '|' + String(entry.action || '') + '|' + String(entry.sig || entry.reason || '');
        const prevT = this._logDedupe[dedupeKey];
        if (typeof prevT === 'number' && now - prevT < LOG_DEDUPE_MS) return false;

        const keys = Object.keys(this._logDedupe);
        if (keys.length >= 256) {
            this._logDedupe = Object.create(null);
        }
        this._logDedupe[dedupeKey] = now;

        this.stats.totalLogged++;
        if (entry.action === 'render') this.stats.rendered++;
        else if (entry.action === 'yield') this.stats.yielded++;
        if (entry.unseen) this.stats.unseenLogged++;
        this.stats.lastEvent = String(entry.action || 'obs') + ':' + String(entry.reason || entry.source || '');
        this.stats.lastEventAt = now;

        if (this.log && typeof this.log.info === 'function') {
            try {
                this.log.info('hud-alert [' + entry.action + '] ' + entry.source + ' (' + entry.reason + ')');
            } catch (e) { /* ignore */ }
        }

        if (this.disableFileLog || !this.logPath) return true;
        try {
            const dir = path.dirname(this.logPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            try {
                const st = fs.statSync(this.logPath);
                if (st && st.size >= this.maxLogBytes) {
                    const rotPath = this.logPath + '.1';
                    try { fs.unlinkSync(rotPath); } catch (e) { /* ignore */ }
                    try { fs.renameSync(this.logPath, rotPath); } catch (e) { /* ignore */ }
                }
            } catch (e) { /* file does not exist yet */ }
            const lineObj = {
                ts: new Date(now).toISOString(),
                action: entry.action,
                source: entry.source,
                reason: entry.reason,
                unseen: Boolean(entry.unseen),
                routeActive: Boolean(this._lastContext.routeActive),
                hudSlots: this._lastContext.hudSlots || '',
            };
            if (entry.alert) lineObj.alert = entry.alert;
            if (entry.raw !== undefined) lineObj.raw = sanitizeRaw(entry.raw, 0);
            fs.appendFileSync(this.logPath, JSON.stringify(lineObj) + '\n', 'utf8');
        } catch (e) {
            // Never stall or throw on read-only FS
        }
        return true;
    }

    _setYield(source, reason, ttlMs, nowMs, raw, unseen) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        this._yields[source] = {
            reason,
            untilMs: now + (isNum(ttlMs) ? ttlMs : UNSEEN_YIELD_TTL_MS),
        };
        this._recordFileLog({
            action: 'yield',
            source,
            reason,
            unseen: Boolean(unseen),
            sig: reason,
            raw,
        }, now);
    }

    _clearYield(source) {
        delete this._yields[source];
    }

    feedWbk(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const w = decodeWbkWarning(v);
        if (w.active) {
            const changed = !this._wbk.active || this._wbk.mode !== w.mode || this._wbk.sym !== w.sym;
            this._wbk.active = true;
            this._wbk.critical = w.critical;
            this._wbk.mode = w.mode;
            this._wbk.sym = w.sym;
            this._wbk.lastAt = now;
            this._wbk.clearedAt = -Infinity;
            if (changed) {
                this._recordFileLog({
                    action: 'yield',
                    source: 'wbk_safety',
                    reason: 'wbk_' + w.sym.toLowerCase() + '_' + w.mode.toLowerCase(),
                    unseen: false,
                    sig: w.mode + '|' + w.sym,
                    raw: isObj(v) && isObj(v.warnBrakeCoordinator) ? v.warnBrakeCoordinator : v,
                }, now);
            }
        } else if (this._wbk.active) {
            this._wbk.active = false;
            this._wbk.critical = false;
            this._wbk.clearedAt = now;
        }
    }

    feedCallState(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const st = decodeCallState(v);
        if (st === null) return;
        const prev = this._call.state;
        this._call.state = st;
        if (st === 1 && prev !== 1) {
            this._call.ringAt = now;
            this._call.endedAt = -Infinity;
            this._recordFileLog({
                action: 'yield',
                source: 'phone_call',
                reason: 'incoming_call',
                unseen: false,
                sig: 'incoming',
                raw: v,
            }, now);
        } else if (prev === 1 && st !== 1) {
            this._call.endedAt = now;
        }
    }

    feedDisplayForesight(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const df = decodeDisplayForesight(v);
        if (df.takeover) {
            const changed = !this._takeover.active || this._takeover.raw !== df.takeoverRaw;
            this._takeover.active = true;
            this._takeover.raw = df.takeoverRaw;
            this._takeover.lastAt = now;
            if (changed) {
                this._recordFileLog({
                    action: 'yield',
                    source: 'display_foresight',
                    reason: 'takeover_' + String(df.takeoverRaw).toLowerCase(),
                    unseen: false,
                    sig: 'takeover|' + df.takeoverRaw,
                    raw: v,
                }, now);
            }
        } else {
            this._takeover.active = false;
        }

        if (df.kind === 'inactive' || df.kind === 'routine') {
            this._foresight = null;
            this._clearYield('display_foresight');
            return;
        }
        // Road-hazard foresight event (known enum OR undocumented foresight code — never collision/takeover, which is handled above)
        this._clearYield('display_foresight');
        if (df.distM !== null && df.distM > HORIZON_FORESIGHT_M) {
            this._foresight = null;
            return;
        }
        const isUnknownFs = df.kind === 'unknown';
        const spec = isUnknownFs
            ? { icon: 'hazard', title: 'ROAD HAZARD', severity: 'amber', priority: 82, presentation: 'pill_only' }
            : df.spec;
        const alert = {
            id: 'foresight:' + df.name,
            source: 'display_foresight',
            icon: spec.icon,
            title: spec.title,
            subtitle: '',
            dist: null,
            unit: null,
            metres: df.distM,
            severity: (!isUnknownFs && df.distM !== null && df.distM <= 150) ? 'red' : spec.severity,
            presentation: spec.presentation || classifyAlertPresentation(spec.icon, spec.severity, spec.title),
            inside: df.distM !== null && df.distM <= 25,
            priority: spec.priority,
        };
        const prevId = this._foresight && this._foresight.alert ? this._foresight.alert.id : '';
        this._foresight = { alert, untilMs: now + FORESIGHT_TTL_MS };
        if (prevId !== alert.id) {
            this._recordFileLog({
                action: 'render',
                source: 'display_foresight',
                reason: (isUnknownFs ? 'unseen_foresight_' : 'foresight_') + df.name.toLowerCase(),
                unseen: isUnknownFs,
                sig: alert.id,
                alert: { title: alert.title, icon: alert.icon, metres: alert.metres },
                raw: v,
            }, now);
        }
    }

    feedTrafficPopup(sourceName, args, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const dec = decodeTrafficPopupArgs(args, sourceName);
        if (!dec.show) {
            this._trafficPopup = null;
            this._clearYield(sourceName);
            return;
        }
        if (dec.action === 'yield') {
            this._trafficPopup = null;
            this._setYield(sourceName, dec.reason, UNSEEN_YIELD_TTL_MS, now, dec.raw, true);
            return;
        }
        this._clearYield(sourceName);
        this._trafficPopup = { alert: dec.alert, untilMs: now + POPUP_TTL_MS };
        this._recordFileLog({
            action: 'render',
            source: sourceName,
            reason: 'traffic_popup_' + dec.alert.icon,
            unseen: false,
            sig: dec.alert.id,
            alert: { title: dec.alert.title, subtitle: dec.alert.subtitle, icon: dec.alert.icon, metres: dec.alert.metres },
            raw: dec.raw,
        }, now);
    }

    feedItsPopup(args, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const dec = decodeItsPopup(args);
        if (!dec.active) {
            this._itsAlert = null;
            this._clearYield('its_traffic');
            return;
        }
        this._clearYield('its_traffic');
        const alert = {
            id: 'its_traffic:' + dec.kind,
            source: 'its_traffic',
            icon: dec.icon,
            title: dec.title,
            subtitle: '',
            dist: null,
            unit: null,
            metres: null,
            severity: dec.severity,
            presentation: dec.presentation,
            inside: false,
            priority: dec.priority,
        };
        this._itsAlert = { alert, untilMs: now + POPUP_TTL_MS };
        this._recordFileLog({
            action: 'render',
            source: 'its_traffic',
            reason: 'its_popup_' + dec.kind,
            unseen: false,
            sig: alert.id,
            alert: { title: alert.title, icon: alert.icon },
            raw: dec.raw,
        }, now);
    }

    feedConnectedRoadCondition(args, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const rc = decodeConnectedRoadCondition(args);
        if (!rc.active) {
            this._roadCondition = null;
            this._clearYield('connected_road_condition');
            return;
        }
        this._clearYield('connected_road_condition');
        const alert = {
            id: 'road_cond:' + String(rc.eventType),
            source: 'connected_road_condition',
            icon: 'hazard',
            title: 'ROAD HAZARD',
            subtitle: '',
            dist: null,
            unit: null,
            metres: rc.metres,
            lengthM: rc.lengthM,
            lengthDist: null,
            lengthUnit: null,
            severity: 'amber',
            presentation: 'pill_only',
            inside: (rc.metres !== null && rc.metres <= 25) || (rc.metres === null && rc.lengthM !== null && rc.lengthM > 0),
            priority: 82,
        };
        const prevId = this._roadCondition && this._roadCondition.alert ? this._roadCondition.alert.id : '';
        this._roadCondition = { alert, untilMs: now + POPUP_TTL_MS };
        if (prevId !== alert.id) {
            this._recordFileLog({
                action: 'render',
                source: 'connected_road_condition',
                reason: 'road_condition_' + String(rc.eventType),
                unseen: true,
                sig: alert.id,
                alert: { title: alert.title, icon: alert.icon, metres: alert.metres },
                raw: rc.raw,
            }, now);
        }
    }

    feedAdasHazard(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const hz = decodeAdasHazard(v);
        if (!hz.active) {
            this._adasHazard = null;
            this._clearYield('adas_hazard');
            return;
        }
        this._clearYield('adas_hazard');
        const alert = {
            id: 'adas_hazard:' + hz.id,
            source: 'adas_hazard',
            icon: 'hazard',
            title: 'ROAD HAZARD',
            subtitle: '',
            dist: null,
            unit: null,
            metres: hz.metres,
            severity: 'amber',
            presentation: 'pill_only',
            inside: hz.metres !== null && hz.metres <= 25,
            priority: 82,
        };
        const prevId = this._adasHazard && this._adasHazard.alert ? this._adasHazard.alert.id : '';
        this._adasHazard = { alert, untilMs: now + FORESIGHT_TTL_MS };
        if (prevId !== alert.id) {
            this._recordFileLog({
                action: 'render',
                source: 'adas_hazard',
                reason: 'adas_hazard_' + hz.id.toLowerCase(),
                unseen: true,
                sig: alert.id,
                alert: { title: alert.title, icon: alert.icon, metres: alert.metres },
                raw: hz.raw,
            }, now);
        }
    }

    feedTrafficLine(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const dec = decodeTrafficLine(v);
        if (dec) {
            this._trafficLine = dec;
            this._trafficLineAt = now;
        } else {
            this._trafficLine = null;
            this._trafficLineAt = -Infinity;
        }
        this.feedTrafficWidgetPanel(v, now);
    }

    feedTrafficWidgetPanel(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const hazards = decodeTrafficWidgetHazards(v);
        if (!hazards.length) {
            // Only clear if the panel payload explicitly had a trafficEvents list or items array with zero hazards
            if (isObj(v) && (
                (isObj(v.trafficSituationAroundPosition) && Array.isArray(v.trafficSituationAroundPosition.trafficEvents)) ||
                Array.isArray(v.items) ||
                (isObj(v.activeGuidedRoute) && isObj(v.activeGuidedRoute.trafficLine))
            )) {
                this._trafficWidgetHazard = null;
            }
            return;
        }
        hazards.sort((a, b) => {
            if (b.priority !== a.priority) return b.priority - a.priority;
            const ma = isNum(a.metres) ? a.metres : 99999;
            const mb = isNum(b.metres) ? b.metres : 99999;
            return ma - mb;
        });
        const best = hazards[0];
        const prevId = this._trafficWidgetHazard && this._trafficWidgetHazard.alert ? this._trafficWidgetHazard.alert.id : '';
        this._trafficWidgetHazard = { alert: best, untilMs: now + POPUP_TTL_MS };
        if (prevId !== best.id) {
            this._recordFileLog({
                action: 'render',
                source: 'traffic_widget_hazard',
                reason: 'tw_hazard_' + best.icon,
                unseen: false,
                sig: best.id,
                alert: { title: best.title, icon: best.icon, metres: best.metres },
                raw: v,
            }, now);
        }
    }

    feedCheckControl(v, nowMs) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const cc = decodeActiveCheckControl(v);
        if (!cc.active) {
            this._lastCcSig = '';
            return;
        }
        const sig = cc.id + ':' + cc.ctrl;
        if (sig === this._lastCcSig) return;
        this._lastCcSig = sig;
        // Observe & log only: persistent low-priority CC items must never permanently hide HUD
        this._recordFileLog({
            action: 'observe',
            source: 'check_control',
            reason: 'cc_id_' + cc.id,
            unseen: false,
            sig,
            raw: v,
        }, now);
    }

    _syncFromNav(hudNav, now) {
        if (!isObj(hudNav)) return;
        this._lastContext.routeActive = Boolean(hudNav.routeActive);
        this._lastContext.hudSlots = hudNav.hudSlots || '';
        if (!hudNav.routeActive && this._trafficLine) {
            this._trafficLine = null;
            this._trafficLineAt = -Infinity;
        }

        // 1. DCSM slot 0x321 stock HMI pop-ups (not yielded to by cluster-render default)
        if (hudNav.slot321Active) {
            const c = hudNav.slot321Content || 'popup';
            const changed = !this._slot321.active || this._slot321.content !== c;
            this._slot321.active = true;
            this._slot321.content = c;
            this._slot321.endedAt = -Infinity;
            if (changed) {
                this._recordFileLog({
                    action: 'yield',
                    source: 'dcsm_0x321',
                    reason: 'dcsm_0x321_' + c,
                    unseen: true,
                    sig: c,
                    raw: { slot: '0x321', content: c, hudSlots: hudNav.hudSlots },
                }, now);
            }
        } else if (this._slot321.active) {
            this._slot321.active = false;
            this._slot321.endedAt = now;
        }

        // 2. GuidanceRenderedContent NOTIFY / unknown non-map HUD views (even when !routeActive!)
        const notify = hudNav.renderedNotify;
        if (notify && notify.active) {
            const sig = String(notify.contentType || '') + '|' + String(notify.ramsesSceneId || 0) + '|' + (notify.alert ? notify.alert.id : '');
            if (sig !== this._lastNotifySig) {
                this._lastNotifySig = sig;
                this._recordFileLog({
                    action: notify.alert ? 'render' : 'yield',
                    source: 'rendered_notify',
                    reason: 'rendered_' + String(notify.contentType || 'notify').toLowerCase(),
                    unseen: !notify.alert,
                    sig,
                    alert: notify.alert ? { title: notify.alert.title, icon: notify.alert.icon, metres: notify.alert.metres } : undefined,
                    raw: notify.raw,
                }, now);
            }
        } else {
            this._lastNotifySig = '';
        }

        // 3. Unseen GuidanceEventList union kinds (log + yield if close)
        const unks = Array.isArray(hudNav.unknownEvents) ? hudNav.unknownEvents : [];
        if (unks.length > 0) {
            const first = unks[0];
            const sig = String(first.kind || 'unknown') + '|' + String(first.uid || '');
            if (sig !== this._lastUnknownNavSig) {
                this._lastUnknownNavSig = sig;
                this._recordFileLog({
                    action: first.shouldYield ? 'yield' : 'observe',
                    source: 'guidance_event_list',
                    reason: 'unseen_guidance_' + String(first.kind || 'unknown').toLowerCase(),
                    unseen: true,
                    sig,
                    raw: first.raw,
                }, now);
            }
        } else {
            this._lastUnknownNavSig = '';
        }

        // 4. Passive observation of filtered stub trafficEvent payloads (e.g. CarPlay Google Maps zero-struct)
        const ign = hudNav.ignoredTrafficEvent;
        if (ign && ign.raw) {
            const igSig = String(ign.source || '') + '|' + String(ign.guide || '');
            if (igSig !== this._lastIgnoredTrafficSig) {
                this._lastIgnoredTrafficSig = igSig;
                this._recordFileLog({
                    action: 'observe',
                    source: ign.source || 'guidance_traffic',
                    reason: 'ignored_stub_traffic_event_' + String(ign.guide || 'none').toLowerCase(),
                    unseen: false,
                    sig: igSig,
                    raw: ign.raw,
                }, now);
            }
        } else {
            this._lastIgnoredTrafficSig = '';
        }
    }

    _pickBestAlert(hudNav, units, now) {
        const candidates = [];

        if (this._trafficPopup && now <= this._trafficPopup.untilMs && this._trafficPopup.alert) {
            candidates.push(this._trafficPopup.alert);
        }
        if (this._trafficWidgetHazard && now <= this._trafficWidgetHazard.untilMs && this._trafficWidgetHazard.alert) {
            candidates.push(this._trafficWidgetHazard.alert);
        }
        if (this._foresight && now <= this._foresight.untilMs && this._foresight.alert) {
            candidates.push(this._foresight.alert);
        }
        if (this._roadCondition && now <= this._roadCondition.untilMs && this._roadCondition.alert) {
            candidates.push(this._roadCondition.alert);
        }
        if (this._itsAlert && now <= this._itsAlert.untilMs && this._itsAlert.alert) {
            candidates.push(this._itsAlert.alert);
        }
        if (this._adasHazard && now <= this._adasHazard.untilMs && this._adasHazard.alert) {
            candidates.push(this._adasHazard.alert);
        }
        if (isObj(hudNav)) {
            if (hudNav.renderedNotify && hudNav.renderedNotify.active && hudNav.renderedNotify.alert) {
                candidates.push(hudNav.renderedNotify.alert);
            }
            const navAlerts = Array.isArray(hudNav.navAlerts) ? hudNav.navAlerts : [];
            for (let i = 0; i < navAlerts.length; i++) {
                const a = navAlerts[i];
                if (!a) continue;
                const maxM = a.icon === 'traffic' ? HORIZON_TRAFFIC_M : HORIZON_ALERT_M;
                if (a.inside || a.metres === null || a.metres === undefined || a.metres <= maxM) {
                    candidates.push(a);
                }
            }
        }

        if (!candidates.length) return null;
        candidates.sort((a, b) => {
            const pa = isNum(a.priority) ? a.priority : 50;
            const pb = isNum(b.priority) ? b.priority : 50;
            if (pb !== pa) return pb - pa;
            const ma = isNum(a.metres) ? a.metres : 99999;
            const mb = isNum(b.metres) ? b.metres : 99999;
            return ma - mb;
        });

        const best = Object.assign({}, candidates[0]);
        if (!best.presentation) {
            best.presentation = classifyAlertPresentation(best.icon, best.severity, best.title);
        }
        if ((!best.dist || !best.unit) && isNum(best.metres)) {
            const fd = formatDistanceFromMetres(best.metres, units);
            best.dist = fd.dist;
            best.unit = fd.unit;
        }
        if ((!best.lengthDist || !best.lengthUnit) && isNum(best.lengthM) && best.lengthM > 0) {
            const flAll = formatDistanceFromMetres(best.lengthM, units);
            best.lengthDist = flAll.dist;
            best.lengthUnit = flAll.unit;
        }
        if (best.icon === 'traffic') {
            const tr = Object.assign({}, best.traffic || {});
            // Merge missing jam details (segments, delay, length, flow) from sibling BMW traffic candidates
            // (e.g. GuidanceEventList TrafficEvent vs Guidance.currentTrafficSituation vs TrafficInformation2)
            for (let i = 1; i < candidates.length; i++) {
                const sib = candidates[i];
                if (!sib || sib.icon !== 'traffic' || !sib.traffic) continue;
                const st = sib.traffic;
                if (!tr.segments && st.segments) tr.segments = st.segments;
                if (!(isNum(tr.delaySec) && tr.delaySec >= 30) && isNum(st.delaySec) && st.delaySec >= 30) {
                    tr.delaySec = st.delaySec;
                    if (!tr.delayText && st.delayText) tr.delayText = st.delayText;
                }
                if (!tr.delayText && st.delayText) tr.delayText = st.delayText;
                if (!(isNum(tr.lengthM) && tr.lengthM > 0) && isNum(st.lengthM) && st.lengthM > 0) {
                    tr.lengthM = st.lengthM;
                    if (!tr.lengthDist && st.lengthDist) { tr.lengthDist = st.lengthDist; tr.lengthUnit = st.lengthUnit; }
                }
                if (!tr.flow && st.flow) tr.flow = st.flow;
                if (!isNum(tr.dtd) && isNum(st.dtd)) tr.dtd = st.dtd;
            }
            if ((!tr.lengthDist || !tr.lengthUnit) && isNum(tr.lengthM) && tr.lengthM > 0) {
                const fl = formatDistanceFromMetres(tr.lengthM, units);
                tr.lengthDist = fl.dist;
                tr.lengthUnit = fl.unit;
            }
            if (isNum(tr.lengthM) && tr.lengthM > 0) {
                const spanKey = best.id || 'traffic';
                const prevMax = this._trafficSpans[spanKey] || 0;
                const maxLen = Math.max(prevMax, tr.lengthM);
                this._trafficSpans[spanKey] = maxLen;
                if (best.inside && maxLen > 0) {
                    tr.progressFrac = Math.max(0.06, Math.min(0.96, 1 - (tr.lengthM / maxLen)));
                } else {
                    tr.progressFrac = 0;
                }
            } else if (!isNum(tr.progressFrac)) {
                tr.progressFrac = best.inside ? 0.25 : 0;
            }
            tr.segments = normalizeTrafficSegments(tr.segments);
            // Enrich ANY traffic alert (including currentTrafficSituation) with live GuidanceEventList TrafficFlowItems
            if (!tr.segments && isObj(hudNav) && Array.isArray(hudNav.flowItems) && hudNav.flowItems.length > 0) {
                const matchedFlows = hudNav.flowItems.filter((fi) => {
                    if (!fi || !fi.flow) return false;
                    if (fi.dtd === null || !isNum(tr.dtd) || !(tr.lengthM > 0)) return true;
                    const endDtd = tr.dtd - tr.lengthM;
                    return fi.dtd <= tr.dtd + 500 && fi.dtd >= endDtd - 500;
                }).sort((x, y) => ((y.dtd || 0) - (x.dtd || 0)));
                while (matchedFlows.length > 0 && matchedFlows[0].flow === 'green') matchedFlows.shift();
                while (matchedFlows.length > 0 && matchedFlows[matchedFlows.length - 1].flow === 'green') matchedFlows.pop();
                if (matchedFlows.length > 0) {
                    tr.segments = normalizeTrafficSegments(
                        matchedFlows.slice(0, 12).map((fi) => ({ flow: fi.flow, weight: fi.len > 0 ? Math.round(fi.len) : 200 }))
                    );
                }
            }
            // TrafficWidget.trafficLineForActiveGuidedRoute is a stateful RTTI attribute (refreshed every few minutes),
            // so keep it alive for up to 15 min while the route remains active instead of expiring at 30s!
            if (this._trafficLine && (now - this._trafficLineAt) <= 900000) {
                const twMatch = matchTrafficLineDetails(
                    this._trafficLine,
                    best.inside ? 0 : best.metres,
                    tr.lengthM
                );
                if (twMatch) {
                    if (!tr.segments && twMatch.segments) tr.segments = normalizeTrafficSegments(twMatch.segments);
                    if (!(isNum(tr.delaySec) && tr.delaySec >= 30) && twMatch.delaySec >= 30) {
                        tr.delaySec = twMatch.delaySec;
                    }
                }
            }
            // Last-resort delay fallback: when BMW reports exactly 1 traffic event on route and nextDestinationInfo.delayTime is valid
            if (!(isNum(tr.delaySec) && tr.delaySec >= 30) && isObj(hudNav) &&
                hudNav.trafficMessageCount === 1 && isNum(hudNav.routeTrafficDelaySec) && hudNav.routeTrafficDelaySec >= 30) {
                tr.delaySec = hudNav.routeTrafficDelaySec;
            }
            if (!tr.severityLevel) {
                tr.severityLevel = classifyTrafficSeverity({
                    flow: tr.flow,
                    delaySec: tr.delaySec,
                    lengthM: tr.lengthM,
                });
            }
            if (!tr.delayText && isNum(tr.delaySec) && tr.delaySec >= 30) {
                tr.delayText = formatDelayMin(tr.delaySec, false);
            }
            best.traffic = tr;
        }
        return best;
    }

    snapshot(nowMs, opts) {
        const now = isNum(nowMs) ? nowMs : Date.now();
        const o = opts || {};
        const mode = o.mode === 'yield_only'
            ? 'yield_only'
            : ((o.mode === 'always_show' || o.mode === 'off') ? 'always_show' : 'show_and_yield');
        const hudNav = o.hudNav || null;
        const units = o.units || null;

        this._syncFromNav(hudNav, now);

        // Expire stale timers
        if (this._trafficPopup && now > this._trafficPopup.untilMs) this._trafficPopup = null;
        if (this._trafficWidgetHazard && now > this._trafficWidgetHazard.untilMs) this._trafficWidgetHazard = null;
        if (this._foresight && now > this._foresight.untilMs) this._foresight = null;
        if (this._roadCondition && now > this._roadCondition.untilMs) this._roadCondition = null;
        if (this._itsAlert && now > this._itsAlert.untilMs) this._itsAlert = null;
        if (this._adasHazard && now > this._adasHazard.untilMs) this._adasHazard = null;
        if (this._wbk.active && now - this._wbk.lastAt > WBK_STALE_MS) {
            this._wbk.active = false;
            this._wbk.clearedAt = now;
        }
        if (this._takeover.active && now - this._takeover.lastAt > WBK_STALE_MS) {
            this._takeover.active = false;
        }
        const yKeys = Object.keys(this._yields);
        for (let i = 0; i < yKeys.length; i++) {
            if (now > this._yields[yKeys[i]].untilMs) delete this._yields[yKeys[i]];
        }

        // 1. Active safety yield (ALWAYS yields HUD regardless of mode!)
        const wbkActive = this._wbk.active || (this._wbk.clearedAt > 0 && now - this._wbk.clearedAt < WBK_HOLD_MS);
        if (wbkActive) {
            return this._out(true, true, 'safety_wbk', null, mode);
        }
        if (this._takeover.active) {
            return this._out(true, true, 'safety_takeover', null, mode);
        }

        // 2. Incoming phone call yield (ALWAYS yields so driver can answer/decline on BMW HUD)
        const callRinging = (this._call.state === 1 && now - this._call.ringAt <= CALL_MAX_RING_MS) ||
            (this._call.endedAt > 0 && now - this._call.endedAt < CALL_GRACE_MS);
        if (callRinging) {
            return this._out(true, false, 'incoming_call', null, mode);
        }

        // 2a. BMW steering-wheel scroll list yield (0x322 / 0x371 / 0x372: media, radio, phone lists)
        // Always yields so the driver can browse stock lists cleanly even in 'always_show' mode.
        if (hudNav && hudNav.hudListSlot) {
            return this._out(true, false, 'hud_list_' + hudNav.hudListSlot, null, mode);
        }

        // Compute best recreated road/foresight/navigation alert before checking stock 0x321 popup slot
        const bestAlert = this._pickBestAlert(hudNav, units, now);

        // 2a. 'always_show' mode: keep Cluster+ HUD visible & redraw any detected road/hazard/traffic alerts
        // directly on Cluster+ HUD without yielding for stock BMW popups/detours/0x321.
        if (mode === 'always_show') {
            return this._out(false, false, '', bestAlert, mode);
        }

        // 2b. Recreated road-hazard / foresight / traffic popup alerts take precedence over stock 0x321
        // so BMW's concurrent 0x321 road-hazard popup (e.g. Rough road / Uneven surface / ConnectedForesight)
        // never yields away our own HUD pill in 'show_and_yield' mode.
        const explains321 = Boolean(bestAlert && (
            POPUP_FORESIGHT_SOURCES[bestAlert.source] ||
            ((bestAlert.source === 'guidance_event_list' || bestAlert.source === 'guidance_traffic') && bestAlert.icon !== 'traffic')
        ));
        if (explains321) {
            if (mode === 'yield_only') {
                return this._out(true, false, 'yield_alert_' + bestAlert.icon, null, mode);
            }
            return this._out(false, false, '', bestAlert, mode);
        }

        // 3. DCSM slot 0x321 stock HMI pop-up yield (unrelated stock HUD popups like Media list / Voice / ACC)
        const s321 = this._slot321.active || (this._slot321.endedAt > 0 && now - this._slot321.endedAt < SLOT_321_GRACE_MS);
        if (s321) {
            return this._out(true, false, 'hud_popup_0x321', null, mode);
        }

        // 4. Explicit yield slots (e.g. interactive DETOUR dialog on TrafficInformation2)
        const activeYieldKeys = Object.keys(this._yields);
        if (activeYieldKeys.length > 0) {
            const firstY = this._yields[activeYieldKeys[0]];
            return this._out(true, false, firstY.reason, null, mode);
        }

        // 5. GuidanceRenderedContent NOTIFY / unknown HUD card without a decoded recreatable alert
        if (hudNav && hudNav.renderedNotify && hudNav.renderedNotify.active && !hudNav.renderedNotify.alert) {
            return this._out(true, false, 'bmw_' + String(hudNav.renderedNotify.contentType || 'notify').toLowerCase(), null, mode);
        }

        // 6. Unseen imminent GuidanceEventList event marked shouldYield
        if (hudNav && Array.isArray(hudNav.unknownEvents)) {
            for (let i = 0; i < hudNav.unknownEvents.length; i++) {
                if (hudNav.unknownEvents[i] && hudNav.unknownEvents[i].shouldYield) {
                    return this._out(true, false, 'unseen_' + String(hudNav.unknownEvents[i].kind || 'nav_event').toLowerCase(), null, mode);
                }
            }
        }

        // 7. Recreated route-level navigation/traffic alert (or yield to BMW in 'yield_only' mode)
        if (bestAlert) {
            if (mode === 'yield_only') {
                return this._out(true, false, 'yield_alert_' + bestAlert.icon, null, mode);
            }
            return this._out(false, false, '', bestAlert, mode);
        }

        return this._out(false, false, '', null, mode);
    }

    _out(yieldHud, safetyYield, yieldReason, activeAlert, mode) {
        const wNames = Object.keys(this.stats.watchers).filter((k) => this.stats.watchers[k]);
        return {
            yieldHud: Boolean(yieldHud),
            safetyYield: Boolean(safetyYield),
            yieldReason: yieldReason || '',
            activeAlert: activeAlert || null,
            mode,
            logPath: this.logPath,
            stats: {
                rendered: this.stats.rendered,
                yielded: this.stats.yielded,
                unseenLogged: this.stats.unseenLogged,
                totalLogged: this.stats.totalLogged,
                lastEvent: this.stats.lastEvent,
                watchers: wNames.length,
            },
        };
    }

    start(ctx, log, opts) {
        this._stopped = false;
        const skipCallState = Boolean(opts && opts.skipCallState);
        const skipTsdc = Boolean(opts && opts.skipTsdc);
        if (log && !this.log) this.log = log;
        if (!ctx || !ctx.signals) return;

        const addWatch = (tag, iface, inst, handlers) => {
            if (typeof ctx.signals.watch !== 'function') return;
            try {
                const p = ctx.signals.watch(iface, inst, handlers, log);
                Promise.resolve(p).then((res) => {
                    if (!res) return;
                    if (this._stopped) {
                        try { if (res.shutdown) res.shutdown(); } catch (e) { /* ignore */ }
                        return;
                    }
                    this._subs.push(res);
                    if (!res.error) this.stats.watchers[tag] = true;
                }).catch(() => {});
            } catch (e) { /* optional */ }
        };

        const addBroadcast = (tag, iface, inst, eventName, handler) => {
            if (typeof ctx.signals.proxy !== 'function' || typeof ctx.signals.on !== 'function') return;
            try {
                Promise.resolve(ctx.signals.proxy(iface, inst)).then((px) => {
                    if (!px) return;
                    if (this._stopped) {
                        try { if (px.shutdown) px.shutdown(); } catch (e) { /* ignore */ }
                        return;
                    }
                    this._proxies.push(px);
                    this.stats.watchers[tag] = true;
                    ctx.signals.on(px, eventName, function () {
                        const args = Array.prototype.slice.call(arguments);
                        handler(args);
                    }, log);
                }).catch(() => {});
            } catch (e) { /* optional */ }
        };

        // 1. Active safety WBK (DisplayDataServer2 + legacy DisplayDataServer fallback)
        addWatch('wbk2', 'de.bmw.infotainment.displaydata.DisplayDataServer2', '1', {
            functionalLibraryData: (v) => this.feedWbk(v, Date.now()),
        });
        addWatch('wbk1', 'de.bmw.infotainment.displaydataserver.DisplayDataServer', '1', {
            functionalLibraryData: (v) => this.feedWbk(v, Date.now()),
        });

        // 2. Incoming phone calls (can be shared from SignalHub to avoid duplicate subscriptions)
        if (!skipCallState) {
            addWatch('call', 'de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator', '1', {
                aggregatedCallState: (v) => this.feedCallState(v, Date.now()),
            });
        }

        // 3. DisplayForesight + TrafficSignDisplayControl road hazard events (speed bumps, uneven road, rail, crosswalk, stop, yield, toll)
        addWatch('foresight', 'de.bmw.dass.DisplayForesight', '1', {
            displayForesight: (v) => this.feedDisplayForesight(v, Date.now()),
        });
        if (!skipTsdc) {
            addWatch('tsdcForesight', 'de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl', '1', {
                displayForesight: (v) => this.feedDisplayForesight(v, Date.now()),
            });
        }

        // 4. ConnectedForesight road condition broadcasts (recreate as HUD pill + log raw code for exact eventType mapping)
        addBroadcast('roadCond', 'de.bmw.infotainment.navigation.foresight.connected.ConnectedForesight', '1', 'backendDataRoadCondition', (args) => {
            this.feedConnectedRoadCondition(args, Date.now());
        });

        // (Note: navigation.ADAS.navGraphSpeedHazardEvent is setter-only on G30 with no getter/notifier,
        //  so feedAdasHazard() remains available for passive/mock feeds without subscribing on G30.)

        // 6. Traffic / Local Hazard warning pop-ups (recreate text cards, yield + log unknown/detours)
        addBroadcast('ti2', 'de.bmw.infotainment.navigation.traffic2.TrafficInformation2', 'Main_Instance', 'warningPopup', (args) => {
            this.feedTrafficPopup('traffic_popup2', args, Date.now());
        });
        addBroadcast('ti1', 'de.bmw.infotainment.navigation.traffic.TrafficInformation', 'Main_Instance', 'tiDisplayPopup', (args) => {
            this.feedTrafficPopup('traffic_popup', args, Date.now());
        });
        addBroadcast('its', 'de.bmw.infotainment.navigation.trafficits.ITSTraffic', 'Main_Instance', 'popupMessage', (args) => {
            this.feedItsPopup(args, Date.now());
        });

        // 7. TrafficWidget per-section route flow spans AND cruising local hazard warning events
        addWatch('tw', 'de.bmw.infotainment.navigation.trafficwidget.TrafficWidget', 'Main_Instance', {
            trafficLineForActiveGuidedRoute: (v) => this.feedTrafficLine(v, Date.now()),
            trafficWidgetPanel: (v) => {
                if (isObj(v) && isObj(v.activeGuidedRoute) && isObj(v.activeGuidedRoute.trafficLine)) {
                    this.feedTrafficLine(v.activeGuidedRoute.trafficLine, Date.now());
                }
                this.feedTrafficWidgetPanel(v, Date.now());
            },
        });
    }

    stop() {
        this._stopped = true;
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
        for (let i = 0; i < this._proxies.length; i++) {
            const p = this._proxies[i];
            try {
                if (p && typeof p.shutdown === 'function') p.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._proxies = [];
        this.stats.watchers = Object.create(null);
    }
}

module.exports = {
    HudAlertTracker,
    decodeDisplayForesight,
    decodeWbkWarning,
    decodeCallState,
    decodeTrafficPopupArgs,
    decodeNaviDistance,
    decodeNaviDelaySec,
    formatDelayMin,
    normalizeFlowToken,
    normalizeTrafficSegments,
    classifyTrafficSeverity,
    buildTrafficSegments,
    decodeTrafficLine,
    decodeTrafficWidgetHazards,
    matchTrafficLineSegments,
    matchTrafficLineDetails,
    classifyAlertPresentation,
    decodeConnectedRoadCondition,
    decodeAdasHazard,
    decodeItsPopup,
    decodeActiveCheckControl,
    formatDistanceFromMetres,
    inferIconFromText,
    inferSeverityFromText,
    HORIZON_ALERT_M,
    HORIZON_TRAFFIC_M,
    HORIZON_FORESIGHT_M,
    MAX_PLAUSIBLE_DELAY_SEC,
};
