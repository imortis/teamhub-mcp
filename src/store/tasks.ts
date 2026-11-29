import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task, TaskStatus } from "../types.js";
import { tasksDir } from "./paths.js";
import { readJsonDir, readJsonFile } from "./read.js";
import { overlapping } from "../scope.js";

export const ACTIVE_STATUSES: TaskStatus[] = ["todo", "claimed", "in_progress"];

/**
 * Tasks written by an older hub-server version have a free-text `rationale`
 * string instead of a structured `completion`. Normalize on read so that
 * data isn't silently dropped by anything (dashboard, get_handoff_brief)
 * that now only looks at `completion` - old records still show up, just
 * wrapped into the new shape instead of losing their content.
 */
export function normalizeTask(raw: any): Task | null {
  if (typeof raw.id !== "string" || typeof raw.status !== "string") return null;
  if (!raw.completion && typeof raw.rationale === "string" && raw.rationale) {
    raw.completion = { whatWasBuilt: raw.rationale, decisions: [], filesChanged: [] };
  }
  if (raw.abandonReason === undefined) raw.abandonReason = null;
  if (!Array.isArray(raw.dependsOn)) raw.dependsOn = [];
  if (raw.baseCommit === undefined) raw.baseCommit = null;
  if (raw.agent === undefined) raw.agent = null;
  if (!Array.isArray(raw.scope)) raw.scope = [];
  if (!Array.isArray(raw.interfaceFiles)) raw.interfaceFiles = [];
  if (raw.sourceIssue === undefined) raw.sourceIssue = null;
  if (raw.source === undefined) raw.source = null;
  if (raw.declaredInterface === undefined) raw.declaredInterface = null;
  if (raw.assumptions === undefined) raw.assumptions = null;
  if (raw.completion === undefined) raw.completion = null;
  if (typeof raw.updatedAt !== "number") raw.updatedAt = typeof raw.createdAt === "number" ? raw.createdAt : 0;
  if (typeof raw.createdAt !== "number") raw.createdAt = raw.updatedAt;
  return raw as Task;
}

export function listTasks(repoRoot: string): Task[] {
  return readJsonDir(tasksDir(repoRoot), normalizeTask).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Every task ID that reaches this module comes straight from an MCP tool
 * argument (claim_task, update_task_status, get_diff_for_task,
 * get_task_history, declare_task's dependsOn) - unlike `filePath` for file
 * notes, nothing upstream validates its shape. Without this check, an ID
 * like "../../../../whatever" turns a path built from it into an arbitrary
 * `.json`-suffixed read/write gadget, since the ID is joined straight into
 * a filesystem path. nanoid here only ever generates
 * lowercase-alphanumeric IDs, so anything else is by definition not a real
 * task ID and can be rejected outright rather than resolved into a path.
 * An unrecognised ID reads back as "no such task" - the same thing a
 * genuinely missing task looks like - rather than an internal error,
 * since from the caller's side those two cases are indistinguishable
 * anyway (the task doesn't exist, full stop).
 */
function isSafeId(id: string): boolean {
  return /^[0-9a-z]{1,64}$/.test(id);
}

export function taskFilePath(repoRoot: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`Invalid task ID: ${JSON.stringify(id)}`);
  return join(tasksDir(repoRoot), `${id}.json`);
}

export function getTask(repoRoot: string, id: string): Task | null {
  if (!isSafeId(id)) return null;
  const path = join(tasksDir(repoRoot), `${id}.json`);
  if (!existsSync(path)) return null;
  return readJsonFile(path, normalizeTask);
}

export function writeTask(repoRoot: string, task: Task): string {
  mkdirSync(tasksDir(repoRoot), { recursive: true });
  const path = taskFilePath(repoRoot, task.id);
  writeFileSync(path, JSON.stringify(task, null, 2) + "\n", "utf8");
  return path;
}

/**
 * Entries of `a` that overlap `b`: exact matches, globs (`src/auth/**`)
 * matching the other side's paths, and directories containing files.
 */
export function overlappingScope(a: string[], b: string[]): string[] {
  return overlapping(a, b);
}
