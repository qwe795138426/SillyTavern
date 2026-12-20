#!/usr/bin/env bash
# Run from the project root. No production data, configuration, plugins or network.
set -euo pipefail
root=$PWD
sandbox=$(mktemp -d /tmp/st-generation-XXXXXXXX)
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p "$sandbox"/{home,tmp,app}
app=$sandbox/app
git archive HEAD default/config.yaml default/content/{index.json,settings.json,errors,presets,user-default.png,user.css} | tar -x -C "$app"
git ls-files -z -- public ':!public/scripts/extensions/third-party' | xargs -0 cp --parents -t "$app"
cp --parents package.json server.js webpack.config.js src/*.js src/{git,middleware,endpoints,validator,png,vectors}/*.js \
    src/endpoints/backends/*.js public/scripts/{background-generation,task-panel,extension-services,util/{runtime-bus,background-polling,background-effect-input,background-events,chat-delta,generation-guard,stream-completion,runtime-scheduler,text-completion-models}}.js \
    experiments/runtime/generation-{browser,routes}.mjs "$app"
mkdir -p "$app/public/scripts/extensions/third-party" "$app/default/scaffold" "$app/plugins"
command=(node experiments/runtime/generation-routes.mjs "$@")
if [[ ${1:-} == --rollout ]]; then
    mkdir -p "$sandbox/old"
    git archive be16bf95873e6c803606454ec9d2037d3746f9a6 package.json server.js webpack.config.js src public ':!src/electron' ':!src/tokenizers' ':!public/scripts/extensions/third-party' | tar -x -C "$sandbox/old"
    ln -s ../app/node_modules "$sandbox/old/node_modules"
    cp --parents experiments/runtime/generation-rollout.mjs "$app"
    command=(node experiments/runtime/generation-rollout.mjs)
fi
if [[ ${1:-} == --recovery ]]; then
    cp --parents experiments/runtime/generation-recovery.mjs "$app"
fi
if [[ ${1:-} == --interruptions ]]; then
    cp --parents experiments/runtime/generation-interruptions.mjs "$app"
fi
if [[ ${1:-} == --admission ]]; then
    cp --parents experiments/runtime/generation-admission.mjs "$app"
fi
if [[ ${1:-} == --rollout || ${1:-} == --plugins || ${1:-} == --interruptions || ${1:-} == --admission || ${1:-} == --recovery ]]; then
    p=public/scripts/extensions/third-party
    cp --parents "$p"/JS-Slash-Runner/{manifest.json,lib/jsoneditor.js,dist/index.{js,css}} \
        "$p"/ST-Prompt-Template/{manifest.json,dist/*.js,libs/*.mjs,settings.html} \
        "$p"/Anima-Memory-System/{manifest.json,index.js,style.css,config/*.js,scripts/*.js,lib/*.js} \
        data/default-user/extensions/advanced-preset/{manifest.json,dist/index.js,dist/style.css,dist/presets/*.json} "$app"
    if [[ $1 == --rollout ]]; then
        cp -r "$app/$p" "$sandbox/old/public/scripts/extensions/"
    fi
fi
if [[ ${1:-} == --regression ]]; then
    cp --parents tests/{background-client,background-generation,background-polling,background-recovery,background-scheduling,chat-version,core-maintenance}.test.mjs tests/fixtures/background-service.mjs "$app"
    printf '{}\n' > "$app/config.yaml"
    command=(bash -ec '
        export ST_TASK_RAG_TEST=0
        node --test --test-name-pattern="^integration: simulated Kobold|^stream:|^SSE:|^groups: stale overwrite" tests/core-maintenance.test.mjs
        node --test tests/{background-client,background-generation,background-polling,background-recovery,background-scheduling,chat-version}.test.mjs
    ')
fi
# Dependencies are available read-only in a fresh mount and network namespace.
env -i HOME=/work/home TMPDIR=/work/tmp PATH=/usr/bin:/bin LANG=C.UTF-8 \
    bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --ro-bind /opt/google/chrome /opt/google/chrome --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/hosts /etc/hosts \
    --proc /proc --dev /dev --tmpfs /tmp --bind "$sandbox" /work --ro-bind "$root/node_modules" /work/app/node_modules \
    --chdir /work/app "${command[@]}"
