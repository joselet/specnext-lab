// specnext-lab: LIVE MODE of JNext's node build (a --pre-js; see headless_app.cpp).
//
// With JNEXT_LIVE=<port> in the environment, a worker thread serves on
// 127.0.0.1:<port> the files of JNEXT_LIVE_DIR (the page) and a WebSocket at
// /ws that carries:
//   server -> page  binary [1][w u16][h u16][deflate-raw ARGB framebuffer]   (a new frame)
//                   binary [2][int16 stereo samples, 44100 Hz]               (sound)
//   page -> server  text   "k <SDL scancode> <1 down | 0 up>"                (a key)
// The emulator thread never returns to Node's event loop (the headless loop
// blocks), so it talks to the worker only through SharedArrayBuffers:
// JNextLive.frame() is called after every emulated frame; it publishes the
// frame and the samples and then sleeps (Atomics.wait) until the frame's
// real-time deadline, so the machine runs at its true speed.

(function () {
  if (typeof process === 'undefined' || typeof require === 'undefined') return;
  var port = parseInt(process.env.JNEXT_LIVE || '0', 10);
  if (!port) { globalThis.JNextLive = { active: function () { return false; } }; return; }

  var FB = 640 * 256 * 4;                 // largest framebuffer (ARGB, 4 bytes a pixel)
  var KEYS = 1024;                        // key event ring (power of two)
  var AUD = 1 << 17;                      // audio ring, int16 (power of two)
  var frame = new SharedArrayBuffer(FB);
  var frameU8 = new Uint8Array(frame);
  // ctl: [0] frame sequence [1] width [2] height [3] keys written [4] keys read
  //      [5] audio int16 written
  var ctl = new Int32Array(new SharedArrayBuffer(64));
  var keys = new Int32Array(new SharedArrayBuffer(KEYS * 4));
  var audio = new Int16Array(new SharedArrayBuffer(AUD * 2));
  var sleeper = new Int32Array(new SharedArrayBuffer(4));
  var next = 0;

  var WORKER_SRC = function () {
    var wt = require('worker_threads'), d = wt.workerData;
    var http = require('http'), fs = require('fs'), path = require('path');
    var zlib = require('zlib'), crypto = require('crypto');
    var frameU8 = new Uint8Array(d.frame), ctl = new Int32Array(d.ctl);
    var keys = new Int32Array(d.keys), audio = new Int16Array(d.audio);
    var KEYS = keys.length, AUD = audio.length;
    var dir = d.dir ? path.resolve(d.dir) : null;
    var TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
                  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
                  '.ico': 'image/x-icon', '.json': 'application/json' };
    var clients = new Set();

    var server = http.createServer(function (req, res) {
      var u = decodeURIComponent((req.url || '/').split('?')[0]);
      if (u === '/') u = '/index.html';
      var f = dir && path.resolve(dir, '.' + path.posix.normalize(u));
      if (!f || (f !== dir && f.indexOf(dir + path.sep) !== 0)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(dir ? 'No encontrado' : 'JNext live: falta JNEXT_LIVE_DIR (la carpeta de la página)');
        return;
      }
      fs.readFile(f, function (e, b) {
        if (e) { res.writeHead(404); res.end('No encontrado'); return; }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream',
                             'Cache-Control': 'no-store' });
        res.end(b);
      });
    });

    function wsSend(c, type, payload) {
      var len = payload.length + 1, hdr;
      if (len < 126) { hdr = Buffer.from([0x82, len]); }
      else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
      else { hdr = Buffer.alloc(10); hdr[0] = 0x82; hdr[1] = 127; hdr.writeUInt32BE(0, 2); hdr.writeUInt32BE(len, 6); }
      c.sock.write(Buffer.concat([hdr, Buffer.from([type]), payload]));
    }

    function onMessage(c, text) {
      var m = /^k (\d+) ([01])$/.exec(text);
      if (m) {
        var sc = parseInt(m[1], 10);
        if (sc > 0 && sc < 512) {
          var w = Atomics.load(ctl, 3);
          keys[w & (KEYS - 1)] = (sc << 1) | (m[2] === '1' ? 1 : 0);
          Atomics.store(ctl, 3, (w + 1) | 0);
        }
      }
    }

    function parse(c) {
      for (;;) {
        var b = c.buf;
        if (b.length < 2) return;
        var op = b[0] & 15, masked = (b[1] & 128) !== 0, len = b[1] & 127, off = 2;
        if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (b.length < 10) return; len = b.readUInt32BE(6); off = 10; }
        var mask = null;
        if (masked) { if (b.length < off + 4) return; mask = b.slice(off, off + 4); off += 4; }
        if (b.length < off + len) return;
        var p = Buffer.from(b.slice(off, off + len));
        if (mask) for (var i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
        c.buf = b.slice(off + len);
        if (op === 8) { try { c.sock.end(Buffer.from([0x88, 0])); } catch (e) {} return; }
        if (op === 9) { c.sock.write(Buffer.concat([Buffer.from([0x8A, p.length]), p])); continue; }
        if (op === 1 || op === 2) onMessage(c, p.toString('utf8'));
      }
    }

    server.on('upgrade', function (req, sock) {
      var key = req.headers['sec-websocket-key'];
      if (!key || (req.url || '').split('?')[0] !== '/ws') { sock.destroy(); return; }
      var acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
                 'Sec-WebSocket-Accept: ' + acc + '\r\n\r\n');
      sock.setNoDelay(true);
      var c = { sock: sock, buf: Buffer.alloc(0), seq: -1, aud: Atomics.load(ctl, 5) };
      clients.add(c);
      sock.on('data', function (data) { c.buf = Buffer.concat([c.buf, data]); parse(c); });
      sock.on('close', function () { clients.delete(c); });
      sock.on('error', function () { clients.delete(c); });
    });

    server.on('error', function (e) {
      process.stderr.write('[live] no puedo escuchar en el puerto ' + d.port + ': ' + e.message + '\n');
    });
    server.listen(d.port, '127.0.0.1', function () {
      process.stderr.write('[live] Spectrum Next en http://localhost:' + d.port + '/\n');
    });

    setInterval(function () {
      if (!clients.size) return;
      var seq = Atomics.load(ctl, 0), video = null;
      var wpos = Atomics.load(ctl, 5);
      clients.forEach(function (c) {
        if (c.sock.destroyed) { clients.delete(c); return; }
        if (c.seq !== seq && c.sock.writableLength < (2 << 20)) {
          if (!video) {
            var w = Atomics.load(ctl, 1), h = Atomics.load(ctl, 2);
            var raw = Buffer.from(frameU8.slice(0, w * h * 4));
            var z = zlib.deflateRawSync(raw, { level: 1 });
            var head = Buffer.alloc(4); head.writeUInt16LE(w, 0); head.writeUInt16LE(h, 2);
            video = Buffer.concat([head, z]);
          }
          wsSend(c, 1, video);
          c.seq = seq;
        }
        var n = (wpos - c.aud) | 0;
        if (n < 0 || n > AUD / 2) { c.aud = wpos; n = 0; }       // fell behind: skip
        if (n > 0) {
          var out = new Int16Array(n);
          for (var i = 0; i < n; i++) out[i] = audio[(c.aud + i) & (AUD - 1)];
          c.aud = wpos;
          if (c.sock.writableLength < (1 << 20)) wsSend(c, 2, Buffer.from(out.buffer));
        }
      });
    }, 15);
  };

  var Worker = require('worker_threads').Worker;
  var worker = new Worker('(' + WORKER_SRC.toString() + ')()', {
    eval: true,
    workerData: { port: port, dir: process.env.JNEXT_LIVE_DIR || '', frame: frame, ctl: ctl.buffer,
                  keys: keys.buffer, audio: audio.buffer }
  });
  worker.on('error', function (e) { process.stderr.write('[live] ' + (e && e.stack || e) + '\n'); });
  worker.unref();

  globalThis.JNextLive = {
    active: function () { return true; },
    // After every emulated frame (headless_app.cpp, live_after_frame).
    frame: function (heap, fb, w, h, fresh, snd, pairs, periodMs) {
      if (fresh && w * h * 4 <= FB) {
        frameU8.set(heap.subarray(fb, fb + w * h * 4));
        Atomics.store(ctl, 1, w); Atomics.store(ctl, 2, h);
        Atomics.add(ctl, 0, 1);
      }
      if (pairs > 0) {
        var n = pairs * 2, p = Atomics.load(ctl, 5);
        var src = new Int16Array(heap.buffer, snd, n);
        for (var i = 0; i < n; i++) audio[(p + i) & (AUD - 1)] = src[i];
        Atomics.store(ctl, 5, (p + n) | 0);
      }
      // real time: sleep until this frame's deadline
      var now = performance.now();
      if (!next || now - next > 250) next = now;        // first frame, or a long stall: resync
      next += periodMs > 0 ? periodMs : 20;
      var wait = next - performance.now();
      if (wait > 0) Atomics.wait(sleeper, 0, 0, wait);
    },
    nextKey: function () {
      var r = ctl[4];
      if (r === Atomics.load(ctl, 3)) return -1;
      ctl[4] = (r + 1) | 0;
      return keys[r & (KEYS - 1)];
    },
    unKey: function () { ctl[4] = (ctl[4] - 1) | 0; }
  };
})();
