#!/bin/sh
set -eu

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
compiler=${SCRIPTC:-scriptc}
output=${1:-"$source_dir/ask-client"}

"$compiler" coverage "$source_dir/ask-client.ts" --fail-on=blockers --node-islands=off
"$compiler" build "$source_dir/ask-client.ts" --node-islands=off -o "$output"
