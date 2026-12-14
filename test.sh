#!/usr/bin/env bash
# Backend and UI tests. The model is never loaded, so this takes seconds.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
.venv/bin/python -W ignore -m unittest discover -s tests -q
NODE_PATH=app/node_modules app/node_modules/electron/dist/electron --ozone-platform=headless tests/ui.js
