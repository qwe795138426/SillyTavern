#!/usr/bin/env bash
# Use only local source/dependencies in a fresh filesystem and network namespace.
set -euo pipefail
root=$PWD
sandbox=$(mktemp -d /tmp/st-management-XXXXXXXX)
trap 'rm -rf -- "$sandbox"' EXIT
app=$sandbox/app
mkdir -p "$sandbox"/{home,tmp,app/baseline/public/scripts}
a=public/scripts/extensions/third-party/Anima-Memory-System
p=public/scripts/extensions/third-party
for file in public/scripts/{extensions,st-context}.js; do
    git show b51bb5c568488fff5201bad79ac3954ba901c6a8:"$file" > "$app/baseline/$file"
done
cp --parents package.json \
    src/{background-{store,effects,generation,jobs,runtime,tasks},character-card-parser,constants,express-common,git/client,jimp,middleware/validateFileName,server-directory,users,util,endpoints/{chats,content-manager,extensions,secrets,users-public}}.js \
    public/{script.js,index.html,css/popup.css,lib/{eventemitter,jquery-3.5.1.min}.js} \
    public/scripts/{extensions,st-context,events,utils,extension-services,background-generation,task-panel,util/{runtime-bus,background-polling,runtime-scheduler,background-effect-input,stream-completion,chat-delta}}.js \
    "$a"/{manifest.json,index.js,config/*.js,scripts/*.js,lib/*.js,tests/status-*.mjs} plugins/anima-rag/{*.js,package.json} \
    "$p"/JS-Slash-Runner/{manifest.json,src/function/generate/{generateRaw,responseGenerator}.ts} \
    "$p"/ST-Prompt-Template/{manifest.json,src/modules/handler.ts} \
    data/default-user/extensions/advanced-preset/{manifest.json,src/index.ts,src/core/{assembler,context,fetch-gate}.ts} \
    experiments/runtime/{permission*,anima-*.mjs,service*.mjs,scheduler.test.mjs} "$app"
printf '{}\n' > "$app/config.yaml"
soak=0
args=(--test-concurrency=3 --test-timeout=35000)
if [[ ${1:-} == --soak ]]; then
    soak=1
    args=(--test-timeout=210000 '--test-name-pattern=Chrome soak')
    set -- experiments/runtime/anima-browser.test.mjs
elif [[ $# == 0 ]]; then
    set -- experiments/runtime/{permission,permission-browser,anima-*,services*,scheduler}.test.mjs "$a"/tests/status-*.test.mjs
fi
env -i HOME=/work/home TMPDIR=/work/tmp PATH=/usr/bin:/bin LANG=C.UTF-8 ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_RUNTIME_M5=1 ST_RUNTIME_M2=1 ST_RUNTIME_SOAK="$soak" \
    bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --ro-bind /opt/google/chrome /opt/google/chrome --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/hosts /etc/hosts \
    --proc /proc --dev /dev --tmpfs /tmp --bind "$sandbox" /work --ro-bind "$root/node_modules" /work/app/node_modules \
    --ro-bind "$root/plugins/anima-rag/node_modules" /work/app/plugins/anima-rag/node_modules \
    --chdir /work/app node --test "${args[@]}" "$@"
