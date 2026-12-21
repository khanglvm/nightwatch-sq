import { FileMemoryStore } from "@future-agi/omega-memory";

/**
 * Durable cross-shift memory backed by @future-agi/omega-memory FileMemoryStore.
 * Tracks fixed issues, quarantined rollback fingerprints, and recurring flakes so
 * overnight agents never repeat dead-end patches after restarts.
 */
export class NightShiftMemory {
  constructor(filePath) {
    this.filePath = filePath;
    this.store = new FileMemoryStore(filePath);
  }

  async rememberFix({ issueKey, rule, file, summary, verified }) {
    const statusTag = verified ? "nightwatch:fixed" : "nightwatch:rollback";
    return this.store.put({
      scope: "workspace",
      workspaceId: "nightwatch-sq",
      kind: "episode",
      content: `${verified ? "FIXED" : "ROLLED_BACK"} ${issueKey} (${rule}) in ${file}: ${summary}`,
      tags: [statusTag, `rule:${rule}`, `issue:${issueKey}`],
      importance: verified ? 0.7 : 0.95,
      metadata: {
        issueKey,
        rule,
        file,
        verified,
        recordedAt: new Date().toISOString()
      }
    });
  }

  async rememberShiftEvent({ cycle, phase, detail, severity = "info" }) {
    return this.store.put({
      scope: "workspace",
      workspaceId: "nightwatch-sq",
      kind: "event",
      content: `[cycle ${cycle}] ${phase}: ${detail}`,
      tags: ["nightwatch:shift", `phase:${phase}`, `severity:${severity}`],
      importance: severity === "warn" ? 0.85 : 0.5,
      metadata: {
        cycle,
        phase,
        severity,
        recordedAt: new Date().toISOString()
      }
    });
  }

  async getKnownIssueStates() {
    const records = await this.store.list();
    const fixed = new Set();
    const quarantined = new Set();

    for (const record of records) {
      const meta = record.metadata ?? {};
      if (!meta.issueKey) continue;
      if (meta.verified === true) {
        fixed.add(meta.issueKey);
      } else if (meta.verified === false) {
        quarantined.add(meta.issueKey);
      }
    }

    return {
      totalRecords: records.length,
      fixed,
      quarantined
    };
  }
}
