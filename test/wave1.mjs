// teamhub 2.3 (wave 1) tests. Called from integration.mjs with its helpers,
// so results land in the same pass/fail tally.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export async function testWave1(t) {
  const { check, git, makeRepo, cloneAs, cleanup } = t;
  console.log("\n2.3 wave 1: foundations");
  const hub = await import("../dist/mcp/tools.js");
  const repo = await import("../dist/git/repo.js");

  // Batch reader: many task blobs through one cat-file process, same
  // content as per-file reads, and a working fallback.
  {
    const { base, work } = makeRepo();
    try {
      hub.declareTask(work, { title: "seed", scope: ["seed.ts"] });
      const hubRoot = repo.hubWorktreePath(work);
      repo.hubWrite(work, hubRoot, () => {
        const paths = [];
        for (let i = 0; i < 300; i++) {
          const id = `bulk${String(i).padStart(4, "0")}`;
          const p = `.hub/tasks/${id}.json`;
          writeFileSync(join(hubRoot, p), JSON.stringify({ id, title: `bulk ${i} ✓ ünïcode`, scope: [`src/m${i}.ts`], status: "todo", owner: null, createdAt: 1, updatedAt: 1 }) + "\n");
          paths.push(p);
        }
        return { paths, message: "hub: bulk tasks (test)", result: null };
      });
      const t0 = Date.now();
      const files = repo.readHubFilesFromRef(work, ".hub/tasks/");
      const ms = Date.now() - t0;
      check("batch reader: reads all 301 task blobs", files.length === 301, String(files.length));
      check("batch reader: 301 blobs in under 1.5 s", ms < 1500, `${ms} ms`);
      const one = files.find((f) => f.path.endsWith("bulk0007.json"));
      check("batch reader: multibyte content intact", !!one && JSON.parse(one.content).title === "bulk 7 ✓ ünïcode", one?.content.slice(0, 80));
      process.env.TEAMHUB_TEST_BREAK_BATCH = "1";
      const slow = repo.readHubFilesFromRef(work, ".hub/tasks/").filter((f) => f.path.endsWith("bulk0007.json"));
      delete process.env.TEAMHUB_TEST_BREAK_BATCH;
      check("batch reader: falls back to per-file reads with identical content", slow.length === 1 && slow[0].content.trim() === one.content.trim());
      const missing = repo.batchReadBlobs(work, ["HEAD:no-such-file.json"]);
      check("batch reader: a missing object maps to null, not a failure", Array.isArray(missing) && missing[0] === null, JSON.stringify(missing));
    } finally {
      cleanup(base);
    }
  }

  // Hub commit author = the acting member (D30), on normal and squashed commits.
  {
    const { base, work } = makeRepo();
    try {
      hub.declareTask(work, { title: "authored", scope: ["a.ts"], memberName: "Zed <evil>" });
      const author = git(work, ["log", "-1", "--format=%an <%ae>", "hub"]);
      check("author: hub commit is authored by the memberName override, < > stripped", author === "Zed evil <test@example.com>", author);
      hub.logActivity(work, { memberName: "Quinn", kind: "editing", detail: "one" });
      hub.logActivity(work, { memberName: "Quinn", kind: "editing", detail: "two" });
      const squashed = git(work, ["log", "-1", "--format=%an|%s", "hub"]);
      check("author: a squashed activity commit keeps the member as author", squashed.startsWith("Quinn|") && /more activity/.test(squashed), squashed);
      const committer = git(work, ["log", "-1", "--format=%cn", "hub"]);
      check("author: committer stays the clone's git identity", committer === "Test Person", committer);
    } finally {
      cleanup(base);
    }
  }

  // One identity everywhere (D34): teamhub.member beats user.name.
  {
    const { base, work } = makeRepo();
    try {
      check("identity: git user.name is the default member", repo.getMemberName(work) === "Test Person");
      git(work, ["config", "teamhub.member", "Pat"]);
      check("identity: teamhub.member overrides user.name", repo.getMemberName(work) === "Pat");
      const task = hub.declareTask(work, { title: "mine", scope: ["m.ts"] }).task;
      const claimed = hub.claimTask(work, { taskId: task.id });
      check("identity: claims made without memberName use teamhub.member", claimed.owner === "Pat", claimed.owner);
      check("identity: hub commits are authored as teamhub.member", git(work, ["log", "-1", "--format=%an", "hub"]) === "Pat");
    } finally {
      cleanup(base);
    }
  }

  // F4 hotspots: learned threshold, declared globs, !negation, D25 rule.
  {
    const hs = await import("../dist/hotspots.js");
    const done = (id, files, at) => ({ id, title: id, scope: [], status: "done", owner: "x", createdAt: at, updatedAt: at, completion: { whatWasBuilt: "x", decisions: [], filesChanged: files.map((p) => ({ path: p, purpose: "" })) } });
    const two = [done("a", ["src/routes.ts"], 1), done("b", ["src/routes.ts"], 2)];
    check("hotspots: a file in 2 done tasks is not learned", hs.learnedHotspots(two).length === 0);
    const three = [...two, done("c", ["./src/routes.ts", "src/x.ts"], 3)];
    check("hotspots: a file in 3 done tasks is learned (paths normalized)", JSON.stringify(hs.learnedHotspots(three)) === JSON.stringify(["src/routes.ts"]));
    const old = [...Array.from({ length: 50 }, (_, i) => done(`n${i}`, [`src/f${i}.ts`], 1000 + i)), ...three];
    check("hotspots: only the latest 50 done tasks count", hs.learnedHotspots(old).length === 0);
    const { base, work } = makeRepo();
    try {
      mkdirSync(join(work, ".teamhub"), { recursive: true });
      mkdirSync(join(work, "src", "api"), { recursive: true });
      for (const f of ["src/routes.ts", "src/api/a.ts", "src/api/b.ts", "package.json"]) writeFileSync(join(work, f), "x\n");
      writeFileSync(join(work, ".teamhub", "hotspots"), "# shared files\npackage.json\nsrc/api/**\n!src/api/b.ts\n");
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", "files"]);
      const set = hs.loadHotspots(work, three);
      check("hotspots: declared path and glob both match", set.isHotspot("package.json") && set.isHotspot("src/api/a.ts"));
      check("hotspots: !negation removes a declared match", !set.isHotspot("src/api/b.ts"));
      check("hotspots: learned paths are hotspots", set.isHotspot("src/routes.ts"));
      check("hotspots: HUB_HOTSPOTS=off disables them", hs.loadHotspots(work, three, { HUB_HOTSPOTS: "off" }).list.length === 0);
      const tracked = ["src/routes.ts", "src/api/a.ts", "src/api/b.ts", "package.json", "src/other.ts"];
      const viaGlobs = hs.classifyOverlap(["src/*.ts"], ["src/routes.ts"], set, tracked);
      check("D25: naming the hotspot file exactly keeps it a conflict", viaGlobs.kind === "conflict", JSON.stringify(viaGlobs));
      const bothGlob = hs.classifyOverlap(["src/rout*.ts"], ["src/r*.ts"], set, tracked);
      check("D25: both reach the hotspot through globs -> hotspot", bothGlob.kind === "hotspot" && bothGlob.shared[0] === "src/routes.ts", JSON.stringify(bothGlob));
      const mixed = hs.classifyOverlap(["src/*.ts"], ["src/**"], set, tracked);
      check("D25: a shared non-hotspot file keeps it a conflict", mixed.kind === "conflict", JSON.stringify(mixed));
      const tags = hs.classifyOverlap(["auth API"], ["auth API"], set, tracked);
      check("D25: overlapping free-form tags stay a conflict", tags.kind === "conflict");

      // Through declare_task: the conflicts field is unchanged, hotspots[] is new.
      const a = hub.declareTask(work, { title: "api one", scope: ["src/api/**"] }).task;
      const b = hub.declareTask(work, { title: "api two", scope: ["src/api/a*.ts"] });
      check("declare: a glob overlap that meets only on declared hotspots goes to hotspots[]", !b.conflicts.some((t) => t.id === a.id) && b.hotspots.some((h) => h.path === "src/api/a.ts" && h.otherActiveTasks.some((o) => o.taskId === a.id)) && !!b.hotspotNote, JSON.stringify({ c: b.conflicts.map((t) => t.id), h: b.hotspots }));
      const c = hub.declareTask(work, { title: "api exact", scope: ["src/api/a.ts"] });
      check("declare: naming the hotspot file exactly is still a conflict", c.conflicts.some((t) => t.id === a.id));
    } finally {
      cleanup(base);
    }
  }

  // F1 add / release from the CLI (exit codes 0 / 1 / 2).
  {
    const { cli } = t;
    const { base, work } = makeRepo();
    try {
      hub.declareTask(work, { title: "existing", scope: ["src/auth/**"] });
      let r = cli(work, ["add", "Login fix", "--scope", "src/auth/login.ts"]);
      check("add: creates a task and prints the overlap", r.status === 0 && /Added \w+ "Login fix"/.test(r.stdout) && /overlaps: .*existing/.test(r.stdout), r.stdout + r.stderr);
      r = cli(work, ["add", "Billing", "--scope", "src/billing/**", "--claim", "--json"]);
      const j = JSON.parse(r.stdout);
      check("add --claim --json: claimed, with task/conflicts/hotspots fields", r.status === 0 && j.claimed === true && j.task.title === "Billing" && Array.isArray(j.conflicts) && Array.isArray(j.hotspots), r.stdout);
      r = cli(work, ["add", "No scope"]);
      check("add: missing --scope is a usage error (exit 2)", r.status === 2 && /Usage: teamhub add/.test(r.stderr), `${r.status} ${r.stderr}`);
      r = cli(work, ["release", j.task.id]);
      check("release: missing --reason is a usage error (exit 2)", r.status === 2, `${r.status} ${r.stderr}`);
      r = cli(work, ["release", j.task.id, "--reason", "blocked on design", "--json"]);
      check("release: the owner gives a task back", r.status === 0 && JSON.parse(r.stdout).status === "abandoned", r.stdout + r.stderr);
      r = cli(work, ["claim", j.task.id]);
      r = cli(work, ["release", j.task.id, "--reason", "not mine", "--as", "Mallory"]);
      check("release: a non-owner of a claimed task is refused (exit 1)", r.status === 1, `${r.status} ${r.stdout}${r.stderr}`);
      const brief = hub.getHandoffBrief(work);
      const twoDone = brief.activeTasks.find((x) => x.id === j.task.id);
      check("release: the refused release left the task claimed", twoDone?.status === "claimed", JSON.stringify(twoDone?.status));
    } finally {
      cleanup(base);
    }
  }

  // F2 incoming: task events, commit events, cursors, identity.
  {
    const inc = await import("../dist/incoming.js");
    const { base, work } = makeRepo();
    const brief = (dir) => hub.getHandoffBrief(dir, { incoming: "brief" });
    try {
      const bob = cloneAs(base, "bob", "Bob");
      const mine = hub.declareTask(work, { title: "auth rework", scope: ["src/auth/**"] }).task;
      hub.claimTask(work, { taskId: mine.id });
      let b = brief(work);
      check("incoming: the first brief starts from now (no history flood)", Array.isArray(b.incoming) && b.incoming.length === 0, JSON.stringify(b.incoming));

      const theirs = hub.declareTask(bob, { title: "login fix", scope: ["src/auth/login.ts"] }).task;
      hub.claimTask(bob, { taskId: theirs.id });
      const far = hub.declareTask(bob, { title: "billing", scope: ["src/billing/**"] }).task;
      hub.claimTask(bob, { taskId: far.id });
      // The watch reader has its own cursor (D13): consuming it first must not starve the brief.
      const tasksNow = () => hub.getContext(work).tasks;
      const hs = await import("../dist/hotspots.js");
      inc.incoming(work, { reader: "watch", member: "Test Person", advance: true, tasks: tasksNow(), hot: hs.loadHotspots(work, tasksNow()), tracked: () => [] });
      inc.incoming(work, { reader: "watch", member: "Test Person", advance: true, tasks: tasksNow(), hot: hs.loadHotspots(work, tasksNow()), tracked: () => [] });
      b = brief(work);
      const claimed = (b.incoming ?? []).find((e) => e.kind === "claimed" && e.taskId === theirs.id);
      check("incoming: a teammate's overlapping claim shows in the brief", !!claimed && claimed.member === "Bob", JSON.stringify(b.incoming));
      check("incoming: a running watch doesn't consume the brief's events (separate cursors)", !!claimed);
      check("incoming: unrelated work (other scope) is not reported", !(b.incoming ?? []).some((e) => e.taskId === far.id));
      b = brief(work);
      check("incoming: the next brief is empty (cursor advanced)", (b.incoming ?? []).length === 0, JSON.stringify(b.incoming));

      // A 2.2-style write (plain hubWrite, no claims registry) still produces events (D12).
      const v22 = hub.declareTask(bob, { title: "session store", scope: ["src/auth/session.ts"] }).task;
      const bobRepo = repo.hubWorktreePath(bob);
      repo.hubWrite(bob, bobRepo, () => {
        const p = join(bobRepo, ".hub", "tasks", `${v22.id}.json`);
        writeFileSync(p, JSON.stringify({ ...v22, owner: "Bob", status: "claimed", updatedAt: Date.now() }, null, 2) + "\n");
        return { paths: [`.hub/tasks/${v22.id}.json`], message: "hub: 2.2-style claim (test)", result: null };
      });
      b = brief(work);
      check("incoming: a record written like a 2.2 client still reports the claim", (b.incoming ?? []).some((e) => e.kind === "claimed" && e.taskId === v22.id), JSON.stringify(b.incoming));

      // Commit events: a teammate's feature-branch push, before merge (D33).
      git(bob, ["checkout", "-q", "-b", "feature/login"]);
      mkdirSync(join(bob, "src", "auth"), { recursive: true });
      writeFileSync(join(bob, "src", "auth", "login.ts"), "export const login = 1;\n");
      git(bob, ["add", "-A"]);
      git(bob, ["commit", "-q", "-m", "bob: login"]);
      git(bob, ["push", "-q", "origin", "feature/login"]);
      b = brief(work);
      const commitEv = (b.incoming ?? []).find((e) => e.kind === "commit" && e.subject === "bob: login");
      check("incoming: a teammate's push to an unmerged branch shows (broad fetch)", !!commitEv && commitEv.files?.includes("src/auth/login.ts") && commitEv.ref === "origin/feature/login", JSON.stringify(b.incoming));

      // Late push: authored before the cursor moved, pushed after (D23).
      writeFileSync(join(bob, "src", "auth", "login.ts"), "export const login = 2;\n");
      git(bob, ["commit", "-q", "-am", "bob: late"]);
      brief(work); // cursor advances while the commit is still local to bob
      git(bob, ["push", "-q", "origin", "feature/login"]);
      b = brief(work);
      check("incoming: a commit authored earlier but pushed later is still reported", (b.incoming ?? []).some((e) => e.subject === "bob: late"), JSON.stringify(b.incoming));

      // A newly seen branch reports at most 20 commits + "+N more".
      git(bob, ["checkout", "-q", "-b", "feature/many", "main"]);
      mkdirSync(join(bob, "src", "auth"), { recursive: true });
      for (let i = 0; i < 25; i++) {
        writeFileSync(join(bob, "src", "auth", "many.ts"), `export const n = ${i};\n`);
        git(bob, ["add", "-A"]);
        git(bob, ["commit", "-q", "-m", `bob: many ${i}`]);
      }
      git(bob, ["push", "-q", "origin", "feature/many"]);
      b = brief(work);
      const many = (b.incoming ?? []).filter((e) => e.ref === "origin/feature/many");
      check("incoming: a new branch is capped at 20 commits with +N more", many.length === 20 && many.some((e) => e.more === 5), `${many.length} ${JSON.stringify(many.map((e) => e.more).filter(Boolean))}`);

      // A rewritten hub (cursor object gone) resets with a note, no crash.
      const cur = join(repo.gitCommonDir(work), (await import("node:fs")).readdirSync(repo.gitCommonDir(work)).find((f) => f.startsWith("teamhub-seen-brief-")));
      const fs = await import("node:fs");
      const c = JSON.parse(fs.readFileSync(cur, "utf8"));
      fs.writeFileSync(cur, JSON.stringify({ ...c, hub: "0123456789abcdef0123456789abcdef01234567" }));
      hub.declareTask(bob, { title: "after rewrite", scope: ["src/auth/x.ts"] });
      b = brief(work);
      check("incoming: a cursor whose commit no longer exists resets with a note", /incoming reset/.test(b.incomingNote ?? ""), JSON.stringify({ note: b.incomingNote, n: b.incoming?.length }));

      // HUB_INCOMING=off silences incoming.
      process.env.HUB_INCOMING = "off";
      hub.declareTask(bob, { title: "silenced", scope: ["src/auth/y.ts"] });
      b = brief(work);
      delete process.env.HUB_INCOMING;
      check("incoming: HUB_INCOMING=off returns no events", (b.incoming ?? []).length === 0);
    } finally {
      cleanup(base);
    }
  }

  // Edit-time overlap (activeOverlaps) and identity by worktree (D20, D29, D35).
  {
    const { base, work } = makeRepo();
    try {
      const bob = cloneAs(base, "bob", "Bob");
      const theirs = hub.declareTask(bob, { title: "pay flow", scope: ["src/pay/**"] }).task;
      hub.claimTask(bob, { taskId: theirs.id });
      hub.getHandoffBrief(work); // pull the hub
      let r = hub.checkFileForHook(work, "src/pay/a.ts");
      check("hook: activeOverlaps names a teammate's claimed task covering the file", r.activeOverlaps.some((o) => o.taskId === theirs.id && o.owner === "Bob"), JSON.stringify(r.activeOverlaps));
      check("hook: 2.2 hook copies see it as a labelled notice in recentCommitters (D35)", r.recentCommitters.some((c) => c.author === "teamhub" && /not a commit/.test(c.subject) && c.subject.includes(theirs.id)));
      check("hook: display text explains the overlap", /Bob is working on "pay flow"/.test(r.display ?? ""), r.display);
      // Hooks pass absolute paths: notes and overlaps must still match (was broken before 2.3).
      hub.recordFileNote(work, { filePath: "src/pay/a.ts", summary: "money rounding lives here" });
      const abs = hub.checkFileForHook(work, join(work, "src", "pay", "a.ts"));
      check("hook: an absolute path finds the file's notes and overlaps", abs.notes.some((n) => n.summary === "money rounding lives here") && abs.activeOverlaps.some((o) => o.taskId === theirs.id), JSON.stringify({ n: abs.notes.length, o: abs.activeOverlaps.length }));
      r = hub.checkFileForHook(work, "src/other/b.ts");
      check("hook: no overlap, no notice, display null", r.activeOverlaps.length === 0 && r.display === null && !r.recentCommitters.some((c) => c.author === "teamhub"));
      process.env.HUB_INCOMING = "off";
      r = hub.checkFileForHook(work, "src/pay/a.ts");
      delete process.env.HUB_INCOMING;
      check("hook: HUB_INCOMING=off silences activeOverlaps", r.activeOverlaps.length === 0);

      // D29: a task I claimed before 2.3 (no worktree record) is mine everywhere.
      const old = hub.declareTask(work, { title: "old claim", scope: ["src/old/**"] }).task;
      hub.claimTask(work, { taskId: old.id });
      const fs = await import("node:fs");
      fs.writeFileSync(join(repo.gitCommonDir(work), "teamhub-claims.json"), "{}\n"); // as if claimed by 2.2
      r = hub.checkFileForHook(work, "src/old/x.ts");
      check("D29: my own unrecorded claim gives me no self-overlap", r.activeOverlaps.length === 0, JSON.stringify(r.activeOverlaps));

      // D20: same member, two worktrees warn each other.
      const wt = join(base, "work-wt2");
      git(work, ["worktree", "add", "-q", "-b", "wt2", wt]);
      const other = hub.declareTask(wt, { title: "pay refactor here", scope: ["src/pay/**"] }).task;
      hub.claimTask(wt, { taskId: other.id });
      r = hub.checkFileForHook(work, "src/pay/a.ts");
      check("D20: my task claimed from another worktree counts as someone else's here", r.activeOverlaps.some((o) => o.taskId === other.id), JSON.stringify(r.activeOverlaps));
      r = hub.checkFileForHook(wt, "src/pay/a.ts");
      check("D20: ...but not in the worktree that claimed it", !r.activeOverlaps.some((o) => o.taskId === other.id), JSON.stringify(r.activeOverlaps));
      check("D20: linked worktrees share one hub (the main worktree sees the claim)", hub.getContext(work).tasks.some((x) => x.id === other.id && x.status === "claimed"));

      // th/<task> branch rule: my own commits on another worktree's task
      // branch still reach this worktree (same name and email as me).
      const here = hub.declareTask(work, { title: "pay copy", scope: ["src/pay/b.ts"] }).task;
      hub.claimTask(work, { taskId: here.id });
      hub.getHandoffBrief(work, { incoming: "brief" }); // start the cursor
      git(wt, ["checkout", "-q", "-b", `th/${other.id}-pay`]);
      mkdirSync(join(wt, "src", "pay"), { recursive: true });
      writeFileSync(join(wt, "src", "pay", "b.ts"), "export const b = 1;\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-q", "-m", "me: pay b from the other worktree"]);
      git(wt, ["push", "-q", "origin", `th/${other.id}-pay`]);
      const b2 = hub.getHandoffBrief(work, { incoming: "brief" });
      check("th/* rule: my commit on another worktree's task branch is reported here", (b2.incoming ?? []).some((e) => e.kind === "commit" && e.subject === "me: pay b from the other worktree"), JSON.stringify(b2.incoming));
      git(work, ["checkout", "-q", "-b", `th/${here.id}-own`]);
      mkdirSync(join(work, "src", "pay"), { recursive: true });
      writeFileSync(join(work, "src", "pay", "b.ts"), "export const b = 2;\n");
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", "me: my own task branch"]);
      git(work, ["push", "-q", "origin", `th/${here.id}-own`]);
      const b3 = hub.getHandoffBrief(work, { incoming: "brief" });
      check("th/* rule: my commit on this worktree's own task branch is not reported", !(b3.incoming ?? []).some((e) => e.subject === "me: my own task branch"), JSON.stringify(b3.incoming));
    } finally {
      cleanup(base);
    }
  }

  // Hooks (D22, D35): the current hook prints `display`; a 2.2 hook copy
  // still shows the overlap through the labelled notice.
  {
    const { runHook, pkgRoot } = t;
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs");
    const { markSessionActive } = await import("../dist/mcp/session-marker.js");
    const { base, work } = makeRepo();
    try {
      const bob = cloneAs(base, "bob", "Bob");
      const theirs = hub.declareTask(bob, { title: "pay flow", scope: ["src/pay/**"] }).task;
      hub.claimTask(bob, { taskId: theirs.id });
      hub.getHandoffBrief(work);
      markSessionActive(work);
      const env = { HUB_FETCH_THROTTLE_SECS: "0" };
      const r = runHook("claude-code/pre-edit-check.mjs", { tool_input: { file_path: join(work, "src", "pay", "a.ts") } }, work, env);
      check("hook (2.3): prints the overlap in plain words", /heads up before editing/.test(r.stdout) && /Bob is working on "pay flow"/.test(r.stdout), r.stdout.slice(0, 300) + r.stderr.slice(0, 200));
      const quiet = runHook("claude-code/pre-edit-check.mjs", { tool_input: { file_path: join(work, "src", "other.ts") } }, work, env);
      check("hook (2.3): silent when nothing overlaps", quiet.stdout === "", quiet.stdout.slice(0, 200));

      // A 2.2 copy of the hook scripts, run against this package.
      const old = join(base, "old");
      const hasOld = spawnSync("git", ["cat-file", "-e", "7fc3d5d^{commit}"], { cwd: pkgRoot }).status === 0;
      if (!hasOld) console.log("  skip  2.2 hook copy check (commit 7fc3d5d not in this checkout; CI uses fetch-depth: 0)");
      for (const f of hasOld ? ["hooks/claude-code/pre-edit-check.mjs", "hooks/lib/run-hub-server.mjs", "hooks/lib/session-marker.mjs", "hooks/lib/repo-root.mjs"] : []) {
        const text = spawnSync("git", ["show", `7fc3d5d:${f}`], { cwd: pkgRoot, encoding: "utf8" }).stdout;
        fs.mkdirSync(join(old, f, ".."), { recursive: true });
        fs.writeFileSync(join(old, f), text);
      }
      if (hasOld) {
      const r22 = spawnSync(process.execPath, [join(old, "hooks", "claude-code", "pre-edit-check.mjs")], {
        input: JSON.stringify({ tool_input: { file_path: join(work, "src", "pay", "a.ts") } }),
        cwd: work,
        encoding: "utf8",
        env: { ...process.env, ...env, HUB_SERVER_BIN: join(pkgRoot, "dist", "index.js") },
        timeout: 30000,
      });
      check("hook (2.2 copy): shows the overlap as a 'teamhub notice (not a commit)'", /teamhub notice \(not a commit\)/.test(r22.stdout) && r22.stdout.includes(theirs.id), (r22.stdout + r22.stderr).slice(0, 300));
      }
    } finally {
      cleanup(base);
    }
  }

  // Doctor: stale hook copies, member identity, switches.
  {
    const { cli } = t;
    const { base, work } = makeRepo();
    try {
      cli(work, ["init", "--agents", "claude"], { TEAMHUB_DETECT_AGENTS: "claude" });
      let d = JSON.parse(cli(work, ["doctor", "--json"]).stdout);
      const ver = d.find((c) => c.name === "hook scripts match this teamhub version");
      check("doctor: freshly copied hooks match the package", ver?.ok === true, JSON.stringify(ver));
      const hookFile = join(work, "hooks", "claude-code", "pre-edit-check.mjs");
      const fs = await import("node:fs");
      fs.writeFileSync(hookFile, fs.readFileSync(hookFile, "utf8").replace(/teamhub-hook-version: [\d.]+/, "teamhub-hook-version: 2.2.0"));
      git(work, ["config", "teamhub.member", "Ana"]);
      d = JSON.parse(cli(work, ["doctor", "--json"], { HUB_INCOMING: "off" }).stdout);
      const stale = d.find((c) => c.name === "hook scripts match this teamhub version");
      check("doctor: an older hook copy is flagged with the init --force fix", stale?.ok === false && stale.level === "warn" && /init --force/.test(stale.fix ?? ""), JSON.stringify(stale));
      check("doctor: shows the effective member and where it comes from", d.some((c) => c.name === "member identity" && /Ana \(from teamhub.member/.test(c.detail ?? "")));
      check("doctor: lists switched-off features", d.some((c) => c.name === "switched off" && /HUB_INCOMING=off/.test(c.detail ?? "")));
    } finally {
      cleanup(base);
    }
  }

  // teamhub watch: prints teammates' events, survives offline.
  {
    const { cli, goOffline, goOnline } = t;
    const inc = await import("../dist/incoming.js");
    const hs = await import("../dist/hotspots.js");
    const { base, work } = makeRepo();
    try {
      const bob = cloneAs(base, "bob", "Bob");
      const mine = hub.declareTask(work, { title: "auth", scope: ["src/auth/**"] }).task;
      hub.claimTask(work, { taskId: mine.id });
      let r = cli(work, ["watch", "--max-ticks", "1"]);
      check("watch: starts, names the repo and member, exits after the tick", r.status === 0 && /watching .* as Test Person/.test(r.stdout), r.stdout + r.stderr);
      const theirs = hub.declareTask(bob, { title: "login", scope: ["src/auth/login.ts"] }).task;
      hub.claimTask(bob, { taskId: theirs.id });
      r = cli(work, ["watch", "--max-ticks", "1", "--json"]);
      const lines = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      check("watch --json: one NDJSON event for bob's claim", lines.some((e) => e.kind === "claimed" && e.taskId === theirs.id && e.member === "Bob"), r.stdout);
      r = cli(work, ["watch", "--max-ticks", "1"]);
      check("watch: the same event isn't repeated on the next run", !r.stdout.includes(theirs.id), r.stdout);
      const brief = hub.getHandoffBrief(work, { incoming: "brief" });
      check("watch: its cursor doesn't consume the brief's events", Array.isArray(brief.incoming));
      goOffline(work, base);
      r = cli(work, ["watch", "--max-ticks", "1"]);
      goOnline(work, base);
      check("watch: offline prints one 'offline, retrying' line and exits 0", r.status === 0 && (r.stdout.match(/offline, retrying/g) ?? []).length === 1, r.stdout + r.stderr);
      void inc;
      void hs;
    } finally {
      cleanup(base);
    }
  }

  // recentCommitters: new fields, email exclusion, files; broad fetch.
  {
    const { base, work } = makeRepo();
    try {
      const bob = cloneAs(base, "bob", "Bob");
      git(bob, ["checkout", "-q", "-b", "feature/x"]);
      mkdirSync(join(bob, "src"), { recursive: true });
      writeFileSync(join(bob, "src", "x.ts"), "export const x = 1;\n");
      git(bob, ["add", "-A"]);
      git(bob, ["commit", "-q", "-m", "bob: x"]);
      git(bob, ["push", "-q", "origin", "feature/x"]);
      const narrow = repo.refreshCodeRefs(work);
      const hasFeatureNarrow = git(work, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/feature/x"]) !== "";
      check("fetch: the narrow hook fetch does not pull teammates' feature branches", narrow.ok && !hasFeatureNarrow);
      const broad = repo.refreshCodeRefs(work, 20000, repo.allBranchRefspecs());
      const hasFeature = git(work, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/feature/x"]) !== "";
      check("fetch: the broad fetch pulls teammates' feature branches", broad.ok && hasFeature, JSON.stringify(broad));
      const commits = repo.recentCommitters(work, { paths: ["src/x.ts"], windowSeconds: 3600, withFiles: true });
      const c = commits.find((x) => x.subject === "bob: x");
      check("recentCommitters: keeps author/when/subject and adds hash, email, files", !!c && c.author === "Bob" && /^[0-9a-f]{40}$/.test(c.hash) && c.email === "bob@example.com" && c.files?.includes("src/x.ts") && !!c.when, JSON.stringify(c));
      const byEmail = repo.recentCommitters(work, { paths: ["src/x.ts"], windowSeconds: 3600, excludeEmails: ["BOB@example.com"] });
      check("recentCommitters: excludeEmails filters case-insensitively", !byEmail.some((x) => x.subject === "bob: x"));
      const legacy = repo.recentCommitters(work, { paths: ["src/x.ts"], windowSeconds: 3600, excludeAuthor: "Bob" });
      check("recentCommitters: the old excludeAuthor option still works", !legacy.some((x) => x.subject === "bob: x"));
    } finally {
      cleanup(base);
    }
  }
}
