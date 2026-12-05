#!/usr/bin/env sh
# Start the Meross setup web page (http://localhost:8080 by default).
# Installs dependencies and builds on first run. Extra arguments are passed
# to the server, e.g.:  ./start-web.sh --port 3000 --host 0.0.0.0
set -e
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "Installing dependencies…"
  npm install
fi

echo "Building…"
npm run build --silent

exec node dist/server.js "$@"
