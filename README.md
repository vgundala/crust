# pi-crust-extension

Pi extension providing execution guardrails, read-only plan mode, live context monitoring, YAML session archiving, silent continuity, and `/handoff` — on top of a plain [Pi](https://pi.dev) install.

## Install

The package is not published to npm yet. Install from a local path or a git URL:

```bash
# Local path (relative paths resolve from the settings file)
pi install /path/to/pi-crust-extension

# Project-local (written to .pi/settings.json, loads after project trust)
pi install --local /path/to/pi-crust-extension

# One-off test without adding to settings
pi -e /path/to/pi-crust-extension/index.ts
```

Once published, it will also work as `pi install npm:pi-crust-extension`.

Requirements: Pi with Node >= 22.19.0. Runtime dependency: `yaml`. Pi supplies the `@earendil-works/*` peers at runtime, so install only the runtime dep in the package directory before a local install:

```bash
cd /path/to/pi-crust-extension
npm install --omit=dev --omit=peer   # installs yaml only; peers come from Pi
```

## Align Pi's auto-compaction (important)

Pi owns the actual auto-compact trigger via `compaction.reserveTokens` in `<agent-dir>/settings.json` (`~/.pi/agent/settings.json` by default). The extension's footer marks a "near compact" band at `autoCompactThresholdTokens` (default `96000`) / `autoCompactThresholdPercent` (default `85%`). To make Pi compact at the same point:

```
reserveTokens = contextWindow − autoCompactThresholdTokens
```

Example for a 131,072-token context window with default thresholds:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 35072
  }
}
```

For the `quick128k` profile (compact at 110k): `reserveTokens: 21072`. `/crust-doctor` reports the suggested value for your setup. Pi continues the run mid-compact; the extension archives YAML history on compact.

## Configuration

Project config: `.pi/pi-crust.json` (stock Pi) or `.pi-crust/pi-crust.json` (branded pi-crust installs).
Global config: `<agent-dir>/pi-crust.json` — `~/.pi/agent/pi-crust.json` for stock Pi, or `~/.pi-crust/agent/pi-crust.json` for branded installs. The agent directory can be overridden with `PI_CODING_AGENT_DIR`.

Example `.pi/pi-crust.json`:

```json
{
  "permissionMode": "guardrails",
  "warnThresholdTokens": 60000,
  "autoCompactThresholdTokens": 96000,
  "autoState": true
}
```

All options and defaults: see `lib/config.ts`. YAML archives land in `.pi/crust-history/` (stock) and continuity state in `.pi/.crust-auto-state.yaml`.

## Features

- **Execution Guardrails** — boundary- and symlink-aware secret blocking (`.env`, keys, `.ssh/`), protected directory write guards (`.git/`, `node_modules/`), confirmation prompts on destructive bash commands, `/crust-mode [guardrails|ask]` toggle
- **Read-Only Plan Mode** — `/plan`, `Ctrl+Alt+P`, `--plan` flag; disables write/edit, restricts bash to read-only, tracks `Plan:` steps with `[DONE:n]`, `/todos`
- **Live Context Monitor** — footer badge (`crust: 42.1k/262.1k (16%)`), one-time warnings recommending `/handoff`
- **YAML Archiving** — atomic full-fidelity session snapshots on compaction; `/archive-yaml [note]` on demand
- **Handoff** — `/handoff <goal>` archives to YAML, drafts an editable handoff prompt, opens a fresh linked session
- **Silent Continuity** — infers goal/focus/touched files into `.pi/.crust-auto-state.yaml` after each turn; `/crust-state` to inspect
- **Diagnostics** — `/crust-doctor` command; `--crust-doctor` startup flag (print mode: prints the report and exits, matching the pi-crust wrapper CLI; TUI: notifies and continues)

## Commands

- `/plan` — toggle read-only plan mode
- `/todos` — show tracked plan steps
- `/archive-yaml [note]` — manual session snapshot
- `/handoff <goal>` — archive and start a fresh session
- `/crust-mode [guardrails|ask]` — switch guardrail mode
- `/crust-doctor` — validate config, models, endpoints, archive dir
- `/crust-state` — debug continuity state

## Development

```bash
npm install --omit=dev --omit=peer   # runtime deps only; for typecheck/tests use plain `npm install` (peers auto-install, gitignored)
npm run typecheck
npm test           # node --test tests/*.test.mjs
```