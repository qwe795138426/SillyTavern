#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d /tmp/st-bm25-XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work"/{home,temp,rag/node_modules,rag/tests}
cp plugins/anima-rag/tests/dictionary_reindex.test.js "$work/rag/tests/"
cp experiments/runtime/bm25/{*.mjs,select.rs} "$work"
cp plugins/anima-rag/{bm25_engine,dictionary_reindex,ignore_filter,memory_store,lazy_vectra}.js "$work/rag"
cp -R plugins/anima-rag/node_modules/{minisearch,jieba-wasm} "$work/rag/node_modules"
compiler=${RUSTC:-$(command -v rustc || true)}
cd "$work"
clean=(env -i HOME="$work/home" PATH=/usr/bin:/bin TMPDIR="$work/temp" ANIMA_BM25_ROOT="$work/index")
if [[ ${1:-} != --js ]]; then
    "${clean[@]}" "${compiler:?Set RUSTC to an absolute rustc path or use --js}" --version
    "${clean[@]}" "$compiler" --edition=2021 --crate-type=cdylib --target wasm32-unknown-unknown \
        -C opt-level=3 -C panic=abort -C strip=symbols select.rs -o select.wasm
fi
"${clean[@]}" node --test check.mjs rag/tests/dictionary_reindex.test.js
"${clean[@]}" timeout 180s node bench.mjs "$@"
