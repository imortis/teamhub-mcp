import { customAlphabet } from "nanoid";
import { existsSync, readFileSync } from "node:fs";
import {
  anchorChecker,
  assertSingleLineField,
  checkFileCommitStatus,
  consecutiveFetchFailures,
  currentBranch,
  currentCommit,
  diffSince,
  ensureHubWorktree,
  fileVersionHistory,
  findRepoRoot,
  getMemberName,
  hasRemote,
  hubWrite,
  lastAuthorOnOrigin,
  listBranchRefs,
  readHubFilesFromRef,
  recentCommitters,
  refreshCodeRefs,
  hubSync,
  type DiffSince,
} from "../git/repo.js";
import { relativeToRepo, sanitizeRelativePath } from "../store/paths.js";
import { ACTIVE_STATUSES, getTask, listTasks, overlappingScope, taskFilePath, writeTask } from "../store/tasks.js";
import { listActivity, writeActivity } from "../store/activity.js";
import { listAllFileNotes, listFileNotes, normalizeNote, writeFileNote } from "../store/notes.js";
import { readPlanDoc, writePlanDoc, planFilePath, type PlanDoc } from "../store/plan.js";
import { takeCorruptReport } from "../store/read.js";
import { writeBoard } from "../store/board.js";
import { migrateRef, readMigrationRecords, type MigrationReport } from "../store/migrate.js";
import { changelogMarkdown, changelogTasks, parseSince, searchDecisions as searchIntent, type SearchHit } from "../intent.js";
import type {
  ActivityEvent,
  AnchorStatus,
  BlockedBy,
  Context,
  Decision,
  FileChange,
  FileNote,
  HandoffBrief,
  Task,
  TaskCompletion,
  TaskStatus,
} from "../types.js";

const nanoid = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 10);

export class HubConflict extends Error {}

function now(): number {
  return Date.now();
}

/* ------------------------------------------------------------------ *
 * Roots: the code repo (codeRoot) and the hub worktree (hubRoot)        *
 * ------------------------------------------------------------------ */

interface Hub {
  /** The user's repo: anchors, diffs, recent commits, member name. */
  code: string;
  /** The hub branch worktree: every record. May not exist when `ready` is false. */
  hub: string;
  ready: boolean;
  messages: string[];
  legacyNotice?: string;
}

const legacyNotices = new Map<string, string>();

/**
 * Resolves both roots and brings them up to date: fetch code refs (never
 * merge), attach or create the hub worktree, sync it, and import 1.x
 * `.hub/` data from the current code branch once per process.
 */
function openHub(cwd: string, opts: { sync?: boolean } = {}): Hub {
  takeCorruptReport();
  const code = findRepoRoot(cwd);
  const messages: string[] = [];
  const sync = opts.sync !== false;
  if (sync) {
    const r = refreshCodeRefs(code);
    if (r.message) messages.push(r.message);
  }
  const wt = ensureHubWorktree(code, { allowCreate: true });
  const h: Hub = { code, hub: wt.hubRoot, ready: wt.ready, messages };
  if (!wt.ready) {
    if (wt.message) messages.push(wt.message);
    return h;
  }
  if (sync) {
    const s = hubSync(code, wt.hubRoot);
    if (s.message) messages.push(s.message);
  }
  migrateCurrentBranchOnce(h);
  const failures = consecutiveFetchFailures(code);
  if (failures > 0) messages.push(`${failures} background fetch(es) from edit hooks failed in a row - edit-time warnings may be stale.`);
  return h;
}

/**
 * Cheap when there's nothing to do (one rev-parse of HEAD:.hub plus a
 * record lookup), so it runs on every call: a teammate still on 1.x who
 * writes to .hub/ on this branch is picked up and flagged mid-session.
 */
function migrateCurrentBranchOnce(h: Hub): void {
  const branch = currentBranch(h.code);
  {
    try {
      const rep = migrateRef(h.code, h.hub, "HEAD", branch === "HEAD" ? "detached-HEAD" : branch);
      if (rep.rewrittenSince) {
        legacyNotices.set(
          h.code,
          `A teammate on teamhub-mcp 1.x wrote to .hub/ on "${branch}" after it was migrated. Their records were imported into the hub branch, but they won't see anyone else's until they upgrade: npx -y teamhub-mcp@2 init --force, then restart their agent.`
        );
      }
      if (rep.migrated && rep.lines.length) h.messages.push(`Migrated .hub/ from "${branch}": ${rep.lines.length} conflict(s) resolved, listed in the migration commit.`);
    } catch (e) {
      h.messages.push(`couldn't migrate .hub/ from "${branch}": ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const legacy = legacyNotices.get(h.code);
  if (legacy) h.legacyNotice = legacy;
}

function requireHub(h: Hub): void {
  if (!h.ready) throw new Error(`Can't write shared state right now: ${h.messages.join(" ") || "hub branch unavailable"}`);
}

/** syncMessage / legacyNotice fields for a response, including any corrupt files skipped while reading. */
function status(h: Hub): { syncMessage?: string; legacyNotice?: string } {
  const corrupt = takeCorruptReport();
  const msgs = [...new Set(h.messages)];
  if (corrupt.length) msgs.push(`Skipped ${corrupt.length} unreadable hub record(s): ${corrupt.map((p) => relativeToRepo(h.hub, p)).join(", ")}. Fix or delete them on the hub branch.`);
  return { ...(msgs.length ? { syncMessage: msgs.join(" | ") } : {}), ...(h.legacyNotice ? { legacyNotice: h.legacyNotice } : {}) };
}

function actor(code: string, memberName?: string): string {
  const name = memberName?.trim() || getMemberName(code);
  // Rejected early, before anything is written - member appears in every
  // commit message this module builds (see assertSingleLineField).
  return assertSingleLineField("memberName", name);
}

/** "Pranav via claude-code" for commit subjects - the tool name only, no version, to keep git log scannable. */
function byline(member: string, agent?: string | null): string {
  const short = agent ? String(agent).split(" ")[0] : null;
  return short ? `${member} via ${short}` : member;
}

/** A record saved locally but not on origin yet (offline, rejected push, retries exhausted). */
function pushNotice(code: string, w: { pushed: boolean; message?: string }): { pushNotice?: string } {
  return w.message && hasRemote(code) ? { pushNotice: w.message } : {};
}

/* ------------------------------------------------------------------ *
 * Leases                                                               *
 * ------------------------------------------------------------------ */

const SKEW_MS = 15 * 60 * 1000;

function leaseMs(): number {
  const hours = Number(process.env.HUB_LEASE_HOURS ?? 24);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600 * 1000;
}

/**
 * A claim lapses when its task hasn't been touched (any owner update bumps
 * updatedAt, including in_progress -> in_progress progress pings) for
 * HUB_LEASE_HOURS plus a 15-minute clock-skew allowance. Computed at read
 * time; nothing is written.
 */
export function leaseExpired(task: Task, at = now()): boolean {
  if (!task.owner || (task.status !== "claimed" && task.status !== "in_progress")) return false;
  return at - task.updatedAt > leaseMs() + SKEW_MS;
}

/** Regenerates the hub branch's README board from current tasks; returns paths to commit with the change. */
function board(h: Hub): string[] {
  return writeBoard(h.hub, listTasks(h.hub), { leaseExpired: (t) => leaseExpired(t) });
}

/* ------------------------------------------------------------------ *
 * Tools                                                                *
 * ------------------------------------------------------------------ */

export function getContext(cwd: string): Context & { syncMessage?: string; legacyNotice?: string } {
  const h = openHub(cwd);
  return { tasks: listTasks(h.hub), recentActivity: listActivity(h.hub), ...status(h) };
}

export function declareTask(
  cwd: string,
  input: { memberName?: string; agent?: string | null; title: string; scope: string[]; declaredInterface?: string; assumptions?: string; dependsOn?: string[] }
): {
  task: Task;
  conflicts: Task[];
  recentActivityNearby: { author: string; when: string; subject: string }[];
  unknownDependencies?: string[];
  syncMessage?: string;
  pushNotice?: string;
} {
  const h = openHub(cwd);
  // Declaring is proposing, not claiming - leave owner null so this task is
  // pickup-able by anyone (including the declarer, via claim_task).
  const member = actor(h.code, input.memberName);
  assertSingleLineField("title", input.title);
  requireHub(h);

  const active = listTasks(h.hub).filter((t) => ACTIVE_STATUSES.includes(t.status));
  const conflicts = active.filter((t) => overlappingScope(t.scope, input.scope).length > 0);
  const recentActivityNearby = recentCommitters(h.code, { paths: input.scope, windowSeconds: 600, excludeAuthor: member });
  const dependsOn = input.dependsOn ?? [];
  const unknownDependencies = dependsOn.filter((id) => !getTask(h.hub, id));

  const task: Task = {
    id: nanoid(),
    title: input.title,
    scope: input.scope,
    status: "todo",
    owner: null,
    agent: input.agent ?? null,
    declaredInterface: input.declaredInterface ?? null,
    assumptions: input.assumptions ?? null,
    completion: null,
    abandonReason: null,
    dependsOn,
    baseCommit: null,
    createdAt: now(),
    updatedAt: now(),
  };
  const w = hubWrite(h.code, h.hub, () => {
    const path = writeTask(h.hub, task);
    return { paths: [relativeToRepo(h.hub, path), ...board(h)], message: `hub: declare task "${task.title}" (${byline(member, input.agent)})`, result: task };
  });

  return {
    task,
    conflicts,
    recentActivityNearby,
    ...(unknownDependencies.length > 0 ? { unknownDependencies } : {}),
    ...status(h),
    ...pushNotice(h.code, w),
  };
}

/**
 * Which of a task's dependencies aren't finished yet, resolved fresh at
 * read time (a dependency can be completed after this task was declared).
 */
function resolveBlockedBy(hub: string, task: Task): BlockedBy[] {
  return (task.dependsOn ?? [])
    .map((id): BlockedBy | null => {
      const dep = getTask(hub, id);
      if (!dep) return { taskId: id, title: "(task not found)", status: "missing" };
      if (dep.status === "done") return null;
      return { taskId: id, title: dep.title, status: dep.status };
    })
    .filter((x): x is BlockedBy => x !== null);
}

export function claimTask(
  cwd: string,
  input: { memberName?: string; agent?: string | null; taskId: string }
): Task & {
  recentActivityNearby: { author: string; when: string; subject: string }[];
  blockedBy?: BlockedBy[];
  takenOverFrom?: string;
  pushNotice?: string;
} {
  const h = openHub(cwd);
  const member = actor(h.code, input.memberName);
  requireHub(h);

  // Validated inside the mutation, so a re-run after a lost push race
  // re-checks against the teammate's fresh record instead of overwriting it.
  const w = hubWrite(h.code, h.hub, () => {
    const existing = getTask(h.hub, input.taskId);
    if (!existing) throw new HubConflict(`No task ${input.taskId} on the hub branch.`);
    if (existing.status === "done") {
      throw new HubConflict(`Task "${existing.title}" is already done and can't be reclaimed. Declare a follow-up task with declare_task instead.`);
    }
    let takenOverFrom: string | undefined;
    if (existing.owner && existing.owner !== member && ACTIVE_STATUSES.includes(existing.status)) {
      if (!leaseExpired(existing)) {
        const until = new Date(existing.updatedAt + leaseMs() + SKEW_MS).toISOString();
        throw new HubConflict(`Task "${existing.title}" is already claimed by ${existing.owner} (lease active until ${until} unless they update it).`);
      }
      takenOverFrom = existing.owner;
    }
    const at = now();
    const updated: Task = {
      ...existing,
      owner: member,
      agent: input.agent ?? existing.agent,
      status: "claimed",
      // A takeover resets the base: the old base described someone else's work.
      baseCommit: takenOverFrom ? currentCommit(h.code) : existing.baseCommit ?? currentCommit(h.code),
      ...(takenOverFrom ? { takeovers: [...(existing.takeovers ?? []), { from: takenOverFrom, to: member, at }] } : {}),
      updatedAt: at,
    };
    const path = writeTask(h.hub, updated);
    const message = takenOverFrom
      ? `hub: ${byline(member, input.agent)} takes over "${updated.title}" from ${takenOverFrom}`
      : `hub: ${byline(member, input.agent)} claims "${updated.title}"`;
    return { paths: [relativeToRepo(h.hub, path), ...board(h)], message, result: { updated, takenOverFrom } };
  });

  const { updated, takenOverFrom } = w.result;
  const recentActivityNearby = recentCommitters(h.code, { paths: updated.scope, windowSeconds: 600, excludeAuthor: member });
  const blockedBy = resolveBlockedBy(h.hub, updated);
  return {
    ...updated,
    recentActivityNearby,
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(takenOverFrom ? { takenOverFrom } : {}),
    ...pushNotice(h.code, w),
  };
}

/**
 * Who may move a task where. Identity is self-reported (memberName or git
 * user.name), so this guards against agents' mistakes, not a malicious
 * teammate - git remote access stays the only access control.
 *
 *   from \ to          claimed / in_progress   done                 abandoned        todo
 *   todo               use claim_task          claim first          anyone + reason  -
 *   claimed            owner                   owner + completion   owner + reason   no (abandon instead)
 *   in_progress        owner                   owner + completion   owner + reason   no (abandon instead)
 *   done               -                       owner (amend report) -                -
 *   abandoned          use claim_task          claim first          -                -
 *
 * "done" needs completion.whatWasBuilt plus at least one filesChanged, or an
 * explicit noFileChanges: true for docs/research work that changed no files.
 * A claim whose lease lapsed can be taken over with claim_task; the former
 * owner then gets a specific answer instead of a generic "not yours".
 */
function assertTransition(
  existing: Task,
  member: string,
  to: TaskStatus,
  completion: { whatWasBuilt?: string; filesChanged?: FileChange[]; noFileChanges?: boolean } | undefined,
  abandonReason: string | undefined
): void {
  const from = existing.status;
  const title = existing.title;

  if (from === "done") {
    if (!(to === "done" && existing.owner === member)) {
      throw new HubConflict(`Task "${title}" is done; a finished task can't change status. Declare a follow-up task with declare_task instead.`);
    }
  } else if (from === "todo" || from === "abandoned") {
    if (from === "todo" && to === "abandoned") {
      // anyone may drop an unclaimed task, with a reason (checked below)
    } else if (to === "claimed" || to === "in_progress") {
      throw new HubConflict(`Task "${title}" is ${from}; use claim_task to take it, which also records where the work starts.`);
    } else {
      throw new HubConflict(`Task "${title}" is ${from}; claim it with claim_task before moving it to ${to}.`);
    }
  } else {
    if (existing.owner !== member) {
      const takeover = [...(existing.takeovers ?? [])].reverse().find((t) => t.from === member);
      if (takeover) {
        throw new HubConflict(
          `Your lease on "${title}" expired and the task was taken over by ${takeover.to} at ${new Date(takeover.at).toISOString()}; declare a new task or coordinate with them.`
        );
      }
      throw new HubConflict(`Task "${title}" is owned by ${existing.owner}; only the owner can change its status. Coordinate with them, or declare a separate task.`);
    }
    if (to === "todo") {
      throw new HubConflict(`To release "${title}", set status "abandoned" with an abandonReason; that makes it claimable again and records why.`);
    }
  }

  if (to === "done") {
    if (!completion || !completion.whatWasBuilt?.trim()) {
      throw new HubConflict(`Marking "${title}" done needs a completion with whatWasBuilt. Call get_diff_for_task first and build the report from the real diff.`);
    }
    if (!(completion.filesChanged?.length ?? 0) && completion.noFileChanges !== true) {
      throw new HubConflict(
        `Marking "${title}" done needs completion.filesChanged from get_diff_for_task. If the work genuinely changed no files (research, docs elsewhere), set completion.noFileChanges: true.`
      );
    }
  }
  if (to === "abandoned" && !abandonReason?.trim()) {
    throw new HubConflict(`Abandoning "${title}" needs an abandonReason, so teammates know why it stopped and don't walk the same dead end.`);
  }
}

export function updateTaskStatus(
  cwd: string,
  input: {
    memberName?: string;
    agent?: string | null;
    taskId: string;
    status: TaskStatus;
    completion?: {
      whatWasBuilt: string;
      decisions?: Decision[];
      filesChanged?: FileChange[];
      noFileChanges?: boolean;
      knownLimitations?: string;
      nextSteps?: string;
    };
    abandonReason?: string;
  }
): Task & { uncommittedFileWarnings?: string[]; pushNotice?: string } {
  const h = openHub(cwd);
  const member = actor(h.code, input.memberName);
  requireHub(h);

  const w = hubWrite(h.code, h.hub, () => {
    const existing = getTask(h.hub, input.taskId);
    if (!existing) throw new HubConflict(`No task ${input.taskId} on the hub branch.`);
    assertTransition(existing, member, input.status, input.completion, input.abandonReason);

    const completion: TaskCompletion | null = input.completion
      ? {
          whatWasBuilt: input.completion.whatWasBuilt,
          decisions: input.completion.decisions ?? [],
          filesChanged: input.completion.filesChanged ?? [],
          ...(input.completion.noFileChanges ? { noFileChanges: true } : {}),
          knownLimitations: input.completion.knownLimitations,
          nextSteps: input.completion.nextSteps,
        }
      : existing.completion;

    const updated: Task = {
      ...existing,
      status: input.status,
      // Abandoning releases the task so anyone can claim it again.
      owner: input.status === "abandoned" ? null : existing.owner,
      agent: input.agent ?? existing.agent,
      completion,
      abandonReason: input.abandonReason ?? existing.abandonReason,
      updatedAt: now(),
    };
    const path = writeTask(h.hub, updated);
    return { paths: [relativeToRepo(h.hub, path), ...board(h)], message: `hub: ${byline(member, input.agent)} sets "${updated.title}" -> ${input.status}`, result: updated };
  });
  const updated = w.result;

  // Catches "marked done, but the real code never left this laptop".
  let uncommittedFileWarnings: string[] | undefined;
  if (input.status === "done" && updated.completion?.filesChanged?.length) {
    const problems = updated.completion.filesChanged
      .map((fc) => ({ path: fc.path, status: checkFileCommitStatus(h.code, fc.path) }))
      .filter((r) => r.status !== "committed_and_pushed");
    if (problems.length > 0) {
      uncommittedFileWarnings = problems.map((p) => `${p.path}: ${p.status} - teammates will NOT see this file's content until you commit and push it.`);
    }
  }

  return { ...updated, ...(uncommittedFileWarnings ? { uncommittedFileWarnings } : {}), ...pushNotice(h.code, w) };
}

export function logActivity(
  cwd: string,
  input: { memberName?: string; agent?: string | null; kind: string; detail: string; files?: string[] }
): ActivityEvent & { pushNotice?: string } {
  const h = openHub(cwd);
  const member = actor(h.code, input.memberName);
  assertSingleLineField("kind", input.kind);
  requireHub(h);

  const event: ActivityEvent = {
    id: nanoid(),
    member,
    agent: input.agent ?? null,
    kind: input.kind,
    detail: input.detail,
    files: input.files ?? [],
    createdAt: now(),
  };
  const w = hubWrite(h.code, h.hub, () => {
    const path = writeActivity(h.hub, event);
    return { paths: [relativeToRepo(h.hub, path)], message: `hub: ${byline(member, input.agent)} activity - ${input.kind}`, result: event };
  });
  return { ...event, ...pushNotice(h.code, w) };
}

export function recordFileNote(
  cwd: string,
  input: { memberName?: string; agent?: string | null; filePath: string; summary: string; reasoning?: string }
): FileNote & { pushNotice?: string } {
  const h = openHub(cwd);
  const member = actor(h.code, input.memberName);
  sanitizeRelativePath(input.filePath);
  requireHub(h);

  const note: FileNote = {
    id: nanoid(),
    member,
    agent: input.agent ?? null,
    filePath: input.filePath,
    summary: input.summary,
    reasoning: input.reasoning ?? null,
    // Pinned to the code commit this was true as of - re-verified on every
    // read so a reader knows if the file has moved on since.
    anchor: { path: input.filePath, commitHash: currentCommit(h.code) },
    createdAt: now(),
  };
  const w = hubWrite(h.code, h.hub, () => {
    const path = writeFileNote(h.hub, note);
    return { paths: [relativeToRepo(h.hub, path)], message: `hub: ${byline(member, input.agent)} note on ${input.filePath}`, result: note };
  });
  return { ...note, ...pushNotice(h.code, w) };
}

function withAnchorStatus(check: (p: string, c: string) => AnchorStatus, notes: FileNote[]): (FileNote & { anchorStatus: AnchorStatus })[] {
  return notes.map((n) => ({ ...n, anchorStatus: check(n.anchor.path, n.anchor.commitHash) }));
}

export function getFileHistory(cwd: string, filePath: string): { notes: (FileNote & { anchorStatus: AnchorStatus })[]; syncMessage?: string } {
  const h = openHub(cwd);
  const notes = withAnchorStatus(anchorChecker(h.code), listFileNotes(h.hub, filePath));
  return { notes, ...status(h) };
}

/**
 * What actually changed since this task was claimed - committed and
 * uncommitted. Meant to be called right before writing a completion
 * report, so `filesChanged` comes from the real diff instead of memory.
 */
export function getDiffForTask(cwd: string, taskId: string): DiffSince & { taskId: string; baseCommit: string | null; syncMessage?: string } {
  const h = openHub(cwd);
  const task = getTask(h.hub, taskId);
  if (!task) throw new HubConflict(`No task ${taskId} on the hub branch.`);

  if (!task.baseCommit) {
    return {
      taskId,
      baseCommit: null,
      files: [],
      stat: "",
      patch: null,
      truncated: false,
      note: "No base commit recorded for this task - it was declared before base commits were tracked, or was never claimed. Claim a task first so there's a 'work starts here' mark to diff against.",
      ...status(h),
    };
  }
  return { taskId, baseCommit: task.baseCommit, ...diffSince(h.code, task.baseCommit), ...status(h) };
}

/**
 * The full status-transition history of a task, oldest first. Hub branch
 * history first; for tasks migrated from 1.x, the code branch's earlier
 * history (from the recorded source commit) is prepended so nothing that
 * was visible before is lost.
 */
export function getTaskHistory(
  cwd: string,
  taskId: string
): { history: { commitHash: string; author: string; when: string; subject: string; task: Task | null }[]; syncMessage?: string } {
  const h = openHub(cwd);
  const relPath = relativeToRepo(h.hub, taskFilePath(h.hub, taskId));
  const versions = h.ready ? fileVersionHistory(h.hub, relPath) : [];
  const seen = new Set(versions.map((v) => v.commitHash));
  const earlier: typeof versions = [];
  if (h.ready) {
    for (const rec of readMigrationRecords(h.hub)) {
      for (const v of fileVersionHistory(h.code, relPath, rec.sourceCommit)) {
        if (!seen.has(v.commitHash)) {
          seen.add(v.commitHash);
          earlier.push(v);
        }
      }
    }
  }
  earlier.sort((a, b) => a.when.localeCompare(b.when));
  return {
    history: [...earlier, ...versions].map((v) => {
      let task: Task | null = null;
      try {
        task = JSON.parse(v.content);
      } catch {
        task = null;
      }
      return { commitHash: v.commitHash, author: v.author, when: v.when, subject: v.subject, task };
    }),
    ...status(h),
  };
}

/**
 * Single-file check right before an edit (check_file_before_edit tool):
 * has anyone touched this file recently, and does its note history say
 * something to know before changing it?
 */
export function checkFileBeforeEdit(
  cwd: string,
  filePath: string,
  memberName?: string
): {
  notes: (FileNote & { anchorStatus: AnchorStatus })[];
  recentCommitters: { author: string; when: string; subject: string }[];
  syncMessage?: string;
} {
  const h = openHub(cwd);
  const member = actor(h.code, memberName);
  return {
    notes: withAnchorStatus(anchorChecker(h.code), listFileNotes(h.hub, filePath)),
    recentCommitters: recentCommitters(h.code, { paths: [filePath], windowSeconds: 900, excludeAuthor: member }),
    ...status(h),
  };
}

/**
 * The pre-edit hook path (`check-file` CLI). Runs on every edit, so it
 * never touches the hub worktree: notes are read from the hub branch ref
 * with `git show`, and the fetch is throttled and backgrounded by the
 * caller (throttledFetch).
 */
export function checkFileForHook(
  cwd: string,
  filePath: string,
  memberName?: string
): { notes: (FileNote & { anchorStatus: AnchorStatus })[]; recentCommitters: { author: string; when: string; subject: string }[]; syncMessage?: string } {
  const code = findRepoRoot(cwd);
  const member = actor(code, memberName);
  const safe = sanitizeRelativePath(filePath).split("\\").join("/");
  const prefix = `.hub/notes/${safe}/`;
  const notes = readHubFilesFromRef(code, prefix)
    .filter((f) => !f.path.slice(prefix.length).includes("/"))
    .map((f) => {
      try {
        return normalizeNote(JSON.parse(f.content));
      } catch {
        return null;
      }
    })
    .filter((n): n is FileNote => n !== null)
    .sort((a, b) => a.createdAt - b.createdAt);
  const failures = consecutiveFetchFailures(code);
  return {
    notes: withAnchorStatus(anchorChecker(code), notes),
    recentCommitters: recentCommitters(code, { paths: [filePath], windowSeconds: 900, excludeAuthor: member }),
    ...(failures > 0 ? { syncMessage: `${failures} background fetch(es) failed in a row - this check may be stale.` } : {}),
  };
}

export function getPlan(cwd: string): { requirements: string; design: string; syncMessage?: string } {
  const h = openHub(cwd);
  return { requirements: readPlanDoc(h.hub, "requirements"), design: readPlanDoc(h.hub, "design"), ...status(h) };
}

export function updatePlan(cwd: string, input: { memberName?: string; doc: PlanDoc; content: string }): { path: string; pushNotice?: string } {
  // Local copy first, without syncing: the version this clone last saw.
  const h = openHub(cwd, { sync: false });
  const member = actor(h.code, input.memberName);
  requireHub(h);
  let runs = 0;
  const abs = planFilePath(h.hub, input.doc);
  const rel = relativeToRepo(h.hub, abs);
  const read = () => (existsSync(abs) ? readFileSync(abs, "utf8") : null);
  const seen = read();
  const w = hubWrite(h.code, h.hub, () => {
    // Prose can't be merged safely: if the doc changed on origin since this
    // clone last saw it (hubWrite syncs first), or a teammate's version won
    // the push race, say who instead of overwriting their edit.
    if (++runs > 1 || read() !== seen) {
      throw new HubConflict(
        `${input.doc}.md was updated on the hub branch by ${lastAuthorOnOrigin(h.hub, rel)} while you were editing it. Call get_plan again, re-apply your change to their version, and update_plan again.`
      );
    }
    const path = writePlanDoc(h.hub, input.doc, input.content);
    return { paths: [relativeToRepo(h.hub, path)], message: `hub: ${member} updates ${input.doc}.md`, result: path };
  });
  return { path: planFilePath(h.hub, input.doc), ...pushNotice(h.code, w) };
}

/**
 * One deterministic call assembling everything a joining agent needs:
 * requirements + design, active tasks (with blockers and lease state),
 * recently completed and abandoned tasks, recent activity, and
 * anchor-verified file history for every file those completions touched.
 */
export function getHandoffBrief(
  cwd: string,
  opts: { scope?: string[]; doneLimit?: number } = {}
): HandoffBrief & { syncMessage?: string; legacyNotice?: string } {
  const h = openHub(cwd);

  const allTasks = listTasks(h.hub);
  const inScope = (t: Task) => !opts.scope || opts.scope.length === 0 || overlappingScope(t.scope, opts.scope).length > 0;

  const activeTasks = allTasks
    .filter((t) => ACTIVE_STATUSES.includes(t.status) && inScope(t))
    .map((t) => ({ ...t, blockedBy: resolveBlockedBy(h.hub, t), leaseExpired: leaseExpired(t) }));
  const recentlyDone = allTasks
    .filter((t) => t.status === "done" && inScope(t))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, opts.doneLimit ?? 10);
  const recentlyAbandoned = allTasks
    .filter((t) => t.status === "abandoned" && inScope(t))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, opts.doneLimit ?? 10);

  const touchedFiles = new Set<string>();
  for (const t of recentlyDone) {
    for (const fc of t.completion?.filesChanged ?? []) touchedFiles.add(fc.path);
  }

  const check = anchorChecker(h.code);
  const fileHistory: HandoffBrief["fileHistory"] = {};
  for (const path of touchedFiles) {
    try {
      fileHistory[path] = withAnchorStatus(check, listFileNotes(h.hub, path));
    } catch {
      /* a path that can't be a notes dir (e.g. absolute) has no notes */
    }
  }

  return {
    requirements: readPlanDoc(h.hub, "requirements"),
    design: readPlanDoc(h.hub, "design"),
    activeTasks,
    recentlyDone,
    recentlyAbandoned,
    recentActivity: listActivity(h.hub),
    fileHistory,
    ...status(h),
  };
}

/**
 * Searches what teammates already decided: completion decisions (decision,
 * why, alternatives) and file notes (summary, reasoning). Every query word
 * must appear.
 */
export function searchDecisions(cwd: string, input: { query: string; limit?: number }): { results: SearchHit[]; syncMessage?: string } {
  const h = openHub(cwd);
  const check = anchorChecker(h.code);
  const notes = listAllFileNotes(h.hub).map((n) => ({ ...n, anchorStatus: check(n.anchor.path, n.anchor.commitHash) }));
  return { results: searchIntent(listTasks(h.hub), notes, input.query, input.limit ?? 20), ...status(h) };
}

/** Done tasks since a cutoff (`12h`, `3d`, `2w`, or `YYYY-MM-DD` at local midnight). */
export function getChangelog(cwd: string, since: string): { since: string; tasks: Task[]; markdown: string; syncMessage?: string } {
  const cutoff = parseSince(since);
  const h = openHub(cwd);
  const tasks = changelogTasks(listTasks(h.hub), cutoff);
  return { since: new Date(cutoff).toISOString(), tasks, markdown: changelogMarkdown(tasks, cutoff), ...status(h) };
}

/**
 * `migrate --all-branches`: imports `.hub/` from every local and remote
 * branch without checking anything out. Idempotent per branch.
 */
export function migrateAllBranches(cwd: string): { reports: MigrationReport[]; syncMessage?: string } {
  const h = openHub(cwd);
  requireHub(h);
  const reports: MigrationReport[] = [];
  for (const { ref, name } of listBranchRefs(h.code)) {
    try {
      reports.push(migrateRef(h.code, h.hub, ref, name));
    } catch (e) {
      reports.push({ branch: name, migrated: false, rewrittenSince: false, imported: 0, lines: [`failed: ${e instanceof Error ? e.message : String(e)}`] });
    }
  }
  return { reports, ...status(h) };
}

export { taskFilePath };
