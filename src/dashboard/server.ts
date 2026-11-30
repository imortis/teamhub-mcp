// Local web dashboard (F3): `teamhub dashboard` in a terminal.
//
// Safety (D15):
//   - binds 127.0.0.1 only; random 128-bit token as the first path segment
//   - Host must be 127.0.0.1:<port> or localhost:<port> (DNS rebinding)
//   - read-only GET routes; every response carries a strict CSP with a
//     per-response nonce and nosniff; the page builds DOM with textContent
//     only, because task titles can come from GitHub issues (external data)
// Freshness (D10, D14): fetches hub + every branch every 30 s; the page
// polls /api/state every 15 s and shows "offline since" when fetches fail.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { allBranchRefspecs, findRepoRoot, getMemberName, gitConfig, readHubFilesFromRef, refreshCodeRefs, trackedFiles } from "../git/repo.js";
import { loadHotspots } from "../hotspots.js";
import { incoming } from "../incoming.js";
import { explainLine } from "../mcp/tools.js";
import { ACTIVE_STATUSES, normalizeTask } from "../store/tasks.js";
import type { Task } from "../types.js";
import { PAGE } from "./page.js";

export interface Dashboard {
  url: string;
  port: number;
  close(): Promise<void>;
}

function tasksFromRef(code: string): Task[] {
  return readHubFilesFromRef(code, ".hub/tasks/")
    .map((f) => {
      try {
        return normalizeTask(JSON.parse(f.content));
      } catch {
        return null;
      }
    })
    .filter((t): t is Task => t !== null);
}

export function dashboardState(code: string, fetchInfo: { fetchedAt: string | null; offlineSince: string | null }) {
  const tasks = tasksFromRef(code);
  const member = getMemberName(code);
  const hot = loadHotspots(code, tasks);
  const inc = incoming(code, { reader: "brief", member, myEmail: gitConfig(code, "user.email"), advance: false, tasks, hot, tracked: () => trackedFiles(code) });
  const brief = (t: Task) => ({ id: t.id, title: t.title, owner: t.owner, status: t.status, scope: t.scope, updatedAt: t.updatedAt, external: t.source === "external" });
  const done = tasks.filter((t) => t.status === "done").sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    repo: code,
    member,
    inProgress: tasks.filter((t) => ACTIVE_STATUSES.includes(t.status) && t.owner).map(brief),
    upForGrabs: tasks.filter((t) => t.status === "todo" && !t.owner).map(brief),
    recentlyDone: done.slice(0, 10).map((t) => ({ ...brief(t), whatWasBuilt: t.completion?.whatWasBuilt ?? "", files: (t.completion?.filesChanged ?? []).map((f) => f.path) })),
    recentDecisions: done
      .flatMap((t) => (t.completion?.decisions ?? []).map((d) => ({ taskId: t.id, title: t.title, decision: d.decision, why: d.why })))
      .slice(0, 15),
    incoming: inc.events,
    hotspots: hot.list,
    fetchedAt: fetchInfo.fetchedAt,
    offlineSince: fetchInfo.offlineSince,
  };
}

function send(res: ServerResponse, status: number, type: string, body: string, nonce?: string): void {
  const n = nonce ?? randomBytes(16).toString("base64");
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${n}'; style-src 'nonce-${n}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export async function startDashboard(cwd: string, opts: { port?: number; fetchEverySecs?: number } = {}): Promise<Dashboard> {
  const code = findRepoRoot(cwd);
  const token = randomBytes(16).toString("hex");
  const info = { fetchedAt: null as string | null, offlineSince: null as string | null };
  const fetchNow = () => {
    const r = refreshCodeRefs(code, 20_000, allBranchRefspecs());
    if (r.ok) {
      info.fetchedAt = new Date().toISOString();
      info.offlineSince = null;
    } else if (!info.offlineSince) info.offlineSince = new Date().toISOString();
  };
  fetchNow();
  const timer = setInterval(fetchNow, Math.max(10, opts.fetchEverySecs ?? 30) * 1000);
  timer.unref();

  let port = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 404, "text/plain; charset=utf-8", "not found");
    if (req.method !== "GET") return send(res, 405, "text/plain; charset=utf-8", "read-only");
    const url = new URL(req.url ?? "/", `http://${host}`);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== token) return send(res, 404, "text/plain; charset=utf-8", "not found");
    const route = parts.slice(1).join("/");
    try {
      if (route === "") {
        const nonce = randomBytes(16).toString("base64");
        return send(res, 200, "text/html; charset=utf-8", PAGE.replace(/__NONCE__/g, nonce), nonce);
      }
      if (route === "api/state") return send(res, 200, "application/json; charset=utf-8", JSON.stringify(dashboardState(code, info)));
      if (route === "api/why") {
        const file = url.searchParams.get("file") ?? "";
        const lineRaw = url.searchParams.get("line");
        const line = lineRaw ? Number(lineRaw) : undefined;
        if (!file || (line !== undefined && !(Number.isInteger(line) && line > 0))) return send(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "file (and optional positive line) required" }));
        try {
          return send(res, 200, "application/json; charset=utf-8", JSON.stringify(explainLine(code, { filePath: file, line })));
        } catch (e) {
          return send(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      }
      return send(res, 404, "text/plain; charset=utf-8", "not found");
    } catch (e) {
      return send(res, 500, "application/json; charset=utf-8", JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/${token}/`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(timer);
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
