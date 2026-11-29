# Changelog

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
