import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSessionReplay
} from "@future-agi/omega-core";

export function resolveTirionBinary() {
  const candidates = [
    process.env.TIRION_BIN,
    join(homedir(), ".local", "bin", "tirion"),
    "tirion"
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === "tirion" || existsSync(candidate)) {
      return candidate;
    }
  }
  return "tirion";
}

/**
 * Supervises a real headless Sonar Tirion CLI run (`tirion --prompt`) through Omega's
 * SubagentSupervisor and persists the replayable session receipt to disk (Cookbook 52).
 */
export async function runSupervisedTirionPrompt({
  prompt,
  cwd,
  sessionStorePath,
  providerProfile = process.env.TIRION_BUILD_PROVIDER_PROFILE || "llamacpp",
  baseModel = process.env.TIRION_BUILD_BASE_MODEL || "Qwen/Qwen3.5-2B",
  mode = "ask",
  timeoutMs = 90_000,
  offline = process.env.TIRION_OFFLINE !== "0"
}) {
  const tirionBin = resolveTirionBinary();
  const profile = createShellSubagentProfile({
    id: `tirion-${mode}`,
    name: "Sonar Tirion CLI Worker",
    command: tirionBin,
    args: ["--cd", cwd, "--mode", mode, "--timeout", String(Math.ceil(timeoutMs / 1000)), "--prompt", prompt],
    env: {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: homedir(),
      TIRION_OFFLINE: offline ? "1" : "0",
      TIRION_BUILD_PROVIDER_PROFILE: providerProfile,
      TIRION_BUILD_BASE_MODEL: baseModel
    },
    timeoutMs
  });

  const store = new FileSubagentSessionStore(sessionStorePath);
  const supervisor = new SubagentSupervisor({ store });
  const sandbox = new LocalSandbox({ mode: "local", root: cwd, inheritEnv: false });

  try {
    const startedAt = Date.now();
    const started = await supervisor.start({
      task: prompt,
      profile,
      sandbox
    });
    const completed = await supervisor.wait(started.id);
    const elapsedMs = Date.now() - startedAt;
    const replay = createSubagentSessionReplay(completed);
    return {
      sessionId: completed.id,
      status: completed.status,
      exitCode: completed.exitCode ?? 0,
      durationMs: completed.durationMs || elapsedMs,
      stdout: completed.stdout ?? "",
      stderr: completed.stderr ?? "",
      replayHash: replay?.fingerprint ?? replay?.id ?? completed.id
    };
  } finally {
    supervisor.dispose();
  }
}

/**
 * Queries real Tirion savings and secret scan diagnostics for the workspace.
 */
export function collectTirionWorkspaceAudit(cwd) {
  const tirionBin = resolveTirionBinary();
  const env = { ...process.env, TIRION_OFFLINE: "1" };

  const savingsRun = spawnSync(tirionBin, ["--cd", cwd, "savings"], {
    encoding: "utf8",
    env,
    timeout: 15_000
  });
  const secretsRun = spawnSync(tirionBin, ["--cd", cwd, "secrets", "scan", "--untracked", cwd], {
    encoding: "utf8",
    env,
    timeout: 15_000
  });

  return {
    tirionBin,
    savingsExit: savingsRun.status ?? -1,
    savingsText: (savingsRun.stdout || savingsRun.stderr || "").trim(),
    secretsExit: secretsRun.status ?? -1,
    secretsClean: (secretsRun.status ?? -1) === 0,
    secretsText: (secretsRun.stdout || secretsRun.stderr || "").trim()
  };
}
