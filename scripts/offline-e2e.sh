#!/bin/sh
# Offline Codex check (#177): build, fetch the pinned Codex (digest-checked), then run the driver in a
# no-network container for each mode given (normal, stall, wrong-port, egress). Default: normal.
set -eu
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
sh "$repo/scripts/offline-fetch.sh" "$pins" "$work/codex"
docker pull -q "$image" > /dev/null
[ $# -gt 0 ] || set -- normal
for mode in "$@"; do
  case $mode in normal) fault= ;; stall|wrong-port|egress) fault="--fault $mode" ;; *) echo "unknown mode: $mode" >&2; exit 2 ;; esac
  echo "== offline-e2e: $mode"
  # seccomp and apparmor are relaxed so Codex's bwrap can create its namespaces (#177 plan step 1).
  # shellcheck disable=SC2086
  docker run --rm --network none --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
    -v "$repo:/repo:ro" -v "$work/codex:/codex:ro" -v "$repo/test/offline/resolv.conf:/etc/resolv.conf:ro" \
    "$image" node /repo/scripts/offline-e2e.ts --sentinel "$sentinel" $fault
done
