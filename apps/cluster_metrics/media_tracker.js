'use strict';
/**
 * media_tracker.js - Live head-unit media metadata, playback position, full-color album art
 * (`HmiMediaState` + `MediaPlayer`), and left-stalk BC button page cycling (`KombiIF` + `Light`).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no native image codecs.
 */

const fs = require('fs');
const { decodeCoverThumb, imageSize, MAX_BYTES } = require('./image_decode');
const { foldAscii } = require('./hud_nav_renderer');

const COVER_SIDE = 176;
const META_KEYS = { 3: 'TITLE', 5: 'ARTIST', 7: 'ALBUM', 9: 'ALBUM_ARTIST', 17: 'COVER_FILE', 32: 'PERFORMER', 40: 'EPISODE', 47: 'SERIES' };
const ITEM_TYPES = { 0: 'UNDEFINED', 1: 'ARTIST', 2: 'ALBUM', 3: 'TITLE', ARTIST: 'ARTIST', ALBUM: 'ALBUM', TITLE: 'TITLE', UNDEFINED: 'UNDEFINED' };
const PLAYER_TYPES = {
    0: 'TUNER_AM', 1: 'TUNER_FM', 2: 'TUNER_PRESETS', 3: 'TUNER_TRF', 4: 'TUNER_RADIO',
    5: 'TUNER_SXM', 6: 'TUNER_TV', 7: 'TUNER_TV_PRESETS', 8: 'MEDIA_PLAYER', 9: 'DYNAMIC_MEDIA_PLAYER',
    TUNER_AM: 'TUNER_AM', TUNER_FM: 'TUNER_FM', TUNER_PRESETS: 'TUNER_PRESETS', TUNER_TRF: 'TUNER_TRF',
    TUNER_RADIO: 'TUNER_RADIO', TUNER_SXM: 'TUNER_SXM', TUNER_TV: 'TUNER_TV', TUNER_TV_PRESETS: 'TUNER_TV_PRESETS',
    MEDIA_PLAYER: 'MEDIA_PLAYER', DYNAMIC_MEDIA_PLAYER: 'DYNAMIC_MEDIA_PLAYER',
};
const FALLBACK_MP_INSTANCES = [
    'ExternalDeviceBtA', 'ExternalDeviceBtB', 'ExternalDeviceUsbFrontA', 'ExternalDeviceUsbFrontB',
    'CarPlayMedia', 'MusicCollectionInstanceFront', 'AndroidAutoProjected', 'OnlineEntertainmentComponent_1',
];
const MENU_ICON_KINDS = {
    0: { key: 'UNDEFINED', label: '', instances: [], isPlayer: null },
    1: { key: 'NO_ICON', label: '', instances: [], isPlayer: null },
    2: { key: 'MEDIA_OVERVIEW', label: '', instances: [], isPlayer: null },
    3: { key: 'PRESETS', label: 'Radio', instances: [], isPlayer: false },
    4: { key: 'SDARS', label: 'SiriusXM', instances: [], isPlayer: false },
    5: { key: 'FM', label: 'FM Radio', instances: [], isPlayer: false },
    6: { key: 'AM', label: 'AM Radio', instances: [], isPlayer: false },
    7: { key: 'TRF', label: 'Radio', instances: [], isPlayer: false },
    8: { key: 'RADIO', label: 'Radio', instances: [], isPlayer: false },
    9: { key: 'TV', label: 'TV', instances: [], isPlayer: false },
    10: { key: 'ONLINE_ENTERTAINMENT', label: 'Online', instances: ['OnlineEntertainmentComponent_1'], isPlayer: true },
    11: { key: 'MUSIC_COLLECTION', label: 'Music', instances: ['MusicCollectionInstanceFront'], isPlayer: true },
    12: { key: 'USB', label: 'USB', instances: ['ExternalDeviceUsbFrontA', 'ExternalDeviceUsbFrontB'], isPlayer: true },
    13: { key: 'SMARTPHONE', label: 'Android Auto', instances: ['AndroidAutoProjected'], isPlayer: true },
    14: { key: 'BLUETOOTH', label: 'Bluetooth', instances: ['ExternalDeviceBtA', 'ExternalDeviceBtB'], isPlayer: true },
    15: { key: 'MIRACAST', label: 'Miracast', instances: ['MiracastA', 'MiracastB'], isPlayer: true },
    16: { key: 'CARPLAY', label: 'CarPlay', instances: ['CarPlayMedia'], isPlayer: true },
    17: { key: 'DISC', label: 'Disc', instances: ['OpticalDriveFront'], isPlayer: true },
    18: { key: 'HDMI_MHL', label: 'HDMI', instances: ['HDMI'], isPlayer: true },
};
Object.keys(MENU_ICON_KINDS).forEach((numKey) => {
    const entry = MENU_ICON_KINDS[numKey];
    if (entry && entry.key) MENU_ICON_KINDS[entry.key] = entry;
});
const PAGES = ['media', 'efficiency', 'performance', 'health', 'off'];
const DEFAULT_WIDGET_ORDER = ['media', 'efficiency', 'performance', 'health'];
const WIDGET_META = {
    media: { setting: 'widgetMedia', label: 'Media playback', short: 'Media' },
    efficiency: { setting: 'widgetEfficiency', label: 'Efficiency & trip', short: 'Eff' },
    performance: { setting: 'widgetPerformance', label: 'Performance & gearbox', short: 'Perf' },
    health: { setting: 'widgetHealth', label: 'Vehicle health & tires', short: 'Health' },
};
const LEGACY_WIDGET_ALIASES = {
    consumption: 'efficiency',
    trip: 'efficiency',
    thermals: 'performance',
    brakes: 'performance',
    tpms: 'health',
    electrical: 'health',
};
const ALERT_PIN_ORDER = ['tpms', 'brakes', 'thermals', 'electrical'];
const BOLD_OPTS = { font: 'bold' };

function isObj(v) { return Boolean(v && typeof v === 'object' && !Array.isArray(v)); }

function normId(v) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return String(v);
    if (typeof v === 'object') {
        if (typeof v.value === 'number' || typeof v.value === 'string') return String(v.value);
        if (v.high !== undefined || v.low !== undefined) return String(v.high || 0) + ':' + String(v.low || 0);
        try { return JSON.stringify(v); } catch (e) { return ''; }
    }
    return String(v);
}

function fnv1aHex(buf) {
    if (!buf || !buf.length) return 'empty';
    let h = 2166136261;
    for (let i = 0; i < buf.length; i++) {
        h ^= buf[i];
        h = Math.imul(h, 16777619) >>> 0;
    }
    return 'b:' + buf.length + ':' + h.toString(16);
}

function isRenderableMediaCp(cp) {
    if (cp >= 0x20 && cp <= 0x7e) return true;
    if (cp >= 0x00a1 && cp <= 0x024f) return true; // Latin-1 Supplement & Latin Extended-A/B (ES/FR/DE/PT/PL/etc.)
    if (cp >= 0x0370 && cp <= 0x04ff) return true; // Greek & Cyrillic
    if (cp === 0x2014 || cp === 0x2022 || cp === 0x2026) return true;
    if (cp >= 0x1100 && cp <= 0x11ff) return true; // Hangul Jamo
    if (cp >= 0x3000 && cp <= 0x30ff) return true; // CJK symbols, Hiragana, Katakana
    if (cp >= 0x3130 && cp <= 0x318f) return true; // Hangul Compatibility Jamo
    if (cp >= 0x31f0 && cp <= 0x31ff) return true; // Katakana phonetic extensions
    if (cp >= 0x3400 && cp <= 0x4dbf) return true; // CJK Extension A
    if (cp >= 0x4e00 && cp <= 0x9fff) return true; // CJK Unified Ideographs
    if (cp >= 0xf900 && cp <= 0xfaff) return true; // CJK Compatibility Ideographs
    if (cp >= 0xff00 && cp <= 0xffef) return true; // Halfwidth/Fullwidth forms
    if (cp >= 0xac00 && cp <= 0xd7af) return true; // Hangul syllables
    return false;
}

function isCjkBreakCp(cp) {
    return (cp >= 0x2e80 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0xac00 && cp <= 0xd7af);
}

function cleanMediaText(raw, maxLen) {
    if (typeof raw !== 'string') return '';
    const rawTrim = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rawTrim) return '';
    // Normalize smart punctuation while keeping European Latin, Greek, Cyrillic, CJK, Japanese & Korean intact
    let mapped = rawTrim
        .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
        .replace(/[\u201C\u201D\u201E]/g, '"')
        .replace(/[\u2012\u2013\u2014\u2212]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[\u00A0\u3000]/g, ' ')
        .replace(/\uFF08/g, '(')
        .replace(/\uFF09/g, ')')
        .replace(/\uFF01/g, '!')
        .replace(/\uFF1F/g, '?')
        .replace(/\uFF1A/g, ':')
        .replace(/\uFF5E/g, '~');
    if (typeof mapped.normalize === 'function') {
        mapped = mapped.normalize('NFC');
    }
    let kept = '';
    for (const ch of mapped) {
        const cp = ch.codePointAt(0);
        if (isRenderableMediaCp(cp)) {
            kept += ch;
        } else if (cp > 0x7e && cp < 0x0250) {
            // Remaining Latin-extended glyph: run through ASCII folder if transliterable
            const asc = foldAscii(ch);
            if (asc) kept += asc;
        }
    }
    kept = kept.replace(/\s+/g, ' ').trim();
    if (!kept) return rawTrim.length > 0 ? '[Track]' : '';
    const lim = maxLen || 160;
    return kept.length > lim ? (kept.slice(0, lim - 3).trim() + '...') : kept;
}

function extractMetaValue(v, depth) {
    if (typeof v === 'string') return v.replace(/\0/g, '').trim();
    if (!isObj(v) || depth > 3) return '';
    if (typeof v.stringValue === 'string') return v.stringValue.replace(/\0/g, '').trim();
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
        const s = extractMetaValue(v[keys[i]], depth + 1);
        if (s) return s;
    }
    return '';
}

function parseMediaPlayerMetadata(meta) {
    const list = Array.isArray(meta) ? meta : (isObj(meta) && Array.isArray(meta.metadata) ? meta.metadata : null);
    if (list) {
        const map = {};
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!isObj(e) || e.key === undefined) continue;
            let k = e.key;
            if (isObj(k)) k = k.name !== undefined ? k.name : k.value;
            k = typeof k === 'number' ? META_KEYS[k] : String(k).toUpperCase();
            const val = extractMetaValue(e.value, 0);
            if (k && val && !map[k]) map[k] = val;
        }
        const title = cleanMediaText(map.TITLE || map.EPISODE || '', 160);
        const artist = cleanMediaText(map.ARTIST || map.SERIES || map.ALBUM_ARTIST || map.PERFORMER || '', 80);
        const album = cleanMediaText(map.ALBUM || '', 80);
        const coverFile = typeof map.COVER_FILE === 'string' ? map.COVER_FILE.replace(/\0/g, '').trim() : '';
        if (!title && !artist) return null;
        return { title: title || artist, artist: title ? artist : album, album, coverFile, explicitTitle: Boolean(title) };
    }
    if (!isObj(meta)) return null;
    const t = cleanMediaText(meta.title || meta.track || meta.episode || '', 160);
    const a = cleanMediaText(meta.artist || meta.series || meta.performer || '', 80);
    if (!t && !a) return null;
    return { title: t || a, artist: t ? a : '', album: cleanMediaText(meta.album || '', 80), coverFile: '', explicitTitle: Boolean(t) };
}

function unwrapEnum(v) {
    if (isObj(v)) {
        if (v.name !== undefined) return v.name;
        if (v.value !== undefined) return v.value;
    }
    return v;
}

function friendlySourceLabel(instId, displayText, playerType) {
    const inst = String(instId || '');
    if (/CarPlay/i.test(inst)) return 'CarPlay';
    if (/AndroidAuto/i.test(inst)) return 'Android Auto';
    if (/Bt[AB]?$/i.test(inst) || /Bluetooth/i.test(inst)) return 'Bluetooth';
    if (/Usb/i.test(inst)) return 'USB';
    if (/MusicCollection/i.test(inst)) return 'Music';
    if (/OnlineEntertainment/i.test(inst)) return 'Online';
    if (/OpticalDrive/i.test(inst)) return 'Disc';
    const pt = String(playerType || '');
    if (/^TUNER_SXM/.test(pt)) return 'SiriusXM';
    if (/^TUNER_FM/.test(pt)) return 'FM Radio';
    if (/^TUNER_AM/.test(pt)) return 'AM Radio';
    if (/^TUNER_/.test(pt)) return 'Radio';
    const disp = cleanMediaText(displayText || '', 24);
    return disp || '';
}

function parseMediaSourceItem(raw) {
    if (!isObj(raw)) return null;
    const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId.replace(/\0/g, '').trim() : '';
    if (!sourceId) return null;
    const displayText = typeof raw.displayText === 'string' ? raw.displayText.replace(/\0/g, '').trim() : '';
    const instanceId = typeof raw.instanceId === 'string' ? raw.instanceId.replace(/\0/g, '').trim() : '';
    const ptRaw = unwrapEnum(raw.playerType);
    const ptKey = typeof ptRaw === 'string' ? ptRaw.toUpperCase().trim() : ptRaw;
    const playerType = PLAYER_TYPES[ptKey] || (typeof ptKey === 'string' ? ptKey : '');
    const isMediaPlayer = playerType === 'MEDIA_PLAYER' || playerType === 'DYNAMIC_MEDIA_PLAYER' ||
        (!playerType && Boolean(instanceId) && /CarPlay|ExternalDevice|MusicCollection|AndroidAuto|OnlineEntertainment|OpticalDrive/i.test(instanceId));
    return {
        sourceId,
        displayText,
        instanceId,
        playerType,
        isMediaPlayer,
        label: friendlySourceLabel(instanceId, displayText, playerType),
    };
}

function parseHmiPlayerMetadata(v) {
    if (!isObj(v)) return null;
    const rawLine = (s) => (typeof s === 'string' ? s.replace(/[\0\r]+/g, '').trim() : '');
    const l1 = rawLine(v.firstLineText);
    const l2 = rawLine(v.secondLineText);
    const l3Raw = typeof v.threeRowText === 'string' ? v.threeRowText.replace(/\0/g, '').trim() : '';
    const rawT1 = unwrapEnum(v.firstLineType);
    const rawT2 = unwrapEnum(v.secondLineType);
    const t1Key = typeof rawT1 === 'string' ? rawT1.toUpperCase().trim() : rawT1;
    const t2Key = typeof rawT2 === 'string' ? rawT2.toUpperCase().trim() : rawT2;
    const t1 = ITEM_TYPES[t1Key] || '';
    const t2 = ITEM_TYPES[t2Key] || '';
    const uiType = unwrapEnum(v.uiType);
    const isThreeRow = uiType === 2 || uiType === 'THREE_ROWS_TEXT' || l3Raw.length > 0;

    // Extract any unique track/episode line inside threeRowText (BMW often sends Show in firstLineText,
    // Date/Album in secondLineText, and Episode/Track in threeRowText).
    const l3Parts = l3Raw ? l3Raw.split(/\n+/).map((s) => s.trim()).filter(Boolean) : [];
    const l3Unique = [];
    for (let i = 0; i < l3Parts.length; i++) {
        const s = l3Parts[i];
        if (s !== l1 && s !== l2 && l3Unique.indexOf(s) < 0) l3Unique.push(s);
    }

    let rawTitle = '';
    let explicitTitle = false;
    if (t1 === 'TITLE' && l1) {
        rawTitle = l1;
        explicitTitle = true;
    } else if (t2 === 'TITLE' && l2) {
        rawTitle = l2;
        explicitTitle = true;
    } else if (l3Unique.length > 0) {
        rawTitle = l3Unique[0];
        explicitTitle = true;
    } else if (isThreeRow && l3Parts.length > 0) {
        rawTitle = l3Parts[l3Parts.length - 1];
        explicitTitle = Boolean(rawTitle);
    } else if (t1 === 'ALBUM' && l2 && t2 !== 'ALBUM') {
        // Avoid putting an explicitly typed ALBUM into the title slot when another line is present
        rawTitle = l2;
        explicitTitle = false;
    } else {
        rawTitle = l1 || l2 || '';
        explicitTitle = false;
    }

    // Choose artist / show name (never concatenate album/date onto artist like "Artist - Album")
    let rawArtist = '';
    if (t1 === 'ARTIST' && l1 && l1 !== rawTitle) rawArtist = l1;
    else if (t2 === 'ARTIST' && l2 && l2 !== rawTitle) rawArtist = l2;
    else if (l1 && l1 !== rawTitle && t1 !== 'ALBUM') rawArtist = l1;
    else if (l2 && l2 !== rawTitle && t2 !== 'ALBUM') rawArtist = l2;
    else if (l1 && l1 !== rawTitle) rawArtist = l1;
    else if (l2 && l2 !== rawTitle) rawArtist = l2;

    const rawAlbum = (t1 === 'ALBUM' && l1) ? l1 : ((t2 === 'ALBUM' && l2) ? l2 : '');
    const title = cleanMediaText(rawTitle, 160);
    const artist = cleanMediaText(rawArtist, 80);
    const album = cleanMediaText(rawAlbum, 80);
    const trackId = typeof v.trackId === 'number' && isFinite(v.trackId) ? v.trackId : null;
    const menuEntryId = normId(v.menuEntry);
    const shape = (t1 || String(rawT1 !== undefined ? rawT1 : '?')) + '/' +
        (t2 || String(rawT2 !== undefined ? rawT2 : '?')) +
        (l3Raw ? ('/3R(' + l3Parts.length + ')') : '');

    if (!title && !artist) return { empty: true, trackId, menuEntryId, shape };
    return {
        empty: false,
        title: title || artist,
        artist: title ? artist : album,
        album,
        explicitTitle,
        firstType: t1,
        secondType: t2,
        trackId,
        menuEntryId,
        shape,
    };
}

/**
 * Resize long titles (Latin & CJK) down across `sizes` until `minSize`; if still wider than `maxW`,
 * split cleanly between words (Latin) or characters (CJK) and paginate across segments over time.
 */
function paginateTitle(cv, title, maxW, sizes, minSize, elapsedMs) {
    const szList = Array.isArray(sizes) && sizes.length ? sizes : [30, 27, 24, 22];
    const minSz = minSize || szList[szList.length - 1] || 22;
    const clean = cleanMediaText(String(title || ''), 220);
    if (!clean) return { text: '', size: szList[0], page: 0, pages: 1 };

    const FIRST_HOLD_MS = 3500;
    const NEXT_HOLD_MS = 2800;
    const pickPage = (entry) => {
        if (entry.formatted.length <= 1) {
            return { text: entry.formatted[0], size: entry.size, page: 0, pages: 1 };
        }
        const totalCycle = FIRST_HOLD_MS + (entry.formatted.length - 1) * NEXT_HOLD_MS;
        const tIn = Math.max(0, typeof elapsedMs === 'number' && isFinite(elapsedMs) ? elapsedMs : 0) % totalCycle;
        const page = tIn < FIRST_HOLD_MS ? 0 : (1 + Math.floor((tIn - FIRST_HOLD_MS) / NEXT_HOLD_MS));
        const safePage = Math.max(0, Math.min(entry.formatted.length - 1, page));
        return { text: entry.formatted[safePage], size: entry.size, page: safePage, pages: entry.formatted.length };
    };

    const cacheKey = clean + '|' + maxW + '|' + szList.join(',') + '|' + minSz;
    const cache = cv && (cv._titlePageCache || (cv._titlePageCache = new Map()));
    if (cache && cache.has(cacheKey)) {
        return pickPage(cache.get(cacheKey));
    }
    const storeAndReturn = (size, formatted) => {
        const entry = { size, formatted };
        if (cache) {
            if (cache.size >= 8) {
                const oldest = cache.keys().next().value;
                if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(cacheKey, entry);
        }
        return pickPage(entry);
    };

    for (let i = 0; i < szList.length; i++) {
        const sz = szList[i];
        if (cv.textWidth(clean, sz, BOLD_OPTS) <= maxW) {
            return storeAndReturn(sz, [clean]);
        }
    }

    // Tokenize into words (Latin runs) & single characters (CJK) so CJK wraps without inserting extra spaces
    const tokens = [];
    let curWord = '';
    let pendingSpace = false;
    for (const ch of clean) {
        if (/\s/.test(ch)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            if (tokens.length > 0) pendingSpace = true;
            continue;
        }
        const cp = ch.codePointAt(0);
        if (isCjkBreakCp(cp)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            tokens.push({ str: ch, spaceBefore: pendingSpace });
            pendingSpace = false;
        } else {
            curWord += ch;
        }
    }
    if (curWord) tokens.push({ str: curWord, spaceBefore: pendingSpace });

    const segs = [];
    const contW = cv.textWidth('..', minSz, BOLD_OPTS);
    let idx = 0;

    while (idx < tokens.length && segs.length < 6) {
        const firstTok = tokens[idx++];
        let line = firstTok.str;
        if (cv.textWidth(line, minSz, BOLD_OPTS) > maxW - contW && line.length > 3) {
            // Very long single non-CJK token without spaces: slice cleanly to fit
            let part = line;
            while (part.length > 3 && cv.textWidth(part + '..', minSz, BOLD_OPTS) > maxW) {
                part = part.slice(0, -1);
            }
            const rest = line.slice(part.length);
            if (rest) tokens.splice(idx, 0, { str: rest, spaceBefore: false });
            segs.push({ text: part, truncated: idx < tokens.length });
            continue;
        }
        while (idx < tokens.length) {
            const nxt = tokens[idx];
            const cand = line + (nxt.spaceBefore ? ' ' : '') + nxt.str;
            const isFinal = (idx === tokens.length - 1);
            const limitW = isFinal ? maxW : (maxW - contW);
            if (cv.textWidth(cand, minSz, BOLD_OPTS) <= limitW) {
                line = cand;
                idx++;
            } else {
                break;
            }
        }
        segs.push({ text: line, truncated: idx < tokens.length });
    }

    if (segs.length <= 1) {
        return storeAndReturn(minSz, [(segs[0] && segs[0].text) || clean]);
    }

    const formatted = [];
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        formatted.push(s.truncated ? (s.text + (i === segs.length - 1 && segs.length === 6 ? '...' : '..')) : s.text);
    }

    return storeAndReturn(minSz, formatted);
}

function parseTimeStruct(v) {
    if (!isObj(v)) return null;
    if (v.hasProgress === false) return null;
    const e = Number(v.elapsed);
    const t = Number(v.total);
    if (!isFinite(e) || !isFinite(t) || !(t > 0) || e < 0) return null;
    if (t >= 0xFFFFFFF0 || e >= 0xFFFFFFF0) return null;
    const scale = (t > 21600 || e > 21600) ? 1000 : 1;
    const totalSec = t / scale;
    const elapsedSec = e / scale;
    if (totalSec <= 0 || totalSec > 6 * 3600 || elapsedSec > totalSec + 2) return null;
    return {
        elapsedSec: Math.min(totalSec, Math.max(0, elapsedSec)),
        totalSec,
    };
}

function toBytesBuffer(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw)) return raw;
    if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (Array.isArray(raw) && raw.length > 0) return Buffer.from(raw);
    if (isObj(raw) && raw.data !== undefined && raw.data !== raw) return toBytesBuffer(raw.data);
    return null;
}

function normCoverPath(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\0/g, '').trim().replace(/^file:\/\//i, '');
}

let cachedDemoCover = null;
function getDemoCover() {
    if (cachedDemoCover) return cachedDemoCover;
    const n = COVER_SIDE;
    const d = Buffer.allocUnsafe(n * n * 4);
    for (let y = 0; y < n; y++) {
        const fy = y / (n - 1);
        for (let x = 0; x < n; x++) {
            const fx = x / (n - 1);
            const dx = fx - 0.5, dy = fy - 0.44;
            const dist = Math.sqrt(dx * dx + dy * dy);
            let r = Math.round(18 + 42 * (1 - fy) + 60 * fx);
            let g = Math.round(52 + 115 * (1 - dist * 1.4));
            let b = Math.round(118 + 125 * (1 - fy * 0.6));
            if (dist < 0.23) {
                r = 235; g = 188; b = 96;
            } else if (fy > 0.68 && ((y % 5) === 0)) {
                r = Math.round(r * 0.55); g = Math.round(g * 0.7); b = Math.min(255, Math.round(b * 1.15));
            }
            const o = (y * n + x) * 4;
            d[o] = Math.max(0, Math.min(255, r));
            d[o + 1] = Math.max(0, Math.min(255, g));
            d[o + 2] = Math.max(0, Math.min(255, b));
            d[o + 3] = 255;
        }
    }
    cachedDemoCover = { w: n, h: n, d, accent: [56, 178, 246], id: 'demo' };
    return cachedDemoCover;
}

const COVER_RETRY_DELAYS_MS = [1000, 2500, 5000, 9000];
const FILE_RETRY_DELAYS_MS = [350, 1200, 2500];

class MediaTracker {
    constructor() {
        this.hmiMeta = null;
        this.hmiMainMeta = null; // { l1, l2, l3 }
        this.hmiMainThird = '';
        this.mpMeta = null;
        this.mpPlaying = null; // null until playerState explicitly reports play/pause
        this.mpUpdatedAt = 0;
        this.time = null; // { elapsedSec, totalSec, atMs }
        this.playing = true;
        this.source = '';
        this.activeSourceId = '';
        this.activeMpInstance = '';
        this._sourceList = []; // parsed MediaSourceItem[]
        this._sourceConfirmed = false;
        this._menuById = Object.create(null); // menuEntryId -> { id, name, sid, info }
        this._activeMenuEntryId = '';
        this._mpSwitchSeq = 0;
        this._lastMismatchedMpInstance = '';
        this._watchCtx = null;
        this._watchLog = null;
        this._probeTimer = null;
        this._mismatchProbeTimer = null;
        this._probingMp = false;
        this._probeRunSeq = 0;
        this._lastProbeAt = 0;
        this._probeStepMs = 650;
        this._mismatchDelayMs = 900;
        this.trackKey = '';
        this.trackSinceMs = 0;
        this.cover = null; // { w, h, d, accent, id }
        this.coverRev = 0;
        this.coverCache = []; // [{ key, cover }] (keyed strictly by image byte FNV-1a hash!)
        this._coverUpdatedAt = 0;
        this._coverBytesAt = 0; // stamped IMMEDIATELY when valid bytes arrive (before async decode!)
        this._coverSource = ''; // 'hmi' | 'file' | 'tuner' | ''
        this._coverFileLoaded = '';
        this._coverFileHash = '';
        this._staleFileHash = '';
        this._coverTrackKey = '';
        this._coverAlbum = '';
        this._coverDiag = 'idle';
        this._coverFileDiag = '';
        this._tunerCovers = Object.create(null); // band ('fm'|'sxm') -> { buf, uri, key, stationName }
        this._tunerStationName = '';
        this._tunerSub = null;
        this._sdarsSub = null;
        this._hmiCoverTotal = 0;
        this._hmiCoverNonEmpty = 0;
        this._mpCoverFile = '';
        this._startedAt = 0;
        this._chunkState = null; // { id, totalSize, buf, written, startedAt }
        this._decodeTimer = null;
        this._pendingCoverSource = '';
        this._fileRetryTimer = null;
        this._staleCoverTimer = null;
        this._staleCoverMs = 1200;
        this._coverRefetchTimer = null;
        this._coverRetryDelays = COVER_RETRY_DELAYS_MS;
        this._coverRetryStep = 0;
        this._coverRetryTrack = '';
        this._resubscribedTrack = '';
        this._hmiWatchSeq = 0;
        this._decodeSeq = 0;
        this._hmiSub = null;
        this._srcSub = null;
        this._mpSub = null;

        // Right-wing BC page cycling state (push-only, zero polling)
        this.bcStep = 0;
        this.pageIndex = 0;
        this.bcClicks = 0;
        this.lastBcAt = 0;
        this.lastBcSource = '';
        this._kombiSelBase = null;
        this._kombiBcBase = null;
        this._kombiBcSeen = false;
        this._stalkRest = null;
        this._stalkSeen = false;
        this._stalkBcDown = false;
        this._stalkDownAt = 0;
        this._primaryStalkAt = 0;
        this._turnSignalActive = false;
        this._lastTurnSignalAt = 0;
        this.rawStalk = null;
        this.lastNonRestStalk = null;
        this.rawKombiSel = null;

        this._subs = [];
        this._stopped = false;
    }

    _cacheGet(key) {
        for (let i = 0; i < this.coverCache.length; i++) {
            if (this.coverCache[i].key === key) return this.coverCache[i].cover;
        }
        return null;
    }

    _cachePut(key, cover) {
        this.coverCache.unshift({ key, cover });
        if (this.coverCache.length > 3) this.coverCache.length = 3;
    }

    _activeTrackKey() {
        if (this.hmiMeta && this.hmiMeta.title) return this.hmiMeta.title + '|' + (this.hmiMeta.artist || '');
        if (this.mpMeta && this.mpMeta.title) return this.mpMeta.title + '|' + (this.mpMeta.artist || '');
        return '';
    }

    _activeAlbum() {
        const a = (this.mpMeta && this.mpMeta.album)
            || (this.hmiMeta && this.hmiMeta.album)
            || '';
        return String(a || '').trim().toLowerCase();
    }

    _isSameNonEmptyAlbum() {
        const curAlb = this._activeAlbum();
        return Boolean(curAlb && this._coverAlbum && curAlb === this._coverAlbum);
    }

    _cancelStaleCoverTimer() {
        if (this._staleCoverTimer) {
            clearTimeout(this._staleCoverTimer);
            this._staleCoverTimer = null;
        }
    }

    _scheduleStaleCoverClear() {
        if (this._stopped) return;
        this._cancelStaleCoverTimer();
        const cur = this._activeTrackKey();
        if (!cur || !this.cover) return;
        if (!this._coverTrackKey || this._coverTrackKey === cur) return;
        if (this._isSameNonEmptyAlbum()) return;
        const targetTrack = cur;
        const waitMs = (typeof this._staleCoverMs === 'number' && this._staleCoverMs >= 10) ? this._staleCoverMs : 1200;
        this._staleCoverTimer = setTimeout(() => {
            this._staleCoverTimer = null;
            if (this._stopped || this._activeTrackKey() !== targetTrack) return;
            if (!this.cover || !this._coverTrackKey || this._coverTrackKey === targetTrack) return;
            if (this._isSameNonEmptyAlbum()) return;
            if (this._decodeTimer) return;
            if (this._chunkState && this._chunkState.written > 0 && (Date.now() - this._chunkState.startedAt < 4000)) return;
            if (this._coverFileHash) this._staleFileHash = this._coverFileHash;
            this._clearActiveCover('track:noArt');
        }, waitMs);
        if (this._staleCoverTimer && typeof this._staleCoverTimer.unref === 'function') {
            this._staleCoverTimer.unref();
        }
    }

    _cancelCoverRetry() {
        if (this._coverRefetchTimer) {
            clearTimeout(this._coverRefetchTimer);
            this._coverRefetchTimer = null;
        }
        this._coverRetryStep = 0;
        this._coverRetryTrack = '';
    }

    _cancelFileRetry() {
        if (this._fileRetryTimer) {
            clearTimeout(this._fileRetryTimer);
            this._fileRetryTimer = null;
        }
    }

    _applyCoverBytes(sourceTag, buf, syncDecode, filePath) {
        if (!buf || buf.length < 16 || buf.length > MAX_BYTES) return false;
        const src = (sourceTag === 'file') ? 'file' : (sourceTag === 'tuner' ? 'tuner' : 'hmi');
        const now = Date.now();
        // Stamp immediately so pre-metadata pushes & slow ARM JPEG decodes are never treated as missing!
        this._coverBytesAt = now;
        // Key by FNV-1a byte hash + length so Int64 coverArtId objects or reused IDs NEVER collide!
        const key = fnv1aHex(buf);
        const trackNow = this._activeTrackKey();
        const kb = Math.max(1, Math.round(buf.length / 1024));
        const cached = this._cacheGet(key);
        if (cached) {
            this.cover = cached;
            this.coverRev++;
            this._coverUpdatedAt = now;
            this._coverSource = src;
            this._coverFileLoaded = (src === 'file' && filePath) ? filePath : '';
            this._coverFileHash = (src === 'file') ? key : '';
            this._staleFileHash = '';
            this._coverTrackKey = trackNow;
            this._coverAlbum = this._activeAlbum();
            this._coverDiag = src + ':cache(' + kb + 'KB)';
            this._cancelCoverRetry();
            this._cancelFileRetry();
            this._cancelStaleCoverTimer();
            return true;
        }
        const seq = ++this._decodeSeq;
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        this._pendingCoverSource = src;
        const runDecode = () => {
            this._decodeTimer = null;
            this._pendingCoverSource = '';
            if (this._stopped || seq !== this._decodeSeq) return false;
            const thumb = decodeCoverThumb(buf, COVER_SIDE);
            if (!thumb) {
                const dim = imageSize(buf);
                const info = dim ? (dim.kind + ' ' + dim.w + 'x' + dim.h) : ('hdr=' + buf.slice(0, 4).toString('hex'));
                this._coverDiag = src + ':decFail(' + info + ',' + kb + 'KB)';
                return false;
            }
            thumb.id = key;
            this._cachePut(key, thumb);
            this.cover = thumb;
            this.coverRev++;
            this._coverUpdatedAt = Date.now();
            this._coverBytesAt = this._coverUpdatedAt;
            this._coverSource = src;
            this._coverFileLoaded = (src === 'file' && filePath) ? filePath : '';
            this._coverFileHash = (src === 'file') ? key : '';
            this._staleFileHash = '';
            this._coverTrackKey = this._activeTrackKey() || trackNow;
            this._coverAlbum = this._activeAlbum();
            this._coverDiag = src + ':ok(' + kb + 'KB)';
            this._cancelCoverRetry();
            this._cancelFileRetry();
            this._cancelStaleCoverTimer();
            return true;
        };
        if (syncDecode) return runDecode();
        this._decodeTimer = setTimeout(runDecode, 60);
        if (this._decodeTimer && typeof this._decodeTimer.unref === 'function') this._decodeTimer.unref();
        return true;
    }

    _needsCoverRecovery() {
        const cur = this._activeTrackKey();
        if (!cur) return false;
        // If valid bytes are currently decoding or arrived within the last 1.8s, do not trigger recovery
        if (this._decodeTimer) return false;
        if (this._chunkState && this._chunkState.written > 0 && (Date.now() - this._chunkState.startedAt < 4000)) return false;
        if (!this.cover) return true;
        if (this._coverBytesAt > 0 && (Date.now() - this._coverBytesAt < 1800)) return false;
        if (this._coverTrackKey && this._coverTrackKey !== cur) return true;
        return false;
    }

    _scheduleCoverRefetch(resetSchedule) {
        if (this._stopped) return;
        const cur = this._activeTrackKey();
        if (!cur || !this._needsCoverRecovery()) {
            this._cancelCoverRetry();
            return;
        }
        if (resetSchedule || this._coverRetryTrack !== cur) {
            if (this._coverRefetchTimer) {
                clearTimeout(this._coverRefetchTimer);
                this._coverRefetchTimer = null;
            }
            this._coverRetryTrack = cur;
            this._coverRetryStep = 0;
        } else if (this._coverRefetchTimer) {
            return;
        }
        if (this._coverRetryStep >= this._coverRetryDelays.length) return;
        const delay = this._coverRetryDelays[this._coverRetryStep];
        const stepTrack = cur;
        this._coverRefetchTimer = setTimeout(() => {
            this._coverRefetchTimer = null;
            if (this._stopped || this._activeTrackKey() !== stepTrack) return;
            if (!this._needsCoverRecovery()) {
                this._cancelCoverRetry();
                return;
            }
            // Wait if neither HmiMediaState nor MediaPlayer proxy has finished cold-boot setup yet
            const hasAnyProxy = Boolean((this._hmiSub && this._hmiSub.proxy) || (this._mpSub && this._mpSub.proxy));
            if (!hasAnyProxy) {
                this._scheduleCoverRefetch(false);
                return;
            }
            this._coverRetryStep++;
            this._queryCoverArtNow();
            // Cold-boot / missing-cover self-heal: once per track, if initial getValue polls returned
            // empty (common when BMW MGU only pushes coverArt on fresh subscribe or after boot settles),
            // silently re-subscribe HmiMediaState + MediaPlayer without clearing visible metadata.
            if (this._coverRetryStep === 2 && !this.cover && this._needsCoverRecovery() && this._resubscribedTrack !== stepTrack) {
                this._resubscribeForMissingCover(stepTrack);
            }
            if (this._coverRetryStep < this._coverRetryDelays.length && this._needsCoverRecovery()) {
                this._scheduleCoverRefetch(false);
            }
        }, delay);
        if (this._coverRefetchTimer && typeof this._coverRefetchTimer.unref === 'function') {
            this._coverRefetchTimer.unref();
        }
    }

    _queryCoverArtNow() {
        if (this._stopped) return;
        const fileCandidate = this._mpCoverFile || (this.mpMeta && this.mpMeta.coverFile) || '';
        if (fileCandidate && (!this.cover || this._coverFileLoaded !== fileCandidate)) {
            this._loadCoverFile(fileCandidate, 0);
        }
        const mpx = this._mpSub && this._mpSub.proxy;
        if (mpx && typeof mpx.getValue === 'function') {
            const mpInst = this.activeMpInstance;
            setImmediate(() => {
                if (this._stopped) return;
                mpx.getValue('currentItemMetadata', 3000).then((v) => {
                    if (!this._stopped && v) {
                        if (!this.mpMeta && mpInst === this.activeMpInstance) {
                            this.feedMediaPlayerMetadata(v, Date.now(), mpInst);
                            return;
                        }
                        const parsed = parseMediaPlayerMetadata(v);
                        if (parsed && parsed.coverFile) {
                            const clean = normCoverPath(parsed.coverFile);
                            if (clean) {
                                this._mpCoverFile = clean;
                                if (this._needsCoverRecovery() || !this.cover) {
                                    this._loadCoverFile(clean, 0);
                                }
                            }
                        }
                    }
                }).catch(() => {});
            });
        }
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            setImmediate(() => {
                if (this._stopped) return;
                px.getValue('coverArt', 4000).then((v) => {
                    // CRITICAL: poll responses must NEVER wipe valid cover art or abort chunks!
                    if (!this._stopped && v) this.feedHmiCoverArt(v, false, { fromPoll: true });
                }).catch(() => {});
            });
        }
    }

    refresh() {
        if (this._stopped) return;
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            px.getValue('menu', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiMenu(v);
            }).catch(() => {});
            px.getValue('playerMetadata', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiMetadata(v, Date.now());
            }).catch(() => {});
            px.getValue('mainMenuMetadata', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiMainMenuMetadata(v);
            }).catch(() => {});
            px.getValue('coverArt', 4000).then((v) => {
                if (!this._stopped && v) this.feedHmiCoverArt(v, false, { fromPoll: true });
            }).catch(() => {});
        }
        const spx = this._srcSub && this._srcSub.proxy;
        if (spx && typeof spx.getValue === 'function') {
            spx.getValue('sources', 2500).then((v) => {
                if (!this._stopped && v) this.feedMediaSources(v);
            }).catch(() => {});
            spx.getValue('activeSourceId', 2500).then((v) => {
                if (!this._stopped && v) this.feedActiveSourceId(v);
            }).catch(() => {});
        }
        const mpx = this._mpSub && this._mpSub.proxy;
        if (mpx && typeof mpx.getValue === 'function') {
            mpx.getValue('currentItemMetadata', 3000).then((v) => {
                if (!this._stopped && v) this.feedMediaPlayerMetadata(v, Date.now());
            }).catch(() => {});
        }
        const tpx = this._tunerSub && this._tunerSub.proxy;
        if (tpx && typeof tpx.getValue === 'function') {
            tpx.getValue('currentStationFmDabAm', 2500).then((v) => {
                if (!this._stopped && v) this.feedTunerStation(v, false, 'fm');
            }).catch(() => {});
        }
        const sxpx = this._sdarsSub && this._sdarsSub.proxy;
        if (sxpx && typeof sxpx.getValue === 'function') {
            sxpx.getValue('currentStationSdars', 2500).then((v) => {
                if (!this._stopped && v) this.feedTunerStation(v, false, 'sxm');
            }).catch(() => {});
        }
    }

    _clearActiveCover(diagTag) {
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        this._pendingCoverSource = '';
        this._chunkState = null;
        this._cancelFileRetry();
        this._cancelStaleCoverTimer();
        if (this.cover) {
            this.cover = null;
            this.coverRev++;
        }
        this._coverUpdatedAt = 0;
        this._coverBytesAt = 0;
        this._coverSource = '';
        this._coverFileLoaded = '';
        this._coverFileHash = '';
        this._coverTrackKey = '';
        this._coverAlbum = '';
        if (diagTag) this._coverDiag = diagTag;
    }

    _mpMatchesHmi(mp, hmi) {
        if (!mp || !hmi) return false;
        if (mp.title && (mp.title === hmi.title || mp.title === hmi.artist)) return true;
        if (mp.artist && (mp.artist === hmi.title || mp.artist === hmi.artist)) return true;
        if (mp.album && (mp.album === hmi.title || mp.album === hmi.artist || mp.album === hmi.album)) return true;
        return false;
    }

    _loadCoverFile(filePath, attempt, expectChange) {
        const cleanPath = normCoverPath(filePath);
        if (!cleanPath || cleanPath.length > 360) return;
        const tryIdx = typeof attempt === 'number' ? attempt : 0;
        const wantChange = Boolean(expectChange);
        const prevHash = wantChange ? (this._coverFileHash || this._staleFileHash) : this._staleFileHash;
        this._mpCoverFile = cleanPath;
        this._cancelFileRetry();
        // Do NOT bump _decodeSeq before fs.readFile succeeds, or a failing/missing temp file
        // will cancel an in-flight SOME/IP HmiMediaState.coverArt decode!
        fs.stat(cleanPath, (err, st) => {
            if (this._stopped || this._mpCoverFile !== cleanPath) return;
            if (err || !st || !st.isFile() || st.size < 16 || st.size > MAX_BYTES) {
                this._coverFileDiag = err
                    ? ('file:' + (err.code || 'err'))
                    : (!st || !st.isFile() ? 'file:notfile' : (st.size < 16 ? 'file:tiny' : 'file:tooBig'));
                // CarPlay / BT / USB sometimes write COVER_FILE slightly after currentItemMetadata arrives
                if (tryIdx < FILE_RETRY_DELAYS_MS.length && (!this.cover || this._needsCoverRecovery() || wantChange)) {
                    this._fileRetryTimer = setTimeout(() => {
                        this._fileRetryTimer = null;
                        if (!this._stopped && this._mpCoverFile === cleanPath && (!this.cover || this._needsCoverRecovery() || wantChange)) {
                            this._loadCoverFile(cleanPath, tryIdx + 1, wantChange);
                        }
                    }, FILE_RETRY_DELAYS_MS[tryIdx]);
                    if (this._fileRetryTimer && typeof this._fileRetryTimer.unref === 'function') {
                        this._fileRetryTimer.unref();
                    }
                } else {
                    const cur = this._activeTrackKey();
                    if (this.cover && this._coverTrackKey && cur && this._coverTrackKey !== cur && !this._isSameNonEmptyAlbum()) {
                        this._clearActiveCover('file:missing');
                    }
                }
                return;
            }
            fs.readFile(cleanPath, (err2, buf) => {
                if (this._stopped || this._mpCoverFile !== cleanPath) return;
                if (err2 || !buf || buf.length < 16) {
                    this._coverFileDiag = 'file:' + (err2 ? (err2.code || 'readErr') : 'empty');
                    return;
                }
                // USB/BT/CarPlay often reuse the SAME COVER_FILE path on track switch;
                // if bytes still match the previous track's hash, re-check briefly until flushed,
                // and if still unchanged on a different album once retries finish, clear stale art!
                const nextHash = fnv1aHex(buf);
                if (prevHash && nextHash === prevHash) {
                    if (wantChange && tryIdx < FILE_RETRY_DELAYS_MS.length) {
                        this._fileRetryTimer = setTimeout(() => {
                            this._fileRetryTimer = null;
                            if (!this._stopped && this._mpCoverFile === cleanPath) {
                                this._loadCoverFile(cleanPath, tryIdx + 1, true);
                            }
                        }, FILE_RETRY_DELAYS_MS[tryIdx]);
                        if (this._fileRetryTimer && typeof this._fileRetryTimer.unref === 'function') {
                            this._fileRetryTimer.unref();
                        }
                        return;
                    }
                    if (!this._isSameNonEmptyAlbum()) {
                        this._staleFileHash = prevHash;
                        this._coverFileDiag = 'file:stale';
                        const cur = this._activeTrackKey();
                        if (this.cover && this._coverTrackKey && cur && this._coverTrackKey !== cur) {
                            this._clearActiveCover('file:stale');
                        }
                        return;
                    }
                }
                // Never cancel an in-flight HMI SOME/IP decode; never overwrite fresh HMI bytes for the same track
                if (this._decodeTimer && this._pendingCoverSource === 'hmi') return;
                const cur = this._activeTrackKey();
                if (this._coverSource === 'hmi' && this.cover && this._coverBytesAt > 0 &&
                    (Date.now() - this._coverBytesAt < 2000) && (!cur || !this._coverTrackKey || this._coverTrackKey === cur)) {
                    return;
                }
                this._coverFileDiag = 'file:read(' + Math.max(1, Math.round(buf.length / 1024)) + 'KB)';
                this._applyCoverBytes('file', buf, true, cleanPath);
            });
        });
    }

    feedMediaSources(v) {
        const list = Array.isArray(v) ? v : (isObj(v) && Array.isArray(v.sources) ? v.sources : null);
        if (!list) return;
        const parsed = [];
        for (let i = 0; i < list.length; i++) {
            const it = parseMediaSourceItem(list[i]);
            if (it) parsed.push(it);
        }
        this._sourceList = parsed;
        this._syncActiveMediaSource();
    }

    feedActiveSourceId(v) {
        let sid = '';
        if (typeof v === 'string') sid = v;
        else if (isObj(v)) sid = typeof v.activeSourceId === 'string' ? v.activeSourceId : (typeof v.value === 'string' ? v.value : '');
        sid = sid.replace(/\0/g, '').trim();
        if (!sid) return;
        const prev = this.activeSourceId;
        this.activeSourceId = sid;
        this._sourceConfirmed = true;
        if (prev && prev !== sid) {
            // Active source switched (e.g. CarPlay -> Bluetooth / USB / Radio): never keep stale cover, mpMeta, or PAUSED state!
            this.mpMeta = null;
            this.mpPlaying = null;
            this.playing = true;
            this._mpCoverFile = '';
            this._coverFileDiag = '';
            this.time = null;
            this._clearActiveCover('src:switch');
            this._cancelCoverRetry();
        }
        this._syncActiveMediaSource();
    }

    _syncActiveMediaSource() {
        if (!this.activeSourceId || !this._sourceList.length) return false;
        let activeItem = null;
        for (let i = 0; i < this._sourceList.length; i++) {
            if (this._sourceList[i].sourceId === this.activeSourceId) {
                activeItem = this._sourceList[i];
                break;
            }
        }
        if (!activeItem) return false;
        if (activeItem.label) this.source = activeItem.label;
        const targetInst = (activeItem.isMediaPlayer && activeItem.instanceId) ? activeItem.instanceId : '';
        if (targetInst !== this.activeMpInstance) {
            this._switchMediaPlayer(targetInst);
        }
        if (activeItem.isMediaPlayer) {
            if (this._coverSource === 'tuner') this._clearActiveCover('src:switch');
        } else {
            this._applyCachedTunerCover(false);
        }
        return true;
    }

    feedHmiMenu(v) {
        if (!isObj(v)) return;
        const sinkRaw = unwrapEnum(v.sink);
        if (sinkRaw === 1 || sinkRaw === 2 || sinkRaw === 'FOND_LEFT' || sinkRaw === 'FOND_RIGHT') return;
        const list = Array.isArray(v.menuEntries) ? v.menuEntries : null;
        if (list) {
            const map = Object.create(null);
            for (let i = 0; i < list.length; i++) {
                const it = list[i];
                if (!isObj(it)) continue;
                const id = normId(it.id);
                if (!id) continue;
                const name = typeof it.name === 'string' ? it.name.replace(/\0/g, '').trim() : '';
                const sid = typeof it.sid === 'string' ? it.sid.replace(/\0/g, '').trim() : '';
                const ikRaw = unwrapEnum(it.iconKind);
                const ikKey = typeof ikRaw === 'string' ? ikRaw.toUpperCase().trim() : ikRaw;
                const info = MENU_ICON_KINDS[ikKey] || null;
                map[id] = { id, name, sid, info };
            }
            this._menuById = map;
        }
        const selId = normId(v.selectedEntryId);
        if (selId) {
            this._onMenuEntryChange(selId, false);
        } else if (this._activeMenuEntryId && this._menuById[this._activeMenuEntryId]) {
            this._onMenuEntryChange(this._activeMenuEntryId, true);
        }
    }

    _onMenuEntryChange(entryId, recheckOnly) {
        if (!entryId) return;
        const prev = this._activeMenuEntryId;
        const changed = Boolean(prev && prev !== entryId);
        this._activeMenuEntryId = entryId;
        if (changed) {
            // Active HMI source switched (e.g. CarPlay -> Bluetooth / USB / Radio): clear stale player & PAUSED state immediately!
            this.mpMeta = null;
            this.mpPlaying = null;
            this.playing = true;
            this._mpCoverFile = '';
            this._coverFileDiag = '';
            this.time = null;
            this._lastProbeAt = 0;
            this._sourceConfirmed = false;
            if (this._coverSource === 'file') {
                this._clearActiveCover('src:switch');
            }
            this._cancelCoverRetry();
        }
        const entry = this._menuById[entryId];
        if (!entry) {
            if (changed) this._scheduleMismatchProbe(true);
            return;
        }
        // 1. If MediaSource already knows this sid -> route directly to its exact instanceId
        if (entry.sid && this._sourceList.length) {
            for (let i = 0; i < this._sourceList.length; i++) {
                if (this._sourceList[i].sourceId === entry.sid) {
                    this.activeSourceId = entry.sid;
                    this._sourceConfirmed = true;
                    this._syncActiveMediaSource();
                    return;
                }
            }
        }
        const info = entry.info;
        const lbl = (info && info.label) || cleanMediaText(entry.name || '', 24);
        if (lbl) this.source = lbl;
        if (!info || info.isPlayer === null) {
            if (changed) this._scheduleMismatchProbe(true);
            return;
        }
        if (info.isPlayer === false) {
            if (this.activeMpInstance) this._switchMediaPlayer('');
            this._applyCachedTunerCover(false);
            return;
        }
        if (this._coverSource === 'tuner') {
            this._clearActiveCover('src:switch');
        }
        const insts = info.instances || [];
        if (insts.length === 1) {
            if (this.activeMpInstance !== insts[0] || !this._mpSub) {
                this._switchMediaPlayer(insts[0]);
            }
            return;
        }
        if (insts.length > 1) {
            const alreadyInGroup = insts.indexOf(this.activeMpInstance) >= 0 && Boolean(this._mpSub);
            if (!alreadyInGroup || changed) {
                if (this.activeMpInstance && insts.indexOf(this.activeMpInstance) < 0) {
                    this._switchMediaPlayer('');
                }
                if (!recheckOnly || !alreadyInGroup) {
                    this._probeFallbackMediaPlayers(insts, true);
                }
            }
        }
    }

    _activeTunerBand() {
        const entry = this._activeMenuEntryId ? this._menuById[this._activeMenuEntryId] : null;
        const ik = entry && entry.info ? entry.info.key : '';
        if (ik === 'SDARS') return 'sxm';
        if (ik === 'FM' || ik === 'AM' || ik === 'RADIO' || ik === 'TRF' || ik === 'PRESETS') return 'fm';
        if (this.activeSourceId && this._sourceList.length) {
            for (let i = 0; i < this._sourceList.length; i++) {
                const it = this._sourceList[i];
                if (it.sourceId === this.activeSourceId) {
                    const pt = String(it.playerType || '');
                    if (/^TUNER_SXM/.test(pt)) return 'sxm';
                    if (/^TUNER_(FM|AM|RADIO|TRF|PRESETS)/.test(pt)) return 'fm';
                    if (it.isMediaPlayer) return '';
                }
            }
        }
        const src = String(this.source || '');
        if (/^SiriusXM$/i.test(src)) return 'sxm';
        if (/^(FM Radio|AM Radio|Radio)$/i.test(src)) return 'fm';
        return '';
    }

    _isTunerSource(band) {
        const activeBand = this._activeTunerBand();
        if (activeBand) {
            return !band || activeBand === band;
        }
        if (this.mpPlaying === true || this.activeMpInstance) return false;
        const slot = band ? this._tunerCovers[band] : null;
        const stName = (slot && slot.stationName) || this._tunerStationName;
        if (stName && this.hmiMeta) {
            const t = (this.hmiMeta.title || '').toLowerCase();
            const a = (this.hmiMeta.artist || '').toLowerCase();
            const st = stName.toLowerCase();
            if (st && (t.indexOf(st) >= 0 || a.indexOf(st) >= 0 || (t.length >= 3 && st.indexOf(t) >= 0))) return true;
        }
        return false;
    }

    _applyCachedTunerCover(syncDecode) {
        if (this.mpPlaying === true) return false;
        const band = this._activeTunerBand();
        if (!band) return false;
        const slot = this._tunerCovers[band];
        if (!slot) return false;
        if (slot.buf && slot.buf.length >= 16) {
            return this._applyCoverBytes('tuner', slot.buf, Boolean(syncDecode));
        }
        if (slot.uri) {
            this._loadCoverFile(slot.uri, Boolean(syncDecode));
            return true;
        }
        return false;
    }

    feedTunerStation(v, syncDecode, bandArg) {
        if (!isObj(v)) return false;
        const band = bandArg === 'sxm' ? 'sxm' : 'fm';
        const pickStr = (obj, keys) => {
            if (!isObj(obj)) return '';
            for (let i = 0; i < keys.length; i++) {
                const val = obj[keys[i]];
                if (typeof val === 'string' && val.replace(/\0/g, '').trim()) {
                    return val.replace(/\0/g, '').trim();
                }
            }
            return '';
        };
        const entry = isObj(v.stationListEntry) ? v.stationListEntry : v;
        const stName = pickStr(entry, ['stationLongName', 'stationShortName', 'stationName', 'name']);
        if (stName) this._tunerStationName = stName;

        // Priority: live song album art > HD/DAB slideshow > station logo icon
        const picCandidates = [
            entry.albumCoverPicture,
            v.albumCoverPicture,
            v.pictureSlideShow,
            entry.pictureSlideShow,
            entry.stationIconPicture,
            v.stationIconPicture,
            entry.stationLogo,
            v.stationLogo,
        ];
        let buf = null;
        let uriStr = '';
        for (let i = 0; i < picCandidates.length; i++) {
            const c = picCandidates[i];
            if (!c) continue;
            if (isObj(c)) {
                const b = toBytesBuffer(c.data || c.bytes || c.image || c.imageData || c.picture || c.coverArt);
                if (b && b.length >= 16) { buf = b; break; }
                const u = pickStr(c, ['filePath', 'uri', 'path', 'url']);
                if (u && /^(?:file:\/\/(?:localhost)?)?\//i.test(u)) { uriStr = u; break; }
            } else {
                const b = toBytesBuffer(c);
                if (b && b.length >= 16) { buf = b; break; }
                if (typeof c === 'string' && /^(?:file:\/\/(?:localhost)?)?\//i.test(c.trim())) {
                    uriStr = c.trim();
                    break;
                }
            }
        }

        const canApply = this.mpPlaying !== true && (this._isTunerSource(band) || (!this.cover && !this.activeMpInstance));
        if (buf && buf.length <= MAX_BYTES) {
            const key = fnv1aHex(buf);
            this._tunerCovers[band] = { buf, uri: '', key, stationName: stName || '' };
            if (canApply) {
                if (!this.source || this.source === 'HMI') {
                    this.source = band === 'sxm' ? 'SiriusXM' : 'FM Radio';
                }
                return this._applyCoverBytes('tuner', buf, Boolean(syncDecode));
            }
            return true;
        }
        if (uriStr) {
            this._tunerCovers[band] = { buf: null, uri: uriStr, key: uriStr, stationName: stName || '' };
            if (canApply) {
                if (!this.source || this.source === 'HMI') {
                    this.source = band === 'sxm' ? 'SiriusXM' : 'FM Radio';
                }
                this._loadCoverFile(uriStr, Boolean(syncDecode));
                return true;
            }
            return true;
        }
        // Station changed and carries no logo/art: clear stale logo from previous station if tuner is active
        if (stName && this._tunerCovers[band] && this._tunerCovers[band].stationName &&
            this._tunerCovers[band].stationName !== stName) {
            this._tunerCovers[band] = { buf: null, uri: '', key: '', stationName: stName };
            if (this._coverSource === 'tuner' && this._isTunerSource(band)) {
                this._clearActiveCover('tuner:noArt');
            }
        }
        return false;
    }

    _shutdownMpSub() {
        const old = this._mpSub;
        this._mpSub = null;
        if (old) {
            try {
                if (typeof old.stop === 'function') old.stop();
                else if (typeof old.shutdown === 'function') old.shutdown();
            } catch (e) { /* ignore */ }
        }
    }

    _switchMediaPlayer(instName) {
        const nextInst = typeof instName === 'string' ? instName.trim() : '';
        if (nextInst === this.activeMpInstance && (nextInst === '' || this._mpSub)) {
            if (nextInst && this._mpSub && this._mpSub.proxy && typeof this._mpSub.proxy.getValue === 'function') {
                const reSeq = this._mpSwitchSeq;
                Promise.resolve(this._mpSub.proxy.getValue('playerState', 2000)).then((st) => {
                    if (!this._stopped && reSeq === this._mpSwitchSeq && this.activeMpInstance === nextInst && st !== null && st !== undefined) {
                        this.feedMediaPlayerState(st, Date.now(), nextInst);
                    }
                }).catch(() => {});
            }
            return;
        }
        const seq = ++this._mpSwitchSeq;
        this._shutdownMpSub();
        this.activeMpInstance = nextInst;
        if (nextInst) this._lastMismatchedMpInstance = '';
        this.mpMeta = null;
        this.mpPlaying = null;
        this.playing = true;
        this._mpCoverFile = '';
        this._coverFileDiag = '';
        if (this._coverSource === 'file') {
            this._clearActiveCover('src:switch');
        }
        if (!nextInst || this._stopped || !this._watchCtx || !this._watchCtx.signals || typeof this._watchCtx.signals.watch !== 'function') {
            return;
        }
        const label = friendlySourceLabel(nextInst, '', 'MEDIA_PLAYER');
        if (label) this.source = label;
        try {
            const p = this._watchCtx.signals.watch(
                'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
                nextInst,
                {
                    currentItemMetadata: (v) => {
                        if (seq === this._mpSwitchSeq) this.feedMediaPlayerMetadata(v, Date.now(), nextInst);
                    },
                    currentItemTime: (v) => {
                        if (seq === this._mpSwitchSeq) this.feedMediaPlayerTime(v, Date.now());
                    },
                    playerState: (v) => {
                        if (seq === this._mpSwitchSeq) this.feedMediaPlayerState(v, Date.now(), nextInst);
                    },
                },
                this._watchLog
            );
            const onReady = (r) => {
                if (!r) return;
                if (this._stopped || seq !== this._mpSwitchSeq) {
                    try {
                        if (typeof r.stop === 'function') r.stop();
                        else if (typeof r.shutdown === 'function') r.shutdown();
                    } catch (e) { /* ignore */ }
                    return;
                }
                this._mpSub = r;
                if (r.proxy && typeof r.proxy.getValue === 'function') {
                    if (!this.mpMeta || !this.cover) {
                        Promise.resolve(r.proxy.getValue('currentItemMetadata', 3000)).then((v) => {
                            if (!this._stopped && seq === this._mpSwitchSeq && this.activeMpInstance === nextInst && v) {
                                this.feedMediaPlayerMetadata(v, Date.now(), nextInst);
                            }
                        }).catch(() => {});
                    }
                    if (this.mpPlaying === null) {
                        Promise.resolve(r.proxy.getValue('playerState', 2000)).then((st) => {
                            if (!this._stopped && seq === this._mpSwitchSeq && this.activeMpInstance === nextInst && st !== null && st !== undefined) {
                                this.feedMediaPlayerState(st, Date.now(), nextInst);
                            }
                        }).catch(() => {});
                    }
                }
                if (this._needsCoverRecovery()) {
                    this._scheduleCoverRefetch(true);
                }
            };
            if (p && typeof p.then === 'function') {
                p.then(onReady).catch(() => {});
            } else if (p) {
                onReady(p);
            }
        } catch (e) { /* optional */ }
    }

    _cancelMismatchProbe() {
        if (this._mismatchProbeTimer) {
            clearTimeout(this._mismatchProbeTimer);
            this._mismatchProbeTimer = null;
        }
    }

    _scheduleMismatchProbe(forceNow) {
        if (this._stopped) return;
        this._cancelMismatchProbe();
        const delay = forceNow ? 120 : (this._mismatchDelayMs || 900);
        this._mismatchProbeTimer = setTimeout(() => {
            this._mismatchProbeTimer = null;
            if (this._stopped || !this.hmiMeta) return;
            // If current MediaPlayer already caught up and matches HMI (with art or recent metadata), do nothing
            if (this.mpMeta && this._mpMatchesHmi(this.mpMeta, this.hmiMeta) &&
                (this.cover || (Date.now() - this.mpUpdatedAt < 3000))) {
                return;
            }
            // Cold-boot guard: if activeMpInstance is still queued in SOME/IP setup (!this._mpSub),
            // do NOT tear it down or exclude it — give it a moment to finish connecting first!
            if (this.activeMpInstance && !this._mpSub && !forceNow && this._startedAt > 0 && (Date.now() - this._startedAt < 10000)) {
                this._scheduleMismatchProbe(false);
                return;
            }
            const mpHasWrongTrack = Boolean(this.mpMeta && !this._mpMatchesHmi(this.mpMeta, this.hmiMeta));
            // Clear stale source label ONLY when active MediaPlayer actually disagrees with live HMI track
            const curLbl = friendlySourceLabel(this.activeMpInstance, '', 'MEDIA_PLAYER');
            if (curLbl && this.source === curLbl && mpHasWrongTrack) {
                const entry = this._activeMenuEntryId ? this._menuById[this._activeMenuEntryId] : null;
                this.source = (entry && entry.info && entry.info.label) || 'HMI';
            }
            const pref = [];
            const entry = this._activeMenuEntryId ? this._menuById[this._activeMenuEntryId] : null;
            if (entry && entry.info && Array.isArray(entry.info.instances)) {
                for (let i = 0; i < entry.info.instances.length; i++) pref.push(entry.info.instances[i]);
            }
            // Only demote an instance that explicitly reported a DIFFERENT track (never kill & exclude
            // a cold-boot instance like CarPlayMedia simply because its first metadata hasn't arrived yet!)
            const staleInst = mpHasWrongTrack ? (this.activeMpInstance || this._lastMismatchedMpInstance) : this._lastMismatchedMpInstance;
            if (this.activeMpInstance && mpHasWrongTrack) {
                this._lastMismatchedMpInstance = this.activeMpInstance;
                this._switchMediaPlayer('');
            }
            if (this.activeMpInstance && !mpHasWrongTrack && pref.indexOf(this.activeMpInstance) < 0) {
                pref.push(this.activeMpInstance);
            }
            for (let i = 0; i < FALLBACK_MP_INSTANCES.length; i++) {
                const inst = FALLBACK_MP_INSTANCES[i];
                if (inst !== staleInst && pref.indexOf(inst) < 0) pref.push(inst);
            }
            if (staleInst && pref.indexOf(staleInst) < 0) pref.push(staleInst);
            this._probeFallbackMediaPlayers(pref, Boolean(forceNow));
        }, delay);
        if (this._mismatchProbeTimer && typeof this._mismatchProbeTimer.unref === 'function') {
            this._mismatchProbeTimer.unref();
        }
    }

    _probeFallbackMediaPlayers(preferredInsts, forceRun) {
        if (this._stopped) return;
        if (!this._watchCtx || !this._watchCtx.signals || typeof this._watchCtx.signals.watch !== 'function') return;
        const now = Date.now();
        if (!forceRun && this._sourceConfirmed && this.mpMeta && this._mpMatchesHmi(this.mpMeta, this.hmiMeta) && this.cover) return;
        if (this._probingMp && !forceRun) return;
        if (!forceRun && this._lastProbeAt > 0 && (now - this._lastProbeAt) < 4000) return;

        const list = [];
        if (Array.isArray(preferredInsts)) {
            for (let i = 0; i < preferredInsts.length; i++) {
                if (preferredInsts[i] && list.indexOf(preferredInsts[i]) < 0) list.push(preferredInsts[i]);
            }
        }
        for (let i = 0; i < FALLBACK_MP_INSTANCES.length; i++) {
            const inst = FALLBACK_MP_INSTANCES[i];
            if (list.indexOf(inst) < 0) list.push(inst);
        }
        if (!list.length) return;

        const runSeq = ++this._probeRunSeq;
        this._probingMp = true;
        this._lastProbeAt = now;
        let idx = 0;
        const stepMs = this._probeStepMs || 650;

        const tryNext = () => {
            if (this._stopped || runSeq !== this._probeRunSeq) return;
            if (idx >= list.length) {
                this._probingMp = false;
                return;
            }
            const inst = list[idx++];
            let settled = false;
            let matchedWon = false;
            let probeSub = null;
            let timer = null;
            let pendingState = null;
            let pendingTime = null;

            const closeSub = (s) => {
                if (!s) return;
                try {
                    if (typeof s.stop === 'function') s.stop();
                    else if (typeof s.shutdown === 'function') s.shutdown();
                } catch (e) { /* ignore */ }
            };

            const finish = (matched) => {
                if (settled) return;
                settled = true;
                if (timer) { clearTimeout(timer); timer = null; }
                if (matched && !this._stopped && runSeq === this._probeRunSeq) {
                    matchedWon = true;
                    this._probingMp = false;
                    this._mpSwitchSeq++;
                    this._shutdownMpSub();
                    this.activeMpInstance = inst;
                    this._lastMismatchedMpInstance = '';
                    this.mpPlaying = null;
                    this.playing = true;
                    if (probeSub) this._mpSub = probeSub;
                    const lbl = friendlySourceLabel(inst, '', 'MEDIA_PLAYER');
                    if (lbl) this.source = lbl;
                    if (pendingTime !== null) this.feedMediaPlayerTime(pendingTime, Date.now());
                    if (pendingState !== null) this.feedMediaPlayerState(pendingState, Date.now(), inst);
                    return;
                }
                closeSub(probeSub);
                probeSub = null;
                if (!this._stopped && runSeq === this._probeRunSeq) tryNext();
            };

            try {
                const p = this._watchCtx.signals.watch(
                    'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
                    inst,
                    {
                        currentItemMetadata: (v) => {
                            if (this._stopped) return;
                            if (matchedWon) {
                                if (this.activeMpInstance === inst) this.feedMediaPlayerMetadata(v, Date.now(), inst);
                                return;
                            }
                            if (settled || runSeq !== this._probeRunSeq) return;
                            const parsed = parseMediaPlayerMetadata(v);
                            if (!parsed) return;
                            const hasHmi = Boolean(this.hmiMeta && (this.hmiMeta.title || this.hmiMeta.artist));
                            const matches = !hasHmi || this._mpMatchesHmi(parsed, this.hmiMeta);
                            if (matches) {
                                finish(true);
                                this.feedMediaPlayerMetadata(v, Date.now(), inst);
                            }
                        },
                        currentItemTime: (v) => {
                            if (this._stopped) return;
                            if (matchedWon && this.activeMpInstance === inst) {
                                this.feedMediaPlayerTime(v, Date.now());
                            } else if (!settled && runSeq === this._probeRunSeq) {
                                pendingTime = v;
                            }
                        },
                        playerState: (v) => {
                            if (this._stopped) return;
                            if (matchedWon && this.activeMpInstance === inst) {
                                this.feedMediaPlayerState(v, Date.now(), inst);
                            } else if (!settled && runSeq === this._probeRunSeq) {
                                pendingState = v;
                            }
                        },
                    },
                    this._watchLog
                );
                Promise.resolve(p).then((r) => {
                    probeSub = r;
                    if (this._stopped) { closeSub(r); return; }
                    if (matchedWon) {
                        if (this.activeMpInstance === inst && !this._mpSub) {
                            this._mpSub = r;
                        } else if (this._mpSub !== r) {
                            closeSub(r);
                        }
                        return;
                    }
                    if (settled || runSeq !== this._probeRunSeq) { closeSub(r); return; }
                    if (!r || r.error) { finish(false); return; }
                    timer = setTimeout(() => { timer = null; finish(false); }, stepMs);
                    if (timer && typeof timer.unref === 'function') timer.unref();
                }).catch(() => finish(false));
            } catch (e) { finish(false); }
        };
        tryNext();
    }

    feedHmiMainMenuMetadata(v) {
        if (!isObj(v)) return;
        const l1 = typeof v.firstLineText === 'string' ? cleanMediaText(v.firstLineText.replace(/\0/g, '').trim(), 160) : '';
        const l2 = typeof v.secondLineText === 'string' ? cleanMediaText(v.secondLineText.replace(/\0/g, '').trim(), 160) : '';
        const l3 = typeof v.thirdLineText === 'string' ? cleanMediaText(v.thirdLineText.replace(/\0/g, '').trim(), 160) : '';
        this.hmiMainMeta = (l1 || l2 || l3) ? { l1, l2, l3 } : null;
        if (l3 && l3 !== l1 && l3 !== l2) {
            this.hmiMainThird = l3;
        } else if (!l3) {
            this.hmiMainThird = '';
        }
    }

    feedHmiMetadata(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseHmiPlayerMetadata(v);
        if (!parsed) return;
        if (parsed.empty) {
            this.hmiMeta = null;
            if (!this._activeTrackKey()) this._cancelCoverRetry();
            return;
        }
        if (parsed.menuEntryId && parsed.menuEntryId !== this._activeMenuEntryId) {
            this._onMenuEntryChange(parsed.menuEntryId, false);
        }
        const prevKey = this.hmiMeta ? (this.hmiMeta.title + '|' + this.hmiMeta.artist) : '';
        const nextKey = parsed.title + '|' + parsed.artist;
        this.hmiMeta = parsed;
        if (!this.source) this.source = 'HMI';
        const wallNow = Date.now();
        // Drop stale MediaPlayer metadata, subscription & cover when HMI switched to a different source/track (e.g. CarPlay -> Bluetooth)
        const mpMatches = this._mpMatchesHmi(this.mpMeta, parsed);
        if (this.mpMeta && !mpMatches && (this.mpPlaying === false || (prevKey && prevKey !== nextKey && (wallNow - this.mpUpdatedAt > 2000)))) {
            const staleInst = this.activeMpInstance;
            if (staleInst) this._lastMismatchedMpInstance = staleInst;
            const curLbl = friendlySourceLabel(staleInst, '', 'MEDIA_PLAYER');
            // Unsubscribe the stale outgoing player immediately so late PAUSE/STOP events cannot poison the new source
            this._switchMediaPlayer('');
            if (curLbl && this.source === curLbl) {
                const entry = this._activeMenuEntryId ? this._menuById[this._activeMenuEntryId] : null;
                this.source = (entry && entry.info && entry.info.label) || 'HMI';
            }
        }
        // If current MediaPlayer doesn't match the live HMI track, schedule a fallback probe across BT/USB/CarPlay!
        if (!mpMatches && (prevKey !== nextKey || !this.cover)) {
            this._scheduleMismatchProbe(false);
        }
        // If cover bytes already arrived just before metadata (common on BMW MGU track switches and startup!),
        // bind them to this track so we NEVER treat valid art as stale!
        const bytesAge = this._coverBytesAt > 0 ? (wallNow - this._coverBytesAt) : -1;
        const recentBytes = bytesAge >= 0 && bytesAge < (prevKey ? 1800 : 5000);
        if (recentBytes && (this.cover || this._decodeTimer)) {
            this._coverTrackKey = nextKey;
            this._coverAlbum = this._activeAlbum();
            this._cancelCoverRetry();
            this._cancelStaleCoverTimer();
        }
        if (prevKey && prevKey !== nextKey) {
            this.time = null;
            this.trackSinceMs = now;
            if (!recentBytes) {
                this._scheduleCoverRefetch(true);
                this._scheduleStaleCoverClear();
            }
        } else if (!prevKey) {
            if (!this.trackSinceMs) this.trackSinceMs = now;
            if (!recentBytes && this._needsCoverRecovery()) this._scheduleCoverRefetch(true);
        } else {
            if (!this.trackSinceMs) this.trackSinceMs = now;
            if (!this.cover && !recentBytes) this._scheduleCoverRefetch(false);
        }
    }

    feedHmiProgress(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) {
            if (isObj(v) && v.hasProgress === false) this.time = null;
            return;
        }
        this.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        if (!this.cover && this._activeTrackKey() && !this._coverRefetchTimer && this._coverRetryStep === 0) {
            this._scheduleCoverRefetch(false);
        }
    }

    feedHmiCoverArt(v, syncDecode, opts) {
        if (!isObj(v)) return false;
        const fromPoll = Boolean(opts && opts.fromPoll);
        const sinkRaw = isObj(v.sink) ? (v.sink.name !== undefined ? v.sink.name : v.sink.value) : v.sink;
        if (sinkRaw === 1 || sinkRaw === 2 || sinkRaw === 'FOND_LEFT' || sinkRaw === 'FOND_RIGHT') return false;

        this._hmiCoverTotal++;
        const chunk = toBytesBuffer(v.coverArt);
        const cidRaw = normId(v.coverArtId);
        const trkRaw = normId(v.trackId);
        const cid = (cidRaw ? cidRaw : 'noid') + ':' + trkRaw;
        const rawTotal = typeof v.totalSize === 'number' && isFinite(v.totalSize) ? v.totalSize : -1;
        const totalSize = rawTotal > 0 ? rawTotal : (chunk && chunk.length >= 16 ? chunk.length : 0);
        const offset = typeof v.offset === 'number' && isFinite(v.offset) && v.offset >= 0 ? v.offset : 0;

        if (!chunk || chunk.length === 0 || totalSize <= 0) {
            if (fromPoll) {
                // CRITICAL: getValue('coverArt') often returns { totalSize: 0 } on BMW MGU.
                // NEVER let an empty poll response wipe valid cover art or abort in-flight chunks!
                if (!this.cover) this._coverDiag = 'poll:empty';
                return false;
            }
            if (totalSize === 0) {
                const now = Date.now();
                const cur = this._activeTrackKey();
                const coverForCurrentTrack = !cur || !this._coverTrackKey || this._coverTrackKey === cur;
                // Protect active multi-chunk transfers and pending decodes from transient empty frames
                if (this._decodeTimer) return false;
                if (this._chunkState && this._chunkState.written > 0 && (now - this._chunkState.startedAt < 4000)) return false;
                // Protect valid CarPlay/BT COVER_FILE artwork ONLY when it belongs to the current track
                if (coverForCurrentTrack && this._coverSource === 'file' && this.cover && this._mpCoverFile && this._coverFileLoaded === this._mpCoverFile) {
                    return false;
                }
                // Protect freshly arrived startup / current-track art from kit signals.watch fetchAll() empty replies
                if (coverForCurrentTrack && this.cover && this._startedAt > 0 && (now - this._startedAt < 5000)) return false;
                if (coverForCurrentTrack && this.cover && this._coverBytesAt > 0 && (now - this._coverBytesAt < 2500)) return false;

                const hadStaleFileHash = (!coverForCurrentTrack && this._coverFileHash) ? this._coverFileHash : '';
                if (hadStaleFileHash) this._staleFileHash = hadStaleFileHash;
                this._clearActiveCover('hmi:empty');
                // If CarPlayMedia already gave a COVER_FILE path, only fall back to it when it wasn't just
                // invalidated as stale from the previous track!
                if (this._mpCoverFile) this._loadCoverFile(this._mpCoverFile, 0, Boolean(hadStaleFileHash));
            }
            return false;
        }
        if (totalSize > MAX_BYTES) {
            this._coverDiag = 'hmi:tooBig(' + Math.round(totalSize / 1024) + 'KB)';
            return false;
        }
        this._hmiCoverNonEmpty++;

        if (offset === 0 && chunk.length >= totalSize) {
            this._chunkState = null;
            const full = chunk.length === totalSize ? chunk : chunk.slice(0, totalSize);
            return this._applyCoverBytes('hmi', full, Boolean(syncDecode), '');
        }

        // Multi-chunk CoverArt reassembly: fresh transfer on offset === 0 or size/id change
        if (offset === 0 || !this._chunkState || this._chunkState.id !== cid || this._chunkState.totalSize !== totalSize) {
            this._chunkState = {
                id: cid,
                totalSize,
                buf: Buffer.alloc(totalSize),
                written: 0,
                startedAt: Date.now(),
            };
        }
        const st = this._chunkState;
        const copyLen = Math.max(0, Math.min(chunk.length, st.totalSize - offset));
        if (copyLen > 0) {
            chunk.copy(st.buf, offset, 0, copyLen);
            st.written = Math.max(st.written, offset + copyLen);
            this._coverDiag = 'hmi:chunk(' + Math.round(st.written / 1024) + '/' + Math.round(st.totalSize / 1024) + 'KB)';
        }
        if (st.written >= st.totalSize) {
            const doneBuf = st.buf;
            this._chunkState = null;
            return this._applyCoverBytes('hmi', doneBuf, Boolean(syncDecode), '');
        }
        return false;
    }

    feedMediaPlayerState(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (instName && this.activeMpInstance && instName !== this.activeMpInstance) return;
        const raw = isObj(v) ? (v.name !== undefined ? v.name : v.value) : v;
        let playing = null;
        if (typeof raw === 'number') {
            if (raw === 1 || raw === 4 || raw === 5) playing = true;
            else if (raw === 2 || raw === 3) playing = false;
        } else if (typeof raw === 'string') {
            if (/(^|_)PLAY$|FAST_(?:FORWARD|BACKWARD)/i.test(raw)) playing = true;
            else if (/PAUSE|STOP/i.test(raw)) playing = false;
        }
        if (playing === null) return;
        // Ignore PAUSE/STOP from a MediaPlayer instance whose track does not match active HMI metadata
        if (playing === false && this.hmiMeta && this.mpMeta && !this._mpMatchesHmi(this.mpMeta, this.hmiMeta)) {
            return;
        }
        this.mpPlaying = playing;
        if (playing !== this.playing) {
            if (this.time) {
                const prog = this._computeProgress(now);
                if (prog) this.time = { elapsedSec: prog.elapsedSec, totalSec: prog.totalSec, atMs: now };
            }
            this.playing = playing;
        }
        if (playing && !this.cover && this._activeTrackKey()) {
            this._scheduleCoverRefetch(false);
        }
    }

    feedMediaPlayerMetadata(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseMediaPlayerMetadata(v);
        const prevTrack = this.mpMeta ? (this.mpMeta.title + '|' + this.mpMeta.artist) : '';
        this.mpMeta = parsed;
        if (!parsed) return;
        this.mpUpdatedAt = now;
        const srcLbl = friendlySourceLabel(instName || this.activeMpInstance, '', 'MEDIA_PLAYER');
        if (srcLbl) this.source = srcLbl;
        else if (!this.source) this.source = 'CarPlay';
        const nextTrack = parsed.title + '|' + parsed.artist;
        const trackChanged = Boolean(prevTrack && prevTrack !== nextTrack);
        if (trackChanged) {
            this.time = null;
            this.trackSinceMs = now;
        } else if (!this.trackSinceMs) {
            this.trackSinceMs = now;
        }
        const wallNow = Date.now();
        const bytesAge = this._coverBytesAt > 0 ? (wallNow - this._coverBytesAt) : -1;
        const recentBytes = bytesAge >= 0 && bytesAge < (prevTrack ? 1800 : 5000);
        if (recentBytes && (this.cover || this._decodeTimer)) {
            this._coverTrackKey = this._activeTrackKey() || nextTrack;
            this._coverAlbum = this._activeAlbum();
            this._cancelCoverRetry();
            this._cancelStaleCoverTimer();
        }
        const cleanCover = normCoverPath(parsed.coverFile);
        if (cleanCover) {
            const fileChanged = cleanCover !== this._coverFileLoaded;
            const samePathNewTrack = trackChanged && !fileChanged;
            this._mpCoverFile = cleanCover;
            if (fileChanged || !this.cover || trackChanged) {
                this._loadCoverFile(cleanCover, 0, samePathNewTrack);
            }
            if (trackChanged && !recentBytes) this._scheduleStaleCoverClear();
        } else if (trackChanged) {
            this._mpCoverFile = '';
            if (!recentBytes && !this._isSameNonEmptyAlbum()) {
                this._clearActiveCover('file:none');
            }
        }
        if (trackChanged || !prevTrack) {
            if (!recentBytes && this._needsCoverRecovery()) this._scheduleCoverRefetch(true);
        } else if (!this.cover && !recentBytes) {
            this._scheduleCoverRefetch(false);
        }
    }

    feedMediaPlayerTime(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) return;
        this.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
    }

    triggerBcClick(reason, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const src = reason || 'bc';
        // Longer cross-source cooldown (650ms) so stalk + delayed KombiIF status never double-count one press
        const minGap = (this.lastBcSource && this.lastBcSource !== src) ? 650 : 160;
        if (this.lastBcAt > 0 && now - this.lastBcAt < minGap) return false;
        this.lastBcAt = now;
        this.bcClicks++;
        this.bcStep++;
        this.lastBcSource = src;
        this.pageIndex = (this.pageIndex + 1) % PAGES.length;
        return true;
    }

    feedKombiSelection(v, nowMs) {
        if (!isObj(v)) return false;
        const c1 = typeof v.statusActivationInstrumentPackContent === 'number' && v.statusActivationInstrumentPackContent < 65535
            ? v.statusActivationInstrumentPackContent : null;
        const c2 = typeof v.statusActivationInstrumentPackBC === 'number' && v.statusActivationInstrumentPackBC < 2147483647
            ? v.statusActivationInstrumentPackBC : null;
        if (c1 === null && c2 === null) return false;
        this.rawKombiSel = String(c1) + ':' + String(c2);
        // Track statusActivationInstrumentPackBC (c2) exclusively whenever available:
        // statusActivationInstrumentPackContent (c1) changes automatically while driving
        // (drive mode banners, ACC, nav popups, Check Control) without pressing the BC button.
        if (c2 !== null) {
            this._kombiBcSeen = true;
            if (this._kombiBcBase === null) {
                this._kombiBcBase = c2;
                return false;
            }
            if (c2 !== this._kombiBcBase) {
                this._kombiBcBase = c2;
                return this.triggerBcClick('kombi_sel', nowMs);
            }
            return false;
        }
        if (this._kombiBcSeen) return false;
        const sig = String(c1);
        if (this._kombiSelBase === null) {
            this._kombiSelBase = sig;
            return false;
        }
        if (sig !== this._kombiSelBase) {
            this._kombiSelBase = sig;
            return this.triggerBcClick('kombi_sel', nowMs);
        }
        return false;
    }

    feedTurnSignal(v, nowMs) {
        if (!isObj(v)) return false;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const ctrl = v.controlIndicateDirection;
        const act = v.activeFunctionIndicateDirection;
        let active = false;
        if (typeof ctrl === 'number') {
            if (ctrl >= 1 && ctrl <= 4) active = true;
        } else if (typeof ctrl === 'string') {
            if (/^(?:TIPP|DAUER)_BLINKEN_(?:LINKS|RECHTS)_EIN$/i.test(ctrl.trim())) active = true;
        }
        if (!active) {
            if (typeof act === 'number') {
                if (act >= 7 && act <= 10) active = true;
            } else if (typeof act === 'string') {
                if (/^(?:TIPP|DAUER)BLINKEN_(?:LINKS|RECHTS)$/i.test(act.trim())) active = true;
            }
        }
        if (active) {
            this._turnSignalActive = true;
            this._lastTurnSignalAt = now;
        } else if (this._turnSignalActive) {
            this._turnSignalActive = false;
            this._lastTurnSignalAt = now;
        }
        return active;
    }

    feedStalk(v, nowMs, sourceTag) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const raw = isObj(v) ? v.operationColumnStalks : v;
        if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw >= 255) return false;

        // Deduplicate staggered UDP eventgroups: once primary IndicatorSteeringColumn is alive,
        // ignore duplicate operationColumnStalks frames from IndicatorSteeringColumnComplete
        if (sourceTag === 'stalk') {
            this._primaryStalkAt = now;
        } else if (sourceTag === 'stalk_complete' && this._primaryStalkAt > 0 && now - this._primaryStalkAt < 10000) {
            return false;
        }

        this.rawStalk = raw;
        if (raw !== 0) this.lastNonRestStalk = raw;

        // Hardware-verified BMW iDrive 7 bitmask on de.bmw.body.Light.IndicatorSteeringColumn:
        //   0x01 (1) = turn left, 0x02 (2) = turn right, 0x04 (4) = high-beam flash (Lichthupe),
        //   0x08 (8) = steady high beam, 0x40 (64) = BC button.
        const bcPressed = (raw & 0x40) !== 0;

        if (!this._stalkSeen) {
            this._stalkSeen = true;
            this._stalkRest = raw;
            this._stalkBcDown = bcPressed;
            this._stalkDownAt = bcPressed ? now : 0;
            return false;
        }

        // Ignore if HBA button is actively pressed on the same event object
        if (isObj(v)) {
            const hba = String(v.statusPushButtonMainBeamAssistant || '').toUpperCase();
            if (hba && /GEDRUECKT|PRESSED|ACTIVE|ON/.test(hba) && !/KEINE|NOT|INACTIVE|OFF/.test(hba)) {
                this._stalkBcDown = false;
                return false;
            }
        }

        if (bcPressed) {
            if (!this._stalkBcDown) {
                this._stalkBcDown = true;
                this._stalkDownAt = now;
            }
            return false;
        }

        // BC bit (0x40) released: short tap (<= 1200ms) counts as BC click; long press (> 1200ms trip reset) ignored
        if (this._stalkBcDown) {
            const heldMs = now - this._stalkDownAt;
            this._stalkBcDown = false;
            if (heldMs >= 0 && heldMs <= 1200) {
                return this.triggerBcClick('stalk_bc', now);
            }
        }
        return false;
    }

    _computeProgress(nowMs) {
        if (!this.time || !(this.time.totalSec > 0)) return null;
        const addSec = this.playing ? Math.max(0, (nowMs - this.time.atMs) / 1000) : 0;
        const elapsedSec = Math.min(this.time.totalSec, Math.max(0, this.time.elapsedSec + addSec));
        const totalSec = this.time.totalSec;
        return {
            elapsedSec,
            totalSec,
            remainSec: Math.max(0, totalSec - elapsedSec),
            frac: totalSec > 0 ? Math.min(1, Math.max(0, elapsedSec / totalSec)) : 0,
        };
    }

    demoSnapshot(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const totalSec = 208;
        const elapsedSec = ((now / 1000) % totalSec);
        return {
            active: true,
            playing: true,
            source: 'CarPlay',
            title: 'Midnight City',
            artist: 'M83',
            album: "Hurry Up, We're Dreaming",
            elapsedSec,
            totalSec,
            remainSec: totalSec - elapsedSec,
            frac: elapsedSec / totalSec,
            cover: getDemoCover(),
            coverRev: 1,
            coverSource: 'demo',
            coverDiag: 'demo',
            hmiCoverFrames: '1/1',
            trackSinceMs: 0,
            rawShape: 'DEMO',
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    snapshot(nowMs, isDemo) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (isDemo) return this.demoSnapshot(now);

        let title = '';
        let artist = '';
        let album = '';
        const h = this.hmiMeta;
        const m = this.mpMeta;
        const mpMatchesHmi = Boolean(h && m && (
            this._mpMatchesHmi(m, h) ||
            (this._sourceConfirmed && Boolean(this.activeMpInstance) && (this.mpPlaying !== false || (now - this.mpUpdatedAt < 10000))) ||
            (this.mpPlaying === true && (now - this.mpUpdatedAt < 30000))
        ));
        // On Bluetooth/USB, HmiMediaState.playerMetadata sometimes puts the ALBUM in firstLineText;
        // when the active MediaPlayer provides explicit TITLE + ALBUM, prefer MediaPlayer's true track title!
        const hmiShowsAlbumAsTitle = Boolean(h && m && m.explicitTitle && m.album && h.title === m.album && m.title !== m.album);
        // Only promote mainMenuMetadata.thirdLineText as title when playerMetadata omitted TITLE (e.g. Podcast Show/Date)
        // AND mainMenuMetadata.l1 !== h.title (so l3 isn't simply the Album on [Title, Artist, Album] Bluetooth layouts!).
        const mainL3LooksLikeAlbum = Boolean(
            this.hmiMainMeta && h &&
            ((this.hmiMainMeta.l1 && this.hmiMainMeta.l1 === h.title) ||
             (h.album && this.hmiMainThird === h.album))
        );
        // When pure HmiMediaState puts ALBUM (matching mainMenuMetadata.l3) in firstLineText while mainMenuMetadata.l1 has the real track title
        const mainL1FixesAlbumTitle = Boolean(
            this.hmiMainMeta && this.hmiMainMeta.l1 && h && !h.explicitTitle &&
            this.hmiMainMeta.l1 !== h.title && this.hmiMainMeta.l1 !== h.artist &&
            (h.firstType === 'ALBUM' || (this.hmiMainMeta.l3 && h.title === this.hmiMainMeta.l3))
        );
        const canPromoteMainThird = Boolean(
            h && this.hmiMainThird && !h.explicitTitle && !mainL3LooksLikeAlbum && !mainL1FixesAlbumTitle &&
            (h.firstType === 'ARTIST' || h.firstType === 'ALBUM' || h.secondType === 'ALBUM') &&
            h.firstType !== 'TITLE' && h.secondType !== 'TITLE'
        );

        if (m && m.explicitTitle && (!h || !h.explicitTitle || hmiShowsAlbumAsTitle) && (!h || mpMatchesHmi)) {
            title = m.title;
            artist = m.artist || (h && h.artist !== m.title ? h.artist : '') || '';
        } else if (h && h.explicitTitle) {
            title = h.title;
            artist = h.artist || (mpMatchesHmi ? m.artist : '');
        } else if (m && m.title && (!h || mpMatchesHmi)) {
            title = m.title;
            artist = m.artist || (h ? h.title : '') || '';
        } else if (mainL1FixesAlbumTitle) {
            title = this.hmiMainMeta.l1;
            artist = h.artist || this.hmiMainMeta.l2 || '';
        } else if (canPromoteMainThird) {
            title = this.hmiMainThird;
            artist = (h.firstType === 'ARTIST' ? h.title : '') || h.artist || h.title || '';
        } else if (h) {
            title = h.title;
            artist = h.artist || '';
        } else if (m) {
            title = m.title;
            artist = m.artist || m.album || '';
        }

        if (m && m.album && (!h || mpMatchesHmi)) {
            album = m.album;
        } else if (h && h.album) {
            album = h.album;
        } else if (this.hmiMainMeta && this.hmiMainMeta.l3) {
            album = this.hmiMainMeta.l3;
        } else if (m && m.album && !h) {
            album = m.album;
        }
        if (album) {
            const alLow = album.toLowerCase();
            if (alLow === title.toLowerCase() || alLow === artist.toLowerCase()) album = '';
        }

        const key = title + '|' + artist;
        if (key && key !== this.trackKey) {
            this.trackKey = key;
            this.trackSinceMs = now;
        } else if (!key) {
            this.trackKey = '';
        }

        const active = Boolean(title);
        const prog = active ? this._computeProgress(now) : null;

        return {
            active,
            playing: this.playing,
            source: this.source || (m ? 'CarPlay' : ''),
            title,
            artist,
            album,
            elapsedSec: prog ? prog.elapsedSec : null,
            totalSec: prog ? prog.totalSec : null,
            remainSec: prog ? prog.remainSec : null,
            frac: prog ? prog.frac : null,
            cover: active ? this.cover : null,
            coverRev: this.coverRev,
            coverSource: active && this.cover ? this._coverSource : '',
            coverDiag: this._coverDiag + (this._coverFileDiag ? (' | ' + this._coverFileDiag) : ''),
            hmiCoverFrames: this._hmiCoverNonEmpty + '/' + this._hmiCoverTotal,
            activeMpInstance: this.activeMpInstance || '',
            trackSinceMs: this.trackSinceMs || now,
            rawShape: h ? h.shape : (m ? 'CarPlayMeta' : '--'),
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    _shutdownHmiSub() {
        const old = this._hmiSub;
        this._hmiSub = null;
        if (old) {
            const idx = this._subs.indexOf(old);
            if (idx >= 0) this._subs.splice(idx, 1);
            try {
                if (typeof old.stop === 'function') old.stop();
                else if (typeof old.shutdown === 'function') old.shutdown();
            } catch (e) { /* ignore */ }
        }
    }

    _startHmiWatch() {
        if (this._stopped || !this._watchCtx || !this._watchCtx.signals || typeof this._watchCtx.signals.watch !== 'function') return;
        const hSeq = ++this._hmiWatchSeq;
        this._shutdownHmiSub();
        try {
            const p = this._watchCtx.signals.watch(
                'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState',
                'HMI_CID',
                {
                    menu: (v) => { if (hSeq === this._hmiWatchSeq) this.feedHmiMenu(v); },
                    playerMetadata: (v) => { if (hSeq === this._hmiWatchSeq) this.feedHmiMetadata(v, Date.now()); },
                    mainMenuMetadata: (v) => { if (hSeq === this._hmiWatchSeq) this.feedHmiMainMenuMetadata(v); },
                    trackProgress: (v) => { if (hSeq === this._hmiWatchSeq) this.feedHmiProgress(v, Date.now()); },
                    coverArt: (v) => { if (hSeq === this._hmiWatchSeq) this.feedHmiCoverArt(v, false); },
                },
                this._watchLog
            );
            const onReady = (r) => {
                if (!r) return;
                if (this._stopped || hSeq !== this._hmiWatchSeq) {
                    try {
                        if (typeof r.stop === 'function') r.stop();
                        else if (typeof r.shutdown === 'function') r.shutdown();
                    } catch (e) { /* ignore */ }
                    return;
                }
                this._hmiSub = r;
                if (this._subs.indexOf(r) < 0) this._subs.push(r);
                if (this._needsCoverRecovery()) {
                    this._scheduleCoverRefetch(true);
                }
            };
            if (p && typeof p.then === 'function') {
                p.then(onReady).catch(() => {});
            } else if (p) {
                onReady(p);
            }
        } catch (e) { /* optional */ }
    }

    _resubscribeForMissingCover(trackKey) {
        if (this._stopped || !this._watchCtx || !this._watchCtx.signals || typeof this._watchCtx.signals.watch !== 'function') return;
        this._resubscribedTrack = trackKey || this._activeTrackKey();
        // 1. Fresh HmiMediaState subscription triggers BMW's initial coverArt push (mirrors off/on toggle)
        this._startHmiWatch();
        // 2. Refresh or probe MediaPlayer so CarPlay / BT / USB COVER_FILE also recovers
        const curInst = this.activeMpInstance;
        const mpMatches = Boolean(this.mpMeta && (!this.hmiMeta || this._mpMatchesHmi(this.mpMeta, this.hmiMeta)));
        if (curInst && mpMatches) {
            // Force a clean re-watch of the confirmed MediaPlayer without wiping visible HMI metadata
            const savedMeta = this.mpMeta;
            const savedPlaying = this.mpPlaying;
            const savedTime = this.time;
            this.activeMpInstance = '';
            this._switchMediaPlayer(curInst);
            if (!this.mpMeta && savedMeta) this.mpMeta = savedMeta;
            if (this.mpPlaying === null && savedPlaying !== null) {
                this.mpPlaying = savedPlaying;
                this.playing = savedPlaying;
            }
            if (!this.time && savedTime) this.time = savedTime;
        } else {
            const pref = curInst ? [curInst] : null;
            this._probeFallbackMediaPlayers(pref, true);
        }
    }

    start(ctx, log, opts) {
        this._stopped = false;
        this._startedAt = Date.now();
        this._watchCtx = ctx || null;
        this._watchLog = log || null;
        this._probingMp = false;
        this._lastProbeAt = 0;
        this._resubscribedTrack = '';
        const o = opts || {};
        if (Array.isArray(o.coverRetryDelaysMs) && o.coverRetryDelaysMs.length > 0) {
            this._coverRetryDelays = o.coverRetryDelaysMs;
        }
        if (typeof o.probeStepMs === 'number' && o.probeStepMs > 0) {
            this._probeStepMs = o.probeStepMs;
        }
        if (typeof o.mismatchDelayMs === 'number' && o.mismatchDelayMs > 0) {
            this._mismatchDelayMs = o.mismatchDelayMs;
        }
        if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;

        const addSub = (p, onReady) => {
            if (p && typeof p.then === 'function') {
                p.then((r) => {
                    if (!r) return;
                    if (this._stopped) {
                        try { if (r.shutdown) r.shutdown(); } catch (e) { /* ignore */ }
                        return;
                    }
                    this._subs.push(r);
                    if (onReady) onReady(r);
                }).catch(() => {});
            } else if (p) {
                this._subs.push(p);
                if (onReady) onReady(p);
            }
        };

        this._startHmiWatch();

        try {
            addSub(ctx.signals.watch(
                'de.bmw.infotainment.entertainment.mediasource.MediaSource',
                '1',
                {
                    sources: (v) => this.feedMediaSources(v),
                    activeSourceId: (v) => this.feedActiveSourceId(v),
                },
                log
            ), (r) => {
                this._srcSub = r;
            });
        } catch (e) { /* optional */ }

        const watchOptionalTuner = (iface, fallbackInst, handlers, onDone) => {
            try {
                let inst = fallbackInst;
                if (typeof ctx.signals.loadConfig === 'function') {
                    try {
                        const cfg = ctx.signals.loadConfig(iface);
                        if (cfg && cfg.instances && typeof cfg.instances === 'object') {
                            const ks = Object.keys(cfg.instances);
                            if (ks.length) inst = ks[0];
                        }
                    } catch (e2) { /* use fallback instance */ }
                }
                addSub(ctx.signals.watch(iface, inst, handlers, log), onDone);
            } catch (e) { /* optional */ }
        };

        watchOptionalTuner(
            'de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab',
            'TunerFmAmDab',
            {
                currentStationFmDabAm: (v) => this.feedTunerStation(v, false, 'fm'),
                currentStationFmDab: (v) => this.feedTunerStation(v, false, 'fm'),
            },
            (r) => { this._tunerSub = r; }
        );
        watchOptionalTuner(
            'de.bmw.infotainment.tuner.sdars.tunersdars.TunerSdars',
            'TunerSdars',
            {
                currentStationSdars: (v) => this.feedTunerStation(v, false, 'sxm'),
            },
            (r) => { this._sdarsSub = r; }
        );

        // Start with CarPlayMedia until MediaSource or HmiMediaState.menu reports the active source
        if (!this.activeMpInstance && !this._sourceConfirmed) {
            this._switchMediaPlayer('CarPlayMedia');
        }

        // Initial fallback probe if MediaSource didn't confirm and live HMI track has no cover after startup
        this._probeTimer = setTimeout(() => {
            this._probeTimer = null;
            if (!this._stopped && !this._sourceConfirmed && this.hmiMeta && (!this.cover || !this._mpMatchesHmi(this.mpMeta, this.hmiMeta))) {
                this._probeFallbackMediaPlayers(null, false);
            }
        }, 1800);
        if (this._probeTimer && typeof this._probeTimer.unref === 'function') this._probeTimer.unref();

        if (!o.skipStalk) {
            try {
                addSub(ctx.signals.watch(
                    'de.bmw.body.Light',
                    '1',
                    {
                        StatusFunctionsIndicators: (v) => this.feedTurnSignal(v, Date.now()),
                        IndicatorSteeringColumn: (v) => this.feedStalk(v, Date.now(), 'stalk'),
                        IndicatorSteeringColumnComplete: (v) => this.feedStalk(v, Date.now(), 'stalk_complete'),
                    },
                    log
                ));
            } catch (e) { /* optional */ }
        }
    }

    stop() {
        this._stopped = true;
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        if (this._probeTimer) {
            clearTimeout(this._probeTimer);
            this._probeTimer = null;
        }
        this._cancelMismatchProbe();
        this._probeRunSeq++;
        this._probingMp = false;
        this._cancelCoverRetry();
        this._cancelFileRetry();
        this._cancelStaleCoverTimer();
        this._pendingCoverSource = '';
        this._resubscribedTrack = '';
        this._hmiWatchSeq++;
        this._mpSwitchSeq++;
        this._shutdownMpSub();
        this._shutdownHmiSub();
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
        this._hmiSub = null;
        this._srcSub = null;
        this._tunerSub = null;
        this._sdarsSub = null;
        this._watchCtx = null;
        this._watchLog = null;
        this.activeMpInstance = '';
    }
}

function normalizeWidgetOrder(raw) {
    let items = [];
    if (Array.isArray(raw)) {
        items = raw;
    } else if (typeof raw === 'string' && raw.trim()) {
        items = raw.split(',');
    }
    const out = [];
    const seen = Object.create(null);
    for (let i = 0; i < items.length; i++) {
        const rawId = String(items[i] || '').trim().toLowerCase();
        const id = WIDGET_META[rawId] ? rawId : (LEGACY_WIDGET_ALIASES[rawId] || '');
        if (id && WIDGET_META[id] && !seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    }
    for (let i = 0; i < DEFAULT_WIDGET_ORDER.length; i++) {
        const id = DEFAULT_WIDGET_ORDER[i];
        if (!seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    }
    return out;
}

function moveWidgetInOrder(order, fromIdx, toIdx) {
    const arr = normalizeWidgetOrder(order);
    const n = arr.length;
    if (typeof fromIdx !== 'number' || typeof toIdx !== 'number') return arr;
    const f = Math.max(0, Math.min(n - 1, Math.floor(fromIdx)));
    const t = Math.max(0, Math.min(n - 1, Math.floor(toIdx)));
    if (f === t) return arr;
    const item = arr.splice(f, 1)[0];
    arr.splice(t, 0, item);
    return arr;
}

function isWidgetEnabled(id, settingsObj) {
    const s = settingsObj || {};
    if (id === 'media') return s.widgetMedia !== false;
    if (id === 'efficiency') {
        if (s.widgetEfficiency !== undefined) return Boolean(s.widgetEfficiency);
        if (s.widgetConsumption !== undefined) return Boolean(s.widgetConsumption);
        if (s.widgetTrip !== undefined) return Boolean(s.widgetTrip);
        return true;
    }
    if (id === 'performance') {
        if (s.widgetPerformance !== undefined) return Boolean(s.widgetPerformance);
        return true;
    }
    if (id === 'health') {
        if (s.widgetHealth !== undefined) return Boolean(s.widgetHealth);
        if (s.widgetTpms !== undefined) return Boolean(s.widgetTpms);
        return true;
    }
    return false;
}

function buildRightWidgetCycle(settingsObj, isCharging, alertPages) {
    const s = settingsObj || {};
    const ap = alertPages || {};
    const order = normalizeWidgetOrder(s.widgetOrder);
    const enabled = [];
    // Active vehicle alerts pin temporarily at the front of the BC cycle and vanish once cleared
    for (let i = 0; i < ALERT_PIN_ORDER.length; i++) {
        const dom = ALERT_PIN_ORDER[i];
        if (ap[dom]) enabled.push('alert:' + dom);
    }
    if (isCharging) enabled.push('charging');
    for (let i = 0; i < order.length; i++) {
        const id = order[i];
        if (isWidgetEnabled(id, s)) enabled.push(id);
    }
    return enabled;
}

const PERSISTABLE_WIDGET_PAGES = {
    media: true,
    efficiency: true,
    performance: true,
    health: true,
    off: true,
};

function isPersistableRightWidget(page) {
    return typeof page === 'string' && Boolean(PERSISTABLE_WIDGET_PAGES[page]);
}

function resolveInitialWidgetIndex(settingsObj, cycle) {
    const s = settingsObj || {};
    const mode = s.widgetStartupMode || 'last_used';
    if (mode === 'last_used' && Array.isArray(cycle) && cycle.length > 0) {
        const raw = typeof s.lastRightWidget === 'string' ? s.lastRightWidget.trim().toLowerCase() : '';
        const saved = isPersistableRightWidget(raw) ? raw : (LEGACY_WIDGET_ALIASES[raw] || '');
        if (isPersistableRightWidget(saved)) {
            const idx = cycle.indexOf(saved);
            if (idx >= 0) return idx;
        }
    }
    return 0;
}

function resolveRightWidgetPage(settingsObj, media, isCharging, bcBase, alertPages) {
    const s = settingsObj || {};
    const ap = alertPages || {};
    const hasAlertPage = Boolean(ap.tpms || ap.thermals || ap.electrical || ap.brakes);
    if (!isCharging && !hasAlertPage && s.rightWidgetMode &&
        s.widgetMedia === undefined && s.widgetEfficiency === undefined && s.widgetPerformance === undefined && s.widgetHealth === undefined &&
        s.widgetConsumption === undefined && s.widgetTrip === undefined && s.widgetTpms === undefined) {
        const legacyMode = s.rightWidgetMode;
        if (legacyMode === 'off') return 'off';
        if (legacyMode === 'media') return 'media';
        if (legacyMode === 'trip') return 'efficiency';
        if (legacyMode === 'tpms') return 'health';
    }
    const enabled = buildRightWidgetCycle(s, isCharging, ap);
    if (!enabled.length) return 'off';

    const cycle = enabled.concat(['off']);
    const stepRaw = (media && typeof media.bcStep === 'number') ? media.bcStep
        : (media && typeof media.bcClicks === 'number' ? media.bcClicks
            : (media && media.page ? Math.max(0, PAGES.indexOf(media.page)) : 0));
    const base = (typeof bcBase === 'number' && isFinite(bcBase)) ? bcBase : 0;
    const relStep = stepRaw - base;
    const idx = ((relStep % cycle.length) + cycle.length) % cycle.length;
    return cycle[idx];
}

module.exports = {
    COVER_SIDE,
    PAGES,
    DEFAULT_WIDGET_ORDER,
    WIDGET_META,
    MediaTracker,
    parseHmiPlayerMetadata,
    parseMediaPlayerMetadata,
    parseTimeStruct,
    paginateTitle,
    normalizeWidgetOrder,
    moveWidgetInOrder,
    isWidgetEnabled,
    buildRightWidgetCycle,
    isPersistableRightWidget,
    resolveInitialWidgetIndex,
    resolveRightWidgetPage,
    cleanMediaText,
    fnv1aHex,
    normId,
    getDemoCover,
};
