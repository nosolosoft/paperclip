// Fork contract: server startup must keep wiring the fork's background workers.
// A merge can drop these lines without any git conflict (the pieces are still
// defined, just never started). This checks the startup file itself: each
// worker must be constructed AND driven from index.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");

describe("fork contract: startup wiring (server/src/index.ts)", () => {
  it("registers the stale issue-wake sweep and runs cancelStaleIssueWakeups from it", () => {
    const reg = source.indexOf("deliveryWork.register(DELIVERY_QUEUES.staleIssueWakeups");
    expect(reg).toBeGreaterThan(-1);
    expect(source.slice(reg, reg + 600)).toContain("heartbeat.cancelStaleIssueWakeups(");
  });

  it.each([
    ["qaBaseWatcher", "qaBaseWatcherService("],
    ["qaMergeGate", "qaMergeGateService("],
    ["qaIntegrationRunner", "qaIntegrationRunnerService("],
    ["pullRequestMergeWaits", "pullRequestMergeWaitService("],
  ])("constructs %s and uses it after construction", (name, factory) => {
    const at = source.indexOf(factory);
    expect(at).toBeGreaterThan(-1);
    const uses = source.slice(at + factory.length).split(new RegExp(`\\b${name}\\s*\\.`)).length - 1;
    expect(uses).toBeGreaterThan(0);
  });

  it("throttles the QA merge-gate sweep with its interval constant", () => {
    expect(source).toContain("QA_MERGE_GATE_SWEEP_INTERVAL_MS");
    expect(source).toMatch(/Date\.now\(\) - lastQaMergeGateSweepAt < QA_MERGE_GATE_SWEEP_INTERVAL_MS/);
  });
});
