#!/bin/sh
# Offline CLI check (#177, #188): build, fetch the pinned CLI (digest-checked), then run the driver in a
# no-network container for each mode given (normal, stall, wrong-port, egress). Default: normal.
# Usage: offline-e2e.sh [--backend codex|claude] [mode...]
set -eu
backend=codex
if [ "${1-}" = --backend ]; then backend=${2:?missing backend}; shift 2; fi
case $backend in codex|claude) ;; *) echo "unknown backend: $backend" >&2; exit 2 ;; esac
repo=$(cd "$(dirname "$0")/.." && pwd)
pins=$repo/test/offline/pins.json
image=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).image)' "$pins")
sentinel=
work=$(mktemp -d)
trap 'rm -rf -- "$work"; [ -z "$sentinel" ] || rm -f -- "$sentinel"' 0
trap 'exit 1' HUP INT TERM
# A file only this run created, which the container must not see.
sentinel=$(mktemp "$HOME/.offline-e2e-sentinel.XXXXXX")
(cd "$repo" && npm run build --silent)
sh "$repo/scripts/offline-fetch.sh" "$pins" "$work/$backend" "$backend"
docker pull -q "$image" > /dev/null
[ $# -gt 0 ] || set -- normal
for mode in "$@"; do
  case $mode in normal) fault= ;; stall|wrong-port|egress) fault="--fault $mode" ;; *) echo "unknown mode: $mode" >&2; exit 2 ;; esac
  echo "== offline-e2e: $backend $mode"
  # seccomp and apparmor are relaxed only for Codex, so its bwrap can create its namespaces (#177 plan step 1).
  relax=
  [ "$backend" = codex ] && relax="--security-opt seccomp=unconfined --security-opt apparmor=unconfined"
  # shellcheck disable=SC2086
  docker run --rm --network none $relax \
    -v "$repo:/repo:ro" -v "$work/$backend:/$backend:ro" -v "$repo/test/offline/resolv.conf:/etc/resolv.conf:ro" \
    "$image" node /repo/scripts/offline-e2e.ts --sentinel "$sentinel" --backend "$backend" $fault
done
