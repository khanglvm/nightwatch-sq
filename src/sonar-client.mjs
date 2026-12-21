import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const DEFAULT_SONAR_HOST = "https://sonarcloud.io";

const STATIC_RULES = [
  {
    id: "javascript:S2589",
    severity: "MAJOR",
    category: "BUG_RISK",
    safeAutofix: true,
    description: "Remove redundant boolean equality literal (`=== true` / `=== false`).",
    pattern: /\b([A-Za-z_$][\w$.]{0,60})[ \t]{0,4}===[ \t]{0,4}(true|false)\b/g
  },
  {
    id: "javascript:S1440",
    severity: "MAJOR",
    category: "BUG_RISK",
    safeAutofix: true,
    description: "Replace loose equality (`==` / `!=`) with strict equality (`===` / `!==`).",
    pattern: /(?<![=!<>])([=!])=(?!=)[ \t]{0,4}(?!null\b|undefined\b)/g
  },
  {
    id: "javascript:S3504",
    severity: "MINOR",
    category: "CODE_SMELL",
    safeAutofix: true,
    description: "Replace legacy `var` declaration with block-scoped `const` or `let`.",
    pattern: /^[ \t]{0,16}var[ \t]{1,4}([A-Za-z_$][\w$]{0,60})[ \t]{0,4}=/gm
  },
  {
    id: "javascript:S1135",
    severity: "INFO",
    category: "CODE_SMELL",
    safeAutofix: false,
    description: "Track unlinked TODO comment without an issue reference.",
    pattern: /\/\/\s*TODO(?!\(#\d+\))/g
  }
];

function walkJsFiles(rootDir, out = []) {
  for (const entry of readdirSync(rootDir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "fixtures") continue;
    const full = join(rootDir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      walkJsFiles(full, out);
    } else if ([".mjs", ".js", ".ts"].includes(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Scans local JavaScript/ESM files for deterministic SonarJS-equivalent code smells.
 */
export function scanLocalSource(targetDir) {
  const files = walkJsFiles(targetDir);
  const issues = [];

  for (const filePath of files) {
    const content = readFileSync(filePath, "utf8");
    const relPath = relative(targetDir, filePath);

    for (const rule of STATIC_RULES) {
      rule.pattern.lastIndex = 0;
      let match = rule.pattern.exec(content);
      while (match !== null) {
        const line = lineNumberAt(content, match.index);
        issues.push({
          key: `local:${rule.id}:${relPath}:${line}`,
          rule: rule.id,
          severity: rule.severity,
          category: rule.category,
          safeAutofix: rule.safeAutofix,
          file: relPath,
          line,
          snippet: match[0].trim(),
          message: rule.description
        });
        match = rule.pattern.exec(content);
      }
    }
  }

  return { scannedFiles: files.length, issues };
}

/**
 * Queries live SonarQube Cloud Web API for project quality gate status and open issues.
 */
export async function fetchSonarCloudStatus({
  projectKey,
  hostUrl = DEFAULT_SONAR_HOST,
  token = "",
  fetchImpl = globalThis.fetch
} = {}) {
  if (!projectKey) {
    return {
      configured: false,
      reachable: false,
      qualityGate: "NOT_CONFIGURED",
      openIssues: [],
      measures: {},
      checkedAt: new Date().toISOString()
    };
  }

  const headers = { Accept: "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let base = hostUrl;
  while (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  const encodedKey = encodeURIComponent(projectKey);

  try {
    const [gateRes, issuesRes, measuresRes] = await Promise.all([
      fetchImpl(`${base}/api/qualitygates/project_status?projectKey=${encodedKey}`, { headers }),
      fetchImpl(`${base}/api/issues/search?componentKeys=${encodedKey}&resolved=false&ps=25`, { headers }),
      fetchImpl(
        `${base}/api/measures/component?component=${encodedKey}&metricKeys=bugs,vulnerabilities,code_smells,security_hotspots,sqale_rating`,
        { headers }
      )
    ]);

    if (!gateRes.ok) {
      return {
        configured: true,
        reachable: false,
        httpStatus: gateRes.status,
        qualityGate: "UNAVAILABLE",
        openIssues: [],
        measures: {},
        checkedAt: new Date().toISOString()
      };
    }

    const gateJson = await gateRes.json();
    const issuesJson = issuesRes.ok ? await issuesRes.json() : { issues: [] };
    const measuresJson = measuresRes.ok ? await measuresRes.json() : { component: { measures: [] } };

    const measures = {};
    for (const item of measuresJson.component?.measures ?? []) {
      measures[item.metric] = item.value;
    }

    return {
      configured: true,
      reachable: true,
      projectKey,
      dashboardUrl: `${base}/summary/overall?id=${encodedKey}`,
      qualityGate: gateJson.projectStatus?.status ?? "NONE",
      conditions: gateJson.projectStatus?.conditions ?? [],
      openIssues: (issuesJson.issues ?? []).map((issue) => ({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        file: issue.component,
        line: issue.line ?? 0,
        message: issue.message,
        safeAutofix: issue.severity !== "BLOCKER"
      })),
      measures,
      checkedAt: new Date().toISOString()
    };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
      qualityGate: "ERROR",
      openIssues: [],
      measures: {},
      checkedAt: new Date().toISOString()
    };
  }
}
