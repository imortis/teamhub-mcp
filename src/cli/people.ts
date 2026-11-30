// Commands for people (no agent needed): status, claim, done, dashboard,
// why, changelog.

import { getContext, getHandoffBrief, getChangelog, claimTask, updateTaskStatus, leaseExpired, explainLine } from "../mcp/tools.js";
import { whyText } from "../why.js";
import { args, flag, flags, startDir, type Command } from "./args.js";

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

  dashboard: () => {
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
