#!/usr/bin/env bash
# ci/run.sh TITLE COMMAND...
# Runs COMMAND, keeping its output. On failure (or when the step is killed),
# a summary of the output is published as a GitHub annotation: annotations are
# shown on the public run page, so failures can be read from the lab machine
# without a token (lab/ci-estado.mjs).
title="$1"; shift
log=$(mktemp)

annotate() {
  local rc="$1"
  # error lines first, then the end of the log; GitHub truncates long annotations
  local summary msg
  summary=$( { grep -E -i "error|undefined|\*\*\*|cannot|not found|no such|killed|memory" "$log" | grep -v -i "warning" \
                 | grep -v -E "^(cc|gcc|g\+\+|c\+\+|emcc|em\+\+|clang) " | tail -n 25 | cut -c1-300;
               echo "----- end of log -----"; grep -v '^\s*$' "$log" | tail -n 15 | cut -c1-300; } | tail -c 3800)
  msg=$(printf '%s\n' "$summary" | sed -e 's/%/%25/g' -e 's/\r//g' | awk '{printf "%s%%0A", $0}')
  echo "::error title=${title} (exit ${rc})::${msg}"
}

trap 'annotate 143; rm -f "$log"; exit 143' TERM INT

"$@" > >(tee "$log") 2>&1 &
child=$!
wait "$child"
rc=$?
sleep 1   # let tee flush
if [ "$rc" -ne 0 ]; then annotate "$rc"; fi
rm -f "$log"
exit "$rc"
