// GitHub access for import-issues and pr-comment. Auth comes from an
// authenticated `gh` CLI (`gh auth token`), else the GITHUB_TOKEN
// environment variable. The token is held in memory for the call and never
// written to disk or into the hub.

import { spawnSync } from "node:child_process";

export interface GithubRepo {
  owner: string;
  repo: string;
}

/** owner/repo from a github.com remote URL (https, ssh, git@), or null. */
export function parseGithubRemote(url: string | null): GithubRepo | null {
  if (!url) return null;
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

export type GhRunner = () => { ok: boolean; token: string };

const defaultGh: GhRunner = () => {
  const r = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { encoding: "utf8", timeout: 10_000, shell: process.platform === "win32" });
  return { ok: r.status === 0 && !!r.stdout?.trim(), token: (r.stdout ?? "").trim() };
};

/** gh first, then GITHUB_TOKEN. Returns where the token came from, never logs it. */
export function resolveGithubAuth(env: NodeJS.ProcessEnv = process.env, gh: GhRunner = defaultGh): { token: string; source: "gh" | "GITHUB_TOKEN" } {
  try {
    const g = gh();
    if (g.ok) return { token: g.token, source: "gh" };
  } catch {
    /* gh not installed */
  }
  if (env.GITHUB_TOKEN) return { token: env.GITHUB_TOKEN, source: "GITHUB_TOKEN" };
  throw new Error("No GitHub credentials: log in with `gh auth login`, or set GITHUB_TOKEN (needs read access to issues; pr-comment also needs write).");
}

export type Fetcher = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<any> }>;

export class RateLimited extends Error {}

export class GithubClient {
  constructor(
    private repo: GithubRepo,
    private token: string,
    private fetcher: Fetcher = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }) as any
  ) {}

  private async call(path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
    const res = await this.fetcher(`https://api.github.com${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "teamhub-mcp",
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      const reset = res.headers.get("x-ratelimit-reset") ?? res.headers.get("retry-after");
      if (remaining === "0" || res.status === 429) {
        const when = reset ? (/^\d{9,}$/.test(reset) ? new Date(Number(reset) * 1000).toISOString() : `${reset}s`) : "later";
        throw new RateLimited(when);
      }
    }
    if (res.status === 401) throw new Error("GitHub rejected the credentials (401). Re-run `gh auth login` or check GITHUB_TOKEN.");
    if (res.status === 404) throw new Error(`GitHub returned 404 for ${path} - check the repo exists and the token can see it.`);
    if (res.status >= 400) {
      let msg = "";
      try {
        msg = (await res.json())?.message ?? "";
      } catch {
        /* no body */
      }
      throw new Error(`GitHub API ${res.status} on ${path}: ${msg}`);
    }
    return res.json();
  }

  /** Open issues (pull requests skipped), page by page until `limit`. */
  async openIssues(opts: { label?: string; assignee?: string; limit: number }): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; out.length < opts.limit; page++) {
      const q = new URLSearchParams({ state: "open", per_page: String(Math.min(100, opts.limit)), page: String(page) });
      if (opts.label) q.set("labels", opts.label);
      if (opts.assignee) q.set("assignee", opts.assignee);
      let items: any[];
      try {
        items = await this.call(`/repos/${this.repo.owner}/${this.repo.repo}/issues?${q}`);
      } catch (e) {
        if (e instanceof RateLimited) throw new Error(`rate limited after ${out.length} issues, retry after ${e.message}. Nothing was written.`);
        throw e;
      }
      if (!Array.isArray(items) || items.length === 0) break;
      for (const it of items) if (!it.pull_request && out.length < opts.limit) out.push(it);
      if (items.length < Math.min(100, opts.limit)) break;
    }
    return out;
  }

  async issueState(n: number): Promise<"open" | "closed"> {
    const it = await this.call(`/repos/${this.repo.owner}/${this.repo.repo}/issues/${n}`);
    return it.state === "closed" ? "closed" : "open";
  }

  async openPrForBranch(branch: string): Promise<number | null> {
    const q = new URLSearchParams({ state: "open", head: `${this.repo.owner}:${branch}` });
    const prs = await this.call(`/repos/${this.repo.owner}/${this.repo.repo}/pulls?${q}`);
    return Array.isArray(prs) && prs[0] ? Number(prs[0].number) : null;
  }

  async comment(issueOrPr: number, body: string): Promise<string> {
    const r = await this.call(`/repos/${this.repo.owner}/${this.repo.repo}/issues/${issueOrPr}/comments`, { method: "POST", body: { body } });
    return String(r.html_url ?? "");
  }
}

const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function trustedAuthor(issue: any): boolean {
  return TRUSTED.has(String(issue?.author_association ?? ""));
}

/**
 * Repo file paths mentioned in an issue body, used only to suggest a scope.
 * The body itself is never stored: imported issue text could carry
 * instructions aimed at teammates' agents.
 */
export function pathsFromBody(body: string | null | undefined, tracked: Set<string>): string[] {
  if (!body) return [];
  const found = new Set<string>();
  for (const m of body.matchAll(/[`'"(\s]?((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,8})(?::\d+)?/g)) {
    const p = m[1].replace(/^\.\//, "");
    if (tracked.has(p)) found.add(p);
  }
  return [...found].slice(0, 20);
}
