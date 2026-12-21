#!/usr/bin/env node
/**
 * fork-merge-report.mjs <prevTag> <newTag> [--json]
 *
 * Upstream-merge review checklist for the Paperclip fork. Merging a new
 * upstream stable tag usually applies cleanly (git sees no conflict), yet
 * upstream may have rewritten the same files — even the same functions —
 * that fork commits changed, silently dropping or altering fork behaviour.
 * This script lists every file touched by BOTH sides, ranked by overlap
 * size, so a human/subagent can review each zone before cutover. It always
 * exits 0 (advisory only); problems are reported on stderr (and as an
 * `error` field with --json).
 *
 * Definitions (chosen to be sound both before and after <newTag> is merged):
 *
 *   upstream commits := `git log --no-merges <prevTag>..<newTag>`
 *   fork commits     := `git log --no-merges HEAD ^<newTag> ^<prevTag>`
 *     i.e. commits reachable from HEAD but from neither tag. Before the
 *     merge HEAD is based on <prevTag>, so this is exactly the fork work
 *     since <prevTag>. After the merge it still is: merge commits are
 *     excluded and the upstream commits pulled in by the merge are
 *     reachable from <newTag>, so they are not double-counted as fork work.
 *
 * Per-file commit counts, changed-line counts and shared symbols come from
 * the per-commit diffs of those two commit sets (not from net tree diffs),
 * so the same file changed in disjoint commits still counts on both sides,
 * and renames are attributed to the post-rename path (the pre-rename path
 * is followed for the -U0 pass via the rename map from --name-status).
 *
 * Shared symbols (best effort, .ts/.tsx only): names of exported (or
 * top-level function/const) declarations inferred from `git log -U0` hunk
 * headers (`@@ ... @@ <context>`) plus +/- lines that are themselves export
 * declarations. A symbol is "shared" when inferred on both sides for the
 * same file. Method-level changes inside a class are only attributed when
 * the hunk context is the class declaration line itself.
 *
 * Excluded everywhere: lockfiles (pnpm-lock.yaml, package-lock.json, yarn.lock,
 * bun.lockb, Cargo.lock, poetry.lock, Pipfile.lock, flake.lock), generated
 * code (any path with a generated or __generated__ segment, dist segments,
 * *.generated.* names, *.min.js/css files) and migration snapshots
 * (any *_snapshot.json, or meta/*.json, under a migrations/ directory).
 *
 * Ranking ("overlap size"): score = min(upstreamChangedLines,
 * forkChangedLines) + 25 * sharedSymbolCount, descending; ties broken by
 * total commit count, then path.
 *
 * Output: Markdown to stdout by default, JSON with --json.
 */

import { execFileSync } from "node:child_process";

const AREAS = ["server", "ui", "packages", "other"];
const LOCKFILE = /^(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|Pipfile\.lock|flake\.lock)$/;
const TS_FILE = /\.[cm]?tsx?$/;

function git(args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 512,
  });
}

function isExcluded(file) {
  const base = file.split("/").pop();
  if (LOCKFILE.test(base)) return true;
  const inMigrations = /(^|\/)migrations\//.test(file);
  if (inMigrations && (base.endsWith("_snapshot.json") || /(^|\/)migrations\/meta\//.test(file))) return true;
  if (file.includes("/generated/") || file.includes("/__generated__/") || /(^|\/)dist\//.test(file)) return true;
  if (/\.generated\.[^/]+$/.test(base) || base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
  return false;
}

function areaOf(file) {
  if (file.startsWith("server/")) return "server";
  if (file.startsWith("ui/")) return "ui";
  if (file.startsWith("packages/")) return "packages";
  return "other";
}

/** Exported declarations (plus, unless exportedOnly, top-level function/const) in a source line. */
function symbolsFromLine(text, exportedOnly) {
  const t = text.trim();
  const names = [];
  let m = t.match(/^export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace|const|let|var)\s+([A-Za-z_$][\w$]*)/);
  if (m) names.push(m[1]);
  m = t.match(/^export\s*\{([^}]*)\}/);
  if (m) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const name = cleaned.split(/\s+as\s+/).pop().trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
    }
  }
  if (!exportedOnly) {
    m = t.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/);
    if (m) names.push(m[1]);
    m = t.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/);
    if (m) names.push(m[1]);
  }
  return names;
}

/**
 * One `git log --name-status` pass over a commit range.
 * Returns per-file commit counts (post-rename path) and the rename map.
 */
function commitFileStats(rangeArgs) {
  const out = git(["log", "--no-merges", "-M", "--name-status", "--pretty=tformat:%x00%H", ...rangeArgs]);
  const counts = new Map();
  const renames = new Map();
  for (const line of out.split("\n")) {
    if (!line || line.startsWith("\0")) continue;
    const parts = line.split("\t");
    const status = parts[0];
    const file = status[0] === "R" || status[0] === "C" ? parts[2] : parts[1];
    if (!file) continue;
    if ((status[0] === "R" || status[0] === "C") && parts[1]) renames.set(parts[1], file);
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return { counts, renames };
}

/**
 * One `git log -U0` pass restricted to the overlap files on a commit range.
 * Returns changed-line counts and inferred declaration symbols per file.
 */
function sideActivity(rangeArgs, overlapFiles, renames) {
  const lines = new Map();
  const symbols = new Map();
  if (!overlapFiles.length) return { lines, symbols };
  const pathspecs = [...overlapFiles];
  for (const [oldPath, newPath] of renames) if (overlapFiles.includes(newPath)) pathspecs.push(oldPath);
  const overlap = new Set(overlapFiles);
  const out = git(["log", "-U0", "--no-merges", "-M", ...rangeArgs, "--", ...pathspecs]);
  let current = null;
  let inHunk = false;
  const addSymbols = (text, exportedOnly) => {
    if (!current || !TS_FILE.test(current)) return;
    for (const name of symbolsFromLine(text, exportedOnly)) {
      if (!symbols.has(current)) symbols.set(current, new Set());
      symbols.get(current).add(name);
    }
  };
  for (const raw of out.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = raw.match(/^diff --git a\/.+ b\/(.+)$/);
      const rawPath = m?.[1] ?? null;
      current = rawPath ? (renames.get(rawPath) ?? rawPath) : null;
      if (current && !overlap.has(current)) current = null;
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("@@ ")) {
      inHunk = true;
      const m = raw.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/);
      if (m) addSymbols(m[1], false);
      continue;
    }
    if (!inHunk) continue;
    if ((raw[0] === "+" && raw[1] !== "+") || (raw[0] === "-" && raw[1] !== "-")) {
      lines.set(current, (lines.get(current) ?? 0) + 1);
      addSymbols(raw.slice(1), true);
    }
  }
  return { lines, symbols };
}

const esc = value => String(value).replaceAll("|", "\\|");

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const positional = argv.filter(arg => arg !== "--json");
  const fail = message => {
    console.error(`fork-merge-report: ${message}`);
    if (asJson) console.log(JSON.stringify({ error: message }, null, 2));
    else console.log(`# Fork merge overlap report\n\n> error: ${esc(message)}\n`);
  };
  if (positional.length < 2) {
    fail("usage: fork-merge-report.mjs <prevTag> <newTag> [--json]");
    return;
  }
  const [prevTag, newTag] = positional;
  let headSha;
  try {
    git(["rev-parse", "--verify", `${prevTag}^{commit}`]);
    git(["rev-parse", "--verify", `${newTag}^{commit}`]);
    headSha = git(["rev-parse", "--short", "HEAD"]).trim();
  } catch {
    fail(`unknown ref (need existing <prevTag> and <newTag>, e.g. v2026.1207.0 v2026.1214.0)`);
    return;
  }

  const upstreamRange = [`${prevTag}..${newTag}`];
  const forkRange = ["HEAD", `^${newTag}`, `^${prevTag}`];
  const upstreamCommits = Number(git(["rev-list", "--count", "--no-merges", ...upstreamRange]).trim());
  const forkCommits = Number(git(["rev-list", "--count", "--no-merges", ...forkRange]).trim());

  const upstream = commitFileStats(upstreamRange);
  const fork = commitFileStats(forkRange);
  const kept = files => [...files].filter(file => !isExcluded(file));
  const upstreamFiles = new Set(kept(upstream.counts.keys()));
  const forkFiles = new Set(kept(fork.counts.keys()));
  const overlapFiles = kept([...upstreamFiles].filter(file => forkFiles.has(file))).sort();

  const upstreamActivity = sideActivity(upstreamRange, overlapFiles, upstream.renames);
  const forkActivity = sideActivity(forkRange, overlapFiles, fork.renames);

  const rows = overlapFiles.map(file => {
    const upSymbols = upstreamActivity.symbols.get(file) ?? new Set();
    const forkSymbols = forkActivity.symbols.get(file) ?? new Set();
    const sharedSymbols = [...upSymbols].filter(name => forkSymbols.has(name)).sort();
    const upstreamChangedLines = upstreamActivity.lines.get(file) ?? 0;
    const forkChangedLines = forkActivity.lines.get(file) ?? 0;
    return {
      file,
      area: areaOf(file),
      upstreamCommits: upstream.counts.get(file) ?? 0,
      forkCommits: fork.counts.get(file) ?? 0,
      upstreamChangedLines,
      forkChangedLines,
      overlapScore: Math.min(upstreamChangedLines, forkChangedLines) + 25 * sharedSymbols.length,
      sharedSymbols,
      upstreamSymbolCount: upSymbols.size,
      forkSymbolCount: forkSymbols.size,
    };
  });
  rows.sort((a, b) => b.overlapScore - a.overlapScore
    || (b.upstreamCommits + b.forkCommits) - (a.upstreamCommits + a.forkCommits)
    || a.file.localeCompare(b.file));

  const report = {
    prevTag,
    newTag,
    head: headSha,
    definitions: {
      upstreamCommits: `git log --no-merges ${prevTag}..${newTag}`,
      forkCommits: `git log --no-merges HEAD ^${newTag} ^${prevTag}`,
      ranking: "overlapScore = min(upstreamChangedLines, forkChangedLines) + 25 * sharedSymbols.length",
    },
    totals: {
      upstreamCommits,
      forkCommits,
      upstreamFiles: upstreamFiles.size,
      forkFiles: forkFiles.size,
      overlapFiles: rows.length,
      overlapWithSharedSymbols: rows.filter(row => row.sharedSymbols.length).length,
    },
    overlaps: rows,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const out = [
    `# Fork merge overlap report: ${prevTag} → ${newTag}`,
    "",
    `- HEAD: \`${headSha}\``,
    `- Upstream commits (\`${prevTag}..${newTag}\`, no merges): ${upstreamCommits} touching ${upstreamFiles.size} files`,
    `- Fork commits (reachable from HEAD, from neither tag, no merges): ${forkCommits} touching ${forkFiles.size} files`,
    `- **Files touched by both sides: ${rows.length}** (${report.totals.overlapWithSharedSymbols} with at least one shared symbol)`,
    `- Ranking: \`min(upstreamChangedLines, forkChangedLines) + 25 * sharedSymbols\``,
    `- Lockfiles, generated code and migration snapshots excluded. Symbols are inferred from \`git log -U0\` hunk headers (best effort, .ts/.tsx only).`,
    "",
  ];
  const table = list => [
    "| File | Up commits | Fork commits | Up lines | Fork lines | Shared symbols |",
    "|---|---:|---:|---:|---:|---|",
    ...list.map(row => `| \`${esc(row.file)}\` | ${row.upstreamCommits} | ${row.forkCommits} | ${row.upstreamChangedLines} | ${row.forkChangedLines} | ${row.sharedSymbols.length ? row.sharedSymbols.map(name => `\`${esc(name)}\``).join(", ") : "—"} |`),
    "",
  ];
  if (rows.length) {
    out.push("## Highest-risk overlaps (top 25)", "", ...table(rows.slice(0, 25)));
  } else {
    out.push("No files were touched by both sides.", "");
  }
  for (const area of AREAS) {
    const inArea = rows.filter(row => row.area === area);
    if (!inArea.length) continue;
    out.push(`## ${area} (${inArea.length})`, "", ...table(inArea));
  }
  console.log(out.join("\n"));
}

main();
