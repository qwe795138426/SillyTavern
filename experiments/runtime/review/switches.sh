#!/usr/bin/env bash
# Local switch regressions only. No user data, installed settings or external services.
set -euo pipefail
s=$(mktemp -d /tmp/st-m7-switches-XXXXXXXX)
a=public/scripts/extensions/third-party/Anima-Memory-System
mkdir -p "$s"/{home,temp,plugins/anima-rag}
ln -s "$PWD/node_modules" "$s/node_modules"
ln -s "$PWD/plugins/anima-rag/node_modules" "$s/plugins/anima-rag/node_modules"
cp --parents package.json \
    src/{background-{store,effects,generation,jobs,runtime,tasks},character-card-parser,constants,express-common,git/client,jimp,middleware/validateFileName,server-directory,users,util,endpoints/{chats,content-manager,extensions,secrets,users-public}}.js \
    public/{script.js,index.html,css/popup.css,lib/{eventemitter,jquery-3.5.1.min}.js} \
    public/scripts/{extension-services,background-generation,task-panel,util/{runtime-bus,background-polling,runtime-scheduler,background-effect-input,stream-completion,background-events,chat-delta}}.js \
    "$a"/{index.js,config/*.js,scripts/*.js,lib/*.js} plugins/anima-rag/{*.js,package.json} \
    experiments/runtime/{token-scope*,tabs.test.mjs,permission*,anima-*.mjs,runtime-*.mjs,scheduler.test.mjs,jsonl/{reader,reader.test,fixture,worker,accelerators}.mjs} \
    tests/fixtures/background-service.mjs "$s"
cd "$s"
printf '{}\n' > config.yaml
export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_M5=1 ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_RUNTIME_BWRAP=1 M6_RUST=0
node --test --test-concurrency=3 --test-timeout=65000 experiments/runtime/{token-scope,tabs,permission*,anima-*,runtime-*,scheduler,jsonl/reader}.test.mjs
