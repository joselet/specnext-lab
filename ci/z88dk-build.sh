#!/usr/bin/env bash
# ci/z88dk-build.sh native|wasm|package|check  (run from the repository root)
set -euxo pipefail
W="$GITHUB_WORKSPACE"
TOOLS="bin/zcc bin/z88dk-ucpp bin/z88dk-sccz80 bin/z88dk-copt bin/z88dk-z80asm bin/z88dk-appmake bin/z88dk-zpragma"

case "$1" in
native)
  cd "$W/native"
  make -j"$(nproc)" $TOOLS
  ls -la bin
  ;;

wasm)
  cd "$W/wasm"
  make src/config.h
  cp "$W/z88dk-wasm/ti8xk_stub.c" src/appmake/ti8xk.c   # no GMP under Emscripten
  sed -i 's/^LDFLAGS *+= *-lgmp/# LDFLAGS += -lgmp (specnext-lab: no GMP)/' src/appmake/Makefile
  export EMCC_CFLAGS="-sNODERAWFS=1 -sENVIRONMENT=node -sEXIT_RUNTIME=1 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=4MB --pre-js $W/z88dk-wasm/prejs.js -Wno-unused-command-line-argument"
  # only the executables: z80asm's library build runs z80asm itself, which a .js cannot do
  # (the library comes from the official distribution, like the rest of lib/)
  for pair in appmake:z88dk-appmake copt:z88dk-copt ucpp:z88dk-ucpp sccz80:sccz80 \
              z80asm:z88dk-z80asm zpragma:z88dk-zpragma; do
    d=${pair%%:*}; t=${pair##*:}
    echo "=== $(date +%T) building $t in src/$d"; free -m | head -2
    if [ "$d" = z80asm ]; then
      # clang at -O3 with debug info on z80asm's huge generated sources exhausts the runner's
      # memory (the step gets killed): -O1, no debug info, one file at a time.
      # CROSS=1 also drops -rdynamic and the library build.
      ( set +x; while sleep 20; do echo "--- $(date +%T) $(free -m | awk '/Mem/{print $3" MB used"}') $(ps -eo rss,args --sort=-rss | sed -n 2p | awk '{printf "%d MB ", $1/1024; for(i=2;i<=NF;i++) if($i=="-o"||$i=="-c") printf "%s %s ", $i, $(i+1)}')"; done ) &
      mon=$!
      # z80asm's C++ code throws exceptions in normal use: Emscripten aborts on any throw
      # unless exception catching is compiled in (and linked: EMCC_CFLAGS covers both).
      EMCC_CFLAGS="$EMCC_CFLAGS -fwasm-exceptions" \
      emmake make -C "src/$d" -j1 CC=emcc CXX=em++ CROSS=1 \
        COMMON_FLAGS="-MMD -Wall -O1 -I. -Isrc -I../common" "$t"
      kill $mon
      # -O0 (forced by z80asm's Makefile for parse1.c) gives the parser function one wasm
      # local per temporary: more than V8's limit of 50000. Binaryen merges them.
      for w in $(find "src/$d" -name '*.wasm' -newer src/config.h); do
        ls -la "$w"
        "$(dirname "$(command -v emcc)")/../bin/wasm-opt" --coalesce-locals --reorder-locals -o "$w.opt" "$w"
        mv "$w.opt" "$w"
        ls -la "$w"
      done
      js=$(find "src/$d" -type f -name "$t" ! -name '*.*' | head -1)
      # it must load (wasm limits) and assemble (exceptions)
      printf ' ld a,1\n ret\n' > /tmp/z80asm-test.asm
      node "$js" -mz80n /tmp/z80asm-test.asm || echo "::warning title=z80asm smoke test::z80asm.js failed (exit $?)"
      ls -la /tmp/z80asm-test.o || true
    else
      emmake make -C "src/$d" -j2 CC=emcc CXX=em++ "$t"
    fi
  done
  emmake make -C src/zcc -j2 CC=emcc CXX=em++ zcc.o
  emmake make -C src/copt -j"$(nproc)" CC=emcc CXX=em++ regex/regcomp.o regex/regerror.o regex/regexec.o regex/regfree.o || true
  emmake make -C src/common -j"$(nproc)" CC=emcc CXX=em++ dirname.o option.o || true
  # zcc linked with our system()
  mkdir -p bin
  emcc -O2 -o bin/zcc src/zcc/zcc.o src/copt/regex/regcomp.o src/copt/regex/regerror.o \
    src/copt/regex/regexec.o src/copt/regex/regfree.o src/common/dirname.o src/common/option.o \
    "$W/z88dk-wasm/system.c"
  find src bin -name '*.wasm' -newer src/config.h
  ;;

package)
  P="$W/out/z88dk-wasm"
  rm -rf "$P"; mkdir -p "$P/bin"
  for t in $TOOLS; do
    n=$(basename "$t")
    if [ -f "$W/wasm/bin/$n" ]; then js="$W/wasm/bin/$n"
    else js=$(find "$W/wasm/src" -type f \( -name "$n" -o -name "${n#z88dk-}" \) ! -name '*.*' | head -1); fi
    test -f "$js" || { echo "missing $n"; exit 1; }
    # the .wasm the JS loads (its name can differ from the installed tool's)
    wname=$(grep -o '[A-Za-z0-9_.+-]*\.wasm' "$js" | head -1)
    w="$(dirname "$js")/$wname"
    test -f "$w" || { echo "missing $wname for $n"; exit 1; }
    echo "$n.js -> $wname"
    cp "$js" "$P/bin/$n.js"
    cp "$w" "$P/bin/$wname"
  done
  ROOT=$(dirname "$(dirname "$(find "$W/win" -maxdepth 4 -type d -path '*/lib/config' | head -1)")")
  cp -r "$ROOT/lib" "$P/lib"
  cp -r "$ROOT/include" "$P/include"
  # the Windows distribution's configs spell paths with backslashes
  sed -i 's#\\#/#g' "$P"/lib/config/*.cfg
  grep -h "^INCLUDE\|isystem" "$P/lib/config/zxn.cfg" | head -3 || true
  cp "$W"/native/LICENSE* "$P/" 2>/dev/null || true
  du -sh "$P" "$P"/*
  ;;

check)
  P="$W/out/z88dk-wasm"
  cd "$W"
  rm -rf t1 t2 tmp; mkdir -p t1 t2 tmp
  cp tests/hola.c t1/; cp tests/hola.c t2/
  (cd t1 && ZCCCFG="$P/lib/config" PATH="$W/native/bin:$PATH" zcc +zxn -subtype=nex -clib=classic -create-app -o hola hola.c -v)
  (cd t2 && ZCCCFG="$(realpath --relative-to=. "$P/lib/config")" TMPDIR=../tmp Z88DK_WASM_DEBUG=1 \
     node "$P/bin/zcc.js" +zxn -subtype=nex -clib=classic -create-app -o hola hola.c -v)
  ls -la t1 t2
  cmp t1/hola.nex t2/hola.nex
  echo "IDENTICAL"
  ;;
esac
