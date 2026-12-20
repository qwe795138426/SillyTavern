#!/usr/bin/env bash
# From the repository root. Only copy selected code into a new private workspace.
set -euo pipefail
s=$(mktemp -d /tmp/st-m7-matrix-XXXXXXXX)
mkdir -p "$s"/{home,temp,upstream}
ln -s "$PWD/node_modules" "$s/node_modules"
git archive be16bf95873e6c803606454ec9d2037d3746f9a6 package.json public/script.js \
  src/{util,express-common,constants,server-directory,middleware/validateFileName,endpoints/chats}.js | tar xf - -C "$s/upstream"
cp --parents package.json public/script.js public/scripts/util/{chat-delta,background-effect-input,stream-completion,runtime-scheduler}.js \
  src/{util,express-common,constants,server-directory,middleware/validateFileName,endpoints/chats,background-{store,generation,effects,runtime,tasks,jobs}}.js \
  experiments/runtime/review/compat.mjs "$s"
cd "$s"
printf '{}\n' > config.yaml
export HOME="$s/home" TMPDIR="$s/temp"
node --test --test-timeout=15000 experiments/runtime/review/compat.mjs
