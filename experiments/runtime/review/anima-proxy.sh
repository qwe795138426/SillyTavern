#!/usr/bin/env bash
set -eu
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cp --parents plugins/anima-rag/{*.js,package.json} experiments/runtime/anima-proxy-smoke.mjs "$sandbox"
for runtime in "$HOME/.local/bin/bun" /usr/bin/node; do
    env -i HOME=/work PATH=/usr/bin:/bin bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 --proc /proc --dev /dev --tmpfs /tmp --bind "$sandbox" /work --ro-bind "$runtime" /runtime --ro-bind "$PWD/node_modules" /work/node_modules --ro-bind "$PWD/plugins/anima-rag/node_modules" /work/plugins/anima-rag/node_modules --chdir /work /runtime experiments/runtime/anima-proxy-smoke.mjs
done
