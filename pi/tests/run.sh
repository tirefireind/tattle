#!/usr/bin/env bash
# Run tattle's node:test suites under the pinned Node passed as an rlocation path.
set -uo pipefail
# --- begin runfiles.bash initialization v3 ---
set +e
f=bazel_tools/tools/bash/runfiles/runfiles.bash
# shellcheck disable=SC1090
source "${RUNFILES_DIR:-/dev/null}/$f" 2>/dev/null ||
  source "$(grep -sm1 "^$f " "${RUNFILES_MANIFEST_FILE:-/dev/null}" | cut -f2- -d' ')" 2>/dev/null ||
  source "$0.runfiles/$f" 2>/dev/null ||
  source "$(grep -sm1 "^$f " "$0.runfiles_manifest" | cut -f2- -d' ')" 2>/dev/null ||
  source "$(grep -sm1 "^$f " "$0.exe.runfiles_manifest" | cut -f2- -d' ')" 2>/dev/null ||
  {
    echo >&2 "ERROR: cannot find $f"
    exit 1
  }
set -e
# --- end runfiles.bash initialization v3 ---

node="$(rlocation "$1")"
[[ -x "${node}" ]] || {
  echo "FAIL: node not found via rlocation: $1" >&2
  exit 1
}
pkg="$(dirname "$(rlocation _main/projects/tattle/pi/package.json)")"
cd "${pkg}"
shopt -s nullglob
suites=(tests/*.test.ts)
# An empty glob would make `node --test` pass having run nothing.
((${#suites[@]} > 0)) || {
  echo "FAIL: no test suites under ${pkg}/tests" >&2
  exit 1
}
exec "${node}" --test --test-reporter=spec "${suites[@]}"
