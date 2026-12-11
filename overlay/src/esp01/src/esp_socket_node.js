// specnext-lab: host sockets for the emulated ESP-01 in JNext's NODE build.
//
// Loaded with --pre-js into jnext.js (the -sENVIRONMENT=node target). The
// emulator's headless loop is one synchronous loop that never yields to Node's
// event loop, so asynchronous Node sockets could never deliver data to it.
// Instead, a worker_threads Worker owns every real socket (net, dgram, dns) on
// its own event loop, and the emulator talks to it through a SYNCHRONOUS RPC:
// postMessage the request, then Atomics.wait on a SharedArrayBuffer until the
// worker writes the reply. Every operation the ESP transport needs is already
// non-blocking (esp_socket_platform.h), so each RPC returns at once; only DNS
// and the SNTP exchange wait for the network.
//
// C++ side: src/esp01/src/esp_socket_node.cpp (EM_JS -> globalThis.JNextNet.call).

globalThis.JNextNet = (function () {
  'use strict';

  var WORKER_SRC = String.raw`
'use strict';
const { workerData, parentPort } = require('worker_threads');
const net = require('net');
const dgram = require('dgram');
const dns = require('dns');

const ctl = new Int32Array(workerData.sab, 0, 4);
const data = new Uint8Array(workerData.sab, 16);
const CAP = workerData.cap;
const enc = new TextEncoder();

const HIGH_WATER = 1 << 20;   // pause a TCP socket once this much is buffered unread
const SEND_LIMIT = 256 << 10; // refuse a send while this much is queued in Node

let nextId = 1;
const H = new Map();          // handle id -> state

function reply(seq, result, extra, bytes) {
  let n = 0;
  if (bytes) {
    if (typeof bytes === 'string') bytes = enc.encode(bytes);
    n = Math.min(bytes.length, CAP);
    data.set(bytes.subarray(0, n), 0);
  }
  ctl[1] = result | 0;
  ctl[2] = extra | 0;
  ctl[3] = n;
  Atomics.store(ctl, 0, seq);
  Atomics.notify(ctl, 0);
}

function errText(e) { return e ? (e.code ? e.code + ': ' : '') + (e.message || String(e)) : 'unknown error'; }

function newHandle(h) { const id = nextId++; H.set(id, h); return id; }

function attachTcp(h, sock) {
  h.sock = sock;
  h.chunks = [];
  h.buffered = 0;
  h.eof = false;
  h.err = null;
  sock.setNoDelay(true);
  sock.on('data', (b) => {
    h.chunks.push(b);
    h.buffered += b.length;
    if (h.buffered > HIGH_WATER) sock.pause();
  });
  sock.on('end', () => { h.eof = true; });
  sock.on('error', (e) => {
    h.err = e;
    if (h.state === 'connecting') h.state = 'failed';
  });
  sock.on('close', () => { h.closed = true; });
}

function takeTcp(h, cap) {
  const parts = [];
  let n = 0;
  while (h.chunks.length && n < cap) {
    const c = h.chunks[0];
    const want = cap - n;
    if (c.length <= want) { parts.push(c); n += c.length; h.chunks.shift(); }
    else { parts.push(c.subarray(0, want)); h.chunks[0] = c.subarray(want); n += want; }
  }
  h.buffered -= n;
  if (h.buffered <= HIGH_WATER / 2 && h.sock && h.sock.isPaused && h.sock.isPaused()) h.sock.resume();
  return Buffer.concat(parts, n);
}

const ops = {
  init(m) { reply(m.seq, 0, 0); },

  open(m) {
    if (m.proto === 'tcp') {
      const id = newHandle({ proto: 'tcp', state: 'new' });
      return reply(m.seq, id, 0);
    }
    const sock = dgram.createSocket(m.family === 6 ? 'udp6' : 'udp4');
    const h = { proto: 'udp', state: 'new', sock, dgrams: [], err: null };
    sock.on('message', (msg) => { if (h.dgrams.length < 256) h.dgrams.push(msg); });
    sock.on('error', (e) => { h.err = e; if (h.state === 'connecting') h.state = 'failed'; });
    if (m.localPort) {
      let done = false;
      sock.once('error', (e) => { if (!done) { done = true; try { sock.close(); } catch (_) {} reply(m.seq, -1, 0, 'bind: ' + errText(e)); } });
      sock.bind(m.localPort, () => { if (!done) { done = true; reply(m.seq, newHandle(h), 0); } });
    } else {
      reply(m.seq, newHandle(h), 0);
    }
  },

  connect(m) {
    const h = H.get(m.h);
    if (!h) return reply(m.seq, 2, 0, 'bad handle');
    h.state = 'connecting';
    if (h.proto === 'tcp') {
      const sock = net.connect({ host: m.ip, port: m.port });
      attachTcp(h, sock);
      sock.once('connect', () => { if (h.state === 'connecting') h.state = 'connected'; });
    } else {
      try {
        h.sock.connect(m.port, m.ip, (e) => {
          if (e) { h.err = e; h.state = 'failed'; } else if (h.state === 'connecting') h.state = 'connected';
        });
      } catch (e) { h.err = e; h.state = 'failed'; }
    }
    reply(m.seq, h.state === 'failed' ? 2 : 0, 0, h.state === 'failed' ? errText(h.err) : null);
  },

  pollConnect(m) {
    const h = H.get(m.h);
    if (!h) return reply(m.seq, 2, 0, 'bad handle');
    if (h.state === 'connected') return reply(m.seq, 1, 0);
    if (h.state === 'failed') return reply(m.seq, 2, 0, errText(h.err));
    reply(m.seq, 0, 0);
  },

  send(m, payload) {
    const h = H.get(m.h);
    if (!h) return reply(m.seq, -1, 0, 'bad handle');
    if (h.err) return reply(m.seq, -1, 0, errText(h.err));
    const buf = Buffer.from(payload || new Uint8Array(0));
    if (h.proto === 'tcp') {
      if (!h.sock || h.sock.destroyed || h.sock.writableEnded) return reply(m.seq, -1, 0, 'socket closed');
      if (h.sock.writableLength > SEND_LIMIT) return reply(m.seq, 0, 0);
      h.sock.write(buf);
      return reply(m.seq, buf.length, 0);
    }
    try { h.sock.send(buf); } catch (e) { return reply(m.seq, -1, 0, errText(e)); }
    reply(m.seq, buf.length, 0);
  },

  // result: n >= 0 bytes (in data), -1 orderly EOF, -2 error (extra = 1 when it was a reset)
  recv(m) {
    const h = H.get(m.h);
    if (!h) return reply(m.seq, -2, 0, 'bad handle');
    if (h.proto === 'udp') {
      if (h.dgrams.length) { const d = h.dgrams.shift(); return reply(m.seq, Math.min(d.length, m.cap), 0, d); }
      return reply(m.seq, 0, 0);
    }
    if (h.chunks && h.chunks.length) {
      const b = takeTcp(h, m.cap);
      return reply(m.seq, b.length, 0, b);
    }
    if (h.err) return reply(m.seq, -2, h.err.code === 'ECONNRESET' ? 1 : 0, errText(h.err));
    if (h.eof) return reply(m.seq, -1, 0);
    reply(m.seq, 0, 0);
  },

  listen(m) {
    const srv = net.createServer({ pauseOnConnect: false });
    const h = { proto: 'listen', srv, pending: [], err: null };
    let done = false;
    srv.on('connection', (sock) => {
      if (h.pending.length >= 4) { sock.destroy(); return; }
      const c = { proto: 'tcp', state: 'connected', peer: sock.remoteAddress, peerPort: sock.remotePort };
      attachTcp(c, sock);
      h.pending.push(c);
    });
    srv.on('error', (e) => {
      h.err = e;
      if (!done) { done = true; reply(m.seq, -1, 0, 'listen: ' + errText(e)); }
    });
    srv.listen({ host: m.ip, port: m.port, exclusive: true }, () => {
      if (done) return;
      done = true;
      const id = newHandle(h);
      reply(m.seq, id, srv.address().port);
    });
  },

  // result: new handle (data = peer ip, extra = peer port), -1 nothing pending, -2 listener broken
  accept(m) {
    const h = H.get(m.h);
    if (!h || h.proto !== 'listen') return reply(m.seq, -2, 0, 'bad listener');
    if (h.err) return reply(m.seq, -2, 0, errText(h.err));
    const c = h.pending.shift();
    if (!c) return reply(m.seq, -1, 0);
    let ip = c.peer || '0.0.0.0';
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    reply(m.seq, newHandle(c), c.peerPort || 0, ip);
  },

  close(m) {
    const h = H.get(m.h);
    if (h) {
      H.delete(m.h);
      try {
        if (h.proto === 'listen') h.srv.close();
        else if (h.proto === 'udp') h.sock.close();
        else if (h.sock) h.sock.destroy();
      } catch (_) {}
    }
    reply(m.seq, 0, 0);
  },

  // result: count of addresses (data = '\n'-joined), -1 failure
  resolve(m) {
    dns.lookup(m.host, { all: true }, (e, addrs) => {
      if (e || !addrs || !addrs.length) return reply(m.seq, -1, 0, errText(e || new Error('no address')));
      reply(m.seq, addrs.length, 0, addrs.map((a) => a.address).join('\n'));
    });
  },

  // One datagram out, the first datagram back (SNTP). result: bytes, -1 failure/timeout.
  udpExchange(m, payload) {
    const sock = dgram.createSocket(m.family === 6 ? 'udp6' : 'udp4');
    let done = false;
    const finish = (res, bytes) => {
      if (done) return; done = true;
      clearTimeout(t);
      try { sock.close(); } catch (_) {}
      reply(m.seq, res, 0, bytes);
    };
    const t = setTimeout(() => finish(-1, 'timeout'), m.timeoutMs || 1000);
    sock.on('message', (msg) => finish(msg.length, msg));
    sock.on('error', (e) => finish(-1, errText(e)));
    sock.send(Buffer.from(payload), m.port, m.ip, (e) => { if (e) finish(-1, errText(e)); });
  },
};

parentPort.on('message', ({ msg, payload }) => {
  const f = ops[msg.op];
  if (!f) return reply(msg.seq, -1, 0, 'unknown op ' + msg.op);
  try { f(msg, payload); } catch (e) { reply(msg.seq, -1, 0, errText(e)); }
});
`;

  var DATA_CAP = 1 << 20;
  var worker = null, ctl = null, data = null, seq = 0, broken = null;

  function start() {
    if (worker || broken) return;
    try {
      var wt = (typeof process !== 'undefined' && process.getBuiltinModule)
        ? process.getBuiltinModule('worker_threads')
        : require('worker_threads');
      var sab = new SharedArrayBuffer(16 + DATA_CAP);
      ctl = new Int32Array(sab, 0, 4);
      data = new Uint8Array(sab, 16);
      worker = new wt.Worker(WORKER_SRC, { eval: true, workerData: { sab: sab, cap: DATA_CAP } });
      worker.unref();   // never keep the process alive on its own
    } catch (e) {
      broken = 'cannot start the network worker: ' + (e && e.message ? e.message : e);
    }
  }

  // Synchronous call. Returns { result, extra, bytes } ; result -9999 = no reply in time.
  function call(msg, payload, timeoutMs) {
    start();
    if (broken) return { result: -9999, extra: 0, bytes: new TextEncoder().encode(broken) };
    seq = (seq + 1) | 0;
    if (seq === 0) seq = 1;
    msg.seq = seq;
    Atomics.store(ctl, 0, 0);
    worker.postMessage({ msg: msg, payload: payload || null });
    var deadline = Date.now() + (timeoutMs || 5000);
    for (;;) {
      var v = Atomics.load(ctl, 0);
      if (v === seq) break;
      var left = deadline - Date.now();
      if (left <= 0) return { result: -9999, extra: 0, bytes: new TextEncoder().encode('network worker did not answer ' + msg.op) };
      Atomics.wait(ctl, 0, v, left);
    }
    return { result: ctl[1], extra: ctl[2], bytes: data.slice(0, ctl[3]) };
  }

  return { call: call };
})();

// specnext-lab: let the node build see the host's JNEXT_* variables (for
// example JNEXT_CONFIG_DIR, where the SD card is provisioned). Emscripten
// otherwise gives the module a synthetic environment.
if (typeof Module !== 'undefined' && typeof process !== 'undefined') {
  Module['preRun'] = Module['preRun'] || [];
  Module['preRun'].push(function () {
    if (typeof ENV === 'undefined') return;
    for (var k in process.env) if (k.indexOf('JNEXT_') === 0) ENV[k] = process.env[k];
  });
}
