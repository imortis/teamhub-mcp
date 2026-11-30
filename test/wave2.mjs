// teamhub 2.4 (wave 2) tests: worktrees, dashboard, demo.

import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method: "GET", headers: { host: u.host, ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

export async function testWave2(t) {
  const { check, git, makeRepo, cloneAs, cleanup, cli } = t;
  console.log("\n2.4 wave 2: worktrees, dashboard, demo");
  const hub = await import("../dist/mcp/tools.js");
  const repo = await import("../dist/git/repo.js");

  // F5: teamhub start / finish.
  {
    const { base, work } = makeRepo();
    try {
      const task = hub.declareTask(work, { title: "Pay: Refunds & Credits!", scope: ["src/pay/**"] }).task;
      const baseSha = git(work, ["rev-parse", "HEAD"]);
      let r = cli(work, ["start", task.id, "--json"]);
      const s = JSON.parse(r.stdout || "{}");
      check("start: creates a worktree on th/<id>-<slug>", r.status === 0 && s.branch === `th/${task.id}-pay-refunds-credits` && existsSync(s.path) && s.reused === false, r.stdout + r.stderr);
      const claimed = hub.getContext(work).tasks.find((x) => x.id === task.id);
      check("start: claims the task with the worktree's base as baseCommit", claimed?.status === "claimed" && claimed.owner === "Test Person" && claimed.baseCommit === baseSha, JSON.stringify({ s: claimed?.status, b: claimed?.baseCommit }));
      check("start: the claim belongs to the new worktree (main checkout sees it as another worktree's)", hub.checkFileForHook(work, "src/pay/a.ts").activeOverlaps.some((o) => o.taskId === task.id));
      r = cli(work, ["start", task.id, "--json"]);
      check("start: running it again reuses the worktree", r.status === 0 && JSON.parse(r.stdout).reused === true, r.stdout + r.stderr);

      // Someone else's task: refused, nothing created.
      const bob = cloneAs(base, "bob", "Bob");
      const theirs = hub.declareTask(bob, { title: "Bob's thing", scope: ["src/bob/**"] }).task;
      hub.claimTask(bob, { taskId: theirs.id });
      r = cli(work, ["start", theirs.id]);
      const leftover = git(work, ["branch", "--list", `th/${theirs.id}-*`]);
      check("start: someone else's claimed task is refused and leaves no worktree or branch", r.status === 1 && leftover === "", `${r.status} ${r.stderr} ${leftover}`);

      // Done task refused.
      const fin = hub.declareTask(work, { title: "already done", scope: ["d.ts"] }).task;
      hub.claimTask(work, { taskId: fin.id });
      hub.updateTaskStatus(work, { taskId: fin.id, status: "done", completion: { whatWasBuilt: "x", noFileChanges: true } });
      r = cli(work, ["start", fin.id]);
      check("start: a done task is refused (exit 1)", r.status === 1 && /already done/.test(r.stderr), r.stderr);

      // commit-msg trailer works inside the worktree.
      cli(work, ["init", "--agents", "claude"], { TEAMHUB_DETECT_AGENTS: "claude" });
      mkdirSync(join(s.path, "src", "pay"), { recursive: true });
      writeFileSync(join(s.path, "src", "pay", "refund.ts"), "export const refund = 1;\n");
      git(s.path, ["add", "-A"]);
      git(s.path, ["commit", "-q", "-m", "refunds"]);
      const msg = git(s.path, ["log", "-1", "--format=%B"]);
      check("start: the commit-msg trailer is added inside the worktree", msg.includes(`Teamhub-Task: ${task.id}`), msg);
      writeFileSync(join(work, "main-only.txt"), "x\n");
      git(work, ["add", "main-only.txt"]);
      git(work, ["commit", "-q", "-m", "main checkout change"]);
      const mainMsg = git(work, ["log", "-1", "--format=%B"]);
      check("D20: a commit in the main checkout doesn't get the other worktree's task trailer", !mainMsg.includes("Teamhub-Task:"), mainMsg);

      // finish refusals.
      r = cli(s.path, ["finish", task.id]);
      check("finish: refused from inside the worktree", r.status === 1 && /Run teamhub finish/.test(r.stderr), r.stderr);
      r = cli(work, ["finish", task.id]);
      check("finish: refused while the branch has commits on no remote", r.status === 1 && /exist on no remote/.test(r.stderr), r.stderr);
      git(s.path, ["push", "-q", "origin", s.branch]);
      writeFileSync(join(s.path, "dirty.txt"), "x\n");
      r = cli(work, ["finish", task.id]);
      check("finish: refused while files are uncommitted", r.status === 1 && /uncommitted changes/.test(r.stderr), r.stderr);
      r = cli(work, ["finish", task.id, "--force", "--json"]);
      const f = JSON.parse(r.stdout || "{}");
      check("finish --force: removes the worktree and keeps the branch", r.status === 0 && f.removed === true && !existsSync(s.path) && git(work, ["branch", "--list", s.branch]).includes(s.branch), r.stdout + r.stderr);
      r = cli(work, ["finish", task.id, "--json"]);
      check("finish: nothing left to remove is not an error", r.status === 0 && JSON.parse(r.stdout).removed === false, r.stdout + r.stderr);

      // A clean, pushed worktree finishes without --force.
      const t2 = hub.declareTask(work, { title: "second", scope: ["src/two/**"] }).task;
      const s2 = JSON.parse(cli(work, ["start", t2.id, "--json"]).stdout);
      git(s2.path, ["push", "-q", "origin", s2.branch]);
      r = cli(work, ["finish", t2.id]);
      check("finish: a clean, pushed worktree is removed without --force", r.status === 0 && !existsSync(s2.path), r.stdout + r.stderr);
    } finally {
      cleanup(base);
    }
  }

  // F3: dashboard server.
  {
    const { startDashboard } = await import("../dist/dashboard/server.js");
    const { PAGE } = await import("../dist/dashboard/page.js");
    const { base, work } = makeRepo();
    let d = null;
    try {
      const evil = hub.declareTask(work, { title: '<img src=x onerror="alert(1)">', scope: ["src/x.ts"] }).task;
      d = await startDashboard(work, { port: 0 });
      check("dashboard: listens on 127.0.0.1 with a token in the URL", /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/.test(d.url), d.url);
      const root = new URL(d.url);
      let r = await httpGet(`http://127.0.0.1:${root.port}/`);
      check("dashboard: no token -> 404", r.status === 404);
      r = await httpGet(d.url, { host: `evil.example:${root.port}` });
      check("dashboard: a foreign Host header -> 404 (DNS rebinding)", r.status === 404);
      r = await httpGet(d.url);
      const csp = r.headers["content-security-policy"] ?? "";
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
      check("dashboard: page served with a strict nonce CSP and nosniff", r.status === 200 && !!nonce && r.body.includes(`nonce="${nonce}"`) && /default-src 'none'/.test(csp) && r.headers["x-content-type-options"] === "nosniff", csp);
      check("dashboard: the page never uses innerHTML (data goes in as text)", !PAGE.includes("innerHTML") && !PAGE.includes("outerHTML") && !PAGE.includes("insertAdjacentHTML"));
      r = await httpGet(new URL("api/state", d.url).href);
      const st = JSON.parse(r.body);
      check("dashboard: /api/state has the board lists", r.status === 200 && Array.isArray(st.upForGrabs) && Array.isArray(st.inProgress) && Array.isArray(st.incoming) && "offlineSince" in st, r.body.slice(0, 200));
      check("dashboard: an HTML-looking title is plain JSON data", st.upForGrabs.some((x) => x.id === evil.id && x.title === '<img src=x onerror="alert(1)">'));
      r = await httpGet(new URL("api/why?file=" + encodeURIComponent("../secret.txt"), d.url).href);
      check("dashboard: why rejects a path outside the repo (400)", r.status === 400 && /\.\./.test(JSON.parse(r.body).error), r.body);
      r = await httpGet(new URL("api/why?file=app.js&line=1", d.url).href);
      check("dashboard: why explains a tracked line", r.status === 200 && Array.isArray(JSON.parse(r.body).lines), r.body.slice(0, 200));
      r = await httpGet(new URL("api/why?file=app.js&line=-3", d.url).href);
      check("dashboard: why rejects a bad line number (400)", r.status === 400);
    } finally {
      if (d) await d.close();
      cleanup(base);
    }
  }

  // D19: piped `dashboard` and --json are unchanged.
  {
    const { base, work } = makeRepo();
    try {
      hub.declareTask(work, { title: "board item", scope: ["b.ts"] });
      const piped = cli(work, ["dashboard"]);
      const text = cli(work, ["dashboard", "--text"]);
      check("dashboard (piped): prints the 2.2 text board", piped.status === 0 && /^Tasks \(1\):/.test(piped.stdout) && piped.stdout === text.stdout, piped.stdout.slice(0, 120));
      const j = JSON.parse(cli(work, ["dashboard", "--json"]).stdout);
      check("dashboard --json: same context shape as 2.2", Array.isArray(j.tasks) && Array.isArray(j.recentActivity));
    } finally {
      cleanup(base);
    }
  }

  // F6: demo and welcome.
  {
    const { runDemo } = await import("../dist/demo.js");
    const lines = [];
    const r = runDemo({ log: (l) => lines.push(l) });
    const out = lines.join("\n");
    check("demo: runs the whole story", /import link: Auth rewrite/.test(out) && /refused: .*already claimed by Alice/.test(out) && /incoming: Bob claimed/.test(out) && /30 minutes, not 24 hours/.test(out) && /exact, via Teamhub-Task trailer/.test(out), out.slice(-800));
    check("demo: leaves no files behind", r.kept === false && !existsSync(r.dir), r.dir);
    const kept = runDemo({ keep: true, log: () => {} });
    check("demo --keep: keeps the throwaway repos", kept.kept === true && existsSync(join(kept.dir, "alice", "src", "auth", "login.ts")));
    cleanup(kept.dir);
    const piped = cli(process.cwd(), ["demo"]);
    check("demo (CLI): exits 0 and prints the story", piped.status === 0 && /teamhub demo/.test(piped.stdout), piped.stderr.slice(0, 300));
    const { shouldWelcome } = await import("../dist/cli/setup.js");
    check("welcome: never shown when stdio is piped (MCP clients)", shouldWelcome({}) === (!!process.stdin.isTTY && !!process.stdout.isTTY));
    check("welcome: TEAMHUB_FORCE_SERVER=1 always runs the server", shouldWelcome({ TEAMHUB_FORCE_SERVER: "1" }) === false);
  }

  // Wave-1 follow-up: incoming also counts import-linked tasks.
  {
    const { base, work } = makeRepo();
    try {
      mkdirSync(join(work, "src", "auth"), { recursive: true });
      writeFileSync(join(work, "src", "api.ts"), "export const api = 1;\n");
      writeFileSync(join(work, "src", "auth", "session.ts"), "import { api } from '../api';\nexport const s = api;\n");
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", "files"]);
      git(work, ["push", "-q", "origin", "main"]);
      const mine = hub.declareTask(work, { title: "session", scope: ["src/auth/**"] }).task;
      hub.claimTask(work, { taskId: mine.id });
      hub.getHandoffBrief(work, { incoming: "brief" });
      const bob = cloneAs(base, "bob", "Bob");
      const api = hub.declareTask(bob, { title: "api change", scope: ["src/api.ts"] }).task;
      hub.claimTask(bob, { taskId: api.id });
      const b = hub.getHandoffBrief(work, { incoming: "brief" });
      check("incoming: a claim on a file my scope imports is reported", (b.incoming ?? []).some((e) => e.taskId === api.id && e.kind === "claimed"), JSON.stringify(b.incoming));
      void repo;
    } finally {
      cleanup(base);
    }
  }
}
