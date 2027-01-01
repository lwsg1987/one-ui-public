#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

node_bin=$(realpath "$(command -v "${ONE_UI_TEST_NODE:-node}")")
browser_mounts=()
sdk_mounts=()
if [[ -n ${ONE_UI_PI_TEST_MODULES_DIR:-} ]]; then
  sdk_dir=$(realpath "$ONE_UI_PI_TEST_MODULES_DIR")
  sdk_entry=/app/node_modules/@earendil-works/pi-coding-agent/dist/index.js
  test -f "$sdk_dir/@earendil-works/pi-coding-agent/dist/index.js"
  sdk_mounts+=(--ro-bind "$sdk_dir" /app/node_modules --setenv ONE_UI_PI_TEST_SDK_ENTRY "$sdk_entry")
fi
if [[ ${1:-} == node && ${2:-} == tests/*browser.mjs ]]; then
  playwright_dir=${PLAYWRIGHT_DRIVER_DIR:-"$PWD/node_modules/playwright"}
  browsers_dir=${PLAYWRIGHT_BROWSERS_PATH:-"${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"}
  if [[ ! -d "$playwright_dir" || ! -d "$browsers_dir" ]]; then
    echo "Install Playwright and Chromium, or set PLAYWRIGHT_DRIVER_DIR and PLAYWRIGHT_BROWSERS_PATH." >&2
    exit 1
  fi
  browser_mounts+=(--ro-bind "$(realpath "$playwright_dir")" /pw)
  if [[ -d "$PWD/node_modules/playwright-core" ]]; then
    browser_mounts+=(--ro-bind "$PWD/node_modules/playwright-core" /node_modules/playwright-core)
  fi
  browser_mounts+=(--ro-bind "$(realpath "$browsers_dir")" /browsers)
fi

exec nice -n 10 bwrap \
  --die-with-parent \
  --unshare-all \
  --clearenv \
  --ro-bind /usr /usr \
  --tmpfs /usr/local \
  --ro-bind "$node_bin" /node-runtime/node \
  --symlink usr/bin /bin \
  --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 \
  --ro-bind /etc/fonts /etc/fonts \
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
  --ro-bind /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
  --proc /proc \
  --dev /dev \
  --tmpfs /tmp \
  --tmpfs /run \
  --dir /home/test \
  --dir /mnt/data \
  --dir /work \
  "${browser_mounts[@]}" \
  --dir /app \
  "${sdk_mounts[@]}" \
  --ro-bind "$PWD/backend" /app/backend \
  --ro-bind "$PWD/frontend" /app/frontend \
  --ro-bind "$PWD/ingress" /app/ingress \
  --ro-bind "$PWD/middleware" /app/middleware \
  --ro-bind "$PWD/tests" /app/tests \
  --ro-bind "$PWD/deploy" /app/deploy \
  --ro-bind "$PWD/package.json" /app/package.json \
  --ro-bind "$PWD/config/pricing.example.json" /app/config/pricing.json \
  --tmpfs /app/data \
  --chdir /app \
  --setenv HOME /home/test \
  --setenv TZ Asia/Shanghai \
  --setenv LANG C.UTF-8 \
  --setenv PATH /node-runtime:/usr/bin:/bin \
  --setenv ONE_UI_WORKSPACE /work \
  --setenv ONE_UI_WORKER_LAUNCHER spawn \
  --setenv ONE_UI_NO_SYSTEMD 1 \
  --setenv PLAYWRIGHT_BROWSERS_PATH /browsers \
  -- "$@"
