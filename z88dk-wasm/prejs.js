// specnext-lab: support code for z88dk tools built with Emscripten for Node
// (-sNODERAWFS=1 -sENVIRONMENT=node). Linked into every tool with --pre-js.
//
// 1. The host environment (ZCCCFG, TMPDIR, ...) is copied into the module's
//    environment, which Emscripten otherwise synthesises.
// 2. globalThis.__z88dkSystem implements system() for zcc (see system.c):
//    zcc builds POSIX shell command lines ("tool args < in > out", "cat a >> b").
//    There is no shell here (and a native one may be blocked), so this is a
//    tiny interpreter for exactly that subset: words with '...' / "..." / \
//    quoting, the redirections < > >> 2> 2>&1, sequences with ; and &&, and the
//    builtins cat, rm, cp, mv, true. Every z88dk tool is run as
//    `node <bin>/<tool>.js args`, synchronously.

// 3. Windows (NODERAWFS hands POSIX paths straight to node's fs):
//    - "/dev/null" (zcc measures every string it builds by printing it there) is
//      the NUL device, and "/tmp/..." (tmpfile()) the Windows temporary folder.
//    - The current directory is /C:/... for the program (see getcwd below).
//    - Deleting a file that is still open only marks it "delete pending" and the
//      name cannot be created again (zcc: mkstemp(); unlink(); fopen(name, "w")).
//      So a file is first renamed to a unique name, then deleted; descriptors
//      still open on it keep working, as on POSIX.
if (typeof process !== 'undefined' && process.platform === 'win32') (function () {
  var fs = require('fs'), os = require('os'), path = require('path');
  var tmp = process.env.TMPDIR || os.tmpdir(), seq = 0;
  function map(p) {
    if (typeof p !== 'string') return p;
    var q = p.replace(/\\/g, '/');
    if (q === '/dev/null') return '\\\\.\\NUL';
    if (q === '/tmp') return tmp;
    if (q.slice(0, 5) === '/tmp/') return path.join(tmp, q.slice(5));
    if (/^\/[A-Za-z]:(\/|$)/.test(q)) return q.slice(1);   // getcwd() form, see below
    return p;
  }
  ['openSync', 'statSync', 'lstatSync', 'existsSync', 'accessSync', 'mkdirSync', 'rmdirSync',
   'readdirSync', 'readlinkSync', 'chmodSync', 'utimesSync', 'truncateSync', 'readFileSync',
   'writeFileSync', 'realpathSync'].forEach(function (f) {
    var orig = fs[f];
    if (orig) fs[f] = function (p) { var a = [].slice.call(arguments); a[0] = map(p); return orig.apply(fs, a); };
  });
  var renameSync = fs.renameSync, unlinkSync = fs.unlinkSync;
  fs.renameSync = function (a, b) { return renameSync.call(fs, map(a), map(b)); };
  var chdir = process.chdir;
  process.chdir = function (d) { return chdir.call(process, map(d)); };
  // getcwd() must start with '/' (musl returns ENOENT otherwise, and C++
  // std::filesystem::current_path() throws): C:\x\y is given as /C:/x/y.
  Module['preRun'] = Module['preRun'] || [];
  Module['preRun'].push(function () {
    if (typeof FS !== 'undefined') FS.cwd = function () { return '/' + process.cwd().replace(/\\/g, '/'); };
  });
  fs.unlinkSync = function (p) {
    p = map(p);
    var gone = p + '.' + process.pid + '-' + (++seq) + '.deleted';
    try { renameSync.call(fs, p, gone); } catch (e) { return unlinkSync.call(fs, p); }
    return unlinkSync.call(fs, gone);
  };
})();

Module['preRun'] = Module['preRun'] || [];
Module['preRun'].push(function () {
  if (typeof ENV !== 'undefined' && typeof process !== 'undefined') {
    for (var k in process.env) ENV[k] = process.env[k];
  }
});

globalThis.__z88dkSystem = function (cmdline) {
  var cp = require('child_process'), fs = require('fs'), path = require('path');
  var binDir = process.env.Z88DK_WASM_BIN || __dirname;
  var debug = !!process.env.Z88DK_WASM_DEBUG;
  if (debug) process.stderr.write('[system] ' + cmdline + '\n');

  // --- tokenise: words, operators (; && < > >> 2> 2>&1) --------------------
  var toks = [], i = 0, s = cmdline;
  // zcc names its tools by absolute path, unquoted: a folder with spaces would split it
  s = s.replace(/^\s*[^'"\s][^'"]*?[\\\/]((?:z88dk-[\w.+-]+|sccz80|zcc)(?:\.exe)?)(?=\s|$)/i, '$1');
  while (i < s.length) {
    var c = s[i];
    if (c === ' ' || c === '\t' || c === '\n') { i++; continue; }
    if (c === ';') { toks.push({ op: ';' }); i++; continue; }
    if (s.startsWith('&&', i)) { toks.push({ op: '&&' }); i += 2; continue; }
    if (s.startsWith('2>&1', i)) { toks.push({ op: '2>&1' }); i += 4; continue; }
    if (s.startsWith('2>', i)) { toks.push({ op: '2>' }); i += 2; continue; }
    if (s.startsWith('>>', i)) { toks.push({ op: '>>' }); i += 2; continue; }
    if (c === '>' || c === '<') { toks.push({ op: c }); i++; continue; }
    var w = '', any = false;
    while (i < s.length && ' \t\n;<>'.indexOf(s[i]) < 0 && !s.startsWith('&&', i)) {
      var d = s[i];
      if (d === "'") { var e = s.indexOf("'", i + 1); if (e < 0) e = s.length; w += s.slice(i + 1, e); i = e + 1; any = true; }
      else if (d === '"') {
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.indexOf(s[i + 1]) >= 0) { w += s[i + 1]; i += 2; }
          else { w += s[i]; i++; }
        }
        i++; any = true;
      }
      else if (d === '\\' && i + 1 < s.length) { w += s[i + 1]; i += 2; any = true; }
      else if (d === '2' && s.startsWith('2>', i) && w === '' && !any) break;
      else { w += d; i++; any = true; }
    }
    if (any) toks.push({ w: w });
  }

  // --- split into commands -----------------------------------------------
  var cmds = [], cur = { argv: [], in: null, out: null, append: false, err: null, errToOut: false, sep: null };
  for (var t = 0; t < toks.length; t++) {
    var k = toks[t];
    if (k.w !== undefined) { cur.argv.push(k.w); continue; }
    if (k.op === ';' || k.op === '&&') { cur.sep = k.op; cmds.push(cur); cur = { argv: [], in: null, out: null, append: false, err: null, errToOut: false, sep: null }; continue; }
    var target = toks[t + 1] && toks[t + 1].w;
    if (k.op === '<') { cur.in = target; t++; }
    else if (k.op === '>') { cur.out = target; cur.append = false; t++; }
    else if (k.op === '>>') { cur.out = target; cur.append = true; t++; }
    else if (k.op === '2>') { cur.err = target; t++; }
    else if (k.op === '2>&1') { cur.errToOut = true; }
  }
  cmds.push(cur);

  function isNull(f) { return f === '/dev/null' || f === 'nul' || f === 'NUL'; }
  function openFd(f, mode) { return isNull(f) ? 'ignore' : fs.openSync(f, mode); }

  function runOne(c) {
    if (!c.argv.length) return 0;
    var fds = [];
    var stdin = c.in ? openFd(c.in, 'r') : 'inherit';
    var stdout = c.out ? openFd(c.out, c.append ? 'a' : 'w') : 'inherit';
    var stderr = c.errToOut ? stdout : (c.err ? openFd(c.err, 'w') : 'inherit');
    [stdin, stdout, stderr].forEach(function (x) { if (typeof x === 'number' && fds.indexOf(x) < 0) fds.push(x); });
    try {
      var name = c.argv[0], base = path.basename(name).replace(/\.exe$/i, ''), args = c.argv.slice(1);
      var outFd = typeof stdout === 'number' ? stdout : (stdout === 'ignore' ? -1 : 1);
      function write(buf) { if (outFd >= 0) fs.writeSync(outFd, buf); }
      // builtins
      if (base === 'cat' || base === 'type') {
        if (!args.length && typeof stdin === 'number') { write(fs.readFileSync(stdin)); return 0; }
        args.forEach(function (f) { write(fs.readFileSync(f)); });
        return 0;
      }
      if (base === 'rm' || base === 'del') { args.filter(function (a) { return a[0] !== '-'; }).forEach(function (f) { try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) {} }); return 0; }
      if (base === 'cp' || base === 'copy') { var a = args.filter(function (x) { return x[0] !== '-'; }); fs.copyFileSync(a[0], a[1]); return 0; }
      if (base === 'mv' || base === 'move') { var b = args.filter(function (x) { return x[0] !== '-'; }); fs.renameSync(b[0], b[1]); return 0; }
      if (base === 'true') return 0;
      var js = path.join(binDir, base + '.js');
      var r;
      if (fs.existsSync(js)) r = cp.spawnSync(process.execPath, [js].concat(args), { stdio: [stdin, stdout, stderr], env: process.env });
      else r = cp.spawnSync(name, args, { stdio: [stdin, stdout, stderr], env: process.env });
      if (r.error) { process.stderr.write('[system] cannot run ' + name + ': ' + r.error.message + '\n'); return 127; }
      if (r.status === null) { process.stderr.write('[system] ' + base + ' killed by ' + r.signal + '\n'); return 128; }
      return r.status;
    } catch (e) {
      process.stderr.write('[system] ' + e.message + '\n');
      return 1;
    } finally {
      fds.forEach(function (fd) { try { fs.closeSync(fd); } catch (e) {} });
    }
  }

  var status = 0;
  for (var n = 0; n < cmds.length; n++) {
    if (n > 0 && cmds[n - 1].sep === '&&' && status !== 0) break;
    status = runOne(cmds[n]);
  }
  if (debug) process.stderr.write('[system] -> ' + status + '\n');
  return status;
};
