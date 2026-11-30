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

export const setupCommands: Record<string, Command> = {
  "--version": () => console.log(packageVersion()),
  "-v": () => console.log(packageVersion()),
  help: () => console.log(HELP),
  "--help": () => console.log(HELP),
  "-h": () => console.log(HELP),

  init: () => runInit(args.slice(1)),

  doctor: () => {
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const checks = runDoctor(startDir(), { pkgRoot });
    if (args.includes("--json")) console.log(JSON.stringify(checks, null, 2));
    else console.log(`teamhub doctor\n\n${formatDoctor(checks)}`);
    return checks.some((c) => !c.ok && c.level === "error") ? 1 : 0;
  },
};
