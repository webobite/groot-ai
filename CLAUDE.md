# CLAUDE.md

## Working rules (Claude habits)

1. **Opus plans, Sonnet builds.** This project's model is `opusplan`: Opus in plan mode for architecture and plans, Sonnet for the edits. For anything bigger than a few lines, plan first (Shift+Tab into plan mode), then hand the edits to the `implementer` subagent.
2. **Explain with an animation.** When asked to explain a feature, a flow or part of this codebase, write one self-contained HTML file (inline CSS and JS, no network calls) that animates how it works. Save it as `docs/explainers/<topic>.html` and reply with its path and a three-line summary.
3. **Verifiers first.** Before changing behaviour, add or update a test that fails without the change. `./verify.sh` runs every check for this repo. Work is done only when `./verify.sh` exits 0. Never skip, delete or weaken a test to get it green.
4. **Second-agent review.** Every pull request runs `./verify.sh` in CI and gets a review from a second Claude agent. Fix what the review finds or reply with why not. Don't merge until both are green.

5. **Code checks before pushing.** Run `/ponytail-review` on every change and fix or answer what it finds. Run `/ponytail-audit` before a release or a clean-up. Treat findings as input, not orders. CI also runs a security diff review on each pull request; a full security audit is run by hand only (see `docs/claude-habits.md`).

See `docs/claude-habits.md` for the why behind these rules.
