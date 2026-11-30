import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

function git(cwd: string, args: string[], opts: { timeout?: number; input?: string; env?: NodeJS.ProcessEnv } = {}): GitResult {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: opts.timeout,
    input: opts.input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? (res.error ? String(res.error) : "")).trim(),
    code: res.status,
  };
}

/** Raw (untrimmed) stdout, for -z output and file contents. */
function gitRaw(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: res.status === 0, stdout: res.stdout ?? "" };
}

/** Walk up from `startDir` looking for `.git` (a directory, or a file in a linked worktree). */
export function findRepoRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Not inside a git repository (searched upward from ${startDir}). teamhub keeps shared state on a hub branch of your team's repo, so it needs to run inside a clone.`
      );
    }
    dir = parent;
  }
}

/* ------------------------------------------------------------------ *
 * Configuration                                                       *
 * ------------------------------------------------------------------ */

/**
 * The branch holding shared hub state. Every hub git call reads this; "hub"
 * in comments and messages means whatever this returns. Override with
 * HUB_BRANCH, for example when branch protection matches every branch.
 */
export function hubBranch(): string {
  const b = (process.env.HUB_BRANCH || "hub").trim();
  if (!/^[A-Za-z0-9._\/-]+$/.test(b) || b.includes("..") || b.startsWith("-")) {
    throw new Error(`HUB_BRANCH "${b}" is not a usable branch name.`);
  }
  return b;
}

export const MIN_GIT_VERSION = [2, 31];

let gitVersionChecked = false;
export function assertGitVersion(): void {
  if (gitVersionChecked) return;
  const v = git(process.cwd(), ["--version"]);
  const m = /(\d+)\.(\d+)/.exec(v.stdout);
  if (!m) throw new Error("git is not installed or not on PATH. teamhub needs git 2.31 or newer.");
  const [maj, min] = [Number(m[1]), Number(m[2])];
  if (maj < MIN_GIT_VERSION[0] || (maj === MIN_GIT_VERSION[0] && min < MIN_GIT_VERSION[1])) {
    throw new Error(`teamhub needs git ${MIN_GIT_VERSION.join(".")} or newer; found ${m[0]}. Upgrade git and try again.`);
  }
  gitVersionChecked = true;
}

/* ------------------------------------------------------------------ *
 * Code repo queries (codeRoot)                                         *
 * ------------------------------------------------------------------ */

/** The current commit hash - used to anchor a file reference at write time. */
export function currentCommit(repoRoot: string): string {
  const res = git(repoRoot, ["rev-parse", "HEAD"]);
  return res.ok ? res.stdout : "unknown";
}

export type AnchorResult = "verified" | "changed" | "gone" | "unknown";

/**
 * Re-checks a file reference pinned at `anchorCommit` against the repo's
 * current state: "verified" (untouched since the anchor), "changed"
 * (modified since), "gone" (deleted), "unknown" (anchor commit itself isn't
 * reachable, e.g. history was rewritten - can't verify either way).
 */
export function checkAnchor(repoRoot: string, filePath: string, anchorCommit: string): AnchorResult {
  return anchorChecker(repoRoot)(filePath, anchorCommit);
}

/**
 * A batched anchor checker: one `git diff --name-only <anchor> HEAD` per
 * distinct anchor commit, reused across every note pinned to it. A
 * handoff brief with 50 notes used to spawn 100 git processes; most notes
 * share a handful of anchors.
 */
export function anchorChecker(repoRoot: string): (filePath: string, anchorCommit: string) => AnchorResult {
  const changedByAnchor = new Map<string, Set<string> | null>();
  return (filePath, anchorCommit) => {
    if (!existsSync(join(repoRoot, filePath))) return "gone";
    if (!anchorCommit || anchorCommit === "unknown") return "unknown";
    if (!changedByAnchor.has(anchorCommit)) {
      const ok = git(repoRoot, ["cat-file", "-e", `${anchorCommit}^{commit}`]).ok;
      if (!ok) changedByAnchor.set(anchorCommit, null);
      else {
        const d = gitRaw(repoRoot, ["diff", "--name-only", "-z", anchorCommit, "HEAD"]);
        changedByAnchor.set(anchorCommit, d.ok ? new Set(d.stdout.split("\0").filter(Boolean)) : null);
      }
    }
    const changed = changedByAnchor.get(anchorCommit);
    if (!changed) return "unknown";
    const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
    return changed.has(norm) ? "changed" : "verified";
  };
}

export type FileCommitStatus = "missing" | "uncommitted" | "committed_not_pushed" | "committed_and_pushed";

/**
 * Checks whether a file a task CLAIMS to have changed was actually
 * committed (and pushed) - catches the "marked done, but the real code
 * never left this laptop" pattern at the moment it happens.
 */
export function checkFileCommitStatus(repoRoot: string, filePath: string): FileCommitStatus {
  if (!existsSync(join(repoRoot, filePath))) return "missing";

  const status = git(repoRoot, ["status", "--porcelain", "--", filePath]);
  if (status.stdout) return "uncommitted";

  if (!hasRemote(repoRoot)) return "committed_not_pushed"; // no remote to push to at all

  // "Pushed" means every commit on HEAD that touches this file is already
  // on some remote-tracking ref. Comparing against origin/<current branch>
  // failed on a never-pushed branch and fell through to "pushed".
  const ahead = git(repoRoot, ["rev-list", "--count", "HEAD", "--not", "--remotes", "--", filePath]);
  if (!ahead.ok) return "committed_not_pushed";
  if (ahead.stdout !== "0") return "committed_not_pushed";
  return "committed_and_pushed";
}

/**
 * Recent-activity proximity check, pure git: has anyone OTHER than
 * `excludeAuthor` touched these paths (or the repo at all) in the last
 * `windowSeconds`? Hub-branch commits are excluded: they are teamhub's own
 * records, not teammates editing code.
 */
export interface RecentCommit {
  author: string;
  when: string;
  subject: string;
  hash: string;
  email: string;
  /** Changed paths, only when `withFiles` was asked for. */
  files?: string[];
}

export function recentCommitters(
  repoRoot: string,
  opts: { paths?: string[]; windowSeconds?: number; excludeAuthor?: string; excludeAuthors?: string[]; excludeEmails?: string[]; withFiles?: boolean } = {}
): RecentCommit[] {
  const since = new Date(Date.now() - (opts.windowSeconds ?? 300) * 1000).toISOString();
  const b = hubBranch();
  const args = [
    "log",
    `--since=${since}`,
    "--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
    ...(opts.withFiles ? ["--name-only"] : []),
    // --exclude applies to the next --branches/--remotes and is matched
    // without the refs/heads/ or refs/remotes/ prefix. refs/hub-pending/ is
    // never included: it isn't under branches, remotes or tags.
    `--exclude=${b}`,
    "--branches",
    `--exclude=origin/${b}`,
    "--remotes",
    "--tags",
    "HEAD",
  ];
  if (opts.paths && opts.paths.length > 0) args.push("--", ...opts.paths);

  const res = git(repoRoot, args);
  if (!res.ok || !res.stdout) return [];
  const authors = new Set([...(opts.excludeAuthors ?? []), ...(opts.excludeAuthor ? [opts.excludeAuthor] : [])]);
  const emails = new Set((opts.excludeEmails ?? []).map((e) => e.toLowerCase()));
  return parseCommitRecords(res.stdout, !!opts.withFiles).filter((c) => !authors.has(c.author) && !emails.has(c.email.toLowerCase()));
}

/** Parses `--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s` (optionally with --name-only) output. */
export function parseCommitRecords(out: string, withFiles: boolean): RecentCommit[] {
  return out
    .split("\x1e")
    .filter((r) => r.trim())
    .map((rec) => {
      const [head, ...rest] = rec.split("\n");
      const [hash, author, email, when, subject] = head.split("\x1f");
      const c: RecentCommit = { author, when, subject: subject ?? "", hash, email: email ?? "" };
      if (withFiles) c.files = rest.map((l) => l.trim()).filter(Boolean);
      return c;
    });
}

/**
 * The full version history of one file, oldest first - each commit that
 * touched it, with its content at that point. `rev` limits the walk to
 * what is reachable from one commit (used for pre-migration history).
 */
export function fileVersionHistory(
  repoRoot: string,
  relativePath: string,
  rev?: string
): { commitHash: string; author: string; when: string; subject: string; content: string }[] {
  const args = ["log", "--format=%H|%an|%aI|%s"];
  if (rev) args.push(rev);
  args.push("--", relativePath);
  const log = git(repoRoot, args);
  if (!log.ok || !log.stdout) return [];

  const commits = log.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commitHash, author, when, ...rest] = line.split("|");
      return { commitHash, author, when, subject: rest.join("|") };
    })
    .reverse(); // oldest first

  return commits.map((c) => {
    const show = gitRaw(repoRoot, ["show", `${c.commitHash}:${relativePath}`]);
    return { ...c, content: show.ok ? show.stdout : "" };
  });
}

export interface DiffSince {
  /** Files changed since the base commit, including uncommitted working-tree changes. */
  files: { path: string; status: string }[];
  /** `git diff --stat` style summary. */
  stat: string;
  /** Full patch text, omitted when it'd be enormous (see `truncated`). */
  patch: string | null;
  truncated: boolean;
  note?: string;
}

const MAX_PATCH_BYTES = 60_000;

/** Parses `git diff --name-status -z`: status\0path\0, or R/C status\0old\0new\0. */
function parseNameStatusZ(out: string): { status: string; path: string }[] {
  const parts = out.split("\0");
  const result: { status: string; path: string }[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      i++; // old path
      const path = parts[i++];
      if (path) result.push({ status, path });
    } else {
      const path = parts[i++];
      if (path) result.push({ status, path });
    }
  }
  return result;
}

/** Parses `git status --porcelain -z`: "XY path\0", renames add "orig\0" after. */
function parseStatusZ(out: string): { status: string; path: string }[] {
  const parts = out.split("\0");
  const result: { status: string; path: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    result.push({ status: xy.trim(), path: entry.slice(3) });
    if (/[RC]/.test(xy)) i++; // skip the original path
  }
  return result;
}

/**
 * Everything that changed since `baseCommit`, committed or not. `-z`
 * output, so renames and paths with spaces parse exactly.
 */
export function diffSince(repoRoot: string, baseCommit: string): DiffSince {
  const reachable = git(repoRoot, ["cat-file", "-e", `${baseCommit}^{commit}`]);
  if (!reachable.ok) {
    return {
      files: [],
      stat: "",
      patch: null,
      truncated: false,
      note: `Base commit ${baseCommit} isn't reachable (history may have been rewritten) - can't diff against it.`,
    };
  }

  const committed = parseNameStatusZ(gitRaw(repoRoot, ["diff", "--name-status", "-z", "-M", `${baseCommit}..HEAD`]).stdout);
  const uncommitted = parseStatusZ(gitRaw(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]).stdout);

  const files: { path: string; status: string }[] = [];
  const seen = new Set<string>();
  for (const c of committed) {
    if (!seen.has(c.path)) {
      seen.add(c.path);
      files.push({ path: c.path, status: `committed:${c.status}` });
    }
  }
  for (const u of uncommitted) {
    if (!seen.has(u.path)) {
      seen.add(u.path);
      files.push({ path: u.path, status: `uncommitted:${u.status}` });
    }
  }

  const stat = git(repoRoot, ["diff", "--stat", `${baseCommit}..HEAD`]).stdout;
  const committedPatch = git(repoRoot, ["diff", `${baseCommit}..HEAD`]).stdout;
  const workingPatch = git(repoRoot, ["diff", "HEAD"]).stdout;
  const full = [committedPatch, workingPatch].filter(Boolean).join("\n");

  if (full.length > MAX_PATCH_BYTES) {
    return {
      files,
      stat,
      patch: null,
      truncated: true,
      note: `Patch is ${full.length} bytes, too large to inline - use the file list and stat, or read specific files directly.`,
    };
  }
  return { files, stat, patch: full || null, truncated: false };
}

/** Every file git tracks in the code repo (forward slashes). */
export function trackedFiles(repoRoot: string): string[] {
  const r = gitRaw(repoRoot, ["ls-files", "-z"]);
  return r.ok ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * Files changed by THIS task's own work: commits in base..HEAD that aren't
 * on origin's default branch (so teammates' work merged in along the way
 * doesn't count), plus uncommitted changes. null when base is unreachable.
 */
export function ownChangedFiles(repoRoot: string, baseCommit: string): string[] | null {
  if (!git(repoRoot, ["cat-file", "-e", `${baseCommit}^{commit}`]).ok) return null;
  const def = defaultBranch(repoRoot);
  const args = ["log", "--format=", "--name-only", "-z", `${baseCommit}..HEAD`];
  if (def && refExists(repoRoot, `refs/remotes/origin/${def}`)) args.push("--not", `refs/remotes/origin/${def}`);
  const committed = gitRaw(repoRoot, args).stdout.split("\0").map((s) => s.trim()).filter(Boolean);
  const uncommitted = parseStatusZ(gitRaw(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]).stdout).map((u) => u.path);
  return [...new Set([...committed, ...uncommitted])];
}

/** origin's URL exactly as configured (no insteadOf rewriting), for identifying the hosting repo. */
export function getRemoteConfigUrl(repoRoot: string): string | null {
  const res = git(repoRoot, ["config", "--get", "remote.origin.url"]);
  return res.ok && res.stdout ? res.stdout : null;
}

/** The `origin` remote URL of a repo, or null if there isn't one / it's not a repo. */
export function getRemoteUrl(repoRoot: string): string | null {
  const res = git(repoRoot, ["remote", "get-url", "origin"]);
  return res.ok && res.stdout ? res.stdout : null;
}

/**
 * Who "me" is on every path (MCP, CLI, hooks): repo-local git config
 * `teamhub.member` first, then git user.name, then the OS user. An MCP
 * memberName still overrides this per call.
 */
export function getMemberName(repoRoot: string): string {
  const member = git(repoRoot, ["config", "teamhub.member"]);
  if (member.ok && member.stdout) return member.stdout;
  const cfg = git(repoRoot, ["config", "user.name"]);
  if (cfg.ok && cfg.stdout) return cfg.stdout;
  return userInfo().username;
}

/** One git config value, or undefined when unset. */
export function gitConfig(repoRoot: string, key: string): string | undefined {
  const r = git(repoRoot, ["config", key]);
  return r.ok && r.stdout ? r.stdout : undefined;
}

export function hasRemote(repoRoot: string): boolean {
  return git(repoRoot, ["remote"]).stdout.split("\n").includes("origin");
}

export function currentBranch(repoRoot: string): string {
  const res = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return res.ok ? res.stdout : "HEAD";
}

/** The remote's default branch name (from origin/HEAD), falling back to main/master. */
export function defaultBranch(repoRoot: string): string | null {
  const head = git(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.stdout.startsWith("origin/")) return head.stdout.slice("origin/".length);
  for (const b of ["main", "master"]) {
    if (git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${b}`]).ok) return b;
  }
  return null;
}

/** Refspecs for the code refs recentCommitters needs: the current branch's upstream and the default branch. */
function codeRefspecs(repoRoot: string): string[] {
  const names = new Set<string>();
  const def = defaultBranch(repoRoot);
  if (def) names.add(def);
  const up = git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (up.ok && up.stdout.startsWith("origin/")) names.add(up.stdout.slice("origin/".length));
  const hb = hubBranch();
  names.delete(hb);
  if (names.size === 0) names.add(currentBranch(repoRoot));
  return [...names].filter((n) => n && n !== "HEAD").map((n) => `+refs/heads/${n}:refs/remotes/origin/${n}`);
}

/**
 * Fetch only (never merge, never touch the working tree or index) the code
 * refs that recentCommitters reads, so teammates' pushes show up. The
 * user's branch is never merged by teamhub.
 */
/** Every branch on origin, hub included: the broad fetch watch and the session brief use. */
export function allBranchRefspecs(): string[] {
  return ["+refs/heads/*:refs/remotes/origin/*"];
}

export function refreshCodeRefs(repoRoot: string, timeoutMs = 20_000, specs: string[] = codeRefspecs(repoRoot)): { ok: boolean; message?: string } {
  if (!hasRemote(repoRoot)) return { ok: false, message: "no git remote configured - reading local state only" };
  const res = git(repoRoot, ["fetch", "--no-tags", "--quiet", "origin", ...specs], { timeout: timeoutMs });
  if (res.ok) return { ok: true };
  // One missing ref fails the whole fetch: retry ref by ref.
  let any = false;
  for (const s of specs) any = git(repoRoot, ["fetch", "--no-tags", "--quiet", "origin", s], { timeout: timeoutMs }).ok || any;
  return any ? { ok: true } : { ok: false, message: `couldn't fetch code refs from origin (offline?) - recent-commit checks use local refs: ${res.stderr.split("\n")[0]}` };
}

/* ------------------------------------------------------------------ *
 * Commit message safety                                                *
 * ------------------------------------------------------------------ */

/**
 * Every commit message here interpolates free-text fields (a task title, a
 * member name, an agent label, an activity kind). Git and GitHub parse
 * trailers like `Co-Authored-By:` purely by position, so a title like
 * `Fix bug\n\nCo-Authored-By: x <x@evil.com>` would forge a contributor.
 * Reject rather than silently strip.
 */
export function assertSingleLineField(fieldName: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${fieldName} cannot contain a line break (it becomes part of a git commit message).`);
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * Hub worktree                                                         *
 * ------------------------------------------------------------------ */

/** A path in one canonical form (real path; lowercase on Windows), for keys and comparisons. */
export function canonicalPath(p: string): string {
  return canonical(p);
}

function canonical(p: string): string {
  let real: string;
  try {
    real = realpathSync.native(p);
  } catch {
    real = resolve(p);
  }
  real = resolve(real);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** The git common dir (shared by every worktree of this clone), absolute. */
export function gitCommonDir(codeRoot: string): string {
  const r = git(codeRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!r.ok) throw new Error(`Not a git repository: ${codeRoot}`);
  return resolve(r.stdout);
}

export function hubWorktreePath(codeRoot: string): string {
  return join(gitCommonDir(codeRoot), "hub-worktree");
}

/* Cross-process lock around every hub mutation: several MCP servers (one
 * per agent window) and CLI calls share one worktree. Re-entrant within a
 * process. A lock older than 60 s is treated as abandoned by a crash. */
const lockDepth = new Map<string, number>();

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withHubLock<T>(codeRoot: string, fn: () => T): T {
  const path = join(gitCommonDir(codeRoot), "teamhub.lock");
  const depth = lockDepth.get(path) ?? 0;
  if (depth > 0) {
    lockDepth.set(path, depth + 1);
    try {
      return fn();
    } finally {
      lockDepth.set(path, (lockDepth.get(path) ?? 1) - 1);
    }
  }
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      writeFileSync(fd, `${process.pid} ${Date.now()}\n`);
      closeSync(fd);
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(path).mtimeMs > 60_000) unlinkSync(path);
      } catch {
        /* raced with another process: retry */
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the teamhub lock (${path}). If no other teamhub process is running, delete that file.`);
      sleepMs(50);
    }
  }
  lockDepth.set(path, 1);
  try {
    return fn();
  } finally {
    lockDepth.set(path, 0);
    try {
      unlinkSync(path);
    } catch {
      /* already gone */
    }
  }
}

export interface HubWorktree {
  /** Absolute path of the hub worktree (exists only when `ready`). */
  hubRoot: string;
  ready: boolean;
  /** Set when the worktree couldn't be prepared; reads return empty data. */
  message?: string;
}

/** `git ls-remote --exit-code`: 0 = branch exists, 2 = confirmed absent, else unknown. */
function remoteBranchState(codeRoot: string, branch: string): "present" | "absent" | "unknown" {
  const r = git(codeRoot, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], { timeout: 15_000 });
  if (r.code === 0) return "present";
  if (r.code === 2) return "absent";
  return "unknown";
}

function fetchHub(codeRoot: string, timeoutMs = 20_000): GitResult {
  const b = hubBranch();
  return git(codeRoot, ["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], { timeout: timeoutMs });
}

function refExists(cwd: string, ref: string): boolean {
  return git(cwd, ["show-ref", "--verify", "--quiet", ref]).ok;
}

/**
 * Makes sure the hub branch is checked out in its private worktree inside
 * the git common dir, and returns its path:
 * 1. prune stale worktree records; reuse a healthy worktree;
 * 2. attach an existing local hub branch (never -B: unpushed hub commits survive);
 * 3. else fetch the remote hub branch and attach it;
 * 4. else, only once absence is confirmed and `allowCreate`, create an orphan.
 * A remote that can't be reached never leads to an orphan: two clones
 * could otherwise each invent their own hub history.
 */
export function ensureHubWorktree(codeRoot: string, opts: { allowCreate: boolean }): HubWorktree {
  assertGitVersion();
  const b = hubBranch();
  const path = hubWorktreePath(codeRoot);

  return withHubLock(codeRoot, () => {
    git(codeRoot, ["worktree", "prune"]);
    if (existsSync(path)) {
      const head = git(path, ["symbolic-ref", "--short", "HEAD"]);
      const top = git(path, ["rev-parse", "--show-toplevel"]);
      if (head.ok && head.stdout === b && top.ok && canonical(top.stdout) === canonical(path)) {
        cleanWorktree(path);
        return ready(codeRoot, path);
      }
      // Leftover folder that isn't our worktree any more: it lives inside
      // .git and only ever holds hub records, which are also on the branch.
      git(codeRoot, ["worktree", "remove", "--force", path]);
      rmSync(path, { recursive: true, force: true });
      git(codeRoot, ["worktree", "prune"]);
    }

    if (refExists(codeRoot, `refs/heads/${b}`)) {
      const add = git(codeRoot, ["worktree", "add", "--quiet", path, b]);
      if (!add.ok) return { hubRoot: path, ready: false, message: `couldn't attach the ${b} branch worktree: ${add.stderr.split("\n")[0]}` };
      return ready(codeRoot, path);
    }

    let state: "present" | "absent" | "unknown" = "absent";
    if (hasRemote(codeRoot)) state = remoteBranchState(codeRoot, b);
    if (state === "unknown") {
      return { hubRoot: path, ready: false, message: `hub branch state unknown: couldn't reach origin to check for a "${b}" branch. Showing no shared state; retrying on the next call.` };
    }
    if (state === "present") {
      const f = fetchHub(codeRoot);
      if (!f.ok) return { hubRoot: path, ready: false, message: `couldn't fetch the "${b}" branch from origin: ${f.stderr.split("\n")[0]}` };
      const add = git(codeRoot, ["worktree", "add", "--quiet", "-b", b, path, `refs/remotes/origin/${b}`]);
      if (!add.ok) return { hubRoot: path, ready: false, message: `couldn't create the ${b} worktree: ${add.stderr.split("\n")[0]}` };
      git(path, ["branch", "--quiet", "--set-upstream-to", `origin/${b}`]);
      return ready(codeRoot, path);
    }

    if (!opts.allowCreate) return { hubRoot: path, ready: false, message: `no "${b}" branch yet - nothing shared so far.` };

    // Orphan root commit with an empty tree: works on every supported git
    // (worktree add --orphan needs 2.42) and gives the branch a real commit.
    const tree = git(codeRoot, ["mktree"], { input: "" });
    if (!tree.ok) throw new Error(`git mktree failed: ${tree.stderr}`);
    const commit = git(codeRoot, ["commit-tree", tree.stdout, "-m", "hub: start teamhub shared state"]);
    if (!commit.ok) throw new Error(`git commit-tree failed: ${commit.stderr}`);
    git(codeRoot, ["update-ref", `refs/heads/${b}`, commit.stdout, ""]);
    const add = git(codeRoot, ["worktree", "add", "--quiet", path, b]);
    if (!add.ok) return { hubRoot: path, ready: false, message: `couldn't create the ${b} worktree: ${add.stderr.split("\n")[0]}` };
    return ready(codeRoot, path);
  });
}

/**
 * The generated board (README.md on the hub branch) is marked
 * `merge=teamhub-board` in the branch's .gitattributes. This driver keeps
 * one side without conflicting; the board is regenerated on the next task
 * write. Without it every concurrent task write would conflict on README.
 */
function ready(codeRoot: string, path: string): HubWorktree {
  const cur = git(codeRoot, ["config", "--get", "merge.teamhub-board.driver"]);
  if (!cur.ok || cur.stdout !== "true") {
    git(codeRoot, ["config", "merge.teamhub-board.name", "teamhub generated board (regenerated on next write)"]);
    git(codeRoot, ["config", "merge.teamhub-board.driver", "true"]);
  }
  return { hubRoot: path, ready: true };
}

/** Drop anything a crashed write left uncommitted in the private hub worktree. */
function cleanWorktree(hubRoot: string): void {
  if (existsSync(join(gitDirOfWorktree(hubRoot), "rebase-merge")) || existsSync(join(gitDirOfWorktree(hubRoot), "rebase-apply"))) {
    git(hubRoot, ["rebase", "--abort"]);
  }
  if (git(hubRoot, ["status", "--porcelain"]).stdout) {
    git(hubRoot, ["reset", "--quiet", "--hard", "HEAD"]);
    git(hubRoot, ["clean", "-fdq"]);
  }
}

function gitDirOfWorktree(hubRoot: string): string {
  const r = git(hubRoot, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  return r.ok ? r.stdout : join(hubRoot, ".git");
}

/**
 * Refuses to commit anywhere but the hub worktree. One call site passing
 * the code repo by mistake would re-create the original bugs (user files
 * committed, user branch pushed), so this is checked on every write: the
 * branch must be the hub branch AND the worktree root must be the hub path.
 */
export function assertHubWorktree(dir: string): void {
  const b = hubBranch();
  const branch = git(dir, ["branch", "--show-current"]);
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const expected = common.ok ? join(resolve(common.stdout), "hub-worktree") : "";
  if (!branch.ok || branch.stdout !== b || !top.ok || canonical(top.stdout) !== canonical(expected)) {
    throw new Error(`Refusing to commit: ${dir} is not the teamhub hub worktree (branch "${branch.stdout}"). teamhub never commits to your code branch.`);
  }
}

export type PushFailure = "non_fast_forward" | "hook" | "protected" | "auth" | "network" | "unknown";

export function classifyPushFailure(stderr: string): PushFailure {
  const s = stderr.toLowerCase();
  if (/protected branch|gh006|branch protection|cannot force-push to a protected/.test(s)) return "protected";
  if (/non-fast-forward|fetch first|\[rejected\]|failed to push some refs.*(behind|stale)|updates were rejected because/.test(s)) return "non_fast_forward";
  if (/pre-receive hook declined|hook declined|remote rejected/.test(s)) return "hook";
  if (/authentication failed|permission denied|could not read username|403|access denied|repository not found|terminal prompts disabled/.test(s)) return "auth";
  if (/could not resolve host|unable to access|connection (timed out|refused|reset)|network is unreachable|could not read from remote|timed out/.test(s)) return "network";
  return "unknown";
}

function pushFailureMessage(kind: PushFailure, stderr: string): string {
  const b = hubBranch();
  const first = stderr.split("\n").find((l) => l.trim()) ?? "";
  switch (kind) {
    case "protected":
      return `origin rejected the push to "${b}" because of branch protection. Exempt the "${b}" branch from the rule, or set HUB_BRANCH to a branch name it doesn't match. (${first})`;
    case "hook":
      return `origin's server-side hook rejected the push to "${b}": ${first}`;
    case "auth":
      return `not allowed to push to origin (authentication or permissions): ${first}`;
    case "network":
      return `couldn't reach origin (offline?): ${first}`;
    default:
      return `push to origin failed: ${first}`;
  }
}

/** Hub commits not on origin yet (all of them if origin has no hub branch). */
export function pendingHubCommits(hubRoot: string): number {
  const b = hubBranch();
  const range = refExists(hubRoot, `refs/remotes/origin/${b}`) ? [`refs/remotes/origin/${b}..HEAD`] : ["HEAD"];
  const r = git(hubRoot, ["rev-list", "--count", ...range]);
  return r.ok ? Number(r.stdout) || 0 : 0;
}

function pushHub(hubRoot: string): GitResult {
  const b = hubBranch();
  return git(hubRoot, ["push", "--no-verify", "--quiet", "origin", `HEAD:refs/heads/${b}`], { timeout: 30_000 });
}

/** Moves commits that can't be rebased onto origin to a backup ref, so nothing is ever discarded. */
function parkCommits(hubRoot: string, from: string): string {
  const ref = `refs/hub-pending/${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  git(hubRoot, ["update-ref", ref, from]);
  return ref;
}

/**
 * Local hub commits conflict with newer records on origin. Back them all up
 * under refs/hub-pending/, reset to origin, then replay each one that still
 * applies (most do: activity and notes never collide). Returns what could
 * not be replayed; those stay recoverable from the backup ref.
 */
function salvagePending(hubRoot: string, remoteRef: string): { parked: string | null; dropped: string[] } {
  const shas = git(hubRoot, ["rev-list", "--reverse", `${remoteRef}..HEAD`]).stdout.split("\n").filter(Boolean);
  const parked = parkCommits(hubRoot, "HEAD");
  git(hubRoot, ["reset", "--quiet", "--hard", remoteRef]);
  const dropped: string[] = [];
  for (const sha of shas) {
    const pick = git(hubRoot, ["cherry-pick", "--allow-empty", "--keep-redundant-commits", sha]);
    if (!pick.ok) {
      git(hubRoot, ["cherry-pick", "--abort"]);
      dropped.push(git(hubRoot, ["log", "-1", "--format=%s", sha]).stdout);
    }
  }
  if (dropped.length === 0) {
    git(hubRoot, ["update-ref", "-d", parked]);
    return { parked: null, dropped };
  }
  return { parked, dropped };
}

function salvageMessage(s: { parked: string | null; dropped: string[] }): string | undefined {
  if (!s.parked) return undefined;
  return `${s.dropped.length} unshared hub record(s) conflicted with newer ones on origin and were not applied (${s.dropped.join("; ")}). Origin's version stands; yours are kept under ${s.parked}.`;
}

export interface HubSyncResult {
  ok: boolean;
  pending: number;
  message?: string;
}

/**
 * Brings the hub worktree up to date with origin: fast-forward when behind,
 * push pending local records when ahead, rebase when both moved. Pending
 * records left by an offline write are shared here, on the next read.
 */
export function hubSync(codeRoot: string, hubRoot: string): HubSyncResult {
  assertHubWorktree(hubRoot);
  return withHubLock(codeRoot, () => {
    cleanWorktree(hubRoot);
    if (!hasRemote(codeRoot)) return { ok: false, pending: 0, message: "no git remote configured - reading local state only" };
    const b = hubBranch();
    const f = fetchHub(codeRoot);
    if (!f.ok) {
      const state = remoteBranchState(codeRoot, b);
      if (state !== "absent") {
        const pending = pendingHubCommits(hubRoot);
        return { ok: false, pending, message: `couldn't fetch the hub branch (offline?) - showing local hub state${pending ? `; ${pending} record(s) not shared yet` : ""}` };
      }
    }
    const remoteRef = `refs/remotes/origin/${b}`;
    if (refExists(hubRoot, remoteRef)) {
      const isAncestor = (a: string, c: string) => git(hubRoot, ["merge-base", "--is-ancestor", a, c]).ok;
      if (isAncestor("HEAD", remoteRef)) {
        git(hubRoot, ["merge", "--quiet", "--ff-only", remoteRef]);
        return { ok: true, pending: 0 };
      }
      let salvage: string | undefined;
      if (!isAncestor(remoteRef, "HEAD")) {
        const rb = git(hubRoot, ["rebase", "--quiet", remoteRef]);
        if (!rb.ok) {
          git(hubRoot, ["rebase", "--abort"]);
          salvage = salvageMessage(salvagePending(hubRoot, remoteRef));
        }
      }
      const pending = pendingHubCommits(hubRoot);
      if (pending === 0) return { ok: true, pending: 0, ...(salvage ? { message: salvage } : {}) };
      const p = pushHub(hubRoot);
      if (p.ok) return { ok: true, pending: 0, ...(salvage ? { message: salvage } : {}) };
      const msg = `${pending} hub record(s) not shared yet: ${pushFailureMessage(classifyPushFailure(p.stderr), p.stderr)}`;
      return { ok: false, pending, message: salvage ? `${salvage} ${msg}` : msg };
    }
    const pending = pendingHubCommits(hubRoot);
    if (pending === 0) return { ok: true, pending: 0 };
    const p = pushHub(hubRoot);
    if (p.ok) return { ok: true, pending: 0 };
    return { ok: false, pending, message: `${pending} hub record(s) not shared yet: ${pushFailureMessage(classifyPushFailure(p.stderr), p.stderr)}` };
  });
}

export interface HubWriteResult {
  pushed: boolean;
  /** Records saved locally but not on origin yet. */
  pending: number;
  /** Set when something about the write needs telling (not shared yet, earlier records parked). */
  message?: string;
}

/* Activity squashing: consecutive activity pings from this process within
 * HUB_SQUASH_WINDOW_SECS (default 600) are folded into one hub commit, so
 * "editing", "committed", "editing" doesn't become three commits. Only
 * commits touching nothing but .hub/activity/ are squashed - task and plan
 * commits keep their history (get_task_history reads it). The replacement is
 * pushed with --force-with-lease pinned to our own previous commit, so it
 * can never overwrite a teammate's push; any failure falls back to a
 * normal commit. */
const lastActivityCommit = new Map<string, { sha: string; at: number; count: number; firstMessage: string }>();

function activityOnly(paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => p.split("\\").join("/").startsWith(".hub/activity/"));
}

function rememberActivityCommit(hubRoot: string, sha: string, paths: string[], message: string): void {
  if (!sha || !activityOnly(paths)) {
    lastActivityCommit.delete(hubRoot);
    return;
  }
  const prev = lastActivityCommit.get(hubRoot);
  if (prev && prev.sha === sha) return;
  lastActivityCommit.set(hubRoot, { sha, at: Date.now(), count: 1, firstMessage: message });
}

/** true = squashed and pushed; false = tried and rolled back (re-run the mutation); null = not applicable. */
function trySquashActivity(codeRoot: string, hubRoot: string, paths: string[], message: string, author?: string): boolean | null {
  const windowSecs = Number(process.env.HUB_SQUASH_WINDOW_SECS ?? 600);
  if (!(windowSecs > 0) || !activityOnly(paths)) return null;
  const prev = lastActivityCommit.get(hubRoot);
  if (!prev || Date.now() - prev.at > windowSecs * 1000) return null;
  const b = hubBranch();
  const head = git(hubRoot, ["rev-parse", "HEAD"]).stdout;
  const remote = git(hubRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`]).stdout;
  if (head !== prev.sha || remote !== prev.sha) return null;
  assertSingleLineField("commit message", message);
  assertHubWorktree(hubRoot);
  const add = git(hubRoot, ["add", "--", ...paths]);
  if (!add.ok) return null;
  const count = prev.count + 1;
  const combined = `${prev.firstMessage} (+${count - 1} more activity)`;
  git(hubRoot, ["reset", "--quiet", "--soft", "HEAD~1"]);
  const commit = git(hubRoot, ["commit", "--quiet", "--no-verify", ...(author ? [`--author=${author}`] : []), "-m", combined]);
  if (commit.ok) {
    const push = git(hubRoot, ["push", "--no-verify", "--quiet", `--force-with-lease=refs/heads/${b}:${prev.sha}`, "origin", `HEAD:refs/heads/${b}`], { timeout: 30_000 });
    if (push.ok) {
      const sha = git(hubRoot, ["rev-parse", "HEAD"]).stdout;
      git(hubRoot, ["update-ref", `refs/remotes/origin/${b}`, sha]);
      lastActivityCommit.set(hubRoot, { sha, at: Date.now(), count, firstMessage: prev.firstMessage });
      return true;
    }
  }
  git(hubRoot, ["reset", "--quiet", "--hard", prev.sha]);
  lastActivityCommit.delete(hubRoot);
  return false;
}

export interface HubMutation<T> {
  /** Writes files into the hub worktree and returns what to commit. Re-run on a conflict against fresh state; may throw. */
  (): { paths: string[]; message: string; body?: string; result: T };
}

function commitHub(hubRoot: string, paths: string[], message: string, body?: string, author?: string): string | null {
  assertSingleLineField("commit message", message);
  assertHubWorktree(hubRoot);
  const add = git(hubRoot, ["add", "--", ...paths]);
  if (!add.ok) throw new Error(`git add failed: ${add.stderr}`);
  const status = git(hubRoot, ["status", "--porcelain", "--", ...paths]);
  if (!status.stdout) return null;
  const args = ["commit", "--quiet", "--no-verify", "--only", ...(author ? [`--author=${author}`] : []), "-m", message];
  if (body) args.push("-m", body);
  args.push("--", ...paths);
  const commit = git(hubRoot, args);
  if (!commit.ok) throw new Error(`git commit failed: ${commit.stderr}`);
  return git(hubRoot, ["rev-parse", "HEAD"]).stdout;
}

/**
 * The one way hub state changes: sync, run the mutation, commit exactly
 * its files with --only --no-verify, push only the hub branch.
 *
 * On a rejected push: classify it. Only a non-fast-forward enters the
 * conflict protocol: fetch, rebase; if the rebase conflicts, abort, drop
 * just this commit (by SHA), park any earlier unshareable records under
 * refs/hub-pending/, and re-run the mutation against the fresh records -
 * which re-validates (a lost claim race throws HubConflict there). Any
 * other failure, or 3 failed rounds, keeps the commit locally and reports
 * it; the next read or write pushes it.
 */
/**
 * The git author for a hub commit made on behalf of `member`: the member's
 * name with the clone's email, so `git log hub` names who acted even when
 * an agent passes a memberName that differs from git user.name. Angle
 * brackets would break the "Name <email>" form, so they are dropped. No
 * author override without an email (git's own identity applies then).
 */
export function hubAuthor(codeRoot: string, member: string): string | undefined {
  const email = git(codeRoot, ["config", "user.email"]).stdout;
  const name = member.replace(/[<>]/g, "").trim();
  return email && name ? `${name} <${email.replace(/[<>]/g, "")}>` : undefined;
}

export function hubWrite<T>(codeRoot: string, hubRoot: string, mutate: HubMutation<T>): { result: T } & HubWriteResult;
export function hubWrite<T>(codeRoot: string, hubRoot: string, opts: { author?: string }, mutate: HubMutation<T>): { result: T } & HubWriteResult;
export function hubWrite<T>(codeRoot: string, hubRoot: string, a: HubMutation<T> | { author?: string }, b?: HubMutation<T>): { result: T } & HubWriteResult {
  const mutate = (typeof a === "function" ? a : b) as HubMutation<T>;
  const author = typeof a === "function" ? undefined : a.author ? hubAuthor(codeRoot, a.author) : undefined;
  assertHubWorktree(hubRoot);
  return withHubLock(codeRoot, () => {
    const notes: string[] = [];
    const pre = hubSync(codeRoot, hubRoot);
    if (pre.message && /were not applied/.test(pre.message)) notes.push(pre.message);
    let { paths, message, body, result } = mutate();
    if (paths.length && hasRemote(codeRoot)) {
      const squashed = trySquashActivity(codeRoot, hubRoot, paths, message, author);
      if (squashed) return { result, pushed: true, pending: 0, ...(notes.length ? { message: notes.join(" ") } : {}) };
      // A failed squash reset the worktree: write the records again.
      if (squashed === false) ({ paths, message, body, result } = mutate());
    }
    let sha = paths.length ? commitHub(hubRoot, paths, message, body, author) : null;
    if (!sha) return { result, pushed: false, pending: pendingHubCommits(hubRoot) };
    if (!hasRemote(codeRoot)) return { result, pushed: false, pending: 0 };
    rememberActivityCommit(hubRoot, sha, paths, message);

    const b = hubBranch();
    const remoteRef = `refs/remotes/origin/${b}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const push = pushHub(hubRoot);
      if (push.ok) {
        rememberActivityCommit(hubRoot, git(hubRoot, ["rev-parse", "HEAD"]).stdout, paths, message);
        return { result, pushed: true, pending: 0, ...(notes.length ? { message: notes.join(" ") } : {}) };
      }
      lastActivityCommit.delete(hubRoot);
      const kind = classifyPushFailure(push.stderr);
      if (kind !== "non_fast_forward") {
        const pending = pendingHubCommits(hubRoot);
        return { result, pushed: false, pending, message: `Saved locally, not shared yet (${pending} record(s) pending): ${pushFailureMessage(kind, push.stderr)} It will be pushed on your next teamhub read or write.` };
      }
      const f = fetchHub(codeRoot);
      if (!f.ok) break;
      const rb = git(hubRoot, ["rebase", "--quiet", remoteRef]);
      if (rb.ok) continue;
      git(hubRoot, ["rebase", "--abort"]);

      // Drop only our own commit (by SHA), carry earlier pending records
      // over where they still apply, then re-run the mutation against the
      // fresh records - it re-validates, and may throw HubConflict.
      if (git(hubRoot, ["rev-parse", "HEAD"]).stdout === sha) git(hubRoot, ["reset", "--quiet", "--hard", `${sha}~1`]);
      if (pendingHubCommits(hubRoot) > 0) {
        const rb2 = git(hubRoot, ["rebase", "--quiet", remoteRef]);
        if (!rb2.ok) {
          git(hubRoot, ["rebase", "--abort"]);
          const msg = salvageMessage(salvagePending(hubRoot, remoteRef));
          if (msg) notes.push(msg);
        }
      } else {
        git(hubRoot, ["reset", "--quiet", "--hard", remoteRef]);
      }
      ({ paths, message, body, result } = mutate());
      sha = paths.length ? commitHub(hubRoot, paths, message, body, author) : null;
      if (!sha) return { result, pushed: false, pending: pendingHubCommits(hubRoot), ...(notes.length ? { message: notes.join(" ") } : {}) };
    }
    const pending = pendingHubCommits(hubRoot);
    return {
      result,
      pushed: false,
      pending,
      message: [...notes, `Saved locally, not shared yet (${pending} record(s) pending): too much concurrent activity on origin. It will be pushed on your next teamhub read or write.`].join(" "),
    };
  });
}

/** Last author of a hub file on origin's hub branch (for conflict messages). */
export function lastAuthorOnOrigin(hubRoot: string, relPath: string): string {
  const r = git(hubRoot, ["log", "-1", "--format=%an", `refs/remotes/origin/${hubBranch()}`, "--", relPath]);
  return r.ok && r.stdout ? r.stdout : "a teammate";
}

/** `git rev-parse --verify <rev>`, or null. */
export function revParse(cwd: string, rev: string): string | null {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", rev]);
  return r.ok && r.stdout ? r.stdout : null;
}

/** Every file path under `prefix` at `ref` (recursive). */
export function lsTreeFiles(cwd: string, ref: string, prefix: string): string[] {
  const r = gitRaw(cwd, ["ls-tree", "-r", "-z", "--name-only", ref, "--", prefix]);
  return r.ok ? r.stdout.split("\0").filter(Boolean) : [];
}

/** File content at `ref`, or null when missing. */
export function showFile(cwd: string, ref: string, path: string): string | null {
  const r = gitRaw(cwd, ["show", `${ref}:${path}`]);
  return r.ok ? r.stdout : null;
}

/** Local branches and origin's branches, excluding the hub branch and origin/HEAD. */
export function listBranchRefs(codeRoot: string): { ref: string; name: string }[] {
  const b = hubBranch();
  const r = git(codeRoot, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]);
  if (!r.ok) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .filter((ref) => ref !== `refs/heads/${b}` && ref !== `refs/remotes/origin/${b}` && ref !== "refs/remotes/origin/HEAD")
    .map((ref) => ({ ref, name: ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "") }));
}

/* ------------------------------------------------------------------ *
 * Reading hub records without the worktree (hooks)                     *
 * ------------------------------------------------------------------ */

/**
 * Reads hub files straight from the hub branch ref (origin's copy when
 * fetched, else the local branch) with `git show`. Used by the pre-edit
 * hook path, which must never create or modify the worktree.
 */
/** The hub ref readers use: origin's copy when present, else the local branch. */
export function hubReadRef(codeRoot: string): string | null {
  const b = hubBranch();
  return refExists(codeRoot, `refs/remotes/origin/${b}`) ? `refs/remotes/origin/${b}` : refExists(codeRoot, `refs/heads/${b}`) ? `refs/heads/${b}` : null;
}

/**
 * Many blobs in one `git cat-file --batch` process instead of one
 * `git show` each (about 35 ms per spawn on Windows, which a pre-edit hook
 * reading every task can't afford). Returns null when the batch output is
 * unusable (git failed, or fewer objects parsed than requested) so callers
 * fall back to per-file reads. A missing object maps to null content.
 */
export function batchReadBlobs(codeRoot: string, specs: string[]): (string | null)[] | null {
  if (specs.length === 0) return [];
  if (process.env.TEAMHUB_TEST_BREAK_BATCH === "1") return null;
  const res = spawnSync("git", ["cat-file", "--batch"], { cwd: codeRoot, input: specs.join("\n") + "\n", maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout) return null;
  const buf: Buffer = res.stdout as Buffer;
  const out: (string | null)[] = [];
  let pos = 0;
  while (pos < buf.length && out.length < specs.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) return null;
    const header = buf.toString("utf8", pos, nl);
    pos = nl + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
      out.push(null);
      continue;
    }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) return null;
    const size = Number(m[2]);
    if (pos + size > buf.length) return null;
    out.push(m[1] === "blob" ? buf.toString("utf8", pos, pos + size) : null);
    pos += size + 1; // content is followed by a newline
  }
  return out.length === specs.length ? out : null;
}

export function readHubFilesFromRef(codeRoot: string, dirPrefix: string, atRef?: string): { path: string; content: string }[] {
  const ref = atRef ?? hubReadRef(codeRoot);
  if (!ref) return [];
  const ls = gitRaw(codeRoot, ["ls-tree", "-r", "-z", "--name-only", ref, "--", dirPrefix]);
  if (!ls.ok) return [];
  const paths = ls.stdout.split("\0").filter((p) => p && p.endsWith(".json"));
  const blobs = batchReadBlobs(codeRoot, paths.map((p) => `${ref}:${p}`));
  if (blobs) return paths.map((p, i) => ({ path: p, content: blobs[i] ?? "" }));
  return paths.map((p) => ({ path: p, content: gitRaw(codeRoot, ["show", `${ref}:${p}`]).stdout }));
}

/* ------------------------------------------------------------------ *
 * Throttled background fetch (pre-edit hooks)                          *
 * ------------------------------------------------------------------ */

function stampKey(codeRoot: string): string {
  return createHash("sha1").update(canonical(codeRoot)).digest("hex");
}

export function fetchStampPath(codeRoot: string): string {
  return join(tmpdir(), `.hub-fetch-stamp-${stampKey(codeRoot)}`);
}

export function fetchFailuresPath(codeRoot: string): string {
  return join(tmpdir(), `.hub-fetch-failures-${stampKey(codeRoot)}`);
}

export function consecutiveFetchFailures(codeRoot: string): number {
  try {
    return Number(readFileSync(fetchFailuresPath(codeRoot), "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Edit-time fetch: at most once per HUB_FETCH_THROTTLE_SECS (default 120),
 * stamped at start so parallel hooks don't pile up. The fetch runs in a
 * detached process that records success or failure itself; the hook waits
 * at most `waitMs` and never kills git (a killed fetch can leave lock
 * files behind on Windows).
 */
export async function throttledFetch(codeRoot: string, waitMs = 3000): Promise<"skipped" | "done" | "timeout" | "failed"> {
  if (!hasRemote(codeRoot)) return "skipped";
  const throttleSecs = Number(process.env.HUB_FETCH_THROTTLE_SECS ?? 120);
  const stamp = fetchStampPath(codeRoot);
  try {
    if (throttleSecs > 0 && Date.now() - statSync(stamp).mtimeMs < throttleSecs * 1000) return "skipped";
  } catch {
    /* no stamp yet */
  }
  try {
    mkdirSync(dirname(stamp), { recursive: true });
    writeFileSync(stamp, String(Date.now()));
  } catch {
    /* best effort */
  }
  const b = hubBranch();
  const specs = [...codeRefspecs(codeRoot), `+refs/heads/${b}:refs/remotes/origin/${b}`];
  const failures = fetchFailuresPath(codeRoot);
  // The child fetches code refs and the hub ref separately (a missing hub
  // branch must not fail the code fetch) and records the outcome.
  const script = `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [cwd, failures, ...specs] = process.argv.slice(1);
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
let ok = false;
for (const s of specs) ok = spawnSync("git", ["-C", cwd, "fetch", "--no-tags", "--quiet", "origin", s], { env }).status === 0 || ok;
if (ok) { try { fs.unlinkSync(failures); } catch {} }
else { let n = 0; try { n = Number(fs.readFileSync(failures, "utf8")) || 0; } catch {} fs.writeFileSync(failures, String(n + 1)); }
process.exit(ok ? 0 : 1);
`;
  // cwd outside the repo, so a long-running fetch never pins the repo folder.
  const child = spawn(process.execPath, ["-e", script, codeRoot, failures, ...specs], { cwd: tmpdir(), detached: true, stdio: "ignore", windowsHide: true });
  return await new Promise((resolveP) => {
    const timer = setTimeout(() => {
      child.unref();
      resolveP("timeout");
    }, waitMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolveP(code === 0 ? "done" : "failed");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolveP("failed");
    });
  });
}
