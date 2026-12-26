# Agent Context Viewer

TUI showing how AI coding agents assemble context: system prompts, AGENTS.md/CLAUDE.md files,
per-turn context before/after, compaction ("pruning"), and full session transcripts.

## Stack & conventions

- **Bun** (mise-managed) + TypeScript + **OpenTUI** Core (`@opentui/core`, no React). No build step.
- Run: `aube run start`. Typecheck: `aube run typecheck`.
- `src/vendor/pi/*` is vendored verbatim (MIT) from the installed `@earendil-works/pi-coding-agent`
  source — do NOT edit by hand; re-sync per `src/vendor/pi/NOTE.md`.
- Adapters (one per agent) live in `src/adapters/<tool>/` and produce the normalized `AgentSession`.
- Keep deps minimal: `@opentui/core`, `@ff-labs/fff-bun`, `effect`; `bun:sqlite` is built in.
- Use Bun builtins (`Bun.file`, `bun:sqlite`) over node libs.
- Read `AGENTS.md` for the full project guide.
