// Commands hooks and maintenance use: handoff, check-file, migrate.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHandoffBrief, checkFileForHook, migrateAllBranches, syncClosedIssues } from "../mcp/tools.js";
import { findRepoRoot, getRemoteUrl, throttledFetch, hubBranch, hubWorktreePath } from "../git/repo.js";
import { args, startDir, type Command } from "./args.js";

export const plumbingCommands: Record<string, Command> = {
  // The deterministic payload hooks inject at session start: requirements,
  // design, active tasks, structured completion reports and anchor-verified
  // file history - the same brief whichever harness or model asks.
  handoff: async () => {
    const dir = startDir();
    // Session start: at most hourly, mark imported tasks whose GitHub issue
    // closed (unclaimed -> abandoned, claimed -> owner warned). Best effort,
    // capped at 5 s, skipped entirely when nothing was imported.
    const stamp = join(tmpdir(), `.hub-issue-sync-${createHash("sha1").update(findRepoRoot(dir)).digest("hex")}`);
    let due = true;
    try {
      due = Date.now() - statSync(stamp).mtimeMs > 3600_000;
    } catch {
      /* never synced */
    }
    const tasksDir = join(hubWorktreePath(findRepoRoot(dir)), ".hub", "tasks");
    const hasImported = existsSync(tasksDir) && readdirSync(tasksDir).some((f) => /^gh\d+\.json$/.test(f));
    if (due && hasImported && process.env.HUB_ISSUE_SYNC !== "off") {
      try {
        writeFileSync(stamp, String(Date.now()));
        await Promise.race([syncClosedIssues(dir), new Promise((r) => setTimeout(r, 5000))]);
      } catch {
        /* no GitHub access: the brief is still useful */
      }
    }
    const brief = getHandoffBrief(dir, { incoming: "brief" });
    const root = findRepoRoot(dir);
    console.log(JSON.stringify({ activeRepo: { localPath: root, remoteUrl: getRemoteUrl(root) }, ...brief }, null, 2));
  },

  // Fast single-file check for a PreToolUse hook, right before an edit.
  "check-file": async () => {
    // Hooks pass the path via HUB_CHECK_FILE_PATH rather than argv: it traces
    // back to an LLM-influenced tool call, and on Windows the hook runs this
    // CLI through cmd.exe, which re-parses its own command line (%VAR%
    // expansion, & and | chaining). An environment variable is never
    // re-parsed. argv stays as a fallback for running it by hand.
    const filePath = process.env.HUB_CHECK_FILE_PATH || args[1];
    if (!filePath) {
      console.error("Usage: teamhub check-file <path>  (or set HUB_CHECK_FILE_PATH)");
      return 1;
    }
    // Runs before every edit: fetch at most once per HUB_FETCH_THROTTLE_SECS
    // (default 120) in the background, wait at most 3 s, never touch the hub
    // worktree.
    const dir = startDir();
    await throttledFetch(findRepoRoot(dir), 3000);
    console.log(JSON.stringify(checkFileForHook(dir, filePath), null, 2));
  },

  // One-time import of 1.x .hub/ data. The current branch migrates
  // automatically; this covers every other local and remote branch.
  migrate: () => {
    if (!args.includes("--all-branches")) {
      console.error("Usage: teamhub migrate --all-branches   (the current branch migrates automatically)");
      return 1;
    }
    const dir = startDir();
    const { reports, syncMessage } = migrateAllBranches(dir);
    const b = hubBranch();
    let touched = 0;
    for (const r of reports) {
      if (!r.migrated && r.lines.length === 0) continue;
      touched++;
      console.log(`${r.branch}: imported ${r.imported} record(s)`);
      for (const l of r.lines) console.log(`  ${l}`);
    }
    console.log(touched ? `\nMigrated ${touched} branch(es) into "${b}".` : `Nothing to migrate: every branch's .hub/ is already on "${b}".`);
    const root = findRepoRoot(dir);
    if (existsSync(join(root, ".hub"))) {
      const note = [
        "# Moved",
        "",
        `teamhub-mcp 2.0 keeps shared state on the "${b}" branch, not here. This folder is the old 1.x copy and is no longer read.`,
        "It is safe to delete once every teammate runs teamhub-mcp 2.x: git rm -r .hub",
        "",
      ].join("\n");
      writeFileSync(join(root, ".hub", "README.md"), note);
      console.log("Your code branch still has the old .hub/ folder. Wrote .hub/README.md explaining the move; delete the folder when the whole team is on 2.x (git rm -r .hub).");
    }
    if (syncMessage) console.log(`(${syncMessage})`);
  },
};
