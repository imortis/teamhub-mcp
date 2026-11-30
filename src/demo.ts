// `teamhub demo` (F6): see teamhub work in about 30 seconds, without
// touching your repo. Builds a throwaway "GitHub" (a bare repo) and two
// teammates' clones in the OS temp dir, runs a short narrated story, then
// deletes everything (unless --keep).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claimTask, declareTask, explainLine, getHandoffBrief, updateTaskStatus } from "./mcp/tools.js";
import { whyText } from "./why.js";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr ?? "").trim()}`);
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

export interface DemoResult {
  dir: string;
  kept: boolean;
  cleanupError?: string;
}

export function runDemo(opts: { keep?: boolean; log?: (line: string) => void } = {}): DemoResult {
  const say = opts.log ?? ((l: string) => console.log(l));
  const dir = mkdtempSync(join(tmpdir(), "teamhub-demo-"));
  const cleanup = (): string | undefined => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  const onInt = () => {
    if (!opts.keep) cleanup();
    process.exit(130);
  };
  process.once("SIGINT", onInt);
  try {
    const remote = join(dir, "github.git");
    const alice = join(dir, "alice");
    const bob = join(dir, "bob");
    mkdirSync(remote);
    git(remote, ["init", "-q", "--bare", "-b", "main"]);
    git(dir, ["clone", "-q", remote, "alice"]);
    for (const [who, d] of [["Alice", alice], ["Bob", bob]] as const) {
      if (d === bob) git(dir, ["clone", "-q", remote, "bob"]);
      git(d, ["config", "user.name", who]);
      git(d, ["config", "user.email", `${who.toLowerCase()}@demo.invalid`]);
      if (d === alice) {
        write(alice, "src/api.ts", "export const api = { base: '/v1' };\n");
        write(alice, "src/auth/session.ts", "import { api } from '../api';\nexport const sessionUrl = api.base + '/session';\n");
        write(alice, "src/auth/login.ts", "export function login() { return 'ok'; }\n");
        git(alice, ["add", "-A"]);
        git(alice, ["commit", "-q", "-m", "init"]);
        git(alice, ["push", "-q", "origin", "main"]);
      }
    }

    say("teamhub demo - two teammates, each with their own AI agent, one repo.");
    say(`(throwaway repos in ${dir}; your own repo is never touched)\n`);

    say("1. Alice's agent declares and claims a task:");
    const auth = declareTask(alice, { title: "Auth rewrite", scope: ["src/auth/**"], agent: "demo" }).task;
    claimTask(alice, { taskId: auth.id, agent: "demo" });
    say(`   ${auth.id} "Auth rewrite" on src/auth/**, claimed by Alice`);
    getHandoffBrief(alice, { incoming: "brief" }); // Alice's brief: starts her "since you last looked" cursor

    say("\n2. Bob's agent wants to change src/api.ts. No file overlaps Alice's task, but teamhub follows imports:");
    const api = declareTask(bob, { title: "API v2", scope: ["src/api.ts"], agent: "demo" });
    for (const l of api.importLinked) say(`   import link: ${l.title} (${l.taskId}) - ${l.links.map((x) => `${x.from} imports ${x.to}`).join("; ")}`);
    if (!api.importLinked.length) say("   (no import links found)");

    say("\n3. Bob's agent tries to take Alice's task anyway:");
    try {
      claimTask(bob, { taskId: auth.id, agent: "demo" });
      say("   (unexpectedly allowed)");
    } catch (e) {
      say(`   refused: ${e instanceof Error ? e.message : String(e)}`);
    }
    claimTask(bob, { taskId: api.task.id, agent: "demo" });

    say("\n4. Alice's next session brief already knows what Bob did:");
    const inc = getHandoffBrief(alice, { incoming: "brief" }).incoming ?? [];
    if (inc.length) for (const e of inc) say(`   incoming: ${e.member} ${e.kind} ${e.taskId} "${e.title ?? ""}"`);
    else say("   (nothing incoming)");

    say("\n5. Alice ships her change and records why:");
    write(alice, "src/auth/login.ts", "export function login() { return 'ok'; }\nexport const SESSION_MINUTES = 30; // short sessions\n");
    git(alice, ["add", "-A"]);
    git(alice, ["commit", "-q", "-m", `Shorter sessions\n\nTeamhub-Task: ${auth.id}`]);
    git(alice, ["push", "-q", "origin", "main"]);
    updateTaskStatus(alice, {
      taskId: auth.id,
      status: "done",
      agent: "demo",
      completion: {
        whatWasBuilt: "30-minute sessions",
        decisions: [{ decision: "30 minutes, not 24 hours", why: "the security review asked for short-lived sessions", alternativesConsidered: "refresh tokens (deferred)" }],
        filesChanged: [{ path: "src/auth/login.ts", purpose: "session length" }],
      },
    });
    say(`   ${auth.id} done: "30 minutes, not 24 hours" because the security review asked for it`);

    say("\n6. A week later Bob wonders why that line is there:  teamhub why src/auth/login.ts:2");
    git(bob, ["pull", "-q", "--no-rebase", "origin", "main"]);
    for (const l of whyText(explainLine(bob, { filePath: "src/auth/login.ts", line: 2 })).trimEnd().split("\n")) say(`   ${l}`);

    say("\nThat's teamhub: no server, just a `hub` branch in your own repo.");
    say("Try it for real:  npx -y teamhub-mcp@2 init   (then restart your agent)");
    if (opts.keep) {
      say(`\nKept the demo repos in ${dir}`);
      return { dir, kept: true };
    }
    const err = cleanup();
    if (err) say(`\nCouldn't remove all demo files (${err}); they're in ${dir}`);
    return { dir, kept: false, ...(err ? { cleanupError: err } : {}) };
  } catch (e) {
    if (!opts.keep) cleanup();
    throw e;
  } finally {
    process.removeListener("SIGINT", onInt);
  }
}
