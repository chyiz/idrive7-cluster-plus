#!/usr/bin/env node
'use strict';
/**
 * pack_tool.js - Builds and packs the cluster-plusd MGU Store tool artifact
 * (`dist/cluster-plusd@<version>.tgz`) in the layout validated by mgu-deploy
 * and chyiz/mgu-apps (`release/build_catalog.js`).
 *
 * Usage:
 *   node scripts/pack_tool.js [--out dist] [--skip-build]
 */
var fs = require('fs');
var os = require('os');
var path = require('path');
var crypto = require('crypto');
var cp = require('child_process');

var ROOT = path.resolve(__dirname, '..');
var DAEMON_DIR = path.join(ROOT, 'daemon');

function parseArgs(argv) {
    var opts = { outDir: path.join(ROOT, 'dist'), skipBuild: false };
    for (var i = 2; i < argv.length; i++) {
        if (argv[i] === '--out' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
        else if (argv[i] === '--skip-build') opts.skipBuild = true;
        else throw new Error('Unknown argument: ' + argv[i]);
    }
    return opts;
}

function isTextFile(rel) {
    return /\.(sh|js|json|service|socket|conf|txt|md)$/i.test(rel);
}

function sha256Buf(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function main() {
    var opts = parseArgs(process.argv);
    var manifestPath = path.join(DAEMON_DIR, 'component.json');
    var comp = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    if (!opts.skipBuild && Array.isArray(comp.build) && comp.build.length > 0) {
        cp.execFileSync(comp.build[0], comp.build.slice(1), { cwd: DAEMON_DIR, stdio: 'inherit' });
    }

    var stage = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-plusd-tool-'));
    try {
        fs.mkdirSync(path.join(stage, 'files'), { recursive: true });
        fs.mkdirSync(path.join(stage, 'units'), { recursive: true });

        var packedFiles = [];
        for (var i = 0; i < (comp.files || []).length; i++) {
            var f = comp.files[i];
            var src = path.resolve(DAEMON_DIR, f.from || f.path);
            if (!fs.existsSync(src)) {
                throw new Error('Missing tool payload file: ' + src);
            }
            var data = fs.readFileSync(src);
            if (isTextFile(f.path)) {
                data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
            }
            var dst = path.join(stage, 'files', f.path);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.writeFileSync(dst, data);
            if (f.mode) {
                fs.chmodSync(dst, parseInt(String(f.mode), 8));
            }
            packedFiles.push({
                path: f.path,
                mode: String(f.mode || '0644'),
                sha256: sha256Buf(data),
            });
        }

        var packedUnits = [];
        for (var j = 0; j < (comp.units || []).length; j++) {
            var u = comp.units[j];
            var usrc = path.resolve(DAEMON_DIR, u.from || u.name);
            if (!fs.existsSync(usrc)) {
                throw new Error('Missing tool unit file: ' + usrc);
            }
            var udata = fs.readFileSync(usrc, 'utf8').replace(/\r\n/g, '\n');
            fs.writeFileSync(path.join(stage, 'units', u.name), udata, 'utf8');
            var entry = { name: u.name };
            if (u.runsInSafeMode === true) entry.runsInSafeMode = true;
            packedUnits.push(entry);
        }

        var outComp = Object.assign({}, comp, {
            files: packedFiles,
            units: packedUnits,
        });
        delete outComp.build;

        fs.writeFileSync(path.join(stage, 'component.json'), JSON.stringify(outComp, null, 2) + '\n', 'utf8');

        fs.mkdirSync(opts.outDir, { recursive: true });
        var outName = comp.id + '@' + comp.version + '.tgz';
        var outPath = path.join(opts.outDir, outName);

        var tarEnv = Object.assign({}, process.env, { COPYFILE_DISABLE: '1' });
        var tarArgs = process.platform === 'darwin'
            ? ['--no-xattrs', '--no-mac-metadata', '-czf', outPath, '-C', stage, 'component.json', 'files', 'units']
            : ['-czf', outPath, '-C', stage, 'component.json', 'files', 'units'];
        cp.execFileSync('tar', tarArgs, {
            env: tarEnv,
            stdio: 'inherit',
        });

        var stat = fs.statSync(outPath);
        if (stat.size > 32 * 1024 * 1024) {
            throw new Error(outName + ' exceeds 32 MiB MGU Store limit (' + stat.size + ' bytes)');
        }
        console.log('Packed tool artifact: ' + outPath + ' (' + stat.size + ' bytes, sha256=' + sha256Buf(fs.readFileSync(outPath)) + ')');
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

main();
