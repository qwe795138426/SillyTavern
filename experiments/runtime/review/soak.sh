#!/usr/bin/env bash
# Sustained synthetic runtime soak only. No real data, config, plugins or network.
set -euo pipefail
s=$(mktemp -d /tmp/st-soak-XXXXXXXX)
trap 'rm -rf -- "$s"' EXIT
mkdir -p "$s"/{home,temp}
ln -s "$PWD/node_modules" "$s/node_modules"
cp --parents package.json public/scripts/util/{background-effect-input,stream-completion,runtime-scheduler}.js \
    src/{util,express-common,constants,server-directory,middleware/validateFileName,endpoints/chats,background-{store,generation,effects,runtime,tasks,jobs}}.js \
    experiments/runtime/soak.test.mjs "$s"
cd "$s"
printf '{}\n' > config.yaml
export HOME="$s/home" TMPDIR="$s/temp"
node --expose-gc --test experiments/runtime/soak.test.mjs
