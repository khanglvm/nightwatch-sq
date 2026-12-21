import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NightShiftMemory } from "../src/omega-memory.mjs";
import { applyGuardedFix, runTargetTests } from "../src/patch-guard.mjs";
import { runPullThePlugVerification } from "../src/pull-the-plug-demo.mjs";
import { buildMorningReportHtml, buildMorningReportMarkdown, dedupeNeedsHuman, writeMorningReports } from "../src/render-morning-report.mjs";
import { fetchSonarCloudStatus, scanLocalSource } from "../src/sonar-client.mjs";

function makeTempDir(prefix) {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("scanLocalSource detects SonarJS-equivalent smells accurately", () => {
  const dir = makeTempDir("nw-scan");
  try {
    writeFileSync(
      join(dir, "sample.mjs"),
      'export function f(a, b) {\n  var x = 1;\n  if (a === true && b == "1") return x;\n  // TODO revisit later\n  return 0;\n}\n'
    );
    const res = scanLocalSource(dir);
    assert.equal(res.scannedFiles, 1);
    const rules = new Set(res.issues.map((i) => i.rule));
    assert.ok(rules.has("javascript:S2589"));
    assert.ok(rules.has("javascript:S1440"));
    assert.ok(rules.has("javascript:S3504"));
    assert.ok(rules.has("javascript:S1135"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyGuardedFix fixes safe smell and rolls back when tests fail", () => {
  const dir = makeTempDir("nw-guard");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(
      join(dir, "src", "check.mjs"),
      'export function isOk(flag, code) {\n  return flag === true && code == "200";\n}\n'
    );
    // Test intentionally asserts loose string/number coercion on code == "200" so S1440 triggers honest rollback!
    writeFileSync(
      join(dir, "tests", "check.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { isOk } from "../src/check.mjs";\ntest("coercion contract", () => { assert.equal(isOk(true, 200), true); });\n'
    );

    const before = scanLocalSource(join(dir, "src"));
    const s2589 = before.issues.find((i) => i.rule === "javascript:S2589");
    const s1440 = before.issues.find((i) => i.rule === "javascript:S1440");

    const fixRes = applyGuardedFix({ repoDir: dir, issue: { ...s2589, file: "src/check.mjs" } });
    assert.equal(fixRes.status, "FIXED_VERIFIED");

    const rollbackRes = applyGuardedFix({ repoDir: dir, issue: { ...s1440, file: "src/check.mjs" } });
    assert.equal(rollbackRes.status, "ROLLED_BACK");

    const postTests = runTargetTests(dir);
    assert.equal(postTests.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NightShiftMemory persists verified fixes and quarantined rollbacks across instances", async () => {
  const dir = makeTempDir("nw-mem");
  try {
    const file = join(dir, "omega-memory.json");
    const m1 = new NightShiftMemory(file);
    await m1.rememberFix({
      issueKey: "k1",
      rule: "javascript:S2589",
      file: "src/a.mjs",
      summary: "removed redundant boolean literal",
      verified: true
    });
    await m1.rememberFix({
      issueKey: "k2",
      rule: "javascript:S1440",
      file: "src/b.mjs",
      summary: "rolled back strict equality change",
      verified: false
    });

    const m2 = new NightShiftMemory(file);
    const states = await m2.getKnownIssueStates();
    assert.equal(states.fixed.has("k1"), true);
    assert.equal(states.quarantined.has("k2"), true);
    assert.ok(states.totalRecords >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchSonarCloudStatus handles mocked SonarQube Cloud responses cleanly", async () => {
  const mockFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (url.includes("project_status")) return { projectStatus: { status: "OK", conditions: [] } };
      if (url.includes("issues/search")) return { issues: [] };
      return { component: { measures: [{ metric: "bugs", value: "0" }] } };
    }
  });
  const res = await fetchSonarCloudStatus({ projectKey: "khanglvm_nightwatch-sq", fetchImpl: mockFetch });
  assert.equal(res.reachable, true);
  assert.equal(res.qualityGate, "OK");
  assert.equal(res.measures.bugs, "0");
});

test("Morning report generators produce accessible HTML and structured Markdown", () => {
  const summary = {
    generatedAt: "2026-12-21T10:00:00Z",
    projectKey: "khanglvm_nightwatch-sq",
    elapsedMs: 22_000_000,
    cyclesCompleted: 24,
    crashRecoveries: 1,
    tirionSessions: 24,
    memoryRecords: 30,
    qualityGate: "OK",
    testsPassed: true,
    passedTests: 8,
    failedTests: 0,
    secretsClean: true,
    fixed: [{ rule: "javascript:S2589", file: "src/a.mjs", reason: "Simplified boolean check." }],
    rolledBack: [{ rule: "javascript:S1440", file: "src/b.mjs", reason: "Test relied on coercion; restored." }],
    needsHuman: [{ rule: "javascript:S1135", file: "src/a.mjs", line: 8, message: "Unlinked TODO." }],
    agentNarrative: "All 24 overnight cycles completed cleanly with 1 verified crash recovery.",
    recentLogLines: ["2026-12-21T03:12:00Z  [system    ]  process stopped (SIGKILL)"]
  };
  const md = buildMorningReportMarkdown(summary);
  const html = buildMorningReportHtml(summary);
  assert.ok(md.includes("SonarQube Quality Gate:"));
  assert.ok(md.includes("Honest rollbacks"));
  assert.ok(html.includes('meta name="color-scheme" content="light dark"'));
  assert.ok(html.includes('role="region"'));
  assert.ok(html.includes("container-type: inline-size"));
});

test("writeMorningReports writes reports safely and blocks path traversal", () => {
  const dir = makeTempDir("nw-reports");
  try {
    const runsDir = join(dir, "runs");
    const docsDir = join(dir, "docs");
    const summary = {
      generatedAt: "2026-12-21T10:05:00Z",
      projectKey: "khanglvm_nightwatch-sq",
      elapsedMs: 120_000,
      cyclesCompleted: 2,
      crashRecoveries: 1,
      tirionSessions: 2,
      memoryRecords: 4,
      qualityGate: "OK",
      testsPassed: true,
      passedTests: 9,
      failedTests: 0,
      secretsClean: true,
      fixed: [],
      rolledBack: [],
      needsHuman: [],
      agentNarrative: "Clean shift.",
      recentLogLines: ["2026-12-21T10:05:00Z  [sonarqube ]  gate=OK"]
    };
    const out = writeMorningReports({ runsDir, docsDir, summary, allowedRoot: dir });
    assert.ok(out.mdPath.endsWith("morning-report.md"));
    assert.ok(out.htmlPath.endsWith("morning-report.html"));
    assert.throws(
      () => writeMorningReports({ runsDir: join(dir, "..", "escape"), docsDir, summary, allowedRoot: dir }),
      RangeError
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyGuardedFix covers var-to-let, false-literal simplification, and trailing-slash Sonar host", async () => {
  const dir = makeTempDir("nw-cov");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(
      join(dir, "src", "legacy.mjs"),
      "export function check(a) {\n  var ready = a === false;\n  return !ready;\n}\n"
    );
    writeFileSync(
      join(dir, "tests", "legacy.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { check } from "../src/legacy.mjs";\ntest("ok", () => { assert.equal(check(true), true); assert.equal(check(false), false); });\n'
    );
    const s3504 = applyGuardedFix({ repoDir: dir, issue: { key: "v1", rule: "javascript:S3504", file: "src/legacy.mjs" } });
    assert.equal(s3504.status, "FIXED_VERIFIED");
    const s2589 = applyGuardedFix({ repoDir: dir, issue: { key: "v2", rule: "javascript:S2589", file: "src/legacy.mjs" } });
    assert.equal(s2589.status, "FIXED_VERIFIED");
    const res = await fetchSonarCloudStatus({
      projectKey: "khanglvm_nightwatch-sq",
      hostUrl: "https://sonarcloud.io///",
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" }, issues: [], component: { measures: [] } }) })
    });
    assert.equal(res.qualityGate, "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pull-the-plug SIGKILL test resumes from checkpoint without repeating Steps 1-2", async () => {
  const dir = makeTempDir("nw-plug");
  try {
    const report = await runPullThePlugVerification({
      runsDir: dir,
      skipLiveTirion: true
    });
    assert.equal(report.crashSignal, "SIGKILL");
    assert.equal(report.resumedStatus, "succeeded");
    assert.equal(report.counts.sonar_scout, 1);
    assert.equal(report.counts.memory_filter, 1);
    assert.equal(report.counts.tirion_diagnose, 2);
    assert.equal(report.counts.apply_and_verify, 1);
    assert.equal(report.counts.quality_gate_check, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dedupeNeedsHuman collapses repeated observations and detects verified pull-the-plug recovery", () => {
  const collapsed = dedupeNeedsHuman([
    { rule: "javascript:S1135", file: "src/a.mjs", line: 8, message: "Unlinked TODO." },
    { rule: "javascript:S1135", file: "src/a.mjs", line: 8, message: "Unlinked TODO." },
    { rule: "javascript:S1135", file: "src/b.mjs", line: 3, message: "Other TODO." }
  ]);
  assert.equal(collapsed.length, 2);
  assert.match(collapsed[0].message, /observed across 2 cycles/);
  assert.equal(collapsed[1].message, "Other TODO.");

  const dir = makeTempDir("nw-dedupe");
  try {
    const runsDir = join(dir, "runs");
    mkdirSync(join(runsDir, "pull-the-plug"), { recursive: true });
    writeFileSync(
      join(runsDir, "pull-the-plug", "checkpoint.json"),
      JSON.stringify({ checkpoint: { phase: "finished" } })
    );
    const summary = {
      generatedAt: "2026-12-21T16:40:00Z",
      projectKey: "khanglvm_nightwatch-sq",
      elapsedMs: 23_400_000,
      cyclesCompleted: 20,
      crashRecoveries: 0,
      tirionSessions: 20,
      memoryRecords: 23,
      qualityGate: "OK",
      testsPassed: true,
      passedTests: 4,
      failedTests: 0,
      secretsClean: true,
      fixed: [],
      rolledBack: [],
      needsHuman: [
        { rule: "javascript:S1135", file: "src/a.mjs", line: 8, message: "Unlinked TODO." },
        { rule: "javascript:S1135", file: "src/a.mjs", line: 8, message: "Unlinked TODO." }
      ],
      agentNarrative: "Shift complete.",
      recentLogLines: ["2026-12-21T16:39:16Z  [report    ]  cycle 20 complete"]
    };
    const out = writeMorningReports({ runsDir, docsDir: join(dir, "docs"), summary, allowedRoot: dir });
    assert.ok(out.mdPath.endsWith("morning-report.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
