import { spawn } from "node:child_process";
// Commands for people (no agent needed): status, claim, done, dashboard,
// why, changelog.

import { getContext, getHandoffBrief, getChangelog, claimTask, declareTask, updateTaskStatus, leaseExpired, explainLine } from "../mcp/tools.js";
import { whyText } from "../why.js";
import { allBranchRefspecs, findRepoRoot, getMemberName, gitConfig, readHubFilesFromRef, refreshCodeRefs, trackedFiles } from "../git/repo.js";
import { incoming, readCursor, type IncomingEvent } from "../incoming.js";
import { loadHotspots } from "../hotspots.js";
import { finishTask, startHint, startTask } from "../worktree.js";
import { normalizeTask } from "../store/tasks.js";
import type { Task } from "../types.js";

/** Opens a URL in the default browser; on failure the printed URL is enough. */
function openBrowser(url: string): void {
  const [cmd, cmdArgs] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" });
    child.on("error", () => console.log("Couldn't open a browser: open the URL above yourself."));
    child.unref();
  } catch {
    console.log("Couldn't open a browser: open the URL above yourself.");
  }
}

function eventLine(e: IncomingEvent): string {
  const when = e.at.slice(11, 16);
  const hot = e.hotspotOnly || e.kind === "hotspot_edit" ? " [hotspot]" : "";
  switch (e.kind) {
    case "commit":
    case "hotspot_edit":
      return `${when}  ${e.member} pushed to ${e.ref}: ${e.subject} (${(e.files ?? []).join(", ")})${e.more ? ` +${e.more} more` : ""}${hot}`;
    case "takeover":
      return `${when}  ${e.member} took over ${e.taskId} "${e.title}" from ${e.from}${hot}`;
    default:
      return `${when}  ${e.member} ${e.kind} ${e.taskId} "${e.title}"${hot}`;
  }
}
import { args, flag, flags, startDir, UsageError, type Command } from "./args.js";

const ADD_USAGE = 'Usage: teamhub add "<title>" --scope <path> [--scope <path> ...] [--depends-on <id>] [--interface-file <path>] [--claim] [--json]';
const RELEASE_USAGE = 'Usage: teamhub release <taskId> --reason "<why you are giving it back>" [--json]';

export const peopleCommands: Record<string, Command> = {
  status: () => {
    const brief = getHandoffBrief(startDir());
    if (args.includes("--json")) {
      console.log(JSON.stringify(brief, null, 2));
      return;
    }
    const active = brief.activeTasks.filter((t) => t.status !== "todo");
    const todo = brief.activeTasks.filter((t) => t.status === "todo");
    console.log(`In progress (${active.length})`);
    for (const t of active) {
      const notes = [leaseExpired(t) ? "lease expired" : null, t.blockedBy.length ? `blocked by ${t.blockedBy.map((b) => b.taskId).join(", ")}` : null].filter(Boolean);
      console.log(`  ${t.id}  ${t.title}  - ${t.owner} (${t.status})${notes.length ? `  [${notes.join("; ")}]` : ""}`);
    }
    console.log(`\nUp for grabs (${todo.length})`);
    for (const t of todo) console.log(`  ${t.id}  ${t.title}${t.blockedBy.length ? `  [blocked by ${t.blockedBy.map((b) => b.taskId).join(", ")}]` : ""}`);
    console.log(`\nRecently done (${brief.recentlyDone.length})`);
    for (const t of brief.recentlyDone) console.log(`  ${t.id}  ${t.title}  - ${t.owner}: ${t.completion?.whatWasBuilt ?? ""}`);
    if (brief.syncMessage) console.log(`\n(${brief.syncMessage})`);
    if (brief.legacyNotice) console.log(`\n${brief.legacyNotice}`);
  },

  // Create a task without an agent, with the same overlap warnings agents get.
  add: () => {
    const title = args[1];
    const scope = flags("--scope");
    if (!title || title.startsWith("--") || !title.trim() || scope.length === 0) throw new UsageError(ADD_USAGE);
    const r = declareTask(startDir(), {
      title,
      scope,
      agent: "teamhub-cli",
      memberName: flag("--as"),
      dependsOn: flags("--depends-on"),
      interfaceFiles: flags("--interface-file"),
    });
    let claimed = false;
    let claimError: string | undefined;
    if (args.includes("--claim")) {
      try {
        claimTask(startDir(), { taskId: r.task.id, agent: "teamhub-cli", memberName: flag("--as") });
        claimed = true;
      } catch (e) {
        claimError = e instanceof Error ? e.message : String(e);
      }
    }
    if (args.includes("--json")) {
      console.log(JSON.stringify({ task: r.task, conflicts: r.conflicts, importLinked: r.importLinked, hotspots: r.hotspots, claimed, ...(claimError ? { claimError } : {}) }, null, 2));
      return claimError ? 1 : 0;
    }
    console.log(`Added ${r.task.id} "${r.task.title}"${claimed ? " and claimed it" : ""}.`);
    for (const t of r.conflicts) console.log(`  overlaps: ${t.id} "${t.title}" (${t.owner ?? "unclaimed"}, ${t.status}) on ${t.scope.join(", ")}`);
    for (const l of r.importLinked) console.log(`  linked by imports: ${l.taskId} "${l.title}" (${l.links.map((x) => `${x.from} imports ${x.to}`).join("; ")})`);
    for (const hs of r.hotspots) console.log(`  hotspot: ${hs.path} (${hs.source}), also in ${hs.otherActiveTasks.map((t) => t.taskId).join(", ")}`);
    if (r.hotspotNote) console.log(`  ${r.hotspotNote}`);
    if (r.unknownDependencies?.length) console.log(`  unknown dependencies: ${r.unknownDependencies.join(", ")}`);
    if (claimError) console.error(`Not claimed: ${claimError}`);
    if (r.pushNotice) console.log(r.pushNotice);
    return claimError ? 1 : 0;
  },

  // Give a task back (abandon): the transition rules decide who may.
  release: () => {
    const taskId = args[1];
    const reason = flag("--reason");
    if (!taskId || taskId.startsWith("--") || !reason?.trim()) throw new UsageError(RELEASE_USAGE);
    const t = updateTaskStatus(startDir(), { taskId, status: "abandoned", abandonReason: reason, agent: "teamhub-cli", memberName: flag("--as") });
    if (args.includes("--json")) console.log(JSON.stringify({ taskId: t.id, status: t.status }, null, 2));
    else console.log(`Released ${t.id} "${t.title}". Anyone can claim it now.`);
    if (t.pushNotice && !args.includes("--json")) console.log(t.pushNotice);
  },

  // Live feed of teammates' claims and pushes that touch your work (F2).
  watch: async () => {
    const raw = Number(flag("--interval") ?? process.env.HUB_WATCH_SECS ?? 30);
    const interval = Math.max(10, Number.isFinite(raw) ? raw : 30);
    const maxTicks = flag("--max-ticks") ? Number(flag("--max-ticks")) : Infinity; // for tests
    const json = args.includes("--json");
    const code = findRepoRoot(startDir());
    const member = flag("--as") ?? getMemberName(code);
    const myEmail = gitConfig(code, "user.email");
    const cursor = readCursor(code, "watch", member);
    if (!json) console.log(`watching ${code} as ${member}, cursor ${cursor?.hub?.slice(0, 7) ?? "new"}; every ${interval}s, Ctrl-C to stop`);
    let stop = false;
    process.on("SIGINT", () => {
      stop = true;
      process.exit(0);
    });
    let offline = false;
    for (let tick = 0; tick < maxTicks && !stop; tick++) {
      const fetched = refreshCodeRefs(code, 20_000, allBranchRefspecs());
      if (!fetched.ok && !offline) {
        offline = true;
        if (json) console.log(JSON.stringify({ at: new Date().toISOString(), kind: "offline", message: fetched.message }));
        else console.log(`offline, retrying every ${interval}s (${fetched.message ?? "fetch failed"})`);
      } else if (fetched.ok) offline = false;
      const tasks = readHubFilesFromRef(code, ".hub/tasks/")
        .map((f) => {
          try {
            return normalizeTask(JSON.parse(f.content));
          } catch {
            return null;
          }
        })
        .filter((t): t is Task => t !== null);
      const r = incoming(code, { reader: "watch", member, myEmail, advance: true, tasks, hot: loadHotspots(code, tasks), tracked: () => trackedFiles(code) });
      for (const e of [...r.events].reverse()) console.log(json ? JSON.stringify(e) : eventLine(e));
      if (r.note && !json) console.log(r.note);
      if (tick + 1 < maxTicks) await new Promise((res) => setTimeout(res, interval * 1000));
    }
  },

  // One worktree + branch per task, claimed from inside it (F5).
  start: () => {
    const taskId = args[1];
    if (!taskId || taskId.startsWith("--")) throw new UsageError("Usage: teamhub start <taskId> [--base <ref>] [--json]");
    const r = startTask(startDir(), taskId, { base: flag("--base"), memberName: flag("--as") });
    if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`${r.reused ? "Reusing" : "Created"} worktree for ${r.taskId} on branch ${r.branch}:`);
      console.log(`  ${startHint(r)}`);
      console.log(`When the work is merged or pushed: teamhub finish ${r.taskId}`);
    }
  },

  finish: () => {
    const taskId = args[1];
    if (!taskId || taskId.startsWith("--")) throw new UsageError("Usage: teamhub finish <taskId> [--force] [--json]");
    const r = finishTask(startDir(), taskId, { force: args.includes("--force") });
    if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else if (r.removed) console.log(`Removed ${r.path}. Branch ${r.branch} is kept.`);
    else console.log(`No worktree for ${taskId} anymore${r.path ? ` (${r.path} was already deleted; cleaned up git's record)` : ""}.`);
  },

  claim: () => {
    const taskId = args[1];
    if (!taskId) throw new Error("Usage: teamhub claim <taskId>   (see ids with: teamhub status)");
    const t = claimTask(startDir(), { taskId, agent: "teamhub-cli", memberName: flag("--as") });
    console.log(`Claimed ${t.id} "${t.title}"${t.takenOverFrom ? ` (took over from ${t.takenOverFrom}, whose lease expired)` : ""}.`);
    if (t.blockedBy?.length) console.log(`Heads up: blocked by ${t.blockedBy.map((b) => `${b.taskId} "${b.title}" (${b.status})`).join(", ")}.`);
    if (t.recentActivityNearby.length) console.log(`Recent commits to this scope by others: ${t.recentActivityNearby.map((c) => `${c.author}: ${c.subject}`).join("; ")}`);
    if (t.pushNotice) console.log(t.pushNotice);
  },

  done: () => {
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
  },

  // In a terminal: the local web dashboard. With --json, --text or piped
  // output: the 2.2 text board, byte for byte (D19).
  dashboard: async () => {
    if (args.includes("--web") || (!args.includes("--json") && !args.includes("--text") && process.stdout.isTTY)) {
      const { startDashboard } = await import("../dashboard/server.js");
      const portRaw = flag("--port");
      const d = await startDashboard(startDir(), { port: portRaw ? Number(portRaw) : undefined });
      console.log(`teamhub dashboard: ${d.url}`);
      console.log("Local to this computer only. Ctrl-C to stop.");
      if (!args.includes("--no-open")) openBrowser(d.url);
      await new Promise<void>((resolve) => process.on("SIGINT", () => resolve()));
      await d.close();
      return;
    }
    const context = getContext(startDir());
    if (args.includes("--json")) {
      console.log(JSON.stringify(context, null, 2));
      return;
    }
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
  },

  // Intent blame: why does this line / file look like this?
  why: () => {
    const target = args[1];
    if (!target || target.startsWith("--")) throw new Error("Usage: teamhub why <file>[:line] [--json] [--include-abandoned]");
    const m = /^(.*?):(\d+)$/.exec(target);
    const r = explainLine(startDir(), { filePath: m ? m[1] : target, line: m ? Number(m[2]) : undefined, includeAbandoned: args.includes("--include-abandoned") });
    if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(whyText(r));
  },

  // What finished since a point in time, grouped by task, from the
  // structured completion reports teammates already wrote.
  changelog: () => {
    const i = args.indexOf("--since");
    const since = i >= 0 ? args[i + 1] : "7d";
    if (!since) throw new Error("Usage: teamhub changelog --since <12h|3d|2w|YYYY-MM-DD> [--json]");
    const r = getChangelog(startDir(), since);
    if (args.includes("--json")) console.log(JSON.stringify({ since: r.since, tasks: r.tasks }, null, 2));
    else process.stdout.write(r.markdown);
    if (r.syncMessage) console.error(`(${r.syncMessage})`);
  },
};
