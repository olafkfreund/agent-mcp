#!/bin/sh
set -eu

pins=$1
dest=${2:?missing destination}
backend=${3:-codex}
case "$backend" in codex|claude) ;; *) echo "unknown backend: $backend" >&2; exit 2 ;; esac
field() {
    node -e 'const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
        process.stdout.write(p[process.argv[2]][process.argv[3]])' -- "$pins" "$backend" "$1"
}
binary=$(field binary)
case "/$binary/" in *'/../'*|*'//'*|*'/./'*) exit 1 ;; esac
rm -f -- "$dest/$binary"
url=$(field url)
digest=$(field sha256)
case "$digest" in *[!0-9a-f]*) exit 1 ;; esac
[ "${#digest}" -eq 64 ]

archive=$(mktemp)
trap 'rm -f -- "$archive"' 0
trap 'rm -f -- "$dest/$binary"; exit 1' HUP INT TERM
curl -fsSL -o "$archive" -- "$url"
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
mkdir -p -- "$dest"
if ! tar -xzf "$archive" -C "$dest" || [ ! -f "$dest/$binary" ]; then
    rm -f -- "$dest/$binary"
    exit 1
fi
