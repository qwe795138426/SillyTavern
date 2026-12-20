#!/usr/bin/env bash
# Independent upstream candidate validation only.
# Uses a pinned public staging archive, a fresh temporary directory and no network,
# real data, configuration, plugins or repository branch changes.
set -euo pipefail
root=$PWD
r=$root/experiments/runtime/review
upstream=12e58a3fd5f579641bcdbfd78e8de0c3cf07cee0
s=$(mktemp -d /tmp/st-upstream-candidates-XXXXXXXX)
trap 'rm -rf -- "$s"' EXIT
mkdir -p "$s"/{home,temp}
ln -s "$root/node_modules" "$s/node_modules"
git archive "$upstream" public/lib/eventemitter.js public/scripts/extensions/translate/index.js | tar -x -C "$s"
cp "$r/eventemitter.mjs" "$r/translate.mjs" "$r/eventemitter.patch" "$r/translate.patch" "$s"
cd "$s"
export HOME="$s/home" TMPDIR="$s/temp"

expect_failures() {
    local expected=$1 file=$2
    if node --test --test-timeout=5000 --test-reporter=tap "$file" > "$s/baseline.tap"; then return 1; fi
    grep -E '^# (tests|pass|fail)|^not ok|^ok ' "$s/baseline.tap"
    grep -qx "# fail $expected" "$s/baseline.tap"
}

echo "== eventemitter baseline =="
expect_failures 3 eventemitter.mjs
git apply "$r/eventemitter.patch"
echo "== eventemitter patched =="
node --test --test-timeout=5000 eventemitter.mjs
git apply -R "$r/eventemitter.patch"
echo "== eventemitter reverted =="
expect_failures 3 eventemitter.mjs

echo "== translate baseline =="
expect_failures 3 translate.mjs
git apply "$r/translate.patch"
echo "== translate patched =="
node --test --test-timeout=5000 translate.mjs
git apply -R "$r/translate.patch"
echo "== translate reverted =="
expect_failures 3 translate.mjs
