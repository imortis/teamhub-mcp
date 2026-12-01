// Hotspot files: paths nearly every task touches (route tables, registries,
// package.json). Scope overlap can't help there - every task legitimately
// edits them - so an overlap that only meets on hotspots, through a
// directory or glob, is reported as a hotspot with softer advice instead
// of a conflict (D11, D25).
//
//   learned   a path in filesChanged of >= 3 distinct done tasks among the
//             latest 50 done tasks (by updatedAt), computed at read time
//   declared  .teamhub/hotspots in the code repo's working tree: one glob
//             or path per line, # comments, "!pattern" removes a path from
//             both the learned and the declared set
//
// HUB_HOTSPOTS=off turns the whole feature off (D17).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandScope, isGlob, matchesGlob, normalizePath, entriesOverlap } from "./scope.js";
import type { Task } from "./types.js";

export const HOTSPOT_FILE = ".teamhub/hotspots";
const LEARN_WINDOW = 50;
const LEARN_MIN_TASKS = 3;

export interface Hotspot {
  path: string;
  source: "learned" | "declared";
}

export interface HotspotSet {
  /** Learned paths (normalized) and declared patterns, after negations. */
  list: Hotspot[];
  isHotspot(path: string): boolean;
}

export function hotspotsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HUB_HOTSPOTS !== "off";
}

function readDeclared(codeRoot: string): { patterns: string[]; negations: string[] } {
  const file = join(codeRoot, HOTSPOT_FILE);
  if (!existsSync(file)) return { patterns: [], negations: [] };
  const patterns: string[] = [];
  const negations: string[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("!")) {
      const n = normalizePath(line.slice(1));
      if (n) negations.push(n);
    } else {
      const p = normalizePath(line);
      if (p) patterns.push(p);
    }
  }
  return { patterns, negations };
}

function matchesPattern(path: string, pattern: string): boolean {
  return isGlob(pattern) ? matchesGlob(path, pattern) : path === pattern || path.startsWith(pattern + "/");
}

/** Learned hotspot paths from the latest done tasks' completions. */
export function learnedHotspots(tasks: Task[]): string[] {
  const done = tasks
    .filter((t) => t.status === "done" && t.completion)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LEARN_WINDOW);
  const counts = new Map<string, number>();
  for (const t of done) {
    const paths = new Set((t.completion?.filesChanged ?? []).map((f) => normalizePath(f.path)).filter(Boolean));
    for (const p of paths) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= LEARN_MIN_TASKS).map(([p]) => p).sort();
}

export function loadHotspots(codeRoot: string, tasks: Task[], env: NodeJS.ProcessEnv = process.env): HotspotSet {
  if (!hotspotsEnabled(env)) return { list: [], isHotspot: () => false };
  const { patterns, negations } = readDeclared(codeRoot);
  const negated = (p: string) => negations.some((n) => matchesPattern(p, n));
  const learned = learnedHotspots(tasks).filter((p) => !negated(p));
  const declared = patterns.filter((p) => !negations.includes(p));
  const learnedSet = new Set(learned);
  return {
    list: [...learned.map((path): Hotspot => ({ path, source: "learned" })), ...declared.map((path): Hotspot => ({ path, source: "declared" }))],
    isHotspot(path: string) {
      const p = normalizePath(path);
      if (!p || negated(p)) return false;
      return learnedSet.has(p) || declared.some((d) => matchesPattern(p, d));
    },
  };
}

/**
 * How two scopes relate, given hotspots and the repo's tracked files:
 *   "none"      no overlap
 *   "hotspot"   they meet only on hotspot files, and both reach every shared
 *               hotspot through a directory or glob (not by naming it)
 *   "conflict"  anything else, including overlaps on non-file scope tags
 * Returns the shared hotspot paths for the "hotspot" case.
 */
export function classifyOverlap(a: string[], b: string[], hot: HotspotSet, tracked: string[]): { kind: "none" | "hotspot" | "conflict"; shared: string[] } {
  if (!a.some((x) => b.some((y) => entriesOverlap(x, y)))) return { kind: "none", shared: [] };
  const ea = expandScope(a, tracked);
  const eb = expandScope(b, tracked);
  // Untracked literal entries (new files, tags) count as themselves.
  const fa = new Set([...ea.files, ...ea.skipped.map(normalizePath)]);
  const shared = [...new Set([...eb.files, ...eb.skipped.map(normalizePath)])].filter((p) => fa.has(p));
  if (shared.length === 0) return { kind: "conflict", shared: [] }; // overlap without a common file: tags, globs over new files
  if (!shared.every((p) => hot.isHotspot(p))) return { kind: "conflict", shared: [] };
  const named = new Set([...a, ...b].map(normalizePath).filter((e) => !isGlob(e)));
  if (shared.some((p) => named.has(p))) return { kind: "conflict", shared: [] };
  return { kind: "hotspot", shared: shared.sort() };
}
