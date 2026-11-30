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
