#!/usr/bin/env bash
# Usage: run-annotated.sh "<title>" <command...>
# Runs the command and prints its output. On failure, also emits a GitHub
# `::error` annotation with the last 80 lines and exits with the command's status.
set -uo pipefail

title=$1
shift

out=$("$@" 2>&1)
code=$?
printf '%s\n' "$out"
if [ "$code" -ne 0 ]; then
  msg=$(printf '%s\n' "$out" | tail -n 80)
  msg="${msg//'%'/'%25'}"
  msg="${msg//$'\r'/'%0D'}"
  msg="${msg//$'\n'/'%0A'}"
  printf '::error title=%s::%s\n' "$title" "$msg"
fi
exit "$code"
