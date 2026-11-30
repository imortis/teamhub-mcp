// GitHub and agents-without-hooks commands: import-issues, pr-comment, agents-md.

import { importIssues, prComment, syncAgentsMd } from "../mcp/tools.js";
import { args, flag, startDir, type Command } from "./args.js";

export const githubCommands: Record<string, Command> = {
  "import-issues": async () => {
    const limit = flag("--limit") ? Number(flag("--limit")) : 100;
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive whole number");
    const r = await importIssues(startDir(), { label: flag("--label"), assignee: flag("--assignee"), limit, anyAuthor: args.includes("--any-author") });
    if (args.includes("--json")) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(r.imported.length ? `Imported ${r.imported.length} issue(s) as tasks:` : "No new issues to import.");
    for (const i of r.imported) console.log(`  ${i.taskId}  #${i.issue} ${i.title}${i.scope.length ? `  (scope: ${i.scope.join(", ")})` : ""}`);
    if (r.skippedExisting.length) console.log(`Already imported: ${r.skippedExisting.map((n) => `#${n}`).join(", ")}`);
    if (r.skippedUntrusted.length) console.log(`Skipped ${r.skippedUntrusted.length} issue(s) from people outside the repo's owners, members and collaborators (--any-author to include them): ${r.skippedUntrusted.map((n) => `#${n}`).join(", ")}`);
    if (r.skippedBadTitle.length) console.log(`Skipped issues with unusable titles: ${r.skippedBadTitle.map((n) => `#${n}`).join(", ")}`);
    for (const a of r.abandoned) console.log(`Abandoned ${a.taskId}: issue #${a.issue} was closed.`);
    for (const w of r.ownerWarnings) console.log(`Issue #${w.issue} closed, but ${w.taskId} is claimed by ${w.owner}; they'll be warned in their brief.`);
    if (r.pushNotice) console.log(r.pushNotice);
  },

  "pr-comment": async () => {
    const taskId = args[1];
    if (!taskId || taskId.startsWith("--")) throw new Error("Usage: teamhub pr-comment <taskId> [--pr <number>] [--dry-run]");
    const r = await prComment(startDir(), { taskId, pr: flag("--pr") ? Number(flag("--pr")) : undefined, dryRun: args.includes("--dry-run") });
    if (args.includes("--dry-run")) {
      console.log(r.pr ? `Would post on PR #${r.pr}:\n` : `Would post on: no PR found (${r.prLookupError}). Pass --pr <number>.\n`);
      process.stdout.write(r.body);
    } else console.log(`Posted the completion of ${taskId} on PR #${r.pr}: ${r.url}`);
  },

  "agents-md": () => {
    const r = syncAgentsMd(startDir(), { check: args.includes("--check") });
    if (args.includes("--check")) {
      console.log(r.changed ? `${r.path} is out of date: run teamhub agents-md` : `${r.path} is up to date.`);
      return r.changed ? 1 : 0;
    }
    console.log(r.changed ? `Updated the teamhub block in ${r.path}. Commit it so agents without hooks (Codex CLI and others) read it.` : `${r.path} already up to date.`);
  },
};
