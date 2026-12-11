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
  msg=$(grep -v '^\s*$' "$log" | tail -c 6000 | sed -e 's/%/%25/g' -e 's/\r//g' | awk '{printf "%s%%0A", $0}')
  echo "::error title=${title} (exit ${rc})::${msg}"
fi
rm -f "$log"
exit "$rc"
