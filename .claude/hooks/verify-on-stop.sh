#!/usr/bin/env bash
# Habit 3: work is only done when ./verify.sh passes.
# Runs when Claude finishes a turn, but only if files changed since the last commit.
# Exit code 2 sends the failure back to Claude so it keeps working.
set -uo pipefail
input=$(cat)
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

# Claude is already continuing because of this hook: let it stop rather than loop. CI is the hard gate.
if printf '%s' "$input" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then exit 0; fi

# Nothing changed: nothing to verify.
if git diff --quiet HEAD -- 2>/dev/null && [ -z "$(git ls-files --others --exclude-standard 2>/dev/null)" ]; then exit 0; fi

[ -x ./verify.sh ] || exit 0
if out=$(./verify.sh 2>&1); then exit 0; fi
{
  echo "./verify.sh failed, so this work is not done yet. Fix the cause and run ./verify.sh again."
  printf '%s\n' "$out" | tail -n 40
} >&2
exit 2
