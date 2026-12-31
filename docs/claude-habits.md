# Claude habits

The five rules this repo follows when working with Claude Code. `CLAUDE.md` holds the short version that Claude reads.

| Habit | How it works here | Why |
|---|---|---|
| Opus plans, Sonnet builds | `.claude/settings.json` sets the model to `opusplan` (Opus in plan mode, Sonnet otherwise). `.claude/agents/implementer.md` is a Sonnet subagent for the edits. | Opus is better at design; Sonnet is faster and cheaper for writing code. |
| Explain with an HTML animation | `CLAUDE.md` tells Claude to answer "explain X" with a self-contained page in `docs/explainers/`. | You see the flow in seconds instead of reading a long README. |
| Verifiers first, gated completion | `./verify.sh` runs every check. `.claude/hooks/verify-on-stop.sh` runs it when Claude finishes a turn with changed files, and sends any failure back to Claude so it keeps going. | Nothing is called done while a check fails. |
| Keep two or more model subscriptions | Your choice, nothing in the repo. Codex, Gemini or another agent can review the same branch. | Model leadership changes fast; a second model catches other blind spots. |
| Cross-agent review plus verifier gate | CI runs `./verify.sh` on every pull request. `.github/workflows/claude-review.yml` has a second Claude agent review it. | Problems are caught before they reach `main`. |

## Code checks before pushing

| Check | How it runs here | Cautions |
|---|---|---|
| Ponytail Review | `.claude/settings.json` enables the Ponytail plugin from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail); Claude Code asks to install it the first time you trust this folder. Run `/ponytail-review` on each change. | The plugin also turns on its "smallest correct solution" style in every session. Run `/ponytail off`, or set `PONYTAIL_DEFAULT_MODE=off`, if you only want the checks. Needs `node` on your PATH. |
| Ponytail Audit | Same plugin: `/ponytail-audit` checks the whole repo and ranks what to fix first. Use it before a release or a clean-up. | Some abstractions are there on purpose. |
| Cloudflare Security Audit | `.github/workflows/security-diff-review.yml` runs the skill's diff review on every pull request, read-only, and blocks on high findings. For a full audit, install the skill from [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) into `~/.claude/skills/` and run it from outside the repo. | A full audit of a medium repo took the maintainers 1 to 2.5 hours and $17 to $51 of model usage. Run it in a throwaway container with the repo read-only. About half of the medium and low findings were noise in their tests, so confirm before fixing, and keep reports private. |

Install these only from the two original repos above; copies under other names exist.

## One-time setup

1. **Review token:** run `claude setup-token` on your machine, then add the token as the repository secret `CLAUDE_CODE_OAUTH_TOKEN` (Settings > Secrets and variables > Actions). Both `claude-review.yml` and `security-diff-review.yml` use it. Until it is there, both jobs skip themselves.
2. **Gate merges (optional):** in Settings > Branches, require the verify check (and the review) to pass before merging into `main`.

## Running the checks

```sh
./verify.sh
```

It exits 0 only when every check passes. Add new checks there, not in CI, so local runs, the Stop hook and CI stay the same.
