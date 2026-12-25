#!/usr/bin/env bash
set -euo pipefail
for suite in plugin-version plugin-install plugin-update-check update-version check-release custom-release system-file-scanner note-sync-pagination; do
  node "tests/$suite.test.mjs"
done
for suite in auth mirror vault-name history system-ui; do
  pnpm "test:$suite"
done
pnpm build
