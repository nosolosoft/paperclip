/**
 * Read-only inventory of terminal execution workspaces the reaper would act on.
 *
 * Usage: pnpm --filter @paperclipai/server reaper:inventory
 *
 * Connects with the same resolution as migrations (DATABASE_URL, or the embedded
 * PostgreSQL instance; an already-running embedded instance is reused). The service
 * is constructed with workspaceReaperDeleteEnabled=false and only
 * inventoryTerminalWorkspaces() is called, which performs no DB writes and no git fetch.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "@paperclipai/db";
import { resolveMigrationConnection } from "@paperclipai/db/migration-runtime";
import { executionWorkspaceService } from "../src/services/execution-workspaces.js";

const exec = promisify(execFile);

type Orphan = { path: string; branch: string | null; repo: string; sizeBytes: number | null };

/** Git worktrees under `.paperclip/worktrees/` of project checkouts that no execution workspace row references. */
async function findOrphanWorktrees(db: Db): Promise<Orphan[]> {
  const projectRows = await db.execute(sql`select distinct cwd from project_workspaces where cwd is not null`);
  const knownRows = await db.execute(sql`select cwd, provider_ref from execution_workspaces`);
  const known = new Set<string>();
  for (const row of knownRows as unknown as Array<{ cwd: string | null; provider_ref: string | null }>) {
    if (row.cwd) known.add(path.resolve(row.cwd));
    if (row.provider_ref) known.add(path.resolve(row.provider_ref));
  }
  const orphans: Orphan[] = [];
  const seen = new Set<string>();
  for (const { cwd } of projectRows as unknown as Array<{ cwd: string }>) {
    if (!existsSync(path.join(cwd, ".git"))) continue;
    const listing = await exec("git", ["-C", cwd, "worktree", "list", "--porcelain"], { maxBuffer: 16 * 1024 * 1024 })
      .then((result) => result.stdout).catch(() => "");
    for (const block of listing.split("\n\n")) {
      const worktree = /^worktree (.+)$/m.exec(block)?.[1];
      if (!worktree || !worktree.includes(`${path.sep}.paperclip${path.sep}worktrees${path.sep}`)) continue;
      const resolved = path.resolve(worktree);
      if (known.has(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null;
      const sizeBytes = await exec("du", ["-sb", resolved])
        .then((result) => Number.parseInt(result.stdout.split("\t")[0] ?? "", 10)).catch(() => null);
      orphans.push({ path: resolved, branch, repo: cwd, sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null });
    }
  }
  return orphans;
}

const GIB = 1024 ** 3;

function utcCompactStamp(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(2)} GiB`;
}

async function main() {
  const connection = await resolveMigrationConnection();
  try {
    const db = createDb(connection.connectionString);
    const service = executionWorkspaceService(db, { workspaceReaperDeleteEnabled: false });
    const rows = await service.inventoryTerminalWorkspaces();

    const outDir = path.join(os.homedir(), ".local", "state");
    await mkdir(outDir, { recursive: true });
    const stamp = utcCompactStamp();
    const outFile = path.join(outDir, `worktree-reaper-inventory-${stamp}.json`);
    await writeFile(outFile, `${JSON.stringify(rows, null, 2)}\n`, "utf8");
    const orphans = await findOrphanWorktrees(db);
    const orphanFile = path.join(outDir, `worktree-orphans-${stamp}.json`);
    await writeFile(orphanFile, `${JSON.stringify(orphans, null, 2)}\n`, "utf8");

    const counts = new Map<string, number>();
    let deleteTreeBytes = 0;
    let pruneBytes = 0;
    for (const row of rows) {
      counts.set(row.decision, (counts.get(row.decision) ?? 0) + 1);
      if (row.decision === "delete_tree") deleteTreeBytes += row.sizeBytes ?? 0;
      if (row.decision === "prune_regenerable") pruneBytes += row.sizeBytes ?? 0;
    }

    console.log(`Inventory written to ${outFile}`);
    console.log(`Total workspaces: ${rows.length}`);
    for (const decision of ["delete_tree", "prune_regenerable", "blocked", "deferred"]) {
      console.log(`  ${decision}: ${counts.get(decision) ?? 0}`);
    }
    console.log(`Reclaimable (delete_tree, full tree size): ${formatGiB(deleteTreeBytes)}`);
    console.log(
      `Note: prune_regenerable workspaces total ${formatGiB(pruneBytes)} on disk, but only their regenerable ` +
        `dirs would be reclaimed (not separately measured), so they are excluded from the reclaimable figure.`,
    );

    for (const decision of ["blocked", "deferred"] as const) {
      const list = rows.filter((row) => row.decision === decision);
      if (list.length === 0) continue;
      console.log(`\n${decision.toUpperCase()} (${list.length}):`);
      for (const row of list) {
        const size = row.sizeBytes == null ? "?" : formatGiB(row.sizeBytes);
        console.log(
          `  ${row.issueIdentifier ?? "-"}\t${row.id}\t${row.status}\t${size}\t${row.reason ?? ""}\t${row.cwd ?? ""}`,
        );
      }
    }

    console.log(`\nORPHANS (${orphans.length}) — worktrees under .paperclip/worktrees/ with no execution workspace row (${orphanFile}):`);
    for (const orphan of orphans) {
      const size = orphan.sizeBytes == null ? "?" : formatGiB(orphan.sizeBytes);
      console.log(`  ${orphan.branch ?? "-"}\t${size}\t${orphan.path}`);
    }
  } finally {
    await connection.stop();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
