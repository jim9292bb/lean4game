#!/usr/bin/env bash
# region-codec.c -> client/public/region-codec.wasm, with clang and wasm-ld (18 or later).
set -euo pipefail
cd "$(dirname "$0")"
OUT="${1:-../../client/public/region-codec.wasm}"
clang --target=wasm32 -std=gnu11 -O3 -Wall -Wextra -Wno-unused-function \
  -msimd128 -mbulk-memory -matomics -nostdlib -ffreestanding -fno-builtin-memset \
  -Wl,--no-entry -Wl,--import-memory -Wl,--shared-memory -Wl,--max-memory=4294967296 \
  -Wl,--export=__stack_pointer -Wl,--export=__heap_base -Wl,-z,stack-size=65536 -Wl,--strip-all \
  -o "$OUT" region-codec.c
chmod 644 "$OUT"
# What the committed module was built from (scripts/region-codec.test.mjs checks it).
[ $# -gt 0 ] || (cat region-codec.c; echo; cat "$OUT") | sha256sum | cut -c1-64 > built.sha256
