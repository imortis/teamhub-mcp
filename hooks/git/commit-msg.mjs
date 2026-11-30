#!/usr/bin/env node
// teamhub-hook-version: 2.4.0 (teamhub doctor compares this with the installed package)
// git commit-msg hook (installed by `teamhub init` into .git/hooks/commit-msg).
// Adds a `Teamhub-Task: <id>` trailer when the committer has exactly one
// claimed or in-progress task in this clone, so `teamhub why` can link the
// code back to the task's recorded decisions. Never on hub-branch commits,
// never when a Teamhub-Task trailer is already present, and it never fails
// a commit. HUB_TRAILER=off disables it.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gitOut, hubBranchName, myActiveTasks } from "../lib/local-tasks.mjs";

try {
  const msgFile = process.argv[2];
  if (!msgFile || process.env.HUB_TRAILER === "off") process.exit(0);
  const cwd = process.cwd();
  if (gitOut(cwd, ["branch", "--show-current"]) === hubBranchName()) process.exit(0);
  const msg = readFileSync(msgFile, "utf8");
  if (/^Teamhub-Task:/im.test(msg)) process.exit(0);
  const mine = myActiveTasks(cwd);
  if (mine.length !== 1 || !/^[0-9a-z]{1,64}$/.test(mine[0].id)) process.exit(0);
  spawnSync("git", ["interpret-trailers", "--in-place", "--if-exists", "doNothing", "--trailer", `Teamhub-Task: ${mine[0].id}`, msgFile], { cwd });
} catch {
  /* never block a commit */
}
process.exit(0);
