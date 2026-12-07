#!/usr/bin/env bash
# Start the Whisper server on the GPU with the accuracy-ceiling model.
set -euo pipefail

cd "$(dirname "$0")"

# Shell vars beat .env, so this stays on cuda/large-v3 even if .env drifts.
export ECHOSCRIBE_MODEL=large-v3
export ECHOSCRIBE_DEVICE=cuda

# exec so SIGINT from the terminal reaches the server, not this wrapper.
exec uv run python server/transcribe_server.py "$@"
