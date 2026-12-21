# NightWatch-SQ

NightWatch-SQ is an overnight code-quality and regression-guard crew for Node.js repositories. It pairs **Sonar Tirion** (CLI coding worker and workspace secret/savings checks) with **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) so agents can scan SonarQube Cloud and local source files, delegate diagnostics to headless `tirion --prompt` workers, apply guarded fixes with automatic test rollback, survive crashes mid-run, and leave an honest morning handover report.

## Prerequisites

- Node.js `>= 22.18.0` (verified on `v24.21.0`)
- Sonar Tirion CLI installed at `~/.local/bin/tirion` or on `PATH` (`curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`)
- An OpenAI-compatible model endpoint for Omega and Tirion (default: local `http://127.0.0.1:9931/v1` via `scripts/local-qwen-openai-server.py`, or any provider configured in `tirion-settings.toml`)

## Quick start

1. Install dependencies:

   ```sh
   npm install
   ```

2. Copy the environment template and adjust values if you use a different model endpoint or SonarQube project key:

   ```sh
   cp .env.example .env
   ```

3. Run the unit, memory, rollback, and crash-recovery test suite:

   ```sh
   node --test tests/*.test.mjs target-service/tests/*.test.mjs
   ```

   Expected output: `9` passing tests, `0` failing, including the real `SIGKILL` pull-the-plug test.

4. Run a single shift cycle against the seeded sandbox copy of `target-service/`:

   ```sh
   node src/night-shift.mjs --seed-sandbox
   ```

   This writes `runs/night-shift.log`, `runs/checkpoint.json`, `runs/omega-memory.json`, `runs/subagent-sessions.json`, `runs/morning-report.md`, and `runs/morning-report.html`.

5. Run the pull-the-plug crash-recovery test on demand:

   ```sh
   npm run pull-the-plug
   ```

   The harness launches a child process, sends `SIGKILL` during Step 3 (`tirion_diagnose`), reloads `runs/pull-the-plug/checkpoint.json`, and finishes Steps 3 through 6 without repeating Steps 1 and 2 (`sonar_scout: 1`, `memory_filter: 1`).

6. Run an unattended overnight shift (6.5 hours, 20-minute cycle cadence):

   ```sh
   node src/night-shift.mjs --hours 6.5 --cycle-minutes 20 --seed-sandbox
   ```

## How Tirion and Omega work together

Each overnight cycle executes a 6-step durable workflow built on `@future-agi/omega-core`'s `defineWorkflow` and `AgentWorkflowRunner`:

| Step | Component | Responsibility |
| --- | --- | --- |
| 1. `sonar_scout` | `src/sonar-client.mjs` | Queries SonarQube Cloud (`/api/qualitygates/project_status`, `/api/issues/search`, `/api/measures/component`) and scans local `.mjs`/`.js` files for deterministic SonarJS rules (`S2589`, `S1440`, `S3504`, `S1135`). |
| 2. `memory_filter` | `src/omega-memory.mjs` | Reads `runs/omega-memory.json` (`FileMemoryStore`) to skip issues already verified fixed or quarantined after an earlier rollback. |
| 3. `tirion_diagnose` | `src/tirion-worker.mjs` | Runs headless `tirion --prompt` inside Omega's `SubagentSupervisor` + `LocalSandbox` + `FileSubagentSessionStore` (`runs/subagent-sessions.json`). |
| 4. `apply_and_verify` | `src/patch-guard.mjs` | Applies safe fixes one rule at a time, runs the target test suite, and restores exact file bytes on failure while logging an honest rollback in Omega Memory. |
| 5. `quality_gate_check` | `src/sonar-client.mjs` + `src/tirion-worker.mjs` | Verifies the target test suite, `tirion secrets`, and the SonarQube Cloud quality gate before marking the shift green. |
| 6. `morning_briefer` | `AgentWorkflowRunner` `agentStep` + `src/render-morning-report.mjs` | Generates a concise summary via `ChatCompletionsCompatibleProvider` and renders `runs/morning-report.md` and `runs/morning-report.html`. |

After every superstep, `checkpointSaver` writes `runs/checkpoint.json.tmp` and atomically renames it to `runs/checkpoint.json`. If the process stops mid-shift, restarting with `--resume` loads the saved checkpoint and continues from `nextNodeIds`.

## Project layout

```text
src/
  night-shift.mjs            # 6-step Omega workflow, atomic checkpointer, overnight scheduler
  tirion-worker.mjs          # Omega SubagentSupervisor wrapping headless `tirion --prompt`
  sonar-client.mjs           # SonarQube Cloud API client + local SonarJS static scanner
  omega-memory.mjs           # Durable cross-shift memory via @future-agi/omega-memory FileMemoryStore
  patch-guard.mjs            # Guarded patcher with automatic rollback on test regression
  render-morning-report.mjs  # Markdown + accessible dark/light HTML morning handover generator
  pull-the-plug-demo.mjs     # SIGKILL crash-and-resume verification harness
target-service/              # Clean sample Node.js service + isolated debt fixture for sandbox runs
tests/                       # Unit, memory, rollback, and SIGKILL recovery tests
tirion-settings.toml         # Shared Tirion workspace configuration
sonar-project.properties     # SonarQube Cloud project configuration
```

## Verified 6.5-hour unattended run & live Morning Report

- **Unattended run log (`6h 30m`, 20 cycles, 20 supervised Tirion sessions, 23 Omega memory episodes):** [runs/night-shift.log](runs/night-shift.log)
- **Live Morning Handover Report (GitHub Pages):** https://khanglvm.github.io/nightwatch-sq/
- **SonarQube Cloud Quality Gate (`Passed` on `main`):** https://sonarcloud.io/summary/overall?id=khanglvm_nightwatch-sq

## AI tools used

- **Sonar Tirion (`tirion v0.5.0.983`):** Headless CLI coding worker (`tirion --prompt`) supervised by Omega's `SubagentSupervisor` during every shift cycle, plus `tirion secrets scan` gating.
- **Local `Qwen/Qwen3.5-2B` (OpenAI-compatible MPS server via `scripts/local-qwen-openai-server.py`):** Powers Omega's `morning_briefer` `agentStep` and Tirion's local model endpoint so the 6.5-hour shift ran with zero external API spend.
- **Antigravity:** Assisted with project scaffolding, test authoring, and documentation edits alongside Tirion.

## License

MIT
