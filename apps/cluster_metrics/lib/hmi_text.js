'use strict';
/**
 * lib/hmi_text.js - Safe UTF-8 RHMI text writer for BMW iDrive 7.
 *
 * Raw RHMI 'Text' cells can corrupt non-ASCII UTF-8 on some ID7 firmwares;
 * non-ASCII strings are written via StringBundle.setStrings + a pooled StringId.
 * Strict Node 8.16.2 (ES2017).
 */

const SLOT_COUNT = 128;
const slotId = (n) => 'SID_CN_DYNAMIC_' + ('0000' + n).slice(-4);

class HmiText {
    constructor(maxSlots) {
        this.maxSlots = maxSlots || SLOT_COUNT;
        this.slots = new Map();
    }

    set(component, name, row, cell, value) {
        const text = String(value == null ? '' : value);
        const isCellOnly = row === null || row === undefined;
        const writeCell = (val, type) => (isCellOnly
            ? component.setValue(cell, val, type)
            : component.setValue(row, cell, val, type));

        if (!/[^\x20-\x7e]/.test(text)) {
            return writeCell(text, 'Text');
        }
        const key = JSON.stringify([name, isCellOnly ? null : row, cell]);
        if (!this.slots.has(key)) {
            if (this.slots.size >= this.maxSlots) {
                return Promise.reject(new Error('RHMI Unicode string slot pool exhausted'));
            }
            this.slots.set(key, slotId(this.slots.size));
        }
        const sid = this.slots.get(key);
        const bundle = typeof component.getStringBundle === 'function' ? component.getStringBundle() : null;
        if (!bundle || typeof bundle.setStrings !== 'function') {
            return writeCell(text, 'Text');
        }
        const strings = {};
        strings[sid] = text;
        return Promise.resolve(bundle.setStrings(strings)).then(() => writeCell(sid, 'StringId'));
    }
}

module.exports = { HmiText, SLOT_COUNT, slotId };
