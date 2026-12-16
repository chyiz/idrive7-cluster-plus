'use strict';
/**
 * lib/mgu_render.js - Lean mgu-render/1 client for Cluster+ CID infotainment UI.
 *
 * Implements the native mgu-render/1 socket protocol (embed & layer mode, GPU draw
 * command frames M_FRAME, glyph atlases M_ATLAS, FPS pacing M_FPS + E_TICK, touch
 * CLAIM/TOUCH/CLOSED, iDrive rotary controller X_GRAB/X_CCU, and optional pixmaps).
 *
 * Strict Node 8.16.2 (ES2017): uses only built-in net, fs, and events.
 */
const net = require('net');
const fs = require('fs');
const EventEmitter = require('events');

const DEFAULT_SOCKETS = ['/run/mgu-render/render.sock', '/run/mgu-renderd/renderd.sock'];

const M = {
    HELLO: 1,
    PLACE: 2,
    SHOW: 3,
    ATLAS: 4,
    RAMP: 5,
    LAYER: 6,
    FRAME: 7,
    DROP_LAYER: 8,
    CLAIM: 9,
    FPS: 12,
};

const X = {
    MODE: 0x4d520001,
    GRAB: 0x4d520002,
    PIXMAP: 0x4d520003,
    PIXELS: 0x4d520004,
    READY: 0x4d520101,
    STATE: 0x4d520102,
    CCU: 0x4d520103,
};

const E = {
    READY: 101,
    TICK: 102,
    ERROR: 103,
    STATS: 104,
    TOUCH: 105,
    CLOSED: 106,
};

const MODES = { layer: 1, embed: 2 };
const MODE_NAMES = [null, 'layer', 'embed'];
const FORMATS = { rgba: 1, rgbx: 2, index8: 3 };
const CAPS = {
    touch: 1,
    controller: 2,
    frontGate: 4,
    pixmap: 8,
    video: 16,
    zeroCopy: 32,
    fingers: 64,
    controllerHold: 128,
    videoNv12: 256,
};
const HOLD = { knob: 1, press: 2, tilt: 4 };
const PHASES = [null, 'down', 'move', 'up', 'cancel'];
const OP = {
    CLEAR: 1,
    RECT: 2,
    GRAD: 3,
    RRECT: 4,
    RSTROKE: 5,
    CARD: 6,
    RAMPRECT: 7,
    ARC: 8,
    LINE: 9,
    TRIS: 10,
    GLYPHS: 11,
    LAYER: 12,
    CLIP: 13,
    NOCLIP: 14,
    QUAD: 15,
    ALPHA: 16,
    XF: 17,
    IMAGE: 18,
};
const OP_IMAGE = OP.IMAGE;
const EMPTY_BUF = Buffer.alloc(0);
const PAD = [null, Buffer.alloc(1), Buffer.alloc(2), Buffer.alloc(3)];

function msg(type, payload) {
    const len = payload ? payload.length : 0;
    const pad = (4 - (len & 3)) & 3;
    const b = Buffer.allocUnsafe(8 + len + pad);
    b.writeUInt32LE(type, 0);
    b.writeUInt32LE(len + pad, 4);
    if (len) payload.copy(b, 8);
    for (let i = 0; i < pad; i++) b[8 + len + i] = 0;
    return b;
}

function words(u32) {
    return Buffer.from(u32.buffer, u32.byteOffset, u32.byteLength);
}

function u32msg(type, arr) {
    return msg(type, words(new Uint32Array(arr)));
}

function readRect(b, at) {
    return {
        x: b.readInt32LE(at),
        y: b.readInt32LE(at + 4),
        w: b.readInt32LE(at + 8),
        h: b.readInt32LE(at + 12),
    };
}

function imageOp(id, x, y, w, h, r) {
    const f = new Float32Array([x, y, w, h, r || 0]);
    const u = new Uint32Array(7);
    u[0] = OP_IMAGE;
    u.set(new Uint32Array(f.buffer), 1);
    u[6] = id >>> 0;
    return u;
}

class MguRenderClient extends EventEmitter {
    constructor(appId, log, opts) {
        super();
        this.appId = appId || 'cluster_metrics';
        this.log = log || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
        this.opts = opts || {};
        this.sock = null;
        this.connected = false;
        this.ready = false;
        this.native = false;
        this.info = null;
        this.screen = { w: 1920, h: 720 };
        this.placement = null;
        this.visible = false;
        this.wantMode = this.opts.mode || 'layer';
        this.claims = [];
        this.grabbing = false;
        this.holdMask = 0;
        this.maxFps = null;
        this.waiting = false;
        this.inbuf = EMPTY_BUF;
        this.sentAtlases = new Set();
        this.pixmaps = new Map();
        this.retryTimer = null;
        this.grabTimer = null;
        this.errLogged = false;
        this.closed = false;
    }

    _socketPaths() {
        if (this.opts.socket) return [this.opts.socket];
        if (process.env.MGU_RENDERD_SOCKET) return [process.env.MGU_RENDERD_SOCKET];
        return DEFAULT_SOCKETS;
    }

    static available(sockPath) {
        const list = sockPath ? [sockPath] : (process.env.MGU_RENDERD_SOCKET ? [process.env.MGU_RENDERD_SOCKET] : DEFAULT_SOCKETS);
        return list.some((p) => {
            try { return fs.statSync(p).isSocket(); } catch (e) { return false; }
        });
    }

    connect(at) {
        if (this.closed) return this;
        const paths = this._socketPaths();
        const idx = at || 0;
        const sockPath = paths[idx];
        const hello = msg(M.HELLO, Buffer.concat([
            Buffer.from(this.appId, 'utf8'),
            Buffer.from([0]),
            Buffer.from('proto=mgu-render/1', 'utf8'),
        ]));
        let tryNext = false;
        const s = net.createConnection(sockPath);
        this.sock = s;
        s.on('connect', () => {
            this.connected = true;
            this.inbuf = EMPTY_BUF;
            this.sentAtlases.clear();
            this.waiting = false;
            try { s.setNoDelay(true); } catch (e) { /* ignore */ }
            this._write(hello);
        });
        s.on('data', (d) => this._onData(d));
        s.on('error', (e) => {
            if (!this.connected && idx + 1 < paths.length) {
                tryNext = true;
                return;
            }
            if (!this.errLogged) {
                this.errLogged = true;
                if (this.log && this.log.debug) this.log.debug('mgu-render: ' + e.message);
            }
        });
        s.on('close', () => {
            const wasReady = this.ready;
            this.connected = false;
            this.ready = false;
            this.native = false;
            this.waiting = false;
            this.sentAtlases.clear();
            this.inbuf = EMPTY_BUF;
            this.sock = null;
            if (wasReady) {
                if (this.log && this.log.warn) this.log.warn('mgu-render: connection closed');
                this.emit('close');
            }
            if (this.closed) return;
            if (tryNext) {
                this.connect(idx + 1);
            } else {
                const retryMs = this.opts.retryMs || 4000;
                this.retryTimer = setTimeout(() => {
                    this.retryTimer = null;
                    this.connect(0);
                }, retryMs);
                if (this.retryTimer.unref) this.retryTimer.unref();
            }
        });
        return this;
    }

    close() {
        this.closed = true;
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
        if (this.grabTimer) { clearInterval(this.grabTimer); this.grabTimer = null; }
        if (this.ready && this.native) {
            try {
                if (this.grabbing) this._write(this._grabMsg(0));
                if (this.visible) this._write(u32msg(M.SHOW, [0]));
            } catch (e) { /* ignore */ }
        }
        this.visible = false;
        this.grabbing = false;
        if (this.sock) {
            try { this.sock.destroy(); } catch (e) { /* ignore */ }
            this.sock = null;
        }
        this.connected = false;
        this.ready = false;
        this.native = false;
        this.waiting = false;
        this.sentAtlases.clear();
        this.inbuf = EMPTY_BUF;
    }

    _write(b) {
        return this.sock && this.connected ? this.sock.write(b) : false;
    }

    _send(type, parts) {
        if (!this.sock || !this.connected) return false;
        let len = 0;
        for (let i = 0; i < parts.length; i++) len += parts[i].length;
        const pad = (4 - (len & 3)) & 3;
        const head = Buffer.allocUnsafe(8);
        head.writeUInt32LE(type, 0);
        head.writeUInt32LE(len + pad, 4);
        this.sock.cork();
        let ok = this.sock.write(head);
        for (let i = 0; i < parts.length; i++) {
            if (parts[i].length) ok = this.sock.write(parts[i]);
        }
        if (pad) ok = this.sock.write(PAD[pad]);
        this.sock.uncork();
        return ok;
    }

    _onData(d) {
        this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, d]) : d;
        while (this.inbuf.length >= 8) {
            const type = this.inbuf.readUInt32LE(0);
            const len = this.inbuf.readUInt32LE(4);
            if (this.inbuf.length < 8 + len) break;
            const payload = this.inbuf.slice(8, 8 + len);
            const end = 8 + len;
            this.inbuf = end === this.inbuf.length ? EMPTY_BUF : Buffer.from(this.inbuf.slice(end));
            this._onEvent(type, payload);
        }
    }

    _onEvent(type, p) {
        if (type === X.READY && p.length >= 52) {
            const modes = [];
            const modeBits = p.readUInt32LE(4);
            const caps = p.readUInt32LE(8);
            if (modeBits & 1) modes.push('layer');
            if (modeBits & 2) modes.push('embed');
            this.native = true;
            this.info = {
                version: p.readUInt32LE(0),
                modes,
                embedBox: readRect(p, 12),
                appArea: readRect(p, 28),
                pixmapSide: p.readUInt32LE(44),
                refreshMhz: p.readUInt32LE(48),
                touch: !!(caps & CAPS.touch),
                controller: !!(caps & CAPS.controller),
                frontGate: !!(caps & CAPS.frontGate),
                pixmap: !!(caps & CAPS.pixmap),
                video: !!(caps & CAPS.video),
                zeroCopy: !!(caps & CAPS.zeroCopy),
                fingers: !!(caps & CAPS.fingers),
                controllerHold: !!(caps & CAPS.controllerHold),
                videoNv12: !!(caps & CAPS.videoNv12),
            };
        } else if (type === E.READY) {
            this.ready = true;
            this.errLogged = false;
            this.screen = { w: p.readUInt32LE(4), h: p.readUInt32LE(8) };
            if (!this.native) {
                this.info = null;
            } else {
                if (this.wantMode) this._write(u32msg(X.MODE, [MODES[this.wantMode]]));
                if (this.placement) this._sendPlace();
                this._sendPixmaps();
                if (this.claims.length) this._sendClaim();
                if (this.visible) this._write(u32msg(M.SHOW, [1]));
                if (this.grabbing) this._write(this._grabMsg(1));
                if (this.maxFps !== null) this._write(u32msg(M.FPS, [this.maxFps]));
            }
            this.emit('ready', this.screen, this.info);
        } else if (type === E.TOUCH && p.length >= 12) {
            const ph = PHASES[p.readUInt32LE(0)];
            if (ph) this.emit('touch', ph, p.readFloatLE(4), p.readFloatLE(8));
        } else if (type === E.CLOSED) {
            this.visible = false;
            this.emit('closed');
        } else if (type === X.STATE && p.length >= 12) {
            this.emit('state', {
                mode: MODE_NAMES[p.readUInt32LE(0)],
                onScreen: !!p.readUInt32LE(4),
                front: !!p.readUInt32LE(8),
            });
        } else if (type === X.CCU && p.length >= 5) {
            this.emit('ccu', {
                seq: p[0],
                knob: p.readUInt16BE(1),
                press: p[3],
                tilt: p[4],
                raw: Buffer.from(p),
            });
        } else if (type === E.TICK && p.length >= 8) {
            this.waiting = false;
            this.emit('tick', p.readUInt32LE(0), p.readUInt32LE(4));
        } else if (type === E.ERROR) {
            const text = p.toString('utf8');
            if (this.log && this.log.warn) this.log.warn('mgu-render error: ' + text);
            this.emit('renderer-error', text);
        }
    }

    mode(m) {
        if (m === undefined) return this.wantMode;
        if (!MODES[m]) throw new Error('mode: layer or embed');
        if (m === this.wantMode) return m;
        this.wantMode = m;
        if (this.ready && this.native) this._write(u32msg(X.MODE, [MODES[m]]));
        return m;
    }

    place(pl) {
        const resize = !this.placement || pl.w !== this.placement.w || pl.h !== this.placement.h;
        if (this.placement && !resize &&
            pl.x === this.placement.x && pl.y === this.placement.y &&
            pl.scale === this.placement.scale && pl.ox === this.placement.ox && pl.oy === this.placement.oy) {
            return;
        }
        const scaleChanged = this.placement && this.placement.scale !== pl.scale;
        this.placement = {
            x: pl.x | 0,
            y: pl.y | 0,
            w: pl.w | 0,
            h: pl.h | 0,
            scale: pl.scale || 1,
            ox: pl.ox || 0,
            oy: pl.oy || 0,
        };
        if (resize || scaleChanged) {
            this.sentAtlases.clear();
            this.waiting = false;
        }
        if (!this.ready || !this.native) return;
        this._sendPlace();
        if (resize) this._sendPixmaps();
    }

    _sendPlace() {
        const p = this.placement;
        const b = Buffer.alloc(28);
        b.writeInt32LE(p.x | 0, 0);
        b.writeInt32LE(p.y | 0, 4);
        b.writeInt32LE(p.w | 0, 8);
        b.writeInt32LE(p.h | 0, 12);
        b.writeFloatLE(p.scale || 1, 16);
        b.writeFloatLE(p.ox || 0, 20);
        b.writeFloatLE(p.oy || 0, 24);
        this._write(msg(M.PLACE, b));
    }

    show(on) {
        on = !!on;
        if (on === this.visible) return;
        this.visible = on;
        if (!on) this.waiting = false;
        if (this.ready && this.native) this._write(u32msg(M.SHOW, [on ? 1 : 0]));
    }

    fps(n) {
        this.maxFps = Math.max(0, Math.min(1000, n | 0));
        if (this.ready && this.native) this._write(u32msg(M.FPS, [this.maxFps]));
    }

    ackInput() {
        // Re-sending CLAIM (28 bytes) resets mgu-render's unanswered-input counter without triggering a GPU redraw.
        if (!this.ready || !this.native) return false;
        this._sendClaim();
        return true;
    }

    atlas(id, w, h, alpha) {
        const aid = id >>> 0;
        if (this.sentAtlases.has(aid)) return true;
        if (!this.ready || !this.native) return false;
        const head = Buffer.allocUnsafe(12);
        head.writeUInt32LE(aid, 0);
        head.writeUInt32LE(w >>> 0, 4);
        head.writeUInt32LE(h >>> 0, 8);
        const buf = Buffer.isBuffer(alpha) ? alpha : Buffer.from(alpha.buffer, alpha.byteOffset, alpha.byteLength);
        this.sentAtlases.add(aid);
        return this._send(M.ATLAS, [head, buf]);
    }

    frameWords(u32) {
        if (!this.ready || !this.native || !this.placement) return false;
        this.waiting = true;
        return this._write(msg(M.FRAME, words(u32)));
    }

    claim(rects) {
        this.claims = (rects || []).slice(0, 16);
        if (this.ready && this.native) this._sendClaim();
    }

    _sendClaim() {
        const b = Buffer.alloc(4 + this.claims.length * 16);
        b.writeUInt32LE(this.claims.length, 0);
        for (let i = 0; i < this.claims.length; i++) {
            const r = this.claims[i];
            b.writeFloatLE(r.x, 4 + i * 16);
            b.writeFloatLE(r.y, 4 + i * 16 + 4);
            b.writeFloatLE(r.w, 4 + i * 16 + 8);
            b.writeFloatLE(r.h, 4 + i * 16 + 12);
        }
        this._write(msg(M.CLAIM, b));
    }

    grab(on, hold) {
        on = !!on;
        let mask = 0;
        if (hold != null) {
            const list = Array.isArray(hold) ? hold : [hold];
            for (let i = 0; i < list.length; i++) {
                if (!Object.prototype.hasOwnProperty.call(HOLD, list[i])) {
                    throw new TypeError('grab: unknown controller part ' + list[i]);
                }
                mask |= HOLD[list[i]];
            }
        }
        if (on === this.grabbing && mask === this.holdMask) return;
        this.grabbing = on;
        this.holdMask = mask;
        if (this.grabTimer) { clearInterval(this.grabTimer); this.grabTimer = null; }
        if (on) {
            this.grabTimer = setInterval(() => {
                if (this.ready && this.native) this._write(this._grabMsg(1));
            }, 500);
            if (this.grabTimer.unref) this.grabTimer.unref();
        }
        if (this.ready && this.native) this._write(this._grabMsg(on ? 1 : 0));
    }

    _grabMsg(on) {
        return u32msg(X.GRAB, on && this.holdMask ? [1, this.holdMask] : [on]);
    }

    alive() {
        if (this.ready && this.native) this._write(this._grabMsg(this.grabbing ? 1 : 0));
    }

    pixmap(id, w, h, format, filter) {
        const fmt = FORMATS[format || 'rgbx'];
        if (!fmt) throw new Error('pixmap format: rgba, rgbx or index8');
        const pm = { w: w | 0, h: h | 0, format: fmt, filter: filter === 'linear' ? 1 : 0, last: null };
        this.pixmaps.set(id, pm);
        if (this.ready && this.native) this._sendPixmap(id, pm);
    }

    _sendPixmaps() {
        this.pixmaps.forEach((pm, id) => this._sendPixmap(id, pm));
    }

    _sendPixmap(id, pm) {
        this._write(u32msg(X.PIXMAP, [id, pm.w, pm.h, pm.format, pm.filter]));
        if (pm.last) this.pixels(id, [{ x: 0, y: 0, w: pm.w, h: pm.h }], pm.last);
    }

    pixels(id, rects, data) {
        const pm = this.pixmaps.get(id);
        if (!pm) throw new Error('pixels: no pixmap ' + id);
        pm.last = data;
        if (!this.ready || !this.native) return false;
        const bpp = pm.format === FORMATS.index8 ? 1 : 4;
        const rs = rects.slice(0, 64);
        const parts = [];
        const head = new Uint32Array(2 + rs.length * 4);
        head[0] = id >>> 0;
        head[1] = rs.length >>> 0;
        parts.push(words(head));
        for (let i = 0; i < rs.length; i++) {
            const r = rs[i];
            head[2 + i * 4] = r.x >>> 0;
            head[2 + i * 4 + 1] = r.y >>> 0;
            head[2 + i * 4 + 2] = r.w >>> 0;
            head[2 + i * 4 + 3] = r.h >>> 0;
            if (r.x === 0 && r.w === pm.w) {
                const at = r.y * pm.w * bpp;
                parts.push(Buffer.from(data.buffer, data.byteOffset + at, r.h * pm.w * bpp));
            } else {
                for (let y = 0; y < r.h; y++) {
                    const at = ((r.y + y) * pm.w + r.x) * bpp;
                    parts.push(Buffer.from(data.buffer, data.byteOffset + at, r.w * bpp));
                }
            }
        }
        return this._send(X.PIXELS, parts);
    }

    frameImage(id, w, h) {
        if (!this.ready || !this.native || !this.placement) return false;
        const ops = imageOp(id, 0, 0, w, h, 0);
        return this._write(msg(M.FRAME, words(ops)));
    }
}

module.exports = {
    MguRenderClient,
    DEFAULT_SOCKETS,
    M,
    X,
    E,
    CAPS,
    MODES,
    FORMATS,
    OP,
    OP_IMAGE,
    imageOp,
};
