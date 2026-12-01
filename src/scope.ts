// Scope matching. Task scopes are file paths, globs (`src/auth/**`,
// `*.test.ts`), or free-form tags ("auth API"). Two entries overlap when
// they are equal, when a glob matches the other entry, or when two globs
// can match a common path (approximated by comparing their literal prefixes).

export function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
}

export function isGlob(p: string): boolean {
  return /[*?[\]{}]/.test(p);
}

const reCache = new Map<string, RegExp>();

/** Glob to RegExp: `**` spans directories, `*` and `?` stay inside one segment, `{a,b}` alternates. */
export function globToRegExp(glob: string): RegExp {
  const g = normalizePath(glob);
  const hit = reCache.get(g);
  if (hit) return hit;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        const slash = g[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end > i) {
        re += `(?:${g
          .slice(i + 1, end)
          .split(",")
          .map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
          .join("|")})`;
        i = end;
      } else re += "\\{";
    } else if (c === "[") {
      const end = g.indexOf("]", i);
      if (end > i) {
        re += g.slice(i, end + 1);
        i = end;
      } else re += "\\[";
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  const out = new RegExp(`^${re}$`);
  reCache.set(g, out);
  return out;
}

export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(normalizePath(path));
}

function literalPrefix(glob: string): string {
  const g = normalizePath(glob);
  const i = g.search(/[*?[\]{}]/);
  return i < 0 ? g : g.slice(0, i);
}

/** Whether two scope entries can refer to the same file. */
export function entriesOverlap(a: string, b: string): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ga = isGlob(na);
  const gb = isGlob(nb);
  if (ga !== gb) {
    // glob vs plain: the glob matches the path, or the plain entry is a
    // directory the glob reaches into (`src/auth` vs `src/auth/**`).
    const [g, p] = ga ? [na, nb] : [nb, na];
    return matchesGlob(p, g) || literalPrefix(g).startsWith(p + "/");
  }
  if (ga && gb) {
    const pa = literalPrefix(na);
    const pb = literalPrefix(nb);
    if (!(pa.startsWith(pb) || pb.startsWith(pa))) return false;
    if (na.includes("**") || nb.includes("**")) return true;
    return matchesGlob(sample(na), nb) || matchesGlob(sample(nb), na);
  }
  // Two plain entries: a directory entry covers files below it.
  return nb.startsWith(na + "/") || na.startsWith(nb + "/");
}

/** One concrete path a glob matches (first alternative, wildcards as "x"). */
function sample(glob: string): string {
  return glob
    .replace(/\{([^,}]*)[^}]*\}/g, "$1")
    .replace(/\[([^\]])[^\]]*\]/g, "$1")
    .replace(/\*\*\/?/g, "")
    .replace(/[*?]/g, "x");
}

/** Entries of `a` that overlap some entry of `b`. */
export function overlapping(a: string[], b: string[]): string[] {
  return a.filter((x) => b.some((y) => entriesOverlap(x, y)));
}

/** Expands scope entries to concrete files: globs against `files`, plain entries kept when they are files. */
export function expandScope(scope: string[], files: string[]): { files: string[]; skipped: string[] } {
  const set = new Set(files.map(normalizePath));
  const out = new Set<string>();
  const skipped: string[] = [];
  for (const raw of scope) {
    const e = normalizePath(raw);
    if (!e) continue;
    if (isGlob(e)) {
      const re = globToRegExp(e);
      for (const f of set) if (re.test(f)) out.add(f);
    } else if (set.has(e)) out.add(e);
    else {
      const dir = e + "/";
      let any = false;
      for (const f of set) if (f.startsWith(dir)) {
        out.add(f);
        any = true;
      }
      if (!any) skipped.push(raw);
    }
  }
  return { files: [...out], skipped };
}
