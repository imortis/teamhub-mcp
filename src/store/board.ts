// The GitHub status board: README.md at the root of the hub branch,
// regenerated on every task change, so anyone can open the branch on
// GitHub and see who is doing what with no install. Deterministic (no
// "generated at" timestamp), so writes that don't change tasks don't
// change it, and it never adds noise to activity-only commits.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../types.js";

export const BOARD_FILE = "README.md";
export const ATTRIBUTES_FILE = ".gitattributes";
/** Keeps the generated board from ever producing a merge conflict; it is regenerated on the next task write. */
export const ATTRIBUTES = `${BOARD_FILE} merge=teamhub-board\n`;

function cell(s: string | null | undefined, max = 90): string {
  const t = String(s ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t || "-";
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function renderBoard(tasks: Task[], opts: { leaseExpired?: (t: Task) => boolean } = {}): string {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const blockers = (t: Task) =>
    (t.dependsOn ?? [])
      .map((id) => byId.get(id))
      .filter((d): d is Task => !!d && d.status !== "done")
      .map((d) => cell(d.title, 40))
      .join(", ") || "-";

  const active = tasks.filter((t) => t.status === "claimed" || t.status === "in_progress").sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const todo = tasks.filter((t) => t.status === "todo").sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const done = tasks.filter((t) => t.status === "done").sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, 15);
  const abandoned = tasks.filter((t) => t.status === "abandoned").sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, 5);

  const out: string[] = [
    "# teamhub board",
    "",
    "Shared state for this repo's AI-assisted team, kept by [teamhub-mcp](https://github.com/imortis/teamhub-mcp). Regenerated on every task change - don't edit by hand. Records live under `.hub/` on this branch.",
    "",
    `**${active.length}** in progress · **${todo.length}** up for grabs · **${tasks.filter((t) => t.status === "done").length}** done`,
    "",
    `## In progress (${active.length})`,
    "",
  ];
  if (active.length) {
    out.push("| Task | Owner | Status | Scope | Blocked by |", "|---|---|---|---|---|");
    for (const t of active) {
      const status = opts.leaseExpired?.(t) ? `${t.status} (lease expired)` : t.status;
      out.push(`| ${cell(t.title)} \`${t.id}\` | ${cell(t.owner, 30)} | ${status} | ${cell(t.scope.join(", "), 60)} | ${blockers(t)} |`);
    }
  } else out.push("_Nothing in progress._");
  out.push("", `## Up for grabs (${todo.length})`, "");
  if (todo.length) {
    out.push("| Task | Scope | Blocked by |", "|---|---|---|");
    for (const t of todo) out.push(`| ${cell(t.title)} \`${t.id}\`${t.source === "external" ? " _(imported)_" : ""} | ${cell(t.scope.join(", "), 60)} | ${blockers(t)} |`);
  } else out.push("_No unclaimed tasks._");
  out.push("", "## Recently done", "");
  if (done.length) {
    out.push("| Task | By | Done | What was built |", "|---|---|---|---|");
    for (const t of done) out.push(`| ${cell(t.title)} | ${cell(t.owner, 30)} | ${day(t.updatedAt)} | ${cell(t.completion?.whatWasBuilt, 120)} |`);
  } else out.push("_Nothing finished yet._");
  if (abandoned.length) {
    out.push("", "## Recently abandoned", "", "| Task | Why |", "|---|---|");
    for (const t of abandoned) out.push(`| ${cell(t.title)} | ${cell(t.abandonReason, 120)} |`);
  }
  out.push("");
  return out.join("\n");
}

/** Writes the board (and the attributes that keep it conflict-free); returns the hub-relative paths to commit. */
export function writeBoard(hubRoot: string, tasks: Task[], opts: { leaseExpired?: (t: Task) => boolean } = {}): string[] {
  const paths: string[] = [];
  const board = renderBoard(tasks, opts);
  const boardPath = join(hubRoot, BOARD_FILE);
  if (!existsSync(boardPath) || readFileSync(boardPath, "utf8") !== board) writeFileSync(boardPath, board);
  paths.push(BOARD_FILE);
  const attrPath = join(hubRoot, ATTRIBUTES_FILE);
  if (!existsSync(attrPath) || readFileSync(attrPath, "utf8") !== ATTRIBUTES) writeFileSync(attrPath, ATTRIBUTES);
  paths.push(ATTRIBUTES_FILE);
  return paths;
}
