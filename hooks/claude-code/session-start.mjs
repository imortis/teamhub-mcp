#!/usr/bin/env node
// teamhub-hook-version: 2.3.0 (teamhub doctor compares this with the installed package)
// Claude Code SessionStart hook. Pure Node - no bash dependency.
//
// Register in .claude/settings.json:
//   { "hooks": { "SessionStart": [{ "hooks": [{ "type": "command",
//       "command": "node hooks/claude-code/session-start.mjs" }] }] } }
//
// (Written automatically by `hub-server init`.)

import { fetchHubContext } from "../lib/fetch-context.mjs";

const context = fetchHubContext();
if (context) console.log(context);
