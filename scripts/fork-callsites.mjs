#!/usr/bin/env node

// Verifies that every fork-owned function/queue/service listed in
// scripts/fork-callsites.json still has at least one real caller outside its
// definition file and outside tests. Upstream merges can silently drop the
// call site (e.g. a startup registration) while leaving the definition intact.
//
// Usage: node scripts/fork-callsites.mjs [--registry <path>]
// Exit code: 0 when every entry has callers, 1 otherwise.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultRegistryPath = resolve(repoRoot, "scripts/fork-callsites.json");

const searchRoots = ["server/src", "server/scripts", "ui/src", "cli/src", "packages", "scripts"];
const excludedPathspecs = [
  "*.test.*",
  "*.spec.*",
  "*.stories.*",
  "*/__tests__/*",
  "*/fork-contracts/*",
  "*/tests/*",
  "*/node_modules/*",
  "*/dist/*",
  "*.md",
  "scripts/fork-callsites.json",
];
const commentLine = /^\s*(\/\/|\/\*|\*|#)/;
// Imports/re-exports are not calls: a dropped call with its import left behind must fail.
// Second alternative covers bare entries of multi-line import lists ("  symbol,").
const importLine = /^\s*(import\b|export\b[^=(]*\bfrom\s|[\w$.]+(\s+as\s+[\w$]+)?,?\s*$)/;

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function gitGrepWord(symbol) {
  const args = [
    "grep", "-w", "-F", "-n", "-I", "-e", symbol, "--",
    ...searchRoots,
    ...excludedPathspecs.map((pattern) => `:(exclude,glob)**/${pattern.replace(/^\*\//, "")}`),
  ];
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error.status === 1) return "";
    throw error;
  }
}

export function findCallers(entry) {
  const definitionFiles = new Set(toArray(entry.definedIn));
  const ignoredFiles = new Set(toArray(entry.ignoreFiles));
  const callers = [];
  for (const raw of gitGrepWord(entry.symbol).split("\n")) {
    if (!raw) continue;
    const match = /^([^:]+):(\d+):(.*)$/.exec(raw);
    if (!match) continue;
    const [, file, line, text] = match;
    if (definitionFiles.has(file) || ignoredFiles.has(file)) continue;
    if (commentLine.test(text) || importLine.test(text)) continue;
    callers.push({ file, line: Number(line) });
  }
  return callers;
}

export function checkEntry(entry) {
  const callers = findCallers(entry);
  const minCallers = entry.minCallers ?? 1;
  const files = [...new Set(callers.map((caller) => caller.file))];
  const missingFiles = toArray(entry.mustAppearIn).filter((file) => !files.includes(file));
  const problems = [];
  if (callers.length < minCallers) problems.push(`${callers.length} callers (< ${minCallers})`);
  if (missingFiles.length > 0) problems.push(`not referenced in ${missingFiles.join(", ")}`);
  return { entry, callers, files, problems };
}

function parseArgs(argv) {
  const options = { registry: defaultRegistryPath };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--registry") options.registry = resolve(process.cwd(), argv[++i] ?? "");
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return options;
}

function main() {
  const { registry } = parseArgs(process.argv.slice(2));
  const parsed = JSON.parse(readFileSync(registry, "utf8"));
  const entries = parsed.entries ?? [];
  const results = entries.map(checkEntry);

  const nameWidth = Math.max(6, ...results.map((r) => r.entry.symbol.length));
  console.log(`${"SYMBOL".padEnd(nameWidth)}  CALLERS  STATUS  FILES`);
  for (const { entry, callers, files, problems } of results) {
    const status = problems.length === 0 ? "ok" : "FAIL";
    const shown = files.slice(0, 3).join(", ") + (files.length > 3 ? `, +${files.length - 3} more` : "");
    console.log(`${entry.symbol.padEnd(nameWidth)}  ${String(callers.length).padStart(7)}  ${status.padEnd(6)}  ${shown}`);
  }

  const failures = results.filter((r) => r.problems.length > 0);
  if (failures.length > 0) {
    console.error(`\n${failures.length} fork symbol(s) lost their callers (upstream merge dropped a call site?):`);
    for (const { entry, problems } of failures) {
      console.error(`  - ${entry.symbol} (defined in ${toArray(entry.definedIn).join(", ")}): ${problems.join("; ")}`);
    }
    process.exit(1);
  }
  console.log(`\nAll ${results.length} fork symbols have callers.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
