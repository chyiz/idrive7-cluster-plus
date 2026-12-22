'use strict';
/**
 * nav_tracker.js - Read-only navigation & G30 HUD mini-map state tracker.
 *
 * Uses Redline's GuidanceEventList / Guidance maneuver decoders (`redline_nav`) and layers
 * G30-specific capabilities on top:
 *   1. Highway exit badge extraction from `DescriptionElement.icon.text` ("14B") or leading "Exit ...".
 *   2. Highway `passiveManeuver` promotion when a real maneuver follows within 300 m.
 *   3. Exact intersection Mini-Map (Junction View) auto-yield detection without distance hacks:
 *        a) GuidanceRenderedContent HUD view (`HIGH_GUIDING`, `JUNCTION_VIEW`, `CITY_HIGHWAY_MAP`, `TUNNEL`)
 *        b) Live DCSM2 slot table (/run/cluster-render/status.txt, mapped `0x01000200`/`0x01000201`)
 *        c) Lane-guidance-to-minimap clearing on BMW built-in nav + Waze-on-Cluster HUD status
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const {
    decodeEvent: baseDecodeEvent,
    metres,
    straightOn,
    staleThen,
    thenOf,
    enumOf,
    unionOf,
    distOf,
} = require('./lib/upstream/redline_nav');
const {
    inferIconFromText,
    inferSeverityFromText,
    decodeNaviDelaySec,
    formatDelayMin,
    normalizeFlowToken,
    classifyTrafficSeverity,
    classifyAlertPresentation,
} = require('./hud_alert_tracker');

const STALE_MS = 6000;
const QUERY_MS = 1000;
const QUERY_TIMEOUT_MS = 1800;
const PROXY_RETRY_MS = 30000;
const CALL_BACKOFF_MS = 2000;
const FAILS_RECONNECT = 5;
const LANES_MINIMAP_MAX_MS = 18000;
const NO_TURN_FALLBACK_MS = 5000;
const LANE_PROMO_MS = 420;
const HUD_MINIMAP_EXIT_HOLD_MS = 1200;

const DEFAULT_CR_STATUS = '/run/cluster-render/status.txt';
const DEFAULT_WAZE_STATUS = '/run/waze-on-cluster/status.json';

const RENDERED_CONTENT_TYPES = [
    'NONE', 'HIGH_GUIDING', 'JUNCTION_VIEW', 'CITY_HIGHWAY_MAP',
    'SIGN_POST_INFO', 'SAPA', 'TUNNEL', 'SCREENSHOT', 'NOTIFY',
];
const DISPLAY_TYPES = ['NONE', 'CID', 'IC', 'HUD'];
const GUIDING_STEPS = ['GS0', 'GS1', 'GS2', 'GS31', 'GS32'];

function isHighGuidingStep(m) {
    if (!m || m.passive || straightOn(m)) return false;
    return m.guidingStep === 'GS31' || m.guidingStep === 'GS32';
}

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function mono() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

function enumName(list, v) {
    if (typeof v === 'string') return list.indexOf(v) >= 0 ? v : null;
    if (typeof v === 'number' && v >= 0 && v < list.length && v === Math.floor(v)) return list[v];
    return null;
}

function safeStr(t) {
    return String(t || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\s\u00a0\u2000-\u200b\u202f\u205f\u3000]+/g, ' ').trim();
}

const US_STATE_CODES = 'CA|SR|WA|OR|NV|AZ|TX|NY|FL|IL|PA|OH|MI|GA|NC|VA|MA|NJ|CO|UT|MD|MN|WI|IN|MO|TN|SC|AL|LA|KY|OK|CT|IA|KS|AR|MS|NE|NM|ID|HI|NH|ME|RI|MT|DE|SD|ND|AK|VT|WY|WV|DC';

function iconMetaStr(icon) {
    if (!isObj(icon)) return '';
    return [icon.type, icon.iconType, icon.category, icon.style, icon.shieldType, icon.roadClass]
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).toUpperCase())
        .join(' ');
}

function classifyShieldToken(rawText, meta, fromIcon) {
    const s = safeStr(rawText);
    if (!s) return null;
    const mInt = /^(?:INTERSTATE|I)[-\s]?(\d{1,3}[A-Z]?)$/i.exec(s);
    if (mInt) return { kind: 'interstate', num: mInt[1].toUpperCase() };
    const mUs = /^(?:U\.?S\.?(?:\s*(?:HWY|HIGHWAY|ROUTE|RTE))?)[-\s]?(\d{1,3}[A-Z]?)$/i.exec(s);
    if (mUs) return { kind: 'us', num: mUs[1].toUpperCase() };
    const stRe = new RegExp('^(?:' + US_STATE_CODES + '|STATE\\s+ROUTE|HWY|HIGHWAY)[\\-\\s](\\d{1,3}[A-Z]?)$', 'i');
    const mSt = stRe.exec(s);
    if (mSt) return { kind: 'state', num: mSt[1].toUpperCase() };
    if (fromIcon) {
        const mEuE = /^E[-\s]?(\d{1,3})$/i.exec(s);
        if (mEuE) return { kind: 'eu_green', num: 'E' + mEuE[1] };
        const mEuA = /^([AM])[-\s]?(\d{1,3})$/i.exec(s);
        if (mEuA) return { kind: 'eu_blue', num: mEuA[1].toUpperCase() + mEuA[2] };
        if (/^\d{1,3}[A-Z]?$/i.test(s)) {
            if (/INTERSTATE/.test(meta)) return { kind: 'interstate', num: s.toUpperCase() };
            if (/STATE/.test(meta)) return { kind: 'state', num: s.toUpperCase() };
            if (/AUTOBAHN|MOTORWAY|FREEWAY/.test(meta)) return { kind: 'eu_blue', num: s.toUpperCase() };
            return { kind: 'us', num: s.toUpperCase() };
        }
    }
    return null;
}

function pushShieldUnique(list, sh) {
    if (!sh || !sh.num || list.length >= 2) return;
    for (let i = 0; i < list.length; i++) {
        if (list[i].kind === sh.kind && list[i].num === sh.num) return;
    }
    list.push(sh);
}

function extractInlineShields(roadStr, shields) {
    if (!roadStr) return '';
    let s = roadStr;
    const patterns = [
        { kind: 'interstate', re: /\b(?:Interstate|I)[-\s](\d{1,3}[A-Z]?)\b/gi },
        { kind: 'us', re: /\bU\.?S\.?(?:\s*(?:Hwy|Highway|Route|Rte))?[-\s](\d{1,3}[A-Z]?)\b/gi },
        { kind: 'state', re: new RegExp('\\b(?:' + US_STATE_CODES + '|State\\s+Route|Hwy)[\\-\\s](\\d{1,3}[A-Z]?)\\b', 'gi') },
    ];
    // Collect matches with their string positions so left-to-right highway order is preserved
    const hits = [];
    for (let p = 0; p < patterns.length; p++) {
        const pat = patterns[p];
        pat.re.lastIndex = 0;
        let m;
        while ((m = pat.re.exec(s)) !== null) {
            hits.push({ idx: m.index, end: m.index + m[0].length, kind: pat.kind, num: m[1].toUpperCase() });
        }
    }
    if (!hits.length) return s;
    hits.sort((a, b) => a.idx - b.idx);
    const chosen = [];
    let lastEnd = -1;
    for (let i = 0; i < hits.length; i++) {
        if (hits[i].idx < lastEnd) continue;
        const prevLen = shields.length;
        pushShieldUnique(shields, { kind: hits[i].kind, num: hits[i].num });
        if (shields.length > prevLen || shields.some((x) => x.kind === hits[i].kind && x.num === hits[i].num)) {
            chosen.push(hits[i]);
            lastEnd = hits[i].end;
        }
    }
    if (!chosen.length) return s;
    let rebuilt = '';
    let cursor = 0;
    for (let i = 0; i < chosen.length; i++) {
        rebuilt += s.slice(cursor, chosen[i].idx);
        cursor = chosen[i].end;
    }
    rebuilt += s.slice(cursor);
    return rebuilt
        .replace(/\s*([\/,&\-])\s*\1+/g, ' $1 ')
        .replace(/^[\s\/,&\-:]+|[\s\/,&\-:]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function decodeDescription(b, isHighwayExit, keepInlineShields) {
    const els = b && b.description && Array.isArray(b.description.elements) ? b.description.elements : [];
    let exitBadge = null;
    const shields = [];
    const parts = [];

    for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (!isObj(el)) continue;
        if (isObj(el.icon) && typeof el.icon.text === 'string') {
            const ic = safeStr(el.icon.text);
            if (!ic) continue;
            const meta = iconMetaStr(el.icon);
            const exMatch = /^(?:EXIT|AUSFAHRT|SORTIE)\s+([0-9]{1,4}[A-Z]?)$/i.exec(ic);
            const isExplicitExit = Boolean(exMatch || /EXIT|AUSFAHRT/.test(meta));
            if (!exitBadge && isExplicitExit) {
                exitBadge = (exMatch ? exMatch[1] : ic).toUpperCase();
            } else if (!exitBadge && i === 0 && !/INTERSTATE|HIGHWAY|ROUTE|SHIELD|AUTOBAHN|MOTORWAY/.test(meta) && (
                (isHighwayExit && /^[0-9]{1,4}[A-Z]?$/i.test(ic)) ||
                /^[0-9]{1,4}[A-Z]$/i.test(ic)
            )) {
                exitBadge = ic.toUpperCase();
            } else {
                const sh = classifyShieldToken(ic, meta, true);
                if (sh) {
                    pushShieldUnique(shields, sh);
                } else if (parts[parts.length - 1] !== ic) {
                    parts.push(ic);
                }
            }
        } else if (typeof el.text === 'string') {
            const tx = safeStr(el.text);
            if (tx && parts[parts.length - 1] !== tx) parts.push(tx);
        }
    }

    let road = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!exitBadge && road) {
        const leadExit = /^(?:EXIT|AUSFAHRT|SORTIE)\s+([0-9]{1,4}[A-Z]?)\b[\s:,\-\/]*(.*)$/i.exec(road);
        if (leadExit) {
            exitBadge = leadExit[1].toUpperCase();
            road = leadExit[2].trim();
        }
    }
    if (road && !keepInlineShields) {
        road = extractInlineShields(road, shields);
    }
    return { road, exitBadge, shields };
}

function decodeEvent(e) {
    const u = unionOf(e);
    if (!u) return null;
    const b = u.body;

    const rawDist = isObj(b.formattedDistance) && typeof b.formattedDistance.rawDistance === 'number' &&
        isFinite(b.formattedDistance.rawDistance) && b.formattedDistance.rawDistance < 1e7
        ? b.formattedDistance.rawDistance : null;

    if (u.kind === 'passiveManeuver') {
        const d = distOf(b);
        if (!d.dist) return null;
        const dtd = Number(b.distanceToDestination);
        const desc = decodeDescription(b, false);
        return {
            kind: 'turn',
            dir: 'STRAIGHT_ON',
            geom: null,
            exit: null,
            exitAngle: null,
            side: null,
            flag: null,
            stop: null,
            passive: true,
            dist: d.dist,
            unit: d.unit,
            uk: d.uk,
            rawDist,
            road: desc.road,
            exitBadge: desc.exitBadge,
            shields: desc.shields,
            unreliable: b.unreliable === true,
            dtd: isFinite(dtd) && dtd >= 0 ? dtd : null,
            guidingStep: null,
        };
    }

    const base = baseDecodeEvent(e);
    if (!base) return null;
    const isHwyExit = base.kind === 'branch' || /^EXIT_/.test(base.geom || '');
    const desc = decodeDescription(b, isHwyExit);
    base.passive = false;
    base.rawDist = rawDist;
    base.road = desc.road;
    base.exitBadge = desc.exitBadge;
    base.shields = desc.shields;
    base.guidingStep = enumName(GUIDING_STEPS, b.guidingStep);
    return base;
}

const KNOWN_NON_ALERT_KINDS = {
    intersection: true,
    branch: true,
    roundabout: true,
    destinationManeuver: true,
    passiveManeuver: true,
    alongMainRoad: true,
    laneGuiding: true,
    laneChange: true,
    pointOfInterest: true,
    tunnel: true,
    placeholderElement: true,
    trafficFlowItem: true,
    routeSegmentItem: true,
    tollgate: true,
    border: true,
    vehicleTransportation: true,
    speedLimitAssist: true,
};

const KNOWN_ALERT_KINDS = {
    speedCamera: true,
    speedSectionCamera: true,
    dangerousCurve: true,
    schoolZone: true,
    trafficEvent: true,
};

const CURVE_DIR_NAMES = ['LEFT', 'RIGHT', 'LEFT_RIGHT', 'RIGHT_LEFT'];

function decodeGuidanceAlert(e, sourceOverride) {
    const u = unionOf(e);
    if (!u || !isObj(u.body)) return null;
    const k = u.kind;
    const b = u.body;
    const src = sourceOverride || 'guidance_event_list';
    const d = distOf(b);
    // Strictly positive rawDistance: unpopulated zero structs carry rawDistance=0 with empty distance string
    const rawFmDist = b && isObj(b.formattedDistance) && typeof b.formattedDistance.rawDistance === 'number' &&
        isFinite(b.formattedDistance.rawDistance) && b.formattedDistance.rawDistance > 0 && b.formattedDistance.rawDistance < 1e7
        ? b.formattedDistance.rawDistance : null;
    const mDist = d.dist ? metres(d) : rawFmDist;
    const inside = b.isInsideEvent === true;
    const desc = decodeDescription(b, false, true);
    const uid = b.uid !== undefined && b.uid !== null ? String(b.uid) : '';
    const fLenRange = isObj(b.formattedLength) ? distOf({ formattedDistance: b.formattedLength }) : { dist: null, unit: null };
    const rawFLenRangeM = isObj(b.formattedLength) && typeof b.formattedLength.rawDistance === 'number' &&
        isFinite(b.formattedLength.rawDistance) && b.formattedLength.rawDistance > 0 && b.formattedLength.rawDistance < 1e7
        ? b.formattedLength.rawDistance : null;
    const rangeLenM = (typeof b.length === 'number' && isFinite(b.length) && b.length > 0 && b.length < 1e7)
        ? b.length : (rawFLenRangeM || (fLenRange.dist ? metres(fLenRange) : null));

    if (k === 'speedCamera') {
        const title = desc.road || 'SPEED CAMERA';
        const near = inside || (mDist !== null && mDist <= 250);
        return {
            id: src + ':cam:' + (uid || title),
            source: src,
            icon: 'camera',
            title,
            subtitle: desc.road ? 'SPEED CAMERA' : '',
            dist: d.dist || null,
            unit: d.unit || null,
            metres: mDist,
            severity: near ? 'red' : 'amber',
            presentation: 'flash_then_pill',
            inside,
            priority: near ? 94 : 84,
        };
    }

    if (k === 'speedSectionCamera') {
        const avg = (typeof b.averageSpeed === 'number' && isFinite(b.averageSpeed) && b.averageSpeed > 0) ? Math.round(b.averageSpeed) : null;
        const spdUnit = typeof b.speedUnit === 'string' && /MPH/i.test(b.speedUnit) ? 'mph' : (b.speedUnit === 1 ? 'mph' : 'km/h');
        const sub = avg ? ('AVG ' + avg + ' ' + spdUnit) : (desc.road || '');
        return {
            id: src + ':seccam:' + (uid || sub),
            source: src,
            icon: 'camera',
            title: 'AVG SPEED ZONE',
            subtitle: sub,
            dist: d.dist || null,
            unit: d.unit || null,
            metres: mDist,
            lengthM: rangeLenM,
            lengthDist: fLenRange.dist || null,
            lengthUnit: fLenRange.unit || null,
            severity: inside ? 'red' : 'amber',
            presentation: 'flash_then_pill',
            inside,
            priority: inside ? 92 : 86,
        };
    }

    if (k === 'dangerousCurve') {
        const rawDir = b.dangerousCurveDirection;
        const dir = enumName(CURVE_DIR_NAMES, rawDir) || (typeof rawDir === 'string' ? rawDir.toUpperCase() : '');
        let icon = 'curve_s';
        let title = 'SHARP CURVE';
        if (dir === 'LEFT') { icon = 'curve_left'; title = 'SHARP LEFT'; }
        else if (dir === 'RIGHT') { icon = 'curve_right'; title = 'SHARP RIGHT'; }
        else if (dir === 'LEFT_RIGHT' || dir === 'RIGHT_LEFT') { icon = 'curve_s'; title = 'WINDING ROAD'; }
        const near = inside || (mDist !== null && mDist <= 200);
        return {
            id: src + ':curve:' + (uid || dir),
            source: src,
            icon,
            title,
            subtitle: desc.road || '',
            dist: d.dist || null,
            unit: d.unit || null,
            metres: mDist,
            lengthM: rangeLenM,
            lengthDist: fLenRange.dist || null,
            lengthUnit: fLenRange.unit || null,
            severity: near ? 'red' : 'amber',
            presentation: 'flash_then_pill',
            inside,
            priority: near ? 91 : 84,
        };
    }

    if (k === 'schoolZone') {
        return {
            id: src + ':school:' + (uid || desc.road),
            source: src,
            icon: 'school',
            title: 'SCHOOL ZONE',
            subtitle: desc.road || '',
            dist: d.dist || null,
            unit: d.unit || null,
            metres: mDist,
            lengthM: rangeLenM,
            lengthDist: fLenRange.dist || null,
            lengthUnit: fLenRange.unit || null,
            severity: inside ? 'red' : 'amber',
            presentation: 'flash_then_pill',
            inside,
            priority: inside ? 90 : 85,
        };
    }

    if (k === 'trafficEvent') {
        const delaySec = Math.max(
            decodeNaviDelaySec(b.delay),
            decodeNaviDelaySec(b.travelTimeDelay)
        );
        // Reject unpopulated / placeholder trafficEvent structs (e.g. CarPlay Google Maps stub with
        // empty description, 0 delay, and rawDistance=0) so we never fabricate "TRAFFIC AHEAD 50 ft".
        if (!desc.road && !delaySec) return null;
        if (b.unreliable === true && !desc.road) return null;
        const title = desc.road || 'TRAFFIC AHEAD';
        const icon = inferIconFromText(title);
        const severity = inferSeverityFromText(title, icon);
        const presentation = classifyAlertPresentation(icon, severity, title);
        const delayTxt = formatDelayMin(delaySec, false);
        const delayCompact = formatDelayMin(delaySec, true);

        // Extract jam length from GuidancePanelWithRange (formattedLength / length)
        const fLen = isObj(b.formattedLength) ? distOf({ formattedDistance: b.formattedLength }) : { dist: null, unit: null };
        const rawFLenM = isObj(b.formattedLength) && typeof b.formattedLength.rawDistance === 'number' &&
            isFinite(b.formattedLength.rawDistance) && b.formattedLength.rawDistance > 0 && b.formattedLength.rawDistance < 1e7
            ? b.formattedLength.rawDistance : null;
        const rawLenM = (typeof b.length === 'number' && isFinite(b.length) && b.length > 0 && b.length < 1e7)
            ? b.length : (rawFLenM || (fLen.dist ? metres(fLen) : null));

        // Extract BMW per-section traffic flow segments when present on GuidancePanel.trafficSegmentsInfo
        const segTokens = [];
        const tsi = isObj(b.trafficSegmentsInfo) ? b.trafficSegmentsInfo : null;
        if (tsi) {
            if (Array.isArray(tsi.segments) && tsi.segments.length > 0) {
                for (let s = 0; s < tsi.segments.length; s++) {
                    const tok = normalizeFlowToken(tsi.segments[s] && tsi.segments[s].flow);
                    if (tok) segTokens.push({ flow: tok, weight: 1 });
                }
            } else if (Array.isArray(tsi.overview) && tsi.overview.length > 0) {
                for (let s = 0; s < tsi.overview.length; s++) {
                    const tok = normalizeFlowToken(tsi.overview[s]);
                    if (tok) segTokens.push({ flow: tok, weight: 1 });
                }
            }
        }
        while (segTokens.length > 0 && segTokens[0].flow === 'green') segTokens.shift();
        while (segTokens.length > 0 && segTokens[segTokens.length - 1].flow === 'green') segTokens.pop();
        const dtd = (typeof b.distanceToDestination === 'number' && isFinite(b.distanceToDestination) && b.distanceToDestination >= 0)
            ? b.distanceToDestination : null;

        const traffic = icon === 'traffic' ? {
            lengthM: rawLenM,
            lengthDist: fLen.dist || null,
            lengthUnit: fLen.unit || null,
            delaySec,
            delayText: delayCompact || delayTxt,
            segments: segTokens.length >= 1 ? segTokens : null,
            severityLevel: classifyTrafficSeverity({ delaySec, lengthM: rawLenM }),
            dtd,
        } : null;

        return {
            id: src + ':traffic:' + (uid || title),
            source: src,
            icon,
            title,
            subtitle: delayTxt,
            dist: d.dist || null,
            unit: d.unit || null,
            metres: (mDist !== null && mDist > 0) ? mDist : null,
            lengthM: rawLenM,
            lengthDist: fLen.dist || null,
            lengthUnit: fLen.unit || null,
            severity,
            presentation,
            inside,
            traffic,
            priority: severity === 'red' ? 90 : (icon === 'traffic' ? 76 : 82),
        };
    }

    return null;
}

function decodeEvents(reply) {
    const out = { ok: false, error: null, events: [], alerts: [], flowItems: [], unknownEvents: [], ignoredTraffic: null, raw: 0, uids: [] };
    if (!isObj(reply)) { out.error = 'no reply'; return out; }
    const err = reply.GuidanceEventListError;
    if (err !== undefined && err !== 'NO_ERROR' && err !== 0) { out.error = String(err); return out; }
    const v = Array.isArray(reply.viewContent) ? reply.viewContent[0] : null;
    const evs = v && Array.isArray(v.eventsInView) ? v.eventsInView : null;
    if (!evs) { out.error = 'no view'; return out; }
    out.ok = true;
    out.raw = evs.length;
    const flowItems = [];
    for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        const body = e && isObj(e.maneuver) ? e.maneuver : e;
        const u = unionOf(body);
        if (u && u.kind === 'trafficFlowItem' && isObj(u.body)) {
            const tok = normalizeFlowToken(u.body.flowStatus);
            const fDtd = typeof u.body.distanceToDestination === 'number' && isFinite(u.body.distanceToDestination) ? u.body.distanceToDestination : null;
            const fLen = typeof u.body.length === 'number' && isFinite(u.body.length) && u.body.length > 0 ? u.body.length : 0;
            if (tok) flowItems.push({ flow: tok, dtd: fDtd, len: fLen });
            continue;
        }
        const a = decodeGuidanceAlert(body, 'guidance_event_list');
        if (a) {
            out.alerts.push(a);
            continue;
        }
        if (u && u.kind && KNOWN_ALERT_KINDS[u.kind]) {
            if (u.kind === 'trafficEvent' && !out.ignoredTraffic) {
                out.ignoredTraffic = { source: 'guidance_event_list', raw: body };
            }
            continue;
        }
        if (u && u.kind && !KNOWN_NON_ALERT_KINDS[u.kind]) {
            const d = isObj(u.body) ? distOf(u.body) : { dist: null, unit: null, uk: false };
            const mDist = d.dist ? metres(d) : null;
            out.unknownEvents.push({
                kind: u.kind,
                uid: u.body && u.body.uid !== undefined ? u.body.uid : null,
                metres: mDist,
                shouldYield: mDist === null || mDist <= 800,
                raw: body,
            });
            continue;
        }
        const m = decodeEvent(body);
        if (m) {
            const uid = u && u.body ? Number(u.body.uid) : NaN;
            out.events.push(m);
            out.uids.push(isFinite(uid) ? uid : null);
        }
    }
    out.flowItems = flowItems;
    // Enrich any traffic alert missing trafficSegmentsInfo using live BMW TrafficFlowItem spans (preserving exact section lengths)
    if (flowItems.length >= 1 && out.alerts.length > 0) {
        for (let i = 0; i < out.alerts.length; i++) {
            const a = out.alerts[i];
            if (!a || a.icon !== 'traffic' || !a.traffic) continue;
            if (Array.isArray(a.traffic.segments) && a.traffic.segments.length >= 1) continue;
            // Sort nearest-first (largest distanceToDestination first along route)
            const matched = flowItems.filter((fi) => {
                if (fi.dtd === null || a.traffic.dtd === null || !(a.traffic.lengthM > 0)) return true;
                const endDtd = a.traffic.dtd - a.traffic.lengthM;
                return fi.dtd <= a.traffic.dtd + 500 && fi.dtd >= endDtd - 500;
            }).sort((x, y) => ((y.dtd || 0) - (x.dtd || 0)));
            while (matched.length > 0 && matched[0].flow === 'green') matched.shift();
            while (matched.length > 0 && matched[matched.length - 1].flow === 'green') matched.pop();
            const weighted = matched
                .filter((fi) => Boolean(fi.flow))
                .slice(0, 12)
                .map((fi) => ({ flow: fi.flow, weight: fi.len > 0 ? Math.round(fi.len) : 200 }));
            if (weighted.length >= 1) a.traffic.segments = weighted;
        }
    }
    // Drop already-passed leading non-destination maneuvers (BMW emits unit=NONE & rawDistance<=0 for ~1s after passing)
    while (out.events.length >= 2 && out.events[0].kind !== 'destination' &&
        out.events[0].dist === null && typeof out.events[0].rawDist === 'number' && out.events[0].rawDist <= 0) {
        out.events.shift();
        out.uids.shift();
    }
    if (out.events.length >= 2 && out.events[0].passive && !out.events[1].passive) {
        const m1 = metres(out.events[1]);
        const d1 = m1 !== null ? m1 : (typeof out.events[1].rawDist === 'number' && out.events[1].rawDist >= 0 ? out.events[1].rawDist : null);
        if ((d1 !== null && d1 <= 300) || (out.events[1].kind === 'destination' && d1 === null)) {
            out.events.shift();
            out.uids.shift();
        }
    }
    return out;
}

function decodeNextIntersection(v) {
    if (!isObj(v)) return null;
    const d = distOf({ formattedDistance: v.distance });
    const desc = decodeDescription({ description: v.intersection }, false);
    if (!d.dist && !desc.road) return null;
    return {
        kind: 'turn',
        dir: 'STRAIGHT_ON',
        geom: null,
        exit: null,
        exitAngle: null,
        side: null,
        flag: null,
        stop: null,
        dist: d.dist,
        unit: d.unit,
        uk: d.uk,
        road: desc.road,
        exitBadge: desc.exitBadge,
        shields: desc.shields,
        unreliable: false,
        dtd: null,
    };
}

function decodeLaneRow(row) {
    if (!isObj(row) || !Array.isArray(row.lanes) || !row.lanes.length) return null;
    const list = (a) => (Array.isArray(a) ? a : []).map((x) => enumOf('TurnDirection', x)).filter((s) => s && s !== 'NONE');
    const lanes = row.lanes.slice(0, 16).map((l) => {
        const lane = isObj(l) ? l : {};
        let follows = list(lane.directionsToFollow);
        const one = enumOf('TurnDirection', lane.directionToFollow) || 'NONE';
        if (one !== 'NONE' && follows.indexOf(one) < 0) follows = [one].concat(follows);
        const others = list(lane.otherDirections).filter((s) => follows.indexOf(s) < 0);
        const rawHi = lane.isHighlighted !== undefined ? lane.isHighlighted : lane.highlight;
        const hi = rawHi === true || Boolean(follows.length && rawHi !== false && rawHi !== 0);
        return {
            follow: follows[0] || 'NONE',
            follows,
            others,
            hi,
            info: enumOf('AdditionalLaneInfo', lane.additionalLaneInfo) || 'NONE',
        };
    });
    const rawRec = row.recommendedCarPositionLaneIndex !== undefined ? row.recommendedCarPositionLaneIndex : row.recommendedLaneIndex;
    const rec = Number(rawRec);
    const validRec = isFinite(rec) && rec >= 0 && rec < lanes.length ? rec : null;
    if (validRec !== null && lanes[validRec] && !lanes[validRec].hi && lanes[validRec].follows.length > 0) {
        lanes[validRec].hi = true;
    }
    const dtd = Number(row.distanceToDestination);
    const len = Number(row.length);
    const uid = (row.uid !== undefined && row.uid !== null && String(row.uid) !== '') ? String(row.uid) : null;
    return {
        uid,
        lanes,
        rec: validRec,
        markers: Array.isArray(row.laneMarkers) ? row.laneMarkers.map((x) => enumOf('LaneMarker', x)) : [],
        dtd: isFinite(dtd) && dtd >= 0 ? dtd : null,
        len: isFinite(len) && len >= 0 ? len : null,
    };
}

function laneRowSig(row) {
    if (!row || !Array.isArray(row.lanes)) return '';
    return row.lanes.map((l) => (l.hi ? '*' : '') + (l.follows || [l.follow]).join('+') + '/' + (l.others || []).join('+') + '/' + l.info).join(',');
}

function isSameLaneRow(a, b, ignoreUid) {
    if (!a || !b) return false;
    if (!ignoreUid && a.uid !== null && b.uid !== null && a.uid === b.uid) return true;
    const sa = laneRowSig(a);
    return Boolean(sa && sa === laneRowSig(b));
}

/**
 * Multi-row currentLaneGuiding decoder:
 *   - Supports both single-row (CarPlay/standard) and BMW's 2-level stacked lane guidance (`rows[0]` immediate
 *     lower row + `rows[1]` upcoming upper tucked row).
 *   - Self-orders by `distanceToDestination` when both rows report distinct valid `dtd` (larger dtd = nearer to car).
 */
function decodeLanes(v) {
    if (!isObj(v) || !Array.isArray(v.rows) || !v.rows.length) return null;
    const rows = [];
    for (let i = 0; i < v.rows.length && rows.length < 2; i++) {
        const dec = decodeLaneRow(v.rows[i]);
        if (dec) rows.push(dec);
    }
    if (!rows.length) return null;
    let primary = rows[0];
    let nextRow = rows.length >= 2 ? rows[1] : null;
    if (nextRow && typeof primary.dtd === 'number' && typeof nextRow.dtd === 'number' && nextRow.dtd > primary.dtd) {
        const tmp = primary;
        primary = nextRow;
        nextRow = tmp;
    }
    const rawCarPos = v.carPositionLaneIndex;
    const cp = Number(rawCarPos);
    const carPos = (rawCarPos !== undefined && rawCarPos !== null && isFinite(cp) && cp >= 0 && cp < primary.lanes.length)
        ? Math.floor(cp)
        : null;
    return {
        uid: primary.uid,
        lanes: primary.lanes,
        rec: primary.rec,
        carPos,
        markers: primary.markers,
        dtd: primary.dtd,
        len: primary.len,
        next: nextRow,
    };
}

function decodeDart(v) {
    return isObj(v) && isObj(v.maneuver) ? decodeEvent(v.maneuver) : null;
}

function parseHudStatusText(txt) {
    const out = { miniMapScene: false, stockGuidanceScene: false, slot321Active: false, slot321Content: '', listSlot: '', listContent: '', hudSlots: '' };
    if (!txt || typeof txt !== 'string') return out;
    const lines = txt.split(/\r?\n/);
    const slots = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        const hdr = /^slot\s+(0x3[0-9a-f]+)\s+(?:status\s+)?(\d+)\s*:\s*(.*)$/i.exec(line);
        if (!hdr) continue;
        const slotHex = hdr[1].toLowerCase();
        const slotSt = parseInt(hdr[2], 10);
        const entries = hdr[3].split(',');
        const shortEnts = [];
        for (let k = 0; k < entries.length; k++) {
            const em = /0x([0-9a-f]+)\s+class\s+\d+\s+map\s+(\d+)/i.exec(entries[k]);
            if (!em) continue;
            const contentHex = em[1].toLowerCase();
            const contentId = parseInt(contentHex, 16);
            const mapSt = parseInt(em[2], 10);
            const shortContent = contentHex.replace(/^0+/, '') || '0';
            shortEnts.push(shortContent + '@m' + mapSt);
            const isGuidanceId = contentId === 0x01000200 || contentId === 0x01000201 ||
                contentId === 0x01000210 || contentId === 0x01000211 ||
                contentId === 0x01000300 || contentId === 0x01000301 ||
                (contentId >= 0x01000310 && contentId <= 0x01000314);
            if (contentId === 0x01000200 || contentId === 0x01000201) {
                out.stockGuidanceScene = true;
                if (mapSt >= 1 && mapSt <= 3 && (slotSt === 1 || slotSt === 2)) {
                    out.miniMapScene = true;
                }
            } else if (contentId === 0x01000210 || contentId === 0x01000211) {
                out.stockGuidanceScene = true;
            }
            // Active (map 1/2, excluding cached/parked map 0/3 & stock guidance) HUD popups / scroll lists:
            //   - 0x321: stock pop-up slot (may coincide with recreated road-hazard alerts)
            //   - 0x322 / 0x371 / 0x372: steering-wheel media / radio / phone scroll lists
            if (contentId !== 0 && !isGuidanceId && (mapSt === 1 || mapSt === 2)) {
                if (slotHex === '0x321') {
                    out.slot321Active = true;
                    out.slot321Content = '0x' + shortContent;
                } else if (/^0x3[27][12]$/.test(slotHex)) {
                    out.listSlot = slotHex;
                    out.listContent = '0x' + shortContent;
                }
            }
        }
        slots.push(slotHex + ' s' + slotSt + ':' + (shortEnts.join(',') || 'empty'));
    }
    out.hudSlots = slots.join(' | ');
    return out;
}

function parseWazeHudShowing(txt) {
    if (!txt || typeof txt !== 'string') return false;
    try {
        const st = JSON.parse(txt);
        if (!st || typeof st !== 'object') return false;
        if (typeof st.hud_state === 'string') return st.hud_state === 'showing';
        if (typeof st.hudState === 'string') return st.hudState === 'showing';
        if (st.state === 'showing' && (st.target === 'hud' || st.target === 'both')) return true;
    } catch (e) { /* ignore */ }
    return false;
}

function decodeRenderedContent(rawContent) {
    const vc = isObj(rawContent) && isObj(rawContent.viewContent) ? rawContent.viewContent : rawContent;
    if (!isObj(vc)) return null;
    const sceneId = typeof vc.ramsesSceneId === 'number' && isFinite(vc.ramsesSceneId) ? vc.ramsesSceneId : 0;
    const rawCt = isObj(vc.type) ? vc.type.contentType : vc.contentType;
    const ct = enumName(RENDERED_CONTENT_TYPES, rawCt) || (typeof rawCt === 'string' && rawCt ? rawCt : 'NONE');
    const isMapType = ct === 'HIGH_GUIDING' || ct === 'JUNCTION_VIEW' || ct === 'CITY_HIGHWAY_MAP' || ct === 'TUNNEL' ||
        (ct !== 'NONE' && (sceneId === 0x01000200 || sceneId === 0x01000201));
    const isNotifyType = ct !== 'NONE' && !isMapType;
    const assoc = isObj(vc.associatedEvent) ? decodeEvent(vc.associatedEvent) : null;
    const assocAlert = isObj(vc.associatedEvent) ? decodeGuidanceAlert(vc.associatedEvent, 'rendered_notify') : null;
    return {
        contentType: ct,
        ramsesSceneId: sceneId,
        isMapType,
        isNotifyType,
        assoc,
        assocAlert,
        raw: isNotifyType ? vc : null,
    };
}

const BASE_EVENT_TYPES = ['INCLUDE_ACTIVE_MANEUVERS', 'INCLUDE_ALONG_MAIN_ROAD', 'INCLUDE_DESTINATIONS', 'INCLUDE_PASSIVE_MANEUVER_JCT'];
const ALERT_EVENT_TYPES = BASE_EVENT_TYPES.concat([
    'INCLUDE_TRAFFIC_EVENTS',
    'INCLUDE_SPEED_CAMERA',
    'INCLUDE_DANGEROUS_CURVES',
    'INCLUDE_SCHOOL_ZONES',
    'INCLUDE_ALERTS',
]);
const RICH_ALERT_EVENT_TYPES = ALERT_EVENT_TYPES.concat(['INCLUDE_TRAFFIC_FLOW_ITEMS']);

function eventQuery(includeAlerts, includeTrafficFlow) {
    const useAlerts = includeAlerts !== false;
    const flowLevel = !useAlerts ? 0
        : (typeof includeTrafficFlow === 'number' ? includeTrafficFlow : (includeTrafficFlow ? 2 : 0));
    const useFlow = flowLevel >= 1;
    const useSegOption = flowLevel >= 2;
    return {
        viewConfigs: [{
            viewport: {
                startPoint: { anchorPoint: { standardReferencePoint: 'CCP' }, offsets: [] },
                maxElementCount: useFlow ? 32 : (useAlerts ? 16 : 10),
                endPoints: [],
                includedTypes: useFlow ? RICH_ALERT_EVENT_TYPES : (useAlerts ? ALERT_EVENT_TYPES : BASE_EVENT_TYPES),
            },
            options: useSegOption ? ['ENABLE_PANEL_TRAFFIC_SEGMENTS_INFO'] : [],
            minimumUpdateIntervalMs: 1000,
            segmentItemRasterLength: 250,
        }],
    };
}

class NavTracker {
    constructor(opts) {
        const o = opts || {};
        this.crStatusPath = o.crStatusPath || process.env.CLUSTER_RENDER_STATUS_PATH || DEFAULT_CR_STATUS;
        this.wazeStatusPath = o.wazeStatusPath || process.env.WAZE_STATUS_PATH || DEFAULT_WAZE_STATUS;
        this.miniMapExitHoldMs = typeof o.miniMapExitHoldMs === 'number' && o.miniMapExitHoldMs >= 0
            ? o.miniMapExitHoldMs
            : HUD_MINIMAP_EXIT_HOLD_MS;
        this.route = { state: null, provider: null, carplay: false, aa: false, sureSeen: false, resetAt: -Infinity };
        this.turn = null;
        this.turnAt = -Infinity;
        this.eventsOkAt = -Infinity;
        this.dart = null;
        this.dartAt = -Infinity;
        this.renderedTurn = null;
        this.renderedTurnAt = -Infinity;
        this.nextInt = null;
        this.nextIntAt = -Infinity;
        this.lanes = null;
        this.lanesAt = -Infinity;
        this.lanePromo = null;
        this.turnKey = '';
        this.lanesSeenForTurn = false;
        this.lanesSwitchedToMiniMap = false;
        this.lanesMiniMapSince = 0;
        this.routeActiveSince = 0;
        this.lastValidShowAt = -Infinity;
        this.viewTargets = Object.create(null);
        this.viewStates = Object.create(null);
        this.hudViewSeen = false;
        this.hudRenderedMiniMap = false;
        this.hudRenderedReason = '';
        this.hudRenderedLastReason = '';
        this.hudRenderedMiniMapClearedAt = 0;
        this.hudRenderedNotify = null;
        this.rcEventCount = 0;
        this.guidingStep = null;
        this.guidingStepMiniMap = false;
        this.guidingStepLastReason = '';
        this.guidingStepClearedAt = 0;
        this.navAlerts = [];
        this.navAlertsAt = -Infinity;
        this.flowItems = [];
        this.flowItemsAt = -Infinity;
        this.unknownEvents = [];
        this.unknownEventsAt = -Infinity;
        this.trafficAlert = null;
        this.trafficAlertAt = -Infinity;
        this.trafficMessageCount = 0;
        this.routeTrafficDelaySec = 0;
        this.destDistM = null;
        this.destDistAt = -Infinity;
        this.ignoredTrafficEvent = null;
        this._alertsQuerySupported = true;
        this._trafficFlowQueryLevel = 2; // 2: flow+segmentsInfo, 1: flow only, 0: base alerts
        this.rawNextIntersection = null;
        this.lastStatusPoll = 0;
        this.dcsmMiniMap = false;
        this.slot321Active = false;
        this.slot321Content = '';
        this.listSlot = '';
        this.listContent = '';
        this.listUntil = 0;
        this.hudSlots = '';
        this.wocHudShowing = false;
        this.lastErr = null;
        this._subs = [];
        this._elTimer = null;
        this._stopped = false;
    }

    routeSure() {
        const r = this.route;
        return r.state === 'ACTIVE' || r.state === 2 || r.carplay === true || r.aa === true;
    }

    routing() {
        const r = this.route;
        if (r.sureSeen) return this.routeSure();
        return this.routeSure() || (r.provider !== null && r.provider !== undefined && r.provider !== 'NONE' && r.provider !== 0);
    }

    guideSource() {
        const r = this.route;
        if (r.carplay) return 'CAR_PLAY';
        if (r.aa) return 'ANDROID_AUTO';
        const p = r.provider && r.provider !== 'NONE' && r.provider !== 0 ? String(r.provider) : 'BMW';
        if (r.sureSeen && ((p === 'CAR_PLAY' && !r.carplay) || (p === 'ANDROID_AUTO' && !r.aa))) return 'BMW';
        return p;
    }

    phonesMismatch() {
        const r = this.route;
        if (r.carplay === true && r.aa === true) return true;
        return (r.provider === 'CAR_PLAY' && r.aa === true && r.carplay !== true) ||
            (r.provider === 'ANDROID_AUTO' && r.carplay === true && r.aa !== true);
    }

    _keyOf(m) {
        return m ? [m.kind, m.dir, m.geom, m.exit, m.exitAngle, m.road].join('|') : '';
    }

    _noteManeuver(m, nowMs) {
        if (!m) return;
        const k = this._keyOf(m);
        if (k !== this.turnKey) {
            if (this.turnKey !== '' && this.lanesAt <= nowMs - 200) {
                this.lanes = null;
            }
            this.turnKey = k;
            this.lanesSeenForTurn = Boolean(this.lanes);
            this.lanesSwitchedToMiniMap = false;
        }
    }

    _reset(nowMs, keepBmwDart) {
        this.turn = null;
        this.eventsOkAt = -Infinity;
        if (!keepBmwDart) {
            this.dart = null;
            this.renderedTurn = null;
            this.nextInt = null;
            this.trafficAlert = null;
            this.trafficAlertAt = -Infinity;
            this.trafficMessageCount = 0;
            this.routeTrafficDelaySec = 0;
            this.destDistM = null;
            this.destDistAt = -Infinity;
        }
        this.lanes = null;
        this.lanePromo = null;
        this.turnKey = '';
        this.lanesSeenForTurn = false;
        this.lanesSwitchedToMiniMap = false;
        this.lanesMiniMapSince = 0;
        this.hudRenderedMiniMap = false;
        this.hudRenderedReason = '';
        this.hudRenderedLastReason = '';
        this.hudRenderedMiniMapClearedAt = 0;
        this.guidingStep = null;
        this.guidingStepMiniMap = false;
        this.guidingStepLastReason = '';
        this.guidingStepClearedAt = 0;
        this.navAlerts = [];
        this.navAlertsAt = -Infinity;
        this.flowItems = [];
        this.flowItemsAt = -Infinity;
        this.unknownEvents = [];
        this.unknownEventsAt = -Infinity;
        this.ignoredTrafficEvent = null;
        const vkeys = Object.keys(this.viewStates);
        for (let i = 0; i < vkeys.length; i++) {
            const curSt = this.viewStates[vkeys[i]];
            if (curSt && curSt.isNotifyType) continue;
            this.viewStates[vkeys[i]] = { contentType: 'NONE', ramsesSceneId: 0, isMapType: false, isNotifyType: false };
        }
        this._recomputeRenderedHud();
        this.route.resetAt = nowMs;
    }

    _isHudView(viewId, st) {
        const tgt = this.viewTargets[viewId];
        if (tgt === 'HUD') return true;
        if (tgt && tgt !== 'HUD') return false;
        if (st && st.ramsesSceneId >= 0x01000200 && st.ramsesSceneId <= 0x010002FF) return true;
        if (st && st.ramsesSceneId >= 0x01000300 && st.ramsesSceneId <= 0x010003FF) return false;
        const vid = String(viewId || '');
        if (/cid|kombi|\bic\b|cluster/i.test(vid)) return false;
        return /hud/i.test(vid);
    }

    _recomputeRenderedHud() {
        let seenHud = false;
        let mapOn = false;
        let reason = '';
        let notify = null;
        const tKeys = Object.keys(this.viewTargets);
        for (let i = 0; i < tKeys.length; i++) {
            if (this.viewTargets[tKeys[i]] === 'HUD') seenHud = true;
        }
        const sKeys = Object.keys(this.viewStates);
        for (let i = 0; i < sKeys.length; i++) {
            const vid = sKeys[i];
            const st = this.viewStates[vid];
            if (!this._isHudView(vid, st)) continue;
            seenHud = true;
            if (st && st.isMapType) {
                mapOn = true;
                reason = 'bmw_' + String(st.contentType || 'minimap').toLowerCase();
            } else if (st && st.isNotifyType) {
                notify = {
                    active: true,
                    viewId: vid,
                    contentType: st.contentType,
                    ramsesSceneId: st.ramsesSceneId,
                    alert: st.assocAlert || null,
                    raw: st.raw || null,
                };
            }
        }
        this.hudViewSeen = seenHud;
        this.hudRenderedMiniMap = mapOn;
        this.hudRenderedReason = reason;
        this.hudRenderedNotify = notify;
    }

    feedRenderedConfig(viewId, reply) {
        if (!viewId) return;
        const vc = isObj(reply) && isObj(reply.viewConfig) ? reply.viewConfig : reply;
        const rawTgt = isObj(vc) ? vc.targetUI : null;
        let tgt = enumName(DISPLAY_TYPES, rawTgt);
        if ((!tgt || tgt === 'NONE') && isObj(vc) && Array.isArray(vc.options)) {
            for (let i = 0; i < vc.options.length && (!tgt || tgt === 'NONE'); i++) {
                const sc = vc.options[i] && vc.options[i].sceneConfig;
                const ids = sc && Array.isArray(sc.possibleSceneIds) ? sc.possibleSceneIds : [];
                for (let j = 0; j < ids.length; j++) {
                    const id = Number(ids[j]);
                    if (id >= 0x01000200 && id <= 0x010002FF) { tgt = 'HUD'; break; }
                    if (id >= 0x01000300 && id <= 0x010003FF) { tgt = 'IC'; break; }
                }
            }
        }
        if (tgt && tgt !== 'NONE') {
            this.viewTargets[String(viewId)] = tgt;
            this._recomputeRenderedHud();
        }
    }

    feedRenderedContent(viewId, rawContent, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        const vid = String(viewId || 'default');
        const dec = decodeRenderedContent(rawContent);
        if (!dec) return null;
        const wasMapOn = this.hudRenderedMiniMap;
        const prevReason = this.hudRenderedReason;
        this.viewStates[vid] = dec;
        if (this._isHudView(vid, dec) && dec.assoc) {
            this.renderedTurn = dec.assoc;
            this.renderedTurnAt = now;
            this._noteManeuver(this.renderedTurn, now);
        } else if (this._isHudView(vid, dec) && dec.contentType === 'NONE') {
            this.renderedTurn = null;
        }
        this._recomputeRenderedHud();
        if (this.hudRenderedMiniMap) {
            this.hudRenderedMiniMapClearedAt = 0;
            this.hudRenderedLastReason = this.hudRenderedReason || 'bmw_minimap';
        } else if (wasMapOn) {
            this.hudRenderedMiniMapClearedAt = now;
            this.hudRenderedLastReason = prevReason || this.hudRenderedLastReason || 'bmw_minimap';
        }
        return dec;
    }

    feedField(src, name, v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        const was = this.routing();
        const wasSure = this.routeSure();
        const oldGuide = this.guideSource();

        if (name === 'available') {
            if (v !== false) return;
            if (src === 'carplay') this.route.carplay = false;
            else if (src === 'androidauto') this.route.aa = false;
            else if (src === 'guidance') { this.route.state = null; this.route.provider = null; this.dart = null; this.nextInt = null; }
        } else if (src === 'guidance' && name === 'guidanceState') {
            this.route.state = v;
        } else if (src === 'guidance' && name === 'guidingProvider') {
            this.route.provider = (v === null || v === undefined) ? null : (enumOf('ProjectedModeGuidingProvider', v) || String(v));
        } else if (name === 'projectedGuidanceActive') {
            const act = (isObj(v) && 'projectedGuidanceActive' in v) ? v.projectedGuidanceActive : v;
            if (typeof act === 'boolean') this.route[src === 'carplay' ? 'carplay' : 'aa'] = act;
        } else if (name === 'conclusiveDart') {
            this.dart = decodeDart(v);
            this.dartAt = now;
            if (this.dart) this._noteManeuver(this.dart, now);
        } else if (name === 'currentLaneGuiding') {
            const g = this.guideSource();
            if ((src === 'phone' && g === 'BMW') || (src === 'guidance' && (g === 'CAR_PLAY' || g === 'ANDROID_AUTO') && this.lanes && !decodeLanes(v))) {
                return;
            }
            const decoded = decodeLanes(v);
            if (decoded) {
                const prev = this.lanes;
                if (prev && prev.next) {
                    const genericUid = prev.uid !== null && prev.next.uid !== null && prev.uid === prev.next.uid;
                    const sameAsOldPrimary = isSameLaneRow(prev, decoded, genericUid);
                    const promotedFromUpper = isSameLaneRow(prev.next, decoded, genericUid);
                    if (promotedFromUpper && !sameAsOldPrimary) {
                        this.lanePromo = {
                            startMono: now,
                            durationMs: LANE_PROMO_MS,
                            droppedRow: {
                                lanes: prev.lanes,
                                rec: prev.rec,
                                markers: prev.markers,
                            },
                        };
                    }
                }
                this.lanes = decoded;
                this.lanesAt = now;
                if (this.turnKey !== '') this.lanesSeenForTurn = true;
                this.lanesSwitchedToMiniMap = false;
                this.lanesMiniMapSince = 0;
            } else {
                if (this.lanes && this.lanesSeenForTurn && this.turnKey !== '' && g === 'BMW' && this.routing()) {
                    const cur = this.currentManeuver(now);
                    const sameSegment = !(typeof this.lanes.dtd === 'number' && cur && typeof cur.dtd === 'number') ||
                        Math.abs(this.lanes.dtd - cur.dtd) <= 350;
                    if (cur && this._keyOf(cur) === this.turnKey && !straightOn(cur) && sameSegment) {
                        this.lanesSwitchedToMiniMap = true;
                        this.lanesMiniMapSince = now;
                    }
                }
                this.lanes = null;
                this.lanePromo = null;
                this.lanesAt = now;
            }
        } else if (name === 'nextIntersection') {
            this.rawNextIntersection = v;
            const ni = decodeNextIntersection(v);
            this.nextInt = ni;
            this.nextIntAt = now;
        } else if (name === 'currentTrafficSituation') {
            const gSrc = this.guideSource();
            const isProjected = gSrc === 'CAR_PLAY' || gSrc === 'ANDROID_AUTO';
            const nMsg = isObj(v) && typeof v.numberOfTrafficMessages === 'number' ? v.numberOfTrafficMessages : 0;
            this.trafficMessageCount = isProjected ? 0 : nMsg;
            const te = isObj(v) && isObj(v.trafficEvent) ? v.trafficEvent : null;
            const flowRaw = isObj(v) ? v.trafficFlow : null;
            const flowStr = typeof flowRaw === 'string' ? flowRaw.toUpperCase().trim() : '';
            const flowNormal = flowRaw === 0 || flowRaw === 1 || flowRaw === 2 ||
                flowStr === 'INVISIBLE' || flowStr === 'GRAY' || flowStr === 'GREEN';
            if (!isProjected && nMsg > 0 && te) {
                const wrapped = te.trafficEvent ? te : { trafficEvent: te };
                const dec = decodeGuidanceAlert(wrapped, 'guidance_traffic');
                if (dec && (!flowNormal || dec.title !== 'TRAFFIC AHEAD')) {
                    const flowTok = normalizeFlowToken(flowRaw);
                    if (dec.icon === 'traffic' && dec.traffic) {
                        if (flowTok) dec.traffic.flow = flowTok;
                        dec.traffic.severityLevel = classifyTrafficSeverity({
                            flow: flowTok,
                            delaySec: dec.traffic.delaySec,
                            lengthM: dec.traffic.lengthM,
                        });
                    }
                    this.trafficAlert = dec;
                    this.trafficAlertAt = now;
                } else {
                    this.trafficAlert = null;
                    this.trafficAlertAt = now;
                    this.ignoredTrafficEvent = { source: 'guidance_traffic', guide: gSrc, raw: v };
                }
            } else {
                if (isProjected && nMsg > 0 && te) {
                    this.ignoredTrafficEvent = { source: 'guidance_traffic', guide: gSrc, raw: v };
                }
                this.trafficAlert = null;
                this.trafficAlertAt = now;
            }
        } else if (name === 'nextDestinationInfo') {
            const dSec = isObj(v) ? decodeNaviDelaySec(v.delayTime) : 0;
            this.routeTrafficDelaySec = dSec;
            let ddM = null;
            if (isObj(v)) {
                if (typeof v.distanceFromCurrentToFinalDestination === 'number' &&
                    isFinite(v.distanceFromCurrentToFinalDestination) &&
                    v.distanceFromCurrentToFinalDestination >= 0 &&
                    v.distanceFromCurrentToFinalDestination < 1e7) {
                    ddM = v.distanceFromCurrentToFinalDestination;
                } else if (isObj(v.formattedDistance)) {
                    const fdd = distOf({ formattedDistance: v.formattedDistance });
                    if (typeof v.formattedDistance.rawDistance === 'number' &&
                        isFinite(v.formattedDistance.rawDistance) &&
                        v.formattedDistance.rawDistance >= 0 &&
                        v.formattedDistance.rawDistance < 1e7 &&
                        (v.formattedDistance.rawDistance > 0 || fdd.dist === '0')) {
                        ddM = v.formattedDistance.rawDistance;
                    } else if (fdd.dist) {
                        ddM = metres(fdd);
                    }
                }
            }
            this.destDistM = ddM;
            this.destDistAt = ddM !== null ? now : -Infinity;
        }

        if (this.routeSure()) this.route.sureSeen = true;
        if (name === 'projectedGuidanceActive') {
            const act = (isObj(v) && 'projectedGuidanceActive' in v) ? v.projectedGuidanceActive : v;
            if (act === false && this.route.provider === (src === 'carplay' ? 'CAR_PLAY' : 'ANDROID_AUTO')) {
                this.route.sureSeen = true;
            }
        }

        const is = this.routing();
        if (is && !was) this.routeActiveSince = now;
        const keepBmwDart = Boolean(is && this.guideSource() === 'BMW' && (this.route.state === 'ACTIVE' || this.route.state === 2));
        if ((was && !is) || (wasSure && !this.routeSure()) || this.guideSource() !== oldGuide) {
            this._reset(now, keepBmwDart);
        }
    }

    feedEvents(reply, nowMs, askedAt) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        if (typeof askedAt === 'number' && askedAt < this.route.resetAt) return { ok: false, stale: true };
        const r = decodeEvents(reply);
        if (!r.ok) { this.lastErr = r.error; return r; }
        this.lastErr = null;
        this.eventsOkAt = now;
        if (r.events[0]) {
            this.turn = Object.assign({}, r.events[0], {
                then: staleThen(r.uids) ? null : thenOf(r.events[0], r.events[1]),
            });
            this.turnAt = now;
            if (this.renderedTurn && this.renderedTurnAt < now && this._keyOf(this.renderedTurn) !== this._keyOf(this.turn)) {
                this.renderedTurn = null;
            }
            this._noteManeuver(this.turn, now);
            const gs = this.turn.guidingStep || null;
            this.guidingStep = gs;
            if (isHighGuidingStep(this.turn)) {
                this.guidingStepMiniMap = true;
                this.guidingStepClearedAt = 0;
                this.guidingStepLastReason = 'bmw_' + gs.toLowerCase();
            } else if (gs === 'GS0' || gs === 'GS1' || gs === 'GS2') {
                // BMW explicitly transitioned to a distant/non-minimap maneuver: exit immediately
                this.guidingStepMiniMap = false;
                this.guidingStepClearedAt = 0;
                if (!this.hudRenderedMiniMap && this.hudRenderedMiniMapClearedAt > 0) {
                    this.hudRenderedMiniMapClearedAt = 0;
                }
            } else if (this.guidingStepMiniMap) {
                this.guidingStepMiniMap = false;
                this.guidingStepClearedAt = now;
            }
        } else {
            this.turn = null;
            this.turnAt = now;
            if (this.renderedTurn && this.renderedTurnAt <= now) {
                this.renderedTurn = null;
            }
            this.guidingStep = null;
            if (this.guidingStepMiniMap) {
                // Bridge brief 1s empty-list gaps between consecutive turns or recalculations
                this.guidingStepMiniMap = false;
                this.guidingStepClearedAt = now;
            }
        }
        this.navAlerts = r.alerts || [];
        this.navAlertsAt = now;
        this.flowItems = r.flowItems || [];
        this.flowItemsAt = now;
        this.unknownEvents = r.unknownEvents || [];
        this.unknownEventsAt = now;
        if (r.ignoredTraffic) {
            this.ignoredTrafficEvent = Object.assign({ guide: this.guideSource() }, r.ignoredTraffic);
        }
        return r;
    }

    currentManeuver(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        const bmwActive = this.route.state === 'ACTIVE' || this.route.state === 2;
        const eventsFresh = this.eventsOkAt > 0 && (now - this.eventsOkAt <= STALE_MS);
        const destFresh = this.destDistM !== null && (now - this.destDistAt <= 30000);
        const behindCar = (cand) => Boolean(
            destFresh && cand && cand.kind !== 'destination' &&
            typeof cand.dtd === 'number' && cand.dtd > this.destDistM + 60
        );
        const fallbackFresh = (ts, allowBmwHold, maxAge) => {
            if (eventsFresh && ts <= this.eventsOkAt) return false;
            return (now - ts <= (maxAge || STALE_MS)) || Boolean(allowBmwHold && bmwActive);
        };
        const dartOk = Boolean(this.dart && !behindCar(this.dart) && fallbackFresh(this.dartAt, true, STALE_MS));
        const renOk = Boolean(this.renderedTurn && !behindCar(this.renderedTurn) && fallbackFresh(this.renderedTurnAt, true, STALE_MS));
        const niOk = Boolean(this.nextInt && bmwActive && fallbackFresh(this.nextIntAt, false, 30000));
        const m = (this.turn && now - this.turnAt <= STALE_MS) ? this.turn
            : (dartOk ? this.dart
                : (renOk ? this.renderedTurn
                    : (niOk ? this.nextInt : null)));
        if (!m) return null;
        let lanesOut = this.lanes;
        if (lanesOut && this.lanePromo) {
            const elapsed = now - this.lanePromo.startMono;
            if (elapsed >= 0 && elapsed < this.lanePromo.durationMs) {
                lanesOut = Object.assign({}, lanesOut, {
                    anim: {
                        t: elapsed / this.lanePromo.durationMs,
                        droppedRow: this.lanePromo.droppedRow,
                    },
                });
            } else if (elapsed >= this.lanePromo.durationMs) {
                this.lanePromo = null;
            }
        }
        return Object.assign({}, m, { lanes: lanesOut });
    }

    _pollStatusFiles(nowWallMs, routeActive) {
        const crInterval = (routeActive || this.slot321Active || this.dcsmMiniMap || nowWallMs < this.listUntil) ? 250 : 600;
        if (this.lastStatusPoll <= 0 || nowWallMs < this.lastStatusPoll || nowWallMs - this.lastStatusPoll >= crInterval) {
            if (nowWallMs < this.lastStatusPoll) this.listUntil = 0;
            this.lastStatusPoll = nowWallMs;
            try {
                const crTxt = fs.readFileSync(this.crStatusPath, 'utf8');
                const parsed = parseHudStatusText(crTxt);
                this.dcsmMiniMap = parsed.miniMapScene;
                this.slot321Active = parsed.slot321Active;
                this.slot321Content = parsed.slot321Content;
                if (parsed.listSlot) {
                    this.listSlot = parsed.listSlot;
                    this.listContent = parsed.listContent;
                    this.listUntil = nowWallMs + 600;
                }
                this.hudSlots = parsed.hudSlots;
            } catch (e) {
                this.dcsmMiniMap = false;
                this.slot321Active = false;
                this.slot321Content = '';
                this.listSlot = '';
                this.listContent = '';
                this.listUntil = 0;
                this.hudSlots = '';
            }
        }
        const wazeInterval = (routeActive || this._wazePresent) ? 500 : 2500;
        if (!this._lastWazePoll || nowWallMs < this._lastWazePoll || nowWallMs - this._lastWazePoll >= wazeInterval) {
            this._lastWazePoll = nowWallMs;
            try {
                const wTxt = fs.readFileSync(this.wazeStatusPath, 'utf8');
                this._wazePresent = true;
                this.wocHudShowing = parseWazeHudShowing(wTxt);
            } catch (e) {
                this._wazePresent = false;
                this.wocHudShowing = false;
            }
        }
    }

    snapshot(nowWallMs, nowMonoMs) {
        const wall = typeof nowWallMs === 'number' ? nowWallMs : Date.now();
        const mNow = typeof nowMonoMs === 'number' ? nowMonoMs : mono();
        const routeActive = this.routing() && !this.phonesMismatch();
        this._pollStatusFiles(wall, routeActive);
        const show = routeActive ? this.currentManeuver(mNow) : null;
        if (show) this.lastValidShowAt = mNow;
        if (this.lanesSwitchedToMiniMap && this.lanesMiniMapSince > 0 && mNow - this.lanesMiniMapSince > LANES_MINIMAP_MAX_MS) {
            this.lanesSwitchedToMiniMap = false;
            this.lanesMiniMapSince = 0;
        }
        const hasLanes = Boolean(show && show.lanes && show.lanes.lanes && show.lanes.lanes.length > 0);
        const hasStackedLanes = Boolean(hasLanes && show.lanes.next && show.lanes.next.lanes && show.lanes.next.lanes.length > 0);
        const laneAnimating = Boolean(hasLanes && show.lanes.anim && show.lanes.anim.t >= 0 && show.lanes.anim.t < 1);
        const guide = routeActive ? this.guideSource() : 'NONE';

        let miniMapActive = false;
        let miniMapReason = '';
        const clearAge = this.hudRenderedMiniMapClearedAt > 0 ? (mNow - this.hudRenderedMiniMapClearedAt) : -1;
        const holdRenderedMiniMap = Boolean(
            !this.hudRenderedMiniMap &&
            this.hudRenderedMiniMapClearedAt > 0 &&
            this.miniMapExitHoldMs > 0 &&
            clearAge >= 0 &&
            clearAge < this.miniMapExitHoldMs
        );
        if (this.hudRenderedMiniMapClearedAt > 0 && !holdRenderedMiniMap) {
            this.hudRenderedMiniMapClearedAt = 0;
        }
        // While Cluster+ holds HUD slot 0x323, KOMBI locks slot 0x302 and BMW empties HUD.RB.All's
        // viewConfig.options, so GuidanceRenderedContent never pushes HIGH_GUIDING until we release 0x323.
        // BMW's own GuidanceEventList guidingStep (GS31/GS32) is unaffected by slot 0x323 and matches
        // HUD.RB.All HIGH_GUIDING 1:1 across road classes and speeds (Pass 1 & Pass 2 G30 traces).
        const gsFresh = this.turnAt > 0 && (mNow - this.turnAt <= STALE_MS);
        const gsActive = Boolean(guide === 'BMW' && ((gsFresh && this.guidingStepMiniMap) || isHighGuidingStep(show)));
        const gsClearAge = this.guidingStepClearedAt > 0 ? (mNow - this.guidingStepClearedAt) : -1;
        const holdGuidingStep = Boolean(
            guide === 'BMW' &&
            !gsActive &&
            this.guidingStepClearedAt > 0 &&
            this.miniMapExitHoldMs > 0 &&
            gsClearAge >= 0 &&
            gsClearAge < this.miniMapExitHoldMs
        );
        if (this.guidingStepClearedAt > 0 && !holdGuidingStep) {
            this.guidingStepClearedAt = 0;
        }
        if (!this.wocHudShowing && routeActive && (this.hudRenderedMiniMap || holdRenderedMiniMap)) {
            miniMapActive = true;
            miniMapReason = this.hudRenderedMiniMap
                ? (this.hudRenderedReason || 'bmw_minimap')
                : (this.hudRenderedLastReason || 'bmw_minimap');
        } else if (!this.wocHudShowing && routeActive && (gsActive || holdGuidingStep)) {
            miniMapActive = true;
            miniMapReason = (show && isHighGuidingStep(show))
                ? ('bmw_' + String(show.guidingStep).toLowerCase())
                : (this.guidingStepLastReason || 'bmw_gs31');
        } else if (!this.wocHudShowing && routeActive && this.dcsmMiniMap) {
            miniMapActive = true;
            miniMapReason = 'dcsm_0x1000200';
        } else if (!this.wocHudShowing && routeActive && guide === 'BMW' && !this.hudViewSeen && this.lanesSwitchedToMiniMap) {
            miniMapActive = true;
            miniMapReason = 'lanes_to_minimap';
        }

        const noTurnFallback = Boolean(
            !this.wocHudShowing && routeActive && !show && !miniMapActive &&
            guide === 'BMW' && this.routeActiveSince > 0 &&
            (mNow - Math.max(this.routeActiveSince, this.lastValidShowAt) >= NO_TURN_FALLBACK_MS)
        );

        let summary = 'No active route';
        if (this.wocHudShowing) {
            summary = 'Waze HUD map (overlaying metrics)';
        } else if (routeActive) {
            if (show) {
                const laneTag = hasStackedLanes
                    ? (' [' + show.lanes.lanes.length + '+' + show.lanes.next.lanes.length + ' lanes]')
                    : (hasLanes ? ' [' + show.lanes.lanes.length + ' lanes]' : '');
                summary = guide + ': ' + show.kind + ' ' + (show.dir || (show.exit ? 'exit ' + show.exit : '')) +
                    (show.dist ? ' ' + show.dist + (show.unit || '') : '') + laneTag;
            } else {
                summary = guide + ': route active (' + (this.lastErr ? ('err: ' + this.lastErr) : 'waiting for turn') + ')';
            }
            if (miniMapActive) summary += ' -> MINI-MAP (' + miniMapReason + ')';
            else if (noTurnFallback) summary += ' -> YIELD (bmw_nav_fallback)';
        }

        const freshAlerts = (nowMonoMs !== undefined || this.navAlertsAt > 0) && (mNow - this.navAlertsAt <= STALE_MS)
            ? this.navAlerts.slice() : [];
        const isProjectedGuide = guide === 'CAR_PLAY' || guide === 'ANDROID_AUTO';
        const bmwActive = routeActive && guide === 'BMW' && (this.route.state === 'ACTIVE' || this.route.state === 2);
        if (!isProjectedGuide && this.trafficAlert && (mNow - this.trafficAlertAt <= 15000 || (bmwActive && mNow - this.trafficAlertAt <= 300000))) {
            freshAlerts.push(this.trafficAlert);
        }
        const freshFlows = (nowMonoMs !== undefined || this.flowItemsAt > 0) && (mNow - this.flowItemsAt <= 15000)
            ? this.flowItems.slice() : [];
        const freshUnknowns = (mNow - this.unknownEventsAt <= STALE_MS) ? this.unknownEvents.slice() : [];

        const grcParts = [];
        const allViewIds = Object.keys(this.viewStates);
        for (let i = 0; i < allViewIds.length; i++) {
            const vid = allViewIds[i];
            const st = this.viewStates[vid];
            if (this._isHudView(vid, st)) {
                grcParts.push(vid + '=' + ((st && st.contentType) || 'NONE'));
            }
        }
        if (!grcParts.length && this.hudViewSeen) {
            const tKeys = Object.keys(this.viewTargets);
            for (let i = 0; i < tKeys.length; i++) {
                if (this.viewTargets[tKeys[i]] === 'HUD') grcParts.push(tKeys[i] + '=NONE');
            }
        }
        const grcBase = grcParts.length
            ? (grcParts.join(',') + ' (ev=' + this.rcEventCount + ')')
            : (this.rcEventCount > 0 ? ('ev=' + this.rcEventCount) : '');
        const gsTag = this.guidingStep ? ('GS=' + this.guidingStep) : '';
        const grcDiag = grcBase && gsTag ? (grcBase + ' ' + gsTag) : (grcBase || gsTag);

        return {
            routeActive,
            guide,
            show,
            guidingStep: this.guidingStep,
            hasLanes,
            hasStackedLanes,
            laneAnimating,
            miniMapActive,
            miniMapReason,
            noTurnFallback,
            hudViewSeen: this.hudViewSeen,
            grcDiag,
            renderedNotify: this.hudRenderedNotify,
            navAlerts: freshAlerts,
            flowItems: freshFlows,
            trafficMessageCount: isProjectedGuide ? 0 : this.trafficMessageCount,
            routeTrafficDelaySec: isProjectedGuide ? 0 : this.routeTrafficDelaySec,
            destDistM: this.destDistM,
            unknownEvents: freshUnknowns,
            ignoredTrafficEvent: this.ignoredTrafficEvent,
            slot321Active: this.slot321Active,
            slot321Content: this.slot321Content,
            hudListSlot: wall < this.listUntil ? this.listSlot : '',
            hudListContent: wall < this.listUntil ? this.listContent : '',
            wocHudShowing: this.wocHudShowing,
            hudSlots: this.hudSlots,
            rawNextIntersection: this.rawNextIntersection,
            summary,
        };
    }

    start(ctx, log, wantedFn) {
        this._stopped = false;
        if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;
        const sources = [
            {
                name: 'guidance',
                iface: 'de.bmw.infotainment.navigation.guiding.Guidance',
                inst: 'Main_Instance',
                fields: ['guidanceState', 'guidingProvider', 'conclusiveDart', 'currentLaneGuiding', 'nextIntersection', 'currentTrafficSituation', 'nextDestinationInfo'],
            },
            {
                name: 'phone',
                iface: 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding',
                inst: 'Main_Instance',
                fields: ['currentLaneGuiding'],
            },
            {
                name: 'carplay',
                iface: 'de.bmw.infotainment.a4a.carplay.CarPlayManager',
                inst: 'CarPlayManagerInst1',
                fields: ['projectedGuidanceActive'],
            },
            {
                name: 'androidauto',
                iface: 'de.bmw.infotainment.sdi.aap.androidautoprojectedmanager.AndroidAutoProjectedManager',
                inst: 'AndroidAutoProjectedManagerInst1',
                fields: ['projectedGuidanceActive'],
            },
        ];

        for (let i = 0; i < sources.length; i++) {
            const S = sources[i];
            const handlers = {};
            for (let j = 0; j < S.fields.length; j++) {
                const f = S.fields[j];
                handlers[f] = (v) => this.feedField(S.name, f, v, mono());
            }
            const watchOpts = S.name === 'guidance' ? { pollMs: 3000 } : undefined;
            try {
                const p = ctx.signals.watch(S.iface, S.inst, handlers, log, watchOpts);
                if (p && typeof p.then === 'function') {
                    p.then((res) => {
                        if (!res) return;
                        if (this._stopped) {
                            try { if (res.shutdown) res.shutdown(); } catch (e) { /* ignore */ }
                            return;
                        }
                        this._subs.push(res);
                    }).catch(() => {});
                } else if (p) {
                    this._subs.push(p);
                }
            } catch (e) { /* optional signal */ }
        }

        let rcProxy = null;
        const knownViewIds = Object.create(null);
        const queriedConfigs = Object.create(null);
        const liveContentSeen = Object.create(null);
        // BMW G30 ID7's getViewContent() always returns NONE/scene 0 even while HIGH_GUIDING is live;
        // only use it as a one-time startup seed and NEVER let a NONE reply overwrite viewContentChanged.
        const seedHudViewContent = (id) => {
            if (!id || !rcProxy || !ctx.signals.call || liveContentSeen[id]) return Promise.resolve();
            return ctx.signals.call(rcProxy, 'getViewContent', { viewId: id }, 900)
                .then((cntReply) => {
                    if (liveContentSeen[id]) return;
                    const dec = decodeRenderedContent(cntReply);
                    if (dec && dec.contentType !== 'NONE') {
                        this.feedRenderedContent(id, cntReply, mono());
                    }
                })
                .catch(() => {});
        };
        const inspectViewId = (vid) => {
            const id = typeof vid === 'string' ? vid : '';
            if (!id) return;
            knownViewIds[id] = true;
            if (!rcProxy || !ctx.signals.call || queriedConfigs[id]) return;
            queriedConfigs[id] = true;
            ctx.signals.call(rcProxy, 'getViewConfig', { viewId: id }, 1500)
                .then((cfgReply) => {
                    this.feedRenderedConfig(id, cfgReply);
                    if (this._isHudView(id, this.viewStates[id])) {
                        return seedHudViewContent(id);
                    }
                    return null;
                })
                .catch(() => { queriedConfigs[id] = false; });
        };

        try {
            const rcWatch = ctx.signals.watch(
                'de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent',
                'Main_Instance',
                {
                    registeredViews: (v) => {
                        const list = Array.isArray(v) ? v : (isObj(v) && Array.isArray(v.registeredViews) ? v.registeredViews : []);
                        for (let i = 0; i < list.length; i++) inspectViewId(list[i]);
                    },
                },
                log
            );
            Promise.resolve(rcWatch).then((res) => {
                if (!res) return;
                if (this._stopped) {
                    try { if (res.shutdown) res.shutdown(); } catch (e) { /* ignore */ }
                    return;
                }
                this._subs.push(res);
                if (res.proxy) {
                    rcProxy = res.proxy;
                    Object.keys(knownViewIds).forEach((id) => inspectViewId(id));
                    if (typeof ctx.signals.on === 'function') {
                        Promise.resolve(ctx.signals.on(rcProxy, 'viewContentChanged', (arg0, arg1) => {
                            let vid = '';
                            let payload = arg0;
                            if (typeof arg0 === 'string') {
                                vid = arg0;
                                payload = arg1 !== undefined ? arg1 : arg0;
                            } else if (isObj(arg0)) {
                                vid = typeof arg0.viewId === 'string' ? arg0.viewId : '';
                                payload = arg0.viewContent !== undefined ? arg0.viewContent : arg0;
                            }
                            this.rcEventCount++;
                            const targetId = vid || 'hud';
                            liveContentSeen[targetId] = true;
                            if (vid) inspectViewId(vid);
                            this.feedRenderedContent(targetId, payload, mono());
                        }, log)).catch((err) => {
                            if (log && typeof log.warn === 'function') {
                                log.warn('nav: viewContentChanged subscribe failed: ' + ((err && err.message) || err));
                            }
                        });
                    }
                }
            }).catch(() => {});
        } catch (e) { /* optional */ }

        let elProxy = null;
        let proxyFailedAt = -Infinity;
        let callFailedAt = -Infinity;
        let callFails = 0;
        let asking = false;
        const want = typeof wantedFn === 'function' ? wantedFn : () => true;

        const ask = () => {
            const now = mono();
            if (this._stopped || !want()) return;
            const isRouting = this.routing();
            if (rcProxy && ctx.signals.call) {
                const vIds = Object.keys(knownViewIds);
                for (let i = 0; i < vIds.length; i++) {
                    if (!queriedConfigs[vIds[i]]) inspectViewId(vIds[i]);
                }
            }
            if (!isRouting) return;
            if (asking) return;
            if (!ctx.signals.proxy || !ctx.signals.call) return;
            if (callFails >= 2 && now - callFailedAt < CALL_BACKOFF_MS) return;
            if (!elProxy && now - proxyFailedAt < PROXY_RETRY_MS) return;
            asking = true;
            const askedAt = now;
            const usedAlerts = this._alertsQuerySupported;
            const usedFlowLevel = usedAlerts ? this._trafficFlowQueryLevel : 0;
            Promise.resolve().then(() => {
                if (elProxy) return elProxy;
                return ctx.signals.proxy('de.bmw.infotainment.navigation.guiding.GuidanceEventList', 'Main_Instance')
                    .then((px) => { elProxy = px; return px; }, (err) => { proxyFailedAt = mono(); throw err; });
            }).then((px) => ctx.signals.call(px, 'queryContent', eventQuery(usedAlerts, usedFlowLevel), QUERY_TIMEOUT_MS))
                .then((reply) => {
                    callFails = 0;
                    const res = this.feedEvents(reply, mono(), askedAt);
                    if (usedFlowLevel > 0 && res && !res.ok && res.error && res.error !== 'no reply' && res.error !== 'no view') {
                        this._trafficFlowQueryLevel = usedFlowLevel - 1;
                        if (log && typeof log.info === 'function') {
                            log.info('nav: GuidanceEventList traffic-flow level ' + usedFlowLevel + ' rejected (' + res.error + '); stepping down to level ' + this._trafficFlowQueryLevel);
                        }
                    } else if (usedAlerts && res && !res.ok && res.error && res.error !== 'no reply' && res.error !== 'no view') {
                        this._alertsQuerySupported = false;
                        if (log && typeof log.info === 'function') {
                            log.info('nav: GuidanceEventList alert filters rejected (' + res.error + '); falling back to base maneuvers');
                        }
                    }
                }).catch((err) => {
                    this.lastErr = String((err && err.message) || err).slice(0, 160);
                    if (usedFlowLevel > 0) {
                        this._trafficFlowQueryLevel = usedFlowLevel - 1;
                        if (log && typeof log.info === 'function') {
                            log.info('nav: GuidanceEventList traffic-flow level ' + usedFlowLevel + ' failed (' + this.lastErr + '); stepping down to level ' + this._trafficFlowQueryLevel);
                        }
                    } else if (usedAlerts) {
                        this._alertsQuerySupported = false;
                        if (log && typeof log.info === 'function') {
                            log.info('nav: GuidanceEventList alert query failed (' + this.lastErr + '); falling back to base maneuvers');
                        }
                    }
                    if (elProxy) {
                        callFailedAt = mono();
                        callFails++;
                        if (callFails >= FAILS_RECONNECT) {
                            elProxy = null;
                            callFails = 0;
                            proxyFailedAt = mono();
                        }
                    }
                }).then(() => { asking = false; });
        };

        this._elTimer = setInterval(ask, QUERY_MS);
        if (this._elTimer && typeof this._elTimer.unref === 'function') this._elTimer.unref();
    }

    stop() {
        this._stopped = true;
        if (this._elTimer) {
            clearInterval(this._elTimer);
            this._elTimer = null;
        }
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
    }
}

module.exports = {
    NavTracker,
    decodeDescription,
    decodeEvent,
    decodeGuidanceAlert,
    decodeEvents,
    decodeLanes,
    decodeDart,
    decodeNextIntersection,
    decodeRenderedContent,
    parseHudStatusText,
    parseWazeHudShowing,
    eventQuery,
    metres,
};
