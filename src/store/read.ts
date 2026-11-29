import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Files that failed to parse since the last `takeCorruptReport()`. Hub
 * records arrive from every teammate's clone; one hand-edited or truncated
 * file must not make every read fail, so it is skipped and named instead.
 */
const corrupt = new Set<string>();

export function noteCorrupt(path: string): void {
  corrupt.add(path);
}

export function takeCorruptReport(): string[] {
  const out = [...corrupt];
  corrupt.clear();
  return out;
}

export function readJsonFile<T>(path: string, normalize: (raw: any) => T | null): T | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object") throw new Error("not an object");
    return normalize(raw);
  } catch {
    noteCorrupt(path);
    return null;
  }
}

/**
 * Parses the `.json` files in `dir`. With `newestFirstLimit`, files are taken
 * in reverse filename order (names start with a timestamp) and parsing stops
 * once that many valid records are read, so a year of activity files is not
 * parsed on every call.
 */
export function readJsonDir<T>(dir: string, normalize: (raw: any) => T | null, newestFirstLimit?: number): T[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name);
  if (newestFirstLimit !== undefined) files.sort().reverse();
  const out: T[] = [];
  for (const f of files) {
    const item = readJsonFile(join(dir, f), normalize);
    if (item) out.push(item);
    if (newestFirstLimit !== undefined && out.length >= newestFirstLimit) break;
  }
  return out;
}
