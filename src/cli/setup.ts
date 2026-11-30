// Setup commands: version, help, init, doctor.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInit } from "../init.js";
import { runDoctor, formatDoctor } from "../doctor.js";
import { packageVersion } from "../mcp/server.js";
import { args, startDir, type Command } from "./args.js";

export const HELP = `teamhub ${packageVersion()} - shared context for teams where everyone uses their own AI coding agent

Setup
  teamhub init [--force] [--agents claude,antigravity,cursor,opencode,codex|all]
  teamhub doctor [--json]                  check the setup end to end, with fixes
  teamhub demo [--keep]                    see it work in 30 seconds (throwaway repos)

For people (no agent needed)
  teamhub status [--json]                  what's in progress, up for grabs, done
  teamhub add "<title>" --scope <path> [--scope <path> ...] [--depends-on <id>]
              [--interface-file <path>] [--claim] [--json]
                                           create a task (warns about overlaps)
  teamhub claim <taskId>                   take a task
  teamhub release <taskId> --reason "<why>" [--json]
                                           give a task back
  teamhub done <taskId> --built "<what>" (--file <path> ... | --no-files)
               [--decision "<choice> :: <why>"] ...
  teamhub start <taskId> [--base <ref>]    own worktree + branch for the task, claimed
  teamhub finish <taskId> [--force]        remove that worktree (keeps the branch)
  teamhub watch [--interval 30] [--json]   live feed of teammates' claims and pushes
                                           that touch your work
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

/**
 * `teamhub` typed into a terminal with no command would otherwise sit
 * silently as an MCP server waiting for JSON. Only when both stdin and
 * stdout are terminals (an MCP client pipes them) and TEAMHUB_FORCE_SERVER
 * is unset.
 */
export function shouldWelcome(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!process.stdin.isTTY && !!process.stdout.isTTY && !env.TEAMHUB_FORCE_SERVER;
}

export const WELCOME = `teamhub ${packageVersion()} - shared context for teams where everyone uses their own AI coding agent.

You started the MCP server by hand. Your agent starts it for you; on its own it just waits for JSON.

  teamhub demo     see it work in 30 seconds, in throwaway repos
  teamhub init     set up this repo for your agents (then restart the agent)
  teamhub doctor   check the setup end to end
  teamhub help     every command

(To run the server in a terminal anyway: TEAMHUB_FORCE_SERVER=1 teamhub)`;

export const setupCommands: Record<string, Command> = {
  "--version": () => console.log(packageVersion()),
  "-v": () => console.log(packageVersion()),
  help: () => console.log(HELP),
  "--help": () => console.log(HELP),
  "-h": () => console.log(HELP),

  init: () => runInit(args.slice(1)),

  demo: async () => {
    const { runDemo } = await import("../demo.js");
    runDemo({ keep: args.includes("--keep") });
  },

  doctor: () => {
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const checks = runDoctor(startDir(), { pkgRoot });
    if (args.includes("--json")) console.log(JSON.stringify(checks, null, 2));
    else console.log(`teamhub doctor\n\n${formatDoctor(checks)}`);
    return checks.some((c) => !c.ok && c.level === "error") ? 1 : 0;
  },
};
