'use strict';
/**
 * lib/fonts.js - Direct vector font provider adapter backed by bmw_font.js
 * (stock BMW BMWTARG.ttf / BMWTALG.ttf or bundled latin_auto.pack + cjk_gothic.pack).
 *
 * Eliminates all pre-baked kit/fonts/*.json bitmap atlases (~1.0 MiB dead weight).
 * Strict Node 8.16.2 (ES2017).
 */

let autoBooted = false;

const fontsApi = {
    get(name, size, text) {
        if (!autoBooted) {
            autoBooted = true;
            try {
                const { installStockBmwFonts } = require('../bmw_font');
                installStockBmwFonts(fontsApi);
            } catch (e) {
                return null;
            }
            if (fontsApi.get !== defaultGet) {
                return fontsApi.get(name, size, text);
            }
        }
        return null;
    },
    has() {
        return false;
    },
    resolveGlyph() {
        return null;
    },
    measure() {
        return 0;
    },
    measureMixed() {
        return 0;
    },
};

const defaultGet = fontsApi.get;

module.exports = fontsApi;
