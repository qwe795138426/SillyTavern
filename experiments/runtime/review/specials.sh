#!/usr/bin/env bash
# Node-only specialized regressions in an isolated source copy.
# No real data, config, plugins with user data, or network.
set -euo pipefail
s=$(mktemp -d /tmp/st-specials-XXXXXXXX)
trap 'rm -rf -- "$s"' EXIT
mkdir -p "$s"/{home,temp,plugins/anima-rag}
ln -s "$PWD/node_modules" "$s/node_modules"
ln -s "$PWD/plugins/anima-rag/node_modules" "$s/plugins/anima-rag/node_modules"
tar --exclude=node_modules --exclude=.git -cf - \
    package.json server.js webpack.config.js tests src public default \
    data/default-user/extensions/advanced-preset plugins/anima-rag \
    experiments/runtime/jsonl | tar -xf - -C "$s"
cd "$s"
printf '{}\n' > config.yaml
export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_BWRAP=1 M6_RUST=0
node --test --test-concurrency=2 --test-timeout=120000 \
    tests/core-maintenance.test.mjs \
    tests/core-reliability.test.mjs \
    tests/long-chat-paths.test.mjs \
    tests/task-panel.test.mjs \
    tests/background-client.test.mjs \
    tests/background-generation.test.mjs \
    tests/background-recovery.test.mjs \
    tests/background-scheduling.test.mjs \
    tests/chat-version.test.mjs \
    tests/anima-api.test.mjs \
    experiments/runtime/jsonl/reader.test.mjs
