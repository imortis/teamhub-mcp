# Changelog

## 2.4.0

Agent swarms, a dashboard, and a 30-second demo.

- **`teamhub start <taskId>`** gives the task its own git worktree and branch (`th/<id>-<slug>`), then claims it from inside that worktree, so its `baseCommit` is the branch's base and your other agents treat it as someone else's work. Running it again reuses the same worktree.
- **`teamhub finish <taskId>`** removes the worktree and keeps the branch.
  - It refuses while files are uncommitted, while the branch has commits that exist on no remote, or when run from inside that worktree; `--force` overrides the first two.
- **`teamhub dashboard`** opens a local web page when run in a terminal. Piped output and `--json` are unchanged; `--text` forces the old text board. The page shows:
  - changes touching your work, in progress, up for grabs, hotspots, recently done and recent decisions;
  - a "why" lookup for any file and line.

  How it's locked down:
  - it listens on 127.0.0.1 only, behind a random token, and checks the Host header;
  - the page is read-only, under a strict CSP, and inserts all data as text;
  - it re-fetches every 30 s and shows an offline banner when it can't.
- **`teamhub demo`** runs a narrated story in throwaway repos: an import-linked overlap, a refused claim, incoming events and `why`. Nothing is left behind unless you pass `--keep`.
- Running `teamhub` with no command in a terminal prints a welcome instead of silently waiting as an MCP server (`TEAMHUB_FORCE_SERVER=1` to run it anyway).
- Incoming events also count tasks linked to your work by JS/TS imports, not only by overlapping paths.
- Hooks use `teamhub.member` and the worktree a task was claimed from, so the commit-msg trailer and the Stop hook follow the same "mine" rule as the server. The commit-msg hook also works in a worktree whose branch predates the committed `hooks/`.

## 2.3.0

Aware while you work, and easier for people without an agent.

- **Incoming awareness.** `get_handoff_brief` returns `incoming`: teammates' claims, takeovers, finished and abandoned tasks in your scope, plus commits to your files, since you last looked.
  - Task events come from diffing the hub's task records, so 2.2 teammates' changes show too.
  - Commit events track each remote branch, so pushes made after a commit was authored still appear. The brief fetches every branch, so unmerged work is visible. A newly seen branch reports at most 20 commits.
- **`teamhub watch`.** A live feed of the same events, every 30 s (`HUB_WATCH_SECS`).
- **Edit-time overlap.** `check_file_before_edit` and the edit hook return `activeOverlaps`: active tasks by others covering the file. Hooks print a ready-made `display` text. Hook copies from 2.2 see it as a labelled "teamhub notice (not a commit)".
- **Hotspots.** Learned (in 3 of the latest 50 finished tasks) or declared in `.teamhub/hotspots`, with `!negation`.
  - `declare_task` reports overlaps that only meet on hotspots, through directories or globs, in a new `hotspots` list instead of `conflicts`.
  - Naming the file exactly stays a conflict.
- **Identity.**
  - git config `teamhub.member` is used by the MCP server, CLI and hooks alike.
  - Hub commits, including squashed activity commits, are authored as the acting member.
  - A task claimed from another worktree of the same clone counts as someone else's, so one person's parallel agents warn each other. Claims made before 2.3 count as yours everywhere.
- **`teamhub add` and `teamhub release`** for people without an agent. Usage errors exit 2; refused actions exit 1.
- **Doctor** flags hook copies older than the package, and shows the effective member, switched-off features and incoming cursors.
- **Off switches:** `HUB_INCOMING=off`, `HUB_HOTSPOTS=off`.
- **Faster hub reads.** All records come through one `git cat-file --batch` process.
- **Internal.** The CLI is split into `src/cli/*` modules.
- **Fix.** The hourly closed-issue sync at session start never ran: its file pattern had lost its backslashes.

## 2.2.0

Smarter coordination, reach, and intent memory.

- **`teamhub why <file>[:line]` and the `explain_line` tool.** Intent blame: the commit behind a line and the task that produced it, with its decisions. The link is a `Teamhub-Task` trailer, found even inside squash-merge bodies. Commits without one get an author-checked heuristic (owner or former owner, the commit's own files, and within 14 days of done), labelled as such. The command also handles renames, several matches, abandoned tasks (`--include-abandoned`), uncommitted lines and whole-file mode.
- **Commit-msg hook** (installed by `init`) adds `Teamhub-Task: <id>` when you have exactly one claimed task. It is never added on hub commits, never replaces your own hook, and leaves `core.hooksPath` (husky) setups alone, printing the line to add instead.
- **Glob scopes.** `src/auth/**`, directories and `{a,b}` patterns match in conflict detection and in the brief's scope filter.
- **Import-aware conflicts** in `declare_task` (`importLinked`). JS/TS imports are followed in both directions at depth 1, through relative specifiers and `tsconfig`/`jsconfig` `paths`. The JSONC reader understands strings, and one relative `extends` is followed. The check stops at a 500 ms budget.
- **Interface contract checks.** `declare_task` takes `interfaceFiles`. `get_diff_for_task` and `done` return `contractWarnings` when your own work changes another task's interface while an active task depends on it.
- **`teamhub import-issues`.** GitHub issues become `gh<N>` tasks, storing only the title and URL, from collaborators by default. Two people importing at once produce one task per issue. Fetching completes before anything is written, and a rate limit writes nothing. Closed issues abandon unclaimed tasks and warn the owners of claimed ones. There is one commit per run.
- **`teamhub pr-comment <taskId>`** posts a task's completion on its pull request. Auth: `gh`, then `GITHUB_TOKEN`, never stored.
- **Claude Code Stop hook.** When an agent still owns a task with changes, it gets one nudge per session to close the task properly, with a draft completion built from the diff.
- **Claude Code plugin** (`.claude-plugin/`): the MCP server and all hooks in one install.
- **`teamhub agents-md [--check]`.** A managed AGENTS.md block for agents without hooks. `init --agents codex` writes it.

## 2.1.0

Setup and visibility.

- **`teamhub doctor`** checks git, the remote, the hub branch, each agent's MCP config, hook registration, and that the edit gate actually denies an edit before `get_handoff_brief`. Every failure comes with its fix. Exits 1 on a real problem, so it can run in CI.
- **Smarter `init`** detects installed agents (Claude Code, Antigravity, Cursor, OpenCode) and writes each one's config, merging into existing files. `--agents` to choose, `--agents all` for everything.
- **`teamhub` command**, with `hub-server` kept as an alias. Hooks call `teamhub` (then `npx teamhub-mcp@2`), never the old name, so a stale global 1.x install can't run the old code path.
- **Status board**: `README.md` on the hub branch, regenerated on every task change. It never causes merge conflicts.
- **Human CLI**: `teamhub status`, `teamhub claim <id>`, `teamhub done <id> --built ... (--file ... | --no-files) [--decision "x :: why"]`, plus `--version` and `help`.
- **Less commit noise**: consecutive activity pings from one session within `HUB_SQUASH_WINDOW_SECS` (default 600) are folded into one commit, pushed with a lease on our own previous commit so a teammate's push is never overwritten. Task and plan commits are never squashed.

## 2.0.0

Shared state moves to a dedicated `hub` branch. teamhub no longer commits to, stages on, merges into or pushes your code branch.

- **Hub branch storage.** Records live on an orphan `hub` branch (`HUB_BRANCH` to rename), checked out privately at `.git/hub-worktree`. Teammates on different code branches see the same plan. The branch is browsable on GitHub.
- **Automatic migration from 1.x.** A branch's `.hub/` is imported the first time 2.0 runs on it. Newer task variants win and dropped ones are listed in the migration commit; a differing plan doc is kept as `<doc>.from-<branch>.md`. Code branches are never changed. `hub-server migrate --all-branches` covers branches you don't have checked out.
- **Safe concurrent writes.** A cross-process lock around every hub change. Commits use `--only --no-verify`, so your repo's git hooks don't run against hub commits, and only the hub branch is pushed. A rejected push is classified; a non-fast-forward is rebased, and on a real conflict the change is re-run against the newer record (a lost claim race names the winner, a plan doc edited by two people names who). Offline writes are kept locally and pushed on the next read or write; a record that can't be replayed is kept under `refs/hub-pending/`.
- **Claim leases.** A claim untouched for `HUB_LEASE_HOURS` (default 24, plus 15 minutes for clock skew) can be taken over with `claim_task`. The base commit resets, and the former owner gets a specific message. The handoff brief marks expired claims (`leaseExpired`).
- **Faster, quieter edit hooks.** `check-file` fetches at most every `HUB_FETCH_THROTTLE_SECS` (default 120) in a background process, waits at most 3 s, and reads notes from the hub branch ref without touching the worktree. Repeated fetch failures are reported in the brief.
- **Sturdier reads.** One corrupt record is skipped and named instead of failing every read. Activity reads parse only the newest files. Anchor checks are batched per commit (50 notes: 1.8 s to 0.18 s). Renames and paths with spaces parse exactly in `get_diff_for_task`.
- **Guard rails.** Hub writes refuse to run anywhere but the hub worktree. Needs git 2.31+. The MCP handshake reports the real package version.
- `init` pins `teamhub-mcp@2`. Re-run `npx -y teamhub-mcp@2 init --force` after upgrading so hooks and config pick up the change.
- CI runs the suite on Windows, macOS and Linux.

If your host builds previews for every branch (Vercel, Netlify), exclude the hub branch.

## 1.6.0

- `search_decisions` MCP tool: search completion decisions and file notes (every word must match, ranked by match strength then recency).
- `hub-server changelog --since <12h|3d|2w|YYYY-MM-DD> [--json]`: completed tasks grouped with what was built, decisions and files.

## 1.5.2

- Hub commits contain only hub files (`git commit --only`); your staged work stays staged.
- Hub writes no longer push your unpushed commits; the record is held locally with a `pushNotice`.
- The "is this file pushed?" check is correct on branches that were never pushed.
- Task rules are enforced: owner-only changes, claim before work, `done` needs a real completion (or `noFileChanges: true`), `abandoned` needs a reason, done is final.
- Warns when the remote already has a 2.0 `hub` branch.
