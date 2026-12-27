# agent-hooks

Modular, native TypeScript + [`scriptc`](https://scriptc.dev) hook runner for coding-agent CLIs (Claude Code, Codex, Cursor).

Replaces multiple per-command `python3` hook invocations with a single static native binary (zero npm dependencies, no `libnode`, sub-5 ms typical latency).

## Architecture

- **`src/main.ts`** — CLI entrypoint supporting event routes (`agent-hooks pre-bash`, `post-tool`, `post-failure`, `temp-rules`), single-hook execution (`agent-hooks --hook <name>`), and explicit vendor selection (`--vendor claude|codex|cursor`).
- **`src/framework/`** — shared stdin parser, Claude/Codex/Cursor output formatter, context-budget merger, fail-open wrapper (`{}` + exit 0), JSONL logger, and subprocess helper.
- **`src/hooks/<name>/`** — one subfolder per hook:
  - `kill-by-name`: full native TS port of the rule-90 process-kill gate (run standalone via `--hook kill-by-name` without `|| printf '{}'` so `exit 2` blocking is isolated from non-blocking hooks).
  - `rule-trigger`: full native TS port of the session/agent-scoped trigger reminder and read-marker hook.
  - `drive-coding-state`: conservative TS fast-path for `Bash`/`Shell` commands, delegating to Python only on RPC prompt matches.
  - `temp-rules`: empty-directory SHA-cached TS fast-path (loose ref + OID re-verification + atomic cache write), delegating to Python whenever a conversation state file or any directive file exists.
- **Per-machine configuration** lives outside the repo at `~/.config/agent-hooks/config.json` (override with `AGENT_HOOKS_CONFIG`). See [`config.example.json`](config.example.json). New hooks remain disabled on every machine until explicitly listed in `enabled`.
- **Optional metrics telemetry:** set `"metricsLog": "~/.cache/agent-hooks-metrics.jsonl"` in `config.json` (and create the file if you also want standalone `--hook kill-by-name` to log to it). Only zero-PII counters/enums/durations (`ts`, `route`, `vendor`, `event`, `outcome`, `fallbacks`, `ms`, `details`, `errors`) are recorded — never command text or payloads. Remove `metricsLog` and the file to turn it off.

## Adding a New Hook (3 steps)

1. Create `src/hooks/<your-hook>/index.ts` exporting `runYourHook(input: HookInput, runtime: HookRuntime): HookOutcome`.
2. Register the hook ID in `src/registry.ts` (`ALL_HOOK_IDS` and `runHookById`).
3. Build and install atomically, then enable the hook ID in `~/.config/agent-hooks/config.json`:

```sh
SCRIPTC=/path/to/scriptc ./build.sh --install ~/.local/bin/agent-hooks
```

Because Codex pins hook trust hashes to the command line in `~/.codex/hooks.json` rather than binary bytes, enabling a new hook in an existing event route does not require re-editing hook config files.

## Building & Testing

```sh
chmod +x build.sh
SCRIPTC=/path/to/scriptc ./build.sh
python3 tests/parity.test.py ./.build/agent-hooks
```
