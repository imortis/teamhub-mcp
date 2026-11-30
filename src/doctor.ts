// `teamhub doctor`: checks that a repo is actually wired up, end to end, and
// prints the fix for each failure. The common support question is "I ran
// init, why does my agent see nothing?" - this answers it without a human.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_GIT_VERSION, findRepoRoot, getMemberName, gitCommonDir, gitConfig, hasRemote, hubBranch } from "./git/repo.js";
import { KILL_SWITCHES } from "./incoming.js";

/** "2.3.0" -> [2, 3, 0]; unparseable -> null. */
function semver(v: string | undefined): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** The version stamped in a copied hook script ("teamhub-hook-version: x.y.z"), if any. */
export function hookScriptVersion(text: string): string | undefined {
  return /teamhub-hook-version:\s*(\d+\.\d+\.\d+)/.exec(text)?.[1];
}
import { detectAgents, type AgentId } from "./init.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** "warn" checks don't fail the run (optional setup). */
  level: "error" | "warn";
  detail?: string;
  fix?: string;
}

function readJson(path: string): any | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** True when an MCP config object registers this package (any server name). */
function registersTeamhub(servers: any): { found: boolean; pinned: boolean } {
  if (!servers || typeof servers !== "object") return { found: false, pinned: false };
  for (const s of Object.values<any>(servers)) {
    const cmd = [s?.command, ...(Array.isArray(s?.args) ? s.args : []), ...(Array.isArray(s?.command) ? s.command : [])].map(String).join(" ");
    if (/teamhub-mcp|hub-server|teamhub/.test(cmd)) return { found: true, pinned: /teamhub-mcp@2/.test(cmd) || /\bteamhub\b(?!-)/.test(cmd) };
  }
  return { found: false, pinned: false };
}

export function runDoctor(cwd: string, opts: { pkgRoot: string }): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  // git itself
  const v = spawnSync("git", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)/.exec(v.stdout ?? "");
  const gitOk = !!m && (Number(m[1]) > MIN_GIT_VERSION[0] || (Number(m[1]) === MIN_GIT_VERSION[0] && Number(m[2]) >= MIN_GIT_VERSION[1]));
  add({ name: `git ${MIN_GIT_VERSION.join(".")}+`, ok: gitOk, level: "error", detail: m ? m[0] : "git not found", fix: "Install or upgrade git (https://git-scm.com/downloads)." });

  let root: string;
  try {
    root = findRepoRoot(cwd);
    add({ name: "inside a git repo", ok: true, level: "error", detail: root });
  } catch (e) {
    add({ name: "inside a git repo", ok: false, level: "error", detail: e instanceof Error ? e.message : String(e), fix: "cd into your team's repo clone and run this again." });
    return checks;
  }

  // remote + hub branch
  const remote = hasRemote(root);
  add({
    name: "origin remote configured",
    ok: remote,
    level: "error",
    fix: "git remote add origin <your repo URL> - teammates share state through it. (Solo use still works locally.)",
  });
  if (remote) {
    const b = hubBranch();
    const ls = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${b}`], { cwd: root, encoding: "utf8", timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (ls.status === 0) add({ name: `origin reachable, "${b}" branch present`, ok: true, level: "error" });
    else if (ls.status === 2)
      add({ name: `origin reachable, "${b}" branch present`, ok: true, level: "warn", detail: `no "${b}" branch yet - it is created on the first teamhub write` });
    else
      add({
        name: "origin reachable",
        ok: false,
        level: "error",
        detail: (ls.stderr ?? "").split("\n")[0] || "timed out",
        fix: "Check your network and credentials: `git fetch origin` should work without prompting.",
      });
  }

  // MCP config per agent
  const detected = new Set<AgentId>(detectAgents());
  const configs: { agent: AgentId; label: string; path: string; servers: (j: any) => any }[] = [
    { agent: "claude", label: "Claude Code", path: join(root, ".mcp.json"), servers: (j) => j?.mcpServers },
    { agent: "antigravity", label: "Antigravity", path: join(root, ".agents", "mcp_config.json"), servers: (j) => j?.mcpServers },
    { agent: "cursor", label: "Cursor", path: join(root, ".cursor", "mcp.json"), servers: (j) => j?.mcpServers },
    { agent: "opencode", label: "OpenCode", path: join(root, "opencode.json"), servers: (j) => j?.mcp },
  ];
  for (const c of configs) {
    const relevant = detected.has(c.agent) || existsSync(c.path) || c.agent === "claude";
    if (!relevant) continue;
    const j = existsSync(c.path) ? readJson(c.path) : null;
    const r = registersTeamhub(c.servers(j));
    add({
      name: `${c.label}: MCP server registered`,
      ok: r.found,
      level: c.agent === "claude" || detected.has(c.agent) ? "error" : "warn",
      detail: existsSync(c.path) ? (j ? c.path : `${c.path} is not valid JSON`) : `${c.path} missing`,
      fix: "npx -y teamhub-mcp@2 init --force, then restart the agent.",
    });
    if (r.found && !r.pinned) {
      add({ name: `${c.label}: config pins teamhub-mcp@2`, ok: false, level: "warn", detail: "unpinned npx runs whatever version is latest, which can mix 1.x and 2.x in one team", fix: "npx -y teamhub-mcp@2 init --force" });
    }
  }

  // Claude Code hooks
  const settings = readJson(join(root, ".claude", "settings.json"));
  const hooksJson = JSON.stringify(settings?.hooks ?? {});
  add({
    name: "Claude Code: SessionStart hook registered",
    ok: hooksJson.includes("hooks/claude-code/session-start.mjs"),
    level: "error",
    fix: "npx -y teamhub-mcp@2 init (merges hooks into .claude/settings.json).",
  });
  add({
    name: "Claude Code: PreToolUse edit hook registered",
    ok: hooksJson.includes("hooks/claude-code/pre-edit-check.mjs"),
    level: "error",
    fix: "npx -y teamhub-mcp@2 init",
  });
  const hookScript = join(root, "hooks", "claude-code", "pre-edit-check.mjs");
  add({ name: "hook scripts present in hooks/", ok: existsSync(hookScript), level: "error", detail: hookScript, fix: "npx -y teamhub-mcp@2 init --force (copies the hook scripts)." });

  // The gate really denies: run the hook with an empty temp dir, so no
  // session marker exists, and expect a deny decision.
  if (existsSync(hookScript)) {
    const emptyTmp = mkdtempSync(join(tmpdir(), "teamhub-doctor-"));
    try {
      const r = spawnSync(process.execPath, [hookScript], {
        cwd: root,
        input: JSON.stringify({ tool_input: { file_path: "doctor-probe.txt" } }),
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, TMPDIR: emptyTmp, TEMP: emptyTmp, TMP: emptyTmp, HUB_SERVER_BIN: join(opts.pkgRoot, "dist", "index.js") },
      });
      let denied = false;
      try {
        denied = JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === "deny";
      } catch {
        denied = false;
      }
      add({
        name: "edit gate denies an edit before get_handoff_brief",
        ok: denied,
        level: "error",
        detail: denied ? undefined : (r.stderr || r.stdout || "no output").slice(0, 200),
        fix: "Re-copy the hooks: npx -y teamhub-mcp@2 init --force. Make sure `node` runs from your shell.",
      });
    } finally {
      rmSync(emptyTmp, { recursive: true, force: true });
    }
  }

  // Copied hook scripts don't update with the package: flag an older copy
  // (D22). init --force rewrites only hooks/ scripts and merges hook entries
  // into .claude/settings.json; nothing else is overwritten.
  if (existsSync(hookScript)) {
    const pkgVersion = readJson(join(opts.pkgRoot, "package.json"))?.version as string | undefined;
    const hookVersion = hookScriptVersion(readFileSync(hookScript, "utf8"));
    const have = semver(hookVersion);
    const want = semver(pkgVersion);
    const stale = !have || (!!want && (have[0] < want[0] || (have[0] === want[0] && have[1] < want[1])));
    add({
      name: "hook scripts match this teamhub version",
      ok: !stale,
      level: "warn",
      detail: stale ? `hooks/ copied from ${hookVersion ?? "a version before 2.3"}, package is ${pkgVersion ?? "unknown"}: newer edit-time warnings won't show` : hookVersion,
      fix: "npx -y teamhub-mcp@2 init --force (rewrites only the hooks/ scripts and merges hook entries into .claude/settings.json; other files are left alone).",
    });
  }

  // Who "me" is, what's switched off, and where incoming stands.
  const memberSource = gitConfig(root, "teamhub.member") ? "teamhub.member" : gitConfig(root, "user.name") ? "git user.name" : "OS user";
  add({ name: "member identity", ok: true, level: "warn", detail: `${getMemberName(root)} (from ${memberSource}; set with: git config teamhub.member "<name>")` });
  const off = KILL_SWITCHES.filter((k) => process.env[k.env] === "off");
  if (off.length) add({ name: "switched off", ok: true, level: "warn", detail: off.map((k) => `${k.env}=off (${k.silences})`).join("; ") });
  try {
    const dir = gitCommonDir(root);
    const cursors = readdirSync(dir).filter((f) => /^teamhub-seen-(brief|watch)-/.test(f));
    const ages = cursors.map((f) => {
      const mins = Math.round((Date.now() - statSync(join(dir, f)).mtimeMs) / 60000);
      return `${f.split("-")[2]} ${mins}m ago`;
    });
    add({ name: "incoming cursors", ok: true, level: "warn", detail: cursors.length ? ages.join(", ") : "none yet (created by the first brief or watch)" });
  } catch {
    /* not a git repo: reported above */
  }

  // 1.x leftovers
  if (existsSync(join(root, ".hub")) && !existsSync(join(root, ".hub", "README.md"))) {
    add({
      name: "no 1.x .hub/ folder on the code branch",
      ok: false,
      level: "warn",
      detail: "records are imported automatically, but the old folder can confuse people",
      fix: "npx -y teamhub-mcp@2 migrate --all-branches, then `git rm -r .hub` once everyone is on 2.x.",
    });
  }
  return checks;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const lines: string[] = [];
  for (const c of checks) {
    const mark = c.ok ? "ok  " : c.level === "warn" ? "warn" : "FAIL";
    lines.push(`  ${mark}  ${c.name}${c.detail ? `  (${c.detail})` : ""}`);
    if (!c.ok && c.fix) lines.push(`        fix: ${c.fix}`);
  }
  const failed = checks.filter((c) => !c.ok && c.level === "error").length;
  const warned = checks.filter((c) => !c.ok && c.level === "warn").length;
  lines.push("", failed ? `${failed} problem(s) to fix${warned ? `, ${warned} warning(s)` : ""}.` : warned ? `All required checks pass, ${warned} warning(s).` : "Everything checks out.");
  return lines.join("\n");
}
