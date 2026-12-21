import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEffects, readSavedCheckpoint, runOneCycle } from "./night-shift.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

/**
 * Pull-the-plug verification harness:
 * 1. Launches NightWatch-SQ in a child process and simulates a mid-task stall at Step 3 (tirion_diagnose).
 * 2. Sends SIGKILL once Step 3 has started and Steps 1-2 have checkpointed to disk.
 * 3. Resumes from runs/pull-the-plug/checkpoint.json in a fresh runner and asserts Steps 1-2 were NOT repeated.
 */
export async function runPullThePlugVerification({
  runsDir = join(REPO_ROOT, "runs", "pull-the-plug"),
  targetDir = join(REPO_ROOT, "target-service"),
  skipLiveTirion = false
} = {}) {
  rmSync(runsDir, { recursive: true, force: true });
  mkdirSync(runsDir, { recursive: true });

  const childArgs = [
    join(HERE, "night-shift.mjs"),
    "--runs-dir",
    runsDir,
    "--target-dir",
    targetDir,
    "--hang-at-tirion"
  ];
  if (skipLiveTirion) childArgs.push("--skip-live-tirion");

  const child = spawn(process.execPath, childArgs, { stdio: "ignore" });
  const exited = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });

  const startedAt = Date.now();
  while (!readEffects(runsDir).some((e) => e.step === "tirion_diagnose")) {
    if (child.exitCode !== null || Date.now() - startedAt > 30_000) {
      throw new Error("Child process did not reach tirion_diagnose before timeout.");
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  child.kill("SIGKILL");
  const crash = await exited;
  appendFileSync(
    join(runsDir, "night-shift.log"),
    `${new Date().toISOString()}  [system    ]  process stopped (${crash.signal}) during tirion_diagnose\n`,
    "utf8"
  );

  const saved = readSavedCheckpoint(runsDir);
  const { result: resumed } = await runOneCycle({
    cycle: 1,
    targetDir,
    runsDir,
    resume: true,
    skipLiveTirion
  });

  const effects = readEffects(runsDir);
  const count = (step) => effects.filter((e) => e.step === step).length;

  return {
    crashSignal: crash.signal,
    checkpointSuperstep: saved.checkpoint.superstep,
    completedBeforeCrash: saved.checkpoint.completedNodeIds,
    nextOnResume: saved.checkpoint.nextNodeIds,
    resumedStatus: resumed.status,
    counts: {
      sonar_scout: count("sonar_scout"),
      memory_filter: count("memory_filter"),
      tirion_diagnose: count("tirion_diagnose"),
      apply_and_verify: count("apply_and_verify"),
      quality_gate_check: count("quality_gate_check")
    },
    output: resumed.output
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await runPullThePlugVerification({
    skipLiveTirion: process.argv.includes("--skip-live-tirion")
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.counts.sonar_scout !== 1 || report.counts.memory_filter !== 1) {
    throw new Error("Pull-the-plug invariant violated: completed steps were repeated!");
  }
}
