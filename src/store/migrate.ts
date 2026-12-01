// One-time (per branch, idempotent) import of 1.x `.hub/` records that
// live on code branches into the hub branch. Reads code branches with
// `git ls-tree` / `git show` only: nothing is checked out, nothing on the
// code branch is changed or deleted.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubWrite, lsTreeFiles, revParse, showFile, type HubWriteResult } from "../git/repo.js";
import type { Task, TaskStatus } from "../types.js";
import { readJsonDir } from "./read.js";

export interface MigrationRecord {
  branch: string;
  treeHash: string;
  sourceCommit: string;
  migratedAt: number;
}

export interface MigrationReport {
  branch: string;
  migrated: boolean;
  /** True when this branch was migrated before and its .hub/ changed since: someone is still on 1.x. */
  rewrittenSince: boolean;
  imported: number;
  lines: string[];
  push?: HubWriteResult;
}

const STATUS_RANK: Record<TaskStatus, number> = { todo: 0, claimed: 1, in_progress: 2, abandoned: 3, done: 4 };

function recordKey(branch: string): string {
  return createHash("sha1").update(branch).digest("hex").slice(0, 16);
}

function safeLabel(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** Single-line, trailer-proof text for the commit body. */
function oneLine(s: unknown): string {
  return String(s ?? "").replace(/[\r\n]+/g, " ").slice(0, 120);
}

export function readMigrationRecords(hubRoot: string): MigrationRecord[] {
  return readJsonDir(join(hubRoot, ".hub", "migrated"), (r: any) => (typeof r.branch === "string" && typeof r.sourceCommit === "string" ? (r as MigrationRecord) : null));
}

/** Newer updatedAt wins; on a tie the more advanced status wins. */
export function pickTask(a: Task, b: Task): Task {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return (STATUS_RANK[a.status] ?? 0) >= (STATUS_RANK[b.status] ?? 0) ? a : b;
}

/**
 * Imports `<ref>:.hub/` into the hub worktree. Merge policy: activity and
 * notes are immutable (copy if missing); tasks keep the newer variant
 * (ties: more advanced status), every dropped variant listed in the commit
 * body; plan docs that differ keep the hub version and write the other as
 * `.hub/plan/<doc>.from-<branch>.md`.
 */
export function migrateRef(codeRoot: string, hubRoot: string, ref: string, branch: string): MigrationReport {
  const report: MigrationReport = { branch, migrated: false, rewrittenSince: false, imported: 0, lines: [] };
  const treeHash = revParse(codeRoot, `${ref}:.hub`);
  if (!treeHash) return report;
  const sourceCommit = revParse(codeRoot, ref) ?? "unknown";
  const recordRel = `.hub/migrated/${recordKey(branch)}.json`;

  const prior = (): MigrationRecord | null => {
    const p = join(hubRoot, recordRel);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };
  const before = prior();
  if (before && before.treeHash === treeHash) return report;

  const files = lsTreeFiles(codeRoot, ref, ".hub/").filter((p) => !p.startsWith(".hub/migrated/"));

  const w = hubWrite(codeRoot, hubRoot, () => {
    const lines: string[] = [];
    const paths: string[] = [];
    const again = prior();
    if (again && again.treeHash === treeHash) return { paths: [], message: "", result: { lines, imported: 0, rewritten: false } };
    const write = (rel: string, content: string) => {
      const abs = join(hubRoot, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      paths.push(rel);
    };
    let imported = 0;
    for (const rel of files) {
      if (rel.includes("..")) continue;
      const incoming = showFile(codeRoot, ref, rel);
      if (incoming === null) continue;
      const abs = join(hubRoot, rel);
      const exists = existsSync(abs);
      if (rel.startsWith(".hub/tasks/") && rel.endsWith(".json")) {
        let inc: Task;
        try {
          inc = JSON.parse(incoming);
        } catch {
          lines.push(`- skipped unreadable task file ${oneLine(rel)}`);
          continue;
        }
        if (!exists) {
          write(rel, incoming);
          imported++;
          continue;
        }
        let cur: Task;
        try {
          cur = JSON.parse(readFileSync(abs, "utf8"));
        } catch {
          write(rel, incoming);
          imported++;
          continue;
        }
        if (JSON.stringify(cur) === JSON.stringify(inc)) continue;
        const keep = pickTask(cur, inc);
        const dropped = keep === cur ? inc : cur;
        if (keep === inc) {
          write(rel, incoming);
          imported++;
        }
        lines.push(`- task ${oneLine(inc.id)} "${oneLine(inc.title)}": kept the ${oneLine(keep.status)} variant, dropped the ${oneLine(dropped.status)} variant from ${keep === inc ? "the hub branch" : oneLine(branch)}`);
        continue;
      }
      if (rel.startsWith(".hub/plan/") && rel.endsWith(".md") && !rel.includes(".from-")) {
        if (!exists) {
          write(rel, incoming);
          imported++;
        } else if (readFileSync(abs, "utf8") !== incoming) {
          const alt = rel.replace(/\.md$/, `.from-${safeLabel(branch)}.md`);
          if (!existsSync(join(hubRoot, alt)) || readFileSync(join(hubRoot, alt), "utf8") !== incoming) {
            write(alt, incoming);
            lines.push(`- plan ${oneLine(rel)} differed: kept the hub version, saved ${oneLine(branch)}'s copy as ${oneLine(alt)}`);
          }
        }
        continue;
      }
      if (!exists) {
        write(rel, incoming);
        imported++;
      }
    }
    const record: MigrationRecord = { branch, treeHash, sourceCommit, migratedAt: Date.now() };
    write(recordRel, JSON.stringify(record, null, 2) + "\n");
    const body = [`Imported ${imported} record(s) from ${oneLine(branch)} at ${sourceCommit}.`, ...lines].join("\n");
    return {
      paths,
      message: `hub: migrate .hub/ from ${oneLine(branch)} @ ${sourceCommit.slice(0, 7)}`,
      body,
      result: { lines, imported, rewritten: !!again },
    };
  });
  report.migrated = w.result.imported > 0 || w.result.lines.length > 0 || !before;
  report.imported = w.result.imported;
  report.lines = w.result.lines;
  report.rewrittenSince = w.result.rewritten && w.result.imported > 0;
  report.push = w;
  return report;
}
