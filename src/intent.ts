// Intent memory: read-only views over what teammates already recorded.
// Completion reports and file notes hold the "why" behind the code; these
// functions make that searchable (search_decisions) and summarisable
// (changelog) without adding any new stored data.

import type { AnchorStatus, Task } from "./types.js";

/** Same text for every reader: this markdown is shared (PR comments, CLI output pasted into chats). */
export function utcStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export interface DecisionHit {
  kind: "decision";
  taskId: string;
  title: string;
  member: string | null;
  agent: string | null;
  date: string;
  decision: string;
  why: string;
  alternativesConsidered?: string;
}

export interface NoteHit {
  kind: "note";
  filePath: string;
  member: string;
  agent: string | null;
  date: string;
  summary: string;
  reasoning: string | null;
  anchorStatus: AnchorStatus;
}

export type SearchHit = DecisionHit | NoteHit;

export interface NoteLike {
  member: string;
  agent: string | null;
  filePath: string;
  summary: string;
  reasoning: string | null;
  createdAt: number;
  anchorStatus: AnchorStatus;
}

function terms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Total occurrences of every term, or 0 when any term is missing (AND match). */
function score(text: string, qs: string[]): number {
  const hay = text.toLowerCase();
  let total = 0;
  for (const q of qs) {
    let n = 0;
    for (let i = hay.indexOf(q); i !== -1; i = hay.indexOf(q, i + q.length)) n++;
    if (n === 0) return 0;
    total += n;
  }
  return total;
}

/**
 * Case-insensitive search across completion decisions and file notes. Every
 * query term must appear in a record. Ranked by how often the terms appear,
 * then newest first.
 */
export function searchDecisions(tasks: Task[], notes: NoteLike[], query: string, limit = 20): SearchHit[] {
  const qs = terms(query);
  if (qs.length === 0) throw new Error("query required: pass one or more words to search for.");

  const scored: { hit: SearchHit; score: number; at: number }[] = [];
  for (const t of tasks) {
    for (const d of t.completion?.decisions ?? []) {
      const s = score([d.decision, d.why, d.alternativesConsidered ?? "", t.title].join("\n"), qs);
      if (s === 0) continue;
      scored.push({
        score: s,
        at: t.updatedAt,
        hit: {
          kind: "decision",
          taskId: t.id,
          title: t.title,
          member: t.owner,
          agent: t.agent,
          date: new Date(t.updatedAt).toISOString(),
          decision: d.decision,
          why: d.why,
          ...(d.alternativesConsidered ? { alternativesConsidered: d.alternativesConsidered } : {}),
        },
      });
    }
  }
  for (const n of notes) {
    const s = score([n.summary, n.reasoning ?? "", n.filePath].join("\n"), qs);
    if (s === 0) continue;
    scored.push({
      score: s,
      at: n.createdAt,
      hit: {
        kind: "note",
        filePath: n.filePath,
        member: n.member,
        agent: n.agent,
        date: new Date(n.createdAt).toISOString(),
        summary: n.summary,
        reasoning: n.reasoning,
        anchorStatus: n.anchorStatus,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || b.at - a.at);
  return scored.slice(0, Math.max(1, limit)).map((s) => s.hit);
}

/**
 * Parses `--since`: `<n>h`, `<n>d`, `<n>w`, or `YYYY-MM-DD` (local
 * midnight). Returns the cutoff in epoch ms.
 */
export function parseSince(value: string, nowMs = Date.now()): number {
  const v = value.trim();
  const dur = /^(\d+)\s*([hdw])$/i.exec(v);
  if (dur) {
    const n = Number(dur[1]);
    const unit = dur[2].toLowerCase();
    const ms = unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 7 * 86_400_000;
    return nowMs - n * ms;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (date) {
    const d = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), 0, 0, 0, 0);
    if (d.getMonth() === Number(date[2]) - 1 && d.getDate() === Number(date[3])) return d.getTime();
  }
  throw new Error(`Invalid --since "${value}". Use a duration like 12h, 3d, 2w, or a date like 2026-11-01 (local midnight).`);
}

export function changelogTasks(tasks: Task[], cutoffMs: number): Task[] {
  return tasks.filter((t) => t.status === "done" && t.updatedAt > cutoffMs).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function changelogMarkdown(tasks: Task[], cutoffMs: number): string {
  const since = utcStamp(cutoffMs);
  if (tasks.length === 0) return `No completed tasks since ${since}.\n`;
  const out: string[] = [`# Changelog since ${since}`, ""];
  for (const t of tasks) {
    const who = [t.owner, t.agent ? `via ${t.agent.split(" ")[0]}` : null].filter(Boolean).join(" ");
    out.push(`## ${t.title}`);
    out.push(`_${utcStamp(t.updatedAt)}${who ? ` - ${who}` : ""} - task ${t.id}_`, "");
    if (t.completion?.whatWasBuilt) out.push(t.completion.whatWasBuilt, "");
    const decisions = t.completion?.decisions ?? [];
    if (decisions.length) {
      out.push("**Decisions**");
      for (const d of decisions) {
        out.push(`- ${d.decision} - ${d.why}${d.alternativesConsidered ? ` (considered: ${d.alternativesConsidered})` : ""}`);
      }
      out.push("");
    }
    const files = t.completion?.filesChanged ?? [];
    if (files.length) {
      out.push("**Files**");
      for (const f of files) out.push(`- \`${f.path}\`${f.purpose?.trim() ? ` - ${f.purpose.trim()}` : ""}`);
      out.push("");
    }
    if (t.completion?.knownLimitations) out.push(`**Known limitations:** ${t.completion.knownLimitations}`, "");
  }
  return out.join("\n");
}
