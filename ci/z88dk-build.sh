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
  export EMCC_CFLAGS="-sNODERAWFS=1 -sENVIRONMENT=node -sEXIT_RUNTIME=1 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=4MB --pre-js $W/z88dk-wasm/prejs.js -Wno-unused-command-line-argument"
  emmake make -j"$(nproc)" CC=emcc CXX=em++ $TOOLS
  # zcc again, linked with our system()
  emcc -O2 -o bin/zcc src/zcc/zcc.o src/copt/regex/regcomp.o src/copt/regex/regerror.o \
    src/copt/regex/regexec.o src/copt/regex/regfree.o src/common/dirname.o src/common/option.o \
    "$W/z88dk-wasm/system.c"
  ls -la bin
  ;;

package)
  P="$W/out/z88dk-wasm"
  rm -rf "$P"; mkdir -p "$P/bin"
  for t in $TOOLS; do
    n=$(basename "$t")
    js="$W/wasm/bin/$n"
    test -f "$js" || { echo "missing $js"; exit 1; }
    # the .wasm the JS loads (its name can differ from the installed tool's)
    wname=$(grep -o '[A-Za-z0-9_.+-]*\.wasm' "$js" | head -1)
    if [ -f "$W/wasm/bin/$wname" ]; then w="$W/wasm/bin/$wname"; else w=$(find "$W/wasm/src" -name "$wname" | head -1); fi
    test -f "$w" || { echo "missing $wname for $n"; exit 1; }
    echo "$n.js -> $wname"
    cp "$js" "$P/bin/$n.js"
    cp "$w" "$P/bin/$wname"
  done
  ROOT=$(dirname "$(find "$W/win" -maxdepth 3 -type d -name lib -path '*/lib' | head -1)")
  cp -r "$ROOT/lib" "$P/lib"
  cp -r "$ROOT/include" "$P/include"
  cp "$W"/native/LICENSE* "$P/" 2>/dev/null || true
  du -sh "$P" "$P"/*
  ;;

check)
  P="$W/out/z88dk-wasm"
  cd "$W"
  rm -rf t1 t2 tmp; mkdir -p t1 t2 tmp
  cp tests/hola.c t1/; cp tests/hola.c t2/
  (cd t1 && ZCCCFG="$P/lib/config" PATH="$W/native/bin:$PATH" zcc +zxn -subtype=nex -create-app -o hola hola.c -v)
  (cd t2 && ZCCCFG="$(realpath --relative-to=. "$P/lib/config")" TMPDIR=../tmp Z88DK_WASM_DEBUG=1 \
     node "$P/bin/zcc.js" +zxn -subtype=nex -create-app -o hola hola.c -v)
  ls -la t1 t2
  cmp t1/hola.nex t2/hola.nex
  echo "IDENTICAL"
  ;;
esac
