#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildMcpServer } from "./mcp/server.js";
import { args, UsageError, type Command } from "./cli/args.js";
import { setupCommands, shouldWelcome, WELCOME } from "./cli/setup.js";
import { peopleCommands } from "./cli/people.js";
import { githubCommands } from "./cli/github.js";
import { plumbingCommands } from "./cli/plumbing.js";

// Every CLI command, by name. Each returns its exit code (default 0).
const commands: Record<string, Command> = { ...setupCommands, ...peopleCommands, ...githubCommands, ...plumbingCommands };

const command = args[0] !== undefined && Object.hasOwn(commands, args[0]) ? commands[args[0]] : undefined;
if (command) {
  try {
    const code = await command();
    process.exit(code ?? 0);
  } catch (err) {
    console.error(`teamhub: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err instanceof UsageError ? 2 : 1);
  }
}

if (args.length === 0 && shouldWelcome()) {
  console.log(WELCOME);
  process.exit(0);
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
