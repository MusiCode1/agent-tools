#!/bin/sh
set -eu

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
compiler=${BUN:-bun}
output=${1:-"$source_dir/ask-web"}
exec "$compiler" build --compile --aot --trim "$source_dir/main.ts" --outfile "$output"
