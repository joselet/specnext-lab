#!/usr/bin/env bash
# ci/run.sh TITLE COMMAND...
# Runs COMMAND, keeping its output. On failure, the last part of the output is
# published as a GitHub annotation, which the API serves without a token
# (repos/{owner}/{repo}/check-runs/{id}/annotations), so failures can be read
# from the lab machine.
title="$1"; shift
log=$(mktemp)
"$@" 2>&1 | tee "$log"
rc=${PIPESTATUS[0]}
if [ "$rc" -ne 0 ]; then
  # error lines first, then the end of the log; GitHub truncates long annotations
  summary=$( { grep -E -i "error|undefined|\*\*\*|cannot|not found|no such" "$log" | grep -v -i "warning" | grep -v -E "^(cc|gcc|g\+\+|c\+\+|emcc|em\+\+|clang) " | tail -n 25 | cut -c1-300;
               echo "----- end of log -----"; grep -v '^\s*$' "$log" | tail -n 12 | cut -c1-300; } | tail -c 3800)
  msg=$(printf '%s\n' "$summary" | sed -e 's/%/%25/g' -e 's/\r//g' | awk '{printf "%s%%0A", $0}')
  echo "::error title=${title} (exit ${rc})::${msg}"
fi
rm -f "$log"
exit "$rc"
