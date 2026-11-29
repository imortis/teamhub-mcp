// Import-aware conflict detection (JS/TS). Scope overlap can't see that
// "rework src/api/client.ts" and "build src/pages/Login.tsx" collide when
// Login.tsx imports client.ts. This parses static imports at depth 1, in
// both directions, resolving relative specifiers and tsconfig/jsconfig
// `paths` + `baseUrl`. No new dependency; bounded by a time budget.
//
// Documented limits: re-export chains, bundler-only aliases (webpack/vite
// config) and package.json `exports` maps are not followed.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { expandScope, normalizePath } from "./scope.js";

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/**
 * Removes // and /* *\/ comments and trailing commas, but only outside
 * string literals, so values like "@/*" and "**\/*" survive intact.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  // Trailing commas: a comma followed only by whitespace before } or ].
  let res = "";
  inStr = false;
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (inStr) {
      res += c;
      if (c === "\\") {
        res += out[k + 1] ?? "";
        k++;
      } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    if (c === ",") {
      let j = k + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    res += c;
  }
  return res;
}

export interface PathConfig {
  /** Absolute base for `paths` targets and bare baseUrl imports. */
  baseDir: string | null;
  paths: { pattern: string; targets: string[] }[];
  note?: string;
}

function readConfigFile(file: string): any {
  return JSON.parse(stripJsonc(readFileSync(file, "utf8")));
}

/** Reads tsconfig.json (else jsconfig.json) at the repo root; follows one relative `extends`. */
export function loadPathConfig(repoRoot: string): PathConfig {
  const file = ["tsconfig.json", "jsconfig.json"].map((f) => join(repoRoot, f)).find((f) => existsSync(f));
  if (!file) return { baseDir: null, paths: [] };
  try {
    // Child first, then one relative `extends` parent. Each option resolves
    // against the folder of the file that defined it, as tsc does.
    const layers: { dir: string; co: any }[] = [];
    const child = readConfigFile(file);
    layers.push({ dir: dirname(file), co: child.compilerOptions ?? {} });
    if (typeof child.extends === "string" && child.extends.startsWith(".")) {
      let parentFile = resolve(dirname(file), child.extends);
      if (!parentFile.endsWith(".json")) parentFile += ".json";
      if (inside(repoRoot, parentFile) && existsSync(parentFile)) layers.push({ dir: dirname(parentFile), co: readConfigFile(parentFile).compilerOptions ?? {} });
    }
    const baseLayer = layers.find((l) => l.co.baseUrl !== undefined);
    const pathsLayer = layers.find((l) => l.co.paths !== undefined);
    const baseDir = baseLayer ? resolve(baseLayer.dir, String(baseLayer.co.baseUrl)) : pathsLayer ? pathsLayer.dir : null;
    const paths = Object.entries<any>(pathsLayer?.co.paths ?? {}).map(([pattern, targets]) => ({ pattern, targets: Array.isArray(targets) ? targets.map(String) : [] }));
    return { baseDir: baseDir && inside(repoRoot, baseDir) ? baseDir : null, paths };
  } catch (e) {
    return { baseDir: null, paths: [], note: `couldn't parse ${relative(repoRoot, file)} (${e instanceof Error ? e.message : String(e)}): only relative imports were followed` };
  }
}

function inside(root: string, p: string): boolean {
  const r = relative(resolve(root), resolve(p));
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && !/^[A-Za-z]:/.test(r));
}

/** Static import specifiers: import/export ... from "x", import "x", import("x"), require("x"). */
export function parseImports(source: string): string[] {
  const out = new Set<string>();
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?["']([^"'\n]+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/g,
    /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of source.matchAll(re)) out.add(m[1]);
  return [...out];
}

function tryFile(abs: string, repoRoot: string): string | null {
  const candidates = [abs, ...EXTS.map((e) => abs + e), ...EXTS.map((e) => join(abs, "index" + e))];
  // TS ESM style: "./x.js" written for a "./x.ts" source file.
  const m = /\.(m|c)?js$/.exec(abs);
  if (m) candidates.push(...[".ts", ".tsx", ".mts", ".cts"].map((e) => abs.slice(0, -m[0].length) + e));
  for (const c of candidates) {
    if (!inside(repoRoot, c)) continue;
    try {
      if (statSync(c).isFile()) return normalizePath(relative(repoRoot, c).split(sep).join("/"));
    } catch {
      /* not there */
    }
  }
  return null;
}

/** Resolves one specifier from `fromFile` (repo-relative) to a repo-relative file, or null. */
export function resolveImport(repoRoot: string, fromFile: string, spec: string, cfg: PathConfig): string | null {
  if (spec.startsWith(".")) return tryFile(resolve(repoRoot, dirname(fromFile), spec), repoRoot);
  for (const { pattern, targets } of cfg.paths) {
    if (!cfg.baseDir) break;
    const star = pattern.indexOf("*");
    let captured: string | null = null;
    if (star < 0) captured = spec === pattern ? "" : null;
    else {
      const pre = pattern.slice(0, star);
      const post = pattern.slice(star + 1);
      if (spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length) captured = spec.slice(pre.length, spec.length - post.length);
    }
    if (captured === null) continue;
    for (const t of targets) {
      const hit = tryFile(resolve(cfg.baseDir, t.replace("*", captured)), repoRoot);
      if (hit) return hit;
    }
  }
  if (cfg.baseDir && !spec.startsWith("@") && !posix.isAbsolute(spec)) {
    const hit = tryFile(resolve(cfg.baseDir, spec), repoRoot);
    if (hit) return hit;
  }
  return null;
}

export interface ImportLink {
  taskId: string;
  title: string;
  /** Each link: `from` imports `to`. */
  links: { from: string; to: string }[];
}

/**
 * Tasks whose scope files import, or are imported by, the new scope's files
 * (depth 1). Stops at `budgetMs` and says so.
 */
export function importLinkedTasks(
  repoRoot: string,
  trackedFiles: string[],
  newScope: string[],
  others: { id: string; title: string; scope: string[] }[],
  budgetMs = 500
): { importLinked: ImportLink[]; note?: string } {
  const start = Date.now();
  const over = () => Date.now() - start > budgetMs;
  const notes: string[] = [];
  const cfg = loadPathConfig(repoRoot);
  if (cfg.note) notes.push(cfg.note);

  const mine = expandScope(newScope, trackedFiles).files.filter((f) => SOURCE.test(f));
  if (mine.length === 0) return { importLinked: [], ...(notes.length ? { note: notes.join(" ") } : {}) };
  const importsCache = new Map<string, Set<string>>();
  const importsOf = (file: string): Set<string> => {
    const hit = importsCache.get(file);
    if (hit) return hit;
    const set = new Set<string>();
    try {
      for (const spec of parseImports(readFileSync(join(repoRoot, file), "utf8"))) {
        const r = resolveImport(repoRoot, file, spec, cfg);
        if (r) set.add(r);
      }
    } catch {
      /* unreadable: no imports */
    }
    importsCache.set(file, set);
    return set;
  };

  const result: ImportLink[] = [];
  let partial = false;
  outer: for (const t of others) {
    const theirs = expandScope(t.scope, trackedFiles).files.filter((f) => SOURCE.test(f));
    if (theirs.length === 0) continue;
    const theirSet = new Set(theirs);
    const mineSet = new Set(mine);
    const links: { from: string; to: string }[] = [];
    for (const f of mine) {
      if (over()) {
        partial = true;
        break outer;
      }
      for (const imp of importsOf(f)) if (theirSet.has(imp) && !mineSet.has(imp)) links.push({ from: f, to: imp });
    }
    for (const f of theirs) {
      if (over()) {
        partial = true;
        if (links.length) result.push({ taskId: t.id, title: t.title, links });
        break outer;
      }
      for (const imp of importsOf(f)) if (mineSet.has(imp) && !theirSet.has(imp)) links.push({ from: f, to: imp });
    }
    if (links.length) result.push({ taskId: t.id, title: t.title, links });
  }
  if (partial) notes.push(`import check stopped after ${budgetMs} ms; results are partial`);
  return { importLinked: result, ...(notes.length ? { note: notes.join(" ") } : {}) };
}
