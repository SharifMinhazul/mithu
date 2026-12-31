#!/usr/bin/env bash
# Installs locked dependencies only in this clone. No external accounts or services are linked.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
case "$(uname -s)" in Darwin|Linux) ;; *) echo "Mithu currently targets macOS/Linux." >&2; exit 1 ;; esac
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Install Node.js 22.13+ and npm first." >&2; exit 1
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<13)){console.error("Node.js 22.13+ is required.");process.exit(1)}'
args=()
if [[ "${1:-}" == "--offline" ]]; then args+=(--offline); shift; fi
if (( $# )); then echo "Usage: bash scripts/install.sh [--offline]" >&2; exit 1; fi
umask 077
PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund "${args[@]}"
npm run init
echo "Setup initialized. Read README.md and run npm run simulate, npm run doctor, then npm start."
echo "No WhatsApp session has been linked and no messages have been sent by the installer."
