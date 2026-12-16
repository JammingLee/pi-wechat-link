#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
npm install
npm run build
npm link
pi install "$ROOT"
printf '\nInstalled. Next:\n  wechatctl doctor\n  wechatctl login\n  wechatctl install-service\n'
