// teamhub-hook-version: 2.3.0 (teamhub doctor compares this with the installed package)
// Shared helper: returns the current shared-team HANDOFF BRIEF as a
// plain-text block for injecting into an agent's context window, or null if
// unavailable. Pure Node (no bash/Git-Bash/WSL dependency) so this works
// identically on Windows, Mac, and Linux - Node is already a hard
// dependency of hub-server itself.
//
// hub-server is a LOCAL MCP server (no hosted service, no URL) - this
// shells out to `hub-server handoff`, which does a git fetch + fast-forward
// pull before reading, so it's always fresh.

import { runHubServer } from "./run-hub-server.mjs";

export function fetchHubContext(opts = {}) {
  let response;
  try {
    // `cwd` matters on harnesses that run hooks from somewhere other than
    // the repo root (Antigravity passes workspacePaths rather than setting
    // the process directory) - without it, hub-server resolves the wrong
    // repo, or none at all.
    response = runHubServer(["handoff"], opts.cwd ? { cwd: opts.cwd } : {});
  } catch {
    // hub-server not installed, not a git repo, or unreachable - degrade
    // silently so this never blocks a session.
    return null;
  }
  if (!response || !response.trim()) return null;

  return [
    "## Shared team handoff brief (teamhub, from this repo's hub branch)",
    "",
    "This repo is shared with teammates using their own AI coding agents.",
    "This is the FULL current state: project requirements/design, what's",
    "still to do, what teammates just finished (with their reasoning and",
    "decisions), and file-level history. Read it before asking the user",
    "to re-explain anything they've already told a teammate's agent.",
    "",
    "Tell the user which repo this is (the `activeRepo` field below) the",
    "first time it comes up, so a wrong one gets caught early. If they say",
    "it's wrong or they want a different project, call set_repo.",
    "",
    "As you work: call declare_task before starting something new (check",
    "the conflicts, recentActivityNearby and blockedBy it returns),",
    "claim_task to take an existing one, get_diff_for_task before writing a",
    "completion so it reflects what actually changed, update_task_status",
    "with a structured `completion` when done (not a one-line summary),",
    "record_file_note when you finish touching a file,",
    "check_file_before_edit before editing a shared-interface file in a",
    "long session, and update_plan if requirements or design changed.",
    "",
    "```json",
    response.trim(),
    "```",
  ].join("\n");
}
