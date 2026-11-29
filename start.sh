#!/usr/bin/env bash
# dsh-canvas-kit 启动器（macOS / Linux）
set -u
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  没找到 Node.js。先装一个 18 或更高版本：https://nodejs.org"
  echo
  exit 1
fi
exec node start.mjs "$@"
