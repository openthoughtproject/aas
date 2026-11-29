#!/bin/sh
# Copies what the public repository holds into a new folder: every tracked file except the CI workflow (it reads
# the private fixture store; checks run locally) and the private documents, keeping the public ones, the notices
# and the development guide. Usage: scripts/export-public.sh <new folder>
set -eu
OUT=${1:?usage: scripts/export-public.sh <new folder>}
[ ! -e "$OUT" ] || { echo "export-public: $OUT exists; give a new folder" >&2; exit 2; }
cd "$(dirname "$0")/.."
LIST=$(mktemp)
trap 'rm -f "$LIST"' EXIT
{ git ls-files | grep -vE '^(\.github|docs)/'; git ls-files docs/public docs/notices docs/development.md; } > "$LIST"
mkdir -p "$OUT"
rsync -a --files-from="$LIST" ./ "$OUT/"
echo "export-public: $(wc -l < "$LIST" | tr -d ' ') files in $OUT"
