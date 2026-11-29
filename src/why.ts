// Intent blame: `teamhub why <file>[:line]` and the explain_line tool.
// git blame gives the commit behind a line; the commit links to the task
// that produced it, whose completion holds the decisions and their reasons.
//
// Link order:
//  1. exact - the commit message carries a `Teamhub-Task: <id>` trailer
//     (added by agents, or by the commit-msg hook init installs). GitHub
//     squash merges keep the original messages in the body, so it survives.
//  2. heuristic - no trailer: the commit's author is the task's owner or a
//     former owner, the commit's own changed paths intersect the task's
//     filesChanged, and its author date falls in [task created, done + 14 days].
//  3. otherwise "unknown: no teamhub record".

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { normalizePath } from "./scope.js";
import type { Decision, Task } from "./types.js";

const HEURISTIC_GRACE_MS = 14 * 86_400_000;
const ZERO = /^0{40}$/;

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

export interface BlameLine {
  line: number;
  content: string;
  commit: string;
  author: string;
  authorTime: number;
  summary: string;
  /** Path of the file in the blamed commit (differs after a rename). */
  origPath: string;
}

/** `git blame -C -M --porcelain`, one entry per final line. */
export function blame(codeRoot: string, file: string, line?: number): BlameLine[] {
  const args = ["blame", "-C", "-M", "--porcelain"];
  if (line !== undefined) args.push("-L", `${line},${line}`);
  args.push("--", file);
  const r = git(codeRoot, args);
  if (!r.ok) return [];
  const meta = new Map<string, { author: string; authorTime: number; summary: string; filename: string }>();
  const out: BlameLine[] = [];
  const lines = r.out.split("\n");
  let i = 0;
  while (i < lines.length) {
    const header = /^([0-9a-f]{40}) (\d+) (\d+)/.exec(lines[i]);
    if (!header) {
      i++;
      continue;
    }
    const sha = header[1];
    const finalLine = Number(header[3]);
    const m = meta.get(sha) ?? { author: "", authorTime: 0, summary: "", filename: file };
    i++;
    while (i < lines.length && !lines[i].startsWith("\t")) {
      const l = lines[i];
      if (l.startsWith("author ")) m.author = l.slice(7);
      else if (l.startsWith("author-time ")) m.authorTime = Number(l.slice(12)) * 1000;
      else if (l.startsWith("summary ")) m.summary = l.slice(8);
      else if (l.startsWith("filename ")) m.filename = l.slice(9);
      i++;
    }
    meta.set(sha, m);
    const content = (lines[i] ?? "").slice(1);
    i++;
    out.push({ line: finalLine, content, commit: sha, author: m.author, authorTime: m.authorTime, summary: m.summary, origPath: m.filename });
  }
  return out;
}

/**
 * Task ids from `Teamhub-Task:` lines. Real trailers first; then any such
 * line anywhere in the message, because squash merges keep the original
 * messages in the body (GitHub mid-body, `git merge --squash` indented),
 * where git's trailer parser doesn't look.
 */
export function trailerTaskIds(codeRoot: string, commit: string): string[] {
  const ids = new Set<string>();
  const r = git(codeRoot, ["log", "-1", "--format=%(trailers:key=Teamhub-Task,valueonly)", commit]);
  if (r.ok) for (const s of r.out.split("\n").map((x) => x.trim())) if (/^[0-9a-z]{1,64}$/.test(s)) ids.add(s);
  const body = git(codeRoot, ["log", "-1", "--format=%B", commit]);
  if (body.ok) for (const m of body.out.matchAll(/^[\s*>-]*Teamhub-Task:\s*([0-9a-z]{1,64})\s*$/gim)) ids.add(m[1]);
  return [...ids];
}

/** The commit's own changed paths, normalized, both sides of renames. */
export function commitPaths(codeRoot: string, commit: string): string[] {
  const r = git(codeRoot, ["show", "-M", "--name-status", "-z", "--format=", commit]);
  if (!r.ok) return [];
  const parts = r.out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < parts.length; ) {
    const st = parts[i++].trim();
    if (/^[RC]/.test(st)) {
      paths.push(parts[i++], parts[i++]);
    } else paths.push(parts[i++]);
  }
  return paths.filter(Boolean).map(normalizePath);
}

export interface TaskMatch {
  taskId: string;
  title: string;
  status: string;
  owner: string | null;
  match: "exact" | "heuristic";
  whatWasBuilt: string | null;
  decisions: Decision[];
  knownLimitations: string | null;
  doneAt: string | null;
}

export interface Explained {
  commit: string | null;
  author: string | null;
  date: string | null;
  summary: string | null;
  state: "linked" | "unknown" | "uncommitted";
  tasks: TaskMatch[];
}

export interface WhyLine extends Explained {
  line: number;
  content: string;
}

export interface WhyResult {
  filePath: string;
  /** One entry per line when a line was asked for; otherwise one per distinct commit. */
  lines?: WhyLine[];
  commits?: (Explained & { lines: number[] })[];
  note?: string;
}

function toMatch(t: Task, match: "exact" | "heuristic"): TaskMatch {
  return {
    taskId: t.id,
    title: t.title,
    status: t.status,
    owner: t.owner,
    match,
    whatWasBuilt: t.completion?.whatWasBuilt ?? null,
    decisions: t.completion?.decisions ?? [],
    knownLimitations: t.completion?.knownLimitations ?? null,
    doneAt: t.status === "done" ? new Date(t.updatedAt).toISOString() : null,
  };
}

export interface WhyDeps {
  codeRoot: string;
  tasks: Task[];
  /** Everyone who has owned the task (current owner, takeovers, status history). */
  formerOwners: (task: Task) => string[];
  includeAbandoned?: boolean;
}

export function explainCommit(deps: WhyDeps, commit: string, author: string, authorTime: number, summary: string): Explained {
  const base = { commit, author, date: new Date(authorTime).toISOString(), summary };
  const usable = deps.tasks.filter((t) => deps.includeAbandoned || t.status !== "abandoned");
  const byId = new Map(usable.map((t) => [t.id, t]));

  const exact = trailerTaskIds(deps.codeRoot, commit)
    .map((id) => byId.get(id))
    .filter((t): t is Task => !!t);
  if (exact.length) return { ...base, state: "linked", tasks: exact.sort((a, b) => b.updatedAt - a.updatedAt).map((t) => toMatch(t, "exact")) };

  // Prefilter by filesChanged before the costlier checks.
  const paths = new Set(commitPaths(deps.codeRoot, commit));
  const candidates = usable.filter((t) => (t.completion?.filesChanged ?? []).some((f) => paths.has(normalizePath(f.path))));
  const matches = candidates.filter((t) => {
    const end = t.status === "done" || t.status === "abandoned" ? t.updatedAt + HEURISTIC_GRACE_MS : Date.now() + HEURISTIC_GRACE_MS;
    if (authorTime < t.createdAt || authorTime > end) return false;
    return deps.formerOwners(t).includes(author);
  });
  if (matches.length) return { ...base, state: "linked", tasks: matches.sort((a, b) => b.updatedAt - a.updatedAt).map((t) => toMatch(t, "heuristic")) };
  return { ...base, state: "unknown", tasks: [] };
}

export function why(deps: WhyDeps, filePath: string, line?: number): WhyResult {
  const file = normalizePath(filePath);
  if (!existsSync(join(deps.codeRoot, file))) throw new Error(`${filePath}: no such file in this repo.`);
  const tracked = git(deps.codeRoot, ["ls-files", "--error-unmatch", "--", file]);
  if (!tracked.ok) throw new Error(`${filePath}: file not tracked by git, so it has no history to explain.`);
  const blamed = blame(deps.codeRoot, file, line);
  if (blamed.length === 0) {
    if (line !== undefined) throw new Error(`${filePath}:${line}: no such line (or the file is binary).`);
    return { filePath: file, commits: [], note: "empty or binary file" };
  }
  const cache = new Map<string, Explained>();
  const explain = (b: BlameLine): Explained => {
    if (ZERO.test(b.commit)) return { commit: null, author: null, date: null, summary: null, state: "uncommitted", tasks: [] };
    const hit = cache.get(b.commit);
    if (hit) return hit;
    const e = explainCommit(deps, b.commit, b.author, b.authorTime, b.summary);
    cache.set(b.commit, e);
    return e;
  };
  if (line !== undefined) {
    return { filePath: file, lines: blamed.map((b) => ({ line: b.line, content: b.content, ...explain(b) })) };
  }
  const groups = new Map<string, Explained & { lines: number[] }>();
  for (const b of blamed) {
    const key = ZERO.test(b.commit) ? "uncommitted" : b.commit;
    const g = groups.get(key) ?? { ...explain(b), lines: [] };
    g.lines.push(b.line);
    groups.set(key, g);
  }
  const commits = [...groups.values()].sort((a, b) => (b.date ?? "9999").localeCompare(a.date ?? "9999"));
  return { filePath: file, commits };
}

function lineRanges(lines: number[]): string {
  const out: string[] = [];
  let start = lines[0];
  let prev = lines[0];
  for (const n of lines.slice(1).concat([NaN])) {
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    out.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = n;
  }
  return out.join(", ");
}

function explainedText(e: Explained, indent: string): string[] {
  if (e.state === "uncommitted") return [`${indent}not committed yet`];
  const out = [`${indent}commit ${e.commit?.slice(0, 8)} by ${e.author} on ${e.date?.slice(0, 10)}: ${e.summary}`];
  if (e.state === "unknown") out.push(`${indent}unknown: no teamhub record for this commit`);
  for (const t of e.tasks) {
    out.push(`${indent}task ${t.taskId} "${t.title}" (${t.status}${t.owner ? `, ${t.owner}` : ""}) - ${t.match === "exact" ? "exact, via Teamhub-Task trailer" : "heuristic match"}`);
    if (t.whatWasBuilt) out.push(`${indent}  built: ${t.whatWasBuilt}`);
    for (const d of t.decisions) out.push(`${indent}  decision: ${d.decision} - ${d.why}${d.alternativesConsidered ? ` (considered: ${d.alternativesConsidered})` : ""}`);
    if (t.knownLimitations) out.push(`${indent}  known limitations: ${t.knownLimitations}`);
  }
  return out;
}

export function whyText(r: WhyResult): string {
  const out: string[] = [];
  for (const l of r.lines ?? []) {
    out.push(`${r.filePath}:${l.line}  ${l.content.trim().slice(0, 100)}`);
    out.push(...explainedText(l, "  "));
  }
  for (const c of r.commits ?? []) {
    out.push(`${r.filePath} lines ${lineRanges(c.lines)}`);
    out.push(...explainedText(c, "  "));
    out.push("");
  }
  if (r.note) out.push(`(${r.note})`);
  return out.join("\n").trimEnd() + "\n";
}
