#!/usr/bin/env bash
# Exercise the additive API against the staging host without replacing its provider APIs.
set -euo pipefail
s=$(mktemp -d /tmp/st-m7-services-XXXXXXXX)
mkdir -p "$s"/{home,tmp,baseline}
ln -s "$PWD/node_modules" "$s/node_modules"
p=public/scripts/extensions/third-party
a=data/default-user/extensions/advanced-preset
r=$PWD/experiments/runtime/review
git archive be16bf95873e6c803606454ec9d2037d3746f9a6 package.json public/lib/{eventemitter,jquery-3.5.1.min}.js \
    public/scripts/{events,utils,extensions,st-context}.js | tar xf - -C "$s"
cp --parents public/scripts/util/runtime-bus.js public/scripts/extension-services.js experiments/runtime/{services*.mjs,service-fixtures.mjs} \
    "$p"/JS-Slash-Runner/{manifest.json,src/function/generate/{generateRaw,responseGenerator}.ts} \
    "$p"/ST-Prompt-Template/{manifest.json,src/modules/handler.ts} \
    "$a"/{manifest.json,src/index.ts,src/core/{assembler,context,fetch-gate}.ts} "$s"
cd "$s"
export HOME="$s/home" TMPDIR="$s/tmp" ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_RUNTIME_M2=1
printf '{}\n' > config.yaml
cp --parents public/scripts/{extensions,st-context}.js baseline
git apply "$r/services.patch"
node --test --test-timeout=45000 experiments/runtime/services*.test.mjs
git apply -R "$r/services.patch"
for file in public/scripts/{extensions,st-context}.js; do cmp "baseline/$file" "$file"; done
