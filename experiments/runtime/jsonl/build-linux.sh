#!/bin/sh
# Run inside the isolated jsonl source copy. No install hooks, downloads or registry updates.
set -eu
cargo build --offline --locked --release
cc -Wall -Werror -O3 -fPIC -shared -I"${NODE_INCLUDE:-/usr/include/node}" addon.c \
    target/release/librange_probe.a -Wl,--exclude-libs,ALL -lm -ldl -pthread -o range.node
cargo build --offline --locked --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/range_probe.wasm range.wasm
sha256sum range.node range.wasm
