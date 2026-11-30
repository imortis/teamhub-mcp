#!/usr/bin/env node
// teamhub-hook-version: 2.4.0 (teamhub doctor compares this with the installed package)
// Claude Code Stop hook: when the agent is about to stop while it still owns
// a task with changes since the claim, ask it (once per task per session)
// to close the task properly: get_diff_for_task, then update_task_status
// with a completion. A draft completion prefilled from the diff is included.
// The gap this closes: the PreToolUse gate makes agents check in before
// editing, but nothing made them record what they did afterwards.
//
// Register in .claude/settings.json (written by `teamhub init`):
//   { "hooks": { "Stop": [{ "hooks": [{ "type": "command",
//       "command": "node hooks/claude-code/stop.mjs" }] }] } }
// HUB_STOP_NUDGE=off disables it.

import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOut, myActiveTasks } from "../lib/local-tasks.mjs";
import { gitRootOf } from "../lib/repo-root.mjs";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

try {
  if (process.env.HUB_STOP_NUDGE === "off") process.exit(0);
  let input = {};
  try {
    input = JSON.parse(await readStdin());
  } catch {
    input = {};
  }
  // Already continuing because of a Stop hook: never loop.
  if (input.stop_hook_active) process.exit(0);
  const root = gitRootOf(input.cwd || process.cwd());
  const session = String(input.session_id || "no-session");

  for (const t of myActiveTasks(root)) {
    if (!t.baseCommit) continue;
    const marker = join(tmpdir(), `.hub-stop-nudge-${createHash("sha1").update(`${session}\0${t.id}`).digest("hex")}`);
    if (existsSync(marker)) continue;
    const changed = new Set(
      [
        ...(gitOut(root, ["diff", "--name-only", t.baseCommit]) ?? "").split("\n"),
        ...(gitOut(root, ["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n"),
      ].filter(Boolean)
    );
    if (changed.size === 0) continue;
    writeFileSync(marker, String(Date.now()));
    const draft = {
      taskId: t.id,
      status: "done",
      completion: {
        whatWasBuilt: "<1-3 sentences>",
        decisions: [{ decision: "<what you chose>", why: "<why>", alternativesConsidered: "<what you rejected>" }],
        filesChanged: [...changed].slice(0, 40).map((path) => ({ path, purpose: "<what it is for>" })),
      },
    };
    console.log(
      JSON.stringify({
        decision: "block",
        reason:
          `teamhub: you still own task ${t.id} ("${t.title}") and ${changed.size} file(s) changed since you claimed it. ` +
          `Before stopping: call get_diff_for_task with taskId "${t.id}", then update_task_status with status "done" and a completion built from that diff ` +
          `(draft below; fill in the placeholders and drop files that aren't part of this task). ` +
          `If the work isn't finished, tell the user what's left instead; if you're dropping it, use status "abandoned" with an abandonReason. ` +
          `Draft: ${JSON.stringify(draft)}`,
      })
    );
    process.exit(0);
  }
} catch {
  /* never block stopping on a hook error */
}
process.exit(0);
