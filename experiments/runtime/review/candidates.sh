#!/usr/bin/env bash
# No changes to a Git worktree. All patches apply to selected archived files only.
set -euo pipefail
r=$PWD/experiments/runtime/review
a=public/scripts/extensions/third-party/Anima-Memory-System
s=$(mktemp -d /tmp/st-m7-review-XXXXXXXX)
mkdir -p "$s"/{st,anima,home,tmp,rag/plugins/anima-rag}
export HOME="$s/home" TMPDIR="$s/tmp" GIT_CONFIG_NOSYSTEM=1
for item in st anima rag; do ln -s "$PWD/node_modules" "$s/$item/node_modules"; done
links=$PWD/plugins/anima-rag/node_modules
ln -s "$links" "$s/rag/plugins/anima-rag/node_modules"
git archive be16bf95873e6c803606454ec9d2037d3746f9a6 package.json public/scripts/{tokenizers,utils}.js | tar xf - -C "$s/st"
git -C "$a" archive d92dfc4dc741386962091ac149a7ed4b4b04e95d scripts/{status_zod,utils}.js lib/zod.min.js | tar xf - -C "$s/anima"
git -C plugins/anima-rag archive 4ee45d16f3a40a65903cde9d75cbdb79d9e6ae48 package.json index.js bm25_engine.js dictionary_reindex.js ignore_filter.js | tar xf - -C "$s/rag/plugins/anima-rag"
cp "$r/tokenizers.mjs" "$s/st/tokenizers.test.mjs"
cp "$r/status.mjs" "$s/anima/status.test.mjs"
cp "$r/proxy.mjs" "$s/rag/proxy.test.mjs"
printf '{}\n' > "$s/rag/config.yaml"
printf '%s\n' 'export const getContext = () => SillyTavern.getContext();' \
    'export const getStatusSettings = () => ({ zod_settings: {mode:"ui", rules:["hp", "_user.hp"].map(path => ({path, type:"number", max:100}))} });' > "$s/anima/scripts/status_logic.js"
# Pre-fix runs must report the expected number of failures. Setup failures abort the review.
expect_failures() {
    local expected=$1 file=$2
    if node --test --test-timeout=5000 --test-reporter=tap "$file" > "$s/baseline.tap"; then return 1; fi
    grep -E '^# (pass|fail|\{)|^not ok|^ok |^  (error|message):' "$s/baseline.tap"
    grep -qx "# fail $expected" "$s/baseline.tap"
}
(
    cd "$s/st"
    expect_failures 2 tokenizers.test.mjs
    git apply "$r/tokenizers.patch"
    node --test tokenizers.test.mjs
    git apply -R "$r/tokenizers.patch"
    expect_failures 2 tokenizers.test.mjs
)
# #5 is a distinct prerequisite. Check the root-field patch against main alone as well.
git -C "$a" diff d92dfc4dc741386962091ac149a7ed4b4b04e95d b6374785b1bacf2da3d0eeb3098d3e4a3433dd18 -- scripts/status_zod.js > "$s/alias.patch"
(
    cd "$s/anima"
    expect_failures 2 status.test.mjs
    git -c core.whitespace=cr-at-eol apply "$r/root-fields.patch"
    expect_failures 1 status.test.mjs
    git -c core.whitespace=cr-at-eol apply "$s/alias.patch"
    node --test status.test.mjs
    git -c core.whitespace=cr-at-eol apply -R "$r/root-fields.patch"
    expect_failures 2 status.test.mjs
)
(cd "$s/rag" && node --test --test-timeout=10000 proxy.test.mjs)
