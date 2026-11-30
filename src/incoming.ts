// Incoming awareness (F2): what teammates did since you last looked that
// touches your work.
//
//   task events    diff .hub/tasks/ between the reader's last-seen hub
//                  commit and the hub ref now; classify old vs new JSON
//                  (works for records written by 2.2 clients too - D12)
//   commit events  per-ref SHA cursor over refs/remotes/origin/*; new
//                  commits on each moved ref, at most 20 per newly seen ref
//                  (D23, D33)
//
// "Mine" is decided per worktree (D20): a task claimed from another
// worktree of this clone counts as someone else's, so one person's parallel
// agents warn each other. A task owned by me with no worktree record (a 2.2
// claim) is mine everywhere (D29).
//
// Cursors live outside the hub branch, one per reader (brief, watch) and
// per worktree + member (D13). Only an advancing read writes its cursor.
// The hub ref is resolved to a SHA once per call and that SHA is used for
// the diff, the blob reads and the cursor write, so a write that lands
// mid-call is reported next time (never lost).
//
// HUB_INCOMING=off disables incoming events and activeOverlaps (D17).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batchReadBlobs, canonicalPath, defaultBranch, gitCommonDir, hubBranch, hubReadRef, parseCommitRecords, readHubFilesFromRef } from "./git/repo.js";
import { classifyOverlap, type HotspotSet } from "./hotspots.js";
import { importLinkedTasks } from "./imports.js";
import { entriesOverlap, normalizePath, overlapping } from "./scope.js";
import { ACTIVE_STATUSES, normalizeTask } from "./store/tasks.js";
import type { Task } from "./types.js";

export const KILL_SWITCHES = [
  { env: "HUB_INCOMING", silences: "incoming events in the brief and watch, and activeOverlaps in the edit hook" },
  { env: "HUB_HOTSPOTS", silences: "hotspot detection everywhere" },
  { env: "HUB_STOP_NUDGE", silences: "the Stop hook's close-your-task nudge" },
] as const;

export function incomingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HUB_INCOMING !== "off";
}

const NEW_REF_COMMIT_CAP = 20;
const TASK_FILE_CAP = 200;
const EVENT_CAP = 50;

export type Reader = "brief" | "watch";

export interface IncomingEvent {
  at: string;
  kind: "declared" | "claimed" | "takeover" | "done" | "abandoned" | "commit" | "hotspot_edit";
  member: string;
  taskId?: string;
  title?: string;
  /** For takeovers: who lost the task. */
  from?: string;
  files?: string[];
  hash?: string;
  subject?: string;
  ref?: string;
  /** The overlap with your work is only on hotspot files. */
  hotspotOnly?: boolean;
  /** "+N more" for a newly seen branch whose history was capped. */
  more?: number;
}

export interface IncomingResult {
  events: IncomingEvent[];
  truncated?: boolean;
  note?: string;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

/* ---------------------------- claims registry ---------------------------- */

function claimsPath(codeRoot: string): string {
  return join(gitCommonDir(codeRoot), "teamhub-claims.json");
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function readClaims(codeRoot: string): Record<string, string> {
  return readJson<Record<string, string>>(claimsPath(codeRoot), {});
}

/** Records which worktree claimed a task. Only claimTask / updateTaskStatus call this (one writer). */
export function recordClaim(codeRoot: string, taskId: string, claimed: boolean): void {
  try {
    const all = readClaims(codeRoot);
    if (claimed) all[taskId] = canonicalPath(codeRoot);
    else delete all[taskId];
    writeJsonAtomic(claimsPath(codeRoot), all);
  } catch {
    /* best effort: identity falls back to 2.2 behaviour */
  }
}

/** Is this task mine in this worktree? (D20, D29) */
export function isMine(task: Pick<Task, "id" | "owner">, member: string, worktree: string, claims: Record<string, string>): boolean {
  if (!task.owner || task.owner !== member) return false;
  const where = claims[task.id];
  return where === undefined || where === worktree;
}

/* ------------------------------- cursors -------------------------------- */

interface Cursor {
  hub: string | null;
  refs: Record<string, string>;
}

function cursorPath(codeRoot: string, reader: Reader, member: string): string {
  const key = createHash("sha1").update(`${canonicalPath(codeRoot)}\0${member}`).digest("hex");
  return join(gitCommonDir(codeRoot), `teamhub-seen-${reader}-${key}.json`);
}

export function readCursor(codeRoot: string, reader: Reader, member: string): Cursor | null {
  return readJson<Cursor | null>(cursorPath(codeRoot, reader, member), null);
}

function originRefs(codeRoot: string): Record<string, string> {
  const r = git(codeRoot, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"]);
  const out: Record<string, string> = {};
  const hub = `refs/remotes/origin/${hubBranch()}`;
  for (const line of r.out.split("\n")) {
    const [sha, ref] = line.trim().split(" ");
    if (!sha || !ref || ref === hub || ref.endsWith("/HEAD")) continue;
    out[ref] = sha;
  }
  return out;
}

function objectExists(codeRoot: string, sha: string): boolean {
  return git(codeRoot, ["cat-file", "-e", `${sha}^{commit}`]).ok;
}

/* ------------------------------ task events ----------------------------- */

function parseTask(content: string | null | undefined): Task | null {
  if (!content) return null;
  try {
    return normalizeTask(JSON.parse(content));
  } catch {
    return null;
  }
}

function authorOf(codeRoot: string, ref: string, file: string, filter?: "A"): string {
  const args = ["log", "-1", "--format=%an", ...(filter ? [`--diff-filter=${filter}`] : []), ref, "--", file];
  return git(codeRoot, args).out.trim();
}

function classify(codeRoot: string, headSha: string, file: string, before: Task | null, after: Task): Omit<IncomingEvent, "hotspotOnly"> | null {
  const at = new Date(after.updatedAt).toISOString();
  const base = { at, taskId: after.id, title: after.title.replace(/[\r\n]+/g, " ").slice(0, 100) };
  const takeoversBefore = before?.takeovers?.length ?? 0;
  if ((after.takeovers?.length ?? 0) > takeoversBefore) {
    const last = after.takeovers![after.takeovers!.length - 1];
    return { ...base, kind: "takeover", member: last.to, from: last.from };
  }
  const statusChanged = !before || before.status !== after.status;
  if (after.status === "done" && statusChanged) return { ...base, kind: "done", member: before?.owner ?? after.owner ?? authorOf(codeRoot, headSha, file) };
  if (after.status === "abandoned" && statusChanged) return { ...base, kind: "abandoned", member: before?.owner ?? authorOf(codeRoot, headSha, file) };
  if ((after.status === "claimed" || after.status === "in_progress") && after.owner && before?.owner !== after.owner) return { ...base, kind: "claimed", member: after.owner };
  if (!before && after.status === "todo") return { ...base, kind: "declared", member: authorOf(codeRoot, headSha, file, "A") || "unknown" };
  return null;
}

/* ------------------------------- relevance ------------------------------ */

interface Relevance {
  code: string;
  myScopes: string[][];
  hot: HotspotSet;
  tracked: () => string[];
}

/** "related" when the scope touches my active work; hotspotOnly when only on hotspots. */
function relate(task: Pick<Task, "id" | "title" | "scope">, rel: Relevance): { related: boolean; hotspotOnly: boolean } {
  const scope = task.scope;
  let related = false;
  let onlyHot = true;
  for (const mine of rel.myScopes) {
    if (overlapping(scope, mine).length === 0) {
      // No shared path, but their JS/TS files import mine or the reverse.
      if (importLinkedTasks(rel.code, rel.tracked(), mine, [task], 300).importLinked.length > 0) {
        related = true;
        onlyHot = false;
      }
      continue;
    }
    related = true;
    const kind = rel.hot.list.length ? classifyOverlap(scope, mine, rel.hot, rel.tracked()).kind : "conflict";
    if (kind !== "hotspot") onlyHot = false;
  }
  return { related, hotspotOnly: related && onlyHot };
}

/* -------------------------------- engine -------------------------------- */

export interface IncomingInput {
  reader: Reader;
  member: string;
  myEmail?: string;
  /** Advance this reader's cursor (brief, watch). Peeks (Stop hook, dashboard) don't. */
  advance: boolean;
  tasks: Task[];
  hot: HotspotSet;
  tracked: () => string[];
}

export function incoming(codeRoot: string, input: IncomingInput): IncomingResult {
  if (!incomingEnabled()) return { events: [] };
  const worktree = canonicalPath(codeRoot);
  const claims = readClaims(codeRoot);
  const ref = hubReadRef(codeRoot);
  const headSha = ref ? git(codeRoot, ["rev-parse", "--verify", "--quiet", ref]).out.trim() : "";
  const refsNow = originRefs(codeRoot);
  const cursor = readCursor(codeRoot, input.reader, input.member);
  const save = () => {
    if (input.advance) writeJsonAtomic(cursorPath(codeRoot, input.reader, input.member), { hub: headSha || null, refs: refsNow } satisfies Cursor);
  };
  // First read: start from now, by design (no flood of old history).
  if (!cursor) {
    save();
    return { events: [] };
  }

  const mineActive = input.tasks.filter((t) => ACTIVE_STATUSES.includes(t.status) && isMine(t, input.member, worktree, claims));
  const rel: Relevance = { code: codeRoot, myScopes: mineActive.map((t) => t.scope), hot: input.hot, tracked: memo(input.tracked) };
  const events: IncomingEvent[] = [];
  let note: string | undefined;
  let truncated = false;

  // Task events.
  if (headSha && cursor.hub !== headSha) {
    if (cursor.hub && !objectExists(codeRoot, cursor.hub)) {
      note = "incoming reset: the hub history changed since you last looked, so changes from before now aren't listed.";
    } else {
      const diff = cursor.hub
        ? git(codeRoot, ["diff", "--name-only", "-z", cursor.hub, headSha, "--", ".hub/tasks/"]).out.split("\0").filter((p) => p.endsWith(".json"))
        : readHubFilesFromRef(codeRoot, ".hub/tasks/", headSha).map((f) => f.path);
      if (diff.length > TASK_FILE_CAP) truncated = true;
      const files = diff.slice(0, TASK_FILE_CAP);
      const after = batchReadBlobs(codeRoot, files.map((f) => `${headSha}:${f}`)) ?? files.map(() => null);
      const before = cursor.hub ? batchReadBlobs(codeRoot, files.map((f) => `${cursor.hub}:${f}`)) ?? files.map(() => null) : files.map(() => null);
      files.forEach((file, i) => {
        const a = parseTask(after[i]);
        if (!a) return;
        if (isMine(a, input.member, worktree, claims)) return;
        const ev = classify(codeRoot, headSha, file, parseTask(before[i]), a);
        if (!ev) return;
        if (ev.kind === "declared" && ev.member === input.member) return; // my own new task
        const r = relate(a, rel);
        if (!r.related) return;
        events.push({ ...ev, ...(r.hotspotOnly ? { hotspotOnly: true } : {}) });
      });
    }
  }

  // Commit events.
  const myScopeEntries = mineActive.flatMap((t) => t.scope);
  // Only for someone with active work: commits to their scope, or to a
  // hotspot they are likely to touch too.
  if (myScopeEntries.length) {
    const seenHashes = new Set<string>();
    const defaultRef = defaultBranch(codeRoot);
    const ownTaskBranch = (refName: string): boolean => {
      const m = /^refs\/remotes\/origin\/th\/([0-9a-z]+)-/.exec(refName);
      if (!m) return true; // not a task branch: authorship decides
      const t = input.tasks.find((x) => x.id === m[1]);
      return !!t && isMine(t, input.member, worktree, claims);
    };
    for (const [refName, sha] of Object.entries(refsNow)) {
      const old = cursor.refs?.[refName];
      if (old === sha) continue;
      let range: string;
      let isNewRef = false;
      if (old && objectExists(codeRoot, old)) range = `${old}..${sha}`;
      else {
        isNewRef = true;
        const mb = defaultRef ? git(codeRoot, ["merge-base", `refs/remotes/origin/${defaultRef}`, sha]).out.trim() : "";
        if (!mb || mb === sha) continue;
        range = `${mb}..${sha}`;
      }
      const log = git(codeRoot, ["log", "--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s", "--name-only", range]);
      if (!log.ok) continue;
      let commits = parseCommitRecords(log.out, true).filter((c) => !seenHashes.has(c.hash));
      let more = 0;
      if (isNewRef && commits.length > NEW_REF_COMMIT_CAP) {
        more = commits.length - NEW_REF_COMMIT_CAP;
        commits = commits.slice(0, NEW_REF_COMMIT_CAP);
      }
      const own = ownTaskBranch(refName);
      let firstForRef = true;
      for (const c of commits) {
        seenHashes.add(c.hash);
        const mineByIdentity = c.author === input.member || (!!input.myEmail && c.email.toLowerCase() === input.myEmail.toLowerCase());
        if (mineByIdentity && own) continue;
        const files = (c.files ?? []).map(normalizePath);
        const inScope = files.filter((f) => myScopeEntries.some((e) => entriesOverlap(e, f)));
        const hotFiles = files.filter((f) => input.hot.isHotspot(f));
        if (inScope.length === 0 && hotFiles.length === 0) continue;
        const onlyHot = inScope.length > 0 && inScope.every((f) => input.hot.isHotspot(f));
        events.push({
          at: c.when,
          kind: inScope.length && !onlyHot ? "commit" : "hotspot_edit",
          member: c.author,
          hash: c.hash,
          subject: c.subject.slice(0, 120),
          ref: refName.replace("refs/remotes/", ""),
          files: (inScope.length ? inScope : hotFiles).slice(0, 10),
          ...(firstForRef && more ? { more } : {}),
        });
        firstForRef = false;
      }
    }
  }

  save();
  events.sort((x, y) => y.at.localeCompare(x.at));
  if (events.length > EVENT_CAP) truncated = true;
  return { events: events.slice(0, EVENT_CAP), ...(truncated ? { truncated } : {}), ...(note ? { note } : {}) };
}

function memo<T>(fn: () => T): () => T {
  let v: T | undefined;
  let done = false;
  return () => {
    if (!done) {
      v = fn();
      done = true;
    }
    return v as T;
  };
}

/* ---------------------------- edit-time check --------------------------- */

export interface ActiveOverlap {
  taskId: string;
  title: string;
  owner: string | null;
  status: string;
  /** The file is a hotspot: keep the edit small and push soon. */
  hotspot: boolean;
}

/** Other people's (or my other worktrees') active tasks whose scope covers `file`. */
export function activeOverlapsFor(codeRoot: string, file: string, member: string, hot: HotspotSet, known?: Task[]): { overlaps: ActiveOverlap[]; tasks: Task[] } {
  const tasks =
    known ??
    readHubFilesFromRef(codeRoot, ".hub/tasks/")
      .map((f) => parseTask(f.content))
      .filter((t): t is Task => t !== null);
  if (!incomingEnabled()) return { overlaps: [], tasks };
  const worktree = canonicalPath(codeRoot);
  const claims = readClaims(codeRoot);
  const p = normalizePath(file);
  const isHot = hot.isHotspot(p);
  const overlaps = tasks
    .filter((t) => ACTIVE_STATUSES.includes(t.status) && t.status !== "todo" && !isMine(t, member, worktree, claims))
    .filter((t) => t.scope.some((e) => entriesOverlap(e, p)))
    .map((t) => ({ taskId: t.id, title: t.title.replace(/[\r\n]+/g, " ").slice(0, 100), owner: t.owner, status: t.status, hotspot: isHot }));
  return { overlaps, tasks };
}
