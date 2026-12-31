# Claude habits

The five rules this repo follows when working with Claude Code. `CLAUDE.md` holds the short version that Claude reads.

| Habit | How it works here | Why |
|---|---|---|
| Opus plans, Sonnet builds | `.claude/settings.json` sets the model to `opusplan` (Opus in plan mode, Sonnet otherwise). `.claude/agents/implementer.md` is a Sonnet subagent for the edits. | Opus is better at design; Sonnet is faster and cheaper for writing code. |
| Explain with an HTML animation | `CLAUDE.md` tells Claude to answer "explain X" with a self-contained page in `docs/explainers/`. | You see the flow in seconds instead of reading a long README. |
| Verifiers first, gated completion | `./verify.sh` runs every check. `.claude/hooks/verify-on-stop.sh` runs it when Claude finishes a turn with changed files, and sends any failure back to Claude so it keeps going. | Nothing is called done while a check fails. |
| Keep two or more model subscriptions | Your choice, nothing in the repo. Codex, Gemini or another agent can review the same branch. | Model leadership changes fast; a second model catches other blind spots. |
| Cross-agent review plus verifier gate | CI runs `./verify.sh` on every pull request. `.github/workflows/claude-review.yml` has a second Claude agent review it. | Problems are caught before they reach `main`. |

## One-time setup

1. **Review token:** run `claude setup-token` on your machine, then add the token as the repository secret `CLAUDE_CODE_OAUTH_TOKEN` (Settings > Secrets and variables > Actions). Until it is there, the review job skips itself.
2. **Gate merges (optional):** in Settings > Branches, require the verify check (and the review) to pass before merging into `main`.

## Running the checks

```sh
./verify.sh
```

It exits 0 only when every check passes. Add new checks there, not in CI, so local runs, the Stop hook and CI stay the same.
