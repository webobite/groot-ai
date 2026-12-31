#!/usr/bin/env bash
# Every check for this repo. Exit 0 only when all of them pass.
# Used by you, by Claude's Stop hook and by CI, so keep them all here.
set -euo pipefail
cd "$(dirname "$0")"
step() { printf '\n==> %s\n' "$*"; }

# The fast checks from .github/workflows/ci.yml. The VS Code integration tests stay in CI.
[ -d node_modules ] || { step "Install"; pnpm install --frozen-lockfile; }
step "Type-check"; pnpm run check-types
step "Lint";       pnpm run lint
step "Unit tests"; pnpm run test:unit

printf '\nAll checks passed.\n'
