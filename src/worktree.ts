// One worktree per task (F5): `teamhub start <taskId>` gives an agent its
// own checkout and branch, `teamhub finish <taskId>` cleans it up.
//
//   start   worktree at <repo-parent>/<repo>.worktrees/<id>-<slug> on branch
//           th/<id>-<slug> from --base (default HEAD), then claims the task
//           from inside it (so baseCommit is the worktree's base and the
//           claim is recorded for that worktree - D20). Re-running reuses
//           the same worktree. A failed claim removes what it created.
//   finish  removes the worktree, keeps the branch. Refuses while files
//           are uncommitted or the branch has commits on no remote (D8),
//           unless --force; refuses when run from inside that worktree.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { canonicalPath, findRepoRoot, gitCommonDir } from "./git/repo.js";
import { claimTask, getContext } from "./mcp/tools.js";

export class WorktreeRefusal extends Error {}

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

export function taskSlug(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "task";
}

interface WorktreeEntry {
  path: string;
  branch?: string;
}

function listWorktrees(code: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of git(code, ["worktree", "list", "--porcelain"]).out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9) };
      out.push(cur);
    } else if (line.startsWith("branch ") && cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
  }
  return out;
}

/** The main worktree's root (the parent of the git common dir). */
function mainRoot(code: string): string {
  return dirname(gitCommonDir(code));
}

export interface StartResult {
  taskId: string;
  path: string;
  branch: string;
  reused: boolean;
}

export function startTask(cwd: string, taskId: string, opts: { base?: string; memberName?: string } = {}): StartResult {
  const code = findRepoRoot(cwd);
  const task = getContext(code).tasks.find((t) => t.id === taskId);
  if (!task) throw new WorktreeRefusal(`No task ${taskId} on the hub branch (see ids with: teamhub status).`);
  if (task.status === "done") throw new WorktreeRefusal(`Task "${task.title}" is already done. Declare a follow-up task instead.`);
  const slug = taskSlug(task.title);
  const branch = `th/${task.id}-${slug}`;
  const root = mainRoot(code);
  const dir = resolve(dirname(root), `${basename(root)}.worktrees`, `${task.id}-${slug}`);

  const existing = listWorktrees(code).find((w) => canonicalPath(w.path) === canonicalPath(dir));
  let reused = false;
  if (existing) {
    if (existing.branch !== branch) throw new WorktreeRefusal(`${dir} is already a worktree on "${existing.branch ?? "a detached HEAD"}", not ${branch}. Move it or remove it first.`);
    reused = true;
  } else {
    if (existsSync(dir)) throw new WorktreeRefusal(`${dir} already exists and isn't a worktree of this repo. Move it first.`);
    if (git(code, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok) {
      const where = listWorktrees(code).find((w) => w.branch === branch);
      throw new WorktreeRefusal(`Branch ${branch} already exists${where ? `, checked out at ${where.path}` : ""}. Finish or delete it first.`);
    }
    const add = git(code, ["worktree", "add", "-b", branch, dir, opts.base ?? "HEAD"]);
    if (!add.ok) throw new WorktreeRefusal(`git worktree add failed: ${add.err.split("\n")[0]}`);
  }

  const baseCommit = git(dir, ["rev-parse", "HEAD"]).out;
  try {
    claimTask(dir, { taskId: task.id, agent: "teamhub-cli", memberName: opts.memberName, ...(reused ? {} : { baseCommit }) });
  } catch (e) {
    if (!reused) {
      git(code, ["worktree", "remove", "--force", dir]);
      git(code, ["branch", "-D", branch]);
    }
    throw e;
  }
  return { taskId: task.id, path: dir, branch, reused };
}

export interface FinishResult {
  taskId: string;
  removed: boolean;
  path: string | null;
  branch?: string;
}

export function finishTask(cwd: string, taskId: string, opts: { force?: boolean } = {}): FinishResult {
  const code = findRepoRoot(cwd);
  const wt = listWorktrees(code).find((w) => w.branch?.startsWith(`th/${taskId}-`));
  if (!wt) {
    git(code, ["worktree", "prune"]);
    return { taskId, removed: false, path: null };
  }
  if (!existsSync(wt.path)) {
    git(code, ["worktree", "prune"]);
    return { taskId, removed: false, path: wt.path, branch: wt.branch };
  }
  const here = canonicalPath(resolve(cwd));
  const target = canonicalPath(wt.path);
  if (here === target || here.startsWith(target + (process.platform === "win32" ? "\\" : "/"))) {
    throw new WorktreeRefusal(`You're inside ${wt.path}. Run teamhub finish ${taskId} from the main checkout (${mainRoot(code)}).`);
  }
  if (!opts.force) {
    const dirty = git(wt.path, ["status", "--porcelain"]).out;
    if (dirty) throw new WorktreeRefusal(`${wt.path} has uncommitted changes:\n${dirty.split("\n").slice(0, 10).join("\n")}\nCommit or stash them, or pass --force to discard them.`);
    const unpushed = git(code, ["rev-list", "--oneline", wt.branch!, "--not", "--remotes"]).out;
    if (unpushed) throw new WorktreeRefusal(`${wt.branch} has commits that exist on no remote:\n${unpushed.split("\n").slice(0, 10).join("\n")}\nPush the branch (git -C "${wt.path}" push -u origin ${wt.branch}), or pass --force (the branch is kept either way).`);
  }
  const rm = git(code, ["worktree", "remove", ...(opts.force ? ["--force"] : []), wt.path]);
  if (!rm.ok) throw new WorktreeRefusal(`git worktree remove failed: ${rm.err.split("\n")[0]}`);
  return { taskId, removed: true, path: wt.path, branch: wt.branch };
}

/** The line people paste to open their agent in the new worktree. */
export function startHint(r: StartResult): string {
  const q = /\s/.test(r.path) ? `"${r.path}"` : r.path;
  return `cd ${q}   # then start your agent there (claude, cursor, opencode, ...)`;
}

