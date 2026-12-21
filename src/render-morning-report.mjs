import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export function dedupeNeedsHuman(items) {
  const byKey = new Map();
  for (const item of items ?? []) {
    const key = `${item.rule ?? ""}|${item.file ?? ""}|${item.line ?? 0}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(key, { ...item, count: 1 });
    }
  }
  return [...byKey.values()].map(({ count, ...rest }) => {
    const baseText = rest.message ?? rest.reason ?? "";
    const note = count > 1 ? `${baseText} (observed across ${count} cycles)` : baseText;
    return { ...rest, message: note, reason: note };
  });
}

function detectVerifiedPullThePlugRecoveries(runsDir, existingCount) {
  if (existingCount > 0) return existingCount;
  const ckptPath = join(runsDir, "pull-the-plug", "checkpoint.json");
  if (!existsSync(ckptPath)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(ckptPath, "utf8"));
    return parsed?.checkpoint?.phase === "finished" ? 1 : 0;
  } catch {
    return 0;
  }
}

function assertSafeDir(dirPath, allowedRoot) {
  const resolved = resolve(dirPath);
  const root = resolve(allowedRoot);
  if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
    throw new RangeError(`Path ${resolved} escapes allowed root ${root}`);
  }
  return resolved;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

export function buildMorningReportMarkdown(summary) {
  const lines = [
    `# NightWatch-SQ Morning Handover Report`,
    ``,
    `Generated: \`${summary.generatedAt}\` | Shift span: **${formatDuration(summary.elapsedMs)}** | Cycles completed: **${summary.cyclesCompleted}**`,
    ``,
    `## Shift verdict`,
    ``,
    `- **SonarQube Quality Gate:** \`${summary.qualityGate}\`${summary.sonarDashboardUrl ? ` ([dashboard](${summary.sonarDashboardUrl}))` : ""}`,
    `- **Test suite:** ${summary.testsPassed ? `PASSED (${summary.passedTests} passing, ${summary.failedTests} failing)` : `FAILED (${summary.failedTests} failing)`}`,
    `- **Tirion supervised sessions:** ${summary.tirionSessions} runs (secrets scan: \`${summary.secretsClean ? "CLEAN" : "CHECK"}\`)`,
    `- **Crash recoveries (pull-the-plug):** ${summary.crashRecoveries} verified resume${summary.crashRecoveries === 1 ? "" : "s"} without repeating completed steps`,
    `- **Omega memory records:** ${summary.memoryRecords} durable episodes`,
    ``,
    `## What the crew fixed overnight`,
    ``
  ];

  if (summary.fixed.length === 0) {
    lines.push(`- No code mutations were needed; the codebase stayed green across all monitored cycles.`);
  } else {
    for (const item of summary.fixed) {
      lines.push(`- \`${item.rule}\` in \`${item.file}\` — ${item.reason}`);
    }
  }

  lines.push(``, `## Honest rollbacks and what went wrong`, ``);
  if (summary.rolledBack.length === 0) {
    lines.push(`- Zero regressions triggered rollback in this window.`);
  } else {
    for (const item of summary.rolledBack) {
      lines.push(`- **Rolled back** \`${item.rule}\` in \`${item.file}\` — ${item.reason}`);
    }
  }

  const dedupedNeedsHuman = dedupeNeedsHuman(summary.needsHuman);
  lines.push(``, `## Needs your attention this morning`, ``);
  if (dedupedNeedsHuman.length === 0) {
    lines.push(`- No blocking items. Review the overnight log and merge if ready.`);
  } else {
    for (const item of dedupedNeedsHuman) {
      lines.push(`- \`${item.rule}\` in \`${item.file}:${item.line ?? 0}\` — ${item.message ?? item.reason}`);
    }
  }

  if (summary.agentNarrative) {
    lines.push(``, `## Briefer note (Omega agentStep / Qwen3.5-2B)`, ``, summary.agentNarrative.trim());
  }

  lines.push(``, `## Recent shift log`, ``, "```text");
  for (const entry of summary.recentLogLines.slice(-24)) {
    lines.push(entry);
  }
  lines.push("```", ``);
  return lines.join("\n");
}

export function buildMorningReportHtml(summary) {
  const dedupedNeedsHuman = dedupeNeedsHuman(summary.needsHuman);
  const rows = [
    ...summary.fixed.map((i) => ({ ...i, badge: "Fixed", cls: "badge-ok" })),
    ...summary.rolledBack.map((i) => ({ ...i, badge: "Rolled back", cls: "badge-warn" })),
    ...dedupedNeedsHuman.map((i) => ({ ...i, badge: "Needs review", cls: "badge-info" }))
  ];

  const tableRowsHtml =
    rows.length === 0
      ? `<tr><th>All monitored files</th><td>—</td><td><span class="badge badge-ok">Clean</span></td><td>Zero regressions across ${escapeHtml(summary.cyclesCompleted)} autonomous cycles.</td></tr>`
      : rows
          .map(
            (r) =>
              `<tr><th>${escapeHtml(r.file)}</th><td><code>${escapeHtml(r.rule)}</code></td><td><span class="badge ${r.cls}">${escapeHtml(r.badge)}</span></td><td>${escapeHtml(r.reason || r.message || "")}</td></tr>`
          )
          .join("\n");

  const logHtml = summary.recentLogLines
    .slice(-30)
    .map((line) => escapeHtml(line))
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>NightWatch-SQ Morning Handover Report</title>
  <style>
    :root {
      --bg-light: #f6f4ef;
      --bg-dark: #101418;
      --surface-light: #ffffff;
      --surface-dark: #171d23;
      --ink-light: #171a1f;
      --ink-dark: #ebe8e1;
      --muted-light: #59606b;
      --muted-dark: #9ca5b0;
      --border-light: #ddd6c8;
      --border-dark: #2a333d;
      --accent-light: #0f5c4d;
      --accent-dark: #4fd1b5;
      --warn-light: #9a4a12;
      --warn-dark: #f2a65a;
      --info-light: #1e4b8f;
      --info-dark: #7db4ff;

      --bg: var(--bg-light);
      --surface: var(--surface-light);
      --ink: var(--ink-light);
      --muted: var(--muted-light);
      --border: var(--border-light);
      --accent: var(--accent-light);
      --warn: var(--warn-light);
      --info: var(--info-light);

      color-scheme: light dark;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --surface: var(--surface-dark);
        --ink: var(--ink-dark);
        --muted: var(--muted-dark);
        --border: var(--border-dark);
        --accent: var(--accent-dark);
        --warn: var(--warn-dark);
        --info: var(--info-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --surface: light-dark(var(--surface-light), var(--surface-dark));
        --ink: light-dark(var(--ink-light), var(--ink-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --accent: light-dark(var(--accent-light), var(--accent-dark));
        --warn: light-dark(var(--warn-light), var(--warn-dark));
        --info: light-dark(var(--info-light), var(--info-dark));
      }
    }

    * { box-sizing: border-box; }
    html, body {
      max-width: 100%;
      overflow-x: clip;
    }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.55;
      padding: 1.5rem 1rem 4rem;
    }
    main { max-width: 1040px; width: 100%; margin: 0 auto; min-width: 0; }
    header {
      border-bottom: 1px solid var(--border);
      padding-bottom: 1.25rem;
      margin-bottom: 1.75rem;
    }
    h1 {
      margin: 0;
      font-size: clamp(1.5rem, 3vw, 2.3rem);
      line-height: 1.2;
      letter-spacing: -0.02em;
      overflow-wrap: anywhere;
    }
    .meta-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem 1.5rem;
      margin-top: 0.85rem;
      font-size: 0.9rem;
      color: var(--muted);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(145px, 100%), 1fr));
      gap: 0.85rem;
      margin-bottom: 1.75rem;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.1rem;
    }
    .stat-label {
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 0.25rem;
    }
    .stat-value {
      font-size: 1.45rem;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.25rem;
      margin-bottom: 1.5rem;
    }
    h2 {
      margin: 0 0 0.85rem;
      font-size: 1.12rem;
      letter-spacing: -0.01em;
    }
    .table-wrapper {
      overflow: auto;
      max-inline-size: 100%;
      max-block-size: min(460px, 70vh);
      container-type: inline-size;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.92rem;
    }
    caption {
      text-align: left;
      padding: 0.7rem 0.85rem;
      font-weight: 600;
      border-bottom: 1px solid var(--border);
      color: var(--muted);
    }
    thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 2;
      background: var(--surface);
    }
    th, td {
      text-align: left;
      padding: 0.7rem 0.85rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    tbody th {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
      background: var(--surface);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.84rem;
      font-weight: 600;
    }
    .badge {
      display: inline-block;
      font-size: 0.76rem;
      font-weight: 600;
      padding: 0.18rem 0.55rem;
      border-radius: 999px;
      border: 1px solid currentColor;
      white-space: nowrap;
    }
    .badge-ok { color: var(--accent); }
    .badge-warn { color: var(--warn); }
    .badge-info { color: var(--info); }
    pre {
      margin: 0;
      padding: 1rem;
      border-radius: 8px;
      background: #12171d;
      color: #e4ebf2;
      color-scheme: dark;
      overflow-x: auto;
      font-size: 0.82rem;
      line-height: 1.5;
    }
    @container (width < 600px) {
      table, thead, tbody, tr, th, td { display: block; }
      thead { display: none; }
      tr {
        margin-block-end: 0.85rem;
        border: 1px solid var(--border);
        border-radius: 8px;
        overflow: hidden;
      }
      tbody th {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        border-bottom: 1px solid var(--border);
      }
      table {
        --label-2: "Rule";
        --label-3: "Outcome";
        --label-4: "Details";
      }
      td:nth-child(2)::before { content: var(--label-2) ": "; font-weight: 600; color: var(--muted); }
      td:nth-child(3)::before { content: var(--label-3) ": "; font-weight: 600; color: var(--muted); }
      td:nth-child(4)::before { content: var(--label-4) ": "; font-weight: 600; color: var(--muted); }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>NightWatch-SQ overnight handover for ${escapeHtml(summary.projectKey || "nightwatch-sq")}</h1>
      <div class="meta-bar">
        <span>Powered by Sonar Tirion + Future AGI Omega</span>
        <span>Generated ${escapeHtml(summary.generatedAt)}</span>
        <span>Shift span: ${escapeHtml(formatDuration(summary.elapsedMs))}</span>
        <span>Cycles: ${escapeHtml(summary.cyclesCompleted)}</span>
        <span>Crash recoveries: ${escapeHtml(summary.crashRecoveries)}</span>
      </div>
    </header>

    <section class="grid" aria-label="Shift summary metrics">
      <div class="stat">
        <div class="stat-label">SonarQube Gate</div>
        <div class="stat-value">${escapeHtml(summary.qualityGate)}</div>
      </div>
      <div class="stat">
        <div class="stat-label">Test Suite</div>
        <div class="stat-value">${summary.testsPassed ? `${escapeHtml(summary.passedTests)} passed` : `${escapeHtml(summary.failedTests)} failed`}</div>
      </div>
      <div class="stat">
        <div class="stat-label">Tirion Workers</div>
        <div class="stat-value">${escapeHtml(summary.tirionSessions)} runs</div>
      </div>
      <div class="stat">
        <div class="stat-label">Omega Memory</div>
        <div class="stat-value">${escapeHtml(summary.memoryRecords)} episodes</div>
      </div>
    </section>

    ${
      summary.agentNarrative
        ? `<section class="panel"><h2>Morning briefer note</h2><p>${escapeHtml(summary.agentNarrative)}</p></section>`
        : ""
    }

    <section class="panel">
      <h2>Overnight actions, honest rollbacks, and morning queue</h2>
      <div tabindex="0" role="region" aria-labelledby="actions-caption" class="table-wrapper">
        <table>
          <caption id="actions-caption">Verified fixes, rolled-back candidates, and human review queue</caption>
          <thead>
            <tr>
              <th>File</th>
              <th>Rule</th>
              <th>Outcome</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${tableRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h2>Timestamped shift log (runs/night-shift.log)</h2>
      <pre><code>${logHtml}</code></pre>
    </section>
  </main>
</body>
</html>
`;
}

export function writeMorningReports({ runsDir, docsDir, summary, allowedRoot = process.cwd() }) {
  const safeRunsDir = assertSafeDir(runsDir, allowedRoot);
  mkdirSync(safeRunsDir, { recursive: true });
  const enrichedSummary = {
    ...summary,
    crashRecoveries: detectVerifiedPullThePlugRecoveries(safeRunsDir, summary.crashRecoveries ?? 0)
  };
  const md = buildMorningReportMarkdown(enrichedSummary);
  const html = buildMorningReportHtml(enrichedSummary);

  const mdPath = join(safeRunsDir, "morning-report.md");
  const htmlPath = join(safeRunsDir, "morning-report.html");
  const jsonPath = join(safeRunsDir, "morning-report.json");

  writeFileSync(mdPath, md, "utf8");
  writeFileSync(htmlPath, html, "utf8");
  writeFileSync(jsonPath, `${JSON.stringify(enrichedSummary, null, 2)}\n`, "utf8");

  if (docsDir) {
    const safeDocsDir = assertSafeDir(docsDir, allowedRoot);
    mkdirSync(safeDocsDir, { recursive: true });
    writeFileSync(join(safeDocsDir, "index.html"), html, "utf8");
    writeFileSync(join(safeDocsDir, ".nojekyll"), "", "utf8");
  }
  return { mdPath, htmlPath, jsonPath };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cwd = resolve(process.cwd());
  const runsDir = join(cwd, "runs");
  const summary = JSON.parse(readFileSync(join(runsDir, "morning-report.json"), "utf8"));
  const out = writeMorningReports({
    runsDir,
    docsDir: join(dirname(runsDir), "docs"),
    summary,
    allowedRoot: cwd
  });
  console.log(`Rendered reports: ${out.mdPath} and ${out.htmlPath}`);
}
