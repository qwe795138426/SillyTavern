#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export NODE_ENV=production
export SILLYTAVERN_ENABLESERVERPLUGINSAUTOUPDATE=false
export SILLYTAVERN_LOGGING_MINLOGLEVEL=${SILLYTAVERN_LOGGING_MINLOGLEVEL:-1}
if [[ ! -d node_modules/express ]]; then
    npm install --no-save --no-audit --no-fund --omit=dev --ignore-scripts
fi
case ${ST_RUNTIME:-bun} in
    bun)
        if [[ -x "$HOME/.local/bin/bun" ]]; then exec "$HOME/.local/bin/bun" server.js "$@"; fi
        if command -v bun >/dev/null; then exec bun server.js "$@"; fi
        echo 'Bun unavailable, using Node.js.' >&2 ;;
    node) ;;
    *) echo 'ST_RUNTIME must be bun or node' >&2; exit 2 ;;
esac
exec node server.js "$@"
