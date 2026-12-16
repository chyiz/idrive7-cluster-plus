'use strict';
/**
 * test/hu_mock.js - Delegates to shared head-unit mock in vendor/mgu-kit
 * (or MGU_KIT_DIR local override).
 */
const path = require('path');
const KIT_DIR = path.resolve(process.env.MGU_KIT_DIR || path.join(__dirname, '..', 'vendor', 'mgu-kit'));
module.exports = require(path.join(KIT_DIR, 'test', 'hu_mock.js'));
