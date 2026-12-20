#!/usr/bin/env bash
# Local persistence/concurrency regression only. No real data, config or network.
set -euo pipefail
s=$(mktemp -d /tmp/st-persistence-XXXXXXXX)
trap 'rm -rf -- "$s"' EXIT
mkdir -p "$s"/{home,temp}
ln -s "$PWD/node_modules" "$s/node_modules"
cp --parents package.json public/scripts/util/{background-effect-input,stream-completion}.js \
    src/{util,express-common,constants,server-directory,middleware/validateFileName,endpoints/chats,background-{store,generation,effects,runtime,tasks,jobs}}.js \
    tests/fixtures/persistence-child.mjs experiments/runtime/persistence.test.mjs "$s"
cd "$s"
printf '{}\n' > config.yaml
export HOME="$s/home" TMPDIR="$s/temp"
node --test --test-timeout=35000 experiments/runtime/persistence.test.mjs
