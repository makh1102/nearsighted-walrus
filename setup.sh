#!/usr/bin/env bash
# Installs everything: Python env, model weights (~6.8 GB), Electron app.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

[ -x .venv/bin/python ] || uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python --index-strategy unsafe-best-match -r requirements.txt

if [ ! -f models/DeepSeek-OCR-2/model-00001-of-000001.safetensors ]; then
  hf download deepseek-ai/DeepSeek-OCR-2 --revision "$(cat model-revision.txt)" --local-dir models/DeepSeek-OCR-2
fi

(cd app && npm ci && node node_modules/electron/install.js)
echo "Done. Start the app with ./run.sh"
