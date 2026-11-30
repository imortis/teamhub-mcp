#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildMcpServer } from "./mcp/server.js";
import {
  getContext,
  getHandoffBrief,
  checkFileForHook,
  getChangelog,
  migrateAllBranches,
  claimTask,
  updateTaskStatus,
  leaseExpired,
  explainLine,
  importIssues,
  prComment,
  syncAgentsMd,
  syncClosedIssues,
} from "./mcp/tools.js";
import { whyText } from "./why.js";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { runInit } from "./init.js";
import { runDoctor, formatDoctor } from "./doctor.js";
import { packageVersion } from "./mcp/server.js";
import { findRepoRoot, getRemoteUrl, throttledFetch, hubBranch, hubWorktreePath } from "./git/repo.js";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const startDir = () => process.env.HUB_REPO_PATH || process.cwd();

function fail(err: unknown): never {
  console.error(`teamhub: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

/** Value after a flag (`--flag value` or `--flag=value`). */
function flag(name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}
function flags(name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1]) out.push(args[i + 1]);
    else if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
  });
  return out;
}

const HELP = `teamhub ${packageVersion()} - shared context for teams where everyone uses their own AI coding agent

Setup
  teamhub init [--force] [--agents claude,antigravity,cursor,opencode,codex|all]
  teamhub doctor [--json]                  check the setup end to end, with fixes

For people (no agent needed)
  teamhub status [--json]                  what's in progress, up for grabs, done
  teamhub claim <taskId>                   take a task
  teamhub done <taskId> --built "<what>" (--file <path> ... | --no-files)
               [--decision "<choice> :: <why>"] ...
  teamhub changelog [--since 7d|12h|2w|YYYY-MM-DD] [--json]
  teamhub why <file>[:line] [--json] [--include-abandoned]
                                           the task and decisions behind the code

GitHub
  teamhub import-issues [--label L] [--assignee A] [--limit 100] [--any-author]
  teamhub pr-comment <taskId> [--pr N] [--dry-run]

Agents without hooks
  teamhub agents-md [--check]              keep a teamhub block in AGENTS.md

Maintenance
  teamhub migrate --all-branches           import 1.x .hub/ data from every branch
  teamhub handoff                          the brief hooks inject (JSON)
  teamhub check-file <path>                pre-edit check used by hooks

With no command, runs the MCP server on stdio. Also installed as hub-server.`;

try {
  if (args[0] === "--version" || args[0] === "-v") {
    console.log(packageVersion());
    process.exit(0);
  }
  if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    console.log(HELP);
    process.exit(0);
  }

  if (args[0] === "init") {
    runInit(args.slice(1));
    process.exit(0);
  }

  if (args[0] === "doctor") {
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const checks = runDoctor(startDir(), { pkgRoot });
    if (args.includes("--json")) console.log(JSON.stringify(checks, null, 2));
    else console.log(`teamhub doctor\n\n${formatDoctor(checks)}`);
    process.exit(checks.some((c) => !c.ok && c.level === "error") ? 1 : 0);
  }

  // Human CLI: teammates without an agent can still see and move tasks.
  if (args[0] === "status") {
    const brief = getHandoffBrief(startDir());
    if (args.includes("--json")) {
      console.log(JSON.stringify(brief, null, 2));
      process.exit(0);
    }
    const active = brief.activeTasks.filter((t) => t.status !== "todo");
    const todo = brief.activeTasks.filter((t) => t.status === "todo");
    console.log(`In progress (${active.length})`);
    for (const t of active) {
      const flags2 = [leaseExpired(t) ? "lease expired" : null, t.blockedBy.length ? `blocked by ${t.blockedBy.map((b) => b.taskId).join(", ")}` : null].filter(Boolean);
      console.log(`  ${t.id}  ${t.title}  - ${t.owner} (${t.status})${flags2.length ? `  [${flags2.join("; ")}]` : ""}`);
    }
    console.log(`\nUp for grabs (${todo.length})`);
    for (const t of todo) console.log(`  ${t.id}  ${t.title}${t.blockedBy.length ? `  [blocked by ${t.blockedBy.map((b) => b.taskId).join(", ")}]` : ""}`);
    console.log(`\nRecently done (${brief.recentlyDone.length})`);
    for (const t of brief.recentlyDone) console.log(`  ${t.id}  ${t.title}  - ${t.owner}: ${t.completion?.whatWasBuilt ?? ""}`);
    if (brief.syncMessage) console.log(`\n(${brief.syncMessage})`);
    if (brief.legacyNotice) console.log(`\n${brief.legacyNotice}`);
    process.exit(0);
  }

  if (args[0] === "claim") {
    const taskId = args[1];
    if (!taskId) throw new Error("Usage: teamhub claim <taskId>   (see ids with: teamhub status)");
    const t = claimTask(startDir(), { taskId, agent: "teamhub-cli", memberName: flag("--as") });
    console.log(`Claimed ${t.id} "${t.title}"${t.takenOverFrom ? ` (took over from ${t.takenOverFrom}, whose lease expired)` : ""}.`);
    if (t.blockedBy?.length) console.log(`Heads up: blocked by ${t.blockedBy.map((b) => `${b.taskId} "${b.title}" (${b.status})`).join(", ")}.`);
    if (t.recentActivityNearby.length) console.log(`Recent commits to this scope by others: ${t.recentActivityNearby.map((c) => `${c.author}: ${c.subject}`).join("; ")}`);
    if (t.pushNotice) console.log(t.pushNotice);
    process.exit(0);
  }

  if (args[0] === "done") {
    const taskId = args[1];
    const built = flag("--built");
    const files = flags("--file");
    if (!taskId || !built || (!files.length && !args.includes("--no-files"))) {
      throw new Error('Usage: teamhub done <taskId> --built "<what you built>" (--file <path> ... | --no-files) [--decision "<choice> :: <why>"]');
    }
    const decisions = flags("--decision").map((d) => {
      const [decision, ...why] = d.split("::");
      return { decision: decision.trim(), why: why.join("::").trim() || "(not given)" };
    });
    const t = updateTaskStatus(startDir(), {
      taskId,
      status: "done",
      agent: "teamhub-cli",
      memberName: flag("--as"),
      completion: {
        whatWasBuilt: built,
        decisions,
        filesChanged: files.map((p) => ({ path: p, purpose: "" })),
        ...(args.includes("--no-files") ? { noFileChanges: true } : {}),
      },
    });
    console.log(`Done: ${t.id} "${t.title}".`);
    for (const w of t.uncommittedFileWarnings ?? []) console.log(`  warning: ${w}`);
    if (t.pushNotice) console.log(t.pushNotice);
    process.exit(0);
  }

  if (args[0] === "dashboard") {
    const context = getContext(startDir());
    if (args.includes("--json")) {
      console.log(JSON.stringify(context, null, 2));
    } else {
      console.log(`Tasks (${context.tasks.length}):`);
      for (const t of context.tasks) {
        console.log(`  [${t.status.padEnd(11)}] ${t.title}  (owner: ${t.owner ?? "-"}, scope: ${t.scope.join(", ")})`);
        if (t.completion) console.log(`      -> ${t.completion.whatWasBuilt}`);
        if (t.abandonReason) console.log(`      -> abandoned: ${t.abandonReason}`);
      }
      console.log(`\nRecent activity:`);
      for (const a of context.recentActivity) {
        console.log(`  ${new Date(a.createdAt).toLocaleTimeString()}  ${a.member}: ${a.kind} - ${a.detail}`);
      }
      if (context.syncMessage) console.log(`\n(${context.syncMessage})`);
    }
    process.exit(0);
  }

  // What finished since a point in time, grouped by task, from the
  // structured completion reports teammates already wrote.
  // Intent blame: why does this line / file look like this?
  if (args[0] === "why") {
    const target = args[1];
    if (!target || target.startsWith("--")) throw new Error("Usage: teamhub why <file>[:line] [--json] [--include-abandoned]");
    const m = /^(.*?):(\d+)$/.exec(target);
    const r = explainLine(startDir(), { filePath: m ? m[1] : target, line: m ? Number(m[2]) : undefined, includeAbandoned: args.includes("--include-abandoned") });
    if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(whyText(r));
    process.exit(0);
  }

  if (args[0] === "import-issues") {
    const limit = flag("--limit") ? Number(flag("--limit")) : 100;
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive whole number");
    const r = await importIssues(startDir(), { label: flag("--label"), assignee: flag("--assignee"), limit, anyAuthor: args.includes("--any-author") });
    if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(r.imported.length ? `Imported ${r.imported.length} issue(s) as tasks:` : "No new issues to import.");
      for (const i of r.imported) console.log(`  ${i.taskId}  #${i.issue} ${i.title}${i.scope.length ? `  (scope: ${i.scope.join(", ")})` : ""}`);
      if (r.skippedExisting.length) console.log(`Already imported: ${r.skippedExisting.map((n) => `#${n}`).join(", ")}`);
      if (r.skippedUntrusted.length) console.log(`Skipped ${r.skippedUntrusted.length} issue(s) from people outside the repo's owners, members and collaborators (--any-author to include them): ${r.skippedUntrusted.map((n) => `#${n}`).join(", ")}`);
      if (r.skippedBadTitle.length) console.log(`Skipped issues with unusable titles: ${r.skippedBadTitle.map((n) => `#${n}`).join(", ")}`);
      for (const a of r.abandoned) console.log(`Abandoned ${a.taskId}: issue #${a.issue} was closed.`);
      for (const w of r.ownerWarnings) console.log(`Issue #${w.issue} closed, but ${w.taskId} is claimed by ${w.owner}; they'll be warned in their brief.`);
      if (r.pushNotice) console.log(r.pushNotice);
    }
    process.exit(0);
  }

  if (args[0] === "pr-comment") {
    const taskId = args[1];
    if (!taskId || taskId.startsWith("--")) throw new Error("Usage: teamhub pr-comment <taskId> [--pr <number>] [--dry-run]");
    const r = await prComment(startDir(), { taskId, pr: flag("--pr") ? Number(flag("--pr")) : undefined, dryRun: args.includes("--dry-run") });
    if (args.includes("--dry-run")) {
      console.log(r.pr ? `Would post on PR #${r.pr}:\n` : `Would post on: no PR found (${r.prLookupError}). Pass --pr <number>.\n`);
      process.stdout.write(r.body);
    }
    else console.log(`Posted the completion of ${taskId} on PR #${r.pr}: ${r.url}`);
    process.exit(0);
  }

  if (args[0] === "agents-md") {
    const r = syncAgentsMd(startDir(), { check: args.includes("--check") });
    if (args.includes("--check")) {
      console.log(r.changed ? `${r.path} is out of date: run teamhub agents-md` : `${r.path} is up to date.`);
      process.exit(r.changed ? 1 : 0);
    }
    console.log(r.changed ? `Updated the teamhub block in ${r.path}. Commit it so agents without hooks (Codex CLI and others) read it.` : `${r.path} already up to date.`);
    process.exit(0);
  }

  if (args[0] === "changelog") {
    const i = args.indexOf("--since");
    const since = i >= 0 ? args[i + 1] : "7d";
    if (!since) throw new Error("Usage: teamhub changelog --since <12h|3d|2w|YYYY-MM-DD> [--json]");
    const r = getChangelog(startDir(), since);
    if (args.includes("--json")) console.log(JSON.stringify({ since: r.since, tasks: r.tasks }, null, 2));
    else process.stdout.write(r.markdown);
    if (r.syncMessage) console.error(`(${r.syncMessage})`);
    process.exit(0);
  }

  // The comprehensive, deterministic payload hooks auto-inject at session
  // start: requirements/design + active tasks + structured completion
  // reports + anchor-verified file history - the same assembled brief
  // regardless of which harness/model is asking, so nobody has to
  // hand-explain context.
  if (args[0] === "handoff") {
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
    const hasImported = existsSync(tasksDir) && readdirSync(tasksDir).some((f) => /^ghd+.json$/.test(f));
    if (due && hasImported && process.env.HUB_ISSUE_SYNC !== "off") {
      try {
        writeFileSync(stamp, String(Date.now()));
        await Promise.race([syncClosedIssues(dir), new Promise((r) => setTimeout(r, 5000))]);
      } catch {
        /* no GitHub access: the brief is still useful */
      }
    }
    const brief = getHandoffBrief(dir);
    const root = findRepoRoot(dir);
    console.log(JSON.stringify({ activeRepo: { localPath: root, remoteUrl: getRemoteUrl(root) }, ...brief }, null, 2));
    process.exit(0);
  }

  // Fast, single-file check meant for a PreToolUse hook (fires right
  // before an Edit/Write, not just once at session start) - this is what
  // would have caught the balances.settlements regression: a teammate
  // committed to this file 4 minutes ago and you're about to edit it on a
  // stale mental model.
  if (args[0] === "check-file") {
    // Hooks pass the path via HUB_CHECK_FILE_PATH rather than argv - it's
    // the one value here that ultimately traces back to an LLM-influenced
    // tool call (an Edit/Write file_path, or an Antigravity toolCall arg),
    // and on Windows a hook has to invoke this CLI through cmd.exe (npm's
    // bin shim is a .cmd file, which Node cannot exec without a shell).
    // cmd.exe re-parses its OWN command line - quoting an argument doesn't
    // stop `%VAR%` expansion or, with the wrong escaping, `&`/`|` command
    // chaining - so an untrusted value has no safe way to sit in that
    // command line at all. An environment variable's value is never
    // re-parsed by cmd.exe, so this sidesteps the problem instead of
    // trying to out-escape it. argv is kept as a fallback purely for
    // someone running this by hand in a real shell they already control.
    const filePath = process.env.HUB_CHECK_FILE_PATH || args[1];
    if (!filePath) {
      console.error("Usage: teamhub check-file <path>  (or set HUB_CHECK_FILE_PATH)");
      process.exit(1);
    }
    // Runs before every edit: fetch at most once per HUB_FETCH_THROTTLE_SECS
    // (default 120) in the background, wait at most 3 s, never touch the hub
    // worktree. Throttled by default (--throttled-fetch is accepted but not
    // needed), so hook copies committed by older versions behave the same.
    const dir = startDir();
    await throttledFetch(findRepoRoot(dir), 3000);
    const result = checkFileForHook(dir, filePath);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }

  // One-time import of 1.x .hub/ data. The current branch migrates
  // automatically; this covers every other local and remote branch.
  if (args[0] === "migrate") {
    if (!args.includes("--all-branches")) {
      console.error("Usage: teamhub migrate --all-branches   (the current branch migrates automatically)");
      process.exit(1);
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
    process.exit(0);
  }
} catch (err) {
  fail(err);
}

// Default: run as a local stdio MCP server. A harness (Claude Code, Cursor,
// Antigravity, OpenCode, ...) launches this as a subprocess with cwd set to
// the repo; shared state lives on the repo's hub branch and syncs via git.
//
// Safety net: every tool handler already catches its own errors and
// returns them as a normal tool result (see server.ts), but this covers
// anything outside that - e.g. the elicitation/directory-resolution code
// that runs before a tool handler's own try/catch. Without this, one
// unexpected error anywhere would kill the whole server process and break
// every subsequent tool call for the rest of the session, not just fail
// the one call that triggered it. Logs to STDERR only, never stdout -
// stdout is the JSON-RPC channel for a stdio MCP server, and writing
// anything else there would corrupt the protocol stream.
process.on("uncaughtException", (err) => {
  console.error("teamhub: uncaught exception (session continues):", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("teamhub: unhandled rejection (session continues):", reason);
});

const server = buildMcpServer();
const transport = new StdioServerTransport();
await server.connect(transport);
