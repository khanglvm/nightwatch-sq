import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function resolveTestArgs(repoDir, testArgs) {
  if (Array.isArray(testArgs) && testArgs.length > 0) {
    return testArgs;
  }
  const testsDir = join(repoDir, "tests");
  if (existsSync(testsDir)) {
    const files = readdirSync(testsDir)
      .filter((name) => name.endsWith(".test.mjs") || name.endsWith(".test.js"))
      .sort()
      .map((name) => join("tests", name));
    if (files.length > 0) {
      return ["--test", ...files];
    }
  }
  return ["--test"];
}

function cleanChildEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Applies one deterministic SonarJS remediation to a file and verifies the test suite.
 * If tests fail after patching, the original file is restored verbatim and an honest
 * rollback record is returned.
 */
export function applyGuardedFix({ repoDir, issue, testArgs = null }) {
  const fullPath = join(repoDir, issue.file);
  const original = readFileSync(fullPath, "utf8");
  let patched = original;

  if (issue.rule === "javascript:S2589") {
    patched = patched.replaceAll(/\b([A-Za-z_$][\w$.]{0,60})[ \t]{0,4}===[ \t]{0,4}true\b/g, "$1");
    patched = patched.replaceAll(/\b([A-Za-z_$][\w$.]{0,60})[ \t]{0,4}===[ \t]{0,4}false\b/g, "!$1");
  } else if (issue.rule === "javascript:S1440") {
    patched = patched.replaceAll(/(?<![=!<>])==(?!=)[ \t]{0,4}(?!null\b|undefined\b)/g, "=== ");
    patched = patched.replaceAll(/(?<![=!<>])!=(?!=)[ \t]{0,4}(?!null\b|undefined\b)/g, "!== ");
  } else if (issue.rule === "javascript:S3504") {
    patched = patched.replaceAll(/^([ \t]{0,16})var[ \t]{1,4}([A-Za-z_$][\w$]{0,60})[ \t]{0,4}=/gm, "$1let $2 =");
  } else {
    return {
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      status: "NEEDS_HUMAN",
      reason: "Rule requires human context before modifying source."
    };
  }

  if (patched === original) {
    return {
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      status: "NO_OP",
      reason: "No matching pattern remained in file."
    };
  }

  writeFileSync(fullPath, patched, "utf8");
  const args = resolveTestArgs(repoDir, testArgs);
  const testRun = spawnSync(process.execPath, args, {
    cwd: repoDir,
    env: cleanChildEnv(),
    encoding: "utf8",
    timeout: 30_000
  });

  if (testRun.status === 0) {
    return {
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      status: "FIXED_VERIFIED",
      reason: `Applied ${issue.rule} remediation and verified test suite passed.`
    };
  }

  writeFileSync(fullPath, original, "utf8");
  return {
    issueKey: issue.key,
    rule: issue.rule,
    file: issue.file,
    status: "ROLLED_BACK",
    reason: `Test suite failed after ${issue.rule} edit (exit ${testRun.status}); restored original file.`,
    failureExcerpt: (testRun.stderr || testRun.stdout || "").trim().slice(0, 240)
  };
}

/**
 * Runs the target repository test suite and returns structured pass/fail metrics.
 */
export function runTargetTests(repoDir, testArgs = null) {
  const started = Date.now();
  const args = resolveTestArgs(repoDir, testArgs);
  const run = spawnSync(process.execPath, args, {
    cwd: repoDir,
    env: cleanChildEnv(),
    encoding: "utf8",
    timeout: 60_000
  });
  const output = `${run.stdout || ""}\n${run.stderr || ""}`.trim();
  const passMatch = /pass\s+(\d+)/i.exec(output);
  const failMatch = /fail\s+(\d+)/i.exec(output);

  return {
    passed: run.status === 0,
    exitCode: run.status ?? -1,
    durationMs: Date.now() - started,
    passedCount: passMatch ? Number(passMatch[1]) : 0,
    failedCount: failMatch ? Number(failMatch[1]) : 0,
    excerpt: output.slice(-400)
  };
}
