#!/bin/sh
set -eu

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
compiler=${SCRIPTC:-scriptc}
output=${1:-"$source_dir/.build/agent-hooks"}
install_dest=""

if [ "${1:-}" = "--install" ]; then
  install_dest=${2:-"$HOME/.local/bin/agent-hooks"}
  output="$source_dir/.build/agent-hooks"
fi

mkdir -p "$(dirname -- "$output")"

"$compiler" coverage "$source_dir/src/main.ts" --fail-on=blockers --node-islands=off
"$compiler" build "$source_dir/src/main.ts" --node-islands=off -o "$output"
chmod 755 "$output"

if [ -n "$install_dest" ]; then
  install_dir=$(dirname -- "$install_dest")
  mkdir -p "$install_dir"
  tmp_dest="$install_dir/.agent-hooks.tmp.$$"
  cp -p "$output" "$tmp_dest"
  mv -f "$tmp_dest" "$install_dest"
  printf 'Installed atomically: %s\n' "$install_dest"
fi
