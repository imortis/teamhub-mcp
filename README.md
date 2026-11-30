# teamhub-mcp

Shared context for teams where everyone uses their own AI coding agent — Claude Code, Cursor, Antigravity, OpenCode, doesn't matter which — on the same repo.

[![npm version](https://img.shields.io/npm/v/teamhub-mcp.svg)](https://www.npmjs.com/package/teamhub-mcp)
[![license](https://img.shields.io/npm/l/teamhub-mcp.svg)](./LICENSE)

## Why this exists

If everyone on your team is running their own AI agent session, nobody's agent knows what a teammate already decided, what they're building right now, or why some file looks the way it does. People end up duplicating each other's work or quietly stepping on it, and eventually one person is doing everything by hand because the AI-assisted parallel work just doesn't hold together.

The normal fix is `git pull`, then tell your agent "look at this and build X" — which just moves the burden back onto a human, every single handoff. And it gets worse when teammates use different models: Claude, Gemini, and GPT will happily draw different conclusions from the same paragraph of context.

teamhub-mcp is git-native. No hosted backend, nothing to deploy, no account to make. It's a small MCP server that each person runs locally against their own clone (the CLI is called `teamhub`). State is just JSON files on a dedicated `hub` branch of your repo, and it moves around the same way your code does — over `git push` and `git fetch`. If you have access to the repo, you have access to the shared context. There's no separate workspace ID or token to hand out.

teamhub never commits to, stages on, merges into or pushes your code branch. It works in its own private checkout of the `hub` branch (inside `.git/`), so your working tree, index and `HEAD` are never touched, and teammates on different code branches all see the same plan.

## Getting started

```bash
cd your-repo
npx -y teamhub-mcp@2 init
npx -y teamhub-mcp@2 doctor
```

Then **restart your coding agent** — config changes don't get picked up mid-session, and this trips people up.

`init` looks at which coding agents are installed on your machine and writes each one's config: `.mcp.json` and `.claude/settings.json` hooks for Claude Code, `.agents/` for Antigravity, `.cursor/mcp.json` for Cursor, and `opencode.json` plus a context plugin for OpenCode. Pass `--agents claude,cursor` (or `--agents all`) to choose. It also copies the hook scripts. It skips anything that already exists unless you pass `--force`, and merges into existing config files rather than overwriting your other settings. Commit what it creates so teammates get the same setup when they clone.

`doctor` checks the whole chain and prints a fix for anything broken:
- git version and remote access;
- the hub branch;
- each agent's MCP config;
- hook registration;
- that the edit gate really denies an edit before `get_handoff_brief` (it runs the hook to check).

### No agent? Use the CLI

Teammates who aren't using an agent right now can still see and move tasks:

```bash
npx -y teamhub-mcp@2 status                      # in progress, up for grabs, recently done
npx -y teamhub-mcp@2 add "Fix login" --scope "src/auth/**"   # create a task (overlap warnings included)
npx -y teamhub-mcp@2 claim <taskId>
npx -y teamhub-mcp@2 release <taskId> --reason "blocked on design"   # give it back
npx -y teamhub-mcp@2 done <taskId> --built "what you built" --file src/x.ts --decision "chose X :: because Y"
npx -y teamhub-mcp@2 watch                       # live feed of claims and pushes touching your work
npx -y teamhub-mcp@2 changelog --since 3d
```

### Aware while you work (2.3)

Overlap used to be checked once, when a task was declared. Now:

- **The session brief lists `incoming`**: what teammates did since you last looked that touches your active work. That covers claims, takeovers and finished or abandoned tasks in your scope, plus commits to your files, including pushes to branches that haven't merged yet.
- **The edit hook names active tasks covering the file** you're about to change (`activeOverlaps`), before you overwrite someone's work in progress.
- **`teamhub watch`** prints the same events live, every 30 seconds (`--interval`, minimum 10).
- **Hotspots.** Files that most tasks touch (learned from finished tasks, or listed in `.teamhub/hotspots`, one glob per line, `!path` to exclude) get softer advice instead of conflict warnings: keep the edit small and push soon. Naming a hotspot file exactly in your scope still counts as a conflict.
- **Several agents, one person.** A task you claimed from another git worktree of the same clone counts as someone else's, so your parallel agents warn each other. `teamhub start <taskId>` creates that worktree and branch and claims the task from inside it. `teamhub finish <taskId>` cleans up; it refuses while work is uncommitted or unpushed.

### See it, then show it (2.4)

- `npx -y teamhub-mcp@2 demo`: a 30-second story in throwaway repos (overlap, refused claim, incoming, `why`), without touching yours.
- `npx -y teamhub-mcp@2 dashboard`: a local web page with the board, changes touching your work, hotspots, recent decisions and a "why" lookup. It's only reachable from your own computer.

After upgrading a repo set up with 2.2, run `npx -y teamhub-mcp@2 init --force` once. It rewrites only the `hooks/` scripts and merges hook entries into `.claude/settings.json`; nothing else is touched. Until then, older hook copies still show the new warning as a "teamhub notice (not a commit)" line. `teamhub doctor` tells you when your copies are older than the package.

And anyone can open the `hub` branch on GitHub: its `README.md` is a status board, regenerated on every task change, listing who's doing what, what's blocked and what just finished.

### If you use Antigravity

Antigravity doesn't read `.mcp.json` — that's a Claude Code convention. `init` writes `.agents/mcp_config.json` for it, but if your version doesn't pick that up, add this to `~/.gemini/config/mcp_config.json` yourself:

```json
{ "mcpServers": { "hub": { "command": "npx", "args": ["-y", "teamhub-mcp@2"] } } }
```

### A naming gotcha

The npm package is `teamhub-mcp`, and the command it installs is `teamhub` (`hub-server` still works as an alias). There's an unrelated package literally called `hub-server` on npm, so `npx -y hub-server` silently fetches the wrong thing. Always `npx -y teamhub-mcp@2 <command>`, or install it once with `npm i -g teamhub-mcp@2` and run `teamhub <command>`. Hooks look for `teamhub` first and never the old `hub-server` name, so a stale 1.x global install can't answer them.

If you're working on teamhub-mcp itself rather than using the published package:

```bash
npm install && npm run build && npm link
cd your-repo && teamhub init
```

## What you actually get

- **A living plan, not just a to-do list.** `requirements.md` and `design.md` live in `.hub/plan/` and get updated as the project evolves, so the big picture isn't stuck in one person's head or buried in a chat transcript somewhere.
- **Completion reports with a fixed shape, not a paragraph.** When someone finishes a task, they fill in what was built, the decisions they made and why, which files changed, known gaps, and what's next — as structured fields, not prose. The reason this matters more than it sounds: if your teammates are on different models, free text gets reinterpreted differently by whoever reads it next. A fixed shape doesn't have that problem.
- **File notes that check their own freshness.** Every note about a file is pinned to the commit it was written against. Read it later and it'll tell you `verified` (nothing's changed), `changed` (go re-read the file, don't trust this blindly), or `gone`. A note that's quietly out of date is worse than no note at all.
- **One call that gets you everything.** `get_handoff_brief` bundles the plan, open tasks, recent completions, and file history into a single response, and it's what gets auto-injected at session start. The point is that it's the same for everyone — nobody's agent has to decide on the fly how much digging is "enough."
- **Conflict detection that looks at real git history, not just declared tasks.** `declare_task` checks other declared tasks *and* actual recent commits touching the same files, so it catches a teammate who's mid-edit even if they never bothered to declare anything.
- **Dependencies, for the case file-overlap can't catch.** "Build `POST /api/auth`" and "wire the login form to it" touch completely different files, so nothing about overlapping scopes will ever flag that the second can't start until the first exists. Mark it with `dependsOn` and you get told at claim time — and the handoff brief shows which tasks are actually startable versus waiting on something.
- **Completions written from the real diff, not memory.** `get_diff_for_task` shows everything that changed since you claimed it, committed and uncommitted, so the completion report lists what you actually touched. In a long session it's easy to forget files you edited early, or to describe an approach you later reverted — and since the uncommitted-file check only inspects the paths you list, an incomplete list quietly defeats that check too.
- **It tells you which repo it's using, and you can change it by just saying so.** Every context response names the active repo, so if it picked the wrong one you'll see it straight away. Tell your agent to switch and it calls `set_repo` — by GitHub URL or folder path. Whoever's working on the same repo is on the same team; there's nothing else to set up, no accounts, no workspace IDs.

Handoffs here are sequential — one person finishes and pushes, the next person pulls and continues — not simultaneous editing, so a plain git-synced log is enough to keep everyone in sync. No CRDTs, no custom merge logic, and (after actually looking into it) no live messaging between agents either — more on that below.

## How the data is laid out

```
hub branch (browse it on GitHub like any branch)
  .hub/
    plan/requirements.md             the why/what
    plan/design.md                   the architecture/how
    tasks/<taskId>.json              one file per task
    activity/<ts>-<id>.json          one file per activity event
    notes/<file/path>/<ts>-<id>.json one file per file note, anchored to a commit
    migrated/<key>.json              which 1.x branches were imported
```

The branch is checked out privately at `.git/hub-worktree` and created on first use. Set `HUB_BRANCH` to use a different name (for example if a branch-protection rule matches every branch).

One file per record is the important decision here. Two people writing "at the same time" never touch the same file, so git can't produce a merge conflict from ordinary use. The real races are handled explicitly: when a push is rejected, teamhub fetches, rebases, and if two people changed the same task it re-runs the change against the newer record and re-checks the rules. So a lost claim race tells you who won, and a plan doc edited by two people tells you who edited it instead of overwriting them. Offline? Records are saved locally, the response says how many aren't shared yet (`pushNotice`), and they're pushed on your next read or write. A local record that can't be replayed is never thrown away: it's kept under `refs/hub-pending/`.

### Upgrading from 1.x

1.x kept `.hub/` on whatever code branch you had checked out. 2.0 imports it automatically: the first time it runs on a branch with a `.hub/` folder, it copies those records to the hub branch. When the same task differs, the newer one wins and the dropped variant is listed in the migration commit. A plan doc that differs is saved beside the hub copy. Your code branch isn't changed. For branches you don't have checked out, run `npx -y teamhub-mcp@2 migrate --all-branches`. Then everyone should re-run `npx -y teamhub-mcp@2 init --force` and restart their agent. If a teammate is still on 1.x, their records are imported and the brief carries a `legacyNotice` asking them to upgrade. Needs git 2.31 or newer.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `HUB_BRANCH` | `hub` | The branch that holds shared state. |
| `HUB_LEASE_HOURS` | `24` | A claim nobody has updated for this long (plus 15 minutes for clock skew) can be taken over with `claim_task`. Any status update, including `in_progress` → `in_progress`, renews it. |
| `HUB_SQUASH_WINDOW_SECS` | `600` | Activity pings from one session within this window share one hub commit. `0` disables. |
| `HUB_FETCH_THROTTLE_SECS` | `120` | Edit-time hooks fetch at most this often, in the background, waiting at most 3 seconds. So an edit-time warning can be up to this old. |
| `HUB_WATCH_SECS` | `30` | How often `teamhub watch` fetches (minimum 10). |
| `HUB_INCOMING` | on | `off` silences incoming events and the edit-time `activeOverlaps` warning. |
| `HUB_HOTSPOTS` | on | `off` turns hotspot detection off everywhere. |

Who "you" are: git config `teamhub.member` if set (`git config teamhub.member "Ana"`), else git `user.name`. The same name is used by the MCP server, the CLI and the hooks, and hub commits are authored as that member.

If your host builds a preview for every pushed branch (Vercel, Netlify), exclude the hub branch, or every teamhub write triggers a build.

## The tools

| Tool | What it does |
|---|---|
| `get_handoff_brief` | Call this when you're picking up someone else's work. Bundles the plan, open tasks, recent completions, and file history in one shot. Can filter by `scope`. |
| `get_context` | The lightweight version — just tasks and recent activity. |
| `get_plan` / `update_plan` | Read or replace `requirements.md` / `design.md`. |
| `declare_task` | Propose a task with a scope (paths, directories or globs like `src/auth/**`). Comes back with any declared tasks that overlap, tasks whose JS/TS files import (or are imported by) yours (`importLinked`), plus real git commits touching the same files in the last 10 minutes from anyone else. Takes an optional `dependsOn` list of task IDs. Leaves the task unclaimed on purpose — call `claim_task` if you're the one building it. |
| `claim_task` | Claim an unclaimed task, or your own. A claim whose owner has gone quiet past the lease (`HUB_LEASE_HOURS`) can be taken over; the old owner is told who took it. Tells you about recent activity on those files and any dependencies that aren't finished yet. |
| `get_diff_for_task` | What actually changed since you claimed the task, committed and uncommitted. Call this before writing a completion. |
| `set_repo` | Point this session at a different repo, by GitHub URL or local path. Use it when you switch projects, or when the repo it picked isn't the one you meant. `reset: true` goes back to automatic detection. |
| `update_task_status` | Move a task forward. Only the task's owner can change a claimed task. Marking it `done` needs a structured completion with the files changed (or `noFileChanges: true` for work that touched no files), not a one-liner. Marking it `abandoned` needs a reason — that way a half-finished task doesn't just look stuck forever, and it becomes claimable again. A done task is final, apart from its owner correcting the report. |
| `log_activity` | "Here's what I'm doing right now." Use `kind: "pivoted"` if you're changing approach mid-task without abandoning it. |
| `record_file_note` | Leave a note on a file you just finished touching. |
| `get_file_history` | Read a file's notes, each one tagged with whether it's still trustworthy. |
| `check_file_before_edit` | A fast check on one file before you touch it — cheaper than the full handoff brief, useful in a long session where your original context might be stale. This is what backs the Claude Code enforcement gate. |
| `explain_line` | Why does this code look like this? For a line (or a whole file), the commit behind it and the task that produced it, with that task's decisions and reasons. Same as `teamhub why <file>:<line>`. |
| `search_decisions` | Search what teammates already decided and why: every completion decision and file note. Every word in the query must match. Call it before re-deciding a question that may already be settled. |
| `get_task_history` | The full status history of a task. `.hub/tasks/<id>.json` gets overwritten in place on every change, so without this the todo → claimed → done sequence isn't visible even though git already has it. |

To see what got finished recently without an agent, run `npx -y teamhub-mcp changelog --since 3d` (also `12h`, `2w`, or a date like `2026-11-01`; add `--json` for machines). It groups completed tasks with what was built, the decisions and the files.

No login, no auth tool. Every tool takes an optional `memberName`, and if you don't pass one it just uses `git config user.name`.

There are also two MCP prompts — `start_work` and `finish_task` — for when you want to force the right sequence yourself instead of hoping the model calls the tools unprompted (in Claude Code these show up as `/mcp__hub-server__start_work` etc). `start_work` loads the live handoff brief and states the order to work in; `finish_task` pulls the real diff for a task and walks through closing it out properly. Every tool result also carries a `nextStep` field computed from the actual state that came back — a real task ID to claim, a real warning to act on — because a model reads a tool's description once, when deciding what to call, but reads the result in the middle of the work, which is the moment that actually decides whether it keeps following the sequence.

## Intent memory: why the code looks like this

Every finished task records its decisions and reasons. 2.2 connects those records back to the code:

- **`teamhub why src/net.ts:12`** (or the `explain_line` tool) runs `git blame`, finds the commit, and shows the task behind it with its decisions. Commits are linked by a `Teamhub-Task: <id>` trailer. `init` installs a commit-msg hook that adds it when you have exactly one claimed task, and agents are told to add it. The trailer survives GitHub squash merges. Older commits without one are matched by author, files and dates, and labelled `heuristic`.
- **`search_decisions`** finds what was already decided before someone decides it again.
- **`teamhub changelog --since 3d`** groups what got finished.
- **Import-aware conflicts.** `declare_task` reports tasks whose JS/TS files import yours, or are imported by yours, even when no file overlaps. It follows relative imports and `tsconfig`/`jsconfig` `paths`. Re-export chains, bundler-only aliases and package `exports` maps aren't followed.
- **Interface contracts.** Declare a task with `interfaceFiles: ["src/api/types.ts"]`. If someone else's work later changes those files while a task that depends on yours is still active, `get_diff_for_task` and `done` warn them (`contractWarnings`). It only looks at their own commits, not teammates' work merged in along the way. It warns and never blocks.

### GitHub

- **`teamhub import-issues [--label bug] [--assignee me] [--limit 100]`** turns open issues into tasks (`gh<number>`). Only the title and URL are stored, never the body, because issue text can carry instructions aimed at your agents. The brief marks imported tasks as external data. By default only issues from the repo's owners, members and collaborators are imported; add `--any-author` to include others. When an issue closes, its unclaimed task is abandoned automatically and a claimed one's owner is warned.
- **`teamhub pr-comment <taskId>`** posts a finished task's completion (what was built, the decisions, the files) on the branch's open pull request. Add `--dry-run` to preview it.
- Auth comes from `gh auth login` if you have it, else `GITHUB_TOKEN`. The token is never written anywhere.

### Claude Code plugin

Instead of committing hook files to every repo, install the plugin once:

```
/plugin marketplace add imortis/teamhub-mcp
/plugin install teamhub@teamhub
```

It bundles the MCP server, the session-start context hook, the edit gate, and the **Stop hook**. The Stop hook catches an agent about to stop while it still owns a task with changes since the claim. Once per task per session, it asks the agent to run `get_diff_for_task` and close the task, and includes a draft completion prefilled from the diff. `init` registers the same Stop hook for repo-level setups. Set `HUB_STOP_NUDGE=off` to silence it.

### Agents without hooks (Codex CLI and others)

`teamhub agents-md` keeps a managed block in `AGENTS.md` explaining how to use teamhub, with a snapshot of the board. Run `teamhub agents-md --check` in CI to catch a stale block. `init --agents codex` writes it and prints the `~/.codex/config.toml` entry.

## Where it actually works today

Hooks are plain Node scripts (`.mjs`), not bash — Node's already a hard requirement, so this avoids needing Git Bash or WSL on Windows. This wasn't just a style choice: npm installs `hub-server` as a `.cmd` file on Windows, which Node can't run directly without a shell, and getting that right (safely, without the argument-injection issues that come with shelling out carelessly) took some real work.

**Claude Code** is the one I've actually verified end to end. The `SessionStart` hook really does get its output into the model's context — I checked by putting a made-up string in the hook and asking a fresh session if it saw anything unusual, and it reported the string back. The `PreToolUse` enforcement gate works too: I ran a real `claude -p` session, watched it get denied on a raw edit, watched it correctly call `get_handoff_brief` to clear the gate, then watched the edit go through. It's not bulletproof — a blocked model can still route around it through Bash instead of Edit, and it can only catch built-in tool calls, not MCP calls directly, so the gate works by having the MCP server itself leave a marker the hook can check. It also only enforces checking in *before* you edit, not recording what you did *afterward* — there's no equally clean hook for that yet.

**Antigravity** gets context injected via its `PreInvocation` hook, which fires before every model call and is the only one of its hooks that can actually put text in front of the model — I checked, and `PostToolUse` there is documented to return nothing usable. On the first model call of a conversation it injects the full handoff brief; on later calls, if nothing in this repo's coordination tools has been touched in the last hour, it injects a one-line correction telling the model to go call `get_handoff_brief`, throttled to once every 5 minutes so it doesn't nag before every single turn. There's also a `PreToolUse` hook that fires before an edit and, deliberately, stays completely silent unless a teammate has committed to that *exact* file in the last 15 minutes — at which point it returns `ask` rather than `deny`, since a person is right there and this is a judgement call, not a rule violation. Both are covered by an automated test suite that drives the real hook scripts and a real throwaway git repo end to end, but I don't have a live Antigravity install to confirm against, and there's an open upstream report (cmux #5358) of Antigravity rejecting `PreToolUse` responses outright — which is exactly why that hook is built to fail toward silence, not toward blocking, and can be turned off entirely with `HUB_GATE=off` if it misbehaves for you.

**Cursor** and **OpenCode** have hooks written for them but I haven't tested either against a real install. **Codex CLI** has nothing yet — there's no session-start hook to attach to upstream, so it'd need a different approach (wrapping the binary) that isn't built.

## How it figures out which repo you mean

This is asked once per session and then cached for the rest of that process:

1. If you set `HUB_REPO_PATH`, that wins, full stop.
2. Otherwise it asks you directly — "which GitHub repo are you working on?" — through MCP's elicitation feature, and then works out your local clone from the answer: checking if the auto-detected folder's git remote matches, checking a cache of past answers on this machine, doing a quick scan of `~`, `~/Desktop`, and `~/Documents` for a matching clone, or just asking where you put it.
3. If the client doesn't support elicitation, or you don't answer, it falls back to MCP's `roots` protocol and then plain `process.cwd()`.

I built a test client that supports elicitation to confirm this actually works, including launching from a totally unrelated folder and having it find the right clone anyway. Claude Code itself doesn't trigger the prompt as of writing — I tested with `claude -p` and no prompt showed up, so it just falls through to the cwd-based fallback, which still works fine. Whether Antigravity supports elicitation, I don't know yet.

**So in practice you probably won't be asked, and usually won't need to be.** Every context response carries an `activeRepo` field naming the repo in use, so a wrong one shows up immediately instead of being silently wrong. If it isn't what you meant, just tell your agent to switch — it calls `set_repo`, which works on every harness because it's an ordinary tool call rather than a protocol feature the client has to support. Setting a repo by local path also teaches it that URL-to-folder mapping, so asking for the same repo by URL later works even when the clone lives somewhere the folder scan would never look.

That override lasts for the session and isn't saved machine-wide, on purpose: if it were global, having two projects open in two windows would mean one silently hijacking the other.

One thing to be aware of: if you've got more than one local clone of the same repo, it'll pick whichever one it finds first, which might not be the one you meant. Normal one-clone-per-person setups are unaffected.

The reason there's a fallback chain at all is that some harnesses — Antigravity is the one I ran into — launch a globally registered MCP server from their own install folder instead of your actual project. That's a known issue on their end (there are open GitHub issues about it), not something specific to this tool.

## Why structured data instead of just more context

The obvious fix for "my teammate's agent doesn't know what happened" is to hand it more text — a longer summary, more files. That doesn't really solve it, for two reasons:

Different models read the same prose differently. Claude, Gemini, and GPT can draw genuinely different conclusions from the same free-text explanation. A fixed set of fields doesn't have that problem — the shape stays the same no matter which model wrote it or which one is reading it.

And a summary that's gone stale is worse than no summary, because it looks trustworthy while being wrong. Pinning every note to the commit it was written against, and checking that on every read, means you're told explicitly when something's moved on instead of quietly building on outdated information.

## Why there's no live messaging between agents

I looked into this seriously before deciding against it. There's a study measuring exactly this tradeoff that found adding messaging channels *increases* overhead for sequential handoffs like this one — one person finishes, another continues later — because the files already carry the coordination; messaging mainly helps when work is genuinely simultaneous. Every option I found for doing this without standing up a hosted service either broke the "no server to run" idea or had already been tried and dropped by similar tools for good reasons (auto-committing on every file save floods a shared branch with half-finished code, for instance).

## Things that aren't done yet, or don't work perfectly

- Conflict detection on `declare_task` matches paths, directories, globs and JS/TS imports. It still won't catch two people building the same feature under different names. (Dependencies between tasks are handled separately, via `dependsOn`.)
- Dependencies are a warning at claim time, not a hard block. If you want to start something that isn't ready yet, nothing stops you — you're just told.
- Activity pings from one session within 10 minutes are folded into one `hub:` commit (`HUB_SQUASH_WINDOW_SECS`, `0` turns it off). Task and plan changes always keep their own commits, because task history is read from them.
- If there's no git remote (a solo project, or just testing), everything still works — it just skips the sync step.
- Cursor and OpenCode hooks exist but haven't been tested against real installs. Antigravity's hooks are built and covered by automated tests, but not yet confirmed against a live Antigravity install.
- I'm maintaining this alone, and it depends on hook/MCP APIs from several companies that are all still changing quickly. Expect some breakage as those move.

## What's next

- Live Codex CLI hooks, if upstream adds them (today: the AGENTS.md block).
- Turning the scope-overlap warning into an actual block, with a way to negotiate instead of just flagging it.
- The `PreToolUse` gate for Cursor, once I can confirm it actually works there.
- Confirming the Antigravity hooks against a real install, not just the test suite.
- Import-aware conflicts for more languages than JS/TS.
- Role-based visibility and multi-repo setups.

## Contributing

Issues and PRs are welcome, especially reports of what happens when you try this on a harness I haven't verified yet (Cursor, OpenCode, Antigravity's gate). Right now, an honest "I tried it and here's what broke" is more useful than a feature request.

## License

MIT — see [LICENSE](./LICENSE).
