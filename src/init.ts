import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "./git/repo.js";
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { syncAgentsMd } from "./mcp/tools.js";

function packageRoot(): string {
  // dist/init.js -> package root is one level up.
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

function copyTree(src: string, dest: string, force: boolean, report: string[]): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    if (statSync(srcPath).isDirectory()) {
      copyTree(srcPath, destPath, force, report);
    } else {
      if (existsSync(destPath) && !force) {
        report.push(`skipped (already exists): ${destPath}`);
        continue;
      }
      writeFileSync(destPath, readFileSync(srcPath));
      report.push(`wrote: ${destPath}`);
    }
  }
}

// `npx -y teamhub-mcp` rather than a bare `hub-server` command: the MCP
// server process is spawned once per session, so the ~1-2s npx cold-start
// is a one-time cost, and this way the config works whether or not the
// user ever did a persistent install - the same pattern Playwright's own
// MCP config uses (`npx -y @playwright/mcp`). A bare `hub-server` command
// only works for someone who ran `npm link`/a global install; someone who
// only ran `npx -y teamhub-mcp init` would have nothing on PATH otherwise.
export type AgentId = "claude" | "antigravity" | "cursor" | "opencode" | "codex";
export const ALL_AGENTS: AgentId[] = ["claude", "antigravity", "cursor", "opencode", "codex"];

function onPath(names: string[]): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").concat([""]) : [""];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const n of names) for (const e of exts) if (existsSync(join(dir, n + e.toLowerCase())) || existsSync(join(dir, n + e))) return true;
  }
  return false;
}

/**
 * Which coding agents look installed on this machine: a CLI on PATH or the
 * agent's per-user config folder. Claude Code and Antigravity configs are
 * always written (they are tiny and harmless); Cursor and OpenCode configs
 * only when detected or asked for with --agents. Config folder names are
 * the documented defaults [unverified against every version].
 * TEAMHUB_DETECT_AGENTS (comma list) overrides detection, for tests.
 */
export function detectAgents(): AgentId[] {
  if (process.env.TEAMHUB_DETECT_AGENTS !== undefined) {
    return process.env.TEAMHUB_DETECT_AGENTS.split(",")
      .map((s) => s.trim())
      .filter((s): s is AgentId => (ALL_AGENTS as string[]).includes(s));
  }
  const home = homedir();
  const found: AgentId[] = [];
  if (onPath(["claude"]) || existsSync(join(home, ".claude"))) found.push("claude");
  if (onPath(["antigravity", "agy"]) || existsSync(join(home, ".gemini", "antigravity"))) found.push("antigravity");
  if (onPath(["cursor", "cursor-agent"]) || existsSync(join(home, ".cursor"))) found.push("cursor");
  if (onPath(["opencode"]) || existsSync(join(home, ".config", "opencode")) || existsSync(join(home, ".opencode"))) found.push("opencode");
  if (onPath(["codex"]) || existsSync(join(home, ".codex"))) found.push("codex");
  return found;
}

/** Merge one JSON config file: set obj[key].hub = value without touching anything else. */
function mergeServerEntry(path: string, key: string, value: unknown, force: boolean, report: string[], base: Record<string, unknown> = {}): void {
  let json: any = base;
  if (existsSync(path)) {
    try {
      json = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      report.push(`WARNING: ${path} exists but isn't valid JSON - leaving it untouched, add the hub server by hand.`);
      return;
    }
  }
  json[key] ??= {};
  if (json[key].hub && !force) {
    report.push(`skipped (already configured): ${path}`);
    return;
  }
  json[key].hub = value;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(json, null, 2) + "\n", "utf8");
  report.push(`wrote: ${path}`);
}

const DEFAULT_MCP_JSON = {
  mcpServers: {
    hub: { type: "stdio", command: "npx", args: ["-y", "teamhub-mcp@2"] },
  },
};

// `node hooks/...mjs`, never bash - Node is already a hard dependency of
// hub-server itself, so this works identically on Windows/Mac/Linux with no
// Git Bash/WSL requirement.
const HOOK_ENTRIES: Record<string, { command: string; entry: any }[]> = {
  SessionStart: [
    { command: "hooks/claude-code/session-start.mjs", entry: { hooks: [{ type: "command", command: "node hooks/claude-code/session-start.mjs" }] } },
  ],
  PreToolUse: [
    {
      command: "hooks/claude-code/pre-edit-check.mjs",
      entry: { matcher: "Edit|Write", hooks: [{ type: "command", command: "node hooks/claude-code/pre-edit-check.mjs" }] },
    },
  ],
  Stop: [{ command: "hooks/claude-code/stop.mjs", entry: { hooks: [{ type: "command", command: "node hooks/claude-code/stop.mjs" }] } }],
};

const COMMIT_MSG_HOOK = `#!/bin/sh
# teamhub: adds a Teamhub-Task trailer when you have exactly one claimed task.
# Source: hooks/git/commit-msg.mjs. Never fails a commit.
script="$(git rev-parse --show-toplevel)/hooks/git/commit-msg.mjs"
# A linked worktree (teamhub start) may predate the committed hooks/: use the main checkout's copy.
[ -f "$script" ] || script="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/hooks/git/commit-msg.mjs"
[ -f "$script" ] && node "$script" "$1"
exit 0
`;

/**
 * Installs the commit-msg hook that adds Teamhub-Task trailers. Never
 * replaces someone else's hook: with core.hooksPath (husky, lefthook) or an
 * existing commit-msg hook, it prints the one line to add instead.
 */
function installCommitMsgHook(repoRoot: string, force: boolean, report: string[]): void {
  const hooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: repoRoot, encoding: "utf8" }).stdout?.trim();
  const manual = `add this line to your commit-msg hook to get Teamhub-Task trailers: node hooks/git/commit-msg.mjs "$1"`;
  if (hooksPath) {
    report.push(`skipped commit-msg hook (core.hooksPath is set to ${hooksPath}): ${manual}`);
    return;
  }
  const dir = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks"], { cwd: repoRoot, encoding: "utf8" }).stdout?.trim();
  if (!dir) return;
  const file = join(dir, "commit-msg");
  if (existsSync(file)) {
    const cur = readFileSync(file, "utf8");
    if (!cur.includes("teamhub") && !force) {
      report.push(`skipped (you already have a commit-msg hook): ${manual}`);
      return;
    }
    if (!cur.includes("teamhub") && force) {
      report.push(`skipped (not replacing your own commit-msg hook, even with --force): ${manual}`);
      return;
    }
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, COMMIT_MSG_HOOK);
  try {
    chmodSync(file, 0o755);
  } catch {
    /* Windows: git runs hooks through its own sh regardless */
  }
  report.push(`wrote: ${file} (adds Teamhub-Task trailers)`);
}

/**
 * Antigravity's hooks.json, which is a different shape from Claude Code's
 * settings.json: the top level is a map of named hook SETS, and the events
 * are PreToolUse / PostToolUse / PreInvocation / PostInvocation / Stop.
 *
 * Only PreInvocation and PreToolUse are used. PostToolUse is documented to
 * return an empty object and so cannot tell the model anything, which makes
 * it useless for correcting an agent's course - PreInvocation is the only
 * channel on this harness that can inject text, so context loading and the
 * "you skipped the shared plan" nudge both run from there.
 *
 * Matchers use Antigravity's own tool names (write_to_file,
 * replace_file_content, multi_replace_file_content), not Claude Code's
 * Edit/Write.
 */
const ANTIGRAVITY_HOOKS = {
  "hub-server": {
    PreInvocation: [{ hooks: [{ type: "command", command: "node hooks/antigravity/pre-invocation.mjs", timeout: 20 }] }],
    PreToolUse: [
      {
        matcher: "write_to_file|replace_file_content|multi_replace_file_content",
        hooks: [{ type: "command", command: "node hooks/antigravity/pre-edit-check.mjs", timeout: 15 }],
      },
    ],
  },
};

/**
 * `hub-server init` - scaffolds everything a repo needs into the CURRENT
 * repo in one command: .mcp.json, .claude/settings.json hooks, and the
 * hook scripts themselves (copied from this package's own hooks/, so it
 * works the same whether installed via `npm link`, a global install, or
 * `npx -y hub-server init`). Never clobbers existing files unless --force.
 */
export function runInit(argv: string[]): void {
  const force = argv.includes("--force");
  const agentsArg = argv.find((a) => a.startsWith("--agents="))?.slice("--agents=".length) ?? (argv.includes("--agents") ? argv[argv.indexOf("--agents") + 1] : undefined);
  const detected = detectAgents();
  const wanted = new Set<AgentId>(
    agentsArg === "all"
      ? ALL_AGENTS
      : agentsArg
        ? (agentsArg.split(",").map((s) => s.trim()).filter((s) => (ALL_AGENTS as string[]).includes(s)) as AgentId[])
        : detected
  );
  // Always set up Claude Code and Antigravity, as earlier versions did.
  wanted.add("claude");
  wanted.add("antigravity");
  const repoRoot = findRepoRoot(process.cwd());
  const pkgRoot = packageRoot();
  const report: string[] = [];

  // .mcp.json
  const mcpJsonPath = join(repoRoot, ".mcp.json");
  if (existsSync(mcpJsonPath) && !force) {
    report.push(`skipped (already exists): ${mcpJsonPath}`);
  } else {
    writeFileSync(mcpJsonPath, JSON.stringify(DEFAULT_MCP_JSON, null, 2) + "\n", "utf8");
    report.push(`wrote: ${mcpJsonPath}`);
  }

  // .claude/settings.json - merge hooks in if the file already exists,
  // rather than overwriting whatever else a team already has configured.
  const claudeDir = join(repoRoot, ".claude");
  const settingsPath = join(claudeDir, "settings.json");
  mkdirSync(claudeDir, { recursive: true });
  let settings: any = { hooks: {} };
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    } catch {
      report.push(`WARNING: ${settingsPath} exists but isn't valid JSON - leaving it untouched, wire hooks manually.`);
      settings = null;
    }
  }
  if (settings) {
    settings.hooks ??= {};
    for (const [key, entries] of Object.entries(HOOK_ENTRIES)) {
      settings.hooks[key] ??= [];
      const existingJson = JSON.stringify(settings.hooks[key]);
      for (const { command, entry } of entries) {
        if (!existingJson.includes(command)) settings.hooks[key].push(entry);
      }
    }
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
    report.push(`wrote: ${settingsPath}`);
  }

  // .agents/mcp_config.json - Antigravity's workspace-level config.
  // Antigravity does NOT read .mcp.json (that's a Claude Code convention),
  // so without this an Antigravity user runs init, sees files appear, and
  // gets nothing - the server is never registered on their side.
  // Per Antigravity's docs this is the workspace equivalent of
  // ~/.gemini/config/mcp_config.json; not verified against a live install.
  const agentsDir = join(repoRoot, ".agents");
  const agentsConfigPath = join(agentsDir, "mcp_config.json");
  if (existsSync(agentsConfigPath) && !force) {
    report.push(`skipped (already exists): ${agentsConfigPath}`);
  } else {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(agentsConfigPath, JSON.stringify(DEFAULT_MCP_JSON, null, 2) + "\n", "utf8");
    report.push(`wrote: ${agentsConfigPath}`);
  }

  // .agents/hooks.json - merged like the Claude Code settings file, since a
  // team may already have their own hook sets registered here.
  const agyHooksPath = join(agentsDir, "hooks.json");
  mkdirSync(agentsDir, { recursive: true });
  let agyHooks: any = {};
  if (existsSync(agyHooksPath)) {
    try {
      agyHooks = JSON.parse(readFileSync(agyHooksPath, "utf8"));
    } catch {
      report.push(`WARNING: ${agyHooksPath} exists but isn't valid JSON - leaving it untouched, wire hooks manually.`);
      agyHooks = null;
    }
  }
  if (agyHooks) {
    if (agyHooks["hub-server"] && !force) {
      report.push(`skipped (already configured): ${agyHooksPath}`);
    } else {
      Object.assign(agyHooks, ANTIGRAVITY_HOOKS);
      writeFileSync(agyHooksPath, JSON.stringify(agyHooks, null, 2) + "\n", "utf8");
      report.push(`wrote: ${agyHooksPath}`);
    }
  }

  // Cursor: project-level .cursor/mcp.json (same mcpServers shape).
  if (wanted.has("cursor")) {
    mergeServerEntry(join(repoRoot, ".cursor", "mcp.json"), "mcpServers", { command: "npx", args: ["-y", "teamhub-mcp@2"] }, force, report);
  }

  // OpenCode: opencode.json "mcp" section, plus the context plugin in
  // .opencode/plugin/ (project plugins are loaded from there).
  if (wanted.has("opencode")) {
    mergeServerEntry(
      join(repoRoot, "opencode.json"),
      "mcp",
      { type: "local", command: ["npx", "-y", "teamhub-mcp@2"], enabled: true },
      force,
      report,
      { $schema: "https://opencode.ai/config.json" }
    );
    const pluginSrc = join(pkgRoot, "hooks", "opencode", "hub-context-plugin.ts");
    const pluginDest = join(repoRoot, ".opencode", "plugin", "teamhub-context.ts");
    if (existsSync(pluginSrc)) {
      if (existsSync(pluginDest) && !force) report.push(`skipped (already exists): ${pluginDest}`);
      else {
        mkdirSync(dirname(pluginDest), { recursive: true });
        writeFileSync(pluginDest, readFileSync(pluginSrc));
        report.push(`wrote: ${pluginDest}`);
      }
    }
  }

  // Codex CLI has no hooks: keep a managed block in AGENTS.md instead, and
  // print the MCP config (it lives in ~/.codex/config.toml, outside the repo).
  if (wanted.has("codex")) {
    try {
      const r = syncAgentsMd(repoRoot);
      report.push(`${r.changed ? "wrote" : "up to date"}: ${r.path} (teamhub block; refresh with teamhub agents-md)`);
    } catch (e) {
      report.push(`WARNING: couldn't write AGENTS.md: ${e instanceof Error ? e.message : String(e)}`);
    }
    report.push('Codex: add to ~/.codex/config.toml ->  [mcp_servers.hub]  command = "npx"  args = ["-y", "teamhub-mcp@2"]');
  }

  // hooks/ - copy the actual scripts from this package.
  const hooksSrc = join(pkgRoot, "hooks");
  if (existsSync(hooksSrc)) {
    copyTree(hooksSrc, join(repoRoot, "hooks"), force, report);
    installCommitMsgHook(repoRoot, force, report);
  } else {
    report.push(`WARNING: no hooks/ found in package at ${hooksSrc} - hook scripts not copied.`);
  }

  console.log(`teamhub init - set up ${repoRoot}`);
  console.log(`Agents configured: ${[...wanted].join(", ")}${detected.length ? ` (detected on this machine: ${detected.join(", ")})` : ""}\n`);
  for (const line of report) console.log(`  ${line}`);
  console.log(`
Next steps:
  1. Restart your coding agent (or start a new session) so it picks up the
     new MCP config - it won't be noticed mid-session.
  2. Check everything is wired up: npx -y teamhub-mcp@2 doctor
  3. Commit these files so teammates get the same setup when they clone.

Shared state lives on this repo's "hub" branch, created on the first write.
teamhub never commits to or pushes your code branch.

Using another agent? Re-run with --agents claude,antigravity,cursor,opencode,codex
(or --agents all). Antigravity reads .agents/, Cursor .cursor/mcp.json,
OpenCode opencode.json and .opencode/plugin/.

Re-run with --force to overwrite anything that already existed.`);
}
