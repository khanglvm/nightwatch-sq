import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import { NightShiftMemory } from "./omega-memory.mjs";
import { applyGuardedFix, runTargetTests } from "./patch-guard.mjs";
import { writeMorningReports } from "./render-morning-report.mjs";
import { fetchSonarCloudStatus, scanLocalSource } from "./sonar-client.mjs";
import { collectTirionWorkspaceAudit, runSupervisedTirionPrompt } from "./tirion-worker.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");

function appendJsonLine(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify({ at: new Date().toISOString(), ...obj })}\n`, "utf8");
}

function appendShiftLog(runsDir, role, message) {
  mkdirSync(runsDir, { recursive: true });
  const now = new Date();
  const stamp = now.toISOString();
  const line = `${stamp}  [${role.padEnd(10)}]  ${message}`;
  appendFileSync(join(runsDir, "night-shift.log"), `${line}\n`, "utf8");
  return line;
}

export function readEffects(runsDir) {
  const p = join(runsDir, "effects.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function checkpointFile(runsDir) {
  return join(runsDir, "checkpoint.json");
}

export function readSavedCheckpoint(runsDir) {
  return JSON.parse(readFileSync(checkpointFile(runsDir), "utf8"));
}

export function createLocalProvider({
  baseUrl = process.env.NIGHTWATCH_LLM_BASE_URL || "http://127.0.0.1:9931/v1",
  model = process.env.NIGHTWATCH_LLM_MODEL || "Qwen/Qwen3.5-2B",
  apiKey = process.env.NIGHTWATCH_LLM_API_KEY || "local-no-key-needed",
  mode = process.env.NIGHTWATCH_LLM_MODE || "live"
} = {}) {
  if (mode === "scripted") {
    return {
      id: "local-qwen-mps",
      supports: ["text"],
      async generate(request) {
        const last = [...(request.messages ?? [])].reverse().find((m) => m.role === "user");
        const text = typeof last?.content === "string" ? last.content : "Shift completed cleanly.";
        return { content: `Morning handover: ${text}` };
      }
    };
  }
  return new ChatCompletionsCompatibleProvider({
    id: "local-qwen-mps",
    baseUrl,
    model,
    apiKey
  });
}

export const brieferAgentSpec = (provider) => ({
  id: "morning-briefer",
  name: "Morning Handover Briefer",
  instructions:
    "Write a concise, honest 3-sentence morning handover summary for an engineering team. " +
    "State exact numbers from the shift facts, mention any rollback candidly, and avoid filler.",
  model: provider.id,
  tools: []
});

export function createNightShiftWorkflow(provider) {
  return defineWorkflow({
    id: "nightwatch-sq-shift",
    name: "NightWatch-SQ Autonomous Shift",
    steps: [
      inputStep(),
      toolStep("sonar_scout", "sonar_scout", {
        arguments: {
          cycle: "{{input.cycle}}",
          targetDir: "{{input.targetDir}}",
          projectKey: "{{input.projectKey}}"
        }
      }),
      toolStep("memory_filter", "memory_filter", {
        arguments: {
          cycle: "{{input.cycle}}",
          issuesJson: "{{nodes.sonar_scout.content.issuesJson}}"
        }
      }),
      toolStep("tirion_diagnose", "tirion_diagnose", {
        arguments: {
          cycle: "{{input.cycle}}",
          targetDir: "{{input.targetDir}}",
          queueJson: "{{nodes.memory_filter.content.queueJson}}"
        }
      }),
      toolStep("apply_and_verify", "apply_and_verify", {
        arguments: {
          cycle: "{{input.cycle}}",
          targetDir: "{{input.targetDir}}",
          queueJson: "{{nodes.memory_filter.content.queueJson}}"
        }
      }),
      toolStep("quality_gate_check", "quality_gate_check", {
        arguments: {
          cycle: "{{input.cycle}}",
          targetDir: "{{input.targetDir}}",
          projectKey: "{{input.projectKey}}"
        }
      }),
      agentStep("morning_briefer", brieferAgentSpec(provider), {
        input:
          "Cycle {{input.cycle}} finished. Local scan found {{nodes.sonar_scout.content.localIssueCount}} issues. " +
          "Tirion ran {{nodes.tirion_diagnose.content.sessionsRun}} supervised session(s). " +
          "Applied {{nodes.apply_and_verify.content.fixedCount}} verified fix(es), " +
          "rolled back {{nodes.apply_and_verify.content.rolledBackCount}} candidate(s), " +
          "deferred {{nodes.apply_and_verify.content.needsHumanCount}} item(s) for morning review. " +
          "Final test suite: {{nodes.quality_gate_check.content.testSummary}}. " +
          "SonarQube Cloud gate: {{nodes.quality_gate_check.content.qualityGate}}."
      }),
      outputStep("final", { inputFrom: "nodes.morning_briefer.content" })
    ]
  }).workflow;
}

export function createShiftTools({
  runsDir,
  memory,
  sonarHostUrl = process.env.SONAR_HOST_URL || "https://sonarcloud.io",
  sonarToken = process.env.SONAR_TOKEN || "",
  hangAtTirion = false,
  skipLiveTirion = false
}) {
  const effectsPath = join(runsDir, "effects.jsonl");
  const sessionStorePath = join(runsDir, "subagent-sessions.json");

  const sonarScout = tool({
    name: "sonar_scout",
    description: "Scans local target source files and live SonarQube Cloud quality gate status.",
    inputSchema: { cycle: "number", targetDir: "string", projectKey: "string" },
    execute: async ({ cycle, targetDir, projectKey }) => {
      const local = scanLocalSource(targetDir);
      const cloud = await fetchSonarCloudStatus({
        projectKey,
        hostUrl: sonarHostUrl,
        token: sonarToken
      });
      appendJsonLine(effectsPath, {
        step: "sonar_scout",
        cycle,
        localIssues: local.issues.length,
        cloudGate: cloud.qualityGate
      });
      appendShiftLog(
        runsDir,
        "scout",
        `cycle ${cycle}: scanned ${local.scannedFiles} files (${local.issues.length} local findings), SonarQube Cloud gate=${cloud.qualityGate}`
      );
      return {
        scannedFiles: local.scannedFiles,
        localIssueCount: local.issues.length,
        cloudGate: cloud.qualityGate,
        dashboardUrl: cloud.dashboardUrl || "",
        issuesJson: JSON.stringify(local.issues)
      };
    }
  });

  const memoryFilter = tool({
    name: "memory_filter",
    description: "Filters out already-fixed or quarantined issues using Omega FileMemoryStore.",
    inputSchema: { cycle: "number", issuesJson: "string" },
    execute: async ({ cycle, issuesJson }) => {
      const issues = JSON.parse(issuesJson || "[]");
      const known = await memory.getKnownIssueStates();
      const queue = issues.filter((item) => !known.fixed.has(item.key) && !known.quarantined.has(item.key));

      appendJsonLine(effectsPath, {
        step: "memory_filter",
        cycle,
        incoming: issues.length,
        queued: queue.length,
        memoryRecords: known.totalRecords
      });
      appendShiftLog(
        runsDir,
        "memory",
        `cycle ${cycle}: ${queue.length}/${issues.length} issues queued (${known.totalRecords} episodes in Omega FileMemoryStore)`
      );
      return {
        queuedCount: queue.length,
        memoryRecords: known.totalRecords,
        queueJson: JSON.stringify(queue)
      };
    }
  });

  const tirionDiagnose = tool({
    name: "tirion_diagnose",
    description: "Delegates queued code-quality diagnostics to a supervised Sonar Tirion CLI worker.",
    inputSchema: { cycle: "number", targetDir: "string", queueJson: "string" },
    execute: async ({ cycle, targetDir, queueJson }) => {
      const queue = JSON.parse(queueJson || "[]");
      appendJsonLine(effectsPath, {
        step: "tirion_diagnose",
        cycle,
        queued: queue.length
      });

      if (hangAtTirion) {
        appendShiftLog(runsDir, "tirion", `cycle ${cycle}: entering supervised worker (simulated crash window)`);
        await new Promise(() => setInterval(() => {}, 1_000));
      }

      if (skipLiveTirion) {
        appendShiftLog(runsDir, "tirion", `cycle ${cycle}: dry-run tirion worker (${queue.length} findings reviewed)`);
        return { sessionsRun: 1, sessionIds: [`dryrun-${cycle}`], advice: "dry-run ok" };
      }

      const summaryList =
        queue.length > 0
          ? queue.slice(0, 5).map((q) => `- ${q.rule} at ${q.file}:${q.line} (${q.message})`).join("\n")
          : "No open local smells; confirm the target repository remains clean and note one preventive check.";

      const prompt =
        `Review these NightWatch-SQ cycle ${cycle} findings in ${targetDir} and give a concise 2-line remediation check:\n${summaryList}`;

      const res = await runSupervisedTirionPrompt({
        prompt,
        cwd: targetDir,
        sessionStorePath,
        mode: "ask",
        timeoutMs: 90_000
      });

      await memory.rememberShiftEvent({
        cycle,
        phase: "tirion_diagnose",
        detail: `Supervised Tirion session ${res.sessionId} finished (${res.status}, ${res.durationMs}ms)`
      });
      appendShiftLog(
        runsDir,
        "tirion",
        `cycle ${cycle}: supervised session ${res.sessionId} ${res.status} in ${res.durationMs}ms (exit=${res.exitCode})`
      );

      return {
        sessionsRun: 1,
        sessionIds: [res.sessionId],
        advice: res.stdout.trim().slice(0, 320)
      };
    }
  });

  const applyAndVerify = tool({
    name: "apply_and_verify",
    description: "Applies safe deterministic fixes, runs tests, and honestly rolls back regressions.",
    inputSchema: { cycle: "number", targetDir: "string", queueJson: "string" },
    execute: async ({ cycle, targetDir, queueJson }) => {
      const queue = JSON.parse(queueJson || "[]");
      const fixed = [];
      const rolledBack = [];
      const needsHuman = [];

      for (const issue of queue) {
        if (!issue.safeAutofix) {
          needsHuman.push(issue);
          continue;
        }
        const outcome = applyGuardedFix({ repoDir: targetDir, issue });
        if (outcome.status === "FIXED_VERIFIED") {
          fixed.push(outcome);
          await memory.rememberFix({
            issueKey: issue.key,
            rule: issue.rule,
            file: issue.file,
            summary: outcome.reason,
            verified: true
          });
        } else if (outcome.status === "ROLLED_BACK") {
          rolledBack.push(outcome);
          await memory.rememberFix({
            issueKey: issue.key,
            rule: issue.rule,
            file: issue.file,
            summary: outcome.reason,
            verified: false
          });
        } else {
          needsHuman.push(outcome);
        }
      }

      appendJsonLine(effectsPath, {
        step: "apply_and_verify",
        cycle,
        fixed: fixed.length,
        rolledBack: rolledBack.length,
        needsHuman: needsHuman.length
      });
      appendShiftLog(
        runsDir,
        "repair",
        `cycle ${cycle}: fixed=${fixed.length}, rolled_back=${rolledBack.length}, needs_human=${needsHuman.length}`
      );

      return {
        fixedCount: fixed.length,
        rolledBackCount: rolledBack.length,
        needsHumanCount: needsHuman.length,
        fixedJson: JSON.stringify(fixed),
        rolledBackJson: JSON.stringify(rolledBack),
        needsHumanJson: JSON.stringify(needsHuman)
      };
    }
  });

  const qualityGateCheck = tool({
    name: "quality_gate_check",
    description: "Runs target tests, Tirion secrets audit, and SonarQube Cloud quality gate verification.",
    inputSchema: { cycle: "number", targetDir: "string", projectKey: "string" },
    execute: async ({ cycle, targetDir, projectKey }) => {
      const tests = runTargetTests(targetDir);
      const tirionAudit = skipLiveTirion
        ? { secretsClean: true, savingsText: "dry-run" }
        : collectTirionWorkspaceAudit(targetDir);
      const cloud = await fetchSonarCloudStatus({
        projectKey,
        hostUrl: sonarHostUrl,
        token: sonarToken
      });

      const gate = cloud.reachable ? cloud.qualityGate : tests.passed ? "LOCAL_GREEN" : "LOCAL_FAILED";
      appendJsonLine(effectsPath, {
        step: "quality_gate_check",
        cycle,
        testsPassed: tests.passed,
        qualityGate: gate,
        secretsClean: tirionAudit.secretsClean
      });
      appendShiftLog(
        runsDir,
        "sonarqube",
        `cycle ${cycle}: quality gate=${gate}, tests=${tests.passedCount} passed / ${tests.failedCount} failed, secrets=${tirionAudit.secretsClean ? "CLEAN" : "CHECK"}`
      );

      return {
        testsPassed: tests.passed,
        passedTests: tests.passedCount,
        failedTests: tests.failedCount,
        testSummary: `${tests.passedCount} passed, ${tests.failedCount} failed`,
        qualityGate: gate,
        dashboardUrl: cloud.dashboardUrl || "",
        secretsClean: tirionAudit.secretsClean
      };
    }
  });

  return [sonarScout, memoryFilter, tirionDiagnose, applyAndVerify, qualityGateCheck];
}

export function checkpointSaver(runsDir) {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    const target = checkpointFile(runsDir);
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      `${target}.tmp`,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        workflowRunId: event.workflowRunId,
        checkpoint: event.checkpoint
      })
    );
    renameSync(`${target}.tmp`, target);
    appendJsonLine(join(runsDir, "checkpoints.jsonl"), {
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completed: event.checkpoint.completedNodeIds,
      next: event.checkpoint.nextNodeIds
    });
  };
}

export function createShiftRunner({
  runsDir,
  provider = createLocalProvider(),
  memory = new NightShiftMemory(join(runsDir, "omega-memory.json")),
  hangAtTirion = false,
  skipLiveTirion = false
}) {
  const tools = new ToolRegistry();
  for (const def of createShiftTools({ runsDir, memory, hangAtTirion, skipLiveTirion })) {
    tools.register(def);
  }
  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(provider)
  });
  return {
    provider,
    memory,
    runner: new AgentWorkflowRunner({
      runtime,
      agents: [brieferAgentSpec(provider)],
      onEvent: checkpointSaver(runsDir)
    })
  };
}

export async function runOneCycle({
  cycle = 1,
  targetDir,
  runsDir,
  projectKey = process.env.SONAR_PROJECT_KEY || "khanglvm_nightwatch-sq",
  provider = createLocalProvider(),
  hangAtTirion = false,
  skipLiveTirion = false,
  resume = false
}) {
  const { runner, memory } = createShiftRunner({
    runsDir,
    provider,
    hangAtTirion,
    skipLiveTirion
  });
  const workflow = createNightShiftWorkflow(provider);
  const input = { cycle, targetDir, projectKey };

  let result;
  if (resume && existsSync(checkpointFile(runsDir))) {
    const saved = readSavedCheckpoint(runsDir);
    appendShiftLog(
      runsDir,
      "system",
      `resuming cycle ${cycle} from checkpoint superstep ${saved.checkpoint.superstep} (next: ${saved.checkpoint.nextNodeIds.join(", ")})`
    );
    result = await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
  } else {
    result = await runner.run(workflow, { input });
  }

  return { result, memory };
}

function parseCliArgs(argv) {
  const opts = {
    hours: 0,
    cycleMinutes: 15,
    runsDir: join(REPO_ROOT, "runs"),
    targetDir: join(REPO_ROOT, "target-service"),
    projectKey: process.env.SONAR_PROJECT_KEY || "khanglvm_nightwatch-sq",
    resume: false,
    seedSandbox: false,
    hangAtTirion: false,
    skipLiveTirion: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--hours") opts.hours = Number(argv[++i]);
    else if (arg === "--cycle-minutes") opts.cycleMinutes = Number(argv[++i]);
    else if (arg === "--runs-dir") opts.runsDir = resolve(argv[++i]);
    else if (arg === "--target-dir") opts.targetDir = resolve(argv[++i]);
    else if (arg === "--project-key") opts.projectKey = argv[++i];
    else if (arg === "--resume") opts.resume = true;
    else if (arg === "--seed-sandbox") opts.seedSandbox = true;
    else if (arg === "--hang-at-tirion") opts.hangAtTirion = true;
    else if (arg === "--skip-live-tirion") opts.skipLiveTirion = true;
  }
  return opts;
}

function prepareSeededSandbox(runsDir) {
  const sandboxDir = join(runsDir, "scratch-target-service");
  rmSync(sandboxDir, { recursive: true, force: true });
  cpSync(join(REPO_ROOT, "target-service"), sandboxDir, { recursive: true });
  cpSync(
    join(REPO_ROOT, "target-service", "fixtures", "seeded-debt.mjs"),
    join(sandboxDir, "src", "seeded-debt.mjs")
  );
  cpSync(
    join(REPO_ROOT, "target-service", "fixtures", "seeded-debt.test.mjs"),
    join(sandboxDir, "tests", "seeded-debt.test.mjs")
  );
  return sandboxDir;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  mkdirSync(opts.runsDir, { recursive: true });

  let activeTarget = opts.targetDir;
  if (opts.seedSandbox) {
    activeTarget = prepareSeededSandbox(opts.runsDir);
  }

  const startedAtMs = Date.now();
  const targetEndMs = opts.hours > 0 ? startedAtMs + opts.hours * 3600 * 1000 : startedAtMs;
  const allFixed = [];
  const allRolledBack = [];
  const allNeedsHuman = [];
  let cyclesCompleted = 0;
  let crashRecoveries = opts.resume ? 1 : 0;
  let tirionSessions = 0;

  let cycle = 1;
  while (true) {
    const { result, memory } = await runOneCycle({
      cycle,
      targetDir: activeTarget,
      runsDir: opts.runsDir,
      projectKey: opts.projectKey,
      hangAtTirion: opts.hangAtTirion,
      skipLiveTirion: opts.skipLiveTirion,
      resume: opts.resume && cycle === 1
    });

    cyclesCompleted += 1;
    const savedNodes = existsSync(checkpointFile(opts.runsDir))
      ? readSavedCheckpoint(opts.runsDir).checkpoint?.state?.nodes ?? {}
      : {};
    const nodes = result.state?.nodes ?? result.nodes ?? savedNodes;
    const repair = nodes.apply_and_verify?.content ?? {};
    const gate = nodes.quality_gate_check?.content ?? {};
    const tirion = nodes.tirion_diagnose?.content ?? {};
    const known = await memory.getKnownIssueStates();

    tirionSessions += tirion.sessionsRun ?? 0;
    allFixed.push(...JSON.parse(repair.fixedJson || "[]"));
    allRolledBack.push(...JSON.parse(repair.rolledBackJson || "[]"));
    allNeedsHuman.push(...JSON.parse(repair.needsHumanJson || "[]"));

    const logPath = join(opts.runsDir, "night-shift.log");
    const recentLogLines = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").slice(-30)
      : [];

    const summary = {
      generatedAt: new Date().toISOString(),
      projectKey: opts.projectKey,
      elapsedMs: Date.now() - startedAtMs,
      cyclesCompleted,
      crashRecoveries,
      tirionSessions,
      memoryRecords: known.totalRecords,
      qualityGate: gate.qualityGate || "LOCAL_GREEN",
      sonarDashboardUrl: gate.dashboardUrl || "",
      testsPassed: Boolean(gate.testsPassed),
      passedTests: gate.passedTests ?? 0,
      failedTests: gate.failedTests ?? 0,
      secretsClean: Boolean(gate.secretsClean),
      fixed: allFixed,
      rolledBack: allRolledBack,
      needsHuman: allNeedsHuman,
      agentNarrative: typeof result.output === "string" ? result.output : "",
      recentLogLines
    };

    writeMorningReports({
      runsDir: opts.runsDir,
      docsDir: join(REPO_ROOT, "docs"),
      summary
    });
    appendShiftLog(
      opts.runsDir,
      "report",
      `cycle ${cycle}: updated morning-report.md and docs/index.html (elapsed ${(summary.elapsedMs / 60000).toFixed(1)}m)`
    );

    if (Date.now() >= targetEndMs) break;
    cycle += 1;
    const sleepMs = Math.max(10_000, Math.min(opts.cycleMinutes * 60_000, targetEndMs - Date.now()));
    appendShiftLog(
      opts.runsDir,
      "schedule",
      `sleeping ${(sleepMs / 60000).toFixed(1)}m until cycle ${cycle}`
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, sleepMs));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runCli();
}
