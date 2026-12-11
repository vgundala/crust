# Changelog

## 0.1.0 - 2026-12-11

Initial release.

- Execution guardrails (secret blocking, protected-directory guards, destructive-command confirmation, `guardrails`/`ask` modes)
- Read-only plan mode (`/plan`, `--plan`, plan-step tracking, `/todos`)
- Live context monitoring (footer badge, near-compact warnings)
- YAML session archiving (atomic snapshots on compaction, `/archive-yaml`)
- Handoff (`/handoff` — archive, draft handoff prompt, fresh linked session)
- Silent continuity (goal/focus/touched-file inference into `.pi/.crust-auto-state.yaml`)
- Diagnostics (`/crust-doctor`, `--crust-doctor`)