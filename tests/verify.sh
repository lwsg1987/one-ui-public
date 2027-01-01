#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tests/isolate.sh bash -c 'node --test --test-concurrency=1 tests/*.test.mjs'
tests/isolate.sh node tests/browser.mjs
tests/isolate.sh node tests/collab_browser.mjs
tests/isolate.sh node tests/isolated.mjs
tests/isolate.sh node tests/isolated.mjs --transient
