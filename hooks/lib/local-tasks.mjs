// teamhub-hook-version: 2.3.0 (teamhub doctor compares this with the installed package)
// Reads this clone's local copy of the hub tasks (the private hub worktree
// inside the git common dir). No network and no teamhub process: hooks
// that run on every commit or every stop must be instant.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

/** Tasks the current git user owns and is still working on. */
export function myActiveTasks(cwd) {
  const me = gitOut(cwd, ["config", "user.name"]);
  if (!me) return [];
  return localHubTasks(cwd).filter((t) => t.owner === me && (t.status === "claimed" || t.status === "in_progress"));
}
