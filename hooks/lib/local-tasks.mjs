// teamhub-hook-version: 2.4.0 (teamhub doctor compares this with the installed package)
// Reads this clone's local copy of the hub tasks (the private hub worktree
// inside the git common dir). No network and no teamhub process: hooks
// that run on every commit or every stop must be instant.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export function gitOut(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? (r.stdout ?? "").trim() : null;
}

export function hubBranchName() {
  return (process.env.HUB_BRANCH || "hub").trim();
}

/** Tasks from the local hub worktree, or [] when there is none yet. */
export function localHubTasks(cwd) {
  const common = gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return [];
  const dir = join(common, "hub-worktree", ".hub", "tasks");
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const t = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (t && typeof t.id === "string") out.push(t);
    } catch {
      /* a corrupt record is skipped */
    }
  }
  return out;
}

/** Who "me" is: git config teamhub.member, else user.name (same rule as the package). */
export function memberName(cwd) {
  return gitOut(cwd, ["config", "teamhub.member"]) || gitOut(cwd, ["config", "user.name"]);
}

function canonical(p) {
  try {
    p = realpathSync.native(p);
  } catch {
    p = resolve(p);
  }
  p = resolve(p);
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Tasks I own and am still working on, from this worktree's point of view:
 * a task claimed from another worktree of this clone belongs to that
 * worktree; one with no worktree record (claimed before 2.3) counts here.
 */
export function myActiveTasks(cwd) {
  const me = memberName(cwd);
  if (!me) return [];
  const common = gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const top = gitOut(cwd, ["rev-parse", "--show-toplevel"]);
  let claims = {};
  try {
    if (common && existsSync(join(common, "teamhub-claims.json"))) claims = JSON.parse(readFileSync(join(common, "teamhub-claims.json"), "utf8")) || {};
  } catch {
    claims = {};
  }
  const here = top ? canonical(top) : null;
  return localHubTasks(cwd).filter(
    (t) => t.owner === me && (t.status === "claimed" || t.status === "in_progress") && (claims[t.id] === undefined || claims[t.id] === here)
  );
}
