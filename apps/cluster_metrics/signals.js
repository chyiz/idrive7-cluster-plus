'use strict';
/**
 * signals.js - multi-tier live telemetry source:
 *   1. Passive SOME/IP broadcasts (CDS, CDS2, Vehicle, Vehicle2, FES, Efficiencytainment2,
 *      VehicleInformation, MDrive, BasicDataSet, EnvironmentalInformation, KombiIF, TPMS)
 *   2. Shared RAM-disk IPC (/dev/shm/cluster-info) when eDrive / Cluster Info is active
 *   3. Read-only UDS DIDs strictly via ./kit/readonly-diag (SME 0x07, DME 0x12, EGS 0x18)
 *   4. Rich demo mode (Auto off-car, Demo PHEV, Demo ICE) + bench signal injection helpers
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
function requireKit(name) {
    try {
        return require('./kit/' + name);
    } catch (e) {
        const kitDir = process.env.MGU_KIT_DIR || path.join(__dirname, '..', '..', 'vendor', 'mgu-kit');
        return require(path.join(kitDir, 'runtime', name));
    }
}
const { ReadOnlyDiag } = requireKit('readonly-diag');
const { DidReader } = requireKit('dids');
const { fromValue: conditionFromValue, isParked: conditionIsParked, watchPower } = requireKit('condition');
const { decodeCarUnits, resolveUnits } = require('./units');
const { NavTracker } = require('./nav_tracker');
const { MediaTracker } = require('./media_tracker');
const { HudAlertTracker, decodeCallState } = require('./hud_alert_tracker');
const { parseHmiLanguage, parseCliLanguage } = require('./i18n');
const { resolveDisplayModes } = require('./lib/modes');

const IPC_STALE_MS = 3000;
const IPC_DIR_DEFAULT = '/dev/shm/cluster-info';
const EDRIVE_WANTED_DEFAULT = '/tmp/mgu-edrive-wanted.json';

function monoMs() {
    const t = process.hrtime();
    return Math.max(1, Math.floor(t[0] * 1000 + t[1] / 1e6));
}
const EDRIVE_SHARED_DEFAULT = '/tmp/mgu-edrive.json';
const PROBE_LOG_DEFAULT = '/tmp/cluster-metrics-probe.log';
const PROBE_MAX_BYTES = 64 * 1024;
const UDS_KW_KEEP_MS = 15000;
const DSC_ECU = 0x29; // 41: G30 Brake ECU (DSC_G30N / DSC_G11 / IB_G05)

function hexBytes(arr) {
    if (!Array.isArray(arr)) return '';
    const out = [];
    for (let i = 0; i < arr.length; i++) {
        const b = arr[i] & 0xFF;
        out.push((b < 16 ? '0' : '') + b.toString(16).toUpperCase());
    }
    return out.join('');
}

function isPositiveDid(uds, did) {
    return Boolean(Array.isArray(uds) && uds.length >= 4 &&
        uds[0] === 0x62 && uds[1] === ((did >> 8) & 0xFF) && uds[2] === (did & 0xFF));
}

function s16At(uds, byteOffset) {
    const idx = 3 + byteOffset;
    if (!Array.isArray(uds) || uds.length < idx + 2) return null;
    const u = ((uds[idx] & 0xFF) << 8) | (uds[idx + 1] & 0xFF);
    if (u === 0x7FFF || u === 0x8000) return null;
    return u >= 0x8000 ? u - 0x10000 : u;
}

function decodeDscPressure(did, uds) {
    if (!isPositiveDid(uds, did)) return null;
    const clampBar = (raw) => {
        if (raw === null) return null;
        const b = raw * 0.1;
        return (b >= -5 && b <= 250) ? Math.max(0, b) : null;
    };
    if (did === 0xDBE5) {
        const k1 = clampBar(s16At(uds, 0));
        const k2 = clampBar(s16At(uds, 2));
        const ch4 = clampBar(s16At(uds, 4));
        const ch6 = clampBar(s16At(uds, 6));
        const ch8 = clampBar(s16At(uds, 8));
        const ch10 = clampBar(s16At(uds, 10));
        const wheelMax = Math.max(0, ch4 || 0, ch6 || 0, ch8 || 0, ch10 || 0);
        const masterMax = Math.max(0, k1 || 0, k2 || 0);
        return { did: 'DBE5', k1, k2, ch4, ch6, ch8, ch10, wheelMax, masterMax, rawHex: hexBytes(uds) };
    }
    if (did === 0xDB29) {
        const tmc = clampBar(s16At(uds, 0));
        const sys = clampBar(s16At(uds, 2));
        const wheelMax = sys !== null ? sys : 0;
        const masterMax = tmc !== null ? tmc : 0;
        return { did: 'DB29', k1: tmc, k2: sys, ch4: sys, ch6: null, ch8: null, ch10: null, wheelMax, masterMax, rawHex: hexBytes(uds) };
    }
    return null;
}

function decodeDscPedal(uds) {
    if (!isPositiveDid(uds, 0xDBF5)) return null;
    const ist = s16At(uds, 0);
    const nul = s16At(uds, 4);
    const leer = s16At(uds, 6);
    return {
        wegIstMm: ist !== null ? ist * 0.01 : null,
        wegNullMm: nul !== null ? nul * 0.01 : null,
        wegLeerMm: leer !== null ? leer * 0.01 : null,
        rawHex: hexBytes(uds),
    };
}

function decodeDscRegen(uds) {
    if (!isPositiveDid(uds, 0xDBF6)) return null;
    const soll = s16At(uds, 0);
    const ist = s16At(uds, 2);
    return {
        regenSollNm: soll,
        regenIstNm: ist,
        rawHex: hexBytes(uds),
    };
}

/**
 * Real-time HV battery kW interpolator learned from SME UDS readings against
 * Efficiencytainment2.statusPowerRelativHybrid (10-20 Hz eDRIVE / CHARGE needle).
 * Keeps kW responsive at needle speed and bridges transient UDS gateway gaps.
 */
class FastKw {
    constructor() {
        this.hist = []; // [tMs, drivePct, recupPct]
        this.theta = [0.85, 0.55, 0.6]; // [kW/% drive, kW/% recup, aux kW]
        this.P = [[4, 0, 0], [0, 4, 0], [0, 0, 4]];
        this.n = 0;
    }

    needle(drive, recup, tMs) {
        if (typeof drive !== 'number' && typeof recup !== 'number') return;
        const d = (typeof drive === 'number' && isFinite(drive) && drive >= 0 && drive <= 250) ? drive : 0;
        const r = (typeof recup === 'number' && isFinite(recup) && recup >= 0 && recup <= 250) ? recup : 0;
        this.hist.push([tMs, d, r]);
        while (this.hist.length > 2 && tMs - this.hist[0][0] > 4500) this.hist.shift();
    }

    at(tMs) {
        let best = null;
        for (let i = 0; i < this.hist.length; i++) {
            if (this.hist[i][0] <= tMs) best = this.hist[i];
            else break;
        }
        return (best && tMs - best[0] < 2000) ? best : null;
    }

    reading(kw, tMs) {
        if (typeof kw !== 'number' || !isFinite(kw)) return;
        const h = this.at(tMs - 220);
        if (!h) return;
        const x = [h[1], -h[2], 1];
        const Px = [
            this.P[0][0] * x[0] + this.P[0][1] * x[1] + this.P[0][2] * x[2],
            this.P[1][0] * x[0] + this.P[1][1] * x[1] + this.P[1][2] * x[2],
            this.P[2][0] * x[0] + this.P[2][1] * x[1] + this.P[2][2] * x[2],
        ];
        const forget = 0.97;
        const den = forget + x[0] * Px[0] + x[1] * Px[1] + x[2] * Px[2];
        const k = [Px[0] / den, Px[1] / den, Px[2] / den];
        const err = kw - (this.theta[0] * x[0] + this.theta[1] * x[1] + this.theta[2] * x[2]);
        this.theta = [this.theta[0] + k[0] * err, this.theta[1] + k[1] * err, this.theta[2] + k[2] * err];
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                this.P[r][c] = (this.P[r][c] - k[r] * Px[c]) / forget;
            }
        }
        this.theta[0] = Math.max(0.05, this.theta[0]);
        this.theta[1] = Math.max(0.05, this.theta[1]);
        this.n++;
    }

    now(tMs) {
        if (this.n < 3 || !this.hist.length) return null;
        const h = this.hist[this.hist.length - 1];
        if (tMs - h[0] > 2000) return null;
        return this.theta[0] * h[1] - this.theta[1] * h[2] + this.theta[2];
    }
}

const GEARS = { G1: 1, G2: 2, G3: 3, G4: 4, G5: 5, G6: 6, G7: 7, G8: 8, G9: 9, G10: 10, R: -1, N_OR_P: 0 };
const STAGES = { P: 'P', R: 'R', N: 'N', D: 'D', 1: 'P', 2: 'R', 3: 'N', 4: 'D' };
const PROGRAMS = {
    S_MINUS_PROGRAMM: 'S',
    M_MINUS_PROGRAMM: 'M',
    L_MINUS_PROGRAMM: 'L',
    C_MINUS_PROGRAMM: 'C',
    B_PROGRAMM: 'B',
    1: 'S',
    2: 'M',
    3: 'L',
    4: 'C',
    5: 'B',
};

const VEHICLE_CHASSIS_BY_NUM = {
    55: 'I01', 75: 'G11', 76: 'G12', 77: 'G32', 78: 'G30', 79: 'G38', 80: 'G31',
    81: 'G01', 82: 'G20', 83: 'G05', 84: 'G14', 85: 'G16', 86: 'G28', 87: 'G15',
    88: 'G21', 89: 'G06', 92: 'G22', 93: 'G23', 94: 'G26', 96: 'F48', 101: 'F39',
    102: 'F40', 104: 'F90', 105: 'F91', 106: 'F92', 107: 'F93', 110: 'G02',
    111: 'G07', 112: 'G08', 113: 'G29', 121: 'G80', 122: 'G82', 123: 'G83',
    124: 'F95', 125: 'F96', 126: 'F97', 127: 'F98', 132: 'F44', 133: 'G42',
    135: 'I20', 149: 'G81', 150: 'G87',
};

function unwrapEnum(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'object') {
        if (raw.name !== undefined) return raw.name;
        if (raw.value !== undefined) return raw.value;
    }
    return raw;
}

function decodeChassisCode(raw) {
    const v = unwrapEnum(raw);
    if (v === null) return null;
    if (typeof v === 'number') {
        if (v === 0 || v === 255) return null;
        return VEHICLE_CHASSIS_BY_NUM[v] || null;
    }
    const s = String(v).trim().toUpperCase();
    if (!s || s === 'SIGNAL_UNBEFUELLT' || s === 'SIGNAL_UNGUELTIG' || s === 'KEINE_ANGABE') return null;
    if (/^\d+$/.test(s)) return VEHICLE_CHASSIS_BY_NUM[Number(s)] || null;
    return /^[EFGIJRU]\d{2}$/.test(s) ? s : null;
}

function decodeEngineTypeSpec(raw) {
    const v = unwrapEnum(raw);
    if (v === null) return null;
    if (typeof v === 'number') {
        if (v === 8) return 'bev';
        if (v === 9) return 'phev';
        if (v >= 4 && v <= 7) return 'ice';
        return null;
    }
    const s = String(v).trim().toUpperCase();
    if (!s || s === 'SIGNAL_UNGUELTIG' || s === 'KEINE_ANGABE_UEBER_DEN_MOTOR') return null;
    if (s === '8' || s === 'ELEKTROMOTOR') return 'bev';
    if (s === '9' || s === 'HYBRIDMOTOR') return 'phev';
    if (s === '4' || s === '5' || s === '6' || s === '7' || s.indexOf('BENZIN') === 0 || s.indexOf('DIESEL') === 0) return 'ice';
    return null;
}

function decodeGearboxTypeSpec(raw) {
    const v = unwrapEnum(raw);
    if (v === null) return null;
    if (typeof v === 'number') {
        if (v === 0) return 'manual';
        if (v === 1 || v === 2) return 'auto';
        if (v === 3) return 'seq';
        if (v === 4) return 'dct';
        return null;
    }
    const s = String(v).trim().toUpperCase();
    if (!s || s === 'SIGNAL_UNGUELTIG') return null;
    if (s === '0' || s === 'HANDSCHALTUNG') return 'manual';
    if (s === '1' || s === '2' || s === 'AUTOMATIK' || s === 'STEPTRONIK') return 'auto';
    if (s === '3' || s === 'SEQUENTIELLES_SCHALTGETRIEBE') return 'seq';
    if (s === '4' || s === 'DOPPELKUPPLUNGSGETRIEBE') return 'dct';
    return null;
}

function decodeGearCountSpec(raw) {
    const v = unwrapEnum(raw);
    if (v === null) return null;
    if (typeof v === 'number') {
        if (v === 15) return null;
        return (v >= 0 && v <= 10) ? v : null;
    }
    const s = String(v).trim().toUpperCase();
    if (!s || s === 'SIGNAL_UNGUELTIG') return null;
    if (s === '0' || s === 'STUFENLOS') return 0;
    const m = s.match(/^_?(\d+)_GAENGE$/);
    if (m) return Number(m[1]);
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return (n >= 0 && n <= 10) ? n : null;
    }
    return null;
}

function decodeCylindersSpec(raw) {
    const v = unwrapEnum(raw);
    if (v === null) return null;
    if (typeof v === 'number') {
        if (v === 15) return null;
        return (v >= 0 && v <= 12) ? v : null;
    }
    const s = String(v).trim().toUpperCase();
    if (!s || s === 'SIGNAL_UNGUELTIG') return null;
    if (s === '0' || s === 'KEINE_ZYLINDER_VORHANDEN') return 0;
    const m = s.match(/^_?(\d+)_ZYLINDER$/);
    if (m) return Number(m[1]);
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return (n >= 0 && n <= 12) ? n : null;
    }
    return null;
}

function decodeHudHardware(cfgHud, cfgHud2, statusHud) {
    const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
    const numPos = (v, sentinel) => typeof v === 'number' && isFinite(v) && v > 0 && v < sentinel;
    const enumStr = (v) => {
        const u = unwrapEnum(v);
        return typeof u === 'string' ? u.trim().toUpperCase() : u;
    };

    let sawCfg = false;
    let sawCfgExplicitZero = false;
    if (isObj(cfgHud)) {
        sawCfg = true;
        if (numPos(cfgHud.displayRadioButton, 255) ||
            numPos(cfgHud.displaySlideController, 255) ||
            numPos(cfgHud.displayLink, 255) ||
            numPos(cfgHud.listRegisterSportDisplayHUD, 255) ||
            numPos(cfgHud.displayCheckbox, 2147483647)) {
            return { hasHud: true, source: 'kombi_cfg' };
        }
        if (cfgHud.displayRadioButton === 0 ||
            cfgHud.displaySlideController === 0 ||
            cfgHud.displayLink === 0 ||
            cfgHud.displayCheckbox === 0 ||
            cfgHud.listRegisterSportDisplayHUD === 0) {
            sawCfgExplicitZero = true;
        }
    }
    if (isObj(cfgHud2)) {
        if (numPos(cfgHud2.listEntryAdditionalDisplayHUD, 255)) {
            return { hasHud: true, source: 'kombi_cfg2' };
        }
    }
    let sawStatus = false;
    let statusAllInvalid = false;
    if (isObj(statusHud)) {
        sawStatus = true;
        const bl = enumStr(statusHud.statusBacklightHUD3);
        if (bl === 2 || bl === 'HUD_ANZEIGEBEREIT') {
            return { hasHud: true, source: 'kombi_status' };
        }
        const br = enumStr(statusHud.statusBrightnessOffsetHUD3);
        const ht = enumStr(statusHud.statusHeightAdjustmentHUD3);
        const rot = enumStr(statusHud.statusRotationAdjustmentHUD);
        const validStep = (val, pfx) => {
            if (typeof val === 'number') return val >= 1 && val <= 21;
            if (typeof val === 'string') return val.indexOf(pfx) === 0;
            return false;
        };
        if (validStep(br, 'HELLIGKEITSSTUFE_') ||
            validStep(ht, 'HOEHENSTUFE_') ||
            validStep(rot, 'DREHSTUFE_')) {
            return { hasHud: true, source: 'kombi_status' };
        }
        if (numPos(statusHud.statusSelectionDisplayHUD3, 2147483647)) {
            return { hasHud: true, source: 'kombi_status' };
        }
        const rb = enumStr(statusHud.statusSelectionRadiobuttonHUD);
        if ((typeof rb === 'number' && rb >= 0 && rb <= 3) ||
            (typeof rb === 'string' && rb.indexOf('BEDIENUNG_RADIOBUTTON_') === 0)) {
            return { hasHud: true, source: 'kombi_status' };
        }
        const blUnfilled = bl === 3 || bl === 'SIGNAL_UNBEFUELLT' || bl === 0 || bl === 'INTERNER_FEHLER';
        const brInvalid = br === 31 || br === 'SIGNAL_UNGUELTIG' || br === 0 || br === 'KEINE_AENDERUNG';
        const htInvalid = ht === 31 || ht === 'SIGNAL_UNBEFUELLT' || ht === 0 || ht === 'KEINE_AENDERUNG';
        const rotInvalid = rot === 31 || rot === 'SIGNAL_UNGUELTIG' || rot === 0 || rot === 'KEINE_AENDERUNG';
        if (blUnfilled && brInvalid && htInvalid && rotInvalid) {
            statusAllInvalid = true;
        }
    }
    if (sawCfgExplicitZero || (sawCfg && sawStatus && statusAllInvalid)) {
        return { hasHud: false, source: sawCfgExplicitZero ? 'kombi_cfg' : 'kombi_status' };
    }
    return { hasHud: null, source: null };
}

function decodeVehiclePartType(v) {
    if (!v || typeof v !== 'object') return null;
    const chassis = decodeChassisCode(v.typeVehicle);
    const engineType = decodeEngineTypeSpec(v.typeEngine);
    const gearboxType = decodeGearboxTypeSpec(v.typeGearbox);
    const gearCount = decodeGearCountSpec(v.quantityGear);
    const cylinders = decodeCylindersSpec(v.quantityCylinder);
    if (chassis === null && engineType === null && gearboxType === null && gearCount === null && cylinders === null) {
        return null;
    }
    const raw = [
        'veh=' + String(v.typeVehicle !== undefined ? v.typeVehicle : '-'),
        'eng=' + String(v.typeEngine !== undefined ? v.typeEngine : '-'),
        'gbx=' + String(v.typeGearbox !== undefined ? v.typeGearbox : '-'),
        'gears=' + String(v.quantityGear !== undefined ? v.quantityGear : '-'),
        'cyl=' + String(v.quantityCylinder !== undefined ? v.quantityCylinder : '-'),
    ].join(',');
    return { chassis, engineType, gearboxType, gearCount, cylinders, raw };
}

function decodeVehicleType(v) {
    if (!v || typeof v !== 'object') return null;
    const chassis = decodeChassisCode(v.typeVehicle);
    return chassis ? { chassis } : null;
}

function decodeGearboxSecure(v) {
    if (!v || typeof v !== 'object') return null;
    const rawGear = unwrapEnum(v.dummy1);
    const rawProg = unwrapEnum(v.dummy2);
    const rawPos = unwrapEnum(v.dummy4);

    let bmwGear = null;
    let bmwShowingGear = false;
    if (typeof rawGear === 'number') {
        if (rawGear >= 1 && rawGear <= 9) {
            bmwGear = rawGear;
            bmwShowingGear = true;
        }
    } else if (typeof rawGear === 'string') {
        const gs = rawGear.trim().toUpperCase();
        const gm = gs.match(/^_?(\d)_P__?GANG$/);
        if (gm) {
            bmwGear = Number(gm[1]);
            bmwShowingGear = true;
        }
    }

    let program = null;
    if (rawProg !== null) {
        const p = PROGRAMS[rawProg];
        if (p) {
            program = p;
        } else if (rawProg === 0 || String(rawProg).toUpperCase() === 'DUNKELSCHALTUNG') {
            program = 'D';
        }
    }

    let stage = null;
    if (rawPos !== null) {
        stage = STAGES[rawPos] || null;
    }

    const raw = 'g=' + String(rawGear !== null ? rawGear : '-') +
        ',p=' + String(rawProg !== null ? rawProg : '-') +
        ',pos=' + String(rawPos !== null ? rawPos : '-');
    return { bmwShowingGear, bmwGear, program, stage, raw };
}

function decodeMDriveGearbox(v) {
    if (!v || typeof v !== 'object') return null;
    const rawProg = unwrapEnum(v.displayProgramGearbox);
    const rawDl = v.displayDriveLogicGearbox;
    const p = rawProg !== null ? PROGRAMS[rawProg] : undefined;
    // Genuine BMW M Drivelogic shift-speed bars (1/2/3 or DUENENMODUS); standard non-M cars send
    // 0/DUNKELSCHALTUNG, 15/SIGNAL_UNGUELTIG, or omit displayDriveLogicGearbox.
    let drivelogicActive = false;
    if (typeof rawDl === 'number' && isFinite(rawDl)) {
        drivelogicActive = (rawDl >= 1 && rawDl <= 3) || rawDl === 10;
    } else if (typeof rawDl === 'string') {
        const s = rawDl.trim().toUpperCase();
        drivelogicActive = s === '_1' || s === '_2' || s === '_3' || s === '1' || s === '2' || s === '3' || s === 'DUENENMODUS';
    } else if (rawDl && typeof rawDl === 'object') {
        const inner = rawDl.value !== undefined ? rawDl.value : rawDl.name;
        if (typeof inner === 'number' && isFinite(inner)) {
            drivelogicActive = (inner >= 1 && inner <= 3) || inner === 10;
        } else if (typeof inner === 'string') {
            const s = inner.trim().toUpperCase();
            drivelogicActive = s === '_1' || s === '_2' || s === '_3' || s === '1' || s === '2' || s === '3' || s === 'DUENENMODUS';
        }
    }
    const rawStr = 'prog=' + String(rawProg !== undefined ? rawProg : '-') +
        ',dl=' + String(rawDl !== undefined ? rawDl : '-');
    return { program: p || 'D', drivelogicActive, raw: rawStr };
}

function gearOf(x) {
    if (typeof x === 'number') {
        if (x >= 3 && x <= 12) return x - 2;
        if (x === 1) return -1;
        if (x === 2) return 0;
        return undefined;
    }
    return GEARS[x];
}

function stageOf(x) { return STAGES[x]; }

function programOf(o) {
    const keys = Object.keys(o || {});
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'statusActualGearDrive' || /StageDrive/.test(k) || !/select|lever|position|program|mode|range|manual|sport|tip/i.test(k)) continue;
        const v = o[k];
        if (v === true || v === 1) {
            if (/manual|tip/i.test(k)) return 'M';
            if (/sport/i.test(k)) return 'S';
            continue;
        }
        const x = String(v).toUpperCase();
        if (/NOT|INACTIVE|INVALID|SIGNAL|UNKNOWN|OFF|NO_/.test(x)) continue;
        if (/MANU|TIPP|^M$|^M_|_M$|^M\d/.test(x)) return 'M';
        if (/SPORT|^S$|_S$|^DS$/.test(x)) return 'S';
    }
    return undefined;
}

function selectionOf(x) {
    let n = typeof x === 'number' ? x : { N: 1, R: 2, P: 3, NP: 4 }[x];
    if (n === undefined && /^_\d$/.test(String(x))) n = 4 + Number(String(x).slice(1));
    if (n === 1) return { stage: 'N', gear: 0 };
    if (n === 2) return { stage: 'R', gear: -1 };
    if (n === 3) return { stage: 'P', gear: 0 };
    if (n === 4) return { stage: undefined, gear: 0 };
    if (n >= 5 && n <= 13) return { stage: 'D', gear: n - 4 };
    return undefined;
}

function driveModeOf(raw) {
    let v = unwrapEnum(raw);
    if (v === null || v === undefined) return null;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) v = Number(v.trim());
    if (typeof v === 'number') {
        // ActualValueModeDrivingExperience2 / DisplayModeDrivingExperience (BN2020 G30 schema):
        //   1..3: SPORT_DYNAMIC / SPORT_EXPERT / SPORT_INDIVIDUAL
        //   15..16, 23, 28: PHEV_SPORT_STANDARD / PHEV_SPORT_INDIVIDUAL / PHEV_SPORT_PLUS / BOOST
        if ((v >= 1 && v <= 3) || v === 15 || v === 16 || v === 23 || v === 28) return 'sport';
        //   7..9: ECO_PRO_* ; 18, 20..21: PHEV_HYBRID_ECO / PHEV_ELECTRIC_STANDARD / PHEV_ELECTRIC_INDIVIDUAL
        if ((v >= 7 && v <= 9) || v === 18 || v === 20 || v === 21) return 'eco';
        //   4..6, 10: COMFORT* / ADAPTIVE ; 17, 19, 22: PHEV_HYBRID_* / PHEV_BATTERYCONTROL
        if ((v >= 4 && v <= 6) || v === 10 || v === 17 || v === 19 || v === 22) return 'comfort';
        return null;
    }
    if (typeof v !== 'string') return null;
    const u = v.trim().toUpperCase();
    if (u.indexOf('SPORT') >= 0 || u.indexOf('BOOST') >= 0) return 'sport';
    if (u.indexOf('ECO') >= 0 || u.indexOf('ELECTRIC') >= 0) return 'eco';
    if (u.indexOf('COMFORT') >= 0 || u.indexOf('ADAPTIVE') >= 0 || u.indexOf('HYBRID') >= 0 || u.indexOf('BATTERYCONTROL') >= 0) return 'comfort';
    return null;
}

/**
 * Decode BMW TrafficSignDisplayControl.displayDriverAssistanceLongitudinal to detect when the
 * cluster is displaying an ACC / Cruise Control / Speed Limiter icon (active or standby).
 * In BMW iDrive 7 Sport mode, activating ACC puts the green cruise icon in the speed indicator's
 * original slot and shifts the digital speed digits downward into below_speed.
 */
function decodeAccLongitudinal(v) {
    if (!v || typeof v !== 'object') return null;
    const xcc = v.dispXCC && typeof v.dispXCC === 'object' ? v.dispXCC : null;
    const rawXccStatus = xcc ? unwrapEnum(xcc.dispXCCStatus) : null;
    const rawFnActive = xcc ? xcc.functionActive : undefined;
    const rawLong = unwrapEnum(v.activeFuncLongitudinal);
    const reqSpdObj = v.dispRequestedSpeed && typeof v.dispRequestedSpeed === 'object' ? v.dispRequestedSpeed : null;
    const rawReqSpd = reqSpdObj ? unwrapEnum(reqSpdObj.dispRequestedSpeedStatus) : null;
    const sldObj = v.dispSLD && typeof v.dispSLD === 'object' ? v.dispSLD : null;
    const rawSld = sldObj ? unwrapEnum(sldObj.dispSLDStatus) : null;

    const isXccStatusOn = (val) => {
        if (val === 1 || val === 2) return true;
        if (typeof val === 'string') {
            const u = val.trim().toUpperCase();
            return u === 'DISP_ACC' || u === 'DISP_XCC';
        }
        return false;
    };
    const isLongActive = (val) => {
        if (val === 1 || val === 3) return true;
        if (typeof val === 'string') {
            const u = val.trim().toUpperCase();
            return u === 'XCC_AKTIV' || u === 'SLD_AKTIV';
        }
        return false;
    };
    const isReqSpeedOn = (val) => {
        if (val === 1 || val === 2) return true;
        if (typeof val === 'string') {
            const u = val.trim().toUpperCase();
            return u === 'DISP_OF_REQUESTED_SPEED_STANDBY' || u === 'DISP_OF_REQUESTED_SPEED_ACTIVE';
        }
        return false;
    };
    const isSldOn = (val) => {
        if (val === 1 || val === 2) return true;
        if (typeof val === 'string') {
            const u = val.trim().toUpperCase();
            return u === 'SLD_STANDBY' || u === 'SLD_ACTIVE';
        }
        return false;
    };

    const fnActive = rawFnActive === true || rawFnActive === 1;
    const active = Boolean(
        isXccStatusOn(rawXccStatus) ||
        fnActive ||
        isLongActive(rawLong) ||
        isReqSpeedOn(rawReqSpd) ||
        isSldOn(rawSld)
    );
    const raw = 'xcc=' + String(rawXccStatus !== null && rawXccStatus !== undefined ? rawXccStatus : '-') +
        ',act=' + (fnActive ? 1 : 0) +
        ',fn=' + String(rawLong !== null && rawLong !== undefined ? rawLong : '-') +
        ',spd=' + String(rawReqSpd !== null && rawReqSpd !== undefined ? rawReqSpd : '-');
    return { active, raw };
}

function decodeAccSteeringWheel(v) {
    if (!v || typeof v !== 'object') return null;
    const disp = unwrapEnum(v.steeringWheelDisplay);
    if (disp === null || disp === undefined) return null;
    let active = false;
    if (disp === 1) active = true;
    else if (typeof disp === 'string') {
        const u = disp.trim().toUpperCase();
        active = u === 'DISPLAY';
    }
    return { active, raw: 'sw=' + String(disp) };
}

function decodeAccXad(v) {
    if (!v || typeof v !== 'object') return null;
    const gap = unwrapEnum(v.statusDisplayGapInformation);
    if (gap === null || gap === undefined) return null;
    let active = false;
    if (gap === 2) active = true;
    else if (typeof gap === 'string') {
        const u = gap.trim().toUpperCase();
        active = u === 'GAP_ACTIVE';
    }
    return { active, raw: 'xad=' + String(gap) };
}

function pad2(n) {
    const v = Math.max(0, Math.min(99, Math.round(n)));
    return v < 10 ? ('0' + v) : String(v);
}

function formatRemainDuration(mins) {
    if (typeof mins !== 'number' || !isFinite(mins) || mins <= 0) return '';
    const m = Math.round(mins);
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return h + 'h ' + rem + 'm';
    if (h > 0) return h + 'h';
    return rem + 'm';
}

function closeSub(s) {
    if (!s) return;
    try {
        if (typeof s.shutdown === 'function') s.shutdown();
    } catch (e) { /* ignore */ }
    try {
        if (typeof s.stop === 'function') s.stop();
    } catch (e) { /* ignore */ }
}

/**
 * Decode 12V auxiliary battery State of Charge (%) from `CDS.statusBattery2`.
 * `conditionBatteryChargingCondition` is UInt8 (0..100 %, 255 = invalid).
 */
function decodeStatusBattery2(v) {
    const raw = (v && typeof v === 'object') ? v.conditionBatteryChargingCondition : v;
    if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw > 100) return null;
    return raw;
}

/**
 * Decode interior cabin temperature from `Climate2.statusTemperatureInside`.
 * BMW IHKA `0x32E` Byte 3 (`UInt8`, 0..250 -> `raw * 0.1 + 6.0` degC = +6.0..+31.0 degC, 255 = invalid).
 */
function decodeCabinTemp(v) {
    const raw = (v && typeof v === 'object') ? v.temperatureInside : v;
    if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw >= 251) return null;
    const tempC = Math.round((raw * 0.1 + 6.0) * 10) / 10;
    return (tempC >= 6.0 && tempC <= 31.0) ? tempC : null;
}

function collectEntries(v, key, out) {
    const acc = out || [];
    if (!v || typeof v !== 'object') return acc;
    if (Object.prototype.hasOwnProperty.call(v, key)) {
        acc.push(v);
        return acc;
    }
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
        collectEntries(v[keys[i]], key, acc);
    }
    return acc;
}

function firstEntryVal(v, key) {
    const found = collectEntries(v, key, []);
    return found.length > 0 ? found[0][key] : undefined;
}

function createHvacState() {
    return {
        zonesOn: {},
        zonesAc: {},
        zonesMaxAc: {},
        zonesTargetC: {},
        acFront: null,
        maxAcFront: null,
        defrostFront: null,
        compressorCmd: null,
        compressorRaw: null,
        blower: null,
        programDR: null,
    };
}

function setZoneMapVal(map, zoneRaw, val) {
    const z = (zoneRaw === 'ALL_ZONES' || zoneRaw === 0 || zoneRaw === undefined || zoneRaw === null) ? '0' : String(zoneRaw);
    map[z] = val;
}

function anyZoneTrue(map) {
    const ks = Object.keys(map);
    if (!ks.length) return null;
    for (let i = 0; i < ks.length; i++) {
        if (map[ks[i]] === true) return true;
    }
    return false;
}

function primaryTargetTempC(map) {
    // Prefer DRIVER ('1' / 'DRIVER'), then ALL_ZONES ('0'), then PASSENGER ('2' / 'PASSENGER'), else first valid zone
    const pref = ['1', 'DRIVER', '0', 'ALL_ZONES', '2', 'PASSENGER'];
    for (let i = 0; i < pref.length; i++) {
        const v = map[pref[i]];
        if (typeof v === 'number' && isFinite(v) && v >= 14 && v <= 34) return v;
    }
    const ks = Object.keys(map);
    for (let i = 0; i < ks.length; i++) {
        const v = map[ks[i]];
        if (typeof v === 'number' && isFinite(v) && v >= 14 && v <= 34) return v;
    }
    return null;
}

function feedHvacClimateMaster(state, field, v) {
    if (!state || !v || typeof v !== 'object') return;
    if (field === 'statusClimateSystemOn') {
        collectEntries(v, 'airConditioningOn', []).forEach((e) => {
            if (typeof e.airConditioningOn === 'boolean') setZoneMapVal(state.zonesOn, e.operationZone, e.airConditioningOn);
        });
    } else if (field === 'statusAirCondAC') {
        collectEntries(v, 'acButton', []).forEach((e) => {
            if (typeof e.acButton === 'boolean') setZoneMapVal(state.zonesAc, e.operationZone, e.acButton);
        });
    } else if (field === 'statusAirCondMaxAC') {
        collectEntries(v, 'maxAirConditioning', []).forEach((e) => {
            if (typeof e.maxAirConditioning === 'boolean') setZoneMapVal(state.zonesMaxAc, e.operationZone, e.maxAirConditioning);
        });
        collectEntries(v, 'maxAC', []).forEach((e) => {
            if (typeof e.maxAC === 'boolean') setZoneMapVal(state.zonesMaxAc, e.operationZone, e.maxAC);
        });
    } else if (field === 'statusTemperature') {
        collectEntries(v, 'targetTemperature', []).forEach((e) => {
            const t = e.targetTemperature;
            if (typeof t === 'number' && isFinite(t) && t >= 14 && t <= 34) {
                setZoneMapVal(state.zonesTargetC, e.operationZone, t);
            }
        });
    }
}

function feedHvacClimate2(state, field, v) {
    if (!state || !v || typeof v !== 'object') return;
    const acEnum = (x) => (x === 1 || x === 'KLIMAANLAGE_EIN' || x === 'MAX_AC_EIN' || x === 'DEFROST_EIN' ||
        x === 'KLIMAKOMPRESSOR_EINSCHALTEN__S__EIN' ? true
        : (x === 0 || x === 'KLIMAANLAGE_AUS' || x === 'MAX_AC_AUS' || x === 'DEFROST_AUS' ||
            x === 'KLIMAKOMPRESSOR_AUSSCHALTEN__S__AUS' ? false : null));
    if (field === 'statusACFront') {
        const b = acEnum(firstEntryVal(v, 'statusAircon'));
        if (b !== null) state.acFront = b;
    } else if (field === 'statusACFrontFunctions') {
        const m = acEnum(firstEntryVal(v, 'statusMaximumAircon'));
        if (m !== null) state.maxAcFront = m;
        const d = acEnum(firstEntryVal(v, 'statusDefrost'));
        if (d !== null) state.defrostFront = d;
        const ac = acEnum(firstEntryVal(v, 'statusAC'));
        if (ac !== null) state.acFront = ac;
        const cmd = acEnum(firstEntryVal(v, 'statusAirconFront'));
        if (cmd !== null) state.compressorCmd = cmd;
    } else if (field === 'statusActualValuePowerACCompressor') {
        const p = firstEntryVal(v, 'actualValuePowerACCompressor');
        if (typeof p === 'number' && isFinite(p) && p >= 0 && p < 255) {
            state.compressorRaw = p;
        }
    } else if (field === 'statusAirConditionDRStatus') {
        const b = firstEntryVal(v, 'statusBlowerSettingDR');
        if (typeof b === 'number' && isFinite(b) && b >= 0 && b < 255) state.blower = b;
        const prog = firstEntryVal(v, 'statusAirInjectionManifoldProgramDR');
        if (prog !== undefined && prog !== null && prog !== 63 && prog !== 'SIGNAL_UNGUELTIG') {
            state.programDR = prog;
        }
    }
}

/**
 * Classify active HVAC thermal mode from BMW `Climate2` + `ClimateMaster` signals:
 *   - `'cooling'` -> AC cooling active (renders Cabin Temp in icy blue)
 *   - `'heating'` -> Cabin heating / defrost active (renders Cabin Temp in warm orange)
 *   - `'fan'`     -> Ventilation / fan-only (renders Cabin Temp in crisp white)
 *   - `'off'`     -> HVAC off (renders Cabin Temp in crisp white)
 *   - `null`      -> Unknown / no HVAC status signals received (renders Cabin Temp in crisp white)
 */
function resolveHvacMode(state, cabinTempC) {
    if (!state || typeof state !== 'object') return null;

    const prog = state.programDR;
    const isProgOff = prog === 43 || prog === 'OFF';
    const zOn = anyZoneTrue(state.zonesOn);
    if (isProgOff || zOn === false || (zOn === null && state.blower === 0)) {
        return 'off';
    }

    const zAc = anyZoneTrue(state.zonesAc);
    const zMax = anyZoneTrue(state.zonesMaxAc);
    const maxAc = zMax === true || state.maxAcFront === true || prog === 41 || prog === 'MAX_AC';
    const defrost = state.defrostFront === true || prog === 42 || prog === 'DEFROST';
    const heatProg = prog === 21 || prog === 'HEAT';
    const ventProg = prog === 18 || prog === 'VENT';
    const acButton = zAc !== null ? zAc : state.acFront;
    const compPowerOn = typeof state.compressorRaw === 'number' && state.compressorRaw > 0 && state.compressorRaw < 255;
    const compExplicitOff = state.compressorCmd === false && state.compressorRaw === 0;

    const systemActive = zOn === true ||
        (typeof state.blower === 'number' && state.blower > 0 && state.blower < 255) ||
        maxAc || defrost || heatProg || ventProg || acButton === true || compPowerOn;
    if (!systemActive) return null;

    const targetC = primaryTargetTempC(state.zonesTargetC);
    const hasCabin = typeof cabinTempC === 'number' && isFinite(cabinTempC);

    if (maxAc || (targetC !== null && targetC <= 16.0 && acButton !== false)) {
        return 'cooling';
    }
    if (heatProg || defrost || (targetC !== null && targetC >= 28.0)) {
        return 'heating';
    }
    if (targetC !== null && hasCabin) {
        if (targetC >= cabinTempC + 1.2) {
            return 'heating';
        }
        if (targetC <= cabinTempC - 1.0 && (acButton === true || state.compressorCmd === true || compPowerOn)) {
            return 'cooling';
        }
    }
    if (ventProg && !compPowerOn && acButton !== true) {
        return 'fan';
    }
    if ((acButton === true || state.compressorCmd === true || compPowerOn) && !compExplicitOff) {
        return 'cooling';
    }
    if (acButton === false || compExplicitOff || zOn === true || (typeof state.blower === 'number' && state.blower > 0)) {
        return 'fan';
    }
    return null;
}

const LEAD_STALE_MS = 2500;

/**
 * Tracks radar/camera lead vehicle distance, time-headway, and closing/opening speed
 * from `de.bmw.dass.GapVehicleAhead` (`GapVehicleDrivingAhead`, `DataFrontVehicle`, `DataFrontVehicleExtended`).
 */
class LeadVehicleTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.objId = null;
        this.gapM = null;
        this.relSpeedKmh = null;
        this.vehType = null;
        this.status = 'idle';
        this.rawGap8 = null;
        this.rawGapX = null;
        this.rawSpeedX = null;
        this.lastValidMs = 0;
        this._refGapM = null;
        this._refMs = 0;
    }

    _clearTarget(reason) {
        this.gapM = null;
        this.relSpeedKmh = null;
        this.lastValidMs = 0;
        this._refGapM = null;
        this._refMs = 0;
        this.status = reason || 'none';
    }

    _updateDistance(gapM, objId, nowMs) {
        if (typeof gapM !== 'number' || !isFinite(gapM) || gapM < 0.4 || gapM > 260) return;
        const sameObj = (objId === null || this.objId === null || objId === this.objId);
        if (!sameObj) {
            this.relSpeedKmh = null;
            this._refGapM = gapM;
            this._refMs = nowMs;
        } else if (this._refGapM !== null && this._refMs > 0) {
            const dtMs = nowMs - this._refMs;
            if (dtMs >= 240 && dtMs <= 2200) {
                const instKmh = ((gapM - this._refGapM) / (dtMs / 1000)) * 3.6;
                if (isFinite(instKmh) && Math.abs(instKmh) <= 140) {
                    this.relSpeedKmh = this.relSpeedKmh === null
                        ? instKmh
                        : (this.relSpeedKmh * 0.62 + instKmh * 0.38);
                }
                this._refGapM = gapM;
                this._refMs = nowMs;
            } else if (dtMs > 2200 || dtMs < 0) {
                this._refGapM = gapM;
                this._refMs = nowMs;
            }
        } else {
            this._refGapM = gapM;
            this._refMs = nowMs;
        }
        if (objId !== null) this.objId = objId;
        this.gapM = gapM;
        this.lastValidMs = nowMs;
    }

    feedGapAhead(v, nowMs) {
        if (!v || typeof v !== 'object') return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const st = v.statusMeasurementVehicleDrivingAhead;
        const g8 = v.gapVehicleDrivingAhead;
        if (typeof g8 === 'number') this.rawGap8 = g8;
        const vt = v.vehicleTypeVehicleDrivingAhead;
        if (vt !== undefined && vt !== null) this.vehType = String(vt);

        const isNoTarget = st === 0 || st === 'KEIN_ELEMENT_GEMESSEN' ||
            (typeof st === 'string' && /KEIN_ELEMENT|UNGUELTIG|FEHLER/.test(st)) ||
            (typeof st === 'number' && st >= 5);
        if (isNoTarget) {
            // Only clear if high-rate DataFrontVehicle hasn't reported a fresh valid object in the last 600ms
            if (now - this.lastValidMs > 600 || this.rawGapX === null || this.rawGapX >= 4090) {
                this._clearTarget(String(st));
            }
            return;
        }

        const isMeasured = st === 1 || st === 2 || st === 3 || st === 4 ||
            (typeof st === 'string' && /ELEMENT.*GEMESSEN|ELEMENT_PRAEDIZIERT/.test(st));
        if (isMeasured) {
            this.status = String(st);
            // Prefer high-resolution DataFrontVehicle.frontVehicleGapX when fresh; otherwise use gapVehicleDrivingAhead (m)
            const hasFreshFrontX = this.rawGapX !== null && this.rawGapX > 0 && this.rawGapX < 4090 && (now - this.lastValidMs < 900);
            if (!hasFreshFrontX && typeof g8 === 'number' && g8 > 0 && g8 < 250) {
                this._updateDistance(g8, this.objId, now);
            }
        }
    }

    feedDataFront(v, nowMs) {
        if (!v || typeof v !== 'object') return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const q = v.qualifierEventDataFunctionFrontVehicle;
        const oid = typeof v.frontVehicleObjectID === 'number' ? v.frontVehicleObjectID : null;
        const gx = typeof v.frontVehicleGapX === 'number' ? v.frontVehicleGapX : null;
        const sx = typeof v.frontVehicleSpeedX === 'number' ? v.frontVehicleSpeedX : null;

        if (gx !== null) this.rawGapX = gx;
        if (sx !== null) this.rawSpeedX = sx;

        const qInvalid = q === 2 || q === 15 ||
            (typeof q === 'string' && /NOT_AVAILABLE|UNBEFUELLT|INVALID/.test(q));
        if (qInvalid || (oid !== null && oid >= 250) || (gx !== null && (gx <= 0 || gx >= 4090))) {
            this._clearTarget(qInvalid ? String(q) : 'no_obj');
            return;
        }

        if (gx !== null && gx > 0 && gx < 4090) {
            this.status = q !== undefined ? String(q) : 'front_ok';
            this._updateDistance(gx * 0.0625, oid, now);
        }
    }

    feedDataFrontExt(v) {
        if (!v || typeof v !== 'object') return;
        const ot = v.frontVehicleExtendedObjectType;
        if (ot !== undefined && ot !== null && ot !== 0 && ot !== 'KEIN_OBJEKT' && ot !== 'SIGNAL_UNBEFUELLT') {
            this.vehType = String(ot);
        }
    }

    snapshot(egoSpeedKmh, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const active = this.gapM !== null && this.lastValidMs > 0 && (now - this.lastValidMs <= LEAD_STALE_MS);
        if (!active) {
            return {
                active: false,
                gapM: null,
                headwaySec: null,
                relSpeedKmh: null,
                objId: this.objId,
                vehType: this.vehType,
                rawGap8: this.rawGap8,
                rawGapX: this.rawGapX,
                rawSpeedX: this.rawSpeedX,
                status: this.status,
            };
        }
        const spd = (typeof egoSpeedKmh === 'number' && isFinite(egoSpeedKmh)) ? egoSpeedKmh : 0;
        let headwaySec = null;
        if (spd >= 12) {
            const rawHw = this.gapM / (spd / 3.6);
            if (isFinite(rawHw) && rawHw > 0) {
                headwaySec = Math.max(0.1, Math.min(9.9, rawHw));
            }
        }
        return {
            active: true,
            gapM: this.gapM,
            headwaySec,
            relSpeedKmh: this.relSpeedKmh,
            objId: this.objId,
            vehType: this.vehType,
            rawGap8: this.rawGap8,
            rawGapX: this.rawGapX,
            rawSpeedX: this.rawSpeedX,
            status: this.status,
        };
    }
}

/**
 * Derive signed UTC offset (minutes, snapped to 15-min timezone increments) by comparing
 * a local H:M clock against JS UTC time. Used only when no full year/month/day is available.
 */
function calcCarClockOffsetMin(hour, minute, nowMs) {
    if (typeof hour !== 'number' || typeof minute !== 'number' ||
        !isFinite(hour) || !isFinite(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return null;
    }
    const dUtc = new Date(typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now());
    const utcMin = dUtc.getUTCHours() * 60 + dUtc.getUTCMinutes();
    const carMin = Math.floor(hour) * 60 + Math.floor(minute);
    let diff = ((carMin - utcMin) % 1440 + 1440) % 1440;
    if (diff > 720) diff -= 1440;
    const snapped = Math.round(diff / 15) * 15;
    return (snapped >= -720 && snapped <= 840) ? snapped : null;
}

/**
 * Derive exact signed UTC offset (minutes, snapped to 15-min increments) from a full local
 * date+time struct. Strictly rejects uninitialized zero structs (`year=0, hour=0, minute=0`)
 * or 0xFF/0xFFFF invalid sentinels so `AutoTime.current` can never compute a bogus offset!
 */
function calcFullLocalDateOffsetMin(year, month, day, hour, minute, second, nowMs) {
    if (typeof year !== 'number' || !isFinite(year) || year < 2020 || year > 2099) return null;
    if (typeof month !== 'number' || !isFinite(month) || month < 1 || month > 12) return null;
    if (typeof day !== 'number' || !isFinite(day) || day < 1 || day > 31) return null;
    if (typeof hour !== 'number' || !isFinite(hour) || hour < 0 || hour > 23) return null;
    if (typeof minute !== 'number' || !isFinite(minute) || minute < 0 || minute > 59) return null;
    const sec = (typeof second === 'number' && isFinite(second) && second >= 0 && second <= 59) ? Math.floor(second) : 0;
    const refMs = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const localAsUtcMs = Date.UTC(Math.floor(year), Math.floor(month) - 1, Math.floor(day), Math.floor(hour), Math.floor(minute), sec);
    const diffMin = (localAsUtcMs - refMs) / 60000;
    if (!isFinite(diffMin) || diffMin < -780 || diffMin > 870) return null;
    const snapped = Math.round(diffMin / 15) * 15;
    return (snapped >= -720 && snapped <= 840) ? snapped : null;
}

function calcAutoTimeOffsetMin(v, nowMs) {
    if (!v || typeof v !== 'object') return null;
    const tm = v.time;
    const dt = v.date;
    if (!tm || typeof tm !== 'object' || !dt || typeof dt !== 'object') return null;
    return calcFullLocalDateOffsetMin(dt.year, dt.month, dt.day, tm.hour, tm.minute, tm.second, nowMs);
}

function calcKombiShowTimeOffsetMin(v, nowMs) {
    if (!v || typeof v !== 'object') return null;
    // statusDisplayClockTimeDate === 15 or displayHour >= 24 means invalid/uninitialized
    if (v.statusDisplayClockTimeDate === 15) return null;
    return calcFullLocalDateOffsetMin(
        v.displayDateYear,
        v.displayDateMonth,
        v.displayDateDay,
        v.displayHour,
        v.displayMinute,
        v.displaySecond,
        nowMs
    );
}

/**
 * Parse `de.bmw.infotainment.hmi.commontypes.CommonTypes.TimeZone` (both string names like
 * `'UTC_MINUS_0800_1'` / `'UTC_PLUS_0530'` and numeric enum values `1..87`).
 */
function parseHmiTimeZoneOffsetMin(v) {
    let raw = v;
    if (raw && typeof raw === 'object') {
        raw = raw.name !== undefined ? raw.name : (raw.value !== undefined ? raw.value : raw.currentTimeZone);
    }
    if (typeof raw === 'string') {
        const u = raw.trim().toUpperCase();
        if (!u || u === 'UNKNOWN') return null;
        if (/^UTC_0000/.test(u)) return 0;
        const m = u.match(/^UTC_(MINUS|PLUS)_(\d{2})(\d{2})/);
        if (m) {
            const sign = m[1] === 'MINUS' ? -1 : 1;
            return sign * ( parseInt(m[2], 10) * 60 + parseInt(m[3], 10) );
        }
        if (/^\d+$/.test(u)) raw = parseInt(u, 10);
    }
    if (typeof raw === 'number' && isFinite(raw)) {
        const n = Math.round(raw);
        if (n <= 0 || n > 87) return null;
        if (n === 1) return -660;
        if (n === 2) return -600;
        if (n === 3) return -540;
        if (n >= 4 && n <= 6) return -480;
        if (n >= 7 && n <= 10) return -420;
        if (n >= 11 && n <= 15) return -360;
        if (n >= 16 && n <= 19) return -300;
        if (n === 20) return -270;
        if (n >= 21 && n <= 27) return -240;
        if (n === 28) return -210;
        if (n >= 29 && n <= 33) return -180;
        if (n >= 34 && n <= 35) return -60;
        if (n >= 36 && n <= 38) return 0;
        if (n >= 39 && n <= 42) return 60;
        if (n >= 43 && n <= 52) return 120;
        if (n >= 53 && n <= 54) return 180;
        if (n === 55) return 210;
        if (n >= 56 && n <= 60) return 240;
        if (n >= 61 && n <= 63) return 300;
        if (n === 64) return 330;
        if (n === 65) return 345;
        if (n >= 66 && n <= 67) return 360;
        if (n === 68) return 390;
        if (n >= 69 && n <= 70) return 420;
        if (n >= 71 && n <= 73) return 480;
        if (n >= 74 && n <= 75) return 540;
        if (n >= 76 && n <= 77) return 570;
        if (n >= 78 && n <= 82) return 600;
        if (n >= 83 && n <= 84) return 660;
        if (n >= 85 && n <= 87) return 720;
    }
    return null;
}

function localHmFromMs(ms, localOffsetMin) {
    if (typeof localOffsetMin === 'number' && isFinite(localOffsetMin)) {
        const d = new Date(ms + localOffsetMin * 60000);
        return { h: d.getUTCHours(), m: d.getUTCMinutes() };
    }
    const d = new Date(ms);
    return { h: d.getHours(), m: d.getMinutes() };
}

/**
 * Derive PHEV/BEV plug-in charging session state, charging speed (kW / A), and estimated finish time
 * from BMW `Vehicle` + `Charging` SOME/IP signals with stationary shore-power (-kW at P, 0 mph) fallback.
 */
function computeChargingState(raw, ctx, nowMs) {
    const r = raw || {};
    const c = ctx || {};
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const speedKmh = typeof c.speedKmh === 'number' && isFinite(c.speedKmh) ? c.speedKmh : null;
    const rpm = typeof c.rpm === 'number' && isFinite(c.rpm) ? c.rpm : 0;
    const hvKw = typeof c.hvKw === 'number' && isFinite(c.hvKw) ? c.hvKw : null;
    const soc = typeof c.soc === 'number' && isFinite(c.soc) ? c.soc : null;
    const stage = c.stage || null;
    const localOffsetMin = (typeof c.localOffsetMin === 'number' && isFinite(c.localOffsetMin)) ? c.localOffsetMin : null;

    const notStationary = (speedKmh !== null && speedKmh >= 1.5) || stage === 'D' || stage === 'R';
    if (notStationary) {
        r._shorePowerSince = 0;
        r._sessionKwh = 0;
        r._lastIntMs = 0;
        r._startSoc = null;
        r._smoothChargeKw = null;
        r._smoothKwMs = 0;
        r._lastEstMin = null;
        return {
            active: false,
            plugConnected: false,
            plugLocked: false,
            phases: null,
            preconActive: false,
            addedKwh: null,
            source: 'driving',
            chargeKw: null,
            maxAmps: null,
            targetSoc: typeof r.targetSoc === 'number' ? r.targetSoc : 100,
            remainMin: null,
            remainText: '',
            finishTimeText: '--:--',
        };
    }

    let plugConnected = null;
    if (r.wirePlugged === true || r.dcPlugged === true || r.plugLocked === true ||
        (typeof r.chargeMethod === 'number' && r.chargeMethod > 0 && r.chargeMethod < 200)) {
        plugConnected = true;
    } else if (r.wirePlugged === false && r.dcPlugged !== true) {
        plugConnected = false;
    }

    if (plugConnected === false) {
        r._sessionKwh = 0;
        r._lastIntMs = 0;
        r._startSoc = null;
        r._smoothChargeKw = null;
        r._smoothKwMs = 0;
        r._lastEstMin = null;
    }

    const stationaryShoreCandidate = (stage === 'P' || !stage) && rpm < 100 && hvKw !== null && hvKw <= -0.65 && plugConnected !== false;
    let shorePowerActive = false;
    if (stationaryShoreCandidate) {
        if (!r._shorePowerSince) r._shorePowerSince = now;
        if (plugConnected === true || (now - r._shorePowerSince >= 1500)) {
            shorePowerActive = true;
        }
    } else {
        r._shorePowerSince = 0;
    }

    const lsc = r.lscStatus || null; // 'active' | 'init' | 'paused' | 'done' | 'error' | 'none'
    const isLscActive = lsc === 'active' || lsc === 'init';
    const isLscStopped = lsc === 'done' || lsc === 'none' || lsc === 'error';

    let remainMin = (typeof r.residualMin === 'number' && isFinite(r.residualMin) && r.residualMin > 0 && r.residualMin <= 2880)
        ? Math.round(r.residualMin)
        : ((typeof r.predDurMin === 'number' && isFinite(r.predDurMin) && r.predDurMin > 0 && r.predDurMin <= 2880)
            ? Math.round(r.predDurMin) : null);

    const hasClock = typeof r.endHour === 'number' && r.endHour >= 0 && r.endHour <= 23 &&
        typeof r.endMin === 'number' && r.endMin >= 0 && r.endMin <= 59;

    const active = Boolean(
        isLscActive ||
        shorePowerActive ||
        (plugConnected === true && !isLscStopped && ((hvKw !== null && hvKw <= -0.3) || remainMin > 0 || hasClock))
    );

    const targetSoc = (typeof r.targetSoc === 'number' && isFinite(r.targetSoc) && r.targetSoc >= 10 && r.targetSoc <= 100)
        ? Math.round(r.targetSoc) : 100;
    const chargeKw = (active && hvKw !== null && hvKw < -0.05) ? Math.abs(hvKw) : null;

    // Smooth charging power (~25s EMA) for stable fallback finish-time / remaining-time estimates
    if (active && chargeKw !== null && chargeKw >= 0.35) {
        if (typeof r._smoothChargeKw !== 'number' || !isFinite(r._smoothChargeKw) || !r._smoothKwMs || now - r._smoothKwMs > 60000) {
            r._smoothChargeKw = chargeKw;
        } else {
            const dtS = Math.max(0.05, Math.min(10, (now - r._smoothKwMs) / 1000));
            const alpha = dtS / (25 + dtS);
            r._smoothChargeKw += (chargeKw - r._smoothChargeKw) * alpha;
        }
        r._smoothKwMs = now;
    } else if (!active) {
        r._smoothChargeKw = null;
        r._smoothKwMs = 0;
        r._lastEstMin = null;
    }

    // Integrate session kWh added while plugged in (and cross-check SoC rise across MGU sleep)
    if (active || plugConnected === true) {
        if (typeof r._sessionKwh !== 'number' || !isFinite(r._sessionKwh)) r._sessionKwh = 0;
        if (soc !== null && (r._startSoc === null || r._startSoc === undefined)) {
            r._startSoc = soc;
        }
        if (active && chargeKw !== null && r._lastIntMs > 0) {
            const dtMs = now - r._lastIntMs;
            if (dtMs > 0 && dtMs <= 30000) {
                r._sessionKwh += chargeKw * (dtMs / 3600000);
            }
        }
        if (active) r._lastIntMs = now;
        else r._lastIntMs = 0;
    } else {
        r._lastIntMs = 0;
    }

    let addedKwh = null;
    if (active || plugConnected === true) {
        const intKwh = typeof r._sessionKwh === 'number' ? r._sessionKwh : 0;
        const socDeltaKwh = (soc !== null && typeof r._startSoc === 'number' && soc > r._startSoc)
            ? ((soc - r._startSoc) / 100) * 10.8 : 0;
        addedKwh = Math.max(intKwh, socDeltaKwh);
    }

    if (active && remainMin === null && hasClock) {
        const locNow = localHmFromMs(now, localOffsetMin);
        const nowMin = locNow.h * 60 + locNow.m;
        let tgtMin = r.endHour * 60 + r.endMin;
        if (tgtMin + 10 < nowMin) tgtMin += 1440;
        const diff = tgtMin - nowMin;
        if (diff > 0 && diff <= 2880) remainMin = diff;
    }

    const estKw = (typeof r._smoothChargeKw === 'number' && isFinite(r._smoothChargeKw) && r._smoothChargeKw >= 0.4)
        ? r._smoothChargeKw : chargeKw;
    if (active && remainMin === null && estKw !== null && estKw >= 0.4 && soc !== null && soc < targetSoc) {
        // Fallback estimate using G30 530e net HV pack energy (~10.8 kWh) & 96% charger-to-pack efficiency
        const rawEstMin = ((targetSoc - soc) / 100) * 10.8 / (estKw * 0.96) * 60;
        let estMin = Math.round(rawEstMin);
        // 1-minute deadband so Est. Finish never jitters between adjacent minutes on small kW wobbles
        if (typeof r._lastEstMin === 'number' && Math.abs(rawEstMin - r._lastEstMin) < 1.35) {
            estMin = r._lastEstMin;
        } else {
            r._lastEstMin = estMin;
        }
        if (estMin >= 1 && estMin <= 2880) remainMin = estMin;
    }

    let finishTimeText = '--:--';
    if (active) {
        if (hasClock) {
            finishTimeText = pad2(r.endHour) + ':' + pad2(r.endMin);
        } else if (remainMin !== null && remainMin > 0) {
            const finLoc = localHmFromMs(now + remainMin * 60000, localOffsetMin);
            finishTimeText = pad2(finLoc.h) + ':' + pad2(finLoc.m);
        } else if (soc !== null && soc >= targetSoc - 0.5) {
            finishTimeText = 'FULL';
        }
    }

    let source = 'idle';
    if (active) {
        source = isLscActive ? 'bmw_lsc' : (plugConnected === true ? 'bmw_plug' : 'shore_kw');
    } else if (plugConnected === true) {
        source = lsc === 'done' ? 'complete' : (lsc === 'paused' ? 'paused' : 'plugged_idle');
    }

    return {
        active,
        plugConnected: plugConnected === true || shorePowerActive,
        plugLocked: Boolean(r.plugLocked),
        phases: (typeof r.phases === 'number' && r.phases >= 1 && r.phases <= 3) ? r.phases : null,
        preconActive: Boolean(r.preconActive),
        addedKwh,
        source,
        lscStatus: lsc,
        chargeKw,
        maxAmps: (typeof r.maxAmps === 'number' && isFinite(r.maxAmps) && r.maxAmps > 0 && r.maxAmps <= 80) ? Math.round(r.maxAmps) : null,
        targetSoc,
        remainMin,
        remainText: active ? formatRemainDuration(remainMin) : '',
        finishTimeText,
    };
}

function bcToL100(rawVal, unitVal) {
    if (typeof rawVal !== 'number' || !isFinite(rawVal) || rawVal <= 0 || rawVal >= 6553) return null;
    if (unitVal === 7) return null; // SIGNAL_UNGUELTIG
    if (unitVal === 3) return 235.214583 / rawVal; // VERBRAUCH_IN_MPG_US / CONSUMPTION_US
    if (unitVal === 2) return 282.480936 / rawVal; // VERBRAUCH_IN_MPG_UK / CONSUMPTION_UK
    if (unitVal === 4) return 100 / rawVal;        // VERBRAUCH_IN_KM_S_L / CONSUMPTION_KML
    const u = String(unitVal || '').toUpperCase();
    if (/UNGUELTIG|UNBEFUELLT|INVALID/.test(u)) return null;
    if (/MPG_?_?US|CONSUMPTION_US/.test(u)) return 235.214583 / rawVal;
    if (/MPG_?_?UK|CONSUMPTION_UK/.test(u)) return 282.480936 / rawVal;
    if (/KM_?_?S_?_?L|CONSUMPTION_KML/.test(u)) return 100 / rawVal;
    return rawVal; // VERBRAUCH_IN_L_S_100KM / CONSUMPTION_KM (1)
}

function resolveEvUnitKind(unitVal, isResetLogic) {
    if (typeof unitVal === 'string') {
        const u = unitVal.trim().toUpperCase();
        if (!u || /UNGUELTIG|UNBEFUELLT|INVALID|DEFAULT/.test(u)) return null;
        if (/KWH_?_?(?:PER_?)?100MI/.test(u)) return 'kwh_100mi';
        if (/WH_?_?(?:S_?_?)?MI/.test(u)) return 'wh_mi';
        if (/WH_?_?(?:S_?_?)?KM|^WH$/.test(u)) return 'wh_km';
        if (/MI_?_?(?:S_?_?)?KWH|^MI$/.test(u)) return 'mi_kwh';
        if (/KM_?_?(?:S_?_?)?KWH|^KM$/.test(u)) return 'km_kwh';
        if (/KWH_?_?(?:S_?_?)?100KM|^KWH$/.test(u)) return 'kwh_100km';
        return null;
    }
    if (typeof unitVal === 'number' && isFinite(unitVal)) {
        if (unitVal === 1) return 'kwh_100km';
        if (unitVal === 2) return 'mi_kwh';
        if (unitVal === 3) return 'km_kwh';
        if (unitVal === 4) return 'wh_km';
        if (isResetLogic) {
            if (unitVal === 5) return 'kwh_100mi';
            if (unitVal === 6) return 'wh_mi';
        } else {
            if (unitVal === 5) return 'wh_mi';
            if (unitVal === 6) return 'kwh_100mi';
        }
    }
    return null;
}

/**
 * Decode BMW onboard-computer electric consumption into canonical km/kWh.
 * Supports KombiIF (with CommaPositionValueBC) and ResetLogic / ResetLogic3 units.
 */
function bcEvToKmPerKwh(rawInt, unitVal, commaPos, isResetLogic, fallbackEvUnit) {
    if (typeof rawInt !== 'number' || !isFinite(rawInt) || rawInt <= 0) return null;
    if ((rawInt >= 4093 && rawInt <= 4095) || rawInt >= 0xFFFFFFF0) return null;
    if (rawInt >= 65530 && rawInt <= 65535) return null;

    const kind = resolveEvUnitKind(unitVal, Boolean(isResetLogic)) || fallbackEvUnit || 'kwh_100km';
    let div = 10;
    if (commaPos === 0 || commaPos === 'KEIN_KOMMA') div = 1;
    else if (commaPos === 1 || commaPos === 'KOMMAPOS_AUF_POS_1') div = 10;
    else if (commaPos === 2 || commaPos === 'KOMMAPOS_AUF_POS_2') div = 100;
    else if (kind === 'wh_km' || kind === 'wh_mi') div = 1;

    let val = rawInt / div;
    if (commaPos === undefined || commaPos === null || commaPos === 3 || commaPos === 'SIGNAL_UNBEFUELLT') {
        // Self-guard if ResetLogic sends hundredths for mi/kWh or km/kWh (e.g. 340 -> 3.40 mi/kWh)
        if (kind === 'mi_kwh' && val > 15 && val <= 150) val /= 10;
        else if (kind === 'km_kwh' && val > 24 && val <= 240) val /= 10;
        else if ((kind === 'kwh_100km' || kind === 'kwh_100mi') && val > 120 && val <= 1200) val /= 10;
    }
    if (!(val > 0)) return null;

    let kmPerKwh = null;
    if (kind === 'mi_kwh') kmPerKwh = val * 1.609344;
    else if (kind === 'km_kwh') kmPerKwh = val;
    else if (kind === 'kwh_100km') kmPerKwh = 100 / val;
    else if (kind === 'kwh_100mi') kmPerKwh = 160.9344 / val;
    else if (kind === 'wh_km') kmPerKwh = 1000 / val;
    else if (kind === 'wh_mi') kmPerKwh = 1609.344 / val;

    if (typeof kmPerKwh !== 'number' || !isFinite(kmPerKwh) || kmPerKwh < 0.4 || kmPerKwh > 25) return null;
    return kmPerKwh;
}

const RESET_OPTION_META = {
    1: { code: 1, id: 'individual', label: 'INDIVIDUAL' },
    2: { code: 2, id: 'refuel', label: 'SINCE REFUEL' },
    3: { code: 3, id: 'charge', label: 'SINCE CHARGE' },
    4: { code: 4, id: 'trip', label: 'SINCE START' },
    5: { code: 5, id: 'factory', label: 'SINCE FACTORY' },
    6: { code: 6, id: 'average', label: 'AVERAGE' },
    INDIVIDUAL: { code: 1, id: 'individual', label: 'INDIVIDUAL' },
    REFUEL: { code: 2, id: 'refuel', label: 'SINCE REFUEL' },
    CHARGE: { code: 3, id: 'charge', label: 'SINCE CHARGE' },
    STARTOFDRIVING: { code: 4, id: 'trip', label: 'SINCE START' },
    LONGTERM: { code: 5, id: 'factory', label: 'SINCE FACTORY' },
    AVERAGE: { code: 6, id: 'average', label: 'AVERAGE' },
};

function decodeResetOption(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'number' && RESET_OPTION_META[raw]) return RESET_OPTION_META[raw];
    if (typeof raw === 'string') {
        const key = raw.trim().toUpperCase();
        if (RESET_OPTION_META[key]) return RESET_OPTION_META[key];
        const n = Number(key);
        if (isFinite(n) && RESET_OPTION_META[n]) return RESET_OPTION_META[n];
    }
    return null;
}

/**
 * Decode BMW ResetLogic3.bcDataAll / ResetLogic.bcDataAll / ResetLogic.averageConsumption
 * into active Car Status range selection + canonical fuel (L/100km) & electric (km/kWh) averages.
 *
 * Never invents a hardcoded 'SINCE START' label when BMW's active selection is unavailable,
 * encoded as a multi-bit bitfield, or contradicted by live KombiIF BC1 averages.
 */
function decodeResetLogicData(v, fallbackUnits, opts) {
    if (!v || typeof v !== 'object') return null;
    const fb = fallbackUnits || {};
    const o = opts || {};
    const fbFuelEnum = fb.fuelEffUnit === 'mpg_us' ? 3 : (fb.fuelEffUnit === 'mpg_uk' ? 2 : (fb.fuelEffUnit === 'km_l' ? 4 : 1));
    const fbEvKind = fb.evEffUnit || 'mi_kwh';

    const list = Array.isArray(v.bcData3) ? v.bcData3 : (Array.isArray(v.bcData) ? v.bcData : null);
    if (list && list.length > 0) {
        const unitsObj = (v.bcUnits && typeof v.bcUnits === 'object') ? v.bcUnits : {};
        const fuelUnitRaw = unitsObj.averageConsumptionCombustion !== undefined
            ? unitsObj.averageConsumptionCombustion
            : unitsObj.consumption;
        const fuelUnit = (fuelUnitRaw !== undefined && fuelUnitRaw !== 0 && fuelUnitRaw !== 'DEFAULT')
            ? fuelUnitRaw : fbFuelEnum;
        const evUnitRaw = unitsObj.averageConsumptionElectric !== undefined
            ? unitsObj.averageConsumptionElectric
            : unitsObj.electricConsumption;
        const isMiles = unitsObj.tachoDigital === 2 || unitsObj.tachoDigital === 'MILES' ||
            ((unitsObj.tachoDigital === undefined || unitsObj.tachoDigital === 0 || unitsObj.tachoDigital === 'DEFAULT') && fb.distUnit === 'mi');
        const distScale = isMiles ? (0.1 * 1.609344) : 0.1;

        const parseEntry = (entry) => {
            if (!entry || typeof entry !== 'object') return null;
            const meta = decodeResetOption(entry.resetOption);
            const rawFuel = entry.consumptionCombustionAverageDigit !== undefined
                ? entry.consumptionCombustionAverageDigit : entry.consumptionAverage;
            const rawEv = entry.consumptionElectricAverageDigit !== undefined
                ? entry.consumptionElectricAverageDigit : entry.consumptionElectricAverage;
            const fuelValid = typeof rawFuel === 'number' && isFinite(rawFuel) && rawFuel > 0 &&
                !(rawFuel >= 4090 && rawFuel <= 4095) && rawFuel < 65530;
            const rawL100 = fuelValid ? bcToL100(rawFuel * 0.1, fuelUnit) : null;
            const avgFuelL100 = (rawL100 !== null && rawL100 <= 99.9) ? rawL100 : null;
            const avgEvKmPerKwh = bcEvToKmPerKwh(rawEv, evUnitRaw, null, true, fbEvKind);
            return { entry, meta, rawFuel, rawEv, avgFuelL100, avgEvKmPerKwh };
        };

        const entries = [];
        for (let i = 0; i < list.length; i++) {
            const pe = parseEntry(list[i]);
            if (pe) entries.push(pe);
        }
        if (!entries.length) return null;

        const findByCode = (code) => {
            for (let i = 0; i < entries.length; i++) {
                if (entries[i].meta && entries[i].meta.code === code) return entries[i];
            }
            return null;
        };

        // 1. Explicit Trip Data / ConsumptionHistory3 resetOption (typed ResetOption enum)
        const extMeta = decodeResetOption(o.preferredResetOption);

        // 2. ResetLogic3.activeResetLogic — reject 0, out-of-range, or multi-bit bitfields
        const rawAct = v.activeResetLogic;
        const isBitfield = typeof rawAct === 'number' &&
            (rawAct <= 0 || rawAct > 6 || (typeof v.availableResetLogic === 'number' && v.availableResetLogic > 6 && rawAct === v.availableResetLogic));
        const rlMeta = isBitfield ? null : decodeResetOption(rawAct);

        // Helper: relative error against live KombiIF BC1 average (which BMW syncs to "Values since")
        const kFuel = (typeof o.kombiFuelL100 === 'number' && isFinite(o.kombiFuelL100) && o.kombiFuelL100 > 0) ? o.kombiFuelL100 : null;
        const kEv = (typeof o.kombiEvKmPerKwh === 'number' && isFinite(o.kombiEvKmPerKwh) && o.kombiEvKmPerKwh > 0) ? o.kombiEvKmPerKwh : null;
        const bcRelErr = (pe) => {
            let errs = 0, sum = 0;
            if (kEv !== null && pe.avgEvKmPerKwh !== null) {
                sum += Math.abs(pe.avgEvKmPerKwh - kEv) / Math.max(0.2, kEv);
                errs++;
            }
            if (kFuel !== null && pe.avgFuelL100 !== null) {
                sum += Math.abs(pe.avgFuelL100 - kFuel) / Math.max(0.5, kFuel);
                errs++;
            }
            return errs > 0 ? (sum / errs) : null;
        };

        // Try unique bucket match against KombiIF BC1 when multiple buckets exist
        const matchUniqueByKombi = () => {
            if (entries.length < 2 || (kEv === null && kFuel === null)) return null;
            const scored = [];
            for (let i = 0; i < entries.length; i++) {
                const e = bcRelErr(entries[i]);
                if (e !== null && entries[i].meta) scored.push({ pe: entries[i], err: e });
            }
            if (scored.length < 2) return null;
            scored.sort((a, b) => a.err - b.err);
            if (scored[0].err <= 0.045 && (scored[1].err - scored[0].err) >= 0.05) {
                return scored[0].pe;
            }
            return null;
        };

        let picked = null;
        let labelMeta = null;
        let selSrc = 'none';

        if (extMeta) {
            picked = findByCode(extMeta.code);
            labelMeta = (picked && picked.meta) || extMeta;
            selSrc = 'ch3';
        } else if (rlMeta) {
            const rlCand = findByCode(rlMeta.code);
            const rlErr = rlCand ? bcRelErr(rlCand) : null;
            if (rlCand && (rlErr === null || rlErr <= 0.07)) {
                picked = rlCand;
                labelMeta = rlCand.meta || rlMeta;
                selSrc = 'rl';
            } else {
                // activeResetLogic disagreed with live KombiIF BC1 (static in-car field): try unique BC1 bucket match, else omit label!
                const kMatch = matchUniqueByKombi();
                if (kMatch) {
                    picked = kMatch;
                    labelMeta = kMatch.meta;
                    selSrc = 'bc_match';
                } else {
                    picked = rlCand || entries[0];
                    labelMeta = null;
                    selSrc = 'rl_mismatch';
                }
            }
        } else {
            const kMatch = matchUniqueByKombi();
            if (kMatch) {
                picked = kMatch;
                labelMeta = kMatch.meta;
                selSrc = 'bc_match';
            } else {
                // Unknown active selection: never invent 'SINCE START'; still use trip bucket for distance counters only
                picked = findByCode(4) || entries[0];
                labelMeta = null;
                selSrc = 'unknown';
            }
        }

        const entry = picked ? picked.entry : entries[0].entry;
        const pAvgFuel = picked ? picked.avgFuelL100 : null;
        const pAvgEv = picked ? picked.avgEvKmPerKwh : null;
        const rawFuel = picked ? picked.rawFuel : undefined;
        const rawEv = picked ? picked.rawEv : undefined;

        const isValidU32Dist = (val) => typeof val === 'number' && isFinite(val) &&
            val >= 0 && val < 0xFFFFFFF0 && !(val >= 16777213 && val <= 16777215) &&
            !(val >= 65530 && val <= 65535);
        let edriveDistKm = null;
        if (isValidU32Dist(entry.counterDistanceEDrive)) {
            edriveDistKm = entry.counterDistanceEDrive * distScale;
        }
        let tripDistKm = null;
        if (isValidU32Dist(entry.counterDistance)) {
            tripDistKm = entry.counterDistance * distScale;
        }
        let coastingDistKm = null;
        if (isValidU32Dist(entry.counterDistanceCoasting)) {
            coastingDistKm = entry.counterDistanceCoasting * distScale;
        }
        let avgSpeedKmh = null;
        // BMW 12-bit BN2020 dash/invalid sentinels (4090..4095) + 16-bit 65530..65535 + physical sanity cap
        if (typeof entry.speedAverage === 'number' && isFinite(entry.speedAverage) &&
            entry.speedAverage > 0 && !(entry.speedAverage >= 4090 && entry.speedAverage <= 4095) &&
            entry.speedAverage < 65530) {
            const spdCand = entry.speedAverage * distScale;
            if (spdCand <= 350) avgSpeedKmh = spdCand;
        }
        let tripMinutes = null;
        if (entry.dateTimeTrip && typeof entry.dateTimeTrip === 'object') {
            const dh = entry.dateTimeTrip.hour !== undefined ? entry.dateTimeTrip.hour : entry.dateTimeTrip.hours;
            const dm = entry.dateTimeTrip.minute !== undefined ? entry.dateTimeTrip.minute : entry.dateTimeTrip.minutes;
            if (typeof dh === 'number' && typeof dm === 'number' && isFinite(dh) && isFinite(dm) && dh < 250 && dm < 60) {
                tripMinutes = dh * 60 + dm;
            }
        }
        return {
            hasDistanceCounters: Array.isArray(v.bcData3),
            hasBcList: true,
            resetOption: labelMeta ? labelMeta.id : null,
            resetLabel: labelMeta ? labelMeta.label : '',
            selectionConfirmed: Boolean(labelMeta),
            selectionSource: selSrc,
            avgFuelL100: labelMeta ? pAvgFuel : null,
            avgEvKmPerKwh: labelMeta ? pAvgEv : null,
            edriveDistKm,
            tripDistKm,
            coastingDistKm,
            avgSpeedKmh,
            tripMinutes,
            rawDiag: 'src=' + selSrc +
                ' act=' + String(rawAct !== undefined ? rawAct : '-') +
                (v.availableResetLogic !== undefined ? ('/' + String(v.availableResetLogic)) : '') +
                (extMeta ? (' ch3=' + extMeta.code) : '') +
                ' f=' + String(rawFuel !== undefined ? rawFuel : '-') + '(' + String(fuelUnitRaw !== undefined ? fuelUnitRaw : '-') + ')' +
                ' e=' + String(rawEv !== undefined ? rawEv : '-') + '(' + String(evUnitRaw !== undefined ? evUnitRaw : '-') + ')',
        };
    }

    // Fallback: ResetLogic.averageConsumption (ConsumptionAverage struct)
    if (v.consumptionCombustionCurrentDigit !== undefined || v.consumptionElectricCurrentDigit !== undefined) {
        const fUnit = (v.combustionUnit !== undefined && v.combustionUnit !== 0 && v.combustionUnit !== 'DEFAULT')
            ? v.combustionUnit : fbFuelEnum;
        const rawF = v.consumptionCombustionCurrentDigit;
        const rawE = v.consumptionElectricCurrentDigit;
        const fuelOk = typeof rawF === 'number' && isFinite(rawF) && rawF > 0 &&
            !(rawF >= 4090 && rawF <= 4095) && rawF < 65530;
        const fbL100 = fuelOk ? bcToL100(rawF * 0.1, fUnit) : null;
        return {
            resetOption: null,
            resetLabel: '',
            selectionConfirmed: false,
            selectionSource: 'avg_only',
            avgFuelL100: (fbL100 !== null && fbL100 <= 99.9) ? fbL100 : null,
            avgEvKmPerKwh: bcEvToKmPerKwh(rawE, v.electricUnit, null, true, fbEvKind),
            edriveDistKm: null,
            tripDistKm: null,
            coastingDistKm: null,
            avgSpeedKmh: null,
            tripMinutes: null,
            rawDiag: 'avg f=' + String(rawF !== undefined ? rawF : '-') + ' e=' + String(rawE !== undefined ? rawE : '-'),
        };
    }
    return null;
}

/**
 * Fallback speed/RPM gear classifier for cars whose statusGearboxDrive is absent while ICE is running.
 */
class GearGuess {
    constructor() { this.cl = []; }
    feed(rpm, kmh) {
        if (!(rpm > 1100 && kmh > 8)) return null;
        const k = rpm / kmh;
        let c = null;
        for (let i = 0; i < this.cl.length; i++) {
            if (Math.abs(this.cl[i].k - k) / this.cl[i].k < 0.05) { c = this.cl[i]; break; }
        }
        if (!c) {
            if (this.cl.length > 24) {
                this.cl.sort((a, b) => b.n - a.n);
                this.cl.pop();
            }
            c = { k, n: 0 };
            this.cl.push(c);
        }
        c.n++;
        c.k += (k - c.k) / Math.min(c.n, 50);
        const gears = this.cl.filter((x) => x.n > 30).sort((a, b) => b.k - a.k);
        for (let i = 0; i < gears.length; i++) {
            if (Math.abs(gears[i].k - k) / gears[i].k < 0.05) return i + 1;
        }
        return null;
    }
}

const ZF8_RATIOS = [4.714, 3.143, 2.106, 1.667, 1.285, 1.000, 0.839, 0.667];

function isQualifierInvalid(q) {
    if (q === undefined || q === null) return false;
    if (typeof q === 'number') return q === 15 || q === 14 || q === 255;
    if (typeof q === 'string') return /UNGUELTIG|INVALID|NICHT_VERFUEGBAR|UNBEFUELLT|FEHLER/i.test(q);
    return false;
}

/**
 * Decode BMW Powertrain.WheelMomentDrive4 positive engagement (lockup/shift/decoupled)
 * and redundant rear-axle shaft RPM.
 */
function decodePositiveEngagement(v) {
    const raw = (v && typeof v === 'object') ? v.statusPositiveEngagementPowerTrain : v;
    let state = null;
    if (typeof raw === 'number') {
        if (raw === 4) state = 'locked';
        else if (raw === 8 || raw === 9 || raw === 13) state = 'shifting';
        else if (raw === 12) state = 'open';
        else if (raw === 14) state = 'parked';
    } else if (typeof raw === 'string') {
        const u = raw.trim().toUpperCase();
        if (u.indexOf('VOLLER_KRAFTSCHLUSS') >= 0) state = 'locked';
        else if (u.indexOf('SCHALTVORGANG') >= 0) state = 'shifting';
        else if (u.indexOf('AUSGEKUPPELT') >= 0) state = 'open';
        else if (u.indexOf('KAROSSERIE') >= 0) state = 'parked';
    }
    let rearAxleRpm = null;
    if (v && typeof v === 'object' && !isQualifierInvalid(v.qualifierActualValueRPMBackAxleRedundant)) {
        const rr = v.actualValueRPMBackAxleRedundant;
        if (typeof rr === 'number' && isFinite(rr) && rr >= 0 && rr < 65530) {
            rearAxleRpm = rr >= 32768 ? Math.abs(rr - 32768) : rr;
        }
    }
    return { state, rearAxleRpm };
}

/**
 * Decode BMW Efficiencytainment.statusPowerTrainSailing (decoupled coasting / sailing state).
 */
function decodeSailingState(v) {
    const raw = (v && typeof v === 'object') ? v.statusSailingDrive : v;
    if (typeof raw === 'number') {
        if (raw === 2 || raw === 3 || raw === 5) return true;
        if (raw === 0 || raw === 1 || raw === 4) return false;
        return null;
    }
    if (typeof raw === 'string') {
        const u = raw.trim().toUpperCase();
        if (u === 'SEGELN_AKTIV' || u === 'GEBREMSTES_SEGELN' || u === 'UEBERGANG_IN_SEGELN') return true;
        if (u === 'SEGELN_NICHT_MOEGLICH' || u === 'SEGELN_MOEGLICH_PASSIV' || u === 'UEBERGANG_AUS_SEGELN') return false;
    }
    return null;
}

/**
 * Decode BMW FES.displaySportPowertrain (combined EV/ICE torque, power, and e-machine RPM).
 */
function decodeSportPowertrain(v) {
    if (!v || typeof v !== 'object') return null;
    let emotorRpm = null;
    const rawRpm = v.displaySportRpmEmachine;
    if (typeof rawRpm === 'number' && isFinite(rawRpm) && rawRpm >= 0 && rawRpm < 65530) {
        const val = rawRpm >= 32768 ? Math.abs(rawRpm - 32768) : rawRpm;
        if (val <= 18000) emotorRpm = val;
    }
    let torqueNm = null;
    const rawTq = v.displaySportTorquePowertrain;
    if (typeof rawTq === 'number' && isFinite(rawTq) && rawTq >= 0 && rawTq < 4090) {
        // BMW BN2020 12-bit Sport torque uses either signed 0.5 Nm/bit offset -1023.5 or direct 0..1000 Nm
        const decoded = rawTq >= 1400 ? (rawTq * 0.5 - 1023.5) : rawTq;
        if (decoded >= -400 && decoded <= 1200) torqueNm = decoded;
    }
    let powerKw = null;
    const rawPw = v.displaySportPowerPowertrain;
    if (typeof rawPw === 'number' && isFinite(rawPw) && rawPw >= 0 && rawPw < 4090) {
        if (rawPw <= 900) powerKw = rawPw;
    }
    if (emotorRpm === null && torqueNm === null && powerKw === null) return null;
    return { emotorRpm, torqueNm, powerKw };
}

/**
 * Decode extra passive fields from BasicDataSetWrapper (e-motor shaft RPM/torque,
 * road friction mu, IBS 12V voltage, xDrive split) with strict sentinel/qualifier guards.
 */
function decodeBasicDataSetExtras(v) {
    if (!v || typeof v !== 'object') return {};
    const out = {};
    if (!isQualifierInvalid(v.qualifierRpmEmETractSys1ActualValue)) {
        const r = v.rpmEmETractSys1ActualValue;
        if (typeof r === 'number' && isFinite(r) && r >= 0 && r < 65530) {
            const rpmVal = r >= 20000 ? Math.abs(r - 32768) : r;
            if (rpmVal <= 18000) out.emotorRpm = rpmVal;
        }
        const tq = v.torquerpmEmETractSys1ActualValue;
        if (typeof tq === 'number' && isFinite(tq) && tq >= 0 && tq < 4090) {
            const tqVal = tq * 0.5 - 1023.5;
            if (tqVal >= -400 && tqVal <= 600) out.emotorTorqueNm = tqVal;
        }
    }
    if (typeof v.mueEstimatedTyresStreet === 'number' && isFinite(v.mueEstimatedTyresStreet) &&
        v.mueEstimatedTyresStreet > 0 && v.mueEstimatedTyresStreet <= 200) {
        out.roadGripMu = Math.round(v.mueEstimatedTyresStreet) / 100;
    }
    if (typeof v.statusVoltageIntelligentBoardnetSensor === 'number' &&
        isFinite(v.statusVoltageIntelligentBoardnetSensor) &&
        v.statusVoltageIntelligentBoardnetSensor < 65530) {
        const rv = v.statusVoltageIntelligentBoardnetSensor;
        if (rv >= 90 && rv <= 170) out.ibsV12 = rv * 0.1;
        else if (rv >= 9000 && rv <= 17000) out.ibsV12 = rv * 0.001;
        else if (rv >= 9 && rv <= 17) out.ibsV12 = rv;
    }
    if (!isQualifierInvalid(v.qualifierValueDistributionLongitudinalTorqueRearAxisFrontAxis) &&
        typeof v.valueDistributionLongitudinalTorqueRearAxisFrontAxis === 'number' &&
        isFinite(v.valueDistributionLongitudinalTorqueRearAxisFrontAxis) &&
        v.valueDistributionLongitudinalTorqueRearAxisFrontAxis <= 100) {
        out.xdriveFrontPct = v.valueDistributionLongitudinalTorqueRearAxisFrontAxis;
    }
    return out;
}

/**
 * Real-time ZF 8HP / 8P75PH transmission dynamics tracker (works identically in EV and ICE):
 *   - Self-calibrates shaft RPM per km/h*ratio when locked so slip RPM & EV bellhousing RPM stay accurate.
 *   - Tracks hardware clutch engagement (LOCKED / SHIFTING / SLIP / SAILING / OPEN / PARKED).
 *   - Measures shift transition speed (ms) from engagement/gear edges without fabricating timings.
 *   - Tracks rolling 60-second Peak G-force for the Performance reticle.
 */
class GearboxTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.rpmPerKmhRatio = 22.93; // G30 ZF 8HP default (2.93 final drive * 7.825 wheel rpm/kmh)
        this._calCount = 0;
        this._prevGear = null;
        this._prevEng = null;
        this._shiftActive = false;
        this._shiftFrom = null;
        this._shiftTo = null;
        this._shiftStartMs = 0;
        this._shiftHasHwStart = false;
        this.lastShift = null; // { from, to, durationMs, atMs }
        this._peakG = 0;
        this._peakGAt = 0;
    }

    update(inp, nowMs) {
        const d = inp || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const gear = (typeof d.gear === 'number' && d.gear >= 1 && d.gear <= 8) ? d.gear : null;
        const stage = d.stage || null;
        const speedKmh = (typeof d.speedKmh === 'number' && isFinite(d.speedKmh) && d.speedKmh >= 0) ? d.speedKmh : 0;
        const iceRpm = (typeof d.iceRpm === 'number' && isFinite(d.iceRpm) && d.iceRpm >= 0) ? d.iceRpm : 0;
        const emRpm = (typeof d.emotorRpm === 'number' && isFinite(d.emotorRpm) && d.emotorRpm >= 0) ? d.emotorRpm : null;
        const engagement = d.engagement || null;
        const sailing = d.sailing === true;
        const ratio = gear ? ZF8_RATIOS[gear - 1] : null;
        const isEvDrive = iceRpm < 350;

        // 1. Measured vs physics-derived input shaft RPM
        let measuredRpm = null;
        let shaftSource = 'none';
        if (!isEvDrive) {
            measuredRpm = iceRpm;
            shaftSource = 'ice';
        } else if (emRpm !== null) {
            measuredRpm = emRpm;
            shaftSource = 'emotor';
        }

        // Self-calibrate final drive constant during locked cruise
        if (gear && ratio && speedKmh >= 20 && measuredRpm !== null && measuredRpm >= 600 &&
            !sailing && (engagement === 'locked' || engagement === null)) {
            const obsK = measuredRpm / (speedKmh * ratio);
            if (obsK >= 16 && obsK <= 34) {
                if (this._calCount === 0) {
                    this.rpmPerKmhRatio = obsK;
                } else {
                    const alpha = this._calCount < 20 ? 0.15 : 0.03;
                    this.rpmPerKmhRatio = this.rpmPerKmhRatio * (1 - alpha) + obsK * alpha;
                }
                this._calCount++;
            }
        }

        const expectedLockedRpm = (gear && ratio && speedKmh >= 2)
            ? Math.round(speedKmh * this.rpmPerKmhRatio * ratio) : null;
        const shaftRpm = measuredRpm !== null
            ? Math.round(measuredRpm)
            : ((expectedLockedRpm !== null && !sailing && stage !== 'N' && stage !== 'P') ? expectedLockedRpm : 0);
        if (measuredRpm === null && shaftRpm > 0) shaftSource = 'calc';

        let slipRpm = null;
        if (measuredRpm !== null && expectedLockedRpm !== null && speedKmh >= 10 && !sailing && engagement !== 'open') {
            slipRpm = Math.round(measuredRpm - expectedLockedRpm);
        }

        // 2. Shift detection & timing (prefer exact event-edge hardware duration when available)
        const hws = d.hwShift;
        if (hws && typeof hws.durationMs === 'number' && hws.durationMs >= 60 && hws.durationMs <= 1200) {
            const hFrom = hws.from || this._prevGear;
            const hTo = hws.to || gear;
            const hAt = typeof hws.atMs === 'number' ? hws.atMs : now;
            if (hFrom && hTo && hFrom !== hTo && (!this.lastShift || hAt > (this.lastShift.atMs || 0))) {
                this.lastShift = { from: hFrom, to: hTo, durationMs: Math.round(hws.durationMs), atMs: hAt };
                this._shiftActive = false;
            }
        }
        if (engagement === 'shifting' && this._prevEng !== 'shifting') {
            this._shiftActive = true;
            this._shiftFrom = this._prevGear || gear;
            this._shiftTo = null;
            this._shiftStartMs = now;
            this._shiftHasHwStart = true;
        }
        if (gear && this._prevGear && gear !== this._prevGear) {
            if (!this._shiftActive) {
                this._shiftActive = true;
                this._shiftFrom = this._prevGear;
                this._shiftStartMs = now;
                this._shiftHasHwStart = false;
            }
            this._shiftTo = gear;
            // If no hardware engagement stream is present, immediately record the gear transition
            if (!this._shiftHasHwStart && engagement === null) {
                this.lastShift = { from: this._shiftFrom, to: gear, durationMs: null, atMs: now };
            }
        }
        if (this._shiftActive) {
            const elapsed = now - this._shiftStartMs;
            const lockedAgain = engagement === 'locked' && this._prevEng === 'shifting';
            const rpmSettled = !this._shiftHasHwStart && this._shiftTo && slipRpm !== null &&
                Math.abs(slipRpm) <= 85 && elapsed >= 90;
            if ((lockedAgain || rpmSettled) && this._shiftFrom && (this._shiftTo || gear) &&
                this._shiftFrom !== (this._shiftTo || gear)) {
                const dur = (elapsed >= 80 && elapsed <= 950) ? Math.round(elapsed) : null;
                this.lastShift = {
                    from: this._shiftFrom,
                    to: this._shiftTo || gear,
                    durationMs: dur,
                    atMs: now,
                };
                this._shiftActive = false;
            } else if (elapsed > 1400) {
                if (this._shiftFrom && this._shiftTo && this._shiftFrom !== this._shiftTo) {
                    this.lastShift = { from: this._shiftFrom, to: this._shiftTo, durationMs: null, atMs: now };
                }
                this._shiftActive = false;
            }
        }
        if (gear) this._prevGear = gear;
        if (engagement !== null) this._prevEng = engagement;

        // 3. Clutch engagement semantic state
        let clutchState = 'idle';
        if (stage === 'P' || engagement === 'parked') {
            clutchState = 'parked';
        } else if (sailing) {
            clutchState = 'sailing';
        } else if (engagement === 'shifting') {
            clutchState = 'shifting';
        } else if (engagement === 'open' || stage === 'N') {
            clutchState = 'open';
        } else if (slipRpm !== null && Math.abs(slipRpm) >= 120 && speedKmh >= 12) {
            clutchState = 'slip';
        } else if (engagement === 'locked' || (gear && speedKmh >= 10 && stage === 'D')) {
            clutchState = 'locked';
        }

        // 4. Combined transmission input torque (Nm) across EV & ICE
        let inputTorqueNm = null;
        if (typeof d.sportTorqueNm === 'number' && isFinite(d.sportTorqueNm)) {
            inputTorqueNm = Math.round(d.sportTorqueNm);
        } else if (!isEvDrive && typeof d.torqueNm === 'number' && isFinite(d.torqueNm)) {
            const extraEm = (typeof d.emotorTorqueNm === 'number' && isFinite(d.emotorTorqueNm)) ? d.emotorTorqueNm : 0;
            inputTorqueNm = Math.round(d.torqueNm + extraEm);
        } else if (isEvDrive && typeof d.emotorTorqueNm === 'number' && isFinite(d.emotorTorqueNm)) {
            inputTorqueNm = Math.round(d.emotorTorqueNm);
        } else if (isEvDrive && typeof d.hvKw === 'number' && isFinite(d.hvKw) && shaftRpm >= 250) {
            // Physics fallback inside ZF 8P75PH bellhousing: T = P * 9549 * eta / rpm
            const est = (d.hvKw * 8600) / shaftRpm;
            if (isFinite(est)) inputTorqueNm = Math.round(Math.max(-300, Math.min(450, est)));
        }

        // 5. Rolling 60-second Peak G-force
        const gLat = (typeof d.gLat === 'number' && isFinite(d.gLat)) ? d.gLat : 0;
        const gLong = (typeof d.gLong === 'number' && isFinite(d.gLong)) ? d.gLong : 0;
        const gMag = Math.sqrt(gLat * gLat + gLong * gLong);
        if (stage === 'P') {
            this._peakG = 0;
            this._peakGAt = now;
        } else if (gMag >= this._peakG || (now - this._peakGAt) > 60000) {
            this._peakG = gMag;
            this._peakGAt = now;
        }

        return {
            gear,
            ratio,
            ratioText: ratio ? (ratio.toFixed(2) + ':1') : '',
            shaftRpm,
            shaftSource,
            expectedLockedRpm,
            slipRpm,
            clutchState,
            engagement,
            sailing,
            inputTorqueNm,
            lastShift: this.lastShift,
            peakG: Math.round(this._peakG * 100) / 100,
        };
    }
}

/**
 * Local session integrator computing Regen Recovery % = EV Regen / (EV Regen + Hydraulic Friction)
 * with zero extra bus traffic.
 */
class RegenTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.regenKj = 0;
        this.frictionKj = 0;
        this._lastMs = 0;
        this._parkedSince = 0;
    }

    update(hvKw, frictionKw, speedKmh, stage, nowMs) {
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        if (stage === 'P') {
            if (!this._parkedSince) this._parkedSince = now;
            else if (now - this._parkedSince > 600000) this.reset();
            this._lastMs = now;
            return this.pct();
        }
        this._parkedSince = 0;
        if (this._lastMs > 0 && now > this._lastMs) {
            const dt = Math.min(3, (now - this._lastMs) / 1000);
            const moving = typeof speedKmh === 'number' && isFinite(speedKmh) && speedKmh > 3;
            if (moving && dt > 0) {
                if (typeof hvKw === 'number' && isFinite(hvKw) && hvKw < -0.5) {
                    this.regenKj += Math.abs(hvKw) * dt;
                }
                if (typeof frictionKw === 'number' && isFinite(frictionKw) && frictionKw > 0.2) {
                    this.frictionKj += frictionKw * dt;
                }
            }
        }
        this._lastMs = now;
        return this.pct();
    }

    pct() {
        const tot = this.regenKj + this.frictionKj;
        if (tot < 15) return null;
        return Math.max(0, Math.min(100, Math.round((this.regenKj / tot) * 100)));
    }
}

function flagActive(v, restVal) {
    if (v === undefined || v === null) return null;
    if (restVal !== undefined && restVal !== null && v === restVal) return false;
    if (v === true) return true;
    if (v === false || v === 0) return false;
    if (typeof v === 'number') {
        if (v >= 3 || !isFinite(v)) return null; // 3 = SIGNAL_UNGUELTIG on 2-bit BN2020 flags
        if (restVal === 1) return v === 2;
        return v === 1 || v === 2;
    }
    if (typeof v !== 'string') return null;
    const u = v.trim().toUpperCase();
    if (!u || /INVALID|UNGUELTIG|UNKNOWN|SIGNAL_UN/.test(u)) return null;
    if (/NICHT|KEINE|NO_|NOT_|INACTIVE|PASSIVE|RELEASED|GELOEST|OFF|^0$/.test(u)) return false;
    if (/BRAK|BREMST|BREMSUNG|ACTIVE|AKTIV|TRUE|APPLIED|ANGEZOGEN|ON|YES|^1$|^2$/.test(u)) return true;
    return null;
}

/**
 * Computes longitudinal hydraulic friction brake actuation (g) and rotor thermal
 * dissipation power (kW) from optional direct pressure or longitudinal force balance.
 * Strictly gated on brake actuation so lift-throttle EV regen never lights up the bar.
 */
function computeFrictionBrake(raw) {
    const r = raw || {};
    const massKg = (typeof r.massKg === 'number' && isFinite(r.massKg) && r.massKg >= 1200 && r.massKg <= 3200)
        ? r.massKg : 2100;
    const g0 = 9.80665;
    const speedKmh = (typeof r.speedKmh === 'number' && isFinite(r.speedKmh) && r.speedKmh >= 0) ? r.speedKmh : null;
    const v = speedKmh !== null ? speedKmh / 3.6 : 0;
    const recupPct = (typeof r.recupPct === 'number' && isFinite(r.recupPct) && r.recupPct > 0) ? r.recupPct : 0;
    const rawHvKw = (typeof r.hvKw === 'number' && isFinite(r.hvKw)) ? r.hvKw : null;
    const effHvKw = rawHvKw !== null ? rawHvKw : (recupPct > 1 ? -recupPct * 0.45 : null);
    const pedalPct = (typeof r.pedalPct === 'number' && isFinite(r.pedalPct)) ? r.pedalPct : null;
    const absActive = r.absActive === true;
    const driverBraking = typeof r.driverBraking === 'boolean' ? r.driverBraking : null;
    const brakeHold = Boolean(driverBraking === true && speedKmh !== null && speedKmh < 1.5);

    // 1. Direct hydraulic caliper pressure from DSC 0x29 UDS (0xDBE5 / 0xDB29) or /dev/shm/cluster-info (brake.bar)
    if (typeof r.brakeBar === 'number' && isFinite(r.brakeBar) && r.brakeBar >= 0) {
        const fgDirect = r.brakeBar >= 1.5 ? Math.min(1.2, Math.max(0.025, r.brakeBar * 0.012)) : 0;
        const pureRegenDirect = effHvKw !== null && effHvKw <= -1.0 && speedKmh !== null && speedKmh > 3 &&
            fgDirect === 0 && (pedalPct === null || pedalPct <= 2.5);
        return {
            frictionG: fgDirect,
            frictionKw: fgDirect > 0 && v > 0.3 ? (massKg * g0 * fgDirect * v) / 1000 : 0,
            pureRegen: pureRegenDirect,
            brakeHold: brakeHold && fgDirect <= 0.02,
            absActive,
        };
    }

    // 2. Foot explicitly OFF brake pedal (and no ABS): lift-throttle deceleration is 100% regen/coast, never pads!
    if (driverBraking === false && !absActive) {
        const pureLiftRegen = effHvKw !== null && effHvKw <= -1.0 && speedKmh !== null && speedKmh > 3 &&
            (pedalPct === null || pedalPct <= 2.5);
        return { frictionG: 0, frictionKw: 0, pureRegen: pureLiftRegen, brakeHold: false, absActive };
    }

    const gLong = (typeof r.gLong === 'number' && isFinite(r.gLong)) ? r.gLong : null;
    if (gLong === null) {
        const pureOnly = effHvKw !== null && effHvKw <= -1.0 && speedKmh !== null && speedKmh > 3 &&
            (pedalPct === null || pedalPct <= 2.5);
        return { frictionG: 0, frictionKw: 0, pureRegen: pureOnly, brakeHold, absActive };
    }

    // Gate out throttle pushes unless left-foot braking is explicitly reported
    if (pedalPct !== null && pedalPct > 2.5 && driverBraking !== true) {
        return { frictionG: 0, frictionKw: 0, pureRegen: false, brakeHold: false, absActive };
    }

    const aTotalDecelG = Math.max(0, -gLong);
    const fDragN = (v > 0.5 ? massKg * g0 * 0.011 : 0) + 0.345 * v * v;
    const aDragG = fDragN / (massKg * g0);

    // EV regen at wheels (0.88 drivetrain eff + 0.6 kW aux; creep taper below 10 km/h)
    let fRegenN = 0;
    if (effHvKw !== null && effHvKw < 0 && v > 0.5) {
        const vMin = 10 / 3.6;
        const pRegenWheelW = Math.max(0, -effHvKw + 0.6) * 1000 / 0.88;
        const creepTaper = v < vMin ? Math.max(0, (v - 0.5) / (vMin - 0.5)) : 1;
        fRegenN = (pRegenWheelW / Math.max(v, vMin)) * creepTaper;
    }

    // ICE engine overrun / compression braking via ZF 8HP ratio
    let fIceN = 0;
    const rpm = (typeof r.rpm === 'number' && isFinite(r.rpm)) ? r.rpm : 0;
    const torqueNm = (typeof r.torqueNm === 'number' && isFinite(r.torqueNm)) ? r.torqueNm : null;
    const gear = (typeof r.gear === 'number' && r.gear >= 1 && r.gear <= 8) ? Math.round(r.gear) : null;
    if (rpm >= 500 && v > 1.0) {
        const ratio = gear ? ZF8_RATIOS[gear - 1] : 1.285;
        const totalRatio = ratio * 2.93;
        if (torqueNm !== null && torqueNm < 0) {
            fIceN = Math.max(0, -torqueNm) * totalRatio * 0.90 / 0.342;
        } else if (torqueNm === null && rpm >= 900 && (pedalPct === null || pedalPct < 1.5)) {
            fIceN = 30 * totalRatio * 0.90 / 0.342;
        }
    }

    const aNonFrictionG = aDragG + (fRegenN + fIceN) / (massKg * g0);
    const residG = Math.max(0, aTotalDecelG - aNonFrictionG);
    // When driverBraking is unknown (null) and regen is active, use high threshold (0.16g) so lift-off regen never false-positives
    const gate = (driverBraking === true || absActive) ? 0.025 : ((effHvKw !== null && effHvKw < -1.0) ? 0.16 : 0.07);
    const frictionG = residG >= gate ? residG : 0;
    const frictionKw = frictionG > 0 && v > 0.3 ? (massKg * g0 * frictionG * v) / 1000 : 0;
    const pureRegen = effHvKw !== null && effHvKw <= -1.0 && speedKmh !== null && speedKmh > 3 &&
        frictionG === 0 && (pedalPct === null || pedalPct <= 2.5);

    return { frictionG, frictionKw, pureRegen, brakeHold: brakeHold && frictionG <= 0.02, absActive };
}

const ICE_REASON_CODES = {
    0: 'NONE', 1: 'DRIVER', 2: 'HVAC', 3: 'LOW_SOC',
    4: 'COLD_ENG', 5: 'HOT_ENG', 6: 'COLD_HV', 7: 'HOT_HV',
    8: 'SYSTEM', 9: 'COLD_AMB', 10: 'HOT_AMB', 11: 'TRAFFIC',
    12: 'LEAD_CAR', 19: 'ON_RAMP',
};

function decodeIceStartReason(v) {
    const raw = (v && typeof v === 'object') ? v.displaySwitchOffPreventionCombustionEngineReason : v;
    if (raw === undefined || raw === null || raw === 255) return null;
    if (typeof raw === 'number') {
        if (!isFinite(raw) || raw >= 250) return null;
        return ICE_REASON_CODES[raw] || ('CODE_' + raw);
    }
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (n >= 250) return null;
        return ICE_REASON_CODES[n] || ('CODE_' + n);
    }
    const u = s.toUpperCase();
    if (/UNGUELTIG|UNBEFUELLT|INVALID/.test(u)) return null;
    if (u === 'KEIN_ENGOFFPROHIBITOR') return 'NONE';
    if (/BATTERIELADEZUSTAND/.test(u)) return 'LOW_SOC';
    if (/FAHRER_ERZWUNGEN/.test(u)) return 'DRIVER';
    if (/KOMFORTANFORDERUNG/.test(u)) return 'HVAC';
    if (/NIEDRIGER_MOTORTEMPERATUR/.test(u)) return 'COLD_ENG';
    if (/GERINGER_TEMPERATUR_HOCHVOLT/.test(u)) return 'COLD_HV';
    if (/SYSTEMBEDINGT/.test(u)) return 'SYSTEM';
    return u;
}

/**
 * Detects when the combustion engine is actively charging the HV battery
 * (load-point shifting / low-SoC recharge / Battery Control / stationary idle gen),
 * strictly rejecting shore plug-in charging, braking, and off-throttle DFCO wheel regen.
 * Supports both manual throttle and hands-free ACC cruise (where pedalPct is 0 but DME
 * crankshaft torque is positive and fuel is burning).
 */
function computeIceBatteryCharge(raw, state, nowMs) {
    const r = raw || {};
    const st = state || {};
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const clear = () => {
        st.active = false;
        st.lastKw = null;
        st.lastValidMs = 0;
        return { active: false, chargeKw: 0, rawKw: 0 };
    };

    if (r.plugConnected === true || r.chargingActive === true) return clear();
    const rpm = (typeof r.rpm === 'number' && isFinite(r.rpm)) ? r.rpm : 0;
    const engOn = typeof r.engineOn === 'boolean' ? r.engineOn : (rpm >= 450);
    if (!engOn || rpm < 350) return clear();

    // Immediate 0 ms yield whenever driver brakes or engine enters DFCO fuel cut-off
    if (r.driverBraking === true || r.absActive === true) return clear();
    if (typeof r.frictionG === 'number' && isFinite(r.frictionG) && r.frictionG > 0.02) return clear();
    if (typeof r.brakeBar === 'number' && isFinite(r.brakeBar) && r.brakeBar >= 1.5) return clear();
    if (r.isDfco === true || r.pureRegen === true) return clear();

    const speedKmh = (typeof r.speedKmh === 'number' && isFinite(r.speedKmh) && r.speedKmh >= 0) ? r.speedKmh : null;
    const torqueNm = (typeof r.torqueNm === 'number' && isFinite(r.torqueNm)) ? r.torqueNm : null;
    const pedalPct = (typeof r.pedalPct === 'number' && isFinite(r.pedalPct)) ? r.pedalPct : null;
    const recupPct = (typeof r.recupPct === 'number' && isFinite(r.recupPct) && r.recupPct > 0) ? r.recupPct : 0;
    const gLong = (typeof r.gLong === 'number' && isFinite(r.gLong)) ? r.gLong : null;
    const hvKw = (typeof r.hvKw === 'number' && isFinite(r.hvKw)) ? r.hvKw : null;

    // Reject negative/zero crankshaft overrun torque when moving
    const isMoving = speedKmh !== null && speedKmh >= 3.0;
    if (isMoving && torqueNm !== null && torqueNm <= 4.0) return clear();
    if (!isMoving && torqueNm !== null && torqueNm < -2.0) return clear();

    // Anti-coasting-regen gate while rolling: either driver is on throttle (>= 2.5%),
    // OR ACC is holding cruise with positive combustion torque and no decel/regen needle
    let combustionPropelling = true;
    if (isMoving) {
        const onPedal = pedalPct !== null && pedalPct >= 2.5;
        if (!onPedal) {
            const decelOrNeedleRegen = recupPct >= 3.0 || (gLong !== null && gLong < -0.045);
            if (decelOrNeedleRegen) {
                combustionPropelling = false;
            } else if (torqueNm !== null) {
                combustionPropelling = torqueNm > 10.0;
            } else if (pedalPct !== null) {
                combustionPropelling = false;
            } else {
                combustionPropelling = gLong === null || gLong >= -0.02;
            }
        }
    }

    const inKw = (hvKw !== null && hvKw < 0) ? -hvKw : 0;
    const minKw = st.active ? 0.50 : 0.85;
    const validNow = combustionPropelling && inKw >= minKw;

    if (validNow) {
        const clamped = Math.max(0.5, Math.min(30.0, inKw));
        st.lastKw = clamped;
        st.lastValidMs = now;
        st.active = true;
        return { active: true, chargeKw: clamped, rawKw: inKw };
    }

    // Bridge brief (< 650 ms) ZF 8HP upshift torque/current dips while ICE stays running & unbraked
    if (st.active && st.lastValidMs > 0 && now - st.lastValidMs <= 650 && typeof st.lastKw === 'number') {
        return { active: true, chargeKw: st.lastKw, rawKw: inKw };
    }

    return clear();
}

class DemoGenerator {
    constructor() {
        this.t0 = Date.now();
        this.injAcc = 0;
    }

    demoHudNav(cycle) {
        if (cycle >= 24 && cycle < 38) {
            return {
                routeActive: true,
                guide: 'BMW',
                show: {
                    kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', geom: 'EXIT_RIGHT_TAKE_RIGHT', exit: null, exitAngle: null, side: null,
                    dist: '0.4', unit: 'mi', uk: false,
                    exitBadge: '14B',
                    road: 'I-280 North - San Francisco / Cupertino Ave',
                    lanes: null, then: null,
                },
                hasLanes: false,
                miniMapActive: false,
                miniMapReason: '',
                wocHudShowing: false,
                hudSlots: '',
                summary: 'BMW: branch HIGHWAY_OUT_RIGHT [Exit 14B] 0.4mi (demo)',
            };
        }
        if (cycle >= 38 && cycle < 44) {
            return {
                routeActive: true,
                guide: 'BMW',
                show: {
                    kind: 'roundabout', dir: null, geom: null, exit: 2, exitAngle: 180, side: 'right',
                    dist: '450', unit: 'ft', uk: false, exitBadge: null, road: 'N First St', lanes: null, then: null,
                },
                hasLanes: false,
                miniMapActive: false,
                miniMapReason: '',
                wocHudShowing: false,
                hudSlots: '',
                summary: 'BMW: roundabout exit 2 450ft (demo)',
            };
        }
        return {
            routeActive: true,
            guide: 'BMW',
            show: {
                kind: 'turn', dir: 'RIGHT', geom: null, exit: null, exitAngle: null, side: null,
                dist: cycle < 18 ? '0.3' : '400', unit: cycle < 18 ? 'mi' : 'ft', uk: false,
                exitBadge: null,
                road: 'Stevens Creek Blvd / Valley Fair',
                lanes: {
                    lanes: [
                        { follow: 'NONE', follows: [], others: ['LEFT'], hi: false, info: 'NONE' },
                        { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' },
                        { follow: 'RIGHT', follows: ['RIGHT'], others: ['STRAIGHT_ON'], hi: true, info: 'NONE' },
                        { follow: 'RIGHT', follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                    ],
                    rec: 3,
                    markers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
                },
                then: null,
            },
            hasLanes: true,
            miniMapActive: false,
            miniMapReason: '',
            wocHudShowing: false,
            hudSlots: '',
            summary: 'BMW: turn RIGHT (demo)',
        };
    }

    sample(kind, nowMs) {
        const t = ((nowMs - this.t0) / 1000);
        if (kind === 'charging') {
            const soc = Math.min(99, 68 + Math.floor((t % 120) / 15));
            const remainMin = Math.max(12, Math.round((100 - soc) * 3.1));
            const fin = new Date(nowMs + remainMin * 60000);
            const fh = fin.getHours();
            const fm = fin.getMinutes();
            const fStr = (fh < 10 ? '0' : '') + fh + ':' + (fm < 10 ? '0' : '') + fm;
            return {
                speedKmh: 0, rpm: 0, gear: 0, stage: 'P', program: 'D',
                hvKw: -3.5,
                hvVolts: 396,
                soc,
                battTempC: 24.0,
                oilTempC: 29,
                coolantTempC: 31,
                boostBar: null, dmeFuelLh: 0, injVolumeRaw: 0,
                erangeKm: 26, frangeKm: 390,
                gLong: 0, gLat: 0, pedalPct: 0, driverBraking: false, torqueNm: 0, massKg: 2100,
                frictionG: 0, frictionKw: 0, pureRegen: false, absActive: false,
                driveMode: 'eco', ambientC: 19.0, cabinTempC: 20.5, cabinHvacMode: 'fan', gearboxOilC: 32, v12: 13.7, soc12: 91, iatC: 22, xdriveFrontPct: 0,
                leadVehicle: { active: false, gapM: null, headwaySec: null, relSpeedKmh: null, status: 'parked' },
                tpms: {
                    FL: { pressureBar: 2.4, targetBar: 2.4, tempC: 24 },
                    FR: { pressureBar: 2.4, targetBar: 2.4, tempC: 24 },
                    RL: { pressureBar: 2.6, targetBar: 2.6, tempC: 24 },
                    RR: { pressureBar: 2.6, targetBar: 2.6, tempC: 24 },
                },
                charging: {
                    active: true,
                    plugConnected: true,
                    plugLocked: true,
                    phases: 1,
                    preconActive: false,
                    addedKwh: Number((3.4 + ((soc - 68) * 0.11)).toFixed(2)),
                    source: 'bmw_lsc',
                    chargeKw: 3.5,
                    maxAmps: 16,
                    targetSoc: 100,
                    remainMin,
                    remainText: formatRemainDuration(remainMin),
                    finishTimeText: fStr,
                },
                hudNav: { routeActive: false, guide: null, show: null, hasLanes: false, miniMapActive: false, miniMapReason: '', wocHudShowing: false, hudSlots: '', summary: 'No active route' },
                vehicleSpec: { chassis: 'G30', engineType: 'phev', gearboxType: 'auto', gearCount: 8, cylinders: 4, raw: 'demo' },
                hasEv: true,
                hasFuelTank: true,
                demoVehicleType: 'phev',
                demo: true,
            };
        }
        const cycle = t % 48; // 48-second driving scenario loop
        const demoHvacMode = cycle < 20 ? 'cooling' : (cycle < 34 ? 'fan' : 'heating');
        if (kind === 'bev') {
            let speedKmh = 68, hvKw = 18.4, gLong = 0.03, pedalPct = 24, driverBraking = false;
            let emotorRpm = 5640, emotorTorqueNm = 128, hvVolts = 388, brakeBar = 0, driveMode = 'comfort';
            if (cycle >= 10 && cycle < 20) {
                speedKmh = 104; hvKw = 142.0; gLong = 0.42; pedalPct = 68;
                emotorRpm = 8420; emotorTorqueNm = 340; hvVolts = 378; driveMode = 'sport';
            } else if (cycle >= 20 && cycle < 28) {
                speedKmh = 58; hvKw = -52.0; gLong = -0.18; pedalPct = 0; driverBraking = true;
                emotorRpm = 4810; emotorTorqueNm = -175; hvVolts = 402; brakeBar = 0;
            } else if (cycle >= 28 && cycle < 36) {
                speedKmh = 38; hvKw = -68.0; gLong = -0.44; pedalPct = 0; driverBraking = true;
                emotorRpm = 3150; emotorTorqueNm = -215; hvVolts = 404; brakeBar = 22;
            } else if (cycle >= 36 && cycle < 42) {
                speedKmh = 84; hvKw = 14.8; gLong = 0.0; pedalPct = 18;
                emotorRpm = 6950; emotorTorqueNm = 85; hvVolts = 390; driveMode = 'eco';
            } else if (cycle >= 42) {
                speedKmh = 0; hvKw = 1.4; gLong = 0.0; pedalPct = 0; driverBraking = true;
                emotorRpm = 0; emotorTorqueNm = 0; hvVolts = 394; brakeBar = 14;
            }
            const fbBev = computeFrictionBrake({
                speedKmh, rpm: 0, gear: null, hvKw, gLong, pedalPct, driverBraking,
                torqueNm: emotorTorqueNm, massKg: 2185, brakeBar,
            });
            const bevLead = (cycle >= 36 && cycle < 42)
                ? { active: false, gapM: null, headwaySec: null, relSpeedKmh: null, status: 'clear' }
                : (cycle >= 20 && cycle < 36)
                    ? { active: true, gapM: 18.0, headwaySec: 18.0 / (Math.max(12, speedKmh) / 3.6), relSpeedKmh: -9.5, status: 'demo' }
                    : (speedKmh < 5
                        ? { active: true, gapM: 4.5, headwaySec: null, relSpeedKmh: 0, status: 'demo' }
                        : { active: true, gapM: 36.0, headwaySec: 36.0 / (speedKmh / 3.6), relSpeedKmh: -1.0, status: 'demo' });
            return {
                speedKmh, rpm: 0, gear: 0, stage: 'D', program: 'D',
                hvKw, hvVolts,
                soc: 64 - Math.floor((cycle % 48) * 0.08),
                battTempC: 24.5,
                oilTempC: null, coolantTempC: null, boostBar: null,
                dmeFuelLh: null, injVolumeRaw: null,
                erangeKm: 286, frangeKm: null,
                gLong,
                gLat: 0.16 * Math.sin(t * 0.65),
                pedalPct,
                driverBraking,
                torqueNm: emotorTorqueNm,
                emotorRpm,
                emotorTorqueNm,
                massKg: 2185,
                brakeBar,
                frictionG: fbBev.frictionG,
                frictionKw: fbBev.frictionKw,
                pureRegen: fbBev.pureRegen,
                brakeHold: fbBev.brakeHold,
                absActive: fbBev.absActive,
                driveMode,
                ambientC: 21.0,
                cabinTempC: 21.5,
                cabinHvacMode: demoHvacMode,
                gearboxOilC: null,
                v12: 14.1,
                soc12: 88,
                iatC: null,
                xdriveFrontPct: 0,
                leadVehicle: bevLead,
                tpms: {
                    FL: { pressureBar: 2.5, targetBar: 2.5, tempC: 33 },
                    FR: { pressureBar: 2.5, targetBar: 2.5, tempC: 34 },
                    RL: { pressureBar: 2.7, targetBar: 2.7, tempC: 32 },
                    RR: { pressureBar: 2.7, targetBar: 2.7, tempC: 33 },
                },
                hudNav: this.demoHudNav(cycle),
                vehicleSpec: { chassis: 'G08', engineType: 'bev', gearboxType: 'auto', gearCount: 0, cylinders: 0, raw: 'demo' },
                hasEv: true,
                hasFuelTank: false,
                demoVehicleType: 'bev',
                demo: true,
            };
        }
        if (kind === 'ice') {
            const warm = Math.min(1, Math.max(0, (cycle - 4) / 22));
            const oilTempC = 32 + warm * 64;
            const coolantTempC = 55 + warm * 35;
            let speedKmh = 68, rpm = 1850, gear = 5, boostBar = 0.25, stage = 'D', program = 'D', fuelLh = 6.2;
            let gLong = 0.02, pedalPct = 22, driverBraking = false, torqueNm = 120;
            if (cycle >= 16 && cycle < 26) {
                speedKmh = 96; rpm = 3200; gear = 5; boostBar = 0.58; fuelLh = 12.4;
                gLong = 0.26; pedalPct = 58; torqueNm = 260;
            } else if (cycle >= 26 && cycle < 32) {
                speedKmh = 108; rpm = 1750; gear = 7; boostBar = 0.0; fuelLh = 0.0;
                gLong = -0.05; pedalPct = 0; torqueNm = -32;
            } else if (cycle >= 32 && cycle < 38) {
                speedKmh = 48; rpm = 1400; gear = 4; boostBar = 0.0; fuelLh = 0.0;
                gLong = -0.32; pedalPct = 0; driverBraking = true; torqueNm = -25;
            } else if (cycle >= 38 && cycle < 44) {
                speedKmh = 72; rpm = 2600; gear = 4; stage = 'D'; program = 'S'; boostBar = 0.42; fuelLh = 9.1;
                gLong = 0.10; pedalPct = 36; torqueNm = 185;
            } else if (cycle >= 44) {
                speedKmh = 0; rpm = 720; gear = 1; stage = 'D'; program = 'D'; boostBar = 0.0; fuelLh = 0.9;
                gLong = 0.0; pedalPct = 0; driverBraking = true; torqueNm = 15;
            }
            this.injAcc += fuelLh * 140;
            const fb = computeFrictionBrake({ speedKmh, rpm, gear, gLong, pedalPct, driverBraking, torqueNm, massKg: 1780 });
            const iceLead = (cycle >= 26 && cycle < 32)
                ? { active: false, gapM: null, headwaySec: null, relSpeedKmh: null, status: 'clear' }
                : (cycle >= 32 && cycle < 38)
                    ? { active: true, gapM: 17.5, headwaySec: 17.5 / (Math.max(12, speedKmh) / 3.6), relSpeedKmh: -11.5, status: 'demo' }
                    : (speedKmh < 5
                        ? { active: true, gapM: 4.8, headwaySec: null, relSpeedKmh: 0, status: 'demo' }
                        : { active: true, gapM: 38.0, headwaySec: 38.0 / (speedKmh / 3.6), relSpeedKmh: 0, status: 'demo' });
            return {
                speedKmh, rpm, gear, stage, program,
                oilTempC, coolantTempC,
                boostBar,
                dmeFuelLh: fuelLh,
                injVolumeRaw: Math.round(this.injAcc),
                hvKw: null, hvVolts: null, soc: null, battTempC: null, erangeKm: null, frangeKm: 418,
                gLong,
                gLat: 0.14 * Math.sin(t * 0.7),
                pedalPct,
                driverBraking,
                torqueNm,
                massKg: 1780,
                frictionG: fb.frictionG,
                frictionKw: fb.frictionKw,
                pureRegen: fb.pureRegen,
                absActive: fb.absActive,
                driveMode: program === 'S' ? 'sport' : 'comfort',
                ambientC: 18.5,
                cabinTempC: 21.5,
                cabinHvacMode: demoHvacMode,
                gearboxOilC: 72 + warm * 14,
                v12: 14.1,
                soc12: 84,
                iatC: 34,
                xdriveFrontPct: 22,
                leadVehicle: iceLead,
                tpms: {
                    FL: { pressureBar: 2.4, targetBar: 2.4, tempC: 31 },
                    FR: { pressureBar: 2.4, targetBar: 2.4, tempC: 32 },
                    RL: { pressureBar: 2.6, targetBar: 2.6, tempC: 30 },
                    RR: { pressureBar: 2.6, targetBar: 2.6, tempC: 31 },
                },
                hudNav: this.demoHudNav(cycle),
                vehicleSpec: { chassis: 'G20', engineType: 'ice', gearboxType: 'auto', gearCount: 8, cylinders: 6, raw: 'demo' },
                hasEv: false,
                hasFuelTank: true,
                demoVehicleType: 'ice',
                demo: true,
            };
        }

        // Default PHEV (530e)
        let speedKmh = 72, rpm = 0, gear = 5, stage = 'D', program = 'D', hvKw = 14.2;
        let oilTempC = 48, coolantTempC = 73, boostBar = 0, fuelLh = 0;
        let driveMode = 'comfort';
        let gLong = 0.02, pedalPct = 18, driverBraking = false, torqueNm = 0;
        if (cycle >= 12 && cycle < 17) {
            speedKmh = 54; rpm = 0; gear = 4; hvKw = -26.0;
            gLong = -0.11; pedalPct = 0; driverBraking = true;
        } else if (cycle >= 17 && cycle < 22) {
            speedKmh = 36; rpm = 0; gear = 3; hvKw = -22.0;
            gLong = -0.34; pedalPct = 0; driverBraking = true;
        } else if (cycle >= 22 && cycle < 26) {
            speedKmh = 0; rpm = 0; gear = 1; hvKw = 1.6;
            gLong = 0.0; pedalPct = 0; driverBraking = true;
        } else if (cycle >= 26 && cycle < 36) {
            speedKmh = 98; rpm = 2350; gear = 6; hvKw = -6.2; oilTempC = 48; coolantTempC = 73; boostBar = 0.24; fuelLh = 7.4;
            gLong = 0.04; pedalPct = 28; torqueNm = 110;
        } else if (cycle >= 36 && cycle < 44) {
            speedKmh = 104; rpm = 2950; gear = 5; hvKw = 4.5; oilTempC = 94; coolantTempC = 92; boostBar = 0.58; fuelLh = 10.6;
            gLong = 0.22; pedalPct = 55; torqueNm = 240;
        } else if (cycle >= 44) {
            speedKmh = 82; rpm = 2650; gear = 4; program = 'S'; driveMode = 'sport'; hvKw = 3.0; oilTempC = 96; coolantTempC = 92; boostBar = 0.36; fuelLh = 8.8;
            gLong = 0.08; pedalPct = 35; torqueNm = 165;
        }
        this.injAcc += fuelLh * 140;
        const fbPhev = computeFrictionBrake({ speedKmh, rpm, gear, hvKw, gLong, pedalPct, driverBraking, torqueNm, massKg: 2100 });
        const phevLead = (cycle >= 38 && cycle < 44)
            ? { active: false, gapM: null, headwaySec: null, relSpeedKmh: null, status: 'clear' }
            : (cycle >= 12 && cycle < 22)
                ? { active: true, gapM: 16.5, headwaySec: 16.5 / (Math.max(12, speedKmh) / 3.6), relSpeedKmh: -10.2, status: 'demo' }
                : (speedKmh < 5
                    ? { active: true, gapM: 4.6, headwaySec: null, relSpeedKmh: 0, status: 'demo' }
                    : { active: true, gapM: 36.0, headwaySec: 36.0 / (speedKmh / 3.6), relSpeedKmh: -1.2, status: 'demo' });
        return {
            speedKmh, rpm, gear, stage, program,
            hvKw,
            hvVolts: 364,
            soc: 68 - Math.floor((cycle % 48) * 0.12),
            battTempC: 23.5,
            oilTempC,
            coolantTempC,
            boostBar,
            dmeFuelLh: fuelLh,
            injVolumeRaw: Math.round(this.injAcc),
            erangeKm: 31,
            frangeKm: 410,
            gLong,
            gLat: 0.12 * Math.sin(t * 0.6),
            pedalPct,
            driverBraking,
            torqueNm,
            massKg: 2100,
            frictionG: fbPhev.frictionG,
            frictionKw: fbPhev.frictionKw,
            pureRegen: fbPhev.pureRegen,
            absActive: fbPhev.absActive,
            driveMode,
            ambientC: 21.5,
            cabinTempC: 22.0,
            cabinHvacMode: demoHvacMode,
            gearboxOilC: 76,
            v12: 13.8,
            soc12: 86,
            iatC: 29,
            xdriveFrontPct: 0,
            leadVehicle: phevLead,
            tpms: {
                FL: { pressureBar: 2.4, targetBar: 2.4, tempC: 28 },
                FR: { pressureBar: 2.4, targetBar: 2.4, tempC: 29 },
                RL: { pressureBar: 2.6, targetBar: 2.6, tempC: 28 },
                RR: { pressureBar: 2.6, targetBar: 2.6, tempC: 28 },
            },
            hudNav: this.demoHudNav(cycle),
            vehicleSpec: { chassis: 'G30', engineType: 'phev', gearboxType: 'auto', gearCount: 8, cylinders: 4, raw: 'demo' },
            hasEv: true,
            hasFuelTank: true,
            demoVehicleType: 'phev',
            demo: true,
        };
    }
}

class SignalHub {
    constructor(ctx, opts) {
        this.ctx = ctx;
        this.log = (ctx && ctx.log) || { info() {}, warn() {}, error() {}, debug() {} };
        this.opts = opts || {};
        this.ipcDir = this.opts.ipcDir || process.env.CLUSTER_INFO_DIR || IPC_DIR_DEFAULT;
        this.edriveWantedPath = this.opts.edriveWantedPath || process.env.EDRIVE_WANTED_PATH || EDRIVE_WANTED_DEFAULT;
        this.edriveSharedPath = this.opts.edriveSharedPath || process.env.EDRIVE_SHARED_PATH || EDRIVE_SHARED_DEFAULT;
        this.probeLogPath = this.opts.probeLogPath || process.env.CLUSTER_METRICS_PROBE_LOG || PROBE_LOG_DEFAULT;
        this.demoGen = new DemoGenerator();
        this.guess = new GearGuess();
        this.fastKw = new FastKw();
        this.navTracker = new NavTracker(this.opts);
        this.mediaTracker = new MediaTracker();
        this.leadTracker = new LeadVehicleTracker();
        this.gearboxTracker = new GearboxTracker();
        this.regenTracker = new RegenTracker();
        this.hudAlertTracker = new HudAlertTracker({
            log: this.log,
            dataDir: this.opts.dataDir || (ctx && ctx.dataDir),
            alertLogPath: this.opts.alertLogPath,
            maxLogBytes: this.opts.maxAlertLogBytes,
            disableFileLog: this.opts.disableFileLog,
        });
        const cliLang = this.opts.cliLanguage !== undefined
            ? (function (raw) {
                const p = parseHmiLanguage(raw);
                return (p && p.valid) ? Object.assign({ source: 'CLI' }, p) : null;
            })(this.opts.cliLanguage)
            : parseCliLanguage(this.opts.argv);
        this.live = { tpms: {}, brakeRestVal: null, rawBraking: null, displayLanguage: cliLang || null };
        this._bdsGbxFirst = null;
        this._bdsGbxMoved = false;
        this._egsFails = 0;
        this._langBySource = { hmicontext: null, hmicontext2: null, cli: cliLang || null };
        this.onLanguageChange = typeof this.opts.onLanguageChange === 'function' ? this.opts.onLanguageChange : null;
        this.onSleepStateChange = typeof this.opts.onSleepStateChange === 'function' ? this.opts.onSleepStateChange : null;
        this.onCallStateChange = typeof this.opts.onCallStateChange === 'function' ? this.opts.onCallStateChange : null;
        this.onFirstLiveSignal = typeof this.opts.onFirstLiveSignal === 'function' ? this.opts.onFirstLiveSignal : null;
        this._firstLiveSignalLogged = false;
        this.callState = 0;
        this.callStateChangedAt = 0;
        this.callEndedAt = 0;
        this._condIgnitionFields = Object.create(null);
        this._condIgnitionUntil = 0;
        this._condIgnitionMonoUntil = 0;
        this._condIgnitionWallAt = 0;
        this._lastSleepActive = false;
        this._lastCondRawLog = '';
        this.hvacState = createHvacState();
        this.chargingRaw = { _shorePowerSince: 0 };
        this.tpmsRaw = { p: {}, target: {}, temp: {}, psiSeen: false };
        this.dsc = {
            sgbd: null, pressDid: null, probed: false, wheelSensorSeen: false,
            caliperBar: null, k1Bar: null, k2Bar: null, ch4Bar: null, ch8Bar: null,
            wegIstMm: null, wegLeerMm: null, regenSollNm: null, regenIstNm: null,
            lastHex: '', nrc: '', t: 0, silentSince: 0,
        };
        this.probe = { untilMs: 0, timer: null, lines: 0, savedPath: '' };
        this.carUnitsRaw = {};
        this.lastRealSignalT = 0;
        this.ipc = { active: false, list: [] };
        this.uds = { available: false, busy: 0, stats: { sent: 0, replies: 0, missed: 0, blocked: 0 }, smeAnswered: false, smeSilentSince: 0 };
        this.subs = [];
        this._dynSubs = Object.create(null);
        this._mediaActive = false;
        this._navActive = false;
        this._hudAlertsActive = false;
        this._demand = {
            gapAhead: true, climate: true, media: true, nav: true,
            brakeUds: true, hvUds: true, v12Uds: true, gbxUds: true, iatUds: true,
            performance: true, gearSecure: true, effReason: true, effSailing: true,
        };
        this._demandExtra = (this.opts.initialDemand && typeof this.opts.initialDemand === 'object') ? this.opts.initialDemand : {};
        this._deferSecondaryMs = (typeof this.opts.deferSecondaryMs === 'number' && this.opts.deferSecondaryMs > 0)
            ? Math.round(this.opts.deferSecondaryMs) : 0;
        this._secondaryPending = false;
        this._secondaryTimer = null;
        this._udsStartTimer = null;
        this.timers = [];
        this.diag = null;
        this.readers = {};
        this.stopped = false;
        this._started = false;
        this._pollNowFn = null;
        this._probeStepFn = null;
        this._lastWantedWrite = 0;
    }

    start() {
        const cfg = (this.ctx.spec && this.ctx.spec.config) || {};
        const S = cfg.scaling || {};
        const sc = (k, raw) => {
            const c = S[k];
            if (!c || raw === undefined || raw === null || raw === c.invalid) return null;
            if (typeof c.invalidFrom === 'number' && raw >= c.invalidFrom) return null;
            const v = raw * (c.factor || 1) + (c.offset || 0);
            return isFinite(v) ? v : null;
        };

        const markReal = () => {
            this.lastRealSignalT = Date.now();
            if (!this._firstLiveSignalLogged) {
                this._firstLiveSignalLogged = true;
                if (typeof this.onFirstLiveSignal === 'function') {
                    try { this.onFirstLiveSignal(); } catch (e) { /* ignore */ }
                }
            }
        };
        const watchInst = (iface, inst, handlers, extraOpts) => {
            if (!this.ctx.signals || typeof this.ctx.signals.watch !== 'function') return;
            try {
                const sub = this.ctx.signals.watch(iface, inst, handlers, this.log, extraOpts);
                if (sub && typeof sub.then === 'function') {
                    sub.then((r) => {
                        if (!r) return;
                        if (this.stopped) closeSub(r);
                        else this.subs.push(r);
                    }).catch(() => {});
                } else if (sub) {
                    this.subs.push(sub);
                }
            } catch (e) {
                this.log.warn('watch ' + iface + ': ' + (e.message || e));
            }
        };
        const watch = (iface, handlers, extraOpts) => watchInst(iface, '1', handlers, extraOpts);

        // --- TIER 1 (immediate cold-boot critical watches: sleep guard + core vitals) ---
        const emitSleepStateChange = (why) => {
            const nowSleep = this.isSleepActive();
            if (nowSleep !== this._lastSleepActive) {
                this._lastSleepActive = nowSleep;
                this.log.info('[sleep-diag] sleepActive=' + nowSleep + ' (' + why +
                    ', cond=' + String(this.live.carCondition !== undefined ? this.live.carCondition : '-') +
                    ', locked=' + Boolean(this.live.carLocked) +
                    ', huOff=' + Boolean(this.live.huOff) +
                    ', diagParked=' + Boolean(this.diag && this.diag.parked) + ')');
                if (typeof this.onSleepStateChange === 'function') {
                    try { this.onSleepStateChange(nowSleep, why); } catch (e) { /* ignore */ }
                }
            }
        };

        const onVehicleCondition = (fieldName, v) => {
            const n = conditionFromValue(v, false);
            const rawCond = v && v.statusConditionVehicle;
            if (n === undefined) {
                // Unavailable / SIGNAL_UNBEFUELLT (15): NEVER flip carLocked to false or call wakeUds()!
                // Mirror upstream PR #315: expire ignition grace after 3001ms (monotonic) when last ignition copy goes unavailable.
                if (rawCond === 15 || rawCond === 'SIGNAL_UNBEFUELLT') {
                    delete this._condIgnitionFields[fieldName];
                    if (Object.keys(this._condIgnitionFields).length === 0 && this._condIgnitionMonoUntil === Infinity) {
                        this._condIgnitionWallAt = Date.now();
                        this._condIgnitionUntil = this._condIgnitionWallAt + 3001;
                        this._condIgnitionMonoUntil = monoMs() + 3001;
                    }
                    const rawSig = fieldName + ':' + String(rawCond);
                    if (rawSig !== this._lastCondRawLog) {
                        this._lastCondRawLog = rawSig;
                        this.log.info('[sleep-diag] ' + fieldName + '=UNAVAILABLE (' + String(rawCond) + '), keeping locked=' + Boolean(this.live.carLocked));
                    }
                    emitSleepStateChange('cond_unavailable');
                }
                return;
            }
            const prevCond = this.live.carCondition;
            this.live.carCondition = n;
            if (n >= 7) {
                this._condIgnitionFields[fieldName] = true;
                this._condIgnitionUntil = Infinity;
                this._condIgnitionMonoUntil = Infinity;
            } else {
                this._condIgnitionFields = Object.create(null);
                this._condIgnitionUntil = 0;
                this._condIgnitionMonoUntil = 0;
            }
            const locked = conditionIsParked(n);
            const wasLocked = Boolean(this.live.carLocked);
            this.live.carLocked = locked;
            if (prevCond !== n || wasLocked !== locked) {
                this._lastCondRawLog = fieldName + ':' + n;
                this.log.info('[sleep-diag] ' + fieldName + '=' + n + ' (raw=' + String(rawCond !== undefined ? rawCond : '-') + ', locked=' + locked + ')');
            }
            if (wasLocked && !locked) this.wakeUds();
            emitSleepStateChange('cond_' + n);
        };
        watch('de.bmw.infrastructure.VehicleCondition', {
            VehicleCondition: (v) => onVehicleCondition('VehicleCondition', v),
            vehicleConditionNoCrc: (v) => onVehicleCondition('vehicleConditionNoCrc', v),
        });

        watchPower(this.ctx.signals, this.log, (on, raw) => {
            const nextOff = !on;
            const prevOff = Boolean(this.live.huOff);
            this.live.huOff = nextOff;
            this.live.huPowerRaw = raw;
            if (prevOff !== nextOff || !this._powerSeenLog) {
                this._powerSeenLog = true;
                this.log.info('[sleep-diag] Lifecycle.powerStateDetailed=' + raw + ' (huOff=' + nextOff + ')');
            }
            emitSleepStateChange('power_' + (on ? 'on' : 'off'));
        }).then((sub) => {
            if (!sub) return;
            if (this.stopped) {
                try { sub.close(); } catch (e) { /* ignore */ }
            } else {
                this.subs.push(sub);
            }
        });

        watch('de.bmw.infotainment.vehicle.CDS', {
            statusEngineSpeed2: (v) => {
                const val = sc('rpm', v && v.actualValueRPMEngineCrankshaft);
                if (val !== null) {
                    this.live.rpm = val;
                    markReal();
                    const g = this.guess.feed(val, this.live.speedKmh);
                    if (g !== null) this.live.guessedGear = g;
                    else if ((this.live.speedKmh || 0) < 3) this.live.guessedGear = undefined;
                }
            },
            statusEngineTemperature: (v) => {
                const cool = sc('temp', v && v.temperatureEngineDrive);
                const oil = sc('temp', v && v.temperatureEngineOilDrive);
                if (cool !== null) { this.live.coolantTempC = cool; markReal(); }
                if (oil !== null) { this.live.oilTempC = oil; markReal(); }
            },
            statusBattery2: (v) => {
                if (v && typeof v === 'object' && typeof v.conditionBatteryChargingCondition === 'number') {
                    this.live.rawSoc12 = v.conditionBatteryChargingCondition;
                }
                const s12 = decodeStatusBattery2(v);
                if (s12 !== null) {
                    this.live.soc12 = s12;
                    markReal();
                }
            },
        });

        watch('de.bmw.infotainment.vehicle.Vehicle2', {
            statusCarSpeed2: (v) => {
                const val = sc('speed', v && v.speedVehicleCentreOfGravity);
                if (val !== null) {
                    this.live.speedKmh = val;
                    markReal();
                    const g = this.guess.feed(this.live.rpm, val);
                    if (g !== null) this.live.guessedGear = g;
                    else if (val < 3) this.live.guessedGear = undefined;
                }
            },
            highVoltageStorageInfoToExternal: (v) => {
                if (v && typeof v === 'object') {
                    const eRange = v.electricRange !== undefined ? v.electricRange : v.rangeElectric;
                    if (typeof eRange === 'number' && isFinite(eRange) && eRange >= 0 && eRange < 1000) {
                        this.live.erangeKm = eRange;
                        this.live.hasEv = true;
                    }
                    // G30 SOME/IP: HighVoltageStorageInfoToExternalWrapper carries dynamic present / maximal energy
                    const pres = v.energyDischargeHighVoltageStoragePresentDynamic;
                    const maxE = v.energyDischargeHighVoltageStorageMaximalDynamic;
                    if (typeof pres === 'number' && typeof maxE === 'number' &&
                        isFinite(pres) && isFinite(maxE) && maxE > 50 && maxE < 65530 && pres >= 0 && pres <= maxE) {
                        this.live.someipSocPct = (pres / maxE) * 100;
                        this.live.hvEnergyRaw = pres + '/' + maxE;
                        this.live.hasEv = true;
                    }
                    markReal();
                }
            },
            statusMaxCapacityHVBattery: (v) => {
                const rawCap = v && typeof v === 'object' ? v.displayEnergyContentHighVoltageStorageMaximum : v;
                if (typeof rawCap === 'number' && isFinite(rawCap) && rawCap > 0 && rawCap < 4095) {
                    this.live.hvMaxCapacity = rawCap;
                    this.live.hasEv = true;
                    markReal();
                }
            },
            statusVehiclePartType: (v) => {
                const spec = decodeVehiclePartType(v);
                if (!spec) return;
                this.live.vehicleSpec = Object.assign({}, this.live.vehicleSpec || {}, spec);
                if (spec.chassis) this.live.vehicleChassis = spec.chassis;
                markReal();
            },
            statusVehicleMass: (v) => {
                const m = v && v.massVehicle;
                if (typeof m === 'number' && isFinite(m) && m >= 1000 && m <= 3500) {
                    this.live.massKg = m;
                }
            },
        });

        watch('de.bmw.infotainment.vehicle.CDS2', {
            statusLongitudinalAccelerationMassCenter: (v) => {
                const a = sc('accel', v && v.longitudinalAccelerationCentreOfGravity);
                if (a !== null) this.live.gLong = a / 9.80665;
            },
            statusLateralAccelerationMassCenter: (v) => {
                const a = sc('accel', v && v.lateralAccelerationCentreOfGravity);
                if (a !== null) this.live.gLat = a / 9.80665;
            },
            statusInjectionVolume: (v) => {
                if (!v || typeof v !== 'object') return;
                if (typeof v.injectionVolumeFuelEngine === 'number' && isFinite(v.injectionVolumeFuelEngine) &&
                    v.injectionVolumeFuelEngine >= 0 && v.injectionVolumeFuelEngine < 65535) {
                    this.live.injVolumeRaw = v.injectionVolumeFuelEngine;
                    this.live.injVolumeT = Date.now();
                    markReal();
                }
                const oil2 = sc('temp', v.oilTemperature);
                if (oil2 !== null && this.live.oilTempC === undefined) this.live.oilTempC = oil2;
            },
        });

        const noteLiveGear = (gr) => {
            if (gr === undefined) return;
            const prevG = this.live.gear;
            this.live.gear = gr;
            if (typeof gr === 'number' && gr >= 1 && gr <= 8 && this.live.gbxHwShift) {
                const hs = this.live.gbxHwShift;
                if (Date.now() - hs.atMs < 500 && (hs.to === null || hs.to === hs.from) && hs.from !== gr) {
                    hs.to = gr;
                } else if (Date.now() - hs.atMs < 500 && hs.from === null && typeof prevG === 'number' && prevG >= 1 && prevG <= 8 && prevG !== gr) {
                    hs.from = prevG;
                    hs.to = gr;
                }
            }
        };

        watch('de.bmw.infrastructure.VehicleInformation', {
            statusGearboxDrive: (v) => {
                if (!v || typeof v !== 'object') return;
                const st = stageOf(v.statusActualStageDrive);
                const gr = gearOf(v.statusActualGearDrive);
                const pg = programOf(v);
                if (st !== undefined) this.live.stage = st;
                noteLiveGear(gr);
                if (pg !== undefined) this.live.program = pg;
                markReal();
            },
            DataPowerTrain2: (v) => {
                const sel = selectionOf(v && v.statusGearSelectionDrive);
                if (!sel) return;
                if (sel.stage !== undefined) this.live.stage = sel.stage;
                noteLiveGear(sel.gear);
                markReal();
            },
            VehicleType: (v) => {
                const vt = decodeVehicleType(v);
                if (!vt || !vt.chassis) return;
                this.live.vehicleChassis = vt.chassis;
                if (!this.live.vehicleSpec || !this.live.vehicleSpec.chassis) {
                    this.live.vehicleSpec = Object.assign({}, this.live.vehicleSpec || {}, { chassis: vt.chassis });
                }
                markReal();
            },
        });

        watch('de.bmw.infotainment.misc.MDrive', {
            dataDisplayGearbox: (v) => {
                const dec = decodeMDriveGearbox(v);
                if (!dec) return;
                this.live.mdriveProgram = dec.program;
                this.live.mdriveRaw = dec.raw;
                if (dec.drivelogicActive) this.live.mdriveActive = true;
                markReal();
            },
        });

        watch('de.bmw.infotainment.drivingexcitement.FES', {
            statusFESVehicleDynamicSwitchHMI: (v) => {
                const rawActual = v && v.actualValueModeDrivingExperience;
                const rawDisp = v && v.displayModeDrivingExperience;
                let m = driveModeOf(rawActual);
                let rawUsed = rawActual;
                if (!m && rawDisp !== undefined) {
                    m = driveModeOf(rawDisp);
                    if (m) rawUsed = rawDisp;
                }
                if (rawUsed !== undefined && rawUsed !== null) {
                    const u = unwrapEnum(rawUsed);
                    if (u !== null && u !== undefined) this.live.driveModeRaw = String(u);
                }
                if (m) { this.live.driveMode = m; markReal(); }
            },
            statusSwitchDriveDynamicSport2: (v) => {
                const b = sc('boost', v && v.displayBoostPressure);
                if (b !== null) { this.live.boostBar = b; this.live.boostT = Date.now(); markReal(); }
            },
            statusActualValueTorque2: (v) => {
                if (v && typeof v.actualValueTorqueCrankshaft === 'number' && v.actualValueTorqueCrankshaft < 4095) {
                    this.live.torqueNm = v.actualValueTorqueCrankshaft * 0.5 - 1023.5;
                }
            },
            displaySportPowertrain: (v) => {
                if (this._demand && !this._demand.performance) return;
                const dec = decodeSportPowertrain(v);
                if (!dec) return;
                if (dec.emotorRpm !== null) { this.live.sportEmotorRpm = dec.emotorRpm; this.live.sportPtT = Date.now(); }
                if (dec.torqueNm !== null) { this.live.sportTorqueNm = dec.torqueNm; this.live.sportPtT = Date.now(); }
                if (dec.powerKw !== null) { this.live.sportPowerKw = dec.powerKw; this.live.sportPtT = Date.now(); }
                markReal();
            },
        });

        watch('de.bmw.infotainment.drivingexcitement.Efficiencytainment2', {
            statusBatteryTemperature: (v) => {
                if (!v || typeof v !== 'object') return;
                let rawBt = v.actualValueTemperatureHighVoltageStorage;
                if (rawBt === undefined && Array.isArray(v.list) && v.list[0]) {
                    rawBt = v.list[0].actualValueTemperatureHighVoltageStorage;
                } else if (Array.isArray(rawBt) && rawBt[0]) {
                    rawBt = rawBt[0].actualValueTemperatureHighVoltageStorage;
                }
                const bt = sc('batteryTemp', rawBt);
                if (bt !== null && bt > -40 && bt < 85) {
                    this.live.battTempC = bt;
                    markReal();
                }
            },
            statusPowerRelativHybrid: (v) => {
                if (!v || typeof v !== 'object') return;
                let rec = v;
                if (rec.displayActualValuePowerRelativeDrivingElectric === undefined) {
                    const arr = Array.isArray(v.list) ? v.list : (Array.isArray(v.elements) ? v.elements : null);
                    if (arr && arr[0]) rec = arr[0];
                    else {
                        const keys = Object.keys(v);
                        for (let i = 0; i < keys.length; i++) {
                            const sub = v[keys[i]];
                            if (Array.isArray(sub) && sub[0] && sub[0].displayActualValuePowerRelativeDrivingElectric !== undefined) {
                                rec = sub[0];
                                break;
                            }
                        }
                    }
                }
                const d = rec && rec.displayActualValuePowerRelativeDrivingElectric;
                const r = rec && rec.displayActualValuePowerRelativeRecuperation;
                if (typeof d === 'number' && typeof r === 'number' && d <= 254 && r <= 254) {
                    this.live.driveNeedlePct = d;
                    this.live.recupNeedlePct = r;
                    this.live.needleT = Date.now();
                    this.fastKw.needle(d, r, this.live.needleT);
                    markReal();
                }
            },
            statusChargeOfBatteryHybrid: (v) => {
                const rawCh = v && typeof v === 'object' ? v.displayChargingConditionHighVoltageStorage : v;
                if (typeof rawCh === 'number' && isFinite(rawCh) && rawCh < 254) {
                    this.live.rawChargeHybrid = rawCh;
                    this.live.hasEv = true;
                    if (rawCh >= 0 && rawCh <= 100 && this.live.someipSocPct === undefined) {
                        this.live.someipSocPct = rawCh;
                    }
                    markReal();
                }
            },
            statusOperatingModeHybrid: (v) => {
                const rawOp = v && typeof v === 'object' ? v.displayOperatingModeDriveHybrid : v;
                if (typeof rawOp === 'number' && isFinite(rawOp) && rawOp >= 0 && rawOp < 4095) {
                    this.live.opModeHybrid = rawOp;
                    markReal();
                }
            },
        });

        // Tier-2 passive watches (deferred slightly after cold-boot core signals + cluster-render connect)
        const startTier2Passive = () => {
            if (this.stopped) return;
            watch('de.bmw.infotainment.lsc.LSCDataSink', {
                statusHighVoltageStorage: (v) => {
                    if (!v || typeof v !== 'object') return;
                    let x = v.actualValueVoltageHighVoltageStorage;
                    if (x === undefined && Array.isArray(v.list) && v.list[0]) x = v.list[0].actualValueVoltageHighVoltageStorage;
                    if (typeof x === 'number' && isFinite(x)) {
                        const volts = x > 1500 ? x / 10 : x;
                        if (volts > 150 && volts < 500) {
                            this.live.lscVolts = volts;
                            this.live.lscVoltsT = Date.now();
                            markReal();
                        }
                    }
                },
            });

            watch('de.bmw.infrastructure.analytics.BasicDataSet', {
                basicDataSet: (v) => {
                    if (!v || typeof v !== 'object') return;
                    const rawGbx = v.valueTemperatureTransmissionOil;
                    if (typeof rawGbx === 'number' && isFinite(rawGbx) && rawGbx !== 255) {
                        const bdsC = rawGbx - 48;
                        if (bdsC >= -40 && bdsC <= 180) {
                            if (this._bdsGbxFirst === null) this._bdsGbxFirst = rawGbx;
                            else if (rawGbx !== this._bdsGbxFirst) this._bdsGbxMoved = true;
                            this.live.gearboxOilBdsC = bdsC;
                            const egsFresh = this.live.gearboxOilEgsT && (Date.now() - this.live.gearboxOilEgsT < 20000);
                            if (!egsFresh && (this._bdsGbxMoved || this._egsFails >= 3 || this.live.gearboxOilEgsC === undefined)) {
                                this.live.gearboxOilC = bdsC;
                            }
                        }
                    }
                    const ex = decodeBasicDataSetExtras(v);
                    if (ex.xdriveFrontPct !== undefined) this.live.xdriveFrontPct = ex.xdriveFrontPct;
                    if (ex.emotorRpm !== undefined) { this.live.bdsEmotorRpm = ex.emotorRpm; this.live.bdsEmotorT = Date.now(); }
                    if (ex.emotorTorqueNm !== undefined) { this.live.bdsEmotorTorqueNm = ex.emotorTorqueNm; this.live.bdsEmotorT = Date.now(); }
                    if (ex.roadGripMu !== undefined) this.live.roadGripMu = ex.roadGripMu;
                    if (ex.ibsV12 !== undefined && this.live.v12 === undefined) this.live.ibsV12 = ex.ibsV12;
                    markReal();
                },
            });

            watch('de.bmw.infotainment.vehicle.Charging', {
                statusChargingCable: (v) => {
                    if (!v || typeof v !== 'object') return;
                    const c = this.chargingRaw;
                    const w = v.statusChargingWirePlugged;
                    if (w === 1 || w === 'KABEL_GESTECKT') c.wirePlugged = true;
                    else if (w === 0 || w === 'KEIN_KABEL_GESTECKT') c.wirePlugged = false;
                    const dc = v.statusDirectCurrentChargingWirePlugged;
                    if (dc === 1 || dc === 'DC_MINUS_LADESTECKER_GESTECKT') c.dcPlugged = true;
                    else if (dc === 0 || dc === 'DC_MINUS_LADESTECKER_NICHT_GESTECKT') c.dcPlugged = false;
                    const cm = v.chargingTypeImmediate;
                    if (typeof cm === 'number') c.chargeMethod = cm;
                    else if (typeof cm === 'string') c.chargeMethod = /KEIN|FEHLER|UNBEFUELLT|NICHT/.test(cm) ? 0 : 1;
                    markReal();
                },
                displayChargingStatus: (v) => {
                    if (!v || typeof v !== 'object') return;
                    const c = this.chargingRaw;
                    const p = v.statusChargeControlPlug;
                    if (p === 2 || p === 'LADESTECKER_VERRIEGELT') c.plugLocked = true;
                    else if (p === 1 || p === 'LADESTECKER_ENTRIEGELT') c.plugLocked = false;
                    if (typeof v.statusSoeChargingTarget === 'number' && v.statusSoeChargingTarget >= 10 && v.statusSoeChargingTarget <= 100) {
                        c.targetSoc = v.statusSoeChargingTarget;
                    }
                    markReal();
                },
                lastStateCallCharging: feedLastStateCharging,
            });

            watchInst('com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime', 'Inst1', {
                current: (v) => {
                    if (this.live.carClockSource === 'kombi_clock') return;
                    const off = calcAutoTimeOffsetMin(v, Date.now());
                    if (off !== null) {
                        this.live.carClockOffsetMin = off;
                        this.live.carClockSource = 'autotime';
                    }
                },
            });

            watch('de.bmw.chassis.VehicleStabilizationManagement', {
                StabilizationManagement: (v) => {
                    if (!v || typeof v !== 'object') return;
                    const rawBr = v.statusBrakingDriver;
                    if (rawBr !== undefined && rawBr !== null) {
                        this.live.rawBraking = rawBr;
                        // Auto-learn resting enum value when cruising on throttle & accelerating
                        if ((this.live.pedalPct || 0) > 8 && (this.live.gLong || 0) >= 0.01 && rawBr !== 3) {
                            this.live.brakeRestVal = rawBr;
                        }
                        const br = flagActive(rawBr, this.live.brakeRestVal);
                        if (br !== null) this.live.driverBraking = br;
                    }
                    const ab = flagActive(v.qualifierFunctionABS);
                    if (ab !== null) this.live.absActive = ab;
                    if (v.statusUnitRunDSC !== undefined && v.statusUnitRunDSC !== null) {
                        this.live.dscPumpState = v.statusUnitRunDSC;
                    }
                },
            });

            watch('de.bmw.powertrain.AcceleratorPedal', {
                AngleAcceleratorPedal: (v) => {
                    const rawPed = v && v.actualValueAngleAcceleratorPedal;
                    let p = sc('pedal', rawPed);
                    if (p === null && typeof rawPed === 'number' && isFinite(rawPed) && rawPed < 65535) {
                        p = rawPed * 0.025;
                    }
                    if (p !== null && p >= -2 && p <= 102) {
                        this.live.pedalPct = Math.max(0, Math.min(100, p));
                        if (this.live.pedalPct > 8 && (this.live.gLong || 0) >= 0.01 &&
                            this.live.rawBraking !== null && this.live.rawBraking !== 3) {
                            this.live.brakeRestVal = this.live.rawBraking;
                            this.live.driverBraking = false;
                        }
                    }
                },
            });
        };

        const feedChargingLimit = (v) => {
            if (!v || typeof v !== 'object') return;
            const c = this.chargingRaw;
            c.restStatus = v.displayRestTimeEndOfChargingStatus;
            c.hrStatus = v.displayChargingTimeHrStatus;
            c.mnStatus = v.displayChargingTimeMnStatus;
            c.effStatus = v.displayChargingCurrentEffStatus;
            const ok = (st) => st === undefined || st === 1 || st === 'ANZEIGE';
            if (ok(c.effStatus) && typeof v.displayChargingCurrentEffect === 'number' && v.displayChargingCurrentEffect > 0 && v.displayChargingCurrentEffect < 250) {
                c.maxAmps = v.displayChargingCurrentEffect;
            } else if (typeof v.displayChargingCurrentLimitMode2 === 'number' && v.displayChargingCurrentLimitMode2 >= 4 && v.displayChargingCurrentLimitMode2 < 250 && c.maxAmps === undefined) {
                c.maxAmps = v.displayChargingCurrentLimitMode2;
            }
            markReal();
        };

        const feedChargingStatus2 = (v) => {
            if (!v || typeof v !== 'object') return;
            const c = this.chargingRaw;
            const ok = (st) => st === undefined || st === 1 || st === 'ANZEIGE';
            const bad = (st) => st === 2 || st === 'KEINE_ANZEIGE' || st === 13 || st === 14 || st === 15 ||
                (typeof st === 'string' && /NICHT_VERFUEGBAR|FEHLER|UNBEFUELLT/.test(st));
            if (typeof v.displayResidualTimeEndOfCharging === 'number') {
                if (!bad(c.restStatus) && v.displayResidualTimeEndOfCharging > 0 && v.displayResidualTimeEndOfCharging < 65000) {
                    c.residualMin = v.displayResidualTimeEndOfCharging;
                } else if (v.displayResidualTimeEndOfCharging === 0 || bad(c.restStatus)) {
                    c.residualMin = null;
                }
            }
            const hrOk = ok(c.hrStatus) || (!bad(c.hrStatus) && typeof v.displayChargingTimeHour === 'number' && v.displayChargingTimeHour <= 23);
            const mnOk = ok(c.mnStatus) || (!bad(c.mnStatus) && typeof v.displayChargingTimeMinute === 'number' && v.displayChargingTimeMinute <= 59);
            if (hrOk && mnOk && typeof v.displayChargingTimeHour === 'number' && v.displayChargingTimeHour <= 23 &&
                typeof v.displayChargingTimeMinute === 'number' && v.displayChargingTimeMinute <= 59) {
                c.endHour = v.displayChargingTimeHour;
                c.endMin = v.displayChargingTimeMinute;
            } else if (bad(c.hrStatus) || v.displayChargingTimeHour >= 24) {
                c.endHour = null;
                c.endMin = null;
            }
            markReal();
        };

        const feedLastStateCharging = (v) => {
            if (!v || typeof v !== 'object') return;
            const c = this.chargingRaw;
            const s = v.chargingStatusLsc;
            if (s === 2 || s === 'LADEN_AKTIV') c.lscStatus = 'active';
            else if (s === 1 || s === 'INITIALISIERUNG') c.lscStatus = 'init';
            else if (s === 3 || s === 'LADEPAUSE') c.lscStatus = 'paused';
            else if (s === 4 || s === 'LADEN_BEENDET' || s === 'LADEBEENDET') c.lscStatus = 'done';
            else if (s === 5 || s === 'LADEFEHLER') c.lscStatus = 'error';
            else if (s === 0 || s === 'KEIN_LADEN') c.lscStatus = 'none';
            const ph = v.amountPhasesCharging;
            if (ph === 1 || ph === 'EIN_PHASIG') c.phases = 1;
            else if (ph === 2 || ph === 'ZWEI_PHASIG') c.phases = 2;
            else if (ph === 3 || ph === 'DREI_PHASIG') c.phases = 3;
            else if (ph === 0 || ph === 'KEIN_LADEN') c.phases = null;
            const pr = v.statusPreConditioningReleaseAct;
            if (pr === 1 || pr === 'VOKO_AKTIV') c.preconActive = true;
            else if (pr === 0 || pr === 'VOKO_NICHT_AKTIV') c.preconActive = false;
            if (typeof v.predictionChargingDuration === 'number' && v.predictionChargingDuration > 0 && v.predictionChargingDuration < 65000) {
                c.predDurMin = v.predictionChargingDuration;
            }
            if (typeof v.displayActValueSoc === 'number' && v.displayActValueSoc >= 0 && v.displayActValueSoc <= 100 && this.live.someipSocPct === undefined) {
                this.live.someipSocPct = v.displayActValueSoc;
            }
            markReal();
        };

        watch('de.bmw.infotainment.vehicle.Vehicle', {
            statusNewCurrentUnitsStatusExt: (v) => {
                this.carUnitsRaw.ext = v;
                this._recomputeTpms();
                markReal();
            },
            chargingStatus2: feedChargingStatus2,
            displayChargingCurrentLimit2: feedChargingLimit,
            lastStateCallCharging: feedLastStateCharging,
        });

        watch('de.bmw.infrastructure.EnvironmentalInformation', {
            ExteriorTemperature: (v) => {
                const a = sc('ambient', v && v.temperatureExterior);
                if (a !== null) this.live.ambientC = a;
            },
            UnitBN2020: (v) => {
                this.carUnitsRaw.bn = v;
                this._recomputeTpms();
                markReal();
            },
        });

        const updateHudHardware = () => {
            const res = decodeHudHardware(this.live.hudCfgRaw, this.live.hudCfg2Raw, this.live.hudStatusRaw);
            if (res.hasHud === null) return;
            // Once physical HUD is definitively proven present on this car, never regress to false
            if (res.hasHud === false && this.live.hudDetected === true) return;
            const prev = this.live.hudDetected;
            this.live.hudDetected = res.hasHud;
            this.live.hudDetectSource = res.source || 'kombi';
            if (prev !== res.hasHud) {
                if (this.log && typeof this.log.info === 'function') {
                    this.log.info('hud hardware detected: ' + (res.hasHud ? 'equipped' : 'absent') + ' (' + this.live.hudDetectSource + ')');
                }
                const sVals = (this.ctx && this.ctx.settings && this.ctx.settings.values) || {};
                const nextExtra = Object.assign({}, this._demandExtra || {}, {
                    hudAvailable: Boolean(sVals.forceHud === true || res.hasHud !== false),
                });
                this.syncDemand(sVals, nextExtra);
            }
        };

        watch('de.bmw.infotainment.KombiIF', {
            statusActiveCCMessage: (v) => {
                if (this.hudAlertTracker) this.hudAlertTracker.feedCheckControl(v, Date.now());
            },
            configurationHUD: (v) => {
                this.live.hudCfgRaw = v;
                updateHudHardware();
                markReal();
            },
            configurationHUD2: (v) => {
                this.live.hudCfg2Raw = v;
                updateHudHardware();
            },
            statusHUDSelection: (v) => {
                this.live.hudStatusRaw = v;
                updateHudHardware();
                markReal();
            },
            statusRangeTankStatus: (v) => {
                if (!v || typeof v !== 'object') return;
                let hasValidTank = false;
                if (typeof v.range === 'number' && v.range < 4095) {
                    this.live.frangeKm = v.range;
                    hasValidTank = true;
                }
                if (typeof v.fluidLevelFuelTank === 'number' && v.fluidLevelFuelTank < 255) {
                    this.live.fuelTankLevel = v.fluidLevelFuelTank;
                    hasValidTank = true;
                }
                if (hasValidTank) {
                    this.live.hasFuelTank = true;
                } else if (this.live.hasFuelTank !== true && (v.range === 4095 || v.fluidLevelFuelTank === 255)) {
                    this.live.hasFuelTank = false;
                }
                if (typeof v.mileageKilometre === 'number' && v.mileageKilometre < 16777215) {
                    this.live.odoKm = v.mileageKilometre;
                }
            },
            displayRangeElectricVehicle: (v) => {
                const rawEr = v && typeof v === 'object' ? v.displayRangeElectricVehicle : v;
                if (typeof rawEr === 'number' && isFinite(rawEr) && rawEr >= 0 && rawEr < 4095) {
                    const inMiles = this.resolvedUnits().distUnit === 'mi';
                    this.live.erangeKm = inMiles ? rawEr * 1.609344 : rawEr;
                    this.live.hasEv = true;
                    markReal();
                }
            },
            statusBordcomputerAverage: (v) => {
                if (!v || typeof v !== 'object') return;
                this.carUnitsRaw.bc = v;
                let changed = false;
                if (typeof v.consumptionAverage1BC1 === 'number') {
                    if (v.consumptionAverage1BC1 > 0 && v.consumptionAverage1BC1 < 4093) {
                        const l100 = bcToL100(v.consumptionAverage1BC1 * 0.1, v.statusUnitOfMeasurementConsumptionBC);
                        if (l100 !== null) { this.live.bcFuelLPer100km = l100; changed = true; }
                    } else if (v.consumptionAverage1BC1 >= 4093) {
                        this.live.bcFuelLPer100km = undefined;
                        changed = true;
                    }
                }
                if (typeof v.speedAverage1BC1 === 'number') {
                    // Reject BMW 12-bit BN2020 dash/invalid sentinels (4093=0xFFD, 4094=0xFFE, 4095=0xFFF)
                    if (v.speedAverage1BC1 > 0 && v.speedAverage1BC1 < 4093) {
                        const isMph = /MPH/i.test(String(v.statusUnitOfMeasurementSpeedBC || ''));
                        this.live.bcAvgSpeedKmh = (v.speedAverage1BC1 * 0.1) * (isMph ? 1.609344 : 1);
                    } else {
                        this.live.bcAvgSpeedKmh = undefined;
                    }
                }
                if (changed && typeof this._reapplyResetLogic === 'function') this._reapplyResetLogic();
            },
            statusBordcomputerTravelData: (v) => {
                if (!v || typeof v !== 'object') return;
                // KombiIF.statusBordcomputerTravelData.wayPassed is a UInt16 in the car's display distance
                // unit (miles on US/UK cars, km on metric cars); 0xFFFD (65533)..0xFFFF (65535) are BMW
                // BN2020 unavailable/invalid sentinels (e.g. freshly unplugged "Since Charging").
                if (typeof v.wayPassed === 'number' && isFinite(v.wayPassed)) {
                    if (v.wayPassed >= 0 && v.wayPassed < 65530) {
                        this.live.rawWayPassed = v.wayPassed;
                        const carDistUnit = this.detectedUnits().distUnit || this.resolvedUnits().distUnit;
                        this.live.tripDistKm = carDistUnit === 'mi' ? (v.wayPassed * 1.609344) : v.wayPassed;
                    } else {
                        this.live.rawWayPassed = undefined;
                        this.live.tripDistKm = undefined;
                    }
                }
                if (typeof v.rideDurationHours === 'number' && typeof v.rideDurationMinutes === 'number') {
                    if (v.rideDurationHours >= 0 && v.rideDurationHours < 4093 &&
                        v.rideDurationMinutes >= 0 && v.rideDurationMinutes < 60) {
                        this.live.tripMinutes = v.rideDurationHours * 60 + v.rideDurationMinutes;
                    } else {
                        this.live.tripMinutes = undefined;
                    }
                }
            },
            statusBordcomputerElectricData: (v) => {
                if (!v || typeof v !== 'object') return;
                if (typeof v.consumptionAverageElectricBC1 === 'number') {
                    if (v.consumptionAverageElectricBC1 > 0 && v.consumptionAverageElectricBC1 < 4093) {
                        this.live.bcEvRaw = v.consumptionAverageElectricBC1;
                        const kmKwh = bcEvToKmPerKwh(
                            v.consumptionAverageElectricBC1,
                            v.statusUnitOfMeasurementConsumptionElectricBC,
                            v.commaPositionValueBC,
                            false,
                            this.resolvedUnits().evEffUnit
                        );
                        if (kmKwh !== null) {
                            this.live.bcEvKmPerKwh = kmKwh;
                            if (typeof this._reapplyResetLogic === 'function') this._reapplyResetLogic();
                        }
                    } else if (v.consumptionAverageElectricBC1 >= 4093) {
                        this.live.bcEvKmPerKwh = undefined;
                        if (typeof this._reapplyResetLogic === 'function') this._reapplyResetLogic();
                    }
                }
            },
            statusConsumptionAverageElectricVehicle: (v) => {
                if (!v || typeof v !== 'object') return;
                if (typeof v.consumptionAverageElectricVehicleBC1 === 'number') {
                    if (v.consumptionAverageElectricVehicleBC1 > 0 && v.consumptionAverageElectricVehicleBC1 < 4093) {
                        const kmKwh = bcEvToKmPerKwh(
                            v.consumptionAverageElectricVehicleBC1,
                            v.unitOfMeasurementConsumptionElectricVehicleBC,
                            null,
                            false,
                            this.resolvedUnits().evEffUnit
                        );
                        if (kmKwh !== null) {
                            this.live.bcEvKmPerKwh = kmKwh;
                            if (typeof this._reapplyResetLogic === 'function') this._reapplyResetLogic();
                        }
                    } else if (v.consumptionAverageElectricVehicleBC1 >= 4093) {
                        this.live.bcEvKmPerKwh = undefined;
                        if (typeof this._reapplyResetLogic === 'function') this._reapplyResetLogic();
                    }
                }
            },
            statusKombiSelection: (v) => {
                this.mediaTracker.feedKombiSelection(v, Date.now());
            },
            statusShowTimeDate: (v) => {
                const off = calcKombiShowTimeOffsetMin(v, Date.now());
                if (off !== null) {
                    this.live.carClockOffsetMin = off;
                    this.live.carClockSource = 'kombi_clock';
                }
            },
            timeDateUTC: (v) => {
                if (!v || typeof v !== 'object') return;
                // BMW BN2020 timeDateUTC: timeZonesOffsetAutomaticallyUTC (15-min steps, 48 = UTC+0; 255 = invalid),
                // offsetWintertimeSummertimeUTC (hours: 0 = winter/std, 1 = +1h summer DST, 15 = invalid).
                const rawTz = v.timeZonesOffsetAutomaticallyUTC;
                if (typeof rawTz === 'number' && rawTz < 200 &&
                    this.live.carClockSource !== 'kombi_clock' && this.live.carClockSource !== 'autotime') {
                    const dstRaw = (typeof v.offsetWintertimeSummertimeUTC === 'number' && v.offsetWintertimeSummertimeUTC < 4)
                        ? v.offsetWintertimeSummertimeUTC : 0;
                    const offMin = (rawTz - 48) * 15 + dstRaw * 60;
                    if (offMin >= -720 && offMin <= 840) {
                        this.live.carClockOffsetMin = offMin;
                        this.live.carClockSource = 'kombi_utc';
                    }
                }
            },
        });

        watchInst('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'HMI_CID', {
            currentTimeZone: (v) => {
                if (this.live.carClockSource === 'kombi_clock' ||
                    this.live.carClockSource === 'autotime' ||
                    this.live.carClockSource === 'kombi_utc') {
                    return;
                }
                const off = parseHmiTimeZoneOffsetMin(v);
                if (off !== null) {
                    this.live.carClockOffsetMin = off;
                    this.live.carClockSource = 'hmi_tz';
                }
            },
            currentDisplayLanguage: (v) => {
                this._handleDisplayLanguage(v, 'HMIContext');
            },
        });

        watchInst('de.bmw.infotainment.hmi.hmicontext2.HMIContext2', '1', {
            currentDisplayLanguage: (v) => {
                this._handleDisplayLanguage(v, 'HMIContext2');
            },
        });

        watch('de.bmw.body.Light', {
            StatusFunctionsIndicators: (v) => this.mediaTracker.feedTurnSignal(v, Date.now()),
            IndicatorSteeringColumn: (v) => this.mediaTracker.feedStalk(v, Date.now(), 'stalk'),
            IndicatorSteeringColumnComplete: (v) => this.mediaTracker.feedStalk(v, Date.now(), 'stalk_complete'),
        });

        this._started = true;
        const startSecondary = () => {
            if (this.stopped) return;
            this._secondaryPending = false;
            this._secondaryTimer = null;
            startTier2Passive();
            this.syncDemand(this.ctx.settings && this.ctx.settings.values ? this.ctx.settings.values : {}, this._demandExtra);
        };
        if (this._deferSecondaryMs > 0) {
            this._secondaryPending = true;
            // Precompute demand flags synchronously without flooding lanes[1] ahead of Tier-1 + cluster-render
            this.syncDemand(this.ctx.settings && this.ctx.settings.values ? this.ctx.settings.values : {}, this._demandExtra);
            this._secondaryTimer = setTimeout(startSecondary, this._deferSecondaryMs);
            if (this._secondaryTimer && typeof this._secondaryTimer.unref === 'function') this._secondaryTimer.unref();
        } else {
            startSecondary();
        }

        // Poll /dev/shm/cluster-info at 500 ms during startup (first 10s monotonic), while peer IPC is active, or
        // when Diagnostics is open; back off to 3000 ms once steady-state idle with no peer IPC app present.
        const ipcStartMono = monoMs();
        let ipcIdleTick = 0;
        const ipcTimer = setInterval(() => {
            const fastIpc = this.ipc.active || (this._demandExtra && this._demandExtra.diagVisible) || (monoMs() - ipcStartMono < 10000);
            if (!fastIpc) {
                ipcIdleTick++;
                if (ipcIdleTick % 6 !== 0) return;
            } else {
                ipcIdleTick = 0;
            }
            try { this._scanIpc(); } catch (e) { this.log.warn('ipc: ' + (e.message || e)); }
        }, 500);
        this.timers.push(ipcTimer);
        try { this._scanIpc(); } catch (e) { /* ignore initial */ }

        // Start strict ReadOnlyDiag poller (0x22 / 0x01 / 0x09 only) slightly after Tier-2 on car cold boot
        const startUdsNow = () => {
            this._udsStartTimer = null;
            if (this.stopped) return;
            this._startUds().catch((e) => this.log.warn('uds init: ' + (e.message || e)));
        };
        if (this._deferSecondaryMs > 0) {
            this._udsStartTimer = setTimeout(startUdsNow, this._deferSecondaryMs + 150);
            if (this._udsStartTimer && typeof this._udsStartTimer.unref === 'function') this._udsStartTimer.unref();
        } else {
            startUdsNow();
        }
    }

    _setDynSub(key, want, iface, inst, handlers, onTeardown, watchOpts) {
        const cur = this._dynSubs[key];
        if (!want) {
            if (cur) {
                cur.cancelled = true;
                if (cur.sub) closeSub(cur.sub);
                delete this._dynSubs[key];
                if (typeof onTeardown === 'function') onTeardown();
            }
            return;
        }
        if (cur || this.stopped) return;
        if (!this.ctx.signals || typeof this.ctx.signals.watch !== 'function') {
            this._dynSubs[key] = { cancelled: false, sub: null };
            return;
        }
        const slot = { cancelled: false, sub: null };
        this._dynSubs[key] = slot;
        try {
            const p = watchOpts
                ? this.ctx.signals.watch(iface, inst, handlers, this.log, watchOpts)
                : this.ctx.signals.watch(iface, inst, handlers, this.log);
            if (p && typeof p.then === 'function') {
                p.then((r) => {
                    if (!r) return;
                    if (slot.cancelled || this.stopped || this._dynSubs[key] !== slot) {
                        closeSub(r);
                        return;
                    }
                    slot.sub = r;
                }).catch(() => {});
            } else if (p) {
                slot.sub = p;
            }
        } catch (e) {
            delete this._dynSubs[key];
            this.log.warn('watch ' + iface + ': ' + (e.message || e));
        }
    }

    /**
     * Dynamically start/stop optional SOME/IP proxies and gate UDS polling based on active settings
     * so disabled features consume zero bus bandwidth or CPU wakeups.
     */
    syncDemand(settingsValues, extraOpts) {
        const s = settingsValues || (this.ctx.settings && this.ctx.settings.values) || {};
        if (extraOpts) this._demandExtra = extraOpts;
        const ex = this._demandExtra || {};
        const forceAll = Boolean(ex.diagVisible || this.probe.untilMs > Date.now());

        const hudAvailable = s.forceHud === true
            ? true
            : (this.live.hudDetected === true
                ? true
                : (this.live.hudDetected === false
                    ? false
                    : (ex.hudAvailable !== false)));
        const modes = resolveDisplayModes(s, { hudAvailable });
        const wantHud = modes.wantHud;
        const wantCluster = modes.wantCluster;
        const wantPanel = modes.wantPanel;
        const anyDisplayOn = modes.anyDisplayOn;
        const alertsOn = modes.alertsEnabled;

        const l1 = s.hudLine1 || 'efficiency_gear';
        const l2 = s.hudLine2 || 'power';
        const l3 = s.hudLine3 || 'auto';
        const anyHudHeadway = l1 === 'headway' || l2 === 'headway' || l3 === 'headway';
        const anyHudBrake = l1 === 'brake' || l2 === 'brake' || l3 === 'brake';
        const anyHudEff = l1 === 'efficiency_gear' || l1 === 'efficiency';
        const anyHudPower = l1 === 'power_gear' || l2 === 'power' || l2 === 'power_gear';
        const anyHudSoc = l1 === 'soc' || l2 === 'soc' || l2 === 'soc_oil' || l3 === 'soc' || l3 === 'soc_oil';
        const anyHudSoc12 = l1 === 'soc12' || l2 === 'soc12' || l3 === 'soc12';
        const anyHudTemps = l1 === 'temps' || l2 === 'temps' || l2 === 'soc_oil' || l3 === 'temps' || l3 === 'soc_oil';

        const mediaEnabled = s.widgetMedia !== false;
        const effEnabled = s.widgetEfficiency !== undefined ? (s.widgetEfficiency !== false)
            : (s.widgetConsumption !== undefined ? (s.widgetConsumption !== false) : (s.widgetTrip !== false));
        const perfEnabled = s.widgetPerformance !== false;
        const healthEnabled = s.widgetHealth !== undefined ? (s.widgetHealth !== false) : (s.widgetTpms !== false);

        const wantMap = modes.wantMap;
        const mapLeftMode = s.mapLeftDisplay !== undefined ? s.mapLeftDisplay : (s.cornerLeftDisplay || 'auto');
        const mapRightMode = s.mapRightDisplay !== undefined ? s.mapRightDisplay : (s.cornerRightDisplay || 'auto');
        const mapBrakeMode = s.mapRightBrake !== undefined ? s.mapRightBrake : (s.brakeIndicator || 'auto');

        const wantBelow1 = wantPanel && s.belowSpeedLine1 !== false && (s.belowSpeedLine1 || 'efficiency') !== 'off';
        const wantBelow2 = wantPanel && s.belowSpeedLine2 !== false && (s.belowSpeedLine2 || 'power') !== 'off';
        const wantAccCluster = Boolean(wantPanel && (wantBelow1 || wantBelow2 || (s.gearDisplay || 'next_to_d') === 'below_speed')) || forceAll;
        const wantGapAhead = hudAvailable && ((wantHud && ((s.hudHeadway || 'full') !== 'off' || anyHudHeadway)) || forceAll);
        const wantClimate = (wantPanel && s.cabinTempDisplay !== false) || (wantMap && mapRightMode === 'cabin') || forceAll;
        const wantMedia = (wantPanel && mediaEnabled) || forceAll;
        const wantConsumption = (wantPanel && effEnabled) || forceAll;
        const wantPerformance = (wantPanel && perfEnabled) || forceAll;
        const wantNav = hudAvailable && (wantHud || forceAll);
        const wantHudAlerts = hudAvailable && (wantHud || forceAll);
        const wantClusterCallYield = Boolean(wantCluster && s.clusterCallYield === true);
        const wantCallState = wantClusterCallYield || wantHudAlerts || forceAll;

        const crMode = s.cornerRightDisplay || 'auto';
        const clMode = s.cornerLeftDisplay || 'auto';
        const tempGaugeMode = s.tempGaugeOverlay || 'auto';
        const wantTireAlerts = alertsOn && s.alertTires !== false;
        const wantElecAlerts = alertsOn && s.alertElectrical !== false;
        const wantThermAlerts = alertsOn && s.alertThermals !== false;
        const wantBrakeAlerts = alertsOn && s.alertBrakes !== false;
        const wantColdRpmAlerts = alertsOn && s.alertColdRpm === true;
        const vehSetting = s.vehicle || 'auto';
        const resolvedVeh = (vehSetting === 'phev' || vehSetting === 'ice' || vehSetting === 'bev')
            ? vehSetting
            : ((ex.vehicleType === 'phev' || ex.vehicleType === 'ice' || ex.vehicleType === 'bev') ? ex.vehicleType : 'auto');
        const isIce = resolvedVeh === 'ice';
        const isBev = resolvedVeh === 'bev';
        const wantTpms = (anyDisplayOn && wantTireAlerts) || (wantPanel && healthEnabled) || forceAll;
        const rawBrakeInd = s.brakeIndicator || 'auto';
        const wantBrakeOnPanel = wantPanel && (rawBrakeInd === 'auto' ? !isIce : rawBrakeInd !== 'off');
        const wantBrakeOnMap = wantMap && (mapBrakeMode === 'auto' ? !isIce : mapBrakeMode !== 'off');
        const effectiveHudL3 = l3 === 'auto' ? (isIce ? 'off' : 'brake') : l3;
        const anyHudBrakeEff = l1 === 'brake' || l2 === 'brake' || effectiveHudL3 === 'brake';
        const wantIceReason = (anyDisplayOn && !isIce && !isBev && (wantConsumption || (s.iceChargeBar !== false &&
            (wantBrakeOnPanel || wantBrakeOnMap || (wantHud && anyHudBrakeEff))))) || forceAll;
        const wantSailing = (anyDisplayOn && !isBev && (wantConsumption || wantPerformance)) || forceAll;
        const wantGearSecure = (anyDisplayOn && !isBev && (
            (wantPanel && (s.gearDisplay || 'next_to_d') !== 'off') ||
            (wantMap && s.mapRightGear !== false) ||
            (wantHud && (l1 === 'efficiency_gear' || l1 === 'power_gear' || l1 === 'gear' || l2 === 'power_gear' || l2 === 'gear' || effectiveHudL3 === 'gear'))
        )) || forceAll;
        const wantHvUds = (anyDisplayOn && !isIce && (
            wantBelow1 || wantBelow2 ||
            (wantPanel && (effEnabled || perfEnabled || healthEnabled || s.hvSocGauge !== false ||
                (isBev && (tempGaugeMode !== 'off' || crMode === 'auto' || crMode === 'hv_volts')) ||
                (!isBev && s.iceChargeBar !== false) || crMode === 'batt' || crMode === 'soc' || crMode === 'hv_volts')) ||
            (wantMap && (mapLeftMode === 'eff_power' || mapLeftMode === 'hv_temp' || mapRightMode === 'batt' || mapRightMode === 'soc' || mapRightMode === 'hv_volts')) ||
            wantThermAlerts ||
            (wantHud && (anyHudEff || anyHudPower || anyHudSoc))
        )) || forceAll;
        const wantFuelUds = (anyDisplayOn && !isBev && (wantBelow1 || (wantMap && mapLeftMode === 'eff_power') || (wantPanel && (effEnabled || perfEnabled)) || (wantHud && anyHudEff))) || forceAll;
        const wantOilUds = (anyDisplayOn && !isBev && (wantThermAlerts || wantColdRpmAlerts ||
            (wantPanel && (perfEnabled || healthEnabled || (clMode !== 'off' && clMode !== 'soc12') || crMode === 'oil' || tempGaugeMode === 'oil')) ||
            (wantMap && (mapLeftMode === 'oil_cool' || mapLeftMode === 'oil_gbx' || mapLeftMode === 'oil' || mapLeftMode === 'hv_temp' || mapLeftMode === 'auto' || mapRightMode === 'oil')) ||
            (wantHud && anyHudTemps))) || forceAll;

        this._demand = {
            anyActive: Boolean(anyDisplayOn || forceAll),
            gapAhead: wantGapAhead,
            climate: wantClimate,
            media: wantMedia,
            consumption: wantConsumption,
            performance: wantPerformance,
            nav: wantNav,
            hudAlerts: wantHudAlerts,
            callState: wantCallState,
            effReason: wantIceReason,
            effSailing: wantSailing,
            gearSecure: wantGearSecure,
            accCluster: wantAccCluster,
            tpms: wantTpms,
            brakeUds: (wantPanel && (perfEnabled || wantBrakeOnPanel)) || wantBrakeOnMap || (wantHud && anyHudBrakeEff) || (anyDisplayOn && wantBrakeAlerts) || forceAll,
            hvUds: wantHvUds,
            fuelUds: wantFuelUds,
            oilUds: wantOilUds,
            v12Uds: (anyDisplayOn && (wantElecAlerts || (wantPanel && (healthEnabled || perfEnabled || crMode === 'auto' || crMode === 'soc12' || crMode === 'v12' || clMode === 'soc12' || (isBev && clMode === 'auto'))) || (wantMap && (mapRightMode === 'auto' || mapRightMode === 'soc12' || mapRightMode === 'v12' || mapLeftMode === 'soc12' || (isBev && mapLeftMode === 'auto'))) || (wantHud && anyHudSoc12))) || forceAll,
            gbxUds: (anyDisplayOn && !isBev && (wantThermAlerts || (wantPanel && (perfEnabled || healthEnabled || clMode === 'oil_gbx' || (isIce && clMode === 'auto') || crMode === 'gbx')) || (wantMap && (mapLeftMode === 'oil_gbx' || (isIce && mapLeftMode === 'auto') || mapRightMode === 'gbx')))) || forceAll,
            iatUds: (anyDisplayOn && !isBev && ((wantPanel && perfEnabled && resolvedVeh !== 'phev') || (wantPanel && (crMode === 'iat' || crMode === 'auto')) || (wantMap && (mapRightMode === 'iat' || mapRightMode === 'auto')))) || forceAll,
        };

        if (!this._started || this._secondaryPending || this.stopped) return this._demand;

        const markReal = () => {
            this.lastRealSignalT = Date.now();
            if (!this._firstLiveSignalLogged) {
                this._firstLiveSignalLogged = true;
                if (typeof this.onFirstLiveSignal === 'function') {
                    try { this.onFirstLiveSignal(); } catch (e) { /* ignore */ }
                }
            }
        };

        const applyResetLogic = (srcTag, v) => {
            if (srcTag === 'rl1' && this.live.rl3Seen) return;
            const dec = decodeResetLogicData(v, this.resolvedUnits(), {
                preferredResetOption: this.live.ch3ResetOption,
                kombiFuelL100: this.live.bcFuelLPer100km,
                kombiEvKmPerKwh: this.live.bcEvKmPerKwh,
            });
            if (!dec) return;
            if (srcTag === 'rl3') this.live.rl3Seen = true;
            if (Array.isArray(v.bcData3) || Array.isArray(v.bcData)) {
                this.live.lastRlRaw = v;
                this.live.lastRlTag = srcTag;
            }
            this.live.bcResetOption = dec.resetOption || null;
            this.live.bcResetLabel = dec.resetLabel || '';
            this.live.rlAvgFuelL100 = dec.avgFuelL100 !== null ? dec.avgFuelL100 : undefined;
            this.live.rlAvgEvKmPerKwh = dec.avgEvKmPerKwh !== null ? dec.avgEvKmPerKwh : undefined;
            if (dec.hasDistanceCounters) {
                this.live.bcEdriveKm = dec.edriveDistKm !== null ? dec.edriveDistKm : undefined;
                this.live.bcTripDistKm = dec.tripDistKm !== null ? dec.tripDistKm : undefined;
                this.live.bcCoastingKm = dec.coastingDistKm !== null ? dec.coastingDistKm : undefined;
            }
            if (dec.hasBcList) {
                this.live.rlAvgSpeedKmh = dec.avgSpeedKmh !== null ? dec.avgSpeedKmh : undefined;
                this.live.rlTripMinutes = dec.tripMinutes !== null ? dec.tripMinutes : undefined;
            }
            this.live.bcRawDiag = srcTag.toUpperCase() + ' ' + dec.rawDiag;
            markReal();
        };
        this._reapplyResetLogic = () => {
            if (this.live.lastRlRaw && this.live.lastRlTag) {
                applyResetLogic(this.live.lastRlTag, this.live.lastRlRaw);
            }
        };

        this._setDynSub('resetLogic3', wantConsumption, 'de.bmw.infotainment.resetlogic.ResetLogic3', '1', {
            bcDataAll: (v) => applyResetLogic('rl3', v),
        });
        this._setDynSub('resetLogic1', wantConsumption, 'de.bmw.infotainment.resetlogic.ResetLogic', '1', {
            bcDataAll: (v) => applyResetLogic('rl1', v),
            averageConsumption: (v) => applyResetLogic('rl1', v),
        });
        this._setDynSub('consumptionHistory3', wantConsumption, 'de.bmw.infotainment.ConsumptionHistory3', '1', {
            resetOption: (v) => {
                const raw = (v && typeof v === 'object') ? (v.resetOption !== undefined ? v.resetOption : v.value) : v;
                const meta = decodeResetOption(raw);
                if (!meta) return;
                this.live.ch3ResetOption = meta.code;
                if (this.live.lastRlRaw && this.live.lastRlTag) {
                    applyResetLogic(this.live.lastRlTag, this.live.lastRlRaw);
                } else {
                    this.live.bcResetOption = meta.id;
                    this.live.bcResetLabel = meta.label;
                    this.live.bcRawDiag = 'CH3 opt=' + meta.code;
                }
                markReal();
            },
        }, () => { this.live.ch3ResetOption = undefined; });

        // Single shared Powertrain proxy (deduplicates gearSecure + WheelMomentDrive4 at boot!)
        if (!wantGearSecure) {
            this.live.bmwShowingGear = undefined;
            this.live.gbxSecureProgram = undefined;
            this.live.gbxSecureRaw = undefined;
        }
        if (!wantPerformance) {
            this.live.gbxEngagement = undefined;
            this.live.rearAxleRpm = undefined;
            this.live.gbxShiftStartMs = 0;
            this.live.gbxHwShift = null;
            this.live.sportEmotorRpm = undefined;
            this.live.sportTorqueNm = undefined;
            this.live.sportPowerKw = undefined;
        }
        this._setDynSub('powertrain', wantGearSecure || wantPerformance, 'de.bmw.powertrain.Powertrain', '1', {
            dataDisplayGearboxSecure: (v) => {
                if (!this._demand.gearSecure) return;
                const dec = decodeGearboxSecure(v);
                if (!dec) return;
                this.live.bmwShowingGear = dec.bmwShowingGear;
                this.live.gbxSecureProgram = dec.program;
                this.live.gbxSecureRaw = dec.raw;
                if (dec.stage) this.live.stage = dec.stage;
                markReal();
            },
            WheelMomentDrive4: (v) => {
                if (!this._demand.performance) return;
                const dec = decodePositiveEngagement(v);
                if (dec.state !== null) {
                    const nowEng = Date.now();
                    const prevEng = this.live.gbxEngagement;
                    if (dec.state === 'shifting' && prevEng !== 'shifting') {
                        this.live.gbxShiftStartMs = nowEng;
                        this.live.gbxShiftFromGear = (typeof this.live.gear === 'number' && this.live.gear >= 1 && this.live.gear <= 8)
                            ? this.live.gear : null;
                    } else if (dec.state === 'locked' && prevEng === 'shifting' && this.live.gbxShiftStartMs > 0) {
                        const dur = Math.round(nowEng - this.live.gbxShiftStartMs);
                        if (dur >= 60 && dur <= 1200) {
                            this.live.gbxHwShift = {
                                from: this.live.gbxShiftFromGear,
                                to: (typeof this.live.gear === 'number' && this.live.gear >= 1 && this.live.gear <= 8) ? this.live.gear : null,
                                durationMs: dur,
                                atMs: nowEng,
                            };
                        }
                        this.live.gbxShiftStartMs = 0;
                    }
                    this.live.gbxEngagement = dec.state;
                    this.live.gbxEngT = nowEng;
                    markReal();
                }
                if (dec.rearAxleRpm !== null) this.live.rearAxleRpm = dec.rearAxleRpm;
            },
        }, () => {
            this.live.bmwShowingGear = undefined;
            this.live.gbxSecureProgram = undefined;
            this.live.gbxSecureRaw = undefined;
            this.live.gbxEngagement = undefined;
            this.live.rearAxleRpm = undefined;
            this.live.gbxShiftStartMs = 0;
            this.live.gbxHwShift = null;
        });

        // Single shared Efficiencytainment proxy (deduplicates ICE-start reason + sailing at boot!)
        if (!wantIceReason) this.live.iceStartReason = undefined;
        if (!wantSailing) this.live.sailing = undefined;
        this._setDynSub('efficiencytainment', wantIceReason || wantSailing, 'de.bmw.infotainment.drivingexcitement.Efficiencytainment', '1', {
            statusReasonPowerUpCombustionEngine: (v) => {
                if (!this._demand.effReason) return;
                const r = decodeIceStartReason(v);
                if (r !== null) {
                    this.live.iceStartReason = r;
                    markReal();
                }
            },
            statusPowerTrainSailing: (v) => {
                if (!this._demand.effSailing) return;
                const sail = decodeSailingState(v);
                if (sail !== null) {
                    this.live.sailing = sail;
                    markReal();
                }
            },
        }, () => {
            this.live.iceStartReason = undefined;
            this.live.sailing = undefined;
        });

        this._setDynSub('gapAhead', wantGapAhead, 'de.bmw.dass.GapVehicleAhead', '1', {
            GapVehicleDrivingAhead: (v) => {
                this.leadTracker.feedGapAhead(v, Date.now());
                markReal();
            },
            DataFrontVehicle: (v) => {
                this.leadTracker.feedDataFront(v, Date.now());
                markReal();
            },
            DataFrontVehicleExtended: (v) => {
                this.leadTracker.feedDataFrontExt(v);
                markReal();
            },
        }, () => { this.leadTracker.reset(); });

        this._setDynSub('climate', wantClimate, 'de.bmw.infotainment.climate.Climate2', '1', {
            statusTemperatureInside: (v) => {
                if (v && typeof v === 'object' && typeof v.temperatureInside === 'number') {
                    this.live.rawCabinTemp = v.temperatureInside;
                }
                const tc = decodeCabinTemp(v);
                if (tc !== null) {
                    this.live.cabinTempC = tc;
                    markReal();
                }
            },
            statusACFront: (v) => {
                feedHvacClimate2(this.hvacState, 'statusACFront', v);
                markReal();
            },
            statusACFrontFunctions: (v) => {
                feedHvacClimate2(this.hvacState, 'statusACFrontFunctions', v);
                markReal();
            },
            statusAirConditionDRStatus: (v) => {
                feedHvacClimate2(this.hvacState, 'statusAirConditionDRStatus', v);
                markReal();
            },
            statusActualValuePowerACCompressor: (v) => {
                feedHvacClimate2(this.hvacState, 'statusActualValuePowerACCompressor', v);
                markReal();
            },
        }, () => {
            this.live.cabinTempC = undefined;
            this.hvacState = createHvacState();
        });

        this._setDynSub('climateMaster', wantClimate, 'de.bmw.infotainment.climate.climatemaster.ClimateMaster', '1', {
            statusClimateSystemOn: (v) => {
                feedHvacClimateMaster(this.hvacState, 'statusClimateSystemOn', v);
                markReal();
            },
            statusAirCondAC: (v) => {
                feedHvacClimateMaster(this.hvacState, 'statusAirCondAC', v);
                markReal();
            },
            statusAirCondMaxAC: (v) => {
                feedHvacClimateMaster(this.hvacState, 'statusAirCondMaxAC', v);
                markReal();
            },
            statusTemperature: (v) => {
                feedHvacClimateMaster(this.hvacState, 'statusTemperature', v);
                markReal();
            },
        });

        this._setDynSub('callState', wantCallState, 'de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator', '1', {
            aggregatedCallState: (v) => {
                this.feedCallState(v, Date.now());
            },
        }, () => {
            this.callState = 0;
            this.callStateChangedAt = 0;
            this.callEndedAt = 0;
        });

        this._setDynSub('tpms', wantTpms, 'de.bmw.infotainment.vehicle.TPMS', '1', {
            statusTyrePressure: (v) => this._updateTpms('pressure', v),
            statusTyreTemperature: (v) => this._updateTpms('temp', v),
            statusTargetTyrePressure: (v) => this._updateTpms('target', v),
        }, null, { pollMs: 10000 });

        if (wantNav && !this._navActive) {
            this._navActive = true;
            this.navTracker.start(this.ctx, this.log, () => Boolean(this._demand.nav));
        } else if (!wantNav && this._navActive) {
            this._navActive = false;
            this.navTracker.stop();
        }

        if (!wantAccCluster) {
            this.live.accLongActive = false;
            this.live.accLongRaw = '';
            this.live.accSteerActive = false;
            this.live.accSteerRaw = '';
            this.live.accXadActive = false;
            this.live.accXadRaw = '';
        }
        // Single shared TrafficSignDisplayControl proxy (deduplicates HUD foresight alerts + cluster ACC status)
        this._setDynSub('tsdc', wantAccCluster || wantHudAlerts, 'de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl', '1', {
            displayForesight: (v) => {
                if (!this._hudAlertsActive) return;
                this.hudAlertTracker.feedDisplayForesight(v, Date.now());
            },
            displayDriverAssistanceLongitudinal: (v) => {
                if (!this._demand.accCluster) return;
                const dec = decodeAccLongitudinal(v);
                if (!dec) return;
                this.live.accLongActive = dec.active;
                this.live.accLongRaw = dec.raw;
                markReal();
            },
        }, () => {
            this.live.accLongActive = false;
            this.live.accLongRaw = '';
        });

        this._setDynSub('accSteer', wantAccCluster, 'de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated', '1', {
            displaySteeringWheel: (v) => {
                if (!this._demand.accCluster) return;
                const dec = decodeAccSteeringWheel(v);
                if (!dec) return;
                this.live.accSteerActive = dec.active;
                this.live.accSteerRaw = dec.raw;
                markReal();
            },
        }, () => {
            this.live.accSteerActive = false;
            this.live.accSteerRaw = '';
        });

        this._setDynSub('accXad', wantAccCluster, 'de.bmw.dass.driverassistanceapplications.StatusDisplayXADAndSpeed', '1', {
            statusDisplayXAD: (v) => {
                if (!this._demand.accCluster) return;
                const dec = decodeAccXad(v);
                if (!dec) return;
                this.live.accXadActive = dec.active;
                this.live.accXadRaw = dec.raw;
                markReal();
            },
        }, () => {
            this.live.accXadActive = false;
            this.live.accXadRaw = '';
        });

        if (wantHudAlerts && !this._hudAlertsActive) {
            this._hudAlertsActive = true;
            this.hudAlertTracker.start(this.ctx, this.log, { skipCallState: true, skipTsdc: true });
        } else if (!wantHudAlerts && this._hudAlertsActive) {
            this._hudAlertsActive = false;
            this.hudAlertTracker.stop();
        }

        if (wantMedia && !this._mediaActive) {
            this._mediaActive = true;
            this.mediaTracker.start(this.ctx, this.log, { skipStalk: true });
        } else if (!wantMedia && this._mediaActive) {
            this._mediaActive = false;
            this.mediaTracker.stop();
        }

        return this._demand;
    }

    activeWatchers() {
        return {
            gapAhead: Boolean(this._dynSubs.gapAhead),
            climate: Boolean(this._dynSubs.climate),
            climateMaster: Boolean(this._dynSubs.climateMaster),
            resetLogic: Boolean(this._dynSubs.resetLogic3 || this._dynSubs.resetLogic1),
            effReason: Boolean(this._dynSubs.efficiencytainment && this._demand.effReason),
            media: this._mediaActive,
            callState: Boolean(this._dynSubs.callState),
            tpms: Boolean(this._dynSubs.tpms),
            nav: this._navActive,
            hudAlerts: this._hudAlertsActive,
            acc: Boolean(this._demand.accCluster && (this._dynSubs.tsdc || this._dynSubs.accSteer || this._dynSubs.accXad)),
            brakeUds: Boolean(this._demand.brakeUds),
            hvUds: Boolean(this._demand.hvUds),
            fuelUds: Boolean(this._demand.fuelUds),
            v12Uds: Boolean(this._demand.v12Uds),
            gbxUds: Boolean(this._demand.gbxUds),
            iatUds: Boolean(this._demand.iatUds),
        };
    }

    wakeUds() {
        if (this.diag && typeof this.diag.wake === 'function') {
            this.diag.wake();
        }
        this.uds.smeSilentSince = 0;
    }

    pollNow() {
        if (this.isSleepActive()) return Promise.resolve();
        this.wakeUds();
        if (typeof this._pollNowFn === 'function') {
            return this._pollNowFn();
        }
        return Promise.resolve();
    }

    _appendProbeLine(line) {
        const targets = [this.probeLogPath];
        if (this.ctx && this.ctx.dataDir) {
            const alt = path.join(this.ctx.dataDir, 'brake-probe.log');
            if (alt !== this.probeLogPath) targets.push(alt);
        }
        for (let i = 0; i < targets.length; i++) {
            const p = targets[i];
            try {
                let sz = 0;
                try { sz = fs.statSync(p).size; } catch (e) { sz = 0; }
                if (sz < PROBE_MAX_BYTES) {
                    fs.appendFileSync(p, line + '\n');
                    if (i === 0) this.probe.savedPath = p;
                }
            } catch (e) { /* best effort */ }
        }
    }

    startProbe(durationMs) {
        const dur = (typeof durationMs === 'number' && durationMs > 0) ? Math.min(durationMs, 60000) : 30000;
        const now = Date.now();
        this.wakeUds();
        this.dsc.probed = false;
        this.probe.untilMs = now + dur;
        this.probe.lines = 0;
        this.probe.savedPath = this.probeLogPath;
        this.syncDemand(this.ctx.settings && this.ctx.settings.values ? this.ctx.settings.values : {}, this._demandExtra);

        const targets = [this.probeLogPath];
        if (this.ctx && this.ctx.dataDir) {
            const alt = path.join(this.ctx.dataDir, 'brake-probe.log');
            if (alt !== this.probeLogPath) targets.push(alt);
        }
        const header = '# cluster_metrics v0.4.0 brake+nav probe started ' + new Date(now).toISOString() + ' (' + Math.round(dur / 1000) + 's)\n';
        for (let i = 0; i < targets.length; i++) {
            try { fs.writeFileSync(targets[i], header); } catch (e) { /* ignore */ }
        }

        if (this.probe.timer) clearInterval(this.probe.timer);
        let busy = false;
        const step = async () => {
            if (this.stopped || Date.now() >= this.probe.untilMs) {
                if (this.probe.timer) {
                    clearInterval(this.probe.timer);
                    this.probe.timer = null;
                }
                this.probe.untilMs = 0;
                this.syncDemand(this.ctx.settings && this.ctx.settings.values ? this.ctx.settings.values : {}, this._demandExtra);
                this._appendProbeLine('# probe finished lines=' + this.probe.lines);
                return;
            }
            if (busy) return;
            busy = true;
            try {
                if (typeof this._probeStepFn === 'function') {
                    await this._probeStepFn();
                }
                const tNow = Date.now();
                const navSnap = this.navTracker.snapshot(tNow);
                const leadSnap = this.leadTracker.snapshot(this.live.speedKmh, tNow);
                const rec = {
                    t: new Date(tNow).toISOString(),
                    spdKmh: this.live.speedKmh !== undefined ? Number(this.live.speedKmh.toFixed(1)) : null,
                    stage: this.live.stage || null,
                    gear: this.live.gear !== undefined ? this.live.gear : null,
                    gLong: this.live.gLong !== undefined ? Number(this.live.gLong.toFixed(3)) : null,
                    pedalPct: this.live.pedalPct !== undefined ? Number(this.live.pedalPct.toFixed(1)) : null,
                    hvKw: this.live.udsKw !== undefined ? Number(this.live.udsKw.toFixed(1)) : null,
                    recupPct: this.live.recupNeedlePct !== undefined ? this.live.recupNeedlePct : null,
                    opModeHyb: this.live.opModeHybrid !== undefined ? this.live.opModeHybrid : null,
                    iceReason: this.live.iceStartReason || null,
                    brkSw: this.live.driverBraking !== undefined ? this.live.driverBraking : null,
                    rawBrk: this.live.rawBraking,
                    dscPump: this.live.dscPumpState,
                    someipHv: this.live.hvEnergyRaw || this.live.rawChargeHybrid,
                    soc12: this.live.soc12 !== undefined ? this.live.soc12 : this.live.rawSoc12,
                    cabinC: this.live.cabinTempC !== undefined ? this.live.cabinTempC : null,
                    rawCabin: this.live.rawCabinTemp,
                    lead: {
                        active: leadSnap.active,
                        gapM: leadSnap.gapM !== null ? Number(leadSnap.gapM.toFixed(2)) : null,
                        hwSec: leadSnap.headwaySec !== null ? Number(leadSnap.headwaySec.toFixed(2)) : null,
                        relKmh: leadSnap.relSpeedKmh !== null ? Number(leadSnap.relSpeedKmh.toFixed(1)) : null,
                        raw8: leadSnap.rawGap8,
                        rawX: leadSnap.rawGapX,
                        rawVx: leadSnap.rawSpeedX,
                        st: leadSnap.status,
                    },
                    dsc: {
                        sgbd: this.dsc.sgbd,
                        did: this.dsc.pressDid ? this.dsc.pressDid.toString(16).toUpperCase() : null,
                        caliperBar: this.dsc.caliperBar !== null ? Number(this.dsc.caliperBar.toFixed(1)) : null,
                        k1: this.dsc.k1Bar !== null ? Number(this.dsc.k1Bar.toFixed(1)) : null,
                        k2: this.dsc.k2Bar !== null ? Number(this.dsc.k2Bar.toFixed(1)) : null,
                        ch4: this.dsc.ch4Bar !== null ? Number(this.dsc.ch4Bar.toFixed(1)) : null,
                        ch8: this.dsc.ch8Bar !== null ? Number(this.dsc.ch8Bar.toFixed(1)) : null,
                        wegIstMm: this.dsc.wegIstMm !== null ? Number(this.dsc.wegIstMm.toFixed(2)) : null,
                        wegLeerMm: this.dsc.wegLeerMm !== null ? Number(this.dsc.wegLeerMm.toFixed(2)) : null,
                        regenSollNm: this.dsc.regenSollNm,
                        regenIstNm: this.dsc.regenIstNm,
                        nrc: this.dsc.nrc || undefined,
                        hex: this.dsc.lastHex || undefined,
                    },
                    nav: {
                        summary: navSnap.summary,
                        miniMap: navSnap.miniMapActive,
                        reason: navSnap.miniMapReason || undefined,
                        hudSlots: navSnap.hudSlots || undefined,
                    },
                };
                this.probe.lines++;
                this._appendProbeLine(JSON.stringify(rec));
            } catch (e) {
                this._appendProbeLine('# step error: ' + (e.message || e));
            } finally {
                busy = false;
            }
        };
        this.probe.timer = setInterval(step, 350);
        if (this.probe.timer && typeof this.probe.timer.unref === 'function') this.probe.timer.unref();
        return step();
    }

    _tpmsRawToBar(raw) {
        if (typeof raw !== 'number' || !isFinite(raw) || raw <= 0 || raw >= 65532) return null;
        const v = raw * 0.1;
        // BMW TPMS sends raw * 0.1 in the car's configured air-pressure unit (BAR: 0.5..6.5, PSI: 7..65, KPA: 65..600).
        // The physical ranges are strictly disjoint for passenger tires, preventing 33.0 psi (raw=330) from ever reading as 33.0 bar (479 psi)!
        const det = this.detectedUnits();
        if (det && det.pressUnit === 'psi' && v >= 6.5 && v < 80) {
            this.tpmsRaw.psiSeen = true;
            return v / 14.5038;
        }
        if (det && det.pressUnit === 'bar' && v >= 0.4 && v <= 6.5) {
            return v;
        }
        if (v >= 0.5 && v <= 6.5) return v;
        if (v >= 7.0 && v < 65.0) {
            this.tpmsRaw.psiSeen = true;
            return v / 14.5038;
        }
        if (v >= 65.0 && v <= 600.0) return v / 100;
        return null;
    }

    _tpmsRawToTempC(raw) {
        if (typeof raw !== 'number' || !isFinite(raw) || raw >= 65532) return null;
        const v = raw - 40;
        const det = this.detectedUnits();
        const isF = (det && det.tempUnit === 'F') ? true : (det && det.tempUnit === 'C' ? false : this.tpmsRaw.psiSeen);
        const c = isF ? ((v - 32) * 5 / 9) : v;
        return (c >= -45 && c <= 160) ? c : null;
    }

    _recomputeTpms() {
        const corners = ['FL', 'FR', 'RL', 'RR'];
        for (let i = 0; i < corners.length; i++) {
            const c = corners[i];
            const entry = this.live.tpms[c] || (this.live.tpms[c] = {});
            if (this.tpmsRaw.p[c] !== undefined) {
                const pb = this._tpmsRawToBar(this.tpmsRaw.p[c]);
                entry.pressureBar = pb !== null ? pb : undefined;
            }
            if (this.tpmsRaw.target[c] !== undefined) {
                const tb = this._tpmsRawToBar(this.tpmsRaw.target[c]);
                entry.targetBar = tb !== null ? tb : undefined;
            }
            if (this.tpmsRaw.temp[c] !== undefined) {
                const tc = this._tpmsRawToTempC(this.tpmsRaw.temp[c]);
                entry.tempC = tc !== null ? tc : undefined;
            }
        }
    }

    _updateTpms(kind, v) {
        if (!v || typeof v !== 'object') return;
        const map = [
            ['FL', 'actualValuePressureTyreFLH', 'actualValueTemperatureTyreFLH', 'targetPressureTyreFLH'],
            ['FR', 'actualValuePressureTyreFRH', 'actualValueTemperatureTyreFRH', 'targetPressureTyreFRH'],
            ['RL', 'actualValuePressureTyreRLH', 'actualValueTemperatureTyreRLH', 'targetPressureTyreRLH'],
            ['RR', 'actualValuePressureTyreRRH', 'actualValueTemperatureTyreRRH', 'targetPressureTyreRRH'],
        ];
        for (let i = 0; i < map.length; i++) {
            const [corner, pf, tf, tgf] = map[i];
            if (kind === 'pressure' && typeof v[pf] === 'number') this.tpmsRaw.p[corner] = v[pf];
            else if (kind === 'target' && typeof v[tgf] === 'number') this.tpmsRaw.target[corner] = v[tgf];
            else if (kind === 'temp' && typeof v[tf] === 'number') this.tpmsRaw.temp[corner] = v[tf];
        }
        this._recomputeTpms();
    }

    _scanIpc() {
        const now = Date.now();
        // Cooperatively signal eDrive (/tmp/mgu-edrive-wanted.json) so if eDrive is installed & running,
        // it shares live HV kW & SoC into /dev/shm/cluster-info instead of both apps competing over UDS.
        const wantEdriveIpc = Boolean(this._demand && this._demand.hvUds);
        const udsParked = this.isSleepActive(now);
        const wantedInterval = this.ipc.active ? 1500 : 4000;
        if (wantEdriveIpc && !udsParked && !this.opts.noDiag && now - this._lastWantedWrite >= wantedInterval) {
            this._lastWantedWrite = now;
            try {
                fs.writeFileSync(this.edriveWantedPath, JSON.stringify({ t: now, power: true, soc: true }));
            } catch (e) { /* optional tmpfs */ }
        }

        let names = [];
        try { names = fs.readdirSync(this.ipcDir); } catch (e) { names = []; }
        const found = [];
        let kw, soc, erange, frange, batt, brakeBar;
        for (let i = 0; i < names.length; i++) {
            const n = names[i];
            if (!/\.json$/.test(n) || /^wanted/.test(n)) continue;
            try {
                const j = JSON.parse(fs.readFileSync(path.join(this.ipcDir, n), 'utf8'));
                if (!j || typeof j.t !== 'number' || now - j.t >= IPC_STALE_MS) continue;
                found.push(j.app || n.replace(/\.json$/, ''));
                if (kw === undefined && j.power && !j.power.old && typeof j.power.kw === 'number') kw = j.power.kw;
                if (soc === undefined && j.values && j.values.soc && typeof j.values.soc.pct === 'number') soc = j.values.soc.pct;
                if (erange === undefined && j.values && j.values.erange && typeof j.values.erange.km === 'number') erange = j.values.erange.km;
                if (frange === undefined && j.values && j.values.frange && typeof j.values.frange.km === 'number') frange = j.values.frange.km;
                if (batt === undefined && j.values && j.values.battery && typeof j.values.battery.c === 'number') batt = j.values.battery.c;
                if (brakeBar === undefined && j.brake && typeof j.brake.bar === 'number') brakeBar = j.brake.bar;
            } catch (e) { /* half-written json */ }
        }
        // Also accept official eDrive's /tmp/mgu-edrive.json when fresh so both apps never double-poll SME
        if (this.edriveSharedPath && (kw === undefined || soc === undefined)) {
            try {
                const ed = JSON.parse(fs.readFileSync(this.edriveSharedPath, 'utf8'));
                if (ed && typeof ed.t === 'number' && now - ed.t < IPC_STALE_MS) {
                    const edKw = typeof ed.kwRead === 'number' && isFinite(ed.kwRead) ? ed.kwRead
                        : (typeof ed.kw === 'number' && isFinite(ed.kw) ? ed.kw : undefined);
                    if (kw === undefined && edKw !== undefined) kw = edKw;
                    if (soc === undefined && typeof ed.soc === 'number' && isFinite(ed.soc)) soc = ed.soc;
                    if (erange === undefined && typeof ed.rangeKm === 'number' && isFinite(ed.rangeKm)) erange = ed.rangeKm;
                    if (edKw !== undefined || typeof ed.soc === 'number') {
                        if (found.indexOf('eDrive') < 0) found.push('eDrive');
                    }
                }
            } catch (e) { /* eDrive not running */ }
        }
        this.ipc.active = found.length > 0;
        this.ipc.list = found;
        this.ipc.kw = kw;
        this.ipc.soc = soc;
        this.ipc.erange = erange;
        this.ipc.frange = frange;
        this.ipc.battery = batt;
        this.ipc.brakeBar = brakeBar;
        this.ipc.t = found.length ? now : 0;
        if (typeof kw === 'number' && isFinite(kw) && (this.live.rpm || 0) < 350) this.fastKw.reading(kw, now);
    }

    async _startUds() {
        if (this.opts.noDiag) return;
        const cfg = (this.ctx.spec && this.ctx.spec.config && this.ctx.spec.config.dids) || {};
        const link = this.opts.diagLink || new ReadOnlyDiag(this.ctx.signals, this.log, { gapMs: 25, silentAfter: 10 });
        if (!this.opts.diagLink) await link.init();
        this.diag = link;
        this.uds.available = Boolean(link.available);
        if (!link.available) return;

        const smeCfg = cfg.sme || { ecu: 7 };
        const dmeCfg = cfg.dme || { ecu: 18 };
        const egsCfg = cfg.egs || { ecu: 24 };
        const smeEcu = smeCfg.ecu || 7;
        const fastHvVList = (smeCfg.hvV || []).map((c) => Object.assign({}, c, { timeoutMs: 1200 }));
        const fastHvIList = (smeCfg.hvI || []).map((c) => Object.assign({}, c, { timeoutMs: 1200 }));
        const smeSocList = (smeCfg.soc || []).map((c) => Object.assign({}, c, { timeoutMs: 1200 }));

        this.readers.sme = new DidReader(link, { ecu: smeEcu }, this.log);
        this.readers.dme = new DidReader(link, { ecu: dmeCfg.ecu || 18 }, this.log);
        this.readers.egs = new DidReader(link, { ecu: egsCfg.ecu || 24 }, this.log);

        // Single serialized queue on the diagnostic link so fast HV kW reads jump ahead cleanly
        const queue = [];
        let pumping = false;
        const syncStats = () => {
            this.uds.stats = link.stats;
            this.uds.busy = link.busy;
        };
        const pump = async () => {
            if (pumping || this.stopped) return;
            pumping = true;
            while (queue.length && !this.stopped) {
                const job = queue.shift();
                try {
                    job.res(await job.fn());
                } catch (e) {
                    job.rej(e);
                } finally {
                    syncStats();
                }
            }
            pumping = false;
        };
        const exclusive = (fn, urgent) => new Promise((res, rej) => {
            if (urgent) queue.unshift({ fn, res, rej });
            else queue.push({ fn, res, rej });
            pump();
        });

        // Self-healing wake helper: never let transient gateway contention permanently mute SME for the rest of a drive!
        const checkSmeSilence = () => {
            if (!link.silent(smeEcu)) {
                this.uds.smeSilentSince = 0;
                return false;
            }
            const now = Date.now();
            if (!this.uds.smeSilentSince) this.uds.smeSilentSince = now;
            const cooldownMs = this.uds.smeAnswered ? 5000 : 25000;
            if (!this.live.carLocked && now - this.uds.smeSilentSince >= cooldownMs) {
                if (typeof link.wake === 'function') link.wake(smeEcu);
                this.uds.smeSilentSince = 0;
                return false;
            }
            return true;
        };

        let fastBusy = false;
        let slowBusy = false;
        let slowTick = 0;

        const readSmePower = () => exclusive(async () => {
            const now0 = Date.now();
            // Cache pack voltage for 10 s; once an hvV DID has answered, pin it so a transient busy miss
            // never falls through to a secondary DID (e.g. half-pack voltage) and halves the kW reading!
            let hvV = (typeof this.live.udsHvV === 'number' && now0 - (this.live.udsHvVT || 0) < 10000)
                ? this.live.udsHvV : null;
            if (hvV === null) {
                const pinnedIdx = typeof this.uds.hvVPinned === 'number' ? this.uds.hvVPinned : null;
                let vRead = null;
                if (pinnedIdx !== null && fastHvVList[pinnedIdx]) {
                    vRead = await this.readers.sme.read(fastHvVList[pinnedIdx]);
                } else {
                    vRead = await this.readers.sme.value('hvV', fastHvVList);
                    if (typeof vRead === 'number' && typeof this.readers.sme.pick.hvV === 'number') {
                        this.uds.hvVPinned = this.readers.sme.pick.hvV;
                    }
                }
                if (typeof vRead === 'number') {
                    hvV = vRead;
                    this.live.udsHvV = vRead;
                    this.live.udsHvVT = Date.now();
                } else if (typeof this.live.udsHvV === 'number' && Date.now() - (this.live.udsHvVT || 0) < 35000) {
                    hvV = this.live.udsHvV;
                } else if (typeof this.live.lscVolts === 'number' && Date.now() - (this.live.lscVoltsT || 0) < 60000) {
                    hvV = this.live.lscVolts;
                }
            }
            const hvI = await this.readers.sme.value('hvI', fastHvIList);
            if (typeof hvV === 'number' && typeof hvI === 'number') {
                const sign = typeof cfg.powerSign === 'number' ? cfg.powerSign : -1;
                const kw = (hvV * hvI / 1000) * sign;
                const now = Date.now();
                this.live.udsKw = kw;
                this.live.udsKwT = now;
                // Only train eDRIVE needle interpolator while pure-EV moving (never parked/charging or during ICE load-point charging)
                if (this.live.stage !== 'P' && typeof this.live.speedKmh === 'number' && this.live.speedKmh >= 1.5 && (this.live.rpm || 0) < 350) {
                    this.fastKw.reading(kw, now);
                }
                this.uds.smeAnswered = true;
                if (!this.lastRealSignalT) this.lastRealSignalT = now;
            }
        }, true);

        const readSmeSocAndTemp = () => exclusive(async () => {
            const socVal = await this.readers.sme.value('soc', smeSocList);
            if (typeof socVal === 'number') {
                this.live.udsSoc = socVal;
                this.uds.smeAnswered = true;
                if (!this.lastRealSignalT) this.lastRealSignalT = Date.now();
            }
            if (this.live.battTempC === undefined && !(this.ipc.active && typeof this.ipc.battery === 'number')) {
                const ctVal = await this.readers.sme.value('cellT', smeCfg.cellT || []);
                if (typeof ctVal === 'number') {
                    this.live.udsBattC = ctVal;
                    this.uds.smeAnswered = true;
                }
            }
        }, false);

        const readDscDid = (did, timeoutMs) => link.physical(
            DSC_ECU, 0x22, [(did >> 8) & 0xFF, did & 0xFF], timeoutMs || 650
        );

        const applyDscPressure = (p) => {
            if (!p) return;
            const now = Date.now();
            this.dsc.k1Bar = p.k1;
            this.dsc.k2Bar = p.k2;
            this.dsc.ch4Bar = p.ch4;
            this.dsc.ch8Bar = p.ch8;
            this.dsc.lastHex = p.rawHex;
            this.dsc.t = now;
            if (p.wheelMax > 1.2) this.dsc.wheelSensorSeen = true;

            const spd = this.live.speedKmh !== undefined ? this.live.speedKmh : null;
            const stopped = spd === null || spd < 2.0;
            const recupActive = (this.live.recupNeedlePct || 0) > 1.5 ||
                (typeof this.live.udsKw === 'number' && this.live.udsKw < -1.0);
            if (p.did === 'DB29') {
                this.dsc.caliperBar = p.wheelMax;
            } else if (this.dsc.wheelSensorSeen) {
                this.dsc.caliperBar = p.wheelMax > 1.2 ? p.wheelMax : (stopped ? p.masterMax : p.wheelMax);
            } else if (stopped || !recupActive) {
                this.dsc.caliperBar = Math.max(p.wheelMax, p.masterMax);
            } else {
                this.dsc.caliperBar = null;
            }
            if (!this.lastRealSignalT) this.lastRealSignalT = now;
        };

        const probeDscOnce = async () => {
            if (link.silent(DSC_ECU)) return;
            const f150 = await readDscDid(0xF150, 700);
            if (isPositiveDid(f150, 0xF150) && f150.length >= 6) {
                const sgbdNum = (((f150[3] & 0xFF) << 16) | ((f150[4] & 0xFF) << 8) | (f150[5] & 0xFF)) >>> 0;
                this.dsc.sgbd = sgbdNum.toString(16).toUpperCase().padStart(6, '0');
            }
            const uE5 = await readDscDid(0xDBE5, 700);
            if (isPositiveDid(uE5, 0xDBE5)) {
                this.dsc.pressDid = 0xDBE5;
                this.dsc.nrc = '';
                applyDscPressure(decodeDscPressure(0xDBE5, uE5));
            } else {
                if (Array.isArray(uE5) && uE5[0] === 0x7F) this.dsc.nrc = 'DBE5:' + hexBytes(uE5);
                const u29 = await readDscDid(0xDB29, 700);
                if (isPositiveDid(u29, 0xDB29)) {
                    this.dsc.pressDid = 0xDB29;
                    this.dsc.nrc = '';
                    applyDscPressure(decodeDscPressure(0xDB29, u29));
                } else {
                    if (Array.isArray(u29) && u29[0] === 0x7F) {
                        this.dsc.nrc = (this.dsc.nrc ? this.dsc.nrc + ' ' : '') + 'DB29:' + hexBytes(u29);
                    }
                    if (uE5 !== null || u29 !== null) this.dsc.pressDid = 0; // answered NRC: don't spam unsupported DID
                }
            }
            this.dsc.probed = true;
        };

        const checkDscSilence = () => {
            if (!link.silent(DSC_ECU)) {
                this.dsc.silentSince = 0;
                return false;
            }
            const now = Date.now();
            if (!this.dsc.silentSince) this.dsc.silentSince = now;
            const cooldownMs = this.dsc.pressDid ? 5000 : 25000;
            if (!this.live.carLocked && now - this.dsc.silentSince >= cooldownMs) {
                if (typeof link.wake === 'function') link.wake(DSC_ECU);
                this.dsc.silentSince = 0;
                return false;
            }
            return true;
        };

        const readDscPressureFast = () => exclusive(async () => {
            if (checkDscSilence()) return;
            if (!this.dsc.probed) {
                await probeDscOnce();
                return;
            }
            if (!this.dsc.pressDid) return;
            const u = await readDscDid(this.dsc.pressDid, 480);
            if (isPositiveDid(u, this.dsc.pressDid)) {
                applyDscPressure(decodeDscPressure(this.dsc.pressDid, u));
            }
        }, true);

        this._probeStepFn = () => exclusive(async () => {
            if (link.silent(DSC_ECU) && typeof link.wake === 'function') link.wake(DSC_ECU);
            if (!this.dsc.probed) await probeDscOnce();
            else if (this.dsc.pressDid) {
                const uP = await readDscDid(this.dsc.pressDid, 600);
                if (isPositiveDid(uP, this.dsc.pressDid)) applyDscPressure(decodeDscPressure(this.dsc.pressDid, uP));
            }
            const uPed = await readDscDid(0xDBF5, 600);
            const ped = decodeDscPedal(uPed);
            if (ped) {
                this.dsc.wegIstMm = ped.wegIstMm;
                this.dsc.wegLeerMm = ped.wegLeerMm;
            }
            const uReg = await readDscDid(0xDBF6, 600);
            const reg = decodeDscRegen(uReg);
            if (reg) {
                this.dsc.regenSollNm = reg.regenSollNm;
                this.dsc.regenIstNm = reg.regenIstNm;
            }
        }, false);

        this._pollNowFn = async () => {
            if (this.stopped || !link.available || this.isSleepActive()) return;
            try {
                await readSmeSocAndTemp();
                await readSmePower();
                await exclusive(async () => {
                    this.dsc.probed = false;
                    await probeDscOnce();
                    const v12Val = await this.readers.dme.value('v12', dmeCfg.v12 || []);
                    if (typeof v12Val === 'number') this.live.v12 = v12Val;
                    if (!link.silent(egsCfg.ecu || 24)) {
                        const gbVal = await this.readers.egs.value('gearboxOil', egsCfg.gearboxOil || []);
                        if (typeof gbVal === 'number') {
                            this.live.gearboxOilEgsC = gbVal;
                            this.live.gearboxOilEgsT = Date.now();
                            this.live.gearboxOilC = gbVal;
                            this._egsFails = 0;
                        }
                    }
                    if (!link.silent(dmeCfg.ecu || 18)) {
                        const iatVal = await this.readers.dme.value('iat', dmeCfg.iat || []);
                        if (typeof iatVal === 'number') this.live.iatC = iatVal;
                    }
                }, false);
            } catch (e) {
                this.log.warn('uds pollNow: ' + (e.message || e));
            }
        };

        // Prime HV SoC %, HV kW, and DSC brake pressure sensor ID upon startup only when demanded
        if (!this.isDemoActive() && !this.isSleepActive() && this._demand && this._demand.anyActive) {
            if (this._demand.hvUds) {
                readSmeSocAndTemp().catch(() => {});
                readSmePower().catch(() => {});
            }
            if (this._demand.brakeUds) {
                exclusive(() => probeDscOnce(), false).catch(() => {});
            }
        }

        const isEnabled = () => Boolean(this._demand && this._demand.anyActive);
        const isSleeping = () => this.isSleepActive();
        let dscBusy = false;

        // Dedicated real-time DSC 0x29 hydraulic caliper pressure loop (260 ms, ~3.8 Hz):
        // Never relies on event-only StabilizationManagement.statusBrakingDriver (which stays false during normal
        // braking on G30!). Polls DSC 0xDBE5/0xDB29 directly whenever not in Park and foot is off throttle (< 4%),
        // matching the exact responsive caliper pressure seen during the 30s Brake Probe, with zero UDS traffic while on gas!
        const dscTimer = setInterval(() => {
            if (this.stopped || !isEnabled() || !this._demand.brakeUds || this.isDemoActive() || isSleeping()) return;
            if (this.probe.untilMs > Date.now()) return;
            const stg = this.live.stage || null;
            if (stg === 'P') {
                if (this.dsc.caliperBar !== null && this.dsc.caliperBar !== 0) {
                    this.dsc.caliperBar = 0;
                    this.dsc.t = Date.now();
                }
                return;
            }
            const ped = this.live.pedalPct;
            const onThrottle = typeof ped === 'number' && ped >= 4.0 && !this.live.absActive;
            if (onThrottle) {
                if (this.dsc.caliperBar !== null) {
                    this.dsc.caliperBar = 0;
                    this.dsc.t = Date.now();
                }
                return;
            }
            if (!dscBusy && this.dsc.pressDid !== 0) {
                dscBusy = true;
                readDscPressureFast().catch(() => {}).then(() => { dscBusy = false; });
            }
        }, 260);
        this.timers.push(dscTimer);

        // Fast SME HV voltage/current loop (~420 ms while driving/charging, ~2.5 s when parked & idle in P)
        // + fallback DME fuelRate (~840 ms) when ICE runs without SOME/IP injection counter
        let fastTick = 0;
        let lastFastFuelMs = 0;
        const fastTimer = setInterval(async () => {
            if (this.stopped || !isEnabled() || this.isDemoActive() || isSleeping()) return;
            if (fastBusy) return;
            fastTick++;
            const rpmFast = this.live.rpm || 0;
            const parkedNotCharging = this.live.stage === 'P' && rpmFast < 350 &&
                !this.chargingRaw.wirePlugged && this.chargingRaw.lscStatus !== 'active';
            const hasFreshParkedKw = parkedNotCharging && this.live.udsKw !== undefined &&
                (Date.now() - (this.live.udsKwT || 0)) < 2500;
            const smeDue = !hasFreshParkedKw || (fastTick % 6 === 0);
            const wantSmeFast = smeDue && this._demand.hvUds && !(this.ipc.active && typeof this.ipc.kw === 'number') && !checkSmeSilence();
            const injLiveFast = this.live.injVolumeT && (Date.now() - this.live.injVolumeT) < 3000;
            const wantDmeFast = Boolean(this._demand.fuelUds) && (fastTick % 2 === 0) && rpmFast >= 350 && !injLiveFast && !link.silent(dmeCfg.ecu || 18);
            if (!wantSmeFast && !wantDmeFast) return;
            fastBusy = true;
            try {
                if (wantSmeFast) await readSmePower();
                if (wantDmeFast) {
                    await exclusive(async () => {
                        const frVal = await this.readers.dme.value('fuelRate', dmeCfg.fuelRate || []);
                        if (typeof frVal === 'number') {
                            this.live.dmeFuelLh = frVal;
                            lastFastFuelMs = Date.now();
                        }
                    }, false);
                }
            } catch (e) {
                this.log.warn('uds fast: ' + (e.message || e));
            } finally {
                fastBusy = false;
            }
        }, 420);
        this.timers.push(fastTimer);

        // Slow round-robin UDS loop for SoC %, CellTemp, DME fuelRate (calibration / backup), 12V, IAT, Gearbox oil
        let dmeWasRunning = false;
        let dmeFuelCalibReads = 0;
        const slowTimer = setInterval(async () => {
            if (this.stopped || slowBusy || !isEnabled() || this.isDemoActive() || isSleeping()) return;
            slowBusy = true;
            slowTick++;
            try {
                if (this._demand.hvUds && !(this.ipc.active && typeof this.ipc.soc === 'number') && !checkSmeSilence()) {
                    await readSmeSocAndTemp();
                }
                const rpmNow = this.live.rpm || 0;
                if (rpmNow < 250) {
                    dmeWasRunning = false;
                    if (this.live.dmeFuelLh !== undefined) this.live.dmeFuelLh = 0;
                } else if (rpmNow >= 350) {
                    if (!dmeWasRunning) {
                        dmeWasRunning = true;
                        if (link.silent(dmeCfg.ecu || 18) && typeof link.wake === 'function') {
                            link.wake(dmeCfg.ecu || 18);
                        }
                    }
                    const injLive = this.live.injVolumeT && (Date.now() - this.live.injVolumeT) < 3000;
                    const fastFresh = (Date.now() - lastFastFuelMs) < 1500;
                    const wantFuelUds = Boolean(this._demand.fuelUds) && !fastFresh && (!injLive || dmeFuelCalibReads < 5 || (slowTick % 4 === 0));
                    const wantOilUds = Boolean(this._demand.oilUds) && this.live.oilTempC === undefined;
                    if (!link.silent(dmeCfg.ecu || 18) && (wantFuelUds || wantOilUds)) {
                        await exclusive(async () => {
                            if (wantFuelUds) {
                                const frVal = await this.readers.dme.value('fuelRate', dmeCfg.fuelRate || []);
                                if (typeof frVal === 'number') {
                                    this.live.dmeFuelLh = frVal;
                                    if (frVal > 0.3 && injLive) dmeFuelCalibReads++;
                                }
                            }
                            if (wantOilUds) {
                                const oilVal = await this.readers.dme.value('oil', dmeCfg.oil || []);
                                if (typeof oilVal === 'number') this.live.oilTempC = oilVal;
                            }
                        }, false);
                    }
                }
                if (this._demand.v12Uds && slowTick % 8 === 1) {
                    if (link.silent(dmeCfg.ecu || 18) && slowTick % 24 === 1 && typeof link.wake === 'function') {
                        link.wake(dmeCfg.ecu || 18);
                    }
                    if (!link.silent(dmeCfg.ecu || 18)) {
                        await exclusive(async () => {
                            const v12Val = await this.readers.dme.value('v12', dmeCfg.v12 || []);
                            if (typeof v12Val === 'number') this.live.v12 = v12Val;
                        }, false);
                    }
                }
                if (this._demand.gbxUds && slowTick % 2 === 0) {
                    if (link.silent(egsCfg.ecu || 24) && slowTick % 24 === 2 && typeof link.wake === 'function') {
                        link.wake(egsCfg.ecu || 24);
                    }
                    if (!link.silent(egsCfg.ecu || 24)) {
                        await exclusive(async () => {
                            const gbVal = await this.readers.egs.value('gearboxOil', egsCfg.gearboxOil || []);
                            if (typeof gbVal === 'number') {
                                this.live.gearboxOilEgsC = gbVal;
                                this.live.gearboxOilEgsT = Date.now();
                                this.live.gearboxOilC = gbVal;
                                this._egsFails = 0;
                            } else {
                                this._egsFails++;
                            }
                        }, false);
                    }
                }
                if (this._demand.iatUds && slowTick % 6 === 4 && !link.silent(dmeCfg.ecu || 18)) {
                    await exclusive(async () => {
                        const iatVal = await this.readers.dme.value('iat', dmeCfg.iat || []);
                        if (typeof iatVal === 'number') this.live.iatC = iatVal;
                    }, false);
                }
            } catch (e) {
                this.log.warn('uds slow: ' + (e.message || e));
            } finally {
                slowBusy = false;
            }
        }, 2500);
        this.timers.push(slowTimer);
    }

    isSleepActive(nowMs) {
        const diagParked = Boolean(this.diag && this.diag.parked);
        let ignition = false;
        if (this._condIgnitionMonoUntil === Infinity) {
            ignition = true;
        } else if (this._condIgnitionMonoUntil > 0) {
            const realNow = Date.now();
            if (typeof nowMs === 'number' && isFinite(nowMs) && Math.abs(nowMs - realNow) >= 50) {
                ignition = nowMs < (this._condIgnitionUntil || 0);
            } else {
                ignition = monoMs() < this._condIgnitionMonoUntil;
            }
        }
        const huSleeping = Boolean(this.live.huOff && !ignition);
        return Boolean(this.live.carLocked || huSleeping || diagParked);
    }

    isDemoActive() {
        const mode = (this.ctx.settings && this.ctx.settings.get('demo')) || 'auto';
        if (mode === 'phev' || mode === 'ice' || mode === 'bev' || mode === 'charging') return true;
        if (mode === 'off') return false;
        // 'auto': stay demo until real car SOME/IP or UDS telemetry arrives
        return this.lastRealSignalT === 0 && !this.ipc.active;
    }

    detectedUnits() {
        return decodeCarUnits(this.carUnitsRaw.ext, this.carUnitsRaw.bn, this.carUnitsRaw.bc);
    }

    resolvedUnits() {
        const settingsObj = this.ctx.settings && this.ctx.settings.values ? this.ctx.settings.values : {};
        return resolveUnits(settingsObj, this.detectedUnits());
    }

    isNavRouteActive() {
        return this.navTracker.routing() && !this.navTracker.phonesMismatch();
    }

    feedCallState(v, nowMs) {
        const st = decodeCallState(v);
        if (st === null) return;
        const now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
        if (this.hudAlertTracker && this._hudAlertsActive) {
            this.hudAlertTracker.feedCallState(v, now);
        }
        const prev = this.callState;
        if (st === prev) return;
        this.callState = st;
        this.callStateChangedAt = now;
        if (st === 0 && prev > 0) {
            this.callEndedAt = now;
        } else if (st > 0) {
            this.callEndedAt = 0;
        }
        if (typeof this.onCallStateChange === 'function') {
            try { this.onCallStateChange(st, prev); } catch (e) { /* ignore listener error */ }
        }
    }

    snapshot(nowMs) {
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const demoMode = (this.ctx.settings && this.ctx.settings.get('demo')) || 'auto';
        const probeRemainingSec = this.probe.untilMs > now ? Math.ceil((this.probe.untilMs - now) / 1000) : 0;

        const rawCallState = this.callState || 0;
        const callRingingStale = (rawCallState === 1 || rawCallState === 3) &&
            this.callStateChangedAt > 0 && (now - this.callStateChangedAt) > 120000;
        const effCallState = callRingingStale ? 0 : rawCallState;
        const callActive = effCallState > 0;
        const callRinging = effCallState === 1 || effCallState === 3;
        const callEndedAt = this.callEndedAt || 0;
        const callHoldActive = callActive || (callEndedAt > 0 && now >= callEndedAt && (now - callEndedAt) < 2000);

        if (this.isDemoActive()) {
            const vehPref = (this.ctx.settings && this.ctx.settings.get('vehicle')) || 'auto';
            const simKind = demoMode === 'charging' ? 'charging'
                : (demoMode === 'bev' ? 'bev'
                    : (demoMode === 'ice' ? 'ice'
                        : (demoMode === 'phev' ? 'phev'
                            : (vehPref === 'bev' ? 'bev' : (vehPref === 'ice' ? 'ice' : 'phev')))));
            const d = this.demoGen.sample(simKind, now);
            d.smeAnswered = simKind === 'phev' || simKind === 'charging' || simKind === 'bev';
            d.ipcActive = false;
            d.navRouteActive = Boolean(d.hudNav && d.hudNav.routeActive);
            d.navHasLanes = Boolean(d.hudNav && d.hudNav.hasLanes);
            d.probeRemainingSec = probeRemainingSec;
            d.probeSavedPath = this.probe.savedPath;
            d.dscBrake = null;
            d.media = this.mediaTracker.snapshot(now, true);
            d.charging = d.charging || { active: false, plugConnected: false, source: 'idle', chargeKw: null, maxAmps: null, targetSoc: 100, remainMin: null, remainText: '', finishTimeText: '--:--' };
            d.tripDistKm = 42.6;
            d.tripMinutes = 54;
            d.avgFuelL100 = simKind === 'bev' ? null : 7.8;
            d.avgEvKmPerKwh = simKind === 'ice' ? null : 5.47;
            d.bcResetOption = 'trip';
            d.bcResetLabel = 'SINCE START';
            d.bcEdriveKm = simKind === 'ice' ? null : (simKind === 'bev' ? 42.6 : 19.1);
            d.bcTripDistKm = 42.6;
            d.bcCoastingKm = 5.4;
            d.bcAvgSpeedKmh = 64;
            d.regenRecoveryPct = simKind === 'ice' ? null : 74;
            d.sailing = false;
            d.roadGripMu = 0.94;
            const demoEmRpm = (typeof d.emotorRpm === 'number' && isFinite(d.emotorRpm))
                ? d.emotorRpm
                : ((d.rpm < 350 && d.gear >= 1 && d.gear <= 8)
                    ? Math.round((d.speedKmh || 0) * 22.93 * ZF8_RATIOS[d.gear - 1]) : null);
            d.gearbox = this.gearboxTracker.update({
                gear: d.gear, stage: d.stage, speedKmh: d.speedKmh,
                iceRpm: d.rpm, emotorRpm: demoEmRpm,
                torqueNm: d.torqueNm, emotorTorqueNm: d.emotorTorqueNm !== undefined ? d.emotorTorqueNm : null,
                hvKw: d.hvKw,
                engagement: d.stage === 'P' ? 'parked' : 'locked',
                sailing: false, gLat: d.gLat, gLong: d.gLong,
            }, now);
            d.peakG = d.gearbox.peakG;
            d.bmwShowingGear = Boolean(d.program === 'S' || d.program === 'M');
            d.accDisplayActive = false;
            d.accRaw = '';
            d.bcRawDiag = 'DEMO';
            d.displayLanguage = this.live.displayLanguage || null;
            d.callState = effCallState;
            d.callActive = callActive;
            d.callRinging = callRinging;
            d.callEndedAt = callEndedAt;
            d.callHoldActive = callHoldActive;
            d.mdriveActive = Boolean(this.live.mdriveActive);
            d.mdriveRaw = this.live.mdriveRaw || '';
            return d;
        }

        const l = this.live;
        const ipcFresh = this.ipc.active;
        const speedKmh = l.speedKmh !== undefined ? l.speedKmh : null;
        const isMovingForFastKw = l.stage !== 'P' && speedKmh !== null && speedKmh >= 1.5 && (l.rpm || 0) < 350;
        const fastKwVal = isMovingForFastKw ? this.fastKw.now(now) : null;
        const hvKw = (ipcFresh && typeof this.ipc.kw === 'number') ? this.ipc.kw
            : (fastKwVal !== null ? fastKwVal
                : (l.udsKw !== undefined && now - (l.udsKwT || 0) < UDS_KW_KEEP_MS ? l.udsKw : null));
        const soc = (ipcFresh && typeof this.ipc.soc === 'number') ? this.ipc.soc
            : (l.udsSoc !== undefined ? l.udsSoc
                : (l.someipSocPct !== undefined ? l.someipSocPct : null));
        const battTempC = l.battTempC !== undefined ? l.battTempC
            : (ipcFresh && typeof this.ipc.battery === 'number' ? this.ipc.battery : (l.udsBattC !== undefined ? l.udsBattC : null));
        const mdriveP = (l.mdriveProgram && l.mdriveProgram !== 'D') ? l.mdriveProgram : null;
        const secureP = (l.gbxSecureProgram && l.gbxSecureProgram !== 'D') ? l.gbxSecureProgram : null;
        const program = mdriveP || secureP || l.program || l.mdriveProgram || l.gbxSecureProgram || 'D';
        const gear = l.gear !== undefined ? l.gear : l.guessedGear;
        const gLong = l.gLong !== undefined ? l.gLong : null;
        const dscFresh = typeof this.dsc.caliperBar === 'number' && (now - (this.dsc.t || 0) < 4000 || this.dsc.caliperBar === 0);
        const onThrottle = typeof l.pedalPct === 'number' && l.pedalPct >= 4.0 && !l.absActive && l.driverBraking !== true;
        const brakeBar = onThrottle ? 0
            : ((ipcFresh && typeof this.ipc.brakeBar === 'number') ? this.ipc.brakeBar
                : (dscFresh ? this.dsc.caliperBar : null));
        const recupPct = (l.recupNeedlePct !== undefined && now - (l.needleT || 0) < 2500) ? l.recupNeedlePct : 0;
        const fb = computeFrictionBrake({
            speedKmh,
            rpm: l.rpm !== undefined ? l.rpm : 0,
            gear: gear !== undefined ? gear : null,
            hvKw,
            recupPct,
            gLong,
            pedalPct: l.pedalPct !== undefined ? l.pedalPct : null,
            driverBraking: l.driverBraking !== undefined ? l.driverBraking : null,
            absActive: l.absActive === true,
            torqueNm: l.torqueNm !== undefined ? l.torqueNm : null,
            massKg: l.massKg !== undefined ? l.massKg : null,
            brakeBar,
        });

        const runHudTrackers = Boolean(!this._started || this._navActive || this._hudAlertsActive);
        const hudNav = runHudTrackers ? this.navTracker.snapshot(now) : null;
        const hudAlertsMode = (this.ctx && this.ctx.settings && this.ctx.settings.values && this.ctx.settings.values.hudNavAlerts) || 'show_and_yield';
        const hudAlerts = runHudTrackers ? this.hudAlertTracker.snapshot(now, {
            mode: hudAlertsMode,
            units: this.resolvedUnits(),
            hudNav,
        }) : null;
        const navRouteActive = Boolean(hudNav && hudNav.routeActive);
        const navHasLanes = Boolean(hudNav && hudNav.hasLanes);
        const localClockOffsetMin = (typeof l.carClockOffsetMin === 'number' && isFinite(l.carClockOffsetMin))
            ? l.carClockOffsetMin : null;
        const charging = computeChargingState(this.chargingRaw, {
            speedKmh,
            rpm: l.rpm !== undefined ? l.rpm : 0,
            hvKw,
            soc,
            stage: l.stage || null,
            localOffsetMin: localClockOffsetMin,
        }, now);

        const hvVolts = (typeof l.udsHvV === 'number' && now - (l.udsHvVT || 0) < 35000)
            ? l.udsHvV
            : ((typeof l.lscVolts === 'number' && now - (l.lscVoltsT || 0) < 120000) ? l.lscVolts : null);

        const sportFresh = l.sportPtT && (now - l.sportPtT < 3500);
        const bdsEmFresh = l.bdsEmotorT && (now - l.bdsEmotorT < 4000);
        const engFresh = l.gbxEngT && (now - l.gbxEngT < 4000);
        const liveEmotorRpm = (sportFresh && typeof l.sportEmotorRpm === 'number')
            ? l.sportEmotorRpm
            : ((bdsEmFresh && typeof l.bdsEmotorRpm === 'number') ? l.bdsEmotorRpm : null);
        const gearbox = this.gearboxTracker.update({
            gear: gear !== undefined ? gear : null,
            stage: l.stage || null,
            speedKmh,
            iceRpm: l.rpm !== undefined ? l.rpm : 0,
            emotorRpm: liveEmotorRpm,
            torqueNm: l.torqueNm !== undefined ? l.torqueNm : null,
            emotorTorqueNm: (bdsEmFresh && typeof l.bdsEmotorTorqueNm === 'number') ? l.bdsEmotorTorqueNm : null,
            sportTorqueNm: (sportFresh && typeof l.sportTorqueNm === 'number') ? l.sportTorqueNm : null,
            hvKw,
            engagement: engFresh ? l.gbxEngagement : null,
            hwShift: l.gbxHwShift || null,
            sailing: l.sailing === true,
            gLat: l.gLat !== undefined ? l.gLat : null,
            gLong,
        }, now);
        const regenRecoveryPct = this.regenTracker.update(hvKw, fb.frictionKw, speedKmh, l.stage || null, now);

        return {
            speedKmh: l.speedKmh !== undefined ? l.speedKmh : null,
            rpm: l.rpm !== undefined ? l.rpm : 0,
            gear: gear !== undefined ? gear : null,
            stage: l.stage || null,
            program,
            hvKw,
            hvVolts,
            soc,
            battTempC,
            oilTempC: l.oilTempC !== undefined ? l.oilTempC : null,
            coolantTempC: l.coolantTempC !== undefined ? l.coolantTempC : null,
            boostBar: l.boostBar !== undefined ? l.boostBar : null,
            dmeFuelLh: l.dmeFuelLh !== undefined ? l.dmeFuelLh : null,
            injVolumeRaw: l.injVolumeRaw !== undefined ? l.injVolumeRaw : null,
            bcFuelLPer100km: l.bcFuelLPer100km !== undefined ? l.bcFuelLPer100km : null,
            avgFuelL100: l.rlAvgFuelL100 !== undefined ? l.rlAvgFuelL100 : (l.bcFuelLPer100km !== undefined ? l.bcFuelLPer100km : null),
            avgEvKmPerKwh: l.rlAvgEvKmPerKwh !== undefined ? l.rlAvgEvKmPerKwh : (l.bcEvKmPerKwh !== undefined ? l.bcEvKmPerKwh : null),
            bcResetOption: l.bcResetOption || null,
            bcResetLabel: l.bcResetLabel || '',
            bcEdriveKm: l.bcEdriveKm !== undefined ? l.bcEdriveKm : null,
            bcTripDistKm: l.bcTripDistKm !== undefined ? l.bcTripDistKm : null,
            bcCoastingKm: l.bcCoastingKm !== undefined ? l.bcCoastingKm : null,
            regenRecoveryPct,
            sailing: l.sailing === true,
            gearbox,
            peakG: gearbox.peakG,
            roadGripMu: l.roadGripMu !== undefined ? l.roadGripMu : null,
            bcRawDiag: l.bcRawDiag || '',
            erangeKm: (ipcFresh && typeof this.ipc.erange === 'number') ? this.ipc.erange : (l.erangeKm !== undefined ? l.erangeKm : null),
            frangeKm: (ipcFresh && typeof this.ipc.frange === 'number') ? this.ipc.frange : (l.frangeKm !== undefined ? l.frangeKm : null),
            gLong,
            gLat: l.gLat !== undefined ? l.gLat : null,
            pedalPct: l.pedalPct !== undefined ? l.pedalPct : null,
            driverBraking: l.driverBraking !== undefined ? l.driverBraking : null,
            rawBraking: l.rawBraking,
            torqueNm: l.torqueNm !== undefined ? l.torqueNm : null,
            massKg: l.massKg !== undefined ? l.massKg : null,
            brakeBar,
            dscBrake: {
                sgbd: this.dsc.sgbd,
                did: this.dsc.pressDid ? this.dsc.pressDid.toString(16).toUpperCase() : null,
                caliperBar: this.dsc.caliperBar,
                k1Bar: this.dsc.k1Bar,
                k2Bar: this.dsc.k2Bar,
                ch4Bar: this.dsc.ch4Bar,
                ch8Bar: this.dsc.ch8Bar,
                wegIstMm: this.dsc.wegIstMm,
                wegLeerMm: this.dsc.wegLeerMm,
                regenSollNm: this.dsc.regenSollNm,
                regenIstNm: this.dsc.regenIstNm,
                nrc: this.dsc.nrc,
            },
            frictionG: fb.frictionG,
            frictionKw: fb.frictionKw,
            pureRegen: fb.pureRegen,
            brakeHold: fb.brakeHold,
            absActive: fb.absActive,
            recupPct,
            opModeHybrid: l.opModeHybrid !== undefined ? l.opModeHybrid : null,
            iceStartReason: l.iceStartReason || null,
            hudNav,
            hudAlerts,
            navRouteActive,
            navHasLanes,
            media: this.mediaTracker.snapshot(now, false),
            charging,
            localClockOffsetMin,
            carClockSource: l.carClockSource || null,
            tripDistKm: l.bcTripDistKm !== undefined ? l.bcTripDistKm
                : (typeof l.rawWayPassed === 'number'
                    ? (((this.detectedUnits().distUnit || this.resolvedUnits().distUnit) === 'mi') ? (l.rawWayPassed * 1.609344) : l.rawWayPassed)
                    : (l.tripDistKm !== undefined ? l.tripDistKm : null)),
            rawWayPassed: l.rawWayPassed !== undefined ? l.rawWayPassed : null,
            odoKm: l.odoKm !== undefined ? l.odoKm : null,
            tripMinutes: l.rlTripMinutes !== undefined ? l.rlTripMinutes : (l.tripMinutes !== undefined ? l.tripMinutes : null),
            bcAvgSpeedKmh: l.rlAvgSpeedKmh !== undefined ? l.rlAvgSpeedKmh : (l.bcAvgSpeedKmh !== undefined ? l.bcAvgSpeedKmh : null),
            probeRemainingSec,
            probeSavedPath: this.probe.savedPath,
            driveMode: l.driveMode || 'comfort',
            driveModeRaw: l.driveModeRaw || '',
            accDisplayActive: Boolean(l.accLongActive || l.accSteerActive || l.accXadActive),
            accRaw: [l.accLongRaw, l.accSteerRaw, l.accXadRaw].filter(Boolean).join(' '),
            ambientC: l.ambientC !== undefined ? l.ambientC : null,
            cabinTempC: l.cabinTempC !== undefined ? l.cabinTempC : null,
            cabinHvacMode: resolveHvacMode(this.hvacState, l.cabinTempC),
            rawCabinTemp: l.rawCabinTemp !== undefined ? l.rawCabinTemp : null,
            gearboxOilC: (l.gearboxOilEgsC !== undefined && now - (l.gearboxOilEgsT || 0) < 20000)
                ? l.gearboxOilEgsC
                : ((l.gearboxOilBdsC !== undefined && (this._bdsGbxMoved || this._egsFails >= 3 || l.gearboxOilEgsC === undefined))
                    ? l.gearboxOilBdsC
                    : (l.gearboxOilEgsC !== undefined ? l.gearboxOilEgsC : (l.gearboxOilC !== undefined ? l.gearboxOilC : null))),
            v12: l.v12 !== undefined ? l.v12 : (l.ibsV12 !== undefined ? l.ibsV12 : null),
            soc12: l.soc12 !== undefined ? l.soc12 : null,
            rawSoc12: l.rawSoc12 !== undefined ? l.rawSoc12 : null,
            leadVehicle: this.leadTracker.snapshot(speedKmh, now),
            iatC: l.iatC !== undefined ? l.iatC : null,
            xdriveFrontPct: l.xdriveFrontPct !== undefined ? l.xdriveFrontPct : null,
            tpms: l.tpms || {},
            smeAnswered: this.uds.smeAnswered,
            ipcActive: ipcFresh,
            carTempUnit: (this.detectedUnits() && this.detectedUnits().tempUnit) || null,
            displayLanguage: l.displayLanguage || null,
            carLocked: Boolean(l.carLocked),
            huOff: Boolean(l.huOff),
            carCondition: l.carCondition !== undefined ? l.carCondition : null,
            huPowerRaw: l.huPowerRaw || '',
            diagParked: Boolean(this.diag && this.diag.parked),
            sleepActive: this.isSleepActive(now),
            callState: effCallState,
            callActive,
            callRinging,
            callEndedAt,
            callHoldActive,
            mdriveActive: Boolean(l.mdriveActive),
            mdriveRaw: l.mdriveRaw || '',
            bmwShowingGear: Boolean(l.bmwShowingGear),
            gbxSecureProgram: l.gbxSecureProgram || null,
            gbxSecureRaw: l.gbxSecureRaw || '',
            vehicleSpec: l.vehicleSpec || (l.vehicleChassis ? { chassis: l.vehicleChassis } : null),
            hudDetected: typeof l.hudDetected === 'boolean' ? l.hudDetected : null,
            hudDetectSource: l.hudDetectSource || null,
            hasEv: l.hasEv === true,
            hasFuelTank: l.hasFuelTank !== undefined ? l.hasFuelTank : null,
            hvMaxCapacity: l.hvMaxCapacity !== undefined ? l.hvMaxCapacity : null,
            fuelTankLevel: l.fuelTankLevel !== undefined ? l.fuelTankLevel : null,
            demo: false,
        };
    }

    _handleDisplayLanguage(rawVal, sourceName) {
        const parsed = parseHmiLanguage(rawVal);
        if (!parsed) return;
        const slot = sourceName === 'HMIContext2' ? 'hmicontext2' : 'hmicontext';
        this._langBySource[slot] = Object.assign({ source: sourceName }, parsed);
        const primary = this._langBySource.hmicontext;
        const secondary = this._langBySource.hmicontext2;
        const cli = this._langBySource.cli;
        const chosen = (primary && primary.valid)
            ? primary
            : ((secondary && secondary.valid)
                ? secondary
                : ((cli && cli.valid) ? cli : (primary || secondary || cli)));
        const prev = this.live.displayLanguage;
        const prevSig = prev ? [prev.enumName, prev.locale, prev.appLang, prev.source].join('|') : '';
        const nextSig = chosen ? [chosen.enumName, chosen.locale, chosen.appLang, chosen.source].join('|') : '';
        this.live.displayLanguage = chosen || null;
        if (nextSig !== prevSig && typeof this.onLanguageChange === 'function') {
            try { this.onLanguageChange(this.live.displayLanguage); } catch (e) { /* ignore */ }
        }
    }

    stop() {
        this.stopped = true;
        if (this._secondaryTimer) {
            clearTimeout(this._secondaryTimer);
            this._secondaryTimer = null;
        }
        if (this._udsStartTimer) {
            clearTimeout(this._udsStartTimer);
            this._udsStartTimer = null;
        }
        this._secondaryPending = false;
        if (this.probe.timer) {
            clearInterval(this.probe.timer);
            this.probe.timer = null;
        }
        this.navTracker.stop();
        this.hudAlertTracker.stop();
        this.mediaTracker.stop();
        this._navActive = false;
        this._hudAlertsActive = false;
        this._mediaActive = false;
        const dynKeys = Object.keys(this._dynSubs);
        for (let i = 0; i < dynKeys.length; i++) {
            const slot = this._dynSubs[dynKeys[i]];
            if (slot) {
                slot.cancelled = true;
                if (slot.sub) closeSub(slot.sub);
            }
        }
        this._dynSubs = Object.create(null);
        if (this.diag) this.diag.cancel();
        for (let i = 0; i < this.timers.length; i++) clearInterval(this.timers[i]);
        this.timers = [];
        for (let i = 0; i < this.subs.length; i++) {
            closeSub(this.subs[i]);
        }
        this.subs = [];
    }
}

module.exports = {
    SignalHub, GearGuess, FastKw, DemoGenerator, LeadVehicleTracker, GearboxTracker, RegenTracker, ZF8_RATIOS,
    decodeStatusBattery2, decodeCabinTemp,
    createHvacState, feedHvacClimate2, feedHvacClimateMaster, resolveHvacMode,
    calcCarClockOffsetMin, calcFullLocalDateOffsetMin, calcAutoTimeOffsetMin, calcKombiShowTimeOffsetMin, parseHmiTimeZoneOffsetMin,
    computeFrictionBrake, computeChargingState, computeIceBatteryCharge, decodeIceStartReason,
    decodePositiveEngagement, decodeSailingState, decodeSportPowertrain, decodeBasicDataSetExtras,
    decodeDscPressure, decodeDscPedal, decodeDscRegen, bcToL100, bcEvToKmPerKwh, decodeResetOption, decodeResetLogicData,
    flagActive, gearOf, stageOf, selectionOf, programOf, driveModeOf, decodeMDriveGearbox,
    decodeAccLongitudinal, decodeAccSteeringWheel, decodeAccXad,
    decodeVehiclePartType, decodeVehicleType, decodeGearboxSecure, decodeHudHardware,
};
